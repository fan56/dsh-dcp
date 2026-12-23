import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DcpEngine } from '../lib/index.js'
import { DCP_MODE_EVENT, DCP_MODE_ERROR_CODES, DcpModeError } from '../lib/mode.js'
import { createMockCtx } from './helpers/mock-ctx.js'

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

/** @param {{ services?: Record<string, any>, entries?: any[], entry?: any }} [options] */
function engineCtx(options = {}) {
  const { services, entries, entry = baseEntry() } = options
  return createMockCtx({
    services,
    entries,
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
