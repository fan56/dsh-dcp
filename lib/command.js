/**
 * The `/dcp` slash command: manual compaction by default, plus status and
 * runtime knobs — one entry point, no required arguments (design references
 * opencode-dcp's `/dcp` panel in a dsh-idiomatic, text-only form).
 *
 * The bare command compacts, matching how a user reaches for `/dcp` when the
 * context feels heavy; the infrequent read-only and tuning verbs stay behind
 * explicit arguments (`status`, `set`), and `--help` prints the grammar.
 *
 * @module dsh-dcp/command
 */

import { ManualCompactionError } from '@deepseek-ai/dsh-compaction'
import { RUNTIME_SETTABLE, BASIC_CONFIG_KEYS, BASIC_DEFAULTS } from './config.js'
import { analyzeSurface } from './pruner.js'
import { estimateMessageTokens } from './summarizer.js'

const BASIC_KEY_SET = new Set(BASIC_CONFIG_KEYS)

const ZH_SUBCOMMANDS = Object.freeze({
  压缩: 'compact',
  剪枝: 'prune',
  上下文: 'context',
  状态: 'status',
  面板: 'ui',
  帮助: 'help',
  设置: 'set',
})

const ZH_SUBCOMMAND_SET = new Set(Object.keys(ZH_SUBCOMMANDS))

const BOOL_TRUE = new Set(['on', 'true', '开', '开启', '是'])
const BOOL_FALSE = new Set(['off', 'false', '关', '关闭', '否'])

const USAGE = Object.freeze({
  en: `Usage:
  /dcp                compact now (deterministic, no LLM call)
  /dcp compact        same as the bare command
  /dcp prune          prune duplicate tool results and stale verbose errors (zero LLM)
  /dcp context        show surface token breakdown and reclaimable prune savings
  /dcp status         show status (mode, config, compaction & pruning stats)
  /dcp ui             open the DCP compaction panel (falls back to status)
  /dcp help           show this help (also --help / -h)
  /dcp set <k> <v>    adjust a knob for this session (${Object.keys(RUNTIME_SETTABLE).join(', ')}); mode accepts auto/manual`,
  zh: `用法：
  /dcp                 立即确定性压缩（零 LLM 调用）
  /dcp compact | 压缩   同裸 /dcp
  /dcp prune | 剪枝     就地剪枝重复工具结果与陈旧冗长报错（零 LLM）
  /dcp context | 上下文 查看当前会话 token 分布与可回收剪枝空间
  /dcp status | 状态    查看状态（模式、配置、压缩与剪枝统计）
  /dcp ui | 面板        打开 DCP 压缩面板（无 TUI 表面时回退至状态文本）
  /dcp help | 帮助      显示本帮助（亦支持 --help / -h）
  /dcp set | 设置 <键> <值>  会话内临时调参（${Object.keys(RUNTIME_SETTABLE).join(', ')}）；布尔值支持 on/off/true/false/开/关/开启/关闭/是/否；mode 可选 auto 或 manual（亦支持 自动/手动）`,
})

const FAILURE_TEXT = Object.freeze({
  en: Object.freeze({
    busy: 'Compaction is unavailable because this process has an active compaction, or the agent is not idle.',
    cancelled: 'Compaction cancelled.',
    changed: 'The history selected for compaction changed before it could be replaced. The conversation is unchanged.',
    summary: 'Compaction could not produce a useful summary. The conversation is unchanged.',
    commit: 'Compaction did not finish cleanly; inspect the current session state before retrying.',
    persistence: 'Compaction finished, but the session could not be saved.',
  }),
  zh: Object.freeze({
    busy: '当前进程正在压缩，或 agent 非空闲，暂时无法执行压缩/剪枝。',
    cancelled: '操作已取消。',
    changed: '待压缩的历史在替换前已变化，对话未改动。',
    summary: '无法生成有效摘要，对话未改动。',
    commit: '压缩未正常提交；请在重试前检查当前会话状态。',
    persistence: '压缩已完成，但会话保存失败。',
  }),
})

/** Pick command output language: explicit Chinese subcommand or `language: 'zh'`. */
function resolveLang(engine, usedChineseSubcommand = false) {
  if (usedChineseSubcommand || engine?.dcp?.language === 'zh') return 'zh'
  return 'en'
}

function success(text, sourceEventSeq) {
  return sourceEventSeq === undefined ? { kind: 'success', text } : { kind: 'success', text, sourceEventSeq }
}

function failure(text) {
  return { kind: 'error', text }
}

/** One `key=value` runtime assignment, or a localized diagnostic string. */
function applySet(engine, key, rawValue, lang) {
  const isZh = lang === 'zh'
  const kind = RUNTIME_SETTABLE[key]
  if (kind === undefined) {
    return isZh
      ? `未知配置键 "${key}" —— 可调键：${Object.keys(RUNTIME_SETTABLE).join(', ')}`
      : `unknown key "${key}" — settable: ${Object.keys(RUNTIME_SETTABLE).join(', ')}`
  }
  const value = rawValue.trim().toLowerCase()
  const sessionSuffix = isZh ? '（仅当前会话）' : ' (this session)'
  if (kind === 'boolean') {
    if (!BOOL_TRUE.has(value) && !BOOL_FALSE.has(value)) {
      return isZh
        ? `${key} 需要 on/off/true/false 或 开/关/开启/关闭/是/否`
        : `${key} expects on/off/true/false`
    }
    engine.dcp[key] = BOOL_TRUE.has(value)
    return `${key} = ${engine.dcp[key]}${sessionSuffix}`
  }
  if (kind === 'language') {
    if (value !== 'en' && value !== 'zh') return isZh ? 'language 仅支持 en 或 zh' : 'language expects en or zh'
    engine.dcp.language = value
    return `language = ${value}${sessionSuffix}`
  }
  if (kind === 'token-estimate') {
    if (value !== 'cjk' && value !== 'ascii') return isZh ? 'tokenEstimate 仅支持 cjk 或 ascii' : 'tokenEstimate expects cjk or ascii'
    engine.dcp.tokenEstimate = value
    return `tokenEstimate = ${value}${sessionSuffix}`
  }
  if (kind === 'model-switch-mode') {
    if (value !== 'off' && value !== 'notice' && value !== 'auto') {
      return isZh ? 'onModelSwitch 仅支持 off/notice/auto' : 'onModelSwitch expects off/notice/auto'
    }
    engine.dcp.onModelSwitch = value
    return `onModelSwitch = ${value}${sessionSuffix}`
  }
  if (kind === 'mode') {
    const mode = value === '手动' ? 'manual' : value === '自动' ? 'auto' : value
    if (mode !== 'auto' && mode !== 'manual') {
      return isZh ? 'mode 仅支持 auto 或 manual（可写 自动/手动）' : 'mode expects auto or manual (or 自动/手动)'
    }
    if (typeof engine.setSessionMode === 'function') engine.setSessionMode(mode)
    else engine.dcp.mode = mode
    return `mode = ${mode}${sessionSuffix}`
  }
  const numeric = Number(rawValue)
  if (!Number.isFinite(numeric)) return isZh ? `${key} 需要数字` : `${key} expects a number`
  if (kind === 'ratio') {
    if (key === 'thresholdRatio') {
      if (numeric <= 0 || numeric > 1) return isZh ? 'thresholdRatio 必须在 (0, 1] 范围内' : 'thresholdRatio expects a number in (0, 1]'
      if (engine.config.retainTokens === undefined && engine.config.retainRatio !== undefined && engine.config.retainRatio >= numeric) {
        return isZh
          ? `thresholdRatio 必须大于 retainRatio (${engine.config.retainRatio})`
          : `thresholdRatio must stay above retainRatio (${engine.config.retainRatio})`
      }
      engine.config = Object.freeze({ ...engine.config, thresholdRatio: numeric })
      return `thresholdRatio = ${numeric}${sessionSuffix}`
    }
    if (numeric < 0 || numeric >= 1) return isZh ? `${key} 必须在 [0, 1) 范围内` : `${key} expects a number in [0, 1)`
    const currentThreshold = engine.config.thresholdRatio ?? BASIC_DEFAULTS.thresholdRatio
    if (numeric >= currentThreshold) {
      return isZh
        ? `${key} 必须小于 thresholdRatio (${currentThreshold})`
        : `${key} must stay below thresholdRatio (${currentThreshold})`
    }
    const nextConfig = { ...engine.config, [key]: numeric }
    delete nextConfig.retainTokens
    engine.config = Object.freeze(nextConfig)
    return `${key} = ${numeric}${sessionSuffix}`
  }
  if (kind === 'nonnegative-integer') {
    if (!Number.isInteger(numeric) || numeric < 0) {
      return isZh ? `${key} 需要 0 或正整数` : `${key} expects 0 or a positive integer`
    }
    if (BASIC_KEY_SET.has(key)) {
      const nextConfig = { ...engine.config, [key]: numeric }
      engine.config = Object.freeze(nextConfig)
      const note = numeric === 0 && key === 'retainTokens' ? (isZh ? '（保留 0）' : ' (0 retained)') : ''
      return `${key} = ${numeric}${note}${sessionSuffix}`
    }
    engine.dcp[key] = numeric
    const note = numeric === 0 ? (isZh ? '（已关闭）' : ' (disabled)') : ''
    return `${key} = ${numeric}${note}${sessionSuffix}`
  }
  if (!Number.isInteger(numeric) || numeric < 1) {
    return isZh ? `${key} 需要正整数` : `${key} expects a positive integer`
  }
  engine.dcp[key] = numeric
  return `${key} = ${numeric}${sessionSuffix}`
}

/** Read `engine.coexistStatus()` without throwing; `null` when unavailable. */
function readCoexistStatus(engine) {
  try {
    if (typeof engine?.coexistStatus !== 'function') return null
    const status = engine.coexistStatus()
    return status && typeof status === 'object' ? status : null
  } catch {
    return null
  }
}

/** The four coexistence status lines (mount, auto, official auto, /compact owner). */
function coexistStatusLines(status, isZh) {
  const mountText = {
    isolated: isZh ? '挂载：隔离作用域（与官方引擎并存）' : 'mount: isolated scope (beside the official engine)',
    root: isZh ? '挂载：根作用域' : 'mount: root scope',
    replacement: isZh ? '挂载：根作用域（替换式挂载）' : 'mount: root scope (replacement mount)',
  }
  let autoLine
  if (status.auto === 'on') autoLine = isZh ? '自动压缩：开' : 'auto: on'
  else if (status.auto === 'off') {
    if (status.pauseReason === 'manual') {
      autoLine = isZh
        ? '自动压缩：关（mode: manual；/dcp compact 仍可用）'
        : 'auto: off (mode: manual; /dcp compact still works)'
    } else if (status.pauseReason === 'auto-off') {
      autoLine = isZh ? '自动压缩：关（auto: false）' : 'auto: off (auto: false)'
    } else {
      autoLine = isZh ? '自动压缩：关' : 'auto: off'
    }
  } else if (status.auto === 'paused') {
    if (status.pauseReason === 'other-engine') {
      autoLine = isZh
        ? '自动压缩：暂停——另一个压缩引擎在运行（压力、溢出恢复、轮数、模型切换触发都已停，/dcp compact 仍可用）'
        : 'auto: paused — another compaction engine is active (pressure, overflow recovery, round and model-switch triggers are off; /dcp compact still works)'
    } else {
      autoLine = isZh
        ? '自动压缩：暂停——读不到其他压缩引擎的状态（四类自动触发都已停，/dcp compact 仍可用）'
        : 'auto: paused — other compaction providers are unreadable (all automatic triggers are off; /dcp compact still works)'
    }
  } else return []
  const officialAutoText = {
    on: isZh ? '官方引擎自动压缩：开' : 'official engine auto: on',
    off: isZh ? '官方引擎自动压缩：关' : 'official engine auto: off',
    unknown: isZh ? '官方引擎自动压缩：未知' : 'official engine auto: unknown',
    absent: isZh ? '官方引擎自动压缩：未运行（未安装或已禁用）' : 'official engine auto: not running (not installed or disabled)',
  }
  const compactText = {
    official: isZh ? '/compact：官方引擎' : '/compact: official engine',
    mine: isZh ? '/compact：dsh-dcp' : '/compact: dsh-dcp',
    other: isZh ? '/compact：其他压缩引擎' : '/compact: another compaction engine',
    none: isZh ? '/compact：不可用（根作用域没有压缩引擎）' : '/compact: unavailable (no compaction engine at the root scope)',
  }
  const mountLine = mountText[status.mount]
  const officialLine = officialAutoText[status.officialAuto]
  const compactLine = compactText[status.compactEngine]
  if (!mountLine || !officialLine || !compactLine) return []
  return [mountLine, autoLine, officialLine, compactLine]
}

/** Human-readable engine status block. */
function statusText(engine, version, lang) {
  const isZh = lang === 'zh'
  const stats = engine.dcpStats
  const prunedTools = Number(stats.prunedTools) || 0
  const prunedTokens = Number(stats.prunedTokens) || 0
  const filePatterns = Array.isArray(engine.dcp.protectedFilePatterns) ? engine.dcp.protectedFilePatterns : []
  const offTag = isZh ? '（关）' : ' (off)'
  const header = isZh
    ? `dsh-dcp ${version} —— 确定性压缩后端（零 LLM 摘要调用）`
    : `dsh-dcp ${version} — deterministic compaction backend (zero LLM summarization calls)`
  const configLine = `${isZh ? '配置' : 'config'}: dedup=${engine.dcp.dedup} purgeErrors=${engine.dcp.purgeErrors} pruneBeforeCompact=${engine.dcp.pruneBeforeCompact ?? true} purgeErrorTurns=${engine.dcp.purgeErrorTurns ?? 4} maxItems=${engine.dcp.maxItems} maxItemChars=${engine.dcp.maxItemChars} maxSummaryTokens=${engine.dcp.maxSummaryTokens} language=${engine.dcp.language} tokenEstimate=${engine.dcp.tokenEstimate} protectedTools=[${engine.dcp.protectedTools.join(', ')}] protectedFilePatterns=[${filePatterns.join(', ')}] thresholdRatio=${engine.config.thresholdRatio} headroomTokens=${engine.config.headroomTokens ?? BASIC_DEFAULTS.headroomTokens} roundInterval=${engine.dcp.roundInterval}${engine.dcp.roundInterval > 0 ? '' : offTag} notice=${engine.dcp.notice} onModelSwitch=${engine.dcp.onModelSwitch}${engine.dcp.onModelSwitch === 'off' ? '' : ` minTokens=${engine.dcp.modelSwitchMinTokens}${engine.dcp.modelSwitchMinTokens > 0 ? '' : offTag}`} mode=${engine.dcp.mode}`
  const statsLine = isZh
    ? `统计：已压缩 ${stats.compactions} 次，折叠约 ~${stats.shadowedTokens} tokens，节省 ${stats.compactions} 次 LLM 摘要调用`
    : `stats: ${stats.compactions} compaction${stats.compactions === 1 ? '' : 's'}, ~${stats.shadowedTokens} tokens shadowed, ${stats.compactions} LLM summary call${stats.compactions === 1 ? '' : 's'} avoided`
  const lines = [header, configLine, statsLine]
  const coexist = readCoexistStatus(engine)
  if (coexist) lines.push(...coexistStatusLines(coexist, isZh))
  if (prunedTools > 0 || prunedTokens > 0) {
    lines.push(
      isZh
        ? `剪枝：已清理 ${prunedTools} 条工具结果，回收约 ~${prunedTokens} tokens`
        : `pruned: ${prunedTools} tool result${prunedTools === 1 ? '' : 's'}, ~${prunedTokens} tokens reclaimed`,
    )
  }
  const perSession = engine.sessionStatsOverview()
  if (perSession.length > 0) {
    const MAX_SESSIONS = 10
    const shown = perSession.slice(0, MAX_SESSIONS)
    const rest = perSession.length - shown.length
    const items = shown.map(({ id, compactions, shadowedTokens }) => {
      if (isZh) {
        const tokens = shadowedTokens > 0 ? `，~${shadowedTokens} tokens` : ''
        return `${id}（${compactions} 次${tokens}）`
      }
      const unit = compactions === 1 ? 'compaction' : 'compactions'
      const tokens = shadowedTokens > 0 ? `, ~${shadowedTokens} tokens` : ''
      return `${id} (${compactions} ${unit}${tokens})`
    })
    if (rest > 0) items.push(isZh ? `另有 +${rest} 个` : `+${rest} more`)
    lines.push(`${isZh ? '会话明细：' : 'per-session: '}${items.join(isZh ? '、' : ', ')}`)
  }
  if (stats.lastAt !== null) {
    lines.push(`${isZh ? '上次压缩：' : 'last compaction: '}${new Date(stats.lastAt).toLocaleString()}`)
  }
  return lines.join('\n')
}

/** `/dcp context` — surface token breakdown and reclaimable prune savings. */
function contextText(invocation, engine, lang) {
  const isZh = lang === 'zh'
  const session = invocation?.agent?.session
  if (!session) {
    return failure(isZh ? '当前没有可用于上下文分析的活动会话。' : 'No active session available for context inspection.')
  }
  const estimator = (message) => estimateMessageTokens(message, engine.dcp.tokenEstimate)
  const analysis = analyzeSurface(session, engine.dcp, estimator)
  const route = session.requestHeader?.()?.config
  const routeLabel = route?.provider && route?.model ? `${route.provider}/${route.model}` : 'unknown'
  const rounds = typeof engine.roundsOf === 'function' ? engine.roundsOf(session) : 0
  const lines = isZh
    ? [
      `dsh-dcp 上下文分布（${engine.dcp.tokenEstimate} 估算，路由=${routeLabel}）`,
      `当前表面：${analysis.totalNodes} 个节点，约 ~${analysis.totalTokens} tokens`,
      `  用户：${analysis.roleCounts.user} 条（约 ~${analysis.roleTokens.user} tokens）`,
      `  助手：${analysis.roleCounts.assistant} 条（约 ~${analysis.roleTokens.assistant} tokens）`,
      `  工具：${analysis.roleCounts.tool} 条（约 ~${analysis.roleTokens.tool} tokens）`,
      `距上次压缩轮数：${rounds}${engine.dcp.roundInterval > 0 ? ` / ${engine.dcp.roundInterval}` : '（轮数触发已关闭）'}`,
      `可零 LLM 剪枝回收：${analysis.dupCandidates.length} 条重复（约 ~${analysis.dupReclaimableTokens} tokens）、${analysis.errorCandidates.length} 条陈旧报错（约 ~${analysis.errorReclaimableTokens} tokens）`,
    ]
    : [
      `dsh-dcp context (${engine.dcp.tokenEstimate} estimate, route=${routeLabel})`,
      `surface: ${analysis.totalNodes} nodes, ~${analysis.totalTokens} tokens`,
      `  user: ${analysis.roleCounts.user} msgs (~${analysis.roleTokens.user} tokens)`,
      `  assistant: ${analysis.roleCounts.assistant} msgs (~${analysis.roleTokens.assistant} tokens)`,
      `  tool: ${analysis.roleCounts.tool} results (~${analysis.roleTokens.tool} tokens)`,
      `rounds since compaction: ${rounds}${engine.dcp.roundInterval > 0 ? ` / ${engine.dcp.roundInterval}` : ' (round trigger off)'}`,
      `reclaimable (zero-LLM prune): ${analysis.dupCandidates.length} duplicate (~${analysis.dupReclaimableTokens} tokens), ${analysis.errorCandidates.length} stale error (~${analysis.errorReclaimableTokens} tokens)`,
    ]
  return success(lines.join('\n'))
}

/** `/dcp prune` — manual zero-LLM duplicate/stale-error surface prune. */
async function pruneNow(invocation, engine, lang) {
  const isZh = lang === 'zh'
  const errors = FAILURE_TEXT[lang]
  if (typeof engine?.pruneNow !== 'function') {
    return failure(isZh ? '当前引擎实例不支持表面剪枝。' : 'Surface pruning is unavailable on this engine instance.')
  }
  try {
    const result = await engine.pruneNow(invocation.agent, invocation.signal)
    if (!result || result.prunedCount === 0) {
      return success(isZh ? '当前无可剪枝项（没有重复工具结果或陈旧冗长报错）。' : 'Nothing to prune (no duplicate tool calls or stale verbose errors).')
    }
    return success(
      isZh
        ? `已剪枝 ${result.prunedCount} 条工具结果（重复 ${result.dupPruned} 条、陈旧报错 ${result.errorPruned} 条，回收约 ~${result.tokensSaved} tokens）。`
        : `Pruned ${result.prunedCount} tool result${result.prunedCount === 1 ? '' : 's'} (${result.dupPruned} duplicate, ${result.errorPruned} stale error; ~${result.tokensSaved} tokens reclaimed).`,
    )
  } catch (error) {
    if (invocation.signal?.aborted) return failure(errors.cancelled)
    if (error instanceof ManualCompactionError) return failure(errors[error.code] ?? error.message)
    throw error
  }
}

/** `/dcp compact` — manual deterministic compaction through the seam. */
async function compactNow(invocation, engine, lang) {
  const isZh = lang === 'zh'
  const errors = FAILURE_TEXT[lang]
  try {
    const result = await engine.compactNow(invocation.agent, invocation.signal, invocation.commandId)
    if (result === null) {
      return success(isZh ? '暂无可压缩的历史记录。' : 'No compactable history yet.')
    }
    return success(
      isZh
        ? `已确定性压缩 ${result.shadowedSeqs.length} 条历史（约 ~${result.shadowedTokenCount} tokens）—— 未调用 LLM。`
        : `Compacted ${result.shadowedSeqs.length} history items (~${result.shadowedTokenCount} tokens) deterministically — no LLM call used.`,
      result.summarySeq,
    )
  } catch (error) {
    if (invocation.signal.aborted) return failure(errors.cancelled)
    if (error instanceof ManualCompactionError) return failure(errors[error.code] ?? error.message)
    throw error
  }
}

/** Dispatch one `/dcp` invocation. */
export async function executeDcp(ctx, invocation, engine, version) {
  const tokens = invocation.rawInput.trim().split(/\s+/).filter((token) => token.length > 0)
  const [rawSubcommand, ...rest] = tokens
  const usedChineseSubcommand = rawSubcommand !== undefined && ZH_SUBCOMMAND_SET.has(rawSubcommand)
  const lang = resolveLang(engine, usedChineseSubcommand)
  const subcommand = usedChineseSubcommand ? ZH_SUBCOMMANDS[rawSubcommand] : rawSubcommand
  const usage = USAGE[lang]

  if (subcommand === undefined) return compactNow(invocation, engine, lang)
  if (subcommand === 'compact') return compactNow(invocation, engine, lang)
  if (subcommand === 'prune') return pruneNow(invocation, engine, lang)
  if (subcommand === 'context') return contextText(invocation, engine, lang)
  if (subcommand === 'status') return success(statusText(engine, version, lang))
  if (subcommand === 'ui' || subcommand === 'panel') {
    if (engine?.uiSurface?.active) {
      engine.uiSurface.openPanel()
      return success(lang === 'zh' ? '已打开 DCP 压缩面板。' : 'Opened DCP Compaction panel.')
    }
    return success(statusText(engine, version, lang))
  }
  if (subcommand === 'help' || subcommand === '--help' || subcommand === '-h') return success(usage)
  if (subcommand === 'set') {
    if (rest.length < 2) return failure(usage)
    const outcome = applySet(engine, rest[0], rest.slice(1).join(' '), lang)
    if (!/^[\w.]+ = /.test(outcome)) return failure(outcome)
    const persistHint = lang === 'zh'
      ? `持久化请写入 ~/.dsh/cordis.patch.yml（或在左侧栏 DCP 压缩实时修改）：`
      : `persist across restarts in ~/.dsh/cordis.patch.yml (or edit live in the sidebar DCP panel):`
    let persistedValue = rest.slice(1).join(' ')
    if (rest[0] === 'mode') {
      const normalized = outcome.match(/^mode = (auto|manual)/)
      if (normalized) persistedValue = normalized[1]
    }
    return success(
      `${outcome}\n${persistHint}\n  - id: dsh-dcp\n    name: ${engine.pluginPath ?? '@aiwayds/dsh-dcp'}\n    config:\n      ${rest[0]}: ${persistedValue}`,
    )
  }
  return failure(
    lang === 'zh'
      ? `未知子命令 "${rawSubcommand}"\n${usage}`
      : `unknown subcommand "${rawSubcommand}"\n${usage}`,
  )
}

/**
 * Register `/dcp` on the host command registry.
 * @returns {() => void} disposer for cordis effect teardown.
 */
export function registerDcpCommand(ctx, engine, version) {
  return ctx.commands.register({
    name: 'dcp',
    description: 'dsh-dcp: 立即确定性压缩（零 LLM）/ compact now — /dcp 帮助 | /dcp --help',
    input: { hint: '[compact|prune|context|status|ui|help|set <k> <v> | 压缩|剪枝|上下文|状态|面板|帮助|设置]' },
    handler: (invocation) => executeDcp(ctx, invocation, engine, version),
  })
}
