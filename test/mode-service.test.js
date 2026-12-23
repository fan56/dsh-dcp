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
 * successful mutate; expectedRevision is checked like the host does.
 */
function createSettings({ revision = 0, namespace = 'dsh-dcp' } = {}) {
  /** @type {{ mutate: Array<{ ns: string, ops: unknown[], expected: number | undefined }>, describe: number[] }} */
  const calls = { mutate: [], describe: [] }
  let currentRevision = revision
  /** @type {Error | null} */
  let failNext = null
  const service = {
    describe() {
      calls.describe.push(currentRevision)
      return [{ ns: namespace, revision: currentRevision, value: { mode: 'auto' } }]
    },
    /**
     * @param {string} ns
     * @param {unknown[]} ops
     * @param {number | undefined} expected
     */
    async mutate(ns, ops, expected) {
      calls.mutate.push({ ns, ops, expected })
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
      currentRevision += 1
    },
  }
  return {
    calls,
    service,
    get revision() { return currentRevision },
    /** @param {Error} error */
    failNext(error) { failNext = error },
    /** @param {number} next */
    setRevision(next) { currentRevision = next },
  }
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

test('setMode(manual) persists through settings.mutate, emits the event and closes the gate immediately', async () => {
  const info = []
  const settings = createSettings({ revision: 5 })
  const raw = { mode: 'auto', dedup: true }
  const ctx = engineCtx({
    services: { settings: settings.service },
    logger: { info: (text) => info.push(String(text)), warn: () => {} },
  })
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
  })
  assert.equal(settings.calls.mutate.length, 1)
  assert.deepEqual(settings.calls.mutate[0], {
    ns: 'dsh-dcp',
    ops: [{ op: 'set', path: ['mode'], value: 'manual' }],
    expected: undefined,
  })
  assert.equal(engine.dcp.mode, 'manual')
  assert.equal(api.getMode(), 'manual')
  assert.equal(raw.mode, 'manual')
  assert.deepEqual(events, [['manual', 'auto', { persisted: true, reason: undefined }]])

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

  // A later volatile update for another key re-reads raw config; because
  // setMode updated raw.mode, mode stays manual.
  raw.dedup = false
  ctx.emit('loader/volatile-update')
  assert.equal(engine.dcp.mode, 'manual')
  assert.equal(engine.dcp.dedup, false)
})

test('setMode with a matching expectedRevision forwards it and returns the new revision', async () => {
  const settings = createSettings({ revision: 7 })
  const ctx = engineCtx({ services: { settings: settings.service } })
  const engine = new DcpEngine(ctx, { mode: 'auto' })
  const api = ctx.get('dshDcp')

  const result = await api.setMode('manual', { expectedRevision: 7 })
  assert.deepEqual(result, { mode: 'manual', previous: 'auto', persisted: true, revision: 8 })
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
  assert.deepEqual(manual, { mode: 'manual', previous: 'auto', persisted: true, revision: 2 })
  assert.equal(info.filter((line) => line.includes('automatic compaction is off (mode: manual)')).length, 1)

  const auto = await api.setMode('auto')
  assert.deepEqual(auto, { mode: 'auto', previous: 'manual', persisted: true, revision: 3 })
  assert.equal(engine.dcp.mode, 'auto')
  assert.equal(info.filter((line) => line.includes('automatic compaction resumed')).length, 1)
})

// ---- persistence opt-outs and failures ----

test('persist:false changes memory without calling settings.mutate', async () => {
  const settings = createSettings({ revision: 3 })
  const raw = { mode: 'auto' }
  const ctx = engineCtx({ services: { settings: settings.service } })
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
  assert.equal(raw.mode, 'manual')
  assert.deepEqual(events, [['manual', 'auto', { persisted: false, reason: 'not-requested' }]])

  raw.dedup = false
  ctx.emit('loader/volatile-update')
  assert.equal(engine.dcp.mode, 'manual', 'raw.mode was updated so volatile sync keeps manual')
})

test('missing settings service reports persisted:false not-writable and keeps memory; required rolls back', async () => {
  const raw = { mode: 'auto' }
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
  assert.equal(raw.mode, 'manual')
  assert.deepEqual(events, [['manual', 'auto', { persisted: false, reason: 'not-writable' }]])

  await assert.rejects(
    api.setMode('auto', { persist: 'required' }),
    (error) => error instanceof DcpModeError
      && error.code === DCP_MODE_ERROR_CODES.notWritable
      && error.detail === 'settings service is unavailable',
  )
  assert.equal(engine.dcp.mode, 'manual', 'failed required persist rolled back to previous')
  assert.equal(raw.mode, 'manual')
  assert.equal(events.length, 1, 'no event on a rejected write')
})

test('settings without our namespace is treated as not-writable', async () => {
  const calls = []
  const settings = {
    describe: () => [],
    mutate: async (...args) => { calls.push(args) },
  }
  const raw = { mode: 'auto' }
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
  assert.equal(raw.mode, 'manual')
})

test('host rejecting mutate keeps memory by default and rolls back with persist:required', async () => {
  const settings = createSettings({ revision: 4 })
  settings.failNext(new Error('Configuration for "dsh-dcp" is overridden by a home patch'))
  const raw = { mode: 'auto' }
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
  assert.equal(raw.mode, 'manual')
  assert.deepEqual(events, [['manual', 'auto', { persisted: false, reason: 'not-writable' }]])

  settings.failNext(new Error('Configuration for "dsh-dcp" is overridden by a home patch'))
  await assert.rejects(
    api.setMode('auto', { persist: 'required' }),
    (error) => error instanceof DcpModeError
      && error.code === DCP_MODE_ERROR_CODES.notWritable
      && error.detail === 'Configuration for "dsh-dcp" is overridden by a home patch',
  )
  assert.equal(engine.dcp.mode, 'manual')
  assert.equal(raw.mode, 'manual')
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
