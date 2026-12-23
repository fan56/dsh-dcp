import { test } from 'node:test'
import assert from 'node:assert/strict'
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DcpEngine, __test } from '../lib/index.js'
import { DCP_MODE_EVENT, DCP_MODE_ERROR_CODES, DcpModeError } from '../lib/mode.js'
import { createMockCtx, listEffects } from './helpers/mock-ctx.js'

const ENTRY_ID = 'dsh-dcp'
const ENTRY_NAME = '/x/node_modules/@aiwayds/dsh-dcp/lib/index.js'
const HOST_REFUSAL = 'Configuration for "dsh-dcp" is overridden by a home patch or command-line overlay'
const BACKUP_NAME = 'cordis.patch.yml.bak.dsh-dcp'

function makeTempHome(t) {
  const home = mkdtempSync(join(tmpdir(), 'dcp-mode-file-'))
  const previous = process.env.DSH_HOME
  process.env.DSH_HOME = home
  t.after(() => {
    if (previous === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previous
    rmSync(home, { recursive: true, force: true })
  })
  return home
}

const baseEntry = (overrides = {}) => ({
  id: ENTRY_ID,
  options: { id: ENTRY_ID, name: ENTRY_NAME, config: { thresholdRatio: 0.7 } },
  ...overrides,
})

function entryWithProfile(profileDir) {
  return baseEntry({ parent: { tree: { filename: join(profileDir, 'cordis.yml') } } })
}

/** @param {{ services?: Record<string, any>, entries?: any[], entry?: any, logger?: any }} [options] */
function engineCtx(options = {}) {
  const { services, entries, entry = baseEntry(), logger } = options
  return createMockCtx({
    services,
    entries,
    logger,
    fiber: { state: 2, name: 'DcpEngine', entry },
  })
}

function refusingSettings({ revision = 3, message = HOST_REFUSAL } = {}) {
  /** @type {{ mutate: any[], describe: number }} */
  const calls = { mutate: [], describe: 0 }
  const service = {
    describe() {
      calls.describe += 1
      return [{ ns: ENTRY_ID, revision, value: { mode: 'auto' } }]
    },
    async mutate(ns, ops, expected) {
      calls.mutate.push({ ns, ops, expected })
      throw new Error(message)
    },
  }
  return { service, calls }
}

function acceptingSettings({ revision = 3 } = {}) {
  /** @type {{ mutate: any[], describe: number }} */
  const calls = { mutate: [], describe: 0 }
  let current = revision
  const service = {
    describe() {
      calls.describe += 1
      return [{ ns: ENTRY_ID, revision: current, value: { mode: 'auto' } }]
    },
    async mutate(ns, ops, expected) {
      calls.mutate.push({ ns, ops, expected })
      current += 1
    },
  }
  return { service, calls }
}

function conflictSettings() {
  return {
    describe: () => [{ ns: ENTRY_ID, revision: 3, value: { mode: 'auto' } }],
    async mutate() {
      throw Object.assign(new Error('settings namespace "dsh-dcp" changed during write'), { code: 'SETTINGS_CONFLICT' })
    },
  }
}

const SETUP_PATCH = `# user header
# dsh-dcp — deterministic compaction backend (added by @aiwayds/dsh-dcp setup).
- id: compaction-basic
  name: '@deepseek-ai/dsh-compaction-basic'
  config:
    auto: false
- insert:
    - id: dsh-dcp
      name: '@aiwayds/dsh-dcp'
      config:
        thresholdRatio: 0.7
        language: zh
# user tail
`

const SETUP_PATCH_MANUAL = SETUP_PATCH.replace('        language: zh\n', '        language: zh\n        mode: manual\n')

function writeHomePatch(home, text = SETUP_PATCH) {
  const file = join(home, 'cordis.patch.yml')
  writeFileSync(file, text)
  return file
}

test('file fallback: host refuses mutate -> writes mode into the home patch, reports storage:file, keeps override', async (t) => {
  const home = makeTempHome(t)
  const file = writeHomePatch(home)
  const settings = refusingSettings()
  const entries = [baseEntry()]
  const ctx = engineCtx({ services: { settings: settings.service }, entries })
  const raw = { mode: { get: () => 'auto' }, dedup: { get: () => true } }
  const engine = new DcpEngine(ctx, raw)
  const api = ctx.get('dshDcp')
  const events = []
  ctx.on(DCP_MODE_EVENT, (...args) => events.push(args))

  const result = await api.setMode('manual')
  assert.deepEqual(result, { mode: 'manual', previous: 'auto', persisted: true, storage: 'file' })
  assert.equal(Object.hasOwn(result, 'revision'), false, 'file fallback carries no revision')
  assert.deepEqual(events, [['manual', 'auto', { persisted: true, storage: 'file' }]])
  assert.equal(api.getMode(), 'manual')
  assert.equal(engine.dcp.mode, 'manual')
  assert.equal(settings.calls.mutate.length, 1)
  assert.equal(readFileSync(file, 'utf8'), SETUP_PATCH_MANUAL)
  const backups = readdirSync(home).filter((name) => name.includes('.bak'))
  assert.deepEqual(backups, [BACKUP_NAME])
  assert.equal(readFileSync(join(home, BACKUP_NAME), 'utf8'), SETUP_PATCH)

  // The runtime override survives unrelated volatile updates and the host's
  // settings document snapshot compare (the raw config is still auto).
  ctx.emit('loader/volatile-update', [['dedup']])
  assert.equal(api.getMode(), 'manual')
  ctx.emit('settings/document-updated', ENTRY_ID, 1)
  assert.equal(api.getMode(), 'manual')
  assert.equal(engine.dcp.mode, 'manual')
})

test('file fallback: missing settings service uses the patch file; persist:required resolves', async (t) => {
  const home = makeTempHome(t)
  const file = writeHomePatch(home)
  const ctx = engineCtx()
  const engine = new DcpEngine(ctx, { mode: { get: () => 'auto' } })
  const api = ctx.get('dshDcp')
  const events = []
  ctx.on(DCP_MODE_EVENT, (...args) => events.push(args))

  const result = await api.setMode('manual', { persist: 'required' })
  assert.deepEqual(result, { mode: 'manual', previous: 'auto', persisted: true, storage: 'file' })
  assert.deepEqual(events, [['manual', 'auto', { persisted: true, storage: 'file' }]])
  assert.equal(readFileSync(file, 'utf8'), SETUP_PATCH_MANUAL)
  assert.equal(existsSync(join(home, BACKUP_NAME)), true)
})

test('file fallback: host refusal with persist:required resolves instead of throwing', async (t) => {
  const home = makeTempHome(t)
  writeHomePatch(home)
  const settings = refusingSettings()
  const ctx = engineCtx({ services: { settings: settings.service } })
  new DcpEngine(ctx, { mode: { get: () => 'auto' } })
  const api = ctx.get('dshDcp')
  const result = await api.setMode('manual', { persist: 'required' })
  assert.deepEqual(result, { mode: 'manual', previous: 'auto', persisted: true, storage: 'file' })
  assert.equal(api.getMode(), 'manual')
})

test('file fallback: expectedRevision preflight passes then file fallback drops the revision', async (t) => {
  const home = makeTempHome(t)
  writeHomePatch(home)
  const settings = refusingSettings({ revision: 5 })
  const ctx = engineCtx({ services: { settings: settings.service } })
  new DcpEngine(ctx, { mode: { get: () => 'auto' } })
  const api = ctx.get('dshDcp')

  const result = await api.setMode('manual', { expectedRevision: 5 })
  assert.deepEqual(result, { mode: 'manual', previous: 'auto', persisted: true, storage: 'file' })
  assert.equal(settings.calls.mutate[0].expected, 5)
})

test('file fallback: expectedRevision mismatch still throws conflict and never touches the file', async (t) => {
  const home = makeTempHome(t)
  const file = writeHomePatch(home)
  const settings = refusingSettings({ revision: 5 })
  const ctx = engineCtx({ services: { settings: settings.service } })
  new DcpEngine(ctx, { mode: { get: () => 'auto' } })
  const api = ctx.get('dshDcp')

  await assert.rejects(
    api.setMode('manual', { expectedRevision: 4 }),
    (error) => error instanceof DcpModeError && error.code === DCP_MODE_ERROR_CODES.conflict,
  )
  assert.equal(readFileSync(file, 'utf8'), SETUP_PATCH)
  assert.equal(existsSync(join(home, BACKUP_NAME)), false)
  assert.equal(settings.calls.mutate.length, 0)
})

test('file fallback: mutate conflict throws conflict and does not fall back to the file', async (t) => {
  const home = makeTempHome(t)
  const file = writeHomePatch(home)
  const ctx = engineCtx({ services: { settings: conflictSettings() } })
  const engine = new DcpEngine(ctx, { mode: { get: () => 'auto' } })
  const api = ctx.get('dshDcp')

  await assert.rejects(
    api.setMode('manual'),
    (error) => error instanceof DcpModeError && error.code === DCP_MODE_ERROR_CODES.conflict,
  )
  assert.equal(engine.dcp.mode, 'auto')
  assert.equal(readFileSync(file, 'utf8'), SETUP_PATCH)
  assert.equal(existsSync(join(home, BACKUP_NAME)), false)
})

test('file fallback: persist:false never writes the patch file', async (t) => {
  const home = makeTempHome(t)
  const file = writeHomePatch(home)
  const ctx = engineCtx()
  new DcpEngine(ctx, { mode: { get: () => 'auto' } })
  const api = ctx.get('dshDcp')

  const result = await api.setMode('manual', { persist: false })
  assert.deepEqual(result, { mode: 'manual', previous: 'auto', persisted: false, reason: 'not-requested' })
  assert.equal(api.getMode(), 'manual')
  assert.equal(readFileSync(file, 'utf8'), SETUP_PATCH)
  assert.equal(existsSync(join(home, BACKUP_NAME)), false)
})

test('file fallback: flow-style config is not writable, keeps memory, and required rolls back', async (t) => {
  const home = makeTempHome(t)
  const flow = `- insert:\n    - id: dsh-dcp\n      name: '@aiwayds/dsh-dcp'\n      config: { thresholdRatio: 0.7 }\n`
  const file = writeHomePatch(home, flow)
  const settings = refusingSettings()
  const ctx = engineCtx({ services: { settings: settings.service } })
  const engine = new DcpEngine(ctx, { mode: { get: () => 'auto' } })
  const api = ctx.get('dshDcp')
  const events = []
  ctx.on(DCP_MODE_EVENT, (...args) => events.push(args))

  const result = await api.setMode('manual')
  assert.deepEqual(result, { mode: 'manual', previous: 'auto', persisted: false, reason: 'not-writable' })
  assert.deepEqual(events, [['manual', 'auto', { persisted: false, reason: 'not-writable' }]])
  assert.equal(readFileSync(file, 'utf8'), flow)
  assert.equal(existsSync(join(home, BACKUP_NAME)), false)

  await assert.rejects(
    api.setMode('auto', { persist: 'required' }),
    (error) => error instanceof DcpModeError && error.code === DCP_MODE_ERROR_CODES.notWritable,
  )
  assert.equal(engine.dcp.mode, 'manual', 'failed required fallback rolled back')
  assert.equal(readFileSync(file, 'utf8'), flow)
})

test('file fallback: no entry (or duplicate entries) reports not-writable and leaves files alone', async (t) => {
  const home = makeTempHome(t)
  const duplicate = `- insert:\n    - id: dsh-dcp\n      config:\n        thresholdRatio: 0.7\n    - id: dsh-dcp\n      config:\n        thresholdRatio: 0.8\n`
  const file = writeHomePatch(home, duplicate)
  const ctx = engineCtx()
  const engine = new DcpEngine(ctx, { mode: { get: () => 'auto' } })
  const api = ctx.get('dshDcp')

  const result = await api.setMode('manual')
  assert.deepEqual(result, { mode: 'manual', previous: 'auto', persisted: false, reason: 'not-writable' })
  await assert.rejects(
    api.setMode('auto', { persist: 'required' }),
    (error) => error instanceof DcpModeError && error.code === DCP_MODE_ERROR_CODES.notWritable,
  )
  assert.equal(engine.dcp.mode, 'manual')
  assert.equal(readFileSync(file, 'utf8'), duplicate)
  assert.equal(existsSync(join(home, BACKUP_NAME)), false)

  const emptyHome = mkdtempSync(join(tmpdir(), 'dcp-mode-empty-'))
  t.after(() => rmSync(emptyHome, { recursive: true, force: true }))
  process.env.DSH_HOME = emptyHome
  const ctx2 = engineCtx()
  new DcpEngine(ctx2, { mode: { get: () => 'auto' } })
  const api2 = ctx2.get('dshDcp')
  assert.deepEqual(await api2.setMode('manual'), {
    mode: 'manual', previous: 'auto', persisted: false, reason: 'not-writable',
  })
})

test('file fallback: already at target returns success without rewriting or backing up', async (t) => {
  const home = makeTempHome(t)
  const file = writeHomePatch(home, SETUP_PATCH_MANUAL)
  const ctx = engineCtx()
  new DcpEngine(ctx, { mode: { get: () => 'auto' } })
  const api = ctx.get('dshDcp')

  const result = await api.setMode('manual')
  assert.deepEqual(result, { mode: 'manual', previous: 'auto', persisted: true, storage: 'file' })
  assert.equal(readFileSync(file, 'utf8'), SETUP_PATCH_MANUAL)
  assert.equal(existsSync(join(home, BACKUP_NAME)), false)
})

test('file fallback: rolling backup stays one fixed file across repeated changes', async (t) => {
  const home = makeTempHome(t)
  const file = writeHomePatch(home)
  const settings = refusingSettings()
  const ctx = engineCtx({ services: { settings: settings.service } })
  const engine = new DcpEngine(ctx, { mode: { get: () => 'auto' } })
  const api = ctx.get('dshDcp')

  await api.setMode('manual')
  assert.equal(readFileSync(file, 'utf8'), SETUP_PATCH_MANUAL)
  assert.equal(readFileSync(join(home, BACKUP_NAME), 'utf8'), SETUP_PATCH)

  const afterManual = readFileSync(file, 'utf8')
  const second = await api.setMode('auto')
  assert.deepEqual(second, { mode: 'auto', previous: 'manual', persisted: true, storage: 'file' })
  assert.equal(api.getMode(), 'auto')
  const afterAuto = afterManual.replace('        mode: manual\n', '        mode: auto\n')
  assert.equal(readFileSync(file, 'utf8'), afterAuto)
  assert.deepEqual(readdirSync(home).filter((name) => name.includes('.bak')), [BACKUP_NAME])
  assert.equal(readFileSync(join(home, BACKUP_NAME), 'utf8'), afterManual, 'backup holds the content before the last write')
})

test('file fallback: host settings write success reports storage:settings and leaves the patch file untouched', async (t) => {
  const home = makeTempHome(t)
  const file = writeHomePatch(home)
  const settings = acceptingSettings({ revision: 3 })
  const ctx = engineCtx({ services: { settings: settings.service } })
  new DcpEngine(ctx, { mode: { get: () => 'auto' } })
  const api = ctx.get('dshDcp')
  const events = []
  ctx.on(DCP_MODE_EVENT, (...args) => events.push(args))

  const result = await api.setMode('manual')
  assert.deepEqual(result, { mode: 'manual', previous: 'auto', persisted: true, revision: 4, storage: 'settings' })
  assert.deepEqual(events, [['manual', 'auto', { persisted: true, storage: 'settings' }]])
  assert.equal(readFileSync(file, 'utf8'), SETUP_PATCH)
  assert.equal(existsSync(join(home, BACKUP_NAME)), false)
})

test('file fallback: profile patch entry is preferred over the home patch', async (t) => {
  const home = makeTempHome(t)
  const profileDir = join(home, 'profiles', 'main')
  mkdirSync(profileDir, { recursive: true })
  const profilePatch = join(profileDir, 'cordis.patch.yml')
  const homePatch = join(home, 'cordis.patch.yml')
  const profileText = `- insert:\n    - id: dsh-dcp\n      config:\n        thresholdRatio: 0.7\n`
  writeFileSync(profilePatch, profileText)
  writeFileSync(homePatch, SETUP_PATCH)
  const ctx = engineCtx({ entry: entryWithProfile(profileDir) })
  new DcpEngine(ctx, { mode: { get: () => 'auto' } })
  const api = ctx.get('dshDcp')

  const result = await api.setMode('manual')
  assert.deepEqual(result, { mode: 'manual', previous: 'auto', persisted: true, storage: 'file' })
  assert.equal(readFileSync(profilePatch, 'utf8'), profileText + '        mode: manual\n')
  assert.equal(readFileSync(homePatch, 'utf8'), SETUP_PATCH)
  assert.equal(existsSync(join(profileDir, BACKUP_NAME)), true)
  assert.equal(existsSync(join(home, BACKUP_NAME)), false)
})

test('file fallback: profile patch without our entry falls through to the home patch', async (t) => {
  const home = makeTempHome(t)
  const profileDir = join(home, 'profiles', 'main')
  mkdirSync(profileDir, { recursive: true })
  const profilePatch = join(profileDir, 'cordis.patch.yml')
  const homePatch = join(home, 'cordis.patch.yml')
  const profileText = `- insert:\n    - id: other\n      config:\n        mode: auto\n`
  writeFileSync(profilePatch, profileText)
  writeFileSync(homePatch, SETUP_PATCH)
  const ctx = engineCtx({ entry: entryWithProfile(profileDir) })
  new DcpEngine(ctx, { mode: { get: () => 'auto' } })
  const api = ctx.get('dshDcp')

  const result = await api.setMode('manual')
  assert.deepEqual(result, { mode: 'manual', previous: 'auto', persisted: true, storage: 'file' })
  assert.equal(readFileSync(profilePatch, 'utf8'), profileText)
  assert.equal(readFileSync(homePatch, 'utf8'), SETUP_PATCH_MANUAL)
})

/** Read the engine's runtime mode override and its source (private symbols). */
function modeOverrideOf(engine) {
  const symbols = Object.getOwnPropertySymbols(engine)
  const override = symbols.find((symbol) => symbol.description === 'dsh-dcp.modeOverride')
  const source = symbols.find((symbol) => symbol.description === 'dsh-dcp.modeOverrideSource')
  return { override: override ? engine[override] : undefined, source: source ? engine[source] : undefined }
}

function disposeService(ctx) {
  const effect = listEffects(ctx).find((entry) => entry.label === 'dsh-dcp dshDcp service')
  assert.ok(effect, 'dshDcp service effect registered')
  for (const dispose of effect.disposers) dispose()
  effect.disposed = true
}

test('file fallback: alternating calls keep memory in sync when document-updated fires during mutate', async (t) => {
  const home = makeTempHome(t)
  const file = writeHomePatch(home)
  /** @type {any} */
  const entry = baseEntry()
  entry.options.config = {}
  let stale = 'auto'
  const ctx = engineCtx({
    entries: [entry],
    services: {
      settings: {
        describe: () => [{ ns: ENTRY_ID, revision: 3, value: { mode: stale } }],
        async mutate() {
          // The host's describe notices the patch file changed by our previous
          // fallback write and announces a document update with the loader's
          // stale value, then refuses the write.
          entry.options.config.mode = stale
          ctx.emit('settings/document-updated', ENTRY_ID, 3)
          throw new Error(HOST_REFUSAL)
        },
      },
    },
  })
  const raw = { mode: { get: () => entry.options.config.mode }, dedup: { get: () => true } }
  const engine = new DcpEngine(ctx, raw)
  const api = ctx.get('dshDcp')
  let previous = 'auto'
  for (const target of ['manual', 'auto', 'manual', 'auto', 'manual']) {
    stale = previous
    const result = await api.setMode(target)
    assert.deepEqual(result, { mode: target, previous, persisted: true, storage: 'file' })
    assert.equal(api.getMode(), target, `getMode reflects ${target}`)
    assert.equal(engine.dcp.mode, target)
    assert.equal(modeOverrideOf(engine).override, target)
    assert.equal(modeOverrideOf(engine).source, 'file')
    assert.ok(readFileSync(file, 'utf8').includes(`mode: ${target}\n`))
    previous = target
  }
})

test('file fallback: a volatile-update naming mode with the old loader value keeps the file-persisted override', async (t) => {
  const home = makeTempHome(t)
  writeHomePatch(home)
  let loaderMode = 'auto'
  const debug = []
  const logger = { info: () => {}, warn: () => {}, debug: (message) => debug.push(String(message)) }
  /** @type {any} */
  const entry = baseEntry()
  entry.options.config = {}
  const ctx = engineCtx({
    services: { settings: refusingSettings().service },
    entries: [entry],
    logger,
  })
  const engine = new DcpEngine(ctx, { mode: { get: () => loaderMode }, dedup: { get: () => true } })
  const api = ctx.get('dshDcp')

  assert.deepEqual(await api.setMode('manual'), { mode: 'manual', previous: 'auto', persisted: true, storage: 'file' })
  assert.equal(api.getMode(), 'manual')

  // The loader still reports the old value on an unrelated mode-path update.
  ctx.emit('loader/volatile-update', [['mode']])
  assert.equal(api.getMode(), 'manual', 'file-persisted value survives a stale volatile update')
  assert.equal(modeOverrideOf(engine).override, 'manual')
  assert.ok(debug.some((line) => line.includes('keeping the file-persisted mode')))

  // A document-updated carrying a different loader value must not clobber it either.
  entry.options.config.mode = 'auto'
  ctx.emit('settings/document-updated', ENTRY_ID, 4)
  assert.equal(api.getMode(), 'manual')
  assert.equal(modeOverrideOf(engine).override, 'manual')

  // Once the loader reports the same value, the override is cleared.
  loaderMode = 'manual'
  ctx.emit('loader/volatile-update', [['mode']])
  assert.equal(api.getMode(), 'manual')
  assert.equal(modeOverrideOf(engine).override, undefined)
})

test('file fallback: an unloaded engine never writes the patch file', async (t) => {
  const home = makeTempHome(t)
  const file = writeHomePatch(home)
  const gate = (() => {
    let resolve = () => {}
    const promise = new Promise((r) => { resolve = () => r(undefined) })
    return { promise, resolve }
  })()
  const ctx = engineCtx({
    services: {
      settings: {
        describe: () => [{ ns: ENTRY_ID, revision: 3, value: { mode: 'auto' } }],
        async mutate() {
          await gate.promise
          throw new Error(HOST_REFUSAL)
        },
      },
    },
  })
  const engine = new DcpEngine(ctx, { mode: { get: () => 'auto' } })
  const api = ctx.get('dshDcp')

  const pending = api.setMode('manual')
  await new Promise((resolve) => setImmediate(resolve))
  disposeService(ctx)
  gate.resolve()
  const result = await pending
  assert.deepEqual(result, { mode: 'manual', previous: 'auto', persisted: false, reason: 'not-writable' })
  assert.equal(readFileSync(file, 'utf8'), SETUP_PATCH, 'file untouched after unload')
  assert.equal(existsSync(join(home, BACKUP_NAME)), false)

  const gate2 = (() => {
    let resolve = () => {}
    const promise = new Promise((r) => { resolve = () => r(undefined) })
    return { promise, resolve }
  })()
  const ctx2 = engineCtx({
    services: {
      settings: {
        describe: () => [{ ns: ENTRY_ID, revision: 3, value: { mode: 'auto' } }],
        async mutate() {
          await gate2.promise
          throw new Error(HOST_REFUSAL)
        },
      },
    },
  })
  new DcpEngine(ctx2, { mode: { get: () => 'auto' } })
  const api2 = ctx2.get('dshDcp')
  const pending2 = api2.setMode('manual', { persist: 'required' })
  await new Promise((resolve) => setImmediate(resolve))
  disposeService(ctx2)
  gate2.resolve()
  await assert.rejects(
    pending2,
    (error) => error instanceof DcpModeError && error.code === DCP_MODE_ERROR_CODES.notWritable,
  )
  assert.equal(readFileSync(file, 'utf8'), SETUP_PATCH, 'file untouched after unload (required)')
})

test('file fallback: preserves a 0600 file mode and keeps a symlinked patch intact', async (t) => {
  const home = makeTempHome(t)
  const file = writeHomePatch(home)
  chmodSync(file, 0o600)
  const ctx = engineCtx()
  new DcpEngine(ctx, { mode: { get: () => 'auto' } })
  const api = ctx.get('dshDcp')
  assert.equal((await api.setMode('manual')).persisted, true)
  assert.equal(statSync(file).mode & 0o777, 0o600, '0600 survives the mode rewrite')

  const home2 = mkdtempSync(join(tmpdir(), 'dcp-mode-symlink-'))
  t.after(() => rmSync(home2, { recursive: true, force: true }))
  const realDir = join(home2, 'real')
  mkdirSync(realDir, { recursive: true })
  const real = join(realDir, 'cordis.patch.yml')
  writeFileSync(real, SETUP_PATCH)
  const link = join(home2, 'cordis.patch.yml')
  symlinkSync(real, link)
  process.env.DSH_HOME = home2
  const ctx2 = engineCtx()
  new DcpEngine(ctx2, { mode: { get: () => 'auto' } })
  const api2 = ctx2.get('dshDcp')
  assert.deepEqual(await api2.setMode('manual'), { mode: 'manual', previous: 'auto', persisted: true, storage: 'file' })
  assert.equal(lstatSync(link).isSymbolicLink(), true, 'symlink stays a symlink')
  assert.equal(readlinkSync(link), real, 'symlink target unchanged')
  assert.equal(readFileSync(real, 'utf8'), SETUP_PATCH_MANUAL, 'real file updated')
  assert.equal(existsSync(`${real}.bak.dsh-dcp`), true, 'rolling backup sits next to the real file')
  assert.equal(existsSync(`${link}.bak.dsh-dcp`), false)
})

test('file fallback: a rolled-back patch write logs a warn naming the file and backup', async (t) => {
  const home = makeTempHome(t)
  const file = writeHomePatch(home)
  const backup = join(home, BACKUP_NAME)
  const warnings = []
  const logger = { info: () => {}, warn: (message) => warnings.push(String(message)) }
  const ctx = engineCtx({ services: { settings: refusingSettings().service }, logger })
  new DcpEngine(ctx, { mode: { get: () => 'auto' } })
  const api = ctx.get('dshDcp')
  t.after(() => __test.setPatchModeWriter())
  __test.setPatchModeWriter(() => ({
    persisted: false,
    file,
    source: 'home',
    reason: 'mode write verification failed: the written patch does not read back as the target mode',
    backup,
    rolledBack: true,
    restored: true,
  }))

  const result = await api.setMode('manual')
  assert.deepEqual(result, { mode: 'manual', previous: 'auto', persisted: false, reason: 'not-writable' })
  assert.equal(warnings.length, 1)
  assert.ok(warnings[0].includes(file), 'warn names the patch file')
  assert.ok(warnings[0].includes(backup), 'warn names the backup')
  assert.match(warnings[0], /could not persist mode in .*: .*; the original file was restored from .*\.$/)
})

test('file fallback: a missing warn logger never breaks a rolled-back write', async (t) => {
  const home = makeTempHome(t)
  const file = writeHomePatch(home)
  const logger = { info: () => {} }
  const ctx = engineCtx({ services: { settings: refusingSettings().service }, logger })
  new DcpEngine(ctx, { mode: { get: () => 'auto' } })
  const api = ctx.get('dshDcp')
  t.after(() => __test.setPatchModeWriter())
  __test.setPatchModeWriter(() => ({
    persisted: false,
    file,
    source: 'home',
    reason: 'mode write verification failed',
    backup: join(home, BACKUP_NAME),
    rolledBack: true,
    restored: true,
  }))

  const result = await api.setMode('manual')
  assert.deepEqual(result, { mode: 'manual', previous: 'auto', persisted: false, reason: 'not-writable' })
})
