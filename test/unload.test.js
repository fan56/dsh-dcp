import { test } from 'node:test'
import assert from 'node:assert/strict'
import { ManualCompactionError } from '@deepseek-ai/dsh-compaction'
import { BasicCompactionEngine } from '@deepseek-ai/dsh-compaction-basic'
import { DcpEngine } from '../lib/index.js'
import { createMockCtx, listEffects } from './helpers/mock-ctx.js'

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

const fakeResult = () => ({ shadowedSeqs: [1, 2, 3], shadowedTokenCount: 777, summarySeq: 5 })

function fakeSession(id) {
  return {
    header: { id },
    appended: /** @type {{type: string, data: any, opts: any}[]} */ ([]),
    append(type, data, opts) { this.appended.push({ type, data, opts }) },
  }
}

function symbolState(engine, description) {
  const key = Object.getOwnPropertySymbols(engine).find((symbol) => symbol.description === description)
  return key ? engine[key] : undefined
}

function unloadDisposer(ctx) {
  const effect = listEffects(ctx).find((entry) => entry.label === 'dsh-dcp unload flush')
  assert.ok(effect, 'unload effect registered')
  assert.equal(effect.disposers.length, 1)
  return effect.disposers[0]
}

const fire = (ctx, name, ...args) => ctx.__listeners.get(name)?.forEach((handler) => handler(...args))
const assistantMessage = (turn, step = 1) => ({
  type: 'assistant/message',
  data: { turn, step, message: { role: 'assistant', content: [{ type: 'text', text: 'roundtrip' }] } },
})
const route = (provider, model) => ({ type: 'request/context', data: { provider, model } })

test('unload aborts an in-flight compactNow and flushes via the captured sessions service', async () => {
  const session = fakeSession('u1')
  const flushed = []
  const warnings = []
  const sessions = { flush: async (target) => { flushed.push(target) } }
  const ctx = createMockCtx({ sessions, logger: { info: () => {}, warn: (text) => warnings.push(String(text)) } })
  const engine = new DcpEngine(ctx, { notice: false })
  // After construction, reading `ctx.sessions` throws (the disposed-plugin
  // behavior). The cleanup must use the reference captured in the constructor.
  Object.defineProperty(ctx, 'sessions', {
    configurable: true,
    get() { throw new Error('ctx is disposed') },
  })
  /** @type {AbortSignal | undefined} */
  let seenSignal
  let startedResolve
  const started = new Promise((resolve) => { startedResolve = resolve })
  const agent = { session, options: {} }
  await withStubbedSuper('compactNow', async (_agent, signal) => {
    seenSignal = signal
    startedResolve()
    return await new Promise((_resolve, reject) => {
      signal.addEventListener('abort', () => reject(signal.reason), { once: true })
    })
  }, async () => {
    const pending = engine.compactNow(agent, new AbortController().signal)
    pending.catch(() => {})
    await started
    await unloadDisposer(ctx)()
    await pending.catch(() => {})
  })
  assert.equal(seenSignal?.aborted, true)
  assert.equal(seenSignal?.reason?.message, 'dsh-dcp is unloading')
  assert.deepEqual(flushed, [session])
  assert.equal(warnings.some((text) => text.includes('flush failed')), false)
})

test('unload aborts an in-flight compactRegion and flushes via the captured sessions service', async () => {
  const session = fakeSession('u2')
  const flushed = []
  const sessions = { flush: async (target) => { flushed.push(target) } }
  const ctx = createMockCtx({ sessions, logger: { info: () => {}, warn: () => {} } })
  const engine = new DcpEngine(ctx, { notice: false })
  Object.defineProperty(ctx, 'sessions', {
    configurable: true,
    get() { throw new Error('ctx is disposed') },
  })
  /** @type {AbortSignal | undefined} */
  let seenSignal
  let startedResolve
  const started = new Promise((resolve) => { startedResolve = resolve })
  const agent = { session, options: {} }
  await withStubbedSuper('compactRegion', async (_start, _end, _agent, signal) => {
    seenSignal = signal
    startedResolve()
    return await new Promise((_resolve, reject) => {
      signal.addEventListener('abort', () => reject(signal.reason), { once: true })
    })
  }, async () => {
    const pending = engine.compactRegion(1, 3, agent)
    pending.catch(() => {})
    await started
    await unloadDisposer(ctx)()
    await pending.catch(() => {})
  })
  assert.equal(seenSignal?.aborted, true)
  assert.equal(seenSignal?.reason?.message, 'dsh-dcp is unloading')
  assert.deepEqual(flushed, [session])
})

test('a never-settling transaction is bounded by the unload budget, warned about, and flushed', async () => {
  const session = fakeSession('u3')
  const flushed = []
  const warnings = []
  const sessions = { flush: async (target) => { flushed.push(target) } }
  const ctx = createMockCtx({ sessions, logger: { info: () => {}, warn: (text) => warnings.push(String(text)) } })
  const engine = new DcpEngine(ctx, { notice: false })
  let startedResolve
  const started = new Promise((resolve) => { startedResolve = resolve })
  const agent = { session, options: {} }
  await withStubbedSuper('compactNow', async () => {
    startedResolve()
    return await new Promise(() => {})
  }, async () => {
    const pending = engine.compactNow(agent, new AbortController().signal)
    pending.catch(() => {})
    await started
    const begin = Date.now()
    await unloadDisposer(ctx)()
    const elapsed = Date.now() - begin
    assert.ok(elapsed >= 1400, `waited for the settle budget before giving up (${elapsed}ms)`)
    assert.ok(elapsed < 3000, `cleanup resolved within the unload budget (${elapsed}ms)`)
  })
  assert.ok(warnings.some((text) => text.includes('did not settle') && text.includes('compaction')))
  assert.deepEqual(flushed, [session])
})

test('without in-flight work unload resolves immediately and flushes only failed-touched sessions', async () => {
  const okSession = fakeSession('u4-ok')
  const failedSession = fakeSession('u4-fail')
  const flushed = []
  const sessions = { flush: async (target) => { flushed.push(target) } }
  const ctx = createMockCtx({ sessions, logger: { info: () => {}, warn: () => {} } })
  const engine = new DcpEngine(ctx, { notice: false })
  await withStubbedSuper('compactNow', async (agent) => {
    if (agent.session === failedSession) throw new Error('boom')
    return fakeResult()
  }, async () => {
    await engine.compactNow({ session: okSession, options: {} }, new AbortController().signal)
    await assert.rejects(
      engine.compactNow({ session: failedSession, options: {} }, new AbortController().signal),
      /boom/,
    )
  })
  const touched = symbolState(engine, 'dsh-dcp.touched')
  assert.equal(touched.size, 1, 'only the failed session stays touched')
  for (const ref of touched) assert.ok(ref instanceof WeakRef, 'touched sessions are held as WeakRefs')
  const begin = Date.now()
  await unloadDisposer(ctx)()
  assert.ok(Date.now() - begin < 500, 'no in-flight work means no wait')
  assert.deepEqual(flushed, [failedSession])
})

test('one session flush failure is logged and does not stop later sessions', async () => {
  const first = fakeSession('u5-first')
  const second = fakeSession('u5-second')
  const attempted = []
  const warnings = []
  const sessions = {
    flush: async (target) => {
      attempted.push(target)
      if (target === first) throw new Error('disk full')
    },
  }
  const ctx = createMockCtx({ sessions, logger: { info: () => {}, warn: (text) => warnings.push(String(text)) } })
  const engine = new DcpEngine(ctx, { notice: false })
  await withStubbedSuper('compactNow', async () => { throw new Error('fail') }, async () => {
    await assert.rejects(engine.compactNow({ session: first, options: {} }, new AbortController().signal))
    await assert.rejects(engine.compactNow({ session: second, options: {} }, new AbortController().signal))
  })
  await unloadDisposer(ctx)()
  assert.deepEqual(attempted, [first, second])
  assert.ok(warnings.some((text) => text.includes('session flush failed') && text.includes('disk full')))
})

test('without unload the caller abort reason reaches the base unchanged', async () => {
  const session = fakeSession('u6')
  const ctx = createMockCtx({ logger: { info: () => {}, warn: () => {} } })
  const engine = new DcpEngine(ctx, { notice: false })
  const caller = new AbortController()
  const reason = new Error('caller cancelled')
  /** @type {AbortSignal | undefined} */
  let seenSignal
  await withStubbedSuper('compactNow', async (_agent, signal) => {
    seenSignal = signal
    return await new Promise((_resolve, reject) => {
      signal.addEventListener('abort', () => reject(signal.reason), { once: true })
    })
  }, async () => {
    const pending = engine.compactNow({ session, options: {} }, caller.signal)
    pending.catch(() => {})
    await Promise.resolve()
    caller.abort(reason)
    await assert.rejects(pending, (error) => error === reason)
  })
  assert.equal(seenSignal?.reason, reason)
})

test('unload-aborted round and model-switch triggers do not warn about compaction failure', async () => {
  // Round trigger: base-style wrapped ManualCompactionError('busy', { cause: unload reason }).
  {
    const session = fakeSession('u7-round')
    const warnings = []
    const ctx = createMockCtx({ logger: { info: () => {}, warn: (text) => warnings.push(String(text)) } })
    const engine = new DcpEngine(ctx, { roundInterval: 1, notice: false })
    let startedResolve
    const started = new Promise((resolve) => { startedResolve = resolve })
    await withStubbedSuper('compactNow', async (_agent, signal) => {
      startedResolve()
      return await new Promise((_resolve, reject) => {
        signal.addEventListener('abort', () => reject(
          new ManualCompactionError('busy', 'manual compaction requires an idle agent with no waking queued work', { cause: signal.reason }),
        ), { once: true })
      })
    }, async () => {
      fire(ctx, 'session/event', session, assistantMessage(1))
      fire(ctx, 'agent/status', { agent: { session, options: {} }, status: 'idle' })
      await started
      await unloadDisposer(ctx)()
      await new Promise((resolve) => setTimeout(resolve, 0))
    })
    assert.equal(warnings.some((text) => text.includes('compaction failed')), false)
    assert.equal(engine.roundsOf(session), 1, 'unload abort is not treated as a business failure consuming rounds')
  }

  // Model-switch trigger: the unload reason thrown directly.
  {
    const session = fakeSession('u7-switch')
    const warnings = []
    const ctx = createMockCtx({ logger: { info: () => {}, warn: (text) => warnings.push(String(text)) } })
    const engine = new DcpEngine(ctx, { onModelSwitch: 'auto', notice: false })
    let startedResolve
    const started = new Promise((resolve) => { startedResolve = resolve })
    await withStubbedSuper('compactNow', async (_agent, signal) => {
      startedResolve()
      return await new Promise((_resolve, reject) => {
        signal.addEventListener('abort', () => reject(signal.reason), { once: true })
      })
    }, async () => {
      fire(ctx, 'session/event', session, route('a', 'm1'))
      for (let i = 1; i <= 10; i += 1) fire(ctx, 'session/event', session, assistantMessage(1, i))
      fire(ctx, 'session/event', session, route('b', 'm2'))
      fire(ctx, 'agent/status', { agent: { session, options: {} }, status: 'idle' })
      await started
      await unloadDisposer(ctx)()
      await new Promise((resolve) => setTimeout(resolve, 0))
    })
    assert.equal(warnings.some((text) => text.includes('compaction failed')), false)
  }
})

test('a synchronously throwing base transaction releases in-flight state and trigger labels', async () => {
  const session = fakeSession('u9')
  const ctx = createMockCtx({ logger: { info: () => {}, warn: () => {} } })
  const engine = new DcpEngine(ctx, { notice: false })
  const triggerLabels = symbolState(engine, 'dsh-dcp.triggerLabels')
  const inFlight = symbolState(engine, 'dsh-dcp.inFlight')
  triggerLabels.set(session, 'round')
  const controller = new AbortController()
  controller.abort(new Error('caller aborted'))
  await assert.rejects(engine.compactNow({ session, options: {} }, controller.signal))
  assert.equal(inFlight.size, 0, 'no transaction leaked into kInFlight')
  assert.equal(triggerLabels.has(session), false, 'trigger label cleaned up')
})

test('a synchronously throwing base compactRegion releases in-flight state', async () => {
  const session = fakeSession('u9-region')
  const ctx = createMockCtx({ logger: { info: () => {}, warn: () => {} } })
  const engine = new DcpEngine(ctx, { notice: false })
  const inFlight = symbolState(engine, 'dsh-dcp.inFlight')
  await withStubbedSuper('compactRegion', () => {
    throw new Error('sync region boom')
  }, async () => {
    await assert.rejects(engine.compactRegion(1, 2, { session, options: {} }, new AbortController().signal), /sync region boom/)
  })
  assert.equal(inFlight.size, 0)
})

test('unload skips dead WeakRefs in the touched set', async () => {
  const live = fakeSession('u10-live')
  const flushed = []
  const sessions = { flush: async (target) => { flushed.push(target) } }
  const ctx = createMockCtx({ sessions, logger: { info: () => {}, warn: () => {} } })
  const engine = new DcpEngine(ctx, { notice: false })
  await withStubbedSuper('compactNow', async () => { throw new Error('fail') }, async () => {
    await assert.rejects(engine.compactNow({ session: live, options: {} }, new AbortController().signal))
  })
  const touched = symbolState(engine, 'dsh-dcp.touched')
  touched.add({ deref: () => undefined })
  await unloadDisposer(ctx)()
  assert.deepEqual(flushed, [live])
})

test('unload cleanup does not throw when ctx has no sessions service', async () => {
  const session = fakeSession('u8')
  const warnings = []
  const ctx = createMockCtx({ logger: { info: () => {}, warn: (text) => warnings.push(String(text)) } })
  const engine = new DcpEngine(ctx, { notice: false })
  await withStubbedSuper('compactNow', async () => { throw new Error('fail') }, async () => {
    await assert.rejects(engine.compactNow({ session, options: {} }, new AbortController().signal))
  })
  await assert.doesNotReject(unloadDisposer(ctx)())
  assert.ok(warnings.some((text) => text.includes('sessions service unavailable')))
})
