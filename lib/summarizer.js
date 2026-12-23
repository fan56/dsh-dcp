/**
 * Deterministic region summarizer — the dsh-dcp core.
 *
 * Where compaction-basic replays the region into an LLM summarization call,
 * this module condenses the same replayed messages with pure code: verbatim
 * user intents, touched files, executed commands, one-line errors, pending
 * todos, duplicate tool calls, and the durable facts of a prior checkpoint.
 * Zero LLM calls, stable output for identical input (design references
 * Opencode-DCP/opencode-dynamic-context-pruning: dedup, error purge,
 * "technical summary instead of prose").
 *
 * The output keeps compaction-basic's checkpoint section names so downstream
 * consumers (and a later basic-engine compaction merging prior
 * `<compacted-summary>` blocks) see a familiar structure.
 *
 * @module dsh-dcp/summarizer
 */

import { isCompactCheckpointSource } from '@deepseek-ai/dsh-compaction/checkpoint'
import { DEFAULTS, resolveDcpConfig } from './config.js'
import { showValue } from './show-value.js'
import {
  createToolSignature,
  getFilePathsFromParameters,
  isFilePathProtected,
  isToolNameProtected,
} from './patterns.js'

/** Section headers shared with compaction-basic's checkpoint instruction. */
export const SECTIONS = Object.freeze({
  intent: 'Primary Request and Intent',
  concepts: 'Key Technical Concepts',
  files: 'Files and Code',
  errors: 'Errors and Fixes',
  todos: 'Pending Jobs',
  current: 'Current Work',
  next: 'Next Step',
  context: 'Critical Context',
})

/** Prior-checkpoint sections worth carrying forward (stale ones regenerate). */
const CARRIED_SECTIONS = new Set([
  SECTIONS.intent,
  SECTIONS.concepts,
  SECTIONS.files,
  SECTIONS.errors,
  SECTIONS.todos,
  SECTIONS.context,
])

const SUMMARY_OPEN_TAG = '<compacted-summary>'
const SUMMARY_CLOSE_TAG = '</compacted-summary>'

/** Arg keys whose string value is a shell command. */
const COMMAND_KEYS = ['command', 'cmd', 'script']
/** Tool-name fragments that mark a mutating (write-side) call. */
const WRITE_TOOL = /write|edit|patch|delete|remove|mkdir|move|rename|create/i
/** Command vocabulary lifted into Key Technical Concepts. */
const COMMAND_CONCEPTS = /\b(git|npm|pnpm|yarn|bun|cargo|go|python|pip|uv|docker|kubectl|helm|make|gradle|maven|curl|terraform)\b/gi
/** Checkbox todo lines in any user/assistant text. */
const TODO_LINE = /^\s*[-*]\s+\[( |x|X)\]\s*(.+)$/gm
/** English todo markers, colon-terminated to avoid prose hits. */
const MARKER_TODO_EN = /^\s*(?:TODO|FIXME)\s*[:：]\s*(.+)$/gim
/** Chinese todo marker, colon-terminated. */
const MARKER_TODO_ZH = /^\s*待办\s*[:：]\s*(.+)$/gim
/** First-line signals of a tool error, English set (terminal locale LANG=C). */
const ERROR_LINE_EN = /(error|failed|failure|fatal|exception|enoent|eacces|eperm|denied|refused|not found|cannot |unable |exit code [1-9])/i
/** First-line signals of a tool error, Chinese set — dsh-bash and friends can surface localized failures. */
const ERROR_LINE_ZH = /(失败|错误|报错|异常|找不到|未找到|不存在|无法|拒绝|超时|崩溃|致命)/i

/** Error regexes active for one output language. */
function errorPatterns(language) {
  return language === 'zh' ? [ERROR_LINE_EN, ERROR_LINE_ZH] : [ERROR_LINE_EN]
}

/** Todo-line regexes active for one output language, split by shape. */
function todoPatterns(language) {
  const markers = language === 'zh' ? [MARKER_TODO_EN, MARKER_TODO_ZH] : [MARKER_TODO_EN]
  return { checkbox: TODO_LINE, markers }
}

/**
 * CJK scripts and full-width forms priced denser than ASCII: Han (中文), kana
 * (日文), hangul (韩文), plus CJK punctuation and full-width variants. CJK is
 * not only Chinese — every script here encodes a character in roughly one
 * token in real tokenizers.
 */
const CJK_CHAR = /[\u3000-\u303f\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\uff00-\uffef\uac00-\ud7af]/g

/**
 * Token heuristic, selectable by the `tokenEstimate` config:
 *
 * - `cjk` (default): CJK scripts at ~2 chars/token, ASCII at 4. The host
 *   meter prices every character at 4/token, which matches English but
 *   underestimates CJK by ~2x, so CJK-heavy regions get compacted late and
 *   starved of budget. This mode prices all CJK scripts near reality while
 *   staying identical to the host for pure-ASCII text.
 * - `ascii`: flat 4 chars/token for every character — exactly the host
 *   meter's numbers, for users who want byte-identical behavior.
 *
 * @param {string} text - text to price.
 * @param {'cjk'|'ascii'} [mode] - pricing mode.
 * @returns {number} estimated tokens.
 */
export function estimateTextTokens(text, mode = 'cjk') {
  const source = String(text)
  if (mode === 'ascii') return Math.ceil(source.length / 4)
  const cjk = (source.match(CJK_CHAR) ?? []).length
  return Math.ceil(cjk / 2 + (source.length - cjk) / 4)
}

/**
 * Token estimate for one message: text blocks and tool-call arguments. Tool
 * results are first-class role-`'tool'` messages since dsh 0.1.7 (the old
 * user-role `'tool-result'` block is gone), so their text blocks price through
 * the same `'text'` branch — the same content the host meter prices, minus its
 * per-block overhead.
 *
 * @param {{ role?: string, content?: Array<Record<string, any>> }} message - any message-shaped object.
 * @param {'cjk'|'ascii'} [mode] - pricing mode, see {@link estimateTextTokens}.
 * @returns {number} estimated tokens.
 */
export function estimateMessageTokens(message, mode = 'cjk') {
  const parts = []
  for (const block of message?.content ?? []) {
    if (block.type === 'text') parts.push(block.text)
    else if (block.type === 'tool-call') parts.push(block.arguments)
  }
  return estimateTextTokens(parts.join('\n'), mode)
}

const i18n = Object.freeze({
  en: Object.freeze({
    none: '(none)',
    elidedIntents: '({n} earlier user messages elided)',
    elidedErrors: '({n} earlier errors elided)',
    dedupNote: '{tool}({args}) ran {n}x — identical repeats, latest result kept in the retained tail',
    contextNote: '{messages} messages / {calls} tool calls compacted deterministically by dsh-dcp (no LLM summarization call)',
    carried: 'carried from prior checkpoint',
    terseHeader: '{messages} messages ({calls} tool calls) compacted deterministically by dsh-dcp.',
    notice: 'dcp: compacted {items} history items (~{tokens} tokens, {trigger})',
    pruneNotice: 'dcp: pruned {count} tool results (~{tokens} tokens, {trigger})',
    recentCommands: 'Recent commands: {commands}',
    modelSwitchNotice: 'dcp: model switched {from} → {to} — run /dcp compact first to shadow the old model\'s history and save tokens',
    modelSwitchAuto: 'dcp: model switched {from} → {to} — compacting the previous model\'s history automatically',
  }),
  zh: Object.freeze({
    none: '（无）',
    elidedIntents: '（省略 {n} 条较早的用户消息）',
    elidedErrors: '（省略 {n} 条较早的报错）',
    dedupNote: '{tool}({args}) 执行了 {n} 次 —— 重复调用，仅保留最近一次结果',
    contextNote: 'dsh-dcp 确定性压缩了 {messages} 条消息 / {calls} 次工具调用（未调用 LLM 摘要）',
    carried: '继承自上一次压缩检查点',
    terseHeader: 'dsh-dcp 确定性压缩了 {messages} 条消息（{calls} 次工具调用）。',
    notice: 'dcp: 已压缩 {items} 条历史（约 {tokens} tokens，{trigger}）',
    pruneNotice: 'dcp: 已剪枝 {count} 条工具结果（约 {tokens} tokens，{trigger}）',
    recentCommands: '近期命令：{commands}',
    modelSwitchNotice: 'dcp: 模型已切换 {from} → {to} —— 建议先执行 /dcp compact 压缩旧模型的历史，节省 token',
    modelSwitchAuto: 'dcp: 模型已切换 {from} → {to} —— 正在自动压缩旧模型的历史',
  }),
})

/** One-line compaction account for the transcript notice row. */
export function noticeText(language, items, tokens, trigger = 'auto') {
  return (i18n[language] ?? i18n.en).notice
    .replace('{items}', String(items))
    .replace('{tokens}', String(tokens))
    .replace('{trigger}', trigger)
}

/** One-line surface-prune account for the transcript notice row. */
export function pruneNoticeText(language, count, tokens, trigger = 'auto') {
  return (i18n[language] ?? i18n.en).pruneNotice
    .replace('{count}', String(count))
    .replace('{tokens}', String(tokens))
    .replace('{trigger}', trigger)
}

/**
 * One-line model-switch notice for the transcript row. `mode` picks the
 * copy: `notice` suggests the command, `auto` announces the upcoming
 * automatic compaction. Unknown languages fall back to English.
 *
 * @param {'en'|'zh'} language
 * @param {'notice'|'auto'} mode
 * @param {string} fromModel - model id routed before the switch.
 * @param {string} toModel - model id routed now.
 */
export function modelSwitchNoticeText(language, mode, fromModel, toModel) {
  const table = i18n[language] ?? i18n.en
  return (mode === 'auto' ? table.modelSwitchAuto : table.modelSwitchNotice)
    .replace('{from}', fromModel)
    .replace('{to}', toModel)
}

/** Collapse whitespace and hard-cap one item's length with an ellipsis. */
export function clip(text, maxChars) {
  const flat = String(text).replace(/\s+/g, ' ').trim()
  return flat.length <= maxChars ? flat : flat.slice(0, maxChars - 1) + '…'
}

/** Message text blocks joined with newlines (tool results and reasoning excluded). */
function textOf(message) {
  return message.content
    .filter((block) => block.type === 'text')
    .map((block) => block.text)
    .join('\n')
}

/**
 * Re-injected host context that appears as user-role messages every turn:
 * skill catalogs, AGENTS.md-style instructions, and any producer's `snapshot`-
 * form state (runtime context, time, tmux — dsh 0.1.7 has no shared `plugin`
 * kind, so the snapshot form is matched generically). The host re-sends these
 * on every request and a later snapshot supersedes an earlier one, so copying
 * them into a checkpoint is pure waste — the model never loses them. (A prior
 * compaction checkpoint is handled separately, and notice/relay/recall forms
 * stay.)
 */
function isInjectedContext(message) {
  const source = message.source
  const kind = source?.kind
  if (kind === 'skill-catalog' || kind === 'agent-instructions') return true
  return source?.form === 'snapshot'
}

/**
 * One-line summary a producer attached to a `notice`-form message (e.g. a
 * settled subagent's closing account). Prefer it over the full text: it is
 * the host's own terse condensation, bounded by CONTEXT_SUMMARY_MAX_CHARS.
 */
function noticeSummary(message) {
  const source = message.source
  if (source?.form === 'notice' && typeof source.summary === 'string' && source.summary.length > 0) {
    return source.summary
  }
  return undefined
}

/**
 * Pick the most informative error line from multi-line tool output.
 * Scans up to the first 60 and last 20 non-empty lines for an error pattern;
 * falls back to the first non-empty line.
 *
 * @param {string} text
 * @param {'en'|'zh'} [language]
 * @returns {string}
 */
export function extractErrorLine(text, language = 'en') {
  const lines = String(text ?? '')
    .split('\n')
    .map((part) => part.trim())
    .filter((part) => part.length > 0)
  if (lines.length === 0) return ''
  const regexes = errorPatterns(language)
  const sample = lines.length <= 80
    ? lines
    : [...lines.slice(0, 60), ...lines.slice(-20)]
  const matched = sample.find((line) => regexes.some((pattern) => pattern.test(line)))
  return matched ?? lines[0]
}

/** First/best non-empty text line of one tool-result message, or undefined.
 * @param {any} message
 * @param {'en'|'zh'} [language]
 */
function resultFirstLine(message, language = 'en') {
  const isError = message.isError === true
  const texts = []
  for (const block of message.content) {
    if (block.type === 'text' && typeof block.text === 'string' && block.text.trim().length > 0) {
      texts.push(block.text)
    }
  }
  if (texts.length === 0) return undefined
  if (isError) {
    const line = extractErrorLine(texts.join('\n'), language)
    if (line.length > 0) return { isError: true, line }
  }
  for (const raw of texts) {
    const line = raw
      .split('\n')
      .map((part) => part.trim())
      .find((part) => part.length > 0)
    if (line !== undefined) return { isError, line }
  }
  return undefined
}

/**
 * Parse one prior checkpoint text into its `## ` sections.
 * @returns {Map<string, string[]>} header → bullet/item lines (markers stripped).
 */
export function parseCheckpointSections(text) {
  const inner = text.includes(SUMMARY_OPEN_TAG)
    ? text.slice(text.indexOf(SUMMARY_OPEN_TAG) + SUMMARY_OPEN_TAG.length, text.lastIndexOf(SUMMARY_CLOSE_TAG))
    : text
  const sections = new Map()
  let header = ''
  for (const line of inner.split('\n')) {
    const match = /^##\s+(.+?)\s*$/.exec(line)
    if (match !== null) {
      header = match[1]
      if (!sections.has(header)) sections.set(header, [])
      continue
    }
    if (header !== '' && line.trim().length > 0) sections.get(header).push(line.trim().replace(/^[-*]\s+/, ''))
  }
  return sections
}

/** Shell command named by a parsed tool-call argument, when there is one. */
function argCommand(parsed) {
  if (parsed === undefined || parsed === null) return undefined
  for (const key of COMMAND_KEYS) {
    const value = parsed[key]
    if (typeof value === 'string' && value.length > 0) return value
  }
  return undefined
}

/** Short display form of one call's arguments for dedup notes. */
function argDisplay(name, parsed) {
  const paths = getFilePathsFromParameters(name, parsed)
  if (paths.length > 0) return clip(paths[0], 80)
  const command = argCommand(parsed)
  if (command !== undefined) return clip(command, 80)
  if (parsed !== undefined && parsed !== null && typeof parsed === 'object') {
    const first = Object.values(parsed).find((value) => typeof value === 'string' && value.length > 0)
    if (first !== undefined) return clip(first, 80)
  }
  return ''
}

/**
 * Walk the replayed region and collect every deterministic fact.
 *
 * @param {import('@deepseek-ai/dsh-llm').Message[]} messages - region messages in surface order.
 * @param {'en'|'zh'} [language] - which error/todo keyword set applies; `zh` also
 *   recognizes localized (Chinese) failures and `待办` markers.
 * @returns {object} the extracted fact bundle.
 */
export function extractFacts(messages, language = 'en') {
  const facts = /** @type {{messageCount: number, intents: string[], files: Map<string, {reads: number, writes: number}>, commands: string[], errors: string[], pendingTodos: string[], completedTodos: Set<string>, concepts: Set<string>, dupCounts: Map<string, {name: string, parsed: any, count: number}>, toolCallCount: number, lastUserText: string, lastAssistantText: string, carried: Map<string, string[]>}} */ ({
    messageCount: messages.length,
    intents: [],
    files: new Map(),
    commands: [],
    errors: [],
    pendingTodos: [],
    completedTodos: new Set(),
    concepts: new Set(),
    dupCounts: new Map(),
    toolCallCount: 0,
    lastUserText: '',
    lastAssistantText: '',
    carried: new Map(),
  })
  const callsById = new Map()
  const errorRegexes = errorPatterns(language)
  const { checkbox, markers } = todoPatterns(language)

  const rememberTodoLines = (text) => {
    checkbox.lastIndex = 0
    for (const match of text.matchAll(checkbox)) {
      const item = match[2].trim()
      if (item.length === 0) continue
      if (match[1] === ' ') {
        facts.completedTodos.delete(item)
        if (!facts.pendingTodos.some((existing) => existing === item)) facts.pendingTodos.push(item)
      } else {
        facts.completedTodos.add(item)
        const index = facts.pendingTodos.indexOf(item)
        if (index !== -1) facts.pendingTodos.splice(index, 1)
      }
    }
    for (const pattern of markers) {
      pattern.lastIndex = 0
      for (const match of text.matchAll(pattern)) {
        const item = match[1].trim()
        if (item.length > 0 && !facts.completedTodos.has(item) && !facts.pendingTodos.some((existing) => existing === item)) {
          facts.pendingTodos.push(item)
        }
      }
    }
  }

  for (const message of messages) {
    if (message.role === 'assistant') {
      const text = textOf(message)
      if (text.trim().length > 0) {
        facts.lastAssistantText = text
        rememberTodoLines(text)
      }
      for (const block of message.content) {
        if (block.type !== 'tool-call') continue
        facts.toolCallCount += 1
        let parsed
        try {
          parsed = JSON.parse(block.arguments)
        } catch {
          parsed = undefined
        }
        const info = { name: block.name, parsed }
        callsById.set(block.id, info)

        const filePaths = getFilePathsFromParameters(block.name, parsed)
        for (const path of filePaths) {
          const entry = facts.files.get(path) ?? { reads: 0, writes: 0 }
          if (WRITE_TOOL.test(block.name)) entry.writes += 1
          else entry.reads += 1
          facts.files.set(path, entry)
          const extension = /\.([a-z0-9]{1,5})$/i.exec(path)
          if (extension !== null) facts.concepts.add(extension[1].toLowerCase())
        }
        const command = argCommand(parsed)
        if (command !== undefined) {
          facts.commands.push(command)
          for (const match of command.match(COMMAND_CONCEPTS) ?? []) facts.concepts.add(match.toLowerCase())
        }
        const key = createToolSignature(block.name, parsed, block.arguments)
        const dup = facts.dupCounts.get(key) ?? { name: block.name, parsed, count: 0 }
        dup.count += 1
        facts.dupCounts.set(key, dup)
      }
      continue
    }

    // Tool results are first-class role-'tool' messages since dsh 0.1.7
    // (required toolCallId, message-level isError): only their error lines
    // feed the checkpoint.
    if (message.role === 'tool') {
      const result = resultFirstLine(message, language)
      if (result === undefined) continue
      const isError = result.isError || errorRegexes.some((pattern) => pattern.test(result.line))
      if (!isError) continue
      const call = callsById.get(message.toolCallId ?? message.source?.callId)
      const who = call === undefined ? 'tool' : call.name
      facts.errors.push(`${who}: ${result.line}`)
      continue
    }

    // user-role messages: prior checkpoints, real user text, display rows
    const text = textOf(message)
    if (text.trim().length === 0) continue
    // A message may omit `source` entirely or carry `source: null`; the host
    // checkpoint predicate reads `source.kind` without a null guard, so only
    // call it when a source object is present. A missing source is simply an
    // ordinary (non-checkpoint) message.
    if (message.source != null && isCompactCheckpointSource(message.source)) {
      facts.carried = parseCheckpointSections(text)
      continue
    }
    // dsh-dcp's own compaction notices are transcript display rows: the model
    // learns nothing from them the checkpoint below does not already carry.
    // `plugin:dsh-dcp` is the V3→V4 session-log migration's spelling for
    // pre-migration rows (cast: no type declares the legacy namespace).
    const noticeKind = /** @type {string} */ (message.source?.kind)
    if (noticeKind === 'dsh-dcp' || noticeKind === 'plugin:dsh-dcp') continue
    if (isInjectedContext(message)) continue
    const intentText = noticeSummary(message) ?? text
    facts.lastUserText = intentText
    facts.intents.push(intentText)
    rememberTodoLines(intentText)
  }

  for (const command of facts.commands) facts.concepts.add(command.split(/\s+/)[0]?.toLowerCase() ?? '')
  return facts
}

/** Merge carried checkpoint lines with freshly extracted ones, deduped in order. */
function mergeCarried(facts, maxItems) {
  const carriedOf = (header) => facts.carried.get(header) ?? []
  const dedupe = (lines) => {
    const seen = new Set()
    const merged = []
    for (const line of lines) {
      const key = line.toLowerCase().replace(/[^a-z0-9/\u4e00-\u9fff]/g, '')
      if (key.length === 0 || seen.has(key)) continue
      seen.add(key)
      merged.push(line)
    }
    return merged
  }
  const withElision = (lines, elidedTemplate, t) => {
    if (lines.length <= maxItems) return lines
    const kept = lines.slice(-Math.max(1, maxItems - 1))
    kept.unshift(t(elidedTemplate).replace('{n}', String(lines.length - kept.length)))
    return kept
  }
  const mergeFileLines = (fresh, carried) => {
    const freshPaths = new Set(fresh.map((line) => line.split(/\s+[—-]\s+/)[0]?.trim() ?? line))
    const survivors = carried.filter((line) => {
      const path = line.split(/\s+[—-]\s+/)[0]?.trim() ?? line
      return !freshPaths.has(path)
    })
    return [...fresh, ...survivors]
  }
  return { carriedOf, dedupe, withElision, mergeFileLines }
}

/** Render one section with bullets, or the localized "(none)"; null when dropped. */
function renderSection(header, items, t, dropEmpty) {
  const unique = [...new Set(items.filter((item) => item !== undefined && item !== null && String(item).trim().length > 0))]
  if (dropEmpty && unique.length === 0) return null
  const body = unique.length === 0 ? [t('none')] : unique.map((item) => `- ${item}`)
  return [`## ${header}`, ...body, '']
}

/**
 * Compose the deterministic checkpoint summary.
 *
 * @param {object} facts - {@link extractFacts} output.
 * @param {object} options - resolved dcp config plus degradation knobs.
 * @returns {string} markdown summary text.
 */
export function composeSummary(facts, options) {
  const {
    maxItems,
    maxItemChars,
    language,
    dedup,
    purgeErrors,
    protectedTools = [],
    protectedFilePatterns = [],
    sectionCap = maxItems,
    itemChars = maxItemChars,
    dropEmpty = false,
  } = options
  const t = (key) => (i18n[language] ?? i18n.en)[key]
  const { carriedOf, dedupe, withElision, mergeFileLines } = mergeCarried(facts, sectionCap)

  const intents = dedupe([
    ...carriedOf(SECTIONS.intent),
    ...facts.intents.map((text) => clip(text, itemChars)),
  ])
  const intentItems = withElision(intents, 'elidedIntents', t)

  const conceptItems = dedupe([...carriedOf(SECTIONS.concepts), ...facts.concepts])

  const rankedFiles = [...facts.files.entries()]
    .map(([path, ops], index) => ({
      path,
      ops,
      index,
      isProtected: isFilePathProtected([path], protectedFilePatterns) ? 1 : 0,
      written: ops.writes > 0 ? 1 : 0,
      total: ops.reads + ops.writes,
    }))
    .sort((a, b) =>
      (b.isProtected - a.isProtected)
      || (b.written - a.written)
      || (b.total - a.total)
      || (a.index - b.index),
    )
  const freshFileItems = rankedFiles.map(({ path, ops }) =>
    clip(`${path} — ${ops.writes > 0 ? `W×${ops.writes}${ops.reads > 0 ? ` R×${ops.reads}` : ''}` : `R×${ops.reads}`}`, itemChars),
  )
  const fileItems = dedupe(mergeFileLines(freshFileItems, carriedOf(SECTIONS.files))).slice(0, sectionCap)

  // purgeErrors collapses older errors to an elision note (most recent kept);
  // when disabled every distinct error survives up to the section cap.
  const errorItems = dedupe([...carriedOf(SECTIONS.errors), ...facts.errors.map((line) => clip(line, itemChars))])
  const errorLines = (purgeErrors ? withElision(errorItems, 'elidedErrors', t) : errorItems).slice(0, sectionCap)

  const noneLabels = new Set([i18n.en.none, i18n.zh.none])
  const completedKeys = new Set(
    [...(facts.completedTodos ?? [])].map((item) => item.toLowerCase().replace(/[^a-z0-9/\u4e00-\u9fff]/g, '')),
  )
  const carriedTodos = carriedOf(SECTIONS.todos).filter((item) => {
    if (noneLabels.has(item.trim())) return false
    const key = item.toLowerCase().replace(/[^a-z0-9/\u4e00-\u9fff]/g, '')
    return !completedKeys.has(key)
  })
  const todoItems = dedupe([
    ...carriedTodos,
    ...facts.pendingTodos.map((item) => clip(item, itemChars)),
  ]).slice(0, sectionCap)

  const currentItems = []
  if (facts.lastUserText.trim().length > 0) currentItems.push(clip(facts.lastUserText, itemChars))
  if (facts.lastAssistantText.trim().length > 0) {
    currentItems.push(clip(facts.lastAssistantText.split('\n').filter((line) => line.trim().length > 0).slice(0, 2).join(' / '), itemChars))
  }

  const nextItem = todoItems.length > 0 ? todoItems[todoItems.length - 1] : t('none')

  const contextItems = [...carriedOf(SECTIONS.context)]
  if (facts.commands.length > 0 && sectionCap >= 3) {
    const recentCmds = []
    const seenCmds = new Set()
    for (let i = facts.commands.length - 1; i >= 0 && recentCmds.length < 3; i -= 1) {
      const clipped = clip(facts.commands[i], Math.min(itemChars, 100))
      if (clipped.length === 0 || seenCmds.has(clipped)) continue
      seenCmds.add(clipped)
      recentCmds.unshift(clipped)
    }
    if (recentCmds.length > 0) {
      contextItems.push(t('recentCommands').replace('{commands}', recentCmds.join(' | ')))
    }
  }
  if (dedup) {
    for (const dup of facts.dupCounts.values()) {
      if (dup.count < 2) continue
      const isProtected = isToolNameProtected(dup.name, protectedTools)
      if (isProtected) continue
      const args = argDisplay(dup.name, dup.parsed)
      contextItems.push(t('dedupNote').replace('{tool}', dup.name).replace('{args}', args).replace('{n}', String(dup.count)))
    }
  }
  contextItems.push(t('contextNote').replace('{messages}', String(facts.messageCount)).replace('{calls}', String(facts.toolCallCount)))

  const blocks = [
    renderSection(SECTIONS.intent, intentItems, t, dropEmpty),
    renderSection(SECTIONS.concepts, conceptItems, t, dropEmpty),
    renderSection(SECTIONS.files, fileItems, t, dropEmpty),
    renderSection(SECTIONS.errors, errorLines, t, dropEmpty),
    renderSection(SECTIONS.todos, todoItems, t, dropEmpty),
    renderSection(SECTIONS.current, currentItems, t, dropEmpty),
    renderSection(SECTIONS.next, [nextItem], t, dropEmpty),
    renderSection(SECTIONS.context, contextItems, t, dropEmpty),
  ]
  return blocks
    .filter((section) => section !== null)
    .map((section) => section.join('\n'))
    .join('\n')
    .trim()
}

/** Last-resort fixed-shape summary for pathological budget situations. */
function composeTerse(facts, t, itemChars) {
  const files = [...facts.files.keys()].slice(0, 12).join(', ')
  const lastError = facts.errors.length > 0 ? clip(facts.errors[facts.errors.length - 1], Math.min(itemChars, 120)) : t('none')
  const next = facts.pendingTodos.length > 0 ? clip(facts.pendingTodos[facts.pendingTodos.length - 1], Math.min(itemChars, 120)) : t('none')
  const carriedIntents = (facts.carried.get(SECTIONS.intent) ?? []).slice(0, 3).map((line) => clip(line, Math.min(itemChars, 100)))
  const lines = [
    t('terseHeader').replace('{messages}', String(facts.messageCount)).replace('{calls}', String(facts.toolCallCount)),
    `Request: ${clip(facts.lastUserText || carriedIntents[0] || t('none'), 160)}`,
    files.length > 0 ? `Files: ${files}` : `Files: ${t('none')}`,
    `Errors: ${lastError}`,
    `Next: ${next}`,
    ...carriedIntents.map((line) => `Prior: ${line}`),
  ]
  return lines.join('\n').trim()
}

/** Validate the public call shape and return the replayed message array. */
function validateInput(input) {
  if (input === null || typeof input !== 'object' || Array.isArray(input)) {
    throw new TypeError(`summarizeDeterministically: input must be an object with a messages array (got ${showValue(input)})`)
  }
  const messages = /** @type {{ messages?: unknown }} */ (input).messages
  if (!Array.isArray(messages)) {
    throw new TypeError(`summarizeDeterministically: input.messages must be an array (got ${showValue(messages)})`)
  }
  return messages
}

/**
 * Validate each replayed message element. Every message the summarizer walks
 * is read through `textOf` (`content.filter`) or `resultFirstLine`
 * (`for ... of content`), and `extractFacts` routes assistant, tool, and
 * user/other roles alike through one of those, so a non-object element,
 * a non-array `content`, or a non-object content block would otherwise
 * surface as a bare TypeError with no index.
 *
 * @param {unknown[]} messages - messages already validated as an array.
 */
function validateMessageElements(messages) {
  for (let index = 0; index < messages.length; index += 1) {
    const message = messages[index]
    if (message === null || typeof message !== 'object' || Array.isArray(message)) {
      throw new TypeError(`summarizeDeterministically: messages[${index}] must be an object (got ${showValue(message)})`)
    }
    const content = /** @type {{ content?: unknown }} */ (message).content
    if (!Array.isArray(content)) {
      throw new TypeError(`summarizeDeterministically: messages[${index}].content must be an array (got ${showValue(content)})`)
    }
    for (let blockIndex = 0; blockIndex < content.length; blockIndex += 1) {
      const block = content[blockIndex]
      if (block === null || typeof block !== 'object' || Array.isArray(block)) {
        throw new TypeError(`summarizeDeterministically: messages[${index}].content[${blockIndex}] must be an object (got ${showValue(block)})`)
      }
    }
  }
}

/**
 * Normalize a caller-supplied dcp config (or none) into a complete resolved
 * config: `DEFAULTS` first, then every defined key the caller passed.
 *
 * Only fields actually passed are validated (undefined counts as absent).
 * Every known dcp config field present is validated through
 * `resolveDcpConfig`'s shared rules — including fields the summarizer itself
 * does not read (`roundInterval`, `onModelSwitch`, ...) — so a malformed
 * config never passes silently here while failing elsewhere. Unknown keys are
 * ignored (neither validated nor copied) to avoid breaking existing callers.
 *
 * @param {unknown} dcp - partial dcp config, or undefined for all defaults.
 * @returns {ReturnType<typeof resolveDcpConfig>}
 */
function normalizeDcpConfig(dcp) {
  if (dcp === undefined) return resolveDcpConfig({})
  if (dcp === null || typeof dcp !== 'object' || Array.isArray(dcp)) {
    throw new TypeError(`summarizeDeterministically: dcp must be an object (got ${showValue(dcp)})`)
  }
  const raw = /** @type {Record<string, unknown>} */ (dcp)
  const overrides = /** @type {Record<string, unknown>} */ ({})
  for (const key of Object.keys(DEFAULTS)) {
    if (raw[key] !== undefined) overrides[key] = raw[key]
  }
  return resolveDcpConfig(overrides)
}

/**
 * Resolve the token estimator: the caller's function, or the default
 * `estimateMessageTokens` honoring the normalized `tokenEstimate` mode. Every
 * call is checked to return a finite number.
 *
 * @param {unknown} estimateMessageLike - optional caller estimator.
 * @param {ReturnType<typeof resolveDcpConfig>} resolved - normalized config.
 * @returns {(message: any) => number}
 */
function resolveEstimator(estimateMessageLike, resolved) {
  if (estimateMessageLike !== undefined && typeof estimateMessageLike !== 'function') {
    throw new TypeError(`summarizeDeterministically: estimateMessageLike must be a function (got ${showValue(estimateMessageLike)})`)
  }
  const estimator = typeof estimateMessageLike === 'function'
    ? estimateMessageLike
    : (message) => estimateMessageTokens(message, resolved.tokenEstimate)
  return (message) => {
    const value = estimator(message)
    if (typeof value !== 'number' || !Number.isFinite(value)) {
      throw new TypeError(`summarizeDeterministically: estimateMessageLike must return a finite number (got ${showValue(value)})`)
    }
    return value
  }
}

/**
 * Deterministically summarize one compaction region under a token budget.
 *
 * Budgets with the CJK-aware estimator by default (honoring
 * `dcp.tokenEstimate`); an explicit estimator may be supplied to mirror a
 * different meter.
 *
 * @param {{ messages: import('@deepseek-ai/dsh-llm').Message[] }} input - replayed region.
 * @param {object} [dcp] - partial dcp config; omitted keys take `DEFAULTS`.
 * @param {(message: any) => number} [estimateMessageLike] - token estimator; defaults to {@link estimateMessageTokens}.
 * @returns {{ summary: { type: 'text', text: string }[], provider: string, model: string }}
 */
export function summarizeDeterministically(input, dcp, estimateMessageLike) {
  const messages = validateInput(input)
  const resolved = normalizeDcpConfig(dcp)
  const estimateChecked = resolveEstimator(estimateMessageLike, resolved)
  if (messages.length === 0) {
    return { summary: [{ type: 'text', text: '' }], provider: 'dsh-dcp', model: 'deterministic-v1' }
  }
  validateMessageElements(messages)
  const facts = extractFacts(messages, resolved.language)
  const regionTokens = messages.reduce((total, message) => total + estimateChecked(message), 0)
  const targetTokens = Math.min(resolved.maxSummaryTokens, Math.floor(regionTokens * 0.45))
  const estimate = (text) => estimateChecked({ role: 'user', content: [{ type: 'text', text }], source: { kind: 'user' } })

  const attempts = [
    () => composeSummary(facts, resolved),
    () => composeSummary(facts, { ...resolved, sectionCap: 3, itemChars: 80, dropEmpty: true }),
    () => composeSummary(facts, { ...resolved, sectionCap: 2, itemChars: 60, dropEmpty: true }),
    () => composeTerse(facts, (key) => i18n[resolved.language][key], resolved.maxItemChars),
  ]

  let text = attempts[0]()
  for (const attempt of attempts.slice(1)) {
    if (estimate(text) <= targetTokens) break
    text = attempt()
  }
  if (estimate(text) > targetTokens) {
    const points = Array.from(text)
    const floor = Math.min(points.length, 40)
    let lo = floor
    let hi = points.length
    let best = points.slice(0, floor).join('').trim()
    while (lo <= hi) {
      const mid = (lo + hi) >> 1
      const candidate = points.slice(0, mid).join('').trim()
      if (estimate(candidate) <= targetTokens) {
        best = candidate
        lo = mid + 1
      } else {
        hi = mid - 1
      }
    }
    text = best
  }

  return {
    summary: [{ type: 'text', text }],
    provider: 'dsh-dcp',
    model: 'deterministic-v1',
  }
}
