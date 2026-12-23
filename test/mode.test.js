import { test } from 'node:test'
import assert from 'node:assert/strict'
import { BasicCompactionEngine } from '@deepseek-ai/dsh-compaction-basic'
import { DcpEngine } from '../lib/index.js'
import { executeDcp } from '../lib/command.js'
import { resolveDcpConfig, RUNTIME_SETTABLE } from '../lib/config.js'
import { buildStatusSnapshot } from '../lib/coexist.js'
import { buildStatsSnapshot } from '../lib/stats-rpc.js'
import { createMockCtx } from './helpers/mock-ctx.js'

const dcpEntry = {
  id: 'dsh-dcp',
  options: { id: 'dsh-dcp', name: '/x/node_modules/@aiwayds/dsh-dcp/lib/index.js' },
}

function engineCtx(options = {}) {
  return createMockCtx({
    ...options,
    fiber: { state: 2, name: 'DcpEngine', entry: dcpEntry },
  })
}

function fakeSession(id) {
  return {
    header: { id },
    appended: /** @type {{type: string, data: any, opts: any}[]} */ ([]),
    append(type, data, opts) { this.appended.push({ type, data, opts }) },
  }
}

const signal = () => new AbortController().signal
const fakeResult = () => ({ shadowedSeqs: [1, 2], shadowedTokenCount: 500, summarySeq: 7 })

/** Run fn with one BasicCompactionEngine method stubbed, restoring after. */
async function withStubbedSuper(name, stub, fn) {
  const proto = BasicCompactionEngine.prototype
  const original = proto[name]
  proto[name] = stub
  try {
    return await fn()
  } finally {
    proto[name] = original
  }
}

const fire = (ctx, name, ...args) => ctx.__listeners.get(name)?.forEach((handler) => handler(...args))
const idle = async (ctx, agent) => {
  fire(ctx, 'agent/status', { agent, status: 'idle' })
  await new Promise((resolve) => setTimeout(resolve, 0))
}
const assistantMessage = (turn, step = 1) => ({
  type: 'assistant/message',
  data: { turn, step, message: { role: 'assistant', content: [{ type: 'text', text: 'roundtrip' }] } },
})
const route = (provider, model) => ({ type: 'request/context', data: { provider, model } })
const rounds = (ctx, session, count) => {
  for (let i = 1; i <= count; i += 1) fire(ctx, 'session/event', session, assistantMessage(1, i))
}

class SpyEngine extends DcpEngine {
  compactNowCalls = 0
  /** @returns {Promise<any>} */
  async compactNow() {
    this.compactNowCalls += 1
    return fakeResult()
  }
}

// ---- configuration ----

test('mode defaults to auto', () => {
  assert.equal(resolveDcpConfig({}).mode, 'auto')
})

test('mode rejects any value other than auto/manual', () => {
  assert.throws(() => resolveDcpConfig({ mode: 'off' }), /mode must be "auto" or "manual"/)
  assert.throws(() => resolveDcpConfig({ mode: 'AUTO' }), /mode/)
  assert.equal(resolveDcpConfig({ mode: 'manual' }).mode, 'manual')
})

test('RUNTIME_SETTABLE exposes mode and the plugin schema materializes it volatile', () => {
  assert.equal(RUNTIME_SETTABLE.mode, 'mode')
  const materialized = /** @type {any} */ (DcpEngine.Config({}))
  assert.equal(typeof materialized.mode?.get, 'function')
  assert.equal(materialized.mode.get(), 'auto')
  const explicit = /** @type {any} */ (DcpEngine.Config({ mode: 'manual' }))
  assert.equal(explicit.mode.get(), 'manual')
})

// ---- four automatic paths gated in manual mode ----

test('manual: compactIfNeeded returns null for pressure and overflow without entering base', async () => {
  const ctx = engineCtx()
  const engine = new DcpEngine(ctx, { mode: 'manual', pruneBeforeCompact: true, dedup: true, purgeErrors: true, notice: true })
  let headerCalls = 0
  let surfaceReads = 0
  const session = {
    header: { id: 'm1' },
    appended: /** @type {any[]} */ ([]),
    append(type, data, opts) { this.appended.push({ type, data, opts }) },
    requestHeader() {
      headerCalls += 1
      return { config: { provider: 'p', model: 'm' } }
    },
    get surface() {
      surfaceReads += 1
      return { nodes: [] }
    },
  }
  const agent = { session, options: {} }
  let superCalls = 0
  await withStubbedSuper('compactIfNeeded', async () => {
    superCalls += 1
    return fakeResult()
  }, async () => {
    assert.equal(await engine.compactIfNeeded(agent, 'pressure', signal()), null)
    assert.equal(await engine.compactIfNeeded(agent, 'context-overflow', signal()), null)
  })
  assert.equal(superCalls, 0)
  assert.equal(headerCalls, 0)
  assert.equal(surfaceReads, 0)
  assert.equal(session.appended.length, 0)
})

test('manual: compactPressure returns null before the base implementation', async () => {
  const ctx = engineCtx()
  const engine = new DcpEngine(ctx, { mode: 'manual' })
  const agent = { session: fakeSession('m2'), options: {} }
  let measureCalls = 0
  ctx.tokenMeter = {
    estimateMessage: () => 0,
    measure: () => {
      measureCalls += 1
      throw new Error('base compactPressure reached')
    },
  }
  const pressure = await /** @type {any} */ (engine).compactPressure(
    agent,
    { config: { provider: 'p', model: 'm' } },
    signal(),
    true,
  )
  assert.equal(pressure, null)
  assert.equal(measureCalls, 0)
})

test('manual: round trigger does not call compactNow and does not consume rounds', async () => {
  const ctx = engineCtx()
  const engine = new SpyEngine(ctx, { roundInterval: 2, mode: 'manual' })
  const agent = { session: fakeSession('m3'), options: {} }
  rounds(ctx, agent.session, 2)
  await idle(ctx, agent)
  assert.equal(engine.compactNowCalls, 0)
  assert.equal(engine.roundsOf(agent.session), 2)

  engine.dcp.mode = 'auto'
  await idle(ctx, agent)
  assert.equal(engine.compactNowCalls, 1, 'switching to auto re-arms the round trigger')
  assert.equal(engine.roundsOf(agent.session), 0)
})

test('manual: model switch notice appends nothing and auto registers no pending compaction', async () => {
  const noticeCtx = engineCtx()
  const noticeEngine = new DcpEngine(noticeCtx, { mode: 'manual', onModelSwitch: 'notice' })
  const noticeSession = fakeSession('m4-notice')
  fire(noticeCtx, 'session/event', noticeSession, route('a', 'm1'))
  rounds(noticeCtx, noticeSession, 12)
  fire(noticeCtx, 'session/event', noticeSession, route('b', 'm2'))
  assert.equal(noticeSession.appended.length, 0)

  const autoCtx = engineCtx()
  const autoEngine = new SpyEngine(autoCtx, { mode: 'manual', onModelSwitch: 'auto', notice: false })
  const autoSession = fakeSession('m4-auto')
  const agent = { session: autoSession, options: {} }
  fire(autoCtx, 'session/event', autoSession, route('a', 'm1'))
  rounds(autoCtx, autoSession, 12)
  fire(autoCtx, 'session/event', autoSession, route('b', 'm2'))
  assert.equal(autoSession.appended.length, 0)

  autoEngine.dcp.mode = 'auto'
  await idle(autoCtx, agent)
  assert.equal(autoEngine.compactNowCalls, 0, 'no pending was registered while manual')

  fire(autoCtx, 'session/event', autoSession, route('c', 'm3'))
  await idle(autoCtx, agent)
  assert.equal(autoEngine.compactNowCalls, 1, 'switching to auto re-enables switch handling')
})

// ---- manual compaction still works ----

test('manual: engine.compactNow and /dcp compact still reach the base implementation', async () => {
  const ctx = engineCtx()
  const engine = new DcpEngine(ctx, { mode: 'manual', notice: true })
  const agent = { session: fakeSession('m5'), options: {} }
  let calls = 0
  await withStubbedSuper('compactNow', async () => {
    calls += 1
    return fakeResult()
  }, async () => {
    const direct = await engine.compactNow(agent, signal())
    assert.deepEqual(direct, fakeResult())
    assert.equal(calls, 1)

    const result = await executeDcp(ctx, {
      rawInput: 'compact',
      agent,
      signal: signal(),
      commandId: undefined,
    }, engine, 'test')
    assert.equal(result.kind, 'success')
    assert.equal(calls, 2)
  })
})

// ---- transition logging ----

test('manual: entering logs once, repeated triggers do not repeat, auto logs resumed once', async () => {
  const info = []
  const ctx = engineCtx({
    logger: {
      info: (text) => info.push(String(text)),
      warn: () => {},
    },
  })
  const engine = new DcpEngine(ctx, { mode: 'manual' })
  const agent = { session: fakeSession('m6'), options: {} }
  await withStubbedSuper('compactIfNeeded', async () => null, async () => {
    await engine.compactIfNeeded(agent, 'pressure', signal())
    await engine.compactIfNeeded(agent, 'pressure', signal())
    const enter = info.filter((line) => line.includes('automatic compaction is off (mode: manual)'))
    assert.equal(enter.length, 1)
    assert.ok(enter[0].includes('/dcp compact still works'))

    engine.dcp.mode = 'auto'
    await engine.compactIfNeeded(agent, 'pressure', signal())
    await engine.compactIfNeeded(agent, 'pressure', signal())
    const resumed = info.filter((line) => line.includes('automatic compaction resumed'))
    assert.equal(resumed.length, 1)
  })
})

// ---- coexist status ----

test('buildStatusSnapshot reports manual mode as auto off with pauseReason manual', () => {
  const snapshot = buildStatusSnapshot({
    scan: { mine: [], official: [], siblings: [], others: [], rootActive: null, rootHeld: null, error: null },
    isolate: true,
    replacement: false,
    mode: 'manual',
  })
  assert.equal(snapshot.auto, 'off')
  assert.equal(snapshot.pauseReason, 'manual')
})

test('coexistStatus and buildStatsSnapshot.coexist report manual and auto-off without throwing', () => {
  const expectedKeys = ['auto', 'compactEngine', 'isolated', 'mount', 'officialAuto', 'pauseReason', 'replacementMount']

  const manualEngine = new DcpEngine(engineCtx(), { mode: 'manual' })
  const manual = manualEngine.coexistStatus()
  assert.equal(manual.auto, 'off')
  assert.equal(manual.pauseReason, 'manual')
  assert.deepEqual(Object.keys(manual).sort(), expectedKeys)
  const stats = buildStatsSnapshot(manualEngine, 'v')
  assert.deepEqual(stats.coexist, manual)
  assert.equal(stats.config.mode, 'manual')

  const autoOffEngine = new DcpEngine(engineCtx(), { auto: false })
  const autoOff = autoOffEngine.coexistStatus()
  assert.equal(autoOff.auto, 'off')
  assert.equal(autoOff.pauseReason, 'auto-off')
  assert.deepEqual(Object.keys(autoOff).sort(), expectedKeys)

  const bothEngine = new DcpEngine(engineCtx(), { auto: false, mode: 'manual' })
  const both = bothEngine.coexistStatus()
  assert.equal(both.auto, 'off')
  assert.equal(both.pauseReason, 'manual', 'mode manual wins over auto: false')
})

// ---- /dcp set mode integration ----

test('/dcp status shows mode and /dcp set mode survives unrelated volatile updates', async () => {
  let fileMode = 'auto'
  let fileDedup = true
  const ctx = engineCtx()
  const raw = {
    mode: { get: () => fileMode },
    dedup: { get: () => fileDedup },
  }
  const engine = new DcpEngine(ctx, raw)
  const agent = { session: fakeSession('m-status'), options: {} }

  const before = await executeDcp(ctx, { rawInput: 'status', agent, signal: signal() }, engine, 'v')
  assert.equal(before.kind, 'success')
  assert.ok(before.text.includes('mode=auto'), `en status config line shows mode:\n${before.text}`)

  const manual = await executeDcp(ctx, { rawInput: 'set mode manual', agent, signal: signal() }, engine, 'v')
  assert.equal(manual.kind, 'success')
  assert.equal(engine.dcp.mode, 'manual')
  const zhStatus = await executeDcp(ctx, { rawInput: '状态', agent, signal: signal() }, engine, 'v')
  assert.ok(zhStatus.text.includes('mode=manual'), `zh status config line shows mode:\n${zhStatus.text}`)

  // Saving another key must not flush the session-only mode set through /dcp set.
  fileDedup = false
  ctx.emit('loader/volatile-update')
  assert.equal(engine.dcp.mode, 'manual')
  assert.equal(engine.dcp.dedup, false)
})

test('/dcp set mode manual/手动 closes the gate and set mode auto re-opens it', async () => {
  const ctx = engineCtx()
  const engine = new DcpEngine(ctx, { notice: true })
  const agent = { session: fakeSession('m7'), options: {} }
  let superCalls = 0
  await withStubbedSuper('compactIfNeeded', async () => {
    superCalls += 1
    return fakeResult()
  }, async () => {
    const manual = await executeDcp(ctx, { rawInput: 'set mode manual', agent, signal: signal() }, engine, 'v')
    assert.equal(manual.kind, 'success')
    assert.equal(engine.dcp.mode, 'manual')
    assert.equal(await engine.compactIfNeeded(agent, 'pressure', signal()), null)
    assert.equal(superCalls, 0)

    const auto = await executeDcp(ctx, { rawInput: 'set mode auto', agent, signal: signal() }, engine, 'v')
    assert.equal(auto.kind, 'success')
    assert.equal(engine.dcp.mode, 'auto')
    assert.deepEqual(await engine.compactIfNeeded(agent, 'pressure', signal()), fakeResult())
    assert.equal(superCalls, 1)

    const zhManual = await executeDcp(ctx, { rawInput: 'set mode 手动', agent, signal: signal() }, engine, 'v')
    assert.equal(zhManual.kind, 'success')
    assert.equal(engine.dcp.mode, 'manual')
    assert.ok(zhManual.text.includes('mode: manual'), 'persisted snippet uses the canonical value')
    const zhAuto = await executeDcp(ctx, { rawInput: '设置 mode 自动', agent, signal: signal() }, engine, 'v')
    assert.equal(zhAuto.kind, 'success')
    assert.equal(engine.dcp.mode, 'auto')
  })
})

// ---- volatile hot switch ----

test('loader/volatile-update hot-switches mode between auto and manual with transition logs', async () => {
  const info = []
  const ctx = engineCtx({
    logger: {
      info: (text) => info.push(String(text)),
      warn: () => {},
    },
  })
  let fileMode = 'auto'
  const raw = { mode: { get: () => fileMode } }
  const engine = new DcpEngine(ctx, raw)
  const agent = { session: fakeSession('m8'), options: {} }
  let superCalls = 0
  await withStubbedSuper('compactIfNeeded', async () => {
    superCalls += 1
    return fakeResult()
  }, async () => {
    assert.deepEqual(await engine.compactIfNeeded(agent, 'pressure', signal()), fakeResult())
    assert.equal(superCalls, 1)

    fileMode = 'manual'
    ctx.emit('loader/volatile-update')
    assert.equal(engine.dcp.mode, 'manual')
    assert.equal(await engine.compactIfNeeded(agent, 'pressure', signal()), null)
    assert.equal(superCalls, 1)
    assert.equal(info.filter((line) => line.includes('automatic compaction is off (mode: manual)')).length, 1)

    fileMode = 'auto'
    ctx.emit('loader/volatile-update')
    assert.equal(engine.dcp.mode, 'auto')
    assert.deepEqual(await engine.compactIfNeeded(agent, 'pressure', signal()), fakeResult())
    assert.equal(superCalls, 2)
    assert.equal(info.filter((line) => line.includes('automatic compaction resumed')).length, 1)
  })
})
