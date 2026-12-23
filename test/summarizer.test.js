import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import {
  clip,
  parseCheckpointSections,
  extractFacts,
  composeSummary,
  summarizeDeterministically,
  estimateTextTokens,
  estimateMessageTokens,
  noticeText,
  SECTIONS,
} from '../lib/summarizer.js'

/** Minimal message builders matching dsh-llm runtime shapes (dsh 0.1.7 model:
 * tool results are role-'tool' messages; checkpoints carry kind
 * 'compact-checkpoint'). */
/** @type {(text: string) => any} */
const user = (text) => ({ id: 'u', role: 'user', content: [{ type: 'text', text }], source: { kind: 'user' } })
/** @type {(text: string) => any} */
const checkpoint = (text) => ({
  id: 'c', role: 'user', content: [{ type: 'text', text }], source: { kind: 'compact-checkpoint', compactionId: 'sim-1' },
})
/** @type {(blocks: any) => any} */
const assistant = (blocks) => ({
  id: 'a', role: 'assistant', content: blocks, source: { kind: 'model', provider: 'p', model: 'm' },
})
/** @type {(id: string, name: string, args: any) => any} */
const toolCall = (id, name, args) => ({ type: 'tool-call', id, name, arguments: JSON.stringify(args) })
/** @type {(callId: string, lines: string[], isError?: boolean) => any} */
const toolResult = (callId, lines, isError = false) => ({
  id: 'r', role: 'tool', toolCallId: callId, isError,
  content: lines.map((text) => ({ type: 'text', text })), source: { kind: 'tool', callId },
})

/** chars/4 estimator, same shape as the host meter's documented heuristic. */
const estimate = (message) => Math.ceil(JSON.stringify(message.content ?? []).length / 4)
const dcp = { dedup: true, purgeErrors: true, maxItems: 10, maxItemChars: 200, maxSummaryTokens: 2048, language: 'en' }

function sampleRegion() {
  return [
    user('Fix the login page redirect bug and update the README.'),
    assistant([
      { type: 'text', text: 'Reading the auth module first.\n- [ ] add regression test\n- [x] reproduce locally' },
      toolCall('c1', 'fs.read', { file_path: '/app/src/auth/login.ts' }),
    ]),
    toolResult('c1', ['export function login() { … 400 lines … }']),
    assistant([toolCall('c2', 'bash', { command: 'git log --oneline -5' })]),
    toolResult('c2', ['abc123 fix callback\nabc000 init']),
    assistant([toolCall('c3', 'fs.edit', { file_path: '/app/src/auth/login.ts' })]),
    toolResult('c3', ['applied']),
    assistant([
      { type: 'text', text: 'The edit landed; running the same search again to double-check.' },
      toolCall('c4', 'fs.search', { pattern: 'redirect', path: '/app/src' }),
    ]),
    toolResult('c4', ['found 3 matches']),
    assistant([toolCall('c5', 'fs.search', { pattern: 'redirect', path: '/app/src' })]),
    toolResult('c5', ['found 3 matches']),
    assistant([toolCall('c6', 'fs.read', { file_path: '/app/missing/deps.lock' })]),
    toolResult('c6', ['ENOENT: no such file or directory, open \'/app/missing/deps.lock\''], true),
    assistant([{ type: 'text', text: 'Done with the code change; README next.' }]),
  ]
}

test('clip collapses whitespace and caps length', () => {
  assert.equal(clip('a  b\n\t c', 100), 'a b c')
  assert.equal(clip('x'.repeat(50), 10).length, 10)
  assert.ok(clip('x'.repeat(50), 10).endsWith('…'))
})

test('parseCheckpointSections splits prior checkpoints by header', () => {
  const sections = parseCheckpointSections(
    `preamble\n\n<compacted-summary>\n## Primary Request and Intent\n- first\n- second\n\n## Current Work\n- stale\n</compacted-summary>`,
  )
  assert.deepEqual(sections.get('Primary Request and Intent'), ['first', 'second'])
  assert.deepEqual(sections.get('Current Work'), ['stale'])
})

test('extractFacts collects intents, files, commands, errors, todos, dups', () => {
  const facts = extractFacts(sampleRegion())
  assert.equal(facts.messageCount, 14)
  assert.equal(facts.intents.length, 1)
  assert.ok(facts.intents[0].includes('login page redirect'))
  assert.equal(facts.files.get('/app/src/auth/login.ts').reads, 1)
  assert.equal(facts.files.get('/app/src/auth/login.ts').writes, 1)
  assert.deepEqual(facts.commands, ['git log --oneline -5'])
  assert.equal(facts.errors.length, 1)
  assert.ok(facts.errors[0].includes('ENOENT'))
  assert.deepEqual(facts.pendingTodos, ['add regression test'])
  assert.equal(facts.toolCallCount, 6)
  const dup = [...facts.dupCounts.values()].find((entry) => entry.count > 1)
  assert.equal(dup.count, 2)
  assert.equal(dup.name, 'fs.search')
  assert.ok(facts.lastAssistantText.includes('README next'))
})

test('extractFacts carries prior checkpoint sections separately', () => {
  const prior = checkpoint(
    '<compacted-summary>\n## Primary Request and Intent\n- migrate the billing service\n\n## Next Step\n- stale step\n</compacted-summary>',
  )
  const facts = extractFacts([prior, user('continue')])
  assert.deepEqual(facts.carried.get('Primary Request and Intent'), ['migrate the billing service'])
  assert.deepEqual(facts.intents, ['continue'])
})

test('composeSummary renders all sections in canonical order', () => {
  const facts = extractFacts(sampleRegion())
  const text = composeSummary(facts, dcp)
  const headers = [...text.matchAll(/^## (.+)$/gm)].map((match) => match[1])
  assert.deepEqual(headers, [
    SECTIONS.intent, SECTIONS.concepts, SECTIONS.files, SECTIONS.errors,
    SECTIONS.todos, SECTIONS.current, SECTIONS.next, SECTIONS.context,
  ])
  assert.ok(text.includes('- /app/src/auth/login.ts — W×1 R×1'))
  assert.ok(text.includes('fs.search'))
  assert.ok(text.includes('ran 2x'))
  assert.ok(text.includes('Next Step') && text.includes('add regression test'))
})

test('composeSummary merges carried checkpoint facts and drops stale ones', () => {
  const prior = checkpoint(
    '<compacted-summary>\n## Primary Request and Intent\n- migrate the billing service\n\n## Files and Code\n- /old/path.ts — R×3\n\n## Current Work\n- stale\n</compacted-summary>',
  )
  const facts = extractFacts([prior, ...sampleRegion()])
  const text = composeSummary(facts, dcp)
  assert.ok(text.includes('migrate the billing service'))
  assert.ok(text.includes('/old/path.ts — R×3'))
  assert.ok(!text.includes('stale'))
  // current work reflects the fresh tail, not the checkpoint
  const currentSection = text.split('## Current Work')[1].split('##')[0]
  assert.ok(currentSection.includes('README next'))
})

test('composeSummary elides old errors when purgeErrors keeps the recent ones', () => {
  const messages = []
  for (let index = 0; index < 15; index += 1) {
    messages.push(assistant([toolCall(`e${index}`, 'bash', { command: `step ${index}` })]))
    messages.push(toolResult(`e${index}`, [`Error ${index}: boom`], true))
  }
  const facts = extractFacts(messages)
  const text = composeSummary(facts, { ...dcp, maxItems: 3 })
  assert.ok(text.includes('Error 14: boom'))
  assert.ok(text.includes('elided'))
  assert.ok(!text.includes('Error 0: boom'))
})

test('summarizeDeterministically is stable and zero-LLM', () => {
  const input = { messages: sampleRegion() }
  const first = summarizeDeterministically(input, dcp, estimate)
  const second = summarizeDeterministically(input, dcp, estimate)
  assert.deepEqual(first, second)
  assert.equal(first.provider, 'dsh-dcp')
  assert.equal(first.model, 'deterministic-v1')
  assert.equal(first.summary.length, 1)
  assert.equal(first.summary[0].type, 'text')
  assert.ok(first.summary[0].text.length > 100)
})

test('summarizeDeterministically degrades to terse output under a tight budget', () => {
  const input = { messages: [...sampleRegion(), ...sampleRegion()] }
  const tight = { ...dcp, maxSummaryTokens: 120 }
  const result = summarizeDeterministically(input, tight, estimate)
  assert.ok(estimate({ role: 'user', content: result.summary, source: { kind: 'user' } }) <= 120 * 1.35)
  assert.ok(result.summary[0].text.includes('dsh-dcp'))
})

test('zh language switches filler text, keeps section anchors', () => {
  const text = composeSummary(extractFacts([user('继续修 bug')]), { ...dcp, language: 'zh' })
  assert.ok(text.includes('（无）'))
  assert.ok(text.includes('## Primary Request and Intent'))
  assert.ok(text.includes('继续修 bug'))
})

/** Region with duplicate tool calls; which tools duplicate is selectable. */
function duplicateRegion(duplicates = ['edit', 'search']) {
  const messages = [user('Reproduce duplicate tool calls.')]
  if (duplicates.includes('edit')) {
    messages.push(
      assistant([toolCall('p1', 'fs.edit', { file_path: '/app/src/a.ts' })]),
      toolResult('p1', ['applied']),
      assistant([toolCall('p2', 'fs.edit', { file_path: '/app/src/a.ts' })]),
      toolResult('p2', ['applied']),
    )
  }
  if (duplicates.includes('search')) {
    messages.push(
      assistant([toolCall('p3', 'fs.search', { pattern: 'needle', path: '/app/src' })]),
      toolResult('p3', ['found 1 match']),
      assistant([toolCall('p4', 'fs.search', { pattern: 'needle', path: '/app/src' })]),
      toolResult('p4', ['found 1 match']),
    )
  }
  return messages
}

test('protectedTools skips dedup note for write tools under default config', () => {
  const facts = extractFacts(duplicateRegion())
  const text = composeSummary(facts, { ...dcp, protectedTools: ['write', 'edit', 'apply_patch'] })
  // fs.search duplicates still get annotated…
  assert.ok(text.includes('ran 2x'))
  // …while fs.edit duplicates are protected and get no dedup note
  assert.ok(!text.includes('fs.edit('))
})

test('protectedTools suppresses dedup for a custom-matched tool name', () => {
  const facts = extractFacts(duplicateRegion(['search']))
  const text = composeSummary(facts, { ...dcp, protectedTools: ['search'] })
  assert.ok(!text.includes('ran 2x'))
  assert.ok(!text.includes('fs.edit('))
})

test('protectedTools [] restores dedup annotation for write tools', () => {
  const facts = extractFacts(duplicateRegion(['edit']))
  const text = composeSummary(facts, { ...dcp, protectedTools: [] })
  assert.ok(text.includes('ran 2x'))
  assert.ok(text.includes('fs.edit('))
})

test('estimateTextTokens prices CJK at ~2 chars/token and ASCII at 4', () => {
  assert.equal(estimateTextTokens('你好世界'), 2)          // 4 CJK chars / 2
  assert.equal(estimateTextTokens('abcdefgh'), 2)          // 8 ASCII / 4
  assert.equal(estimateTextTokens('你好 world!'), 3)       // 2 CJK + 6 ASCII → ceil(1 + 1.5)
  // ascii mode replicates the host meter exactly (flat 4 chars/token)
  assert.equal(estimateTextTokens('你好世界', 'ascii'), 1)
  assert.equal(estimateTextTokens('abcdefgh', 'ascii'), 2)
  assert.equal(estimateTextTokens('abc', 'ascii'), 1)
})

test('estimateMessageTokens prices tool results through role-tool messages', () => {
  const call = {
    id: 'm', role: 'assistant',
    content: [
      { type: 'text', text: '你好' },
      { type: 'tool-call', id: 'c', name: 'bash', arguments: '{"command":"测试"}' },
    ],
    source: { kind: 'model', provider: 'p', model: 'm' },
  }
  const result = {
    id: 'r', role: 'tool', toolCallId: 'c', isError: false,
    content: [{ type: 'text', text: '结果' }], source: { kind: 'tool', callId: 'c' },
  }
  // CJK: 你好+测试+结果 = 6 CJK chars (3 tokens) + JSON/ASCII wrapper (~14 chars → 4 tokens)
  assert.equal(estimateMessageTokens(call, 'cjk') + estimateMessageTokens(result, 'cjk'), 7)
  // host-style flat pricing: 18 + 2 chars total → ceil(18/4) + 1 = 6
  assert.equal(estimateMessageTokens(call, 'ascii') + estimateMessageTokens(result, 'ascii'), 6)
})

test('zh language enables Chinese error and todo rules; en ignores them', () => {
  const msgs = /** @type {any} */ ([
    { id: '0', role: 'user', content: [{ type: 'text', text: '部署失败了，帮我看看' }], source: { kind: 'user' } },
    { id: '1', role: 'assistant', content: [{ type: 'text', text: '检查日志\n待办：写个复现脚本' }], source: { kind: 'model', provider: 'p', model: 'm' } },
    { id: '2', role: 'assistant', content: [{ type: 'tool-call', id: 'c1', name: 'bash', arguments: '{"command":"cat log"}' }], source: { kind: 'model', provider: 'p', model: 'm' } },
    { id: '3', role: 'tool', toolCallId: 'c1', isError: false, content: [{ type: 'text', text: '找不到模块：build/out.js' }], source: { kind: 'tool', callId: 'c1' } },
  ])
  const zhFacts = extractFacts(msgs, 'zh')
  assert.ok(zhFacts.errors.some((line) => line.includes('找不到模块')))
  assert.ok(zhFacts.pendingTodos.includes('写个复现脚本'))
  const enFacts = extractFacts(msgs, 'en')
  assert.equal(enFacts.errors.length, 0)
  assert.equal(enFacts.pendingTodos.length, 0)
})

test('injected host context is skipped from intents', () => {
  const msgs = [
    user('hi'),
    { id: 's', role: 'user', content: [{ type: 'text', text: 'Current runtime context. This snapshot supersedes earlier snapshots.' }], source: { kind: 'runtime-context', form: 'snapshot', sections: [] } },
    { id: 'c', role: 'user', content: [{ type: 'text', text: '<system-reminder> skill catalog body' }], source: { kind: 'skill-catalog', form: 'catalog', entries: [] } },
    { id: 'i', role: 'user', content: [{ type: 'text', text: '<system-reminder> AGENTS.md instructions body' }], source: { kind: 'agent-instructions', form: 'instructions', changes: [] } },
    user('请修复主题'),
  ]
  const facts = extractFacts(msgs)
  assert.deepEqual(facts.intents, ['hi', '请修复主题'])
  assert.equal(facts.lastUserText, '请修复主题')
})

test('notice messages use the producer one-line summary as intent', () => {
  const msgs = [
    { id: 'n', role: 'user', content: [{ type: 'text', text: 'VERY long subagent closing message body that we do not want verbatim' }], source: { kind: 'subagent-settled', form: 'notice', summary: 'Background subagent abc failed before it finished.' } },
    user('继续'),
  ]
  const facts = extractFacts(msgs)
  assert.deepEqual(facts.intents, ['Background subagent abc failed before it finished.', '继续'])
  assert.equal(facts.lastUserText, '继续')
})

test('tokenEstimate cjk keeps CJK summaries inside their real-token budget; ascii balloons', () => {
  const intents = Array.from({ length: 40 }, (_, i) => ({
    id: `u${i}`,
    role: 'user',
    content: [{ type: 'text', text: `第${i}号任务：请修复模块的登录重定向与角色权限配置问题，并补充单元测试` }],
    source: { kind: 'user' },
  }))
  const filler = {
    id: 'f',
    role: 'tool',
    toolCallId: 'c',
    isError: false,
    content: [{ type: 'text', text: 'lorem ipsum dolor sit amet consectetur adipiscing elit '.repeat(50) }],
    source: { kind: 'tool', callId: 'c' },
  }
  const region = /** @type {any} */ ([...intents, filler])
  const dcpCfg = { dedup: true, purgeErrors: true, maxItems: 100, maxItemChars: 200, maxSummaryTokens: 2048, language: 'zh', protectedTools: [] }
  const cjk = summarizeDeterministically({ messages: region }, { ...dcpCfg, tokenEstimate: 'cjk' }).summary[0].text
  const ascii = summarizeDeterministically({ messages: region }, { ...dcpCfg, tokenEstimate: 'ascii' }).summary[0].text

  // the real-token budget the plugin promises to respect
  const regionReal = region.reduce((sum, m) => sum + estimateMessageTokens(m, 'cjk'), 0)
  const budgetReal = Math.min(2048, Math.floor(regionReal * 0.45))

  // cjk mode keeps the summary within that budget…
  assert.ok(estimateTextTokens(cjk, 'cjk') <= budgetReal + 1)
  // …while ascii mode (host heuristic) underprices CJK and lets the summary balloon past it
  assert.ok(estimateTextTokens(ascii, 'cjk') > estimateTextTokens(cjk, 'cjk'))
  const bullets = (text) => (text.match(/- 第/g) ?? []).length
  assert.ok(bullets(ascii) > bullets(cjk))
  // both still carry the most recent intent
  assert.ok(cjk.includes('第39号任务'))
})

test('extractFacts ignores dsh-dcp notice rows; noticeText stays bounded-shape', () => {
  const messages = /** @type {any} */ ([
    { id: 'u1', role: 'user', content: [{ type: 'text', text: '修一下CI' }], source: { kind: 'user' } },
    {
      id: 'n1', role: 'user',
      content: [{ type: 'text', text: 'dcp: 已压缩 87 条历史（约 23456 tokens，auto）' }],
      source: { kind: 'dsh-dcp', form: 'notice', summary: 'dcp: 已压缩 87 条历史（约 23456 tokens，auto）' },
    },
    {
      id: 'n2', role: 'user',
      content: [{ type: 'text', text: 'dcp: 已压缩 5 条历史（约 99 tokens，manual）' }],
      // session-format V3→V4 migrates pre-0.1.7 notice rows to this kind
      source: { kind: 'plugin:dsh-dcp', form: 'notice', summary: 'dcp: 已压缩 5 条历史（约 99 tokens，manual）' },
    },
  ])
  const facts = extractFacts(messages, 'zh')
  assert.deepEqual(facts.intents, ['修一下CI'])

  const en = noticeText('en', 87, 23456, 'auto')
  const zh = noticeText('zh', 87, 23456, 'round')
  assert.ok(en.includes('87') && en.includes('23456') && en.includes('auto'))
  assert.ok(zh.includes('已压缩') && zh.includes('round'))
  assert.equal(noticeText('zh', 1, 2), 'dcp: 已压缩 1 条历史（约 2 tokens，auto）')
})

test('canonical tool signatures dedup calls with reordered JSON keys and null fields', () => {
  const msgs = [
    assistant([toolCall('c1', 'fs.read', { file_path: '/app/a.ts', offset: 1, limit: null })]),
    toolResult('c1', ['content']),
    assistant([toolCall('c2', 'fs.read', { offset: 1, file_path: '/app/a.ts' })]),
    toolResult('c2', ['content']),
  ]
  const facts = extractFacts(msgs)
  assert.equal(facts.dupCounts.size, 1)
  const only = [...facts.dupCounts.values()][0]
  assert.equal(only.count, 2)
})

test('extractFacts extracts multi-file paths from apply_patch and multiedit', () => {
  const msgs = [
    assistant([
      toolCall('p1', 'apply_patch', {
        patchText: '*** Begin Patch\n*** Update File: src/a.ts\n*** Add File: src/b.ts\n*** End Patch',
      }),
      toolCall('p2', 'multiedit', {
        edits: [{ filePath: 'src/c.ts' }, { filePath: 'src/d.ts' }],
      }),
    ]),
  ]
  const facts = extractFacts(msgs)
  for (const p of ['src/a.ts', 'src/b.ts', 'src/c.ts', 'src/d.ts']) {
    assert.ok(facts.files.has(p), `expected ${p} in facts.files`)
  }
})

test('composeSummary carries unfinished Pending Jobs and drops checked-off items', () => {
  const prior = checkpoint(
    '<compacted-summary>\n## Pending Jobs\n- keep me\n- finish me\n</compacted-summary>',
  )
  const msgs = [
    prior,
    assistant([{ type: 'text', text: '- [x] finish me\n- [ ] new task' }]),
  ]
  const text = composeSummary(extractFacts(msgs), dcp)
  const todoSection = text.split('## Pending Jobs')[1].split('##')[0]
  assert.ok(todoSection.includes('keep me'))
  assert.ok(todoSection.includes('new task'))
  assert.ok(!todoSection.includes('finish me'))
})

test('composeSummary sorts protected and written files before read-only files', () => {
  const msgs = [
    assistant([
      toolCall('r1', 'fs.read', { file_path: 'docs/readme.md' }),
      toolCall('w1', 'fs.edit', { file_path: 'src/core.ts' }),
      toolCall('r2', 'fs.read', { file_path: 'AGENTS.md' }),
    ]),
  ]
  const text = composeSummary(extractFacts(msgs), { ...dcp, maxItems: 2, protectedFilePatterns: ['AGENTS.md'] })
  const filesSection = text.split('## Files and Code')[1].split('##')[0]
  assert.ok(filesSection.indexOf('AGENTS.md') < filesSection.indexOf('src/core.ts'))
  assert.ok(!filesSection.includes('docs/readme.md'))
})

test('isError extraction picks matching error line over banner lines', () => {
  const msgs = [
    assistant([toolCall('b1', 'bash', { command: 'npm test' })]),
    toolResult('b1', ['> pkg@1.0.0 test\n> node --test\nAssertionError: FAILED expected 1 == 2'], true),
  ]
  const facts = extractFacts(msgs)
  assert.equal(facts.errors.length, 1)
  assert.ok(facts.errors[0].includes('FAILED'))
  assert.ok(!facts.errors[0].includes('pkg@1.0.0'))
})

test('composeSummary surfaces up to 3 recent distinct commands in Critical Context', () => {
  const msgs = [
    assistant([toolCall('c1', 'bash', { command: 'git status' })]),
    assistant([toolCall('c2', 'bash', { command: 'npm test' })]),
    assistant([toolCall('c3', 'bash', { command: 'npm test' })]),
    assistant([toolCall('c4', 'bash', { command: 'npm run check' })]),
  ]
  const text = composeSummary(extractFacts(msgs), dcp)
  assert.ok(text.includes('Recent commands: git status | npm test | npm run check'))
})

test('CJK hard-truncation stays within targetTokens without splitting surrogate pairs', () => {
  const msgs = Array.from({ length: 60 }, (_, i) =>
    user(`任务${i}：修复中文摘要预算截断与 emoji 🚀 边界问题`),
  )
  const tight = { ...dcp, language: 'zh', tokenEstimate: 'cjk', maxSummaryTokens: 60 }
  const result = summarizeDeterministically({ messages: msgs }, tight)
  const summary = result.summary[0].text
  assert.ok(estimateTextTokens(summary, 'cjk') <= 60)
  // Verify no lone surrogates remain
  for (let i = 0; i < summary.length; i += 1) {
    const code = summary.charCodeAt(i)
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = summary.charCodeAt(i + 1)
      assert.ok(next >= 0xdc00 && next <= 0xdfff, 'no dangling high surrogate')
      i += 1
    }
  }
})

test('summarizeDeterministically returns an empty summary for empty input', () => {
  const expected = {
    summary: [{ type: 'text', text: '' }],
    provider: 'dsh-dcp',
    model: 'deterministic-v1',
  }
  assert.deepEqual(summarizeDeterministically({ messages: [] }), expected)
  assert.deepEqual(summarizeDeterministically({ messages: [] }, dcp), expected)
})

test('summarizeDeterministically rejects invalid maxSummaryTokens values with TypeError', () => {
  const input = { messages: sampleRegion() }
  for (const value of [0, -1, 1.5, '2048']) {
    assert.throws(
      () => summarizeDeterministically(input, { ...dcp, maxSummaryTokens: value }),
      (/** @type {any} */ error) =>
        error instanceof TypeError
        && error.message.includes('maxSummaryTokens')
        && error.message.includes(String(value)),
      `maxSummaryTokens=${String(value)} must throw TypeError naming the field and value`,
    )
  }
})

test('summarizeDeterministically keeps the 40-codepoint floor under maxSummaryTokens 1', () => {
  const result = summarizeDeterministically({ messages: sampleRegion() }, { ...dcp, maxSummaryTokens: 1 })
  const points = [...result.summary[0].text]
  assert.ok(points.length <= 40, `expected <= 40 code points, got ${points.length}`)
  assert.ok(points.length > 0)
})

test('summarizeDeterministically fills defaults for partial or omitted dcp config', () => {
  const input = { messages: sampleRegion() }
  const baseline = summarizeDeterministically(input, {
    dedup: true,
    purgeErrors: true,
    maxItems: 10,
    maxItemChars: 200,
    maxSummaryTokens: 2048,
    language: 'en',
    tokenEstimate: 'cjk',
    protectedTools: ['write', 'edit', 'apply_patch'],
    protectedFilePatterns: [],
  })
  for (const partial of [undefined, {}, { dedup: true }, { maxSummaryTokens: 2048 }, { language: 'en', tokenEstimate: 'cjk' }]) {
    const result = summarizeDeterministically(input, partial)
    assert.equal(result.provider, 'dsh-dcp')
    assert.ok(result.summary[0].text.length > 0)
    assert.ok(!result.summary[0].text.includes('NaN'), `no NaN budget for dcp=${JSON.stringify(partial)}`)
    assert.deepEqual(result, baseline, `partial dcp=${JSON.stringify(partial)} must match full defaults`)
  }
})

test('summarizeDeterministically rejects malformed input and dcp with TypeError', () => {
  const isTypeError = (field, value) => (/** @type {any} */ error) =>
    error instanceof TypeError && error.message.includes(field) && error.message.includes(value)
  assert.throws(() => summarizeDeterministically(/** @type {any} */ (null), dcp), isTypeError('input', 'null'), 'null input')
  assert.throws(() => summarizeDeterministically(/** @type {any} */ ({}), dcp), isTypeError('messages', 'undefined'), 'missing messages')
  assert.throws(() => summarizeDeterministically(/** @type {any} */ ({ messages: 'nope' }), dcp), isTypeError('messages', '"nope"'), 'non-array messages')
  assert.throws(() => summarizeDeterministically({ messages: sampleRegion() }, /** @type {any} */ ('nope')), isTypeError('dcp', '"nope"'), 'non-object dcp')
  assert.throws(() => summarizeDeterministically({ messages: sampleRegion() }, /** @type {any} */ (null)), isTypeError('dcp', 'null'), 'null dcp')
})

test('summarizeDeterministically rejects invalid language and tokenEstimate with TypeError', () => {
  const input = { messages: sampleRegion() }
  assert.throws(
    () => summarizeDeterministically(input, { ...dcp, language: 'fr' }),
    (/** @type {any} */ error) => error instanceof TypeError && error.message.includes('language') && error.message.includes('"fr"'),
  )
  assert.throws(
    () => summarizeDeterministically(input, { ...dcp, tokenEstimate: 'xxl' }),
    (/** @type {any} */ error) => error instanceof TypeError && error.message.includes('tokenEstimate') && error.message.includes('"xxl"'),
  )
})

test('summarizeDeterministically calls a custom estimator per message and on synthetic candidate messages', () => {
  const regionMessage = user('请修复登录页跳转问题并补充回归测试')
  const calls = /** @type {any[]} */ ([])
  const recordingEstimator = (/** @type {any} */ message) => {
    calls.push(message)
    return Math.ceil(JSON.stringify(message.content ?? []).length / 4)
  }
  summarizeDeterministically({ messages: [regionMessage] }, { maxSummaryTokens: 12 }, recordingEstimator)
  assert.equal(calls[0], regionMessage, 'first call receives the region message itself')
  assert.ok(calls.length >= 2, 'candidate summary text is estimated too')
  for (const call of calls.slice(1)) {
    assert.deepEqual(Object.keys(call).sort(), ['content', 'role', 'source'])
    assert.equal(call.role, 'user')
    assert.deepEqual(call.source, { kind: 'user' })
    assert.equal(call.content.length, 1)
    assert.equal(call.content[0].type, 'text')
    assert.equal(typeof call.content[0].text, 'string')
  }
})

test('summarizeDeterministically rejects non-finite estimator results with TypeError', () => {
  const input = { messages: sampleRegion() }
  for (const bad of [Number.NaN, Number.POSITIVE_INFINITY, /** @type {any} */ ('many')]) {
    assert.throws(
      () => summarizeDeterministically(input, dcp, () => bad),
      (/** @type {any} */ error) =>
        error instanceof TypeError
        && error.message.includes('estimateMessageLike')
        && (String(bad) === 'NaN' ? error.message.includes('NaN') : true),
    )
  }
})

test('summarizeDeterministically is deterministic without a custom estimator or full config', () => {
  const input = { messages: sampleRegion() }
  const first = summarizeDeterministically(input)
  const second = summarizeDeterministically(input)
  assert.deepEqual(first, second)
})

test('checkpoint predicate resolves through the package ./checkpoint subpath', async () => {
  const pkgUrl = new URL('../node_modules/@deepseek-ai/dsh-compaction/package.json', import.meta.url)
  const pkg = JSON.parse(readFileSync(pkgUrl, 'utf8'))
  assert.ok(pkg.exports['./checkpoint'], 'exports map declares ./checkpoint')
  const checkpointModule = await import('@deepseek-ai/dsh-compaction/checkpoint')
  assert.equal(typeof checkpointModule.isCompactCheckpointSource, 'function')
  assert.equal(checkpointModule.isCompactCheckpointSource(/** @type {any} */ ({ kind: 'compact-checkpoint', compactionId: 'c1' })), true)
  assert.equal(checkpointModule.isCompactCheckpointSource({ kind: 'user' }), false)
})

test('summarizeDeterministically rejects non-object message elements with their index', () => {
  const cases = [
    { message: null, type: 'null' },
    { message: 42, type: '42' },
    { message: [{ type: 'text', text: 'block list instead of message' }], type: '[' },
  ]
  for (const { message, type } of cases) {
    assert.throws(
      () => summarizeDeterministically({ messages: /** @type {any} */ ([user('hi'), user('ok'), message]) }, dcp),
      (/** @type {any} */ error) =>
        error instanceof TypeError
        && error.message.includes('messages[2]')
        && error.message.includes('object')
        && error.message.includes(type),
      `element ${JSON.stringify(message)} at index 2 must throw TypeError`,
    )
  }
})

test('summarizeDeterministically rejects messages without an array content field', () => {
  const missingContent = { id: 'm', role: 'user', source: { kind: 'user' } }
  assert.throws(
    () => summarizeDeterministically({ messages: /** @type {any} */ ([user('hi'), user('ok'), missingContent]) }, dcp),
    (/** @type {any} */ error) =>
      error instanceof TypeError
      && error.message.includes('messages[2].content')
      && error.message.includes('array')
      && error.message.includes('undefined'),
    'missing content must throw TypeError naming messages[2].content',
  )
  const stringContent = { id: 'm', role: 'assistant', content: 'plain string', source: { kind: 'model' } }
  assert.throws(
    () => summarizeDeterministically({ messages: /** @type {any} */ ([stringContent]) }, dcp),
    (/** @type {any} */ error) =>
      error instanceof TypeError
      && error.message.includes('messages[0].content')
      && error.message.includes('array')
      && error.message.includes('"plain string"'),
    'string content must throw TypeError naming messages[0].content',
  )
})

test('summarizeDeterministically still accepts valid messages and empty input after element checks', () => {
  assert.equal(summarizeDeterministically({ messages: [] }, dcp).summary[0].text, '')
  assert.equal(summarizeDeterministically({ messages: [user('hi')] }, dcp).provider, 'dsh-dcp')
})

test('summarizeDeterministically treats messages without source or with null source as ordinary messages', () => {
  for (const source of [undefined, null]) {
    const message = /** @type {any} */ ({ id: 'u', role: 'user', content: [{ type: 'text', text: 'plain request without producer metadata' }] })
    if (source !== undefined) message.source = source
    const result = summarizeDeterministically({ messages: [message] }, dcp, regionEstimator)
    const text = result.summary[0].text
    assert.equal(result.provider, 'dsh-dcp')
    assert.ok(text.includes('plain request without producer metadata'), `source=${String(source)} must be summarized as ordinary user text`)
  }
})

/** Pins region messages to a large token count while pricing synthetic summary candidates by size. */
const regionEstimator = (message) => (message.id === undefined ? estimate(message) : 10000)

function duplicateEditRegion() {
  return [
    user('Edit the same file twice'),
    assistant([toolCall('e1', 'fs.edit', { file_path: '/app/src/a.js' })]),
    toolResult('e1', ['applied']),
    assistant([toolCall('e2', 'fs.edit', { file_path: '/app/src/a.js' })]),
    toolResult('e2', ['applied']),
  ]
}

test('protectedTools default protects write tools while explicit [] restores the dedup note', () => {
  const region = duplicateEditRegion()
  const omitted = summarizeDeterministically({ messages: region }, { ...dcp }, regionEstimator).summary[0].text
  const explicitEmpty = summarizeDeterministically({ messages: region }, { ...dcp, protectedTools: [] }, regionEstimator).summary[0].text
  assert.ok(!omitted.includes('ran 2x'), 'omitting protectedTools must protect write/edit tools from dedup folding')
  assert.ok(explicitEmpty.includes('ran 2x'), 'protectedTools: [] must restore the dedup note')
})

test('summarizeDeterministically rejects a non-function estimator with TypeError', () => {
  assert.throws(
    () => summarizeDeterministically({ messages: sampleRegion() }, dcp, /** @type {any} */ ('x')),
    (/** @type {any} */ error) =>
      error instanceof TypeError
      && error.message.includes('estimateMessageLike must be a function')
      && error.message.includes('(got "x")'),
    'non-function estimator must throw TypeError naming the parameter and received value',
  )
})

test('summarizeDeterministically validates dcp and estimator before the empty-array early return', () => {
  assert.throws(
    () => summarizeDeterministically({ messages: [] }, { maxSummaryTokens: 0 }),
    (/** @type {any} */ error) => error instanceof TypeError && error.message.includes('maxSummaryTokens'),
    'empty messages with invalid dcp must still throw',
  )
  assert.throws(
    () => summarizeDeterministically({ messages: [] }, /** @type {any} */ (null)),
    (/** @type {any} */ error) => error instanceof TypeError && error.message.includes('dcp'),
    'empty messages with non-object dcp must still throw',
  )
  assert.throws(
    () => summarizeDeterministically({ messages: [] }, dcp, /** @type {any} */ ('x')),
    (/** @type {any} */ error) => error instanceof TypeError && error.message.includes('estimateMessageLike must be a function'),
    'empty messages with non-function estimator must still throw',
  )
})

test('summarizeDeterministically reports the offending estimator return value', () => {
  const input = { messages: sampleRegion() }
  const cases = [
    { value: Number.POSITIVE_INFINITY, rendered: 'Infinity' },
    { value: 'many', rendered: '"many"' },
  ]
  for (const { value, rendered } of cases) {
    assert.throws(
      () => summarizeDeterministically(input, dcp, () => /** @type {any} */ (value)),
      (/** @type {any} */ error) =>
        error instanceof TypeError
        && error.message.includes('estimateMessageLike must return a finite number')
        && error.message.includes(`(got ${rendered})`),
      `estimator returning ${String(value)} must include (got ${rendered})`,
    )
  }
})

test('summarizeDeterministically rejects non-object content blocks with their index', () => {
  const cases = [
    { block: null, rendered: 'null' },
    { block: 'x', rendered: '"x"' },
  ]
  for (const { block, rendered } of cases) {
    const message = /** @type {any} */ ({ role: 'user', content: [{ type: 'text', text: 'hi' }, block], source: { kind: 'user' } })
    assert.throws(
      () => summarizeDeterministically({ messages: [message] }, dcp),
      (/** @type {any} */ error) =>
        error instanceof TypeError
        && error.message.includes('messages[0].content[1]')
        && error.message.includes('must be an object')
        && error.message.includes(`(got ${rendered})`),
      `content block ${JSON.stringify(block)} must throw TypeError naming the index and value`,
    )
  }
})
