import { test } from 'node:test'
import assert from 'node:assert/strict'
import { ManualCompactionError } from '@deepseek-ai/dsh-compaction'
import { DcpEngine } from '../lib/index.js'
import { executeDcp } from '../lib/command.js'
import { createMockCtx } from './helpers/mock-ctx.js'

/**
 * Regression tests for cordis service receivers.
 *
 * cordis hands services to consuming fibers through derived receivers, not
 * the provider's own instance: `ctx.mixin` binds methods to a withProps proxy
 * (target = the calling ctx, service properties overlaid), and
 * `createTraceable` calls them on Object.create-derived shadows. `/compact`
 * and `/dcp compact` both invoke `ctx.compaction.compactNow(...)` through
 * exactly these paths, and before the symbol-key refactor every engine
 * member declared `#private` brand-checked against the derived receiver and
 * threw "Cannot read private member #triggerLabels from an object whose
 * class did not declare it". These tests drive every seam through both
 * receiver shapes and assert state stays shared with the original instance.
 */

/** cordis `withProps(receiver, service)` — the ctx.mixin binding target. */
function withProps(target, props) {
  return new Proxy(target, {
    get: (t, p, r) => (p in props && p !== 'constructor' ? Reflect.get(props, p, r) : Reflect.get(t, p, r)),
    set: (t, p, v, r) => (p in props && p !== 'constructor' ? Reflect.set(props, p, v, r) : Reflect.set(t, p, v, r)),
  })
}

/** The two receiver shapes cordis produces for a mounted service. */
function derivedReceivers(engine) {
  return [
    ['mixin withProps proxy', withProps({ callerCtx: true }, engine)],
    ['traceable shadow', Object.create(engine)],
  ]
}

function fakeSession(id) {
  return {
    header: { id },
    appended: /** @type {{type: string, data: any, opts: any}[]} */ ([]),
    append(type, data, opts) { this.appended.push({ type, data, opts }) },
  }
}

/** An agent without `runMaintenance`: the parent seam rejects it before any region work. */
function fakeAgent(session) {
  return { session, options: {} }
}

test('compactNow passes the trigger-label read on derived receivers', async () => {
  const engine = new DcpEngine(createMockCtx(), {})
  const agent = fakeAgent(fakeSession('s1'))
  for (const [label, receiver] of derivedReceivers(engine)) {
    const method = Reflect.get(engine, 'compactNow', receiver).bind(receiver)
    await assert.rejects(
      method(agent, new AbortController().signal),
      (/** @type {any} */ error) => {
        assert.ok(!(error instanceof TypeError), `${label}: ${error.message}`)
        assert.ok(!/private member/.test(error.message), `${label}: ${error.message}`)
        assert.ok(error instanceof ManualCompactionError, `${label}: expected ManualCompactionError, got ${error}`)
        return true
      },
    )
  }
})

test('recordCompaction on derived receivers shares state with the original engine', () => {
  const session = fakeSession('shared')
  const engine = new DcpEngine(createMockCtx({ sessions: [session] }), { notice: true })
  const result = { shadowedSeqs: [1, 2], shadowedTokenCount: 42, summarySeq: 7 }

  let calls = 0
  for (const [label, receiver] of derivedReceivers(engine)) {
    calls += 1
    const record = Reflect.get(engine, 'recordCompaction', receiver).bind(receiver)
    record(session, result, 'manual')
    // The same receiver must read back what all receivers have written so far.
    const overview = Reflect.get(engine, 'sessionStatsOverview', receiver).bind(receiver)()
    assert.equal(overview.length, 1, label)
    assert.equal(overview[0].compactions, calls, label)
    assert.equal(overview[0].shadowedTokens, 42 * calls, label)
  }

  assert.deepEqual(engine.sessionStatsOverview(), [
    { id: 'shared', compactions: 2, shadowedTokens: 84 },
  ])
  assert.equal(engine.dcpStats.compactions, 2)
  assert.equal(engine.dcpStats.shadowedTokens, 84)
  assert.equal(session.appended.length, 2)
  assert.equal(session.appended[0].type, 'user/message')
  assert.equal(session.appended[0].opts && session.appended[0].opts.surfaceOp, 'append', 'surface-eligible append carries the surfaceOp marker (#2)')
})

test('compactRegion on derived receivers records stats on the original engine', async () => {
  const engine = new DcpEngine(createMockCtx(), {})
  const agent = fakeAgent(fakeSession('region'))
  const calls = []
  // Interpose on the parent seam; symbol-keyed bookkeeping still must land.
  const parent = Object.getPrototypeOf(DcpEngine.prototype)
  const saved = parent.compactRegion
  parent.compactRegion = async () => {
    calls.push('region')
    return { shadowedSeqs: [3], shadowedTokenCount: 5, summarySeq: 9 }
  }
  try {
    for (const [, receiver] of derivedReceivers(engine)) {
      const method = Reflect.get(engine, 'compactRegion', receiver).bind(receiver)
      const result = await method(1, 3, agent)
      assert.equal(result.shadowedTokenCount, 5)
    }
  } finally {
    parent.compactRegion = saved
  }
  assert.equal(calls.length, 2)
  assert.equal(engine.dcpStats.compactions, 2)
  assert.equal(engine.dcpStats.shadowedTokens, 10)
})

test('/dcp compact reaches engine.compactNow without ctx.compaction and classifies the failure', async () => {
  const ctx = createMockCtx()
  const engine = new DcpEngine(ctx, {})
  assert.equal(ctx.compaction, undefined, 'ctx carries no compaction service property')
  let calls = 0
  const original = engine.compactNow
  engine.compactNow = function (...args) {
    calls += 1
    return original.apply(this, args)
  }
  const invocation = {
    rawInput: 'compact',
    agent: fakeAgent(fakeSession('cmd')),
    signal: new AbortController().signal,
    commandId: undefined,
  }
  const result = await executeDcp(ctx, invocation, engine, 'test')
  assert.equal(calls, 1, 'engine.compactNow was invoked directly')
  assert.equal(result.kind, 'error')
  assert.ok(!/private member/.test(result.text), result.text)
  assert.ok(!/TypeError/.test(result.text), result.text)
  assert.ok(result.text.includes('idle'), result.text)
})

test('/dcp compact returns the success text from engine.compactNow', async () => {
  const ctx = createMockCtx()
  const engine = new DcpEngine(ctx, {})
  const stubbed = /** @type {any} */ (engine)
  stubbed.compactNow = async () => ({ shadowedSeqs: [1], shadowedTokenCount: 3, summarySeq: 2 })
  const invocation = {
    rawInput: 'compact',
    agent: fakeAgent(fakeSession('cmd-ok')),
    signal: new AbortController().signal,
    commandId: 'cmd-1',
  }
  const result = await executeDcp(ctx, invocation, engine, 'test')
  assert.equal(result.kind, 'success')
  assert.equal(result.sourceEventSeq, 2)
  assert.ok(result.text.includes('1 history items'), result.text)
  assert.ok(result.text.includes('~3 tokens'), result.text)
  assert.ok(result.text.includes('no LLM call'), result.text)
})
