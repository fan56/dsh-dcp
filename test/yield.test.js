import { test } from 'node:test'
import assert from 'node:assert/strict'
import { BasicCompactionEngine } from '@deepseek-ai/dsh-compaction-basic'
import { DcpEngine } from '../lib/index.js'
import { executeDcp } from '../lib/command.js'
import { OFFICIAL_PACKAGE } from '../lib/coexist.js'
import { createMockCtx, registerOtherEngine } from './helpers/mock-ctx.js'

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

/** Read the engine's pause-transition state via its private symbol description. */
function pauseStateOf(engine) {
  const key = Object.getOwnPropertySymbols(engine).find((symbol) => symbol.description === 'dsh-dcp.pauseLogState')
  return key ? engine[key] : undefined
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

class RoundSpyEngine extends DcpEngine {
  compactNowCalls = 0
  /** @returns {Promise<any>} */
  async compactNow() {
    this.compactNowCalls += 1
    return fakeResult()
  }
}

class SwitchSpyEngine extends DcpEngine {
  compactNowCalls = 0
  /** @returns {Promise<any>} */
  async compactNow() {
    this.compactNowCalls += 1
    return fakeResult()
  }
}

// ---- 1. no other engine ----

test('no other engine: compactIfNeeded reaches the base implementation', async () => {
  const ctx = engineCtx()
  const engine = new DcpEngine(ctx, {})
  const agent = { session: fakeSession('y1'), options: {} }
  let superCalls = 0
  // Observation method: stub BasicCompactionEngine.prototype.compactIfNeeded,
  // which `super.compactIfNeeded(...)` resolves at call time.
  await withStubbedSuper('compactIfNeeded', async () => {
    superCalls += 1
    return fakeResult()
  }, async () => {
    const result = await engine.compactIfNeeded(agent, 'pressure', signal())
    assert.deepEqual(result, fakeResult())
  })
  assert.equal(superCalls, 1)
})

// ---- 2. active other engine without config.auto ----

test('active other engine without config.auto pauses every automatic path', async () => {
  const ctx = engineCtx()
  const other = registerOtherEngine(ctx, { id: 'live-compact', name: 'dsh-live-compact', state: 2 })
  const engine = new DcpEngine(ctx, { pruneBeforeCompact: true, dedup: true, purgeErrors: true, notice: true })

  let headerCalls = 0
  let surfaceReads = 0
  const session = {
    header: { id: 'y2' },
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
  assert.equal(superCalls, 0, 'base compactIfNeeded was not called')
  assert.equal(headerCalls, 0, 'pre-pressure prune never ran')
  assert.equal(surfaceReads, 0, 'pre-overflow prune never ran')
  assert.equal(session.appended.length, 0, 'session surface untouched')
  assert.equal(engine.dcpStats.prunedTools, 0)

  // Direct base-model-switch entry: compactPressure returns null before base code.
  let measureCalls = 0
  ctx.tokenMeter = {
    estimateMessage: () => 0,
    measure: () => {
      measureCalls += 1
      throw new Error('base compactPressure reached')
    },
  }
  const pressure = await /** @type {any} */ (engine).compactPressure(agent, { config: { provider: 'p', model: 'm' } }, signal(), true)
  assert.equal(pressure, null)
  assert.equal(measureCalls, 0, 'base compactPressure implementation was not entered')

  other.dispose()
})

test('compactPressure reaches the base implementation when no other engine is active', async () => {
  const ctx = engineCtx()
  const engine = new DcpEngine(ctx, {})
  const agent = { session: fakeSession('y2b'), options: {} }
  let measureCalls = 0
  const marker = new Error('base compactPressure reached')
  ctx.tokenMeter = {
    estimateMessage: () => 0,
    measure: () => {
      measureCalls += 1
      throw marker
    },
  }
  await assert.rejects(
    /** @type {any} */ (engine).compactPressure(agent, { config: { provider: 'p', model: 'm' } }, signal(), true),
    marker,
  )
  assert.equal(measureCalls, 1)
})

// ---- 3. other engine with config.auto === false ----

test('other engine with config.auto === false does not pause', async () => {
  const ctx = engineCtx()
  const other = registerOtherEngine(ctx, { id: 'live-compact', name: 'dsh-live-compact', state: 2, auto: false })
  const engine = new DcpEngine(ctx, {})
  const agent = { session: fakeSession('y3'), options: {} }
  let superCalls = 0
  await withStubbedSuper('compactIfNeeded', async () => {
    superCalls += 1
    return fakeResult()
  }, async () => {
    assert.deepEqual(await engine.compactIfNeeded(agent, 'pressure', signal()), fakeResult())
  })
  assert.equal(superCalls, 1)
  other.dispose()
})

// ---- 4. lifecycle states and immediate re-evaluation ----

test('LOADING/FAILED other engines do not pause; becoming ACTIVE pauses immediately', async () => {
  const ctx = engineCtx()
  const other = registerOtherEngine(ctx, { id: 'live-compact', name: 'dsh-live-compact', state: 1 })
  const engine = new DcpEngine(ctx, {})
  const agent = { session: fakeSession('y4'), options: {} }
  let superCalls = 0
  await withStubbedSuper('compactIfNeeded', async () => {
    superCalls += 1
    return fakeResult()
  }, async () => {
    assert.deepEqual(await engine.compactIfNeeded(agent, 'pressure', signal()), fakeResult())
    assert.equal(superCalls, 1, 'LOADING is not active')

    other.setState(3)
    assert.deepEqual(await engine.compactIfNeeded(agent, 'pressure', signal()), fakeResult())
    assert.equal(superCalls, 2, 'FAILED is not active')

    other.setState(2)
    assert.equal(await engine.compactIfNeeded(agent, 'pressure', signal()), null)
    assert.equal(superCalls, 2, 'same engine instance pauses immediately once ACTIVE')
  })
  other.dispose()
})

// ---- 5. official engine only ----

test('only the official engine active does not pause', async () => {
  const ctx = engineCtx()
  const official = registerOtherEngine(ctx, {
    id: 'compaction-basic',
    name: OFFICIAL_PACKAGE,
    state: 2,
    auto: true,
    isolated: false,
  })
  const engine = new DcpEngine(ctx, {})
  const agent = { session: fakeSession('y5'), options: {} }
  let superCalls = 0
  await withStubbedSuper('compactIfNeeded', async () => {
    superCalls += 1
    return fakeResult()
  }, async () => {
    assert.deepEqual(await engine.compactIfNeeded(agent, 'pressure', signal()), fakeResult())
  })
  assert.equal(superCalls, 1)
  official.dispose()
})

// ---- 6. unreadable scan ----

test('missing provider store pauses with other-engine-unreadable and warns', async () => {
  const warns = []
  const infos = []
  const ctx = engineCtx({
    logger: {
      info: (text) => infos.push(String(text)),
      warn: (text) => warns.push(String(text)),
    },
  })
  ctx.reflect.store = undefined
  const engine = new DcpEngine(ctx, {})
  const agent = { session: fakeSession('y6'), options: {} }
  let superCalls = 0
  await withStubbedSuper('compactIfNeeded', async () => {
    superCalls += 1
    return fakeResult()
  }, async () => {
    assert.equal(await engine.compactIfNeeded(agent, 'pressure', signal()), null)
  })
  assert.equal(superCalls, 0)
  assert.equal(pauseStateOf(engine).reason, 'other-engine-unreadable')
  assert.equal(warns.length, 1)
  assert.match(warns[0], /automatic compaction paused/)
  assert.match(warns[0], /cannot read compaction providers/)
  assert.match(warns[0], /pressure, context-overflow recovery, round and model-switch triggers are off/)
  assert.match(warns[0], /\/dcp compact still works/)
})

// ---- 7. manual compaction remains available while paused ----

test('manual compactNow and /dcp compact still work while paused', async () => {
  const ctx = engineCtx()
  const other = registerOtherEngine(ctx, { id: 'live-compact', name: 'dsh-live-compact', state: 2 })
  const engine = new DcpEngine(ctx, { notice: true })
  const agent = { session: fakeSession('y7'), options: {} }
  let calls = 0
  await withStubbedSuper('compactNow', async () => {
    calls += 1
    return fakeResult()
  }, async () => {
    const direct = await engine.compactNow(agent, signal())
    assert.deepEqual(direct, fakeResult())
    assert.equal(calls, 1)

    const invocation = {
      rawInput: 'compact',
      agent,
      signal: signal(),
      commandId: undefined,
    }
    const result = await executeDcp(ctx, invocation, engine, 'test')
    assert.equal(result.kind, 'success')
    assert.equal(calls, 2, 'executeDcp reached engine.compactNow while paused')
  })
  other.dispose()
})

// ---- 8. round trigger while paused ----

test('round trigger does not fire or consume rounds while paused; fires after the engine leaves', async () => {
  const ctx = engineCtx()
  const other = registerOtherEngine(ctx, { id: 'live-compact', name: 'dsh-live-compact', state: 2 })
  const engine = new RoundSpyEngine(ctx, { roundInterval: 2 })
  const agent = { session: fakeSession('y8'), options: {} }
  rounds(ctx, agent.session, 2)
  await idle(ctx, agent)
  assert.equal(engine.compactNowCalls, 0, 'paused round trigger did not call compactNow')
  assert.equal(engine.roundsOf(agent.session), 2, 'rounds were not consumed')

  other.dispose()
  await idle(ctx, agent)
  assert.equal(engine.compactNowCalls, 1, 'next idle boundary after the other engine left fires')
  assert.equal(engine.roundsOf(agent.session), 0)
})

// ---- 9. model switch while paused ----

test('model switch notice mode is silent while paused but updates the route baseline', () => {
  const ctx = engineCtx()
  const other = registerOtherEngine(ctx, { id: 'live-compact', name: 'dsh-live-compact', state: 2 })
  const engine = new DcpEngine(ctx, { onModelSwitch: 'notice' })
  const session = fakeSession('y9-notice')
  fire(ctx, 'session/event', session, route('a', 'm1'))
  rounds(ctx, session, 12)
  fire(ctx, 'session/event', session, route('b', 'm2'))
  assert.equal(session.appended.length, 0, 'paused notice is suppressed')

  other.dispose()
  fire(ctx, 'session/event', session, route('b', 'm2'))
  assert.equal(session.appended.length, 0, 'route baseline was updated while paused')
  fire(ctx, 'session/event', session, route('c', 'm3'))
  assert.equal(session.appended.length, 1, 'switch handling resumes after the other engine leaves')
})

test('model switch auto mode does not register pending while paused', async () => {
  const ctx = engineCtx()
  const other = registerOtherEngine(ctx, { id: 'live-compact', name: 'dsh-live-compact', state: 2 })
  const engine = new SwitchSpyEngine(ctx, { onModelSwitch: 'auto', notice: false })
  const session = fakeSession('y9-auto')
  const agent = { session, options: {} }
  fire(ctx, 'session/event', session, route('a', 'm1'))
  rounds(ctx, session, 12)
  fire(ctx, 'session/event', session, route('b', 'm2'))
  assert.equal(session.appended.length, 0)
  assert.equal(pauseStateOf(engine)?.paused, true)

  other.dispose()
  await idle(ctx, agent)
  assert.equal(engine.compactNowCalls, 0, 'no pending was registered while paused')
})

// ---- 10. transition-only logging ----

test('pause logs once per transition: source change, reason change, then resume', async () => {
  const info = []
  const warns = []
  const ctx = engineCtx({
    logger: {
      info: (text) => info.push(String(text)),
      warn: (text) => warns.push(String(text)),
    },
  })
  const first = registerOtherEngine(ctx, { id: 'live-a', name: 'dsh-live-a', state: 2 })
  const engine = new DcpEngine(ctx, {})
  const agent = { session: fakeSession('y10'), options: {} }
  const trigger = () => engine.compactIfNeeded(agent, 'pressure', signal())
  const pausedInfo = () => info.filter((line) => line.includes('automatic compaction paused'))
  await withStubbedSuper('compactIfNeeded', async () => null, async () => {
    await trigger()
    await trigger()
    assert.equal(pausedInfo().length, 1, 'repeated identical pauses log once')
    assert.match(pausedInfo()[0], /live-a/)
    assert.match(pausedInfo()[0], /pressure, context-overflow recovery, round and model-switch triggers are off/)
    assert.match(pausedInfo()[0], /\/dcp compact still works/)

    first.dispose()
    const second = registerOtherEngine(ctx, { id: 'live-b', name: 'dsh-live-b', state: 2 })
    await trigger()
    assert.equal(pausedInfo().length, 2, 'changed source logs a new line')
    assert.match(pausedInfo()[1], /live-b/)

    second.value.config = /** @type {any} */ (null)
    await trigger()
    assert.equal(pausedInfo().length, 2, 'reason change logs as a warning, not info')
    assert.equal(warns.length, 1)
    assert.match(warns[0], /cannot read compaction providers/)
    assert.match(warns[0], /live-b/)

    second.dispose()
    await trigger()
    const resumed = info.filter((line) => line.includes('automatic compaction resumed'))
    assert.equal(resumed.length, 1)
    await trigger()
    assert.equal(info.filter((line) => line.includes('automatic compaction resumed')).length, 1)
  })
})

test('pause logs escape control characters and truncate the entry id', async () => {
  const infos = []
  const ctx = engineCtx({
    logger: {
      info: (text) => infos.push(String(text)),
      warn: () => {},
    },
  })
  const hostileId = `evil\nid ${'x'.repeat(300)}`
  const other = registerOtherEngine(ctx, { id: hostileId, name: 'dsh-hostile', state: 2 })
  const engine = new DcpEngine(ctx, {})
  const agent = { session: fakeSession('y10b'), options: {} }
  await withStubbedSuper('compactIfNeeded', async () => null, async () => {
    await engine.compactIfNeeded(agent, 'pressure', signal())
  })
  const paused = infos.filter((line) => line.includes('automatic compaction paused'))
  assert.equal(paused.length, 1)
  assert.equal(paused[0].includes('\n'), false, 'no raw newline in the log line')
  assert.ok(paused[0].includes('\\n'), 'newline is escaped by JSON.stringify')
  const start = paused[0].indexOf('active (') + 'active ('.length
  const end = paused[0].indexOf('); pressure')
  assert.ok(start > 0 && end > start, 'escaped id is shown')
  const shownId = paused[0].slice(start, end)
  assert.ok(shownId.startsWith('"'), 'id is JSON-quoted')
  assert.ok(shownId.length <= 160, 'entry id is truncated')
  other.dispose()
})

test('compactPressure override is a non-enumerable prototype property', () => {
  const descriptor = Object.getOwnPropertyDescriptor(DcpEngine.prototype, 'compactPressure')
  assert.ok(descriptor)
  assert.equal(descriptor.enumerable, false)
  assert.equal(descriptor.writable, true)
  assert.equal(descriptor.configurable, true)
  assert.equal(Object.keys(DcpEngine.prototype).includes('compactPressure'), false)
})

// ---- 11. derived receivers ----

/** cordis `withProps(receiver, service)` — the ctx.mixin binding target. */
function withProps(target, props) {
  return new Proxy(target, {
    get: (t, p, r) => (p in props && p !== 'constructor' ? Reflect.get(props, p, r) : Reflect.get(t, p, r)),
    set: (t, p, v, r) => (p in props && p !== 'constructor' ? Reflect.set(props, p, v, r) : Reflect.set(t, p, v, r)),
  })
}

function derivedReceivers(engine) {
  return [
    ['mixin withProps proxy', withProps({ callerCtx: true }, engine)],
    ['traceable shadow', Object.create(engine)],
  ]
}

test('compactIfNeeded on derived receivers still recognizes our own provider', async () => {
  const ctx = engineCtx()
  const engine = new DcpEngine(ctx, {})
  const agent = { session: fakeSession('y11'), options: {} }
  let superCalls = 0
  await withStubbedSuper('compactIfNeeded', async () => {
    superCalls += 1
    return fakeResult()
  }, async () => {
    for (const [label, receiver] of derivedReceivers(engine)) {
      const method = Reflect.get(engine, 'compactIfNeeded', receiver).bind(receiver)
      const result = await method(agent, 'pressure', signal())
      assert.deepEqual(result, fakeResult(), `${label}: not treated as another engine`)
    }
  })
  assert.equal(superCalls, 2)
})
