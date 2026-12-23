import { test } from 'node:test'
import assert from 'node:assert/strict'
import { ManualCompactionError } from '@deepseek-ai/dsh-compaction'
import { executeDcp } from '../lib/command.js'

function mockEngine() {
  return {
    dcp: { dedup: true, purgeErrors: true, maxItems: 10, maxItemChars: 200, maxSummaryTokens: 2048, language: 'en', tokenEstimate: 'cjk', protectedTools: [], roundInterval: 50, notice: true, onModelSwitch: 'notice', modelSwitchMinTokens: 32768, mode: 'auto' },
    config: Object.freeze({ thresholdRatio: 0.8, retainRatio: 0.16 }),
    dcpStats: { compactions: 2, shadowedTokens: 1234, lastAt: null },
    pluginPath: '/x/dsh-dcp/lib/index.js',
    sessionStatsOverview: /** @type {() => Array<{id: string, compactions: number, shadowedTokens: number}>} */ (() => []),
  }
}

const invocation = (rawInput, extra = {}) => ({
  rawInput, agent: {}, signal: new AbortController().signal, commandId: 'cmd1', ...extra,
})

const identityCtx = () => ({ compaction: { compactNow: async () => null } })
const compactionEngine = (compactNow) => ({ ...mockEngine(), compactNow })

test('/dcp with no arguments compacts now', async () => {
  const ok = { shadowedSeqs: [1, 2], shadowedTokenCount: 321, summarySeq: 7 }
  const result = await executeDcp({}, invocation(''), compactionEngine(async () => ok), '1.2.3')
  assert.equal(result.kind, 'success')
  assert.ok(result.text.includes('2 history items'))
  assert.equal(result.sourceEventSeq, 7)

  const empty = await executeDcp({}, invocation(''), compactionEngine(async () => null), '1.2.3')
  assert.ok(empty.text.includes('No compactable history'))
})

test('/dcp compact is the same seam as the bare command', async () => {
  const ok = { shadowedSeqs: [1], shadowedTokenCount: 5, summarySeq: 3 }
  const result = await executeDcp({}, invocation('   compact  '), compactionEngine(async () => ok), 'v')
  assert.equal(result.kind, 'success')
  assert.equal(result.sourceEventSeq, 3)
})

test('/dcp status shows the engine block', async () => {
  const result = await executeDcp(identityCtx(), invocation('status'), mockEngine(), '1.2.3')
  assert.equal(result.kind, 'success')
  assert.ok(result.text.includes('dsh-dcp 1.2.3'))
  assert.ok(result.text.includes('dedup=true'))
  assert.ok(result.text.includes('2 compactions'))
  assert.ok(result.text.includes('1234 tokens shadowed'))
})

test('/dcp status lists per-session compactions for compacted sessions', async () => {
  const engine = mockEngine()
  engine.sessionStatsOverview = () => [
    { id: 'top', compactions: 2, shadowedTokens: 444 },
    { id: 'child', compactions: 1, shadowedTokens: 22 },
  ]
  const result = await executeDcp(identityCtx(), invocation('status'), engine, '1.2.3')
  assert.equal(result.kind, 'success')
  assert.ok(result.text.includes('per-session: top (2 compactions, ~444 tokens), child (1 compaction, ~22 tokens)'))
})

test('/dcp status omits the per-session line when nothing has compacted', async () => {
  const result = await executeDcp(identityCtx(), invocation('status'), mockEngine(), '1.2.3')
  assert.ok(!result.text.includes('per-session:'))
})

test('/dcp status caps the per-session line at 10 sessions with +N more', async () => {
  const engine = mockEngine()
  engine.sessionStatsOverview = () =>
    Array.from({ length: 11 }, (_, i) => ({ id: `session-${i + 1}`, compactions: 1, shadowedTokens: 10 }))
  const result = await executeDcp(identityCtx(), invocation('status'), engine, '1.2.3')
  assert.ok(result.text.includes('per-session: session-1'))
  assert.ok(result.text.includes('session-10'))
  assert.ok(!result.text.includes('session-11'), 'the 11th session is capped off the line')
  assert.ok(result.text.includes('+1 more'))
})

test('/dcp status shows no +N more when exactly 10 sessions compacted', async () => {
  const engine = mockEngine()
  engine.sessionStatsOverview = () =>
    Array.from({ length: 10 }, (_, i) => ({ id: `session-${i + 1}`, compactions: 1, shadowedTokens: 10 }))
  const result = await executeDcp(identityCtx(), invocation('status'), engine, '1.2.3')
  assert.ok(result.text.includes('session-10'))
  assert.ok(!result.text.includes('more'), 'exactly 10 sessions fit with no +N more')
})

test('/dcp help and unknown subcommands', async () => {
  for (const verb of ['help', '--help', '-h']) {
    const help = await executeDcp(identityCtx(), invocation(verb), mockEngine(), '1.2.3')
    assert.equal(help.kind, 'success', `${verb} shows help`)
    assert.ok(help.text.includes('/dcp compact'))
    assert.ok(help.text.includes('/dcp status'))
  }
  const unknown = await executeDcp(identityCtx(), invocation('frobnicate'), mockEngine(), '1.2.3')
  assert.equal(unknown.kind, 'error')
  assert.ok(unknown.text.includes('unknown subcommand'))
})

test('/dcp set adjusts booleans, numbers, language, thresholdRatio', async () => {
  const engine = mockEngine()
  assert.equal((await executeDcp(identityCtx(), invocation('set dedup off'), engine, 'v')).kind, 'success')
  assert.equal(engine.dcp.dedup, false)
  await executeDcp(identityCtx(), invocation('set dedup on'), engine, 'v')
  assert.equal(engine.dcp.dedup, true)
  await executeDcp(identityCtx(), invocation('set maxItems 5'), engine, 'v')
  assert.equal(engine.dcp.maxItems, 5)
  await executeDcp(identityCtx(), invocation('set language zh'), engine, 'v')
  assert.equal(engine.dcp.language, 'zh')
  await executeDcp(identityCtx(), invocation('set tokenEstimate ascii'), engine, 'v')
  assert.equal(engine.dcp.tokenEstimate, 'ascii')
  const badMode = await executeDcp(identityCtx(), invocation('set tokenEstimate auto'), engine, 'v')
  assert.equal(badMode.kind, 'error')
  await executeDcp(identityCtx(), invocation('set thresholdRatio 0.7'), engine, 'v')
  assert.equal(engine.config.thresholdRatio, 0.7)
})

test('/dcp set adjusts roundInterval and notice', async () => {
  const engine = mockEngine()
  await executeDcp(identityCtx(), invocation('set roundInterval 100'), engine, 'v')
  assert.equal(engine.dcp.roundInterval, 100)
  const disable = await executeDcp(identityCtx(), invocation('set roundInterval 0'), engine, 'v')
  assert.equal(disable.kind, 'success')
  assert.ok(disable.text.includes('disabled'))
  assert.equal(engine.dcp.roundInterval, 0)
  const bad = await executeDcp(identityCtx(), invocation('set roundInterval -1'), engine, 'v')
  assert.equal(bad.kind, 'error')
  assert.ok(bad.text.includes('0 or a positive integer'))
  await executeDcp(identityCtx(), invocation('set notice off'), engine, 'v')
  assert.equal(engine.dcp.notice, false)
  const status = await executeDcp(identityCtx(), invocation('status'), engine, 'v')
  assert.ok(status.text.includes('roundInterval=0'))
  assert.ok(status.text.includes('notice=false'))
})

test('/dcp set mode accepts auto/manual and Chinese aliases, and rejects other values', async () => {
  const engine = mockEngine()
  const manual = await executeDcp(identityCtx(), invocation('set mode manual'), engine, 'v')
  assert.equal(manual.kind, 'success')
  assert.equal(engine.dcp.mode, 'manual')
  assert.ok(manual.text.includes('mode = manual'))
  assert.ok(manual.text.includes('mode: manual'))
  assert.ok(manual.text.includes('cordis.patch.yml'))

  const zhManual = await executeDcp(identityCtx(), invocation('set mode 手动'), engine, 'v')
  assert.equal(zhManual.kind, 'success')
  assert.equal(engine.dcp.mode, 'manual')
  assert.ok(zhManual.text.includes('mode: manual'), 'snippet uses the canonical value for the alias')

  const auto = await executeDcp(identityCtx(), invocation('set mode auto'), engine, 'v')
  assert.equal(auto.kind, 'success')
  assert.equal(engine.dcp.mode, 'auto')
  const zhAuto = await executeDcp(identityCtx(), invocation('设置 mode 自动'), engine, 'v')
  assert.equal(zhAuto.kind, 'success')
  assert.equal(engine.dcp.mode, 'auto')

  const badEn = await executeDcp(identityCtx(), invocation('set mode sometimes'), engine, 'v')
  assert.equal(badEn.kind, 'error')
  assert.ok(badEn.text.includes('auto or manual'))
  const zhEngine = { ...mockEngine(), dcp: { ...mockEngine().dcp, language: 'zh' } }
  const badZh = await executeDcp(identityCtx(), invocation('设置 mode 乱写'), zhEngine, 'v')
  assert.equal(badZh.kind, 'error')
  assert.ok(badZh.text.includes('auto 或 manual'))

  const enHelp = await executeDcp(identityCtx(), invocation('help'), engine, 'v')
  assert.ok(enHelp.text.includes('mode accepts auto/manual'))
  const zhHelp = await executeDcp(identityCtx(), invocation('帮助'), engine, 'v')
  assert.ok(zhHelp.text.includes('mode 可选 auto 或 manual'))
})

test('/dcp set adjusts onModelSwitch and modelSwitchMinTokens', async () => {
  const engine = mockEngine()
  const auto = await executeDcp(identityCtx(), invocation('set onModelSwitch auto'), engine, 'v')
  assert.equal(auto.kind, 'success')
  assert.equal(engine.dcp.onModelSwitch, 'auto')
  const badMode = await executeDcp(identityCtx(), invocation('set onModelSwitch sometimes'), engine, 'v')
  assert.equal(badMode.kind, 'error')
  assert.ok(badMode.text.includes('off/notice/auto'))

  const minTokens = await executeDcp(identityCtx(), invocation('set modelSwitchMinTokens 65536'), engine, 'v')
  assert.equal(minTokens.kind, 'success')
  assert.equal(engine.dcp.modelSwitchMinTokens, 65536)
  const zero = await executeDcp(identityCtx(), invocation('set modelSwitchMinTokens 0'), engine, 'v')
  assert.equal(zero.kind, 'success')
  assert.ok(zero.text.includes('disabled'))
  const badTokens = await executeDcp(identityCtx(), invocation('set modelSwitchMinTokens -5'), engine, 'v')
  assert.equal(badTokens.kind, 'error')

  const status = await executeDcp(identityCtx(), invocation('status'), engine, 'v')
  assert.ok(status.text.includes('onModelSwitch=auto'))
  assert.ok(status.text.includes('minTokens=0 (off)'))
})

test('/dcp set rejects bad input and guards retainRatio', async () => {
  const engine = mockEngine()
  const badKey = await executeDcp(identityCtx(), invocation('set nope 1'), engine, 'v')
  assert.equal(badKey.kind, 'error')
  assert.ok(badKey.text.includes('unknown key'))
  const badValue = await executeDcp(identityCtx(), invocation('set maxItems zero'), engine, 'v')
  assert.equal(badValue.kind, 'error')
  const badRatio = await executeDcp(identityCtx(), invocation('set thresholdRatio 0.1'), engine, 'v')
  assert.equal(badRatio.kind, 'error')
  assert.ok(badRatio.text.includes('retainRatio'))
  assert.equal(engine.config.thresholdRatio, 0.8)
})

test('/dcp set output includes a persistence snippet', async () => {
  const result = await executeDcp(identityCtx(), invocation('set dedup off'), mockEngine(), 'v')
  assert.ok(result.text.includes('cordis.patch.yml'))
  assert.ok(result.text.includes('/x/dsh-dcp/lib/index.js'))
  assert.ok(result.text.includes('dedup: off'))
})

test('/dcp compact maps results and classified failures', async () => {
  const ok = { shadowedSeqs: [1, 2, 3], shadowedTokenCount: 999, summarySeq: 42 }
  const withResult = await executeDcp(
    {}, invocation('compact'), compactionEngine(async () => ok), 'v',
  )
  assert.equal(withResult.kind, 'success')
  assert.ok(withResult.text.includes('3 history items'))
  assert.ok(withResult.text.includes('no LLM call'))
  assert.equal(withResult.sourceEventSeq, 42)

  const nullResult = await executeDcp({}, invocation('compact'), compactionEngine(async () => null), 'v')
  assert.ok(nullResult.text.includes('No compactable history'))

  const busy = await executeDcp(
    {}, invocation('compact'), compactionEngine(async () => { throw new ManualCompactionError('busy', 'x') }), 'v',
  )
  assert.equal(busy.kind, 'error')
  assert.ok(busy.text.includes('not idle'))

  const cancelled = await executeDcp(
    {}, invocation('compact', { signal: AbortSignal.abort() }),
    compactionEngine(async () => { throw new ManualCompactionError('cancelled', 'x') }), 'v',
  )
  assert.equal(cancelled.kind, 'error')
  assert.ok(cancelled.text.includes('cancelled'))
})

test('/dcp context reports token breakdown and reclaimable prune savings', async () => {
  const big = 'x'.repeat(600)
  const events = new Map([
    [1, { type: 'user/message', data: { message: { role: 'user', content: [{ type: 'text', text: 'check file' }] } } }],
    [2, { type: 'assistant/message', data: { message: { role: 'assistant', content: [{ type: 'tool-call', id: 'c1', name: 'fs.read', arguments: '{"path":"a.ts"}' }] } } }],
    [3, { type: 'tool/result', data: { message: { role: 'tool', toolCallId: 'c1', content: [{ type: 'text', text: big }] } } }],
    [4, { type: 'assistant/message', data: { message: { role: 'assistant', content: [{ type: 'tool-call', id: 'c2', name: 'fs.read', arguments: '{"path":"a.ts"}' }] } } }],
    [5, { type: 'tool/result', data: { message: { role: 'tool', toolCallId: 'c2', content: [{ type: 'text', text: big }] } } }],
  ])
  const session = {
    surface: { nodes: [1, 2, 3, 4, 5] },
    eventAt: (seq) => events.get(seq),
    deriveEventMessage: (ev) => ev.data.message,
    requestHeader: () => ({ config: { provider: 'openai', model: 'gpt-x' } }),
  }
  const engine = { ...mockEngine(), roundsOf: () => 2 }
  const res = await executeDcp(identityCtx(), invocation('context', { agent: { session } }), engine, '1.2.3')
  assert.equal(res.kind, 'success')
  assert.ok(res.text.includes('route=openai/gpt-x'))
  assert.ok(res.text.includes('5 nodes'))
  assert.ok(res.text.includes('1 duplicate'))
  assert.ok(res.text.includes('rounds since compaction: 2 / 50'))
})

test('/dcp prune runs engine.pruneNow and handles empty/busy results', async () => {
  const engine = {
    ...mockEngine(),
    pruneNow: async () => ({ prunedCount: 3, dupPruned: 2, errorPruned: 1, tokensSaved: 450 }),
  }
  const res = await executeDcp(identityCtx(), invocation('prune'), engine, '1.2.3')
  assert.equal(res.kind, 'success')
  assert.ok(res.text.includes('Pruned 3 tool results'))
  assert.ok(res.text.includes('2 duplicate, 1 stale error'))
  assert.ok(res.text.includes('450 tokens reclaimed'))

  engine.pruneNow = async () => ({ prunedCount: 0, dupPruned: 0, errorPruned: 0, tokensSaved: 0 })
  const empty = await executeDcp(identityCtx(), invocation('prune'), engine, '1.2.3')
  assert.equal(empty.kind, 'success')
  assert.ok(empty.text.includes('Nothing to prune'))

  engine.pruneNow = async () => { throw new ManualCompactionError('busy', 'busy') }
  const busy = await executeDcp(identityCtx(), invocation('prune'), engine, '1.2.3')
  assert.equal(busy.kind, 'error')
  assert.ok(busy.text.includes('not idle'))
})

test('/dcp set adjusts pruneBeforeCompact, purgeErrorTurns, headroomTokens, retainRatio, retainTokens', async () => {
  const engine = mockEngine()
  assert.equal((await executeDcp(identityCtx(), invocation('set pruneBeforeCompact off'), engine, 'v')).kind, 'success')
  assert.equal(engine.dcp.pruneBeforeCompact, false)
  assert.equal((await executeDcp(identityCtx(), invocation('set purgeErrorTurns 6'), engine, 'v')).kind, 'success')
  assert.equal(engine.dcp.purgeErrorTurns, 6)
  assert.equal((await executeDcp(identityCtx(), invocation('set headroomTokens 16384'), engine, 'v')).kind, 'success')
  assert.equal(/** @type {any} */ (engine.config).headroomTokens, 16384)
  assert.equal((await executeDcp(identityCtx(), invocation('set retainRatio 0.25'), engine, 'v')).kind, 'success')
  assert.equal(engine.config.retainRatio, 0.25)
  const badRetain = await executeDcp(identityCtx(), invocation('set retainRatio 0.9'), engine, 'v')
  assert.equal(badRetain.kind, 'error')
  assert.ok(badRetain.text.includes('below thresholdRatio'))
  assert.equal((await executeDcp(identityCtx(), invocation('set retainTokens 4096'), engine, 'v')).kind, 'success')
  assert.equal(/** @type {any} */ (engine.config).retainTokens, 4096)
})

test('/dcp supports Chinese subcommands, Chinese boolean values, and localized output', async () => {
  const engine = {
    ...mockEngine(),
    dcp: { ...mockEngine().dcp, language: 'zh' },
    roundsOf: () => 3,
    pruneNow: async () => ({ prunedCount: 2, dupPruned: 1, errorPruned: 1, tokensSaved: 300 }),
  }
  const help = await executeDcp(identityCtx(), invocation('帮助'), engine, '1.2.3')
  assert.equal(help.kind, 'success')
  assert.ok(help.text.includes('用法：'))
  assert.ok(help.text.includes('剪枝'))

  const status = await executeDcp(identityCtx(), invocation('状态'), engine, '1.2.3')
  assert.equal(status.kind, 'success')
  assert.ok(status.text.includes('确定性压缩后端'))
  assert.ok(status.text.includes('统计：'))

  const prune = await executeDcp(identityCtx(), invocation('剪枝'), engine, '1.2.3')
  assert.equal(prune.kind, 'success')
  assert.ok(prune.text.includes('已剪枝 2 条工具结果'))

  const setOff = await executeDcp(identityCtx(), invocation('设置 dedup 关'), engine, '1.2.3')
  assert.equal(setOff.kind, 'success')
  assert.equal(engine.dcp.dedup, false)
  assert.ok(setOff.text.includes('仅当前会话'))

  const setOn = await executeDcp(identityCtx(), invocation('设置 dedup 开启'), engine, '1.2.3')
  assert.equal(setOn.kind, 'success')
  assert.equal(engine.dcp.dedup, true)

  const unknown = await executeDcp(identityCtx(), invocation('无效命令'), engine, '1.2.3')
  assert.equal(unknown.kind, 'error')
  assert.ok(unknown.text.includes('未知子命令'))

  // Even when engine language is 'en', typing a Chinese subcommand replies in Chinese.
  const enEngine = mockEngine()
  const zhHelpOnEn = await executeDcp(identityCtx(), invocation('帮助'), enEngine, '1.2.3')
  assert.equal(zhHelpOnEn.kind, 'success')
  assert.ok(zhHelpOnEn.text.includes('用法：'))
})

test('/dcp status shows the four coexistence lines in en and zh', async () => {
  const scenarios = [
    {
      status: { isolated: true, replacementMount: false, auto: 'on', pauseReason: null, officialAuto: 'off', compactEngine: 'official', mount: 'isolated' },
      zh: ['挂载：隔离作用域（与官方引擎并存）', '自动压缩：开', '官方引擎自动压缩：关', '/compact：官方引擎'],
      en: ['mount: isolated scope (beside the official engine)', 'auto: on', 'official engine auto: off', '/compact: official engine'],
    },
    {
      status: { isolated: false, replacementMount: false, auto: 'off', pauseReason: null, officialAuto: 'on', compactEngine: 'mine', mount: 'root' },
      zh: ['挂载：根作用域', '自动压缩：关', '官方引擎自动压缩：开', '/compact：dsh-dcp'],
      en: ['mount: root scope', 'auto: off', 'official engine auto: on', '/compact: dsh-dcp'],
    },
    {
      status: { isolated: true, replacementMount: false, auto: 'off', pauseReason: 'manual', officialAuto: 'off', compactEngine: 'official', mount: 'isolated' },
      zh: ['自动压缩：关（mode: manual；/dcp compact 仍可用）'],
      en: ['auto: off (mode: manual; /dcp compact still works)'],
    },
    {
      status: { isolated: true, replacementMount: false, auto: 'off', pauseReason: 'auto-off', officialAuto: 'off', compactEngine: 'official', mount: 'isolated' },
      zh: ['自动压缩：关（auto: false）'],
      en: ['auto: off (auto: false)'],
    },
    {
      status: { isolated: false, replacementMount: true, auto: 'paused', pauseReason: 'other-engine', officialAuto: 'unknown', compactEngine: 'other', mount: 'replacement' },
      zh: ['挂载：根作用域（替换式挂载）', '自动压缩：暂停——另一个压缩引擎在运行（压力、溢出恢复、轮数、模型切换触发都已停，/dcp compact 仍可用）', '官方引擎自动压缩：未知', '/compact：其他压缩引擎'],
      en: ['mount: root scope (replacement mount)', 'auto: paused — another compaction engine is active (pressure, overflow recovery, round and model-switch triggers are off; /dcp compact still works)', 'official engine auto: unknown', '/compact: another compaction engine'],
    },
    {
      status: { isolated: true, replacementMount: false, auto: 'paused', pauseReason: 'other-engine-unreadable', officialAuto: 'absent', compactEngine: 'none', mount: 'root' },
      zh: ['挂载：根作用域', '自动压缩：暂停——读不到其他压缩引擎的状态（四类自动触发都已停，/dcp compact 仍可用）', '官方引擎自动压缩：未运行（未安装或已禁用）', '/compact：不可用（根作用域没有压缩引擎）'],
      en: ['mount: root scope', 'auto: paused — other compaction providers are unreadable (all automatic triggers are off; /dcp compact still works)', 'official engine auto: not running (not installed or disabled)', '/compact: unavailable (no compaction engine at the root scope)'],
    },
  ]
  for (const scenario of scenarios) {
    const engine = { ...mockEngine(), coexistStatus: () => scenario.status }
    const en = await executeDcp(identityCtx(), invocation('status'), engine, '1.2.3')
    const zh = await executeDcp(identityCtx(), invocation('状态'), engine, '1.2.3')
    assert.equal(en.kind, 'success')
    assert.equal(zh.kind, 'success')
    for (const line of scenario.en) assert.ok(en.text.includes(line), `en missing: ${line}`)
    for (const line of scenario.zh) assert.ok(zh.text.includes(line), `zh missing: ${line}`)
    assert.ok(!zh.text.includes('mount:'), 'zh output does not mix English lines')
  }
})

test('/dcp status omits coexistence lines when coexistStatus is missing or throws', async () => {
  const missing = await executeDcp(identityCtx(), invocation('status'), mockEngine(), '1.2.3')
  assert.equal(missing.kind, 'success')
  assert.ok(!missing.text.includes('mount:'))
  assert.ok(!missing.text.includes('挂载：'))

  const throwing = { ...mockEngine(), coexistStatus: () => { throw new Error('status boom') } }
  const result = await executeDcp(identityCtx(), invocation('status'), throwing, '1.2.3')
  assert.equal(result.kind, 'success')
  assert.ok(result.text.includes('dsh-dcp 1.2.3'))
  assert.ok(!result.text.includes('mount:'))

  const nullStatus = { ...mockEngine(), coexistStatus: () => null }
  const nullResult = await executeDcp(identityCtx(), invocation('status'), nullStatus, '1.2.3')
  assert.equal(nullResult.kind, 'success')
  assert.ok(!nullResult.text.includes('mount:'))
})
