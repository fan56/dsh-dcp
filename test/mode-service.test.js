import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { BasicCompactionEngine } from '@deepseek-ai/dsh-compaction-basic'
import { DcpEngine } from '../lib/index.js'
import {
  DCP_MODES,
  DCP_MODE_EVENT,
  DCP_MODE_ERROR_CODES,
  DCP_MODE_REASONS,
  DCP_SERVICE_NAME,
  DcpModeError,
  parseDcpMode,
} from '../lib/mode.js'
import { createMockCtx, listEffects } from './helpers/mock-ctx.js'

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

const signal = () => new AbortController().signal
const fakeResult = () => ({ shadowedSeqs: [1, 2], shadowedTokenCount: 500, summarySeq: 7 })
const flush = () => new Promise((resolve) => setImmediate(resolve))
function deferred() {
  /** @type {(value?: unknown) => void} */
  let resolve = () => {}
  const promise = new Promise((r) => { resolve = r })
  return { promise, resolve }
}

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

function fakeSession(id) {
  return {
    header: { id },
    appended: /** @type {{type: string, data: any, opts: any}[]} */ ([]),
    append(type, data, opts) { this.appended.push({ type, data, opts }) },
  }
}

/**
 * Settings service double: describe() reports a revision that advances on a
 * successful mutate; expectedRevision is checked like the host does. A
 * successful mutate also applies the ops to `value` (the file contents) and
 * runs `onCommit` so tests can model the host emitting `loader/volatile-update`.
 *
 * @param {{ revision?: number, namespace?: string, value?: Record<string, any> }} [options]
 */
function createSettings({ revision = 0, namespace = 'dsh-dcp', value = { mode: 'auto' } } = {}) {
  /** @type {{ mutate: Array<{ ns: string, ops: unknown[], expected: number | undefined }>, describe: number[] }} */
  const calls = { mutate: [], describe: [] }
  const state = /** @type {Record<string, any>} */ ({ ...value })
  let currentRevision = revision
  /** @type {Error | null} */
  let failNext = null
  /** @type {(() => void) | null} */
  let onCommit = null
  /** @type {(() => Promise<void> | void) | null} */
  let beforeResolve = null
  const service = {
    describe() {
      calls.describe.push(currentRevision)
      return [{ ns: namespace, revision: currentRevision, value: { ...state } }]
    },
    /**
     * @param {string} ns
     * @param {unknown[]} ops
     * @param {number} [expected]
     */
    async mutate(ns, ops, expected) {
      calls.mutate.push({ ns, ops, expected })
      if (beforeResolve) await beforeResolve()
      if (failNext) {
        const rejection = failNext
        failNext = null
        throw rejection
      }
      if (expected !== undefined && expected !== currentRevision) {
        const conflict = new Error(`settings namespace "${ns}" changed since it was read (expected revision ${expected}, now ${currentRevision})`);
        const taggedConflict = /** @type {any} */ (conflict)
        taggedConflict.code = 'SETTINGS_CONFLICT'
        taggedConflict.expected = expected
        taggedConflict.actual = currentRevision
        throw conflict
      }
      for (const op of /** @type {any[]} */ (ops)) {
        if (op && op.op === 'set' && Array.isArray(op.path) && op.path.length === 1) {
          state[op.path[0]] = op.value
        }
      }
      currentRevision += 1
      if (onCommit) onCommit()
    },
  }
  return {
    calls,
    service,
    value: state,
    get revision() { return currentRevision },
    /** @param {Error} error */
    failNext(error) { failNext = error },
    /** @param {number} next */
    setRevision(next) { currentRevision = next },
    /** @param {() => void} handler */
    onCommit(handler) { onCommit = handler },
    /** @param {() => Promise<void> | void} handler */
    beforeResolve(handler) { beforeResolve = handler },
  }
}

/** A `[kRawConfig]`-shaped object with volatile reference boxes (real host shape). */
function boxedConfig(settings) {
  return {
    mode: { get: () => settings.value.mode },
    dedup: { get: () => settings.value.dedup ?? true },
  }
}

/** Wire a settings double to a mock ctx so a successful write emits the loader event. */
function wireHost(ctx, settings) {
  settings.onCommit(() => ctx.emit('loader/volatile-update'))
  return settings
}

/** Find the engine's internal raw-config reference without importing private symbols. */
function rawConfigOf(engine) {
  const key = Object.getOwnPropertySymbols(engine).find((symbol) => symbol.description === 'dsh-dcp.rawConfig')
  assert.ok(key, 'engine stores its raw config under a symbol')
  return engine[key]
}

function conflictError() {
  const error = new Error('settings namespace "dsh-dcp" changed during write');
  const tagged = /** @type {any} */ (error)
  tagged.code = 'SETTINGS_CONFLICT'
  return error
}

function serviceEffect(ctx) {
  return listEffects(ctx).find((effect) => effect.label === 'dsh-dcp dshDcp service')
}

function disposeService(ctx) {
  const effect = serviceEffect(ctx)
  assert.ok(effect, 'dshDcp service effect registered')
  for (const dispose of effect.disposers) dispose()
  effect.disposed = true
}

// ---- lib/mode.js pure contract ----

test('parseDcpMode accepts only auto and manual and throws DcpModeError(invalid-mode)', () => {
  assert.deepEqual([...DCP_MODES], ['auto', 'manual'])
  assert.equal(parseDcpMode('auto'), 'auto')
  assert.equal(parseDcpMode('manual'), 'manual')
  for (const value of ['off', 'AUTO', '', null, undefined, 1, true, {}, []]) {
    assert.throws(
      () => parseDcpMode(value),
      (error) => error instanceof DcpModeError
        && error.name === 'DcpModeError'
        && error.code === DCP_MODE_ERROR_CODES.invalidMode
        && error.message.includes('"auto" or "manual"'),
      `rejects ${String(value)}`,
    )
  }
})

test('DcpModeError carries code, message, optional detail and canonical constants', () => {
  assert.equal(DCP_SERVICE_NAME, 'dshDcp')
  assert.equal(DCP_MODE_EVENT, 'dsh-dcp/mode')
  assert.deepEqual(DCP_MODE_ERROR_CODES, {
    invalidMode: 'invalid-mode',
    invalidOptions: 'invalid-options',
    conflict: 'conflict',
    notWritable: 'not-writable',
    notLoaded: 'not-loaded',
  })
  assert.deepEqual(DCP_MODE_REASONS, {
    notRequested: 'not-requested',
    notWritable: 'not-writable',
  })
  const bare = new DcpModeError(DCP_MODE_ERROR_CODES.conflict, 'm')
  assert.equal(bare.code, 'conflict')
  assert.equal(bare.detail, undefined)
  const detailed = new DcpModeError(DCP_MODE_ERROR_CODES.notWritable, 'm', 'host says no')
  assert.equal(detailed.detail, 'host says no')
  assert.ok(detailed instanceof Error)
})

// ---- service shape and unload ----

test('dshDcp is provided on the entry ctx with version, getMode and setMode; unloading removes it', async () => {
  const ctx = engineCtx()
  const engine = new DcpEngine(ctx, {})
  const api = ctx.get('dshDcp')
  assert.ok(api, 'service is visible through ctx.get')
  const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
  assert.equal(api.version, pkg.version)
  assert.equal(typeof api.getMode, 'function')
  assert.equal(typeof api.setMode, 'function')
  assert.equal(api.getMode(), 'auto')
  assert.equal(engine.dcp.mode, 'auto')

  disposeService(ctx)
  assert.equal(ctx.get('dshDcp'), undefined)
  await assert.rejects(
    api.setMode('manual'),
    (error) => error instanceof DcpModeError && error.code === DCP_MODE_ERROR_CODES.notLoaded,
  )
})

test('the engine unload flush also marks the service not-loaded', async () => {
  const ctx = engineCtx()
  new DcpEngine(ctx, {})
  const api = ctx.get('dshDcp')
  assert.ok(api)
  const unload = listEffects(ctx).find((effect) => effect.label === 'dsh-dcp unload flush')
  assert.ok(unload)
  await unload.disposers[0]()
  await assert.rejects(
    api.setMode('auto'),
    (error) => error instanceof DcpModeError && error.code === DCP_MODE_ERROR_CODES.notLoaded,
  )
})

test('duplicate dshDcp provider never fails engine startup and logs one warning', () => {
  const ctx = engineCtx()
  const existing = { marker: 'host-owned' }
  ctx.provide('dshDcp', existing)
  assert.doesNotThrow(() => new DcpEngine(ctx, {}))
  assert.equal(ctx.get('dshDcp'), existing)
  const warnings = ctx.__warnings.filter((text) => text.includes(`"${DCP_SERVICE_NAME}"`))
  assert.equal(warnings.length, 1)
  assert.ok(warnings[0].includes('failed to provide service'))
})

// ---- setMode success path ----

test('setMode(manual) persists through settings.mutate, leaves raw config untouched, emits the event and closes the gate', async () => {
  const info = []
  const settings = createSettings({ revision: 5 })
  const ctx = engineCtx({
    services: { settings: settings.service },
    logger: { info: (text) => info.push(String(text)), warn: () => {} },
  })
  wireHost(ctx, settings)
  const raw = boxedConfig(settings)
  const descriptorBefore = Object.getOwnPropertyDescriptor(raw, 'mode')
  const boxBefore = raw.mode
  const engine = new DcpEngine(ctx, raw)
  const api = ctx.get('dshDcp')
  const events = []
  ctx.on(DCP_MODE_EVENT, (...args) => events.push(args))

  const result = await api.setMode('manual')
  assert.deepEqual(result, {
    mode: 'manual',
    previous: 'auto',
    persisted: true,
    revision: 6,
    storage: 'settings',
  })
  assert.equal(settings.calls.mutate.length, 1)
  assert.deepEqual(settings.calls.mutate[0], {
    ns: 'dsh-dcp',
    ops: [{ op: 'set', path: ['mode'], value: 'manual' }],
    expected: undefined,
  })
  assert.equal(engine.dcp.mode, 'manual')
  assert.equal(api.getMode(), 'manual')
  // The volatile reference box on [kRawConfig] must never be replaced.
  assert.deepEqual(Object.getOwnPropertyDescriptor(raw, 'mode'), descriptorBefore)
  assert.equal(raw.mode, boxBefore)
  assert.equal(raw.mode.get(), 'manual')
  assert.equal(rawConfigOf(engine), raw)
  assert.deepEqual(events, [['manual', 'auto', { persisted: true, storage: 'settings' }]])

  // A volatile update for another key after persistence keeps manual.
  await settings.service.mutate('dsh-dcp', [{ op: 'set', path: ['dedup'], value: false }])
  assert.equal(engine.dcp.mode, 'manual')
  assert.equal(engine.dcp.dedup, false)
  assert.deepEqual(Object.getOwnPropertyDescriptor(raw, 'mode'), descriptorBefore)

  const entered = info.filter((line) => line.includes('automatic compaction is off (mode: manual)'))
  assert.equal(entered.length, 1, 'transition log emitted by kShouldYield immediately')

  let superCalls = 0
  await withStubbedSuper('compactIfNeeded', async () => {
    superCalls += 1
    return fakeResult()
  }, async () => {
    const agent = { session: fakeSession('svc1'), options: {} }
    assert.equal(await engine.compactIfNeeded(agent, 'pressure', signal()), null)
  })
  assert.equal(superCalls, 0, 'gate is closed on the next pressure trigger')
})

test('setMode with a matching expectedRevision forwards it and returns the new revision', async () => {
  const settings = createSettings({ revision: 7 })
  const ctx = engineCtx({ services: { settings: settings.service } })
  const engine = new DcpEngine(ctx, { mode: 'auto' })
  const api = ctx.get('dshDcp')

  const result = await api.setMode('manual', { expectedRevision: 7 })
  assert.deepEqual(result, { mode: 'manual', previous: 'auto', persisted: true, revision: 8, storage: 'settings' })
  assert.equal(settings.calls.mutate[0].expected, 7)
  assert.equal(engine.dcp.mode, 'manual')
})

test('setMode manual then auto logs both transitions and re-opens the gate immediately', async () => {
  const info = []
  const settings = createSettings({ revision: 1 })
  const ctx = engineCtx({
    services: { settings: settings.service },
    logger: { info: (text) => info.push(String(text)), warn: () => {} },
  })
  const engine = new DcpEngine(ctx, { mode: 'auto' })
  const api = ctx.get('dshDcp')

  const manual = await api.setMode('manual')
  assert.deepEqual(manual, { mode: 'manual', previous: 'auto', persisted: true, revision: 2, storage: 'settings' })
  assert.equal(info.filter((line) => line.includes('automatic compaction is off (mode: manual)')).length, 1)

  const auto = await api.setMode('auto')
  assert.deepEqual(auto, { mode: 'auto', previous: 'manual', persisted: true, revision: 3, storage: 'settings' })
  assert.equal(engine.dcp.mode, 'auto')
  assert.equal(info.filter((line) => line.includes('automatic compaction resumed')).length, 1)
})

// ---- persistence opt-outs and failures ----

test('persist:false changes memory without calling settings.mutate and survives unrelated volatile updates', async () => {
  const settings = createSettings({ revision: 3 })
  const ctx = engineCtx({ services: { settings: settings.service } })
  wireHost(ctx, settings)
  const raw = boxedConfig(settings)
  const engine = new DcpEngine(ctx, raw)
  const api = ctx.get('dshDcp')
  const events = []
  ctx.on(DCP_MODE_EVENT, (...args) => events.push(args))

  const result = await api.setMode('manual', { persist: false })
  assert.deepEqual(result, {
    mode: 'manual',
    previous: 'auto',
    persisted: false,
    reason: 'not-requested',
  })
  assert.equal(settings.calls.mutate.length, 0)
  assert.equal(engine.dcp.mode, 'manual')
  assert.equal(raw.mode.get(), 'auto', 'the raw reference box is untouched')
  assert.deepEqual(events, [['manual', 'auto', { persisted: false, reason: 'not-requested' }]])

  // Another key's volatile update must not flush the session-only override.
  await settings.service.mutate('dsh-dcp', [{ op: 'set', path: ['dedup'], value: false }])
  assert.equal(engine.dcp.mode, 'manual')
  assert.equal(engine.dcp.dedup, false)
  assert.equal(api.getMode(), 'manual')
})

test('the runtime override clears when another writer changes the file mode', async () => {
  const settings = createSettings({ revision: 3, value: { mode: 'manual', dedup: true } })
  const ctx = engineCtx({ services: { settings: settings.service } })
  wireHost(ctx, settings)
  const raw = boxedConfig(settings)
  const engine = new DcpEngine(ctx, raw)
  const api = ctx.get('dshDcp')

  const result = await api.setMode('manual', { persist: false })
  assert.deepEqual(result, {
    mode: 'manual',
    previous: 'manual',
    persisted: false,
    reason: 'not-requested',
  })
  // A volatile update for another key keeps the override alive.
  await settings.service.mutate('dsh-dcp', [{ op: 'set', path: ['dedup'], value: false }])
  assert.equal(engine.dcp.mode, 'manual')
  assert.equal(api.getMode(), 'manual')

  // The file's mode changes underneath us: the override is cleared.
  settings.value.mode = 'auto'
  ctx.emit('loader/volatile-update')
  assert.equal(raw.mode.get(), 'auto')
  assert.equal(engine.dcp.mode, 'auto')
  assert.equal(api.getMode(), 'auto')
})

test('missing settings service reports persisted:false not-writable and keeps memory; required rolls back', async () => {
  let fileMode = 'auto'
  const raw = { mode: { get: () => fileMode } }
  const ctx = engineCtx()
  const engine = new DcpEngine(ctx, raw)
  const api = ctx.get('dshDcp')
  const events = []
  ctx.on(DCP_MODE_EVENT, (...args) => events.push(args))

  const result = await api.setMode('manual')
  assert.deepEqual(result, {
    mode: 'manual',
    previous: 'auto',
    persisted: false,
    reason: 'not-writable',
  })
  assert.equal(engine.dcp.mode, 'manual')
  assert.equal(fileMode, 'auto', 'the raw config is never written')
  assert.deepEqual(events, [['manual', 'auto', { persisted: false, reason: 'not-writable' }]])

  await assert.rejects(
    api.setMode('auto', { persist: 'required' }),
    (error) => error instanceof DcpModeError
      && error.code === DCP_MODE_ERROR_CODES.notWritable
      && error.detail === 'settings service is unavailable',
  )
  assert.equal(engine.dcp.mode, 'manual', 'failed required persist rolled back to previous')
  assert.equal(fileMode, 'auto')
  assert.equal(events.length, 1, 'no event on a rejected write')
  // Rollback restored the pre-call runtime override too, so a later file
  // reload of the unchanged file keeps the manual override.
  ctx.emit('loader/volatile-update')
  assert.equal(engine.dcp.mode, 'manual')
})

test('settings without our namespace is treated as not-writable', async () => {
  const calls = []
  const settings = {
    describe: () => [],
    mutate: async (...args) => { calls.push(args) },
  }
  let fileMode = 'auto'
  const raw = { mode: { get: () => fileMode } }
  const ctx = engineCtx({ services: { settings } })
  const engine = new DcpEngine(ctx, raw)
  const api = ctx.get('dshDcp')

  const result = await api.setMode('manual', { expectedRevision: 2 })
  assert.deepEqual(result, {
    mode: 'manual',
    previous: 'auto',
    persisted: false,
    reason: 'not-writable',
  })
  assert.equal(calls.length, 0, 'mutate not attempted without a descriptor')
  assert.equal(engine.dcp.mode, 'manual')

  await assert.rejects(
    api.setMode('auto', { expectedRevision: 2, persist: 'required' }),
    (error) => error instanceof DcpModeError
      && error.code === DCP_MODE_ERROR_CODES.notWritable
      && error.detail?.includes('not configurable'),
  )
  assert.equal(engine.dcp.mode, 'manual')
  assert.equal(fileMode, 'auto')
})

test('host rejecting mutate keeps memory by default and rolls back with persist:required', async () => {
  const settings = createSettings({ revision: 4 })
  settings.failNext(new Error('Configuration for "dsh-dcp" is overridden by a home patch'))
  let fileMode = 'auto'
  const raw = { mode: { get: () => fileMode } }
  const ctx = engineCtx({ services: { settings: settings.service } })
  const engine = new DcpEngine(ctx, raw)
  const api = ctx.get('dshDcp')
  const events = []
  ctx.on(DCP_MODE_EVENT, (...args) => events.push(args))

  const result = await api.setMode('manual')
  assert.deepEqual(result, {
    mode: 'manual',
    previous: 'auto',
    persisted: false,
    reason: 'not-writable',
  })
  assert.equal(engine.dcp.mode, 'manual')
  assert.equal(fileMode, 'auto')
  assert.deepEqual(events, [['manual', 'auto', { persisted: false, reason: 'not-writable' }]])

  settings.failNext(new Error('Configuration for "dsh-dcp" is overridden by a home patch'))
  await assert.rejects(
    api.setMode('auto', { persist: 'required' }),
    (error) => error instanceof DcpModeError
      && error.code === DCP_MODE_ERROR_CODES.notWritable
      && error.detail === 'Configuration for "dsh-dcp" is overridden by a home patch',
  )
  assert.equal(engine.dcp.mode, 'manual')
  assert.equal(fileMode, 'auto')
  assert.equal(events.length, 1)
})

// ---- conflicts ----

test('expectedRevision mismatch throws conflict before touching memory or mutate', async () => {
  const settings = createSettings({ revision: 5 })
  const raw = { mode: 'auto' }
  const ctx = engineCtx({ services: { settings: settings.service } })
  const engine = new DcpEngine(ctx, raw)
  const api = ctx.get('dshDcp')
  const events = []
  ctx.on(DCP_MODE_EVENT, (...args) => events.push(args))

  await assert.rejects(
    api.setMode('manual', { expectedRevision: 4 }),
    (error) => error instanceof DcpModeError
      && error.code === DCP_MODE_ERROR_CODES.conflict
      && error.detail === 'expected revision 4, actual 5',
  )
  assert.equal(engine.dcp.mode, 'auto')
  assert.equal(raw.mode, 'auto')
  assert.equal(settings.calls.mutate.length, 0)
  assert.equal(events.length, 0)
})

test('mutate throwing SETTINGS_CONFLICT rolls memory back to previous and throws conflict', async () => {
  const settings = createSettings({ revision: 5 })
  settings.failNext(conflictError())
  const raw = { mode: 'auto' }
  const ctx = engineCtx({ services: { settings: settings.service } })
  const engine = new DcpEngine(ctx, raw)
  const api = ctx.get('dshDcp')
  const events = []
  ctx.on(DCP_MODE_EVENT, (...args) => events.push(args))

  await assert.rejects(
    api.setMode('manual', { expectedRevision: 5 }),
    (error) => error instanceof DcpModeError
      && error.code === DCP_MODE_ERROR_CODES.conflict
      && error.detail === 'settings namespace "dsh-dcp" changed during write',
  )
  assert.equal(engine.dcp.mode, 'auto')
  assert.equal(raw.mode, 'auto')
  assert.equal(events.length, 0)
})

test('mutate conflict from manual to auto rolls back to manual', async () => {
  const settings = createSettings({ revision: 2 })
  settings.failNext(conflictError())
  const ctx = engineCtx({ services: { settings: settings.service } })
  const engine = new DcpEngine(ctx, { mode: 'manual' })
  const api = ctx.get('dshDcp')
  await assert.rejects(
    api.setMode('auto'),
    (error) => error instanceof DcpModeError && error.code === DCP_MODE_ERROR_CODES.conflict,
  )
  assert.equal(engine.dcp.mode, 'manual')
})

// ---- invalid input ----

test('setMode rejects invalid mode values without mutating memory or settings', async () => {
  const settings = createSettings({ revision: 1 })
  const raw = { mode: 'auto' }
  const ctx = engineCtx({ services: { settings: settings.service } })
  const engine = new DcpEngine(ctx, raw)
  const api = ctx.get('dshDcp')

  for (const value of ['off', 'AUTO', '', null, undefined, 1, {}]) {
    await assert.rejects(
      api.setMode(value),
      (error) => error instanceof DcpModeError
        && error.code === DCP_MODE_ERROR_CODES.invalidMode,
    )
  }
  assert.equal(engine.dcp.mode, 'auto')
  assert.equal(raw.mode, 'auto')
  assert.equal(settings.calls.mutate.length, 0)
})

// ---- serialization, conditional rollback, unload and option validation ----

test('setMode calls are serialized per engine: the second mutate waits and events follow call order', async () => {
  const first = deferred()
  const second = deferred()
  const gates = [first.promise, second.promise]
  let mutateCount = 0
  let revision = 0
  let ctx
  const files = { mode: 'auto' }
  const settings = {
    describe: () => [{ ns: 'dsh-dcp', revision, value: { ...files } }],
    async mutate(ns, ops) {
      const index = mutateCount
      mutateCount += 1
      await gates[index]
      files.mode = /** @type {any} */ (ops[0]).value
      revision += 1
      ctx.emit('loader/volatile-update')
    },
  }
  ctx = engineCtx({ services: { settings } })
  const raw = { mode: { get: () => files.mode } }
  const engine = new DcpEngine(ctx, raw)
  const api = ctx.get('dshDcp')
  const events = []
  ctx.on(DCP_MODE_EVENT, (...args) => events.push(args))

  const p1 = api.setMode('manual')
  const p2 = api.setMode('auto')
  await flush()
  assert.equal(mutateCount, 1, 'the second setMode must not reach mutate while the first is in flight')

  first.resolve()
  const r1 = await p1
  assert.deepEqual(r1, { mode: 'manual', previous: 'auto', persisted: true, revision: 1, storage: 'settings' })
  assert.deepEqual(events.map((event) => event.slice(0, 2)), [['manual', 'auto']])
  await flush()
  assert.equal(mutateCount, 2, 'the second setMode runs only after the first settles')

  second.resolve()
  const r2 = await p2
  assert.deepEqual(r2, { mode: 'auto', previous: 'manual', persisted: true, revision: 2, storage: 'settings' })
  assert.deepEqual(events.map((event) => event.slice(0, 2)), [['manual', 'auto'], ['auto', 'manual']])
  assert.equal(events[1][1], 'manual', 'previous is the value inside the queue, not the call-time snapshot')
  assert.equal(engine.dcp.mode, 'auto')
  assert.equal(api.getMode(), 'auto')
})

test('a failed required write does not roll back when later work already moved memory', async () => {
  const gate = deferred()
  const settings = createSettings({ revision: 1 })
  settings.beforeResolve(() => gate.promise)
  settings.failNext(new Error('blocked by host'))
  const ctx = engineCtx({ services: { settings: settings.service } })
  wireHost(ctx, settings)
  const raw = boxedConfig(settings)
  const engine = new DcpEngine(ctx, raw)
  const api = ctx.get('dshDcp')
  const events = []
  ctx.on(DCP_MODE_EVENT, (...args) => events.push(args))

  const pending = api.setMode('manual', { persist: 'required' })
  await flush()
  assert.equal(engine.dcp.mode, 'manual')
  // A later runtime switch moves memory away from the value this call set.
  engine.setSessionMode('auto')
  gate.resolve()
  await assert.rejects(
    pending,
    (error) => error instanceof DcpModeError && error.code === DCP_MODE_ERROR_CODES.notWritable,
  )
  assert.equal(engine.dcp.mode, 'auto', 'rollback skipped: memory is no longer the value this call set')
  assert.equal(events.length, 0)
  // The later call's override also survives the failed call's bookkeeping.
  ctx.emit('loader/volatile-update')
  assert.equal(engine.dcp.mode, 'auto')
  assert.equal(api.getMode(), 'auto')
})

test('unloading while mutate is in flight skips memory changes and the mode event', async () => {
  {
    const gate = deferred()
    const settings = createSettings({ revision: 1 })
    settings.beforeResolve(() => gate.promise)
    const ctx = engineCtx({ services: { settings: settings.service } })
    wireHost(ctx, settings)
    const raw = boxedConfig(settings)
    const engine = new DcpEngine(ctx, raw)
    const api = ctx.get('dshDcp')
    const events = []
    ctx.on(DCP_MODE_EVENT, (...args) => events.push(args))

    const pending = api.setMode('manual')
    await flush()
    assert.equal(settings.calls.mutate.length, 1)
    disposeService(ctx)
    gate.resolve()
    const result = await pending
    assert.deepEqual(result, { mode: 'manual', previous: 'auto', persisted: true, revision: 2, storage: 'settings' })
    assert.equal(events.length, 0, 'no mode event after unload')
    assert.equal(engine.dcp.mode, 'manual')
  }
  {
    const gate = deferred()
    const settings = createSettings({ revision: 1 })
    settings.beforeResolve(() => gate.promise)
    settings.failNext(new Error('blocked by host'))
    const ctx = engineCtx({ services: { settings: settings.service } })
    wireHost(ctx, settings)
    const raw = boxedConfig(settings)
    const engine = new DcpEngine(ctx, raw)
    const api = ctx.get('dshDcp')
    const events = []
    ctx.on(DCP_MODE_EVENT, (...args) => events.push(args))

    const pending = api.setMode('manual', { persist: 'required' })
    await flush()
    assert.equal(engine.dcp.mode, 'manual')
    disposeService(ctx)
    gate.resolve()
    await assert.rejects(
      pending,
      (error) => error instanceof DcpModeError && error.code === DCP_MODE_ERROR_CODES.notWritable,
    )
    assert.equal(engine.dcp.mode, 'manual', 'no rollback after unload')
    assert.equal(events.length, 0)
  }
})

test('setMode rejects invalid options with invalid-options and persist:false ignores expectedRevision', async () => {
  const settings = createSettings({ revision: 4 })
  const ctx = engineCtx({ services: { settings: settings.service } })
  const engine = new DcpEngine(ctx, boxedConfig(settings))
  const api = ctx.get('dshDcp')
  const invalid = [
    () => api.setMode('manual', { persist: 'bogus' }),
    () => api.setMode('manual', { expectedRevision: '0' }),
    () => api.setMode('manual', { expectedRevision: -1 }),
    () => api.setMode('manual', { expectedRevision: 1.5 }),
    () => api.setMode('manual', null),
    () => api.setMode('manual', 42),
    () => api.setMode('manual', []),
  ]
  for (const call of invalid) {
    await assert.rejects(
      call(),
      (error) => error instanceof DcpModeError && error.code === DCP_MODE_ERROR_CODES.invalidOptions,
    )
  }
  assert.equal(engine.dcp.mode, 'auto')
  assert.equal(settings.calls.mutate.length, 0)
  assert.equal(settings.calls.describe.length, 0, 'invalid options reject before any settings preflight')

  const settings2 = createSettings({ revision: 4 })
  const ctx2 = engineCtx({ services: { settings: settings2.service } })
  const engine2 = new DcpEngine(ctx2, boxedConfig(settings2))
  const api2 = ctx2.get('dshDcp')
  const result = await api2.setMode('manual', { persist: false, expectedRevision: 999 })
  assert.deepEqual(result, {
    mode: 'manual',
    previous: 'auto',
    persisted: false,
    reason: 'not-requested',
  })
  assert.equal(settings2.calls.mutate.length, 0)
  assert.equal(settings2.calls.describe.length, 0, 'persist:false skips the revision preflight')
  assert.equal(engine2.dcp.mode, 'manual')
})

test('starting in manual logs once and switching to auto logs automatic compaction resumed', async () => {
  const info = []
  const settings = createSettings({ revision: 1, value: { mode: 'manual', dedup: true } })
  const ctx = engineCtx({
    services: { settings: settings.service },
    logger: { info: (text) => info.push(String(text)), warn: () => {} },
  })
  wireHost(ctx, settings)
  const engine = new DcpEngine(ctx, boxedConfig(settings))
  const api = ctx.get('dshDcp')

  const startup = info.filter((line) => line.includes('automatic compaction is off (mode: manual)'))
  assert.equal(startup.length, 1)
  assert.ok(startup[0].includes('/dcp compact still works'))
  assert.equal(engine.dcp.mode, 'manual')

  const result = await api.setMode('auto')
  assert.deepEqual(result, { mode: 'auto', previous: 'manual', persisted: true, revision: 2, storage: 'settings' })
  assert.equal(info.filter((line) => line.includes('automatic compaction resumed')).length, 1)
  assert.equal(info.filter((line) => line.includes('automatic compaction is off (mode: manual)')).length, 1)
})

test('parseDcpMode safely rejects null-prototype objects and the public api is frozen', () => {
  const nullProto = Object.create(null)
  assert.throws(
    () => parseDcpMode(nullProto),
    (error) => error instanceof DcpModeError && error.code === DCP_MODE_ERROR_CODES.invalidMode,
  )
  const ctx = engineCtx()
  new DcpEngine(ctx, {})
  const api = ctx.get('dshDcp')
  assert.equal(Object.isFrozen(api), true)
  assert.throws(() => { /** @type {any} */ (api).extra = 1 }, TypeError)
})

// ---- explicit mode writes and the run override ----

/** Read the engine's runtime mode override (private symbol) for assertions. */
function modeOverrideOf(engine) {
  const key = Object.getOwnPropertySymbols(engine).find((symbol) => symbol.description === 'dsh-dcp.modeOverride')
  return key ? /** @type {any} */ (engine)[key] : undefined
}

test('a volatile update naming the mode path clears the override even when the value is unchanged (path arrays)', async () => {
  let fileMode = 'auto'
  const settings = createSettings({ revision: 3 })
  const ctx = engineCtx({ services: { settings: settings.service } })
  const raw = { mode: { get: () => fileMode } }
  const engine = new DcpEngine(ctx, raw)
  const api = ctx.get('dshDcp')

  await api.setMode('manual', { persist: false })
  assert.equal(engine.dcp.mode, 'manual')
  assert.equal(api.getMode(), 'manual')

  // The host payload is an array of path arrays: [['mode']].
  ctx.emit('loader/volatile-update', [['mode']])
  assert.equal(raw.mode.get(), 'auto')
  assert.equal(engine.dcp.mode, 'auto')
  assert.equal(api.getMode(), 'auto')
})

test('a volatile update naming the mode path clears the override even when the value is unchanged (path strings)', async () => {
  let fileMode = 'auto'
  const settings = createSettings({ revision: 3 })
  const ctx = engineCtx({ services: { settings: settings.service } })
  const raw = { mode: { get: () => fileMode } }
  const engine = new DcpEngine(ctx, raw)
  const api = ctx.get('dshDcp')

  await api.setMode('manual', { persist: false })
  assert.equal(api.getMode(), 'manual')

  // String-array payload: ['mode'].
  ctx.emit('loader/volatile-update', ['mode'])
  assert.equal(engine.dcp.mode, 'auto')
  assert.equal(api.getMode(), 'auto')
})

test('a volatile update without paths keeps the override when the value is unchanged', async () => {
  let fileMode = 'auto'
  const settings = createSettings({ revision: 3 })
  const ctx = engineCtx({ services: { settings: settings.service } })
  const raw = { mode: { get: () => fileMode } }
  const engine = new DcpEngine(ctx, raw)
  const api = ctx.get('dshDcp')

  await api.setMode('manual', { persist: false })
  ctx.emit('loader/volatile-update')
  assert.equal(engine.dcp.mode, 'manual')
  assert.equal(api.getMode(), 'manual')

  // Without paths, a changed value is still the fallback signal.
  fileMode = 'auto'
  ctx.emit('loader/volatile-update')
  assert.equal(api.getMode(), 'manual')
  fileMode = 'manual'
  ctx.emit('loader/volatile-update')
  // changed value clears the override, yet resolves to the same manual mode
  assert.equal(engine.dcp.mode, 'manual')
  assert.equal(api.getMode(), 'manual')
})

test('settings/document-updated lets a session override yield to an explicit host write', async () => {
  const settings = createSettings({ revision: 3 })
  const entry = { id: 'dsh-dcp', name: '/x/node_modules/@aiwayds/dsh-dcp/lib/index.js', config: { thresholdRatio: 0.7 } }
  const ctx = engineCtx({ services: { settings: settings.service }, entries: [entry] })
  const raw = { mode: { get: () => entry.options.config.mode ?? 'auto' } }
  const engine = new DcpEngine(ctx, raw)
  const api = ctx.get('dshDcp')
  assert.equal(entry.options.config.mode, undefined)

  await api.setMode('manual', { persist: false })
  assert.equal(api.getMode(), 'manual')

  // An unrelated key's save leaves the explicit mode absent: override survives.
  ctx.emit('settings/document-updated', 'dsh-dcp', 1)
  assert.equal(api.getMode(), 'manual')

  // Another writer explicitly writes mode: auto via settings.mutate.
  entry.options.config.mode = 'auto'
  ctx.emit('settings/document-updated', 'dsh-dcp', 2)
  assert.equal(engine.dcp.mode, 'auto')
  assert.equal(api.getMode(), 'auto')
  assert.equal(modeOverrideOf(engine), undefined)
})

test('unload during a successful save still reports revision, with and without expectedRevision', async () => {
  for (const expected of [undefined, 5]) {
    const gate = deferred()
    let revision = expected === undefined ? 2 : 5
    let listed = true
    const files = { mode: 'auto' }
    const settings = {
      describe: () => (listed ? [{ ns: 'dsh-dcp', revision, value: { ...files } }] : []),
      async mutate(ns, ops, expectedRevision) {
        await gate.promise
        if (expectedRevision !== undefined && expectedRevision !== revision) {
          throw Object.assign(new Error('revision conflict'), { code: 'SETTINGS_CONFLICT' })
        }
        const op = /** @type {any} */ (ops[0])
        files.mode = op.value
        revision += 1
      },
    }
    const ctx = engineCtx({ services: { settings } })
    const raw = { mode: { get: () => files.mode } }
    const engine = new DcpEngine(ctx, raw)
    const api = ctx.get('dshDcp')

    const pending = api.setMode('manual', expected === undefined ? undefined : { expectedRevision: expected })
    await flush()
    // The engine unloads while mutate is in flight; the namespace is no longer listed.
    listed = false
    disposeService(ctx)
    gate.resolve()

    const result = await pending
    assert.deepEqual(result, {
      mode: 'manual',
      previous: 'auto',
      persisted: true,
      revision: (expected === undefined ? 2 : 5) + 1,
      storage: 'settings',
    })
    assert.equal(engine.dcp.mode, 'manual')
  }
})

// ---- package exports, files and published contents ----

test('package exports the ./mode entry with types and ships types/mode.d.ts only', async () => {
  const modeModule = await import('@aiwayds/dsh-dcp/mode')
  assert.equal(modeModule.DCP_SERVICE_NAME, 'dshDcp')
  assert.equal(modeModule.DCP_MODE_EVENT, 'dsh-dcp/mode')
  assert.deepEqual([...modeModule.DCP_MODES], ['auto', 'manual'])
  assert.equal(typeof modeModule.parseDcpMode, 'function')
  assert.equal(typeof modeModule.DcpModeError, 'function')
  assert.equal(modeModule.parseDcpMode('manual'), 'manual')
  assert.throws(() => modeModule.parseDcpMode('off'), (/** @type {any} */ error) => error?.code === 'invalid-mode')

  const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
  assert.deepEqual(pkg.exports['./mode'], {
    types: './types/mode.d.ts',
    default: './lib/mode.js',
  })
  assert.ok(pkg.files.includes('types/mode.d.ts'), 'package files include types/mode.d.ts')
  assert.ok(!pkg.files.includes('types'), 'the whole types directory is not packed')
  assert.ok(!pkg.files.some((entry) => entry.includes('fixture')), 'consumer fixture stays out of the package')
})

test('pnpm pack --dry-run includes types/mode.d.ts and excludes the consumer fixture', () => {
  const repoRoot = new URL('..', import.meta.url).pathname
  const output = execFileSync('pnpm', ['pack', '--dry-run'], { cwd: repoRoot, encoding: 'utf8' })
  assert.ok(output.includes('types/mode.d.ts'), `pack listing missing types/mode.d.ts:\n${output}`)
  assert.ok(!output.includes('mode.consumer.fixture.ts'), `pack listing leaked the fixture:\n${output}`)
})
