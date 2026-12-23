import { test } from 'node:test'
import assert from 'node:assert/strict'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DcpEngine } from '../lib/index.js'
import { OFFICIAL_PACKAGE, COMMAND_COMPACT_PACKAGE } from '../lib/coexist.js'
import { findSetupMountFile, resolvePatchFile, candidatePatchFiles } from '../lib/patch-file.js'
import { setupMountIds, applyMigration, planPatch } from '../lib/setup.js'
import { createMockCtx, registerOtherEngine, listEffects } from './helpers/mock-ctx.js'

const MARKER = '# dsh-dcp — deterministic compaction backend (added by @aiwayds/dsh-dcp setup).'
const OLD_BLOCK = `
${MARKER}
- id: compaction-basic
  name: '@deepseek-ai/dsh-compaction-basic'
  disabled: true
- insert:
    - id: dsh-dcp
      name: '@aiwayds/dsh-dcp'
      config:
        thresholdRatio: 0.7
        language: zh
`
const HANDWRITTEN = `- id: compaction-basic
  name: '@deepseek-ai/dsh-compaction-basic'
  disabled: true
- insert:
    - id: dsh-dcp
      name: '@aiwayds/dsh-dcp'
`
const ENTRY_NAME = '/x/node_modules/@aiwayds/dsh-dcp/lib/index.js'
const dcpEntry = { id: 'dsh-dcp', options: { id: 'dsh-dcp', name: ENTRY_NAME } }

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const emitStatus = (ctx) => ctx.emit('internal/status', {}, 1)

function makeTempHome(name) {
  const dir = mkdtempSync(join(tmpdir(), `dcp-auto-${name}-`))
  return dir
}

function withEnv(t, value) {
  const previous = process.env.DSH_HOME
  process.env.DSH_HOME = value
  t.after(() => {
    if (previous === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previous
  })
}

function makeLogger() {
  const infos = []
  const warns = []
  return {
    infos,
    warns,
    logger: {
      info: (message) => { infos.push(String(message)) },
      warn: (message) => { warns.push(String(message)) },
    },
  }
}

function engineCtx(entries, logger) {
  return createMockCtx({
    fiber: { state: 2, name: 'DcpEngine', entry: dcpEntry },
    entries,
    logger,
  })
}

const officialEntry = ({ disabled = false, state = 2 } = {}) => ({ id: 'compaction-basic', name: OFFICIAL_PACKAGE, state, disabled })
const commandEntry = ({ disabled = false, state = 2 } = {}) => ({ id: 'command-compact', name: COMMAND_COMPACT_PACKAGE, state, disabled })

function symbolState(engine, description) {
  const key = Object.getOwnPropertySymbols(engine).find((symbol) => symbol.description === description)
  return key ? engine[key] : undefined
}

function shrink(engine) {
  symbolState(engine, 'dsh-dcp.startupTimings').quietMs = 5
}

function disposeAll(ctx) {
  for (const effect of listEffects(ctx, { active: true })) {
    if (effect.label === 'dsh-dcp startup checks' || effect.label === 'dsh-dcp legacy patch migration') effect.dispose()
  }
}

test('auto-migration: migratable setup block -> root registration, rewrite, info log, no compact-missing warning', async (t) => {
  const home = makeTempHome('ok')
  const profileDir = join(home, 'profiles', 'main')
  mkdirSync(profileDir, { recursive: true })
  const target = join(profileDir, 'cordis.patch.yml')
  const original = `# user header\n${OLD_BLOCK}`
  writeFileSync(target, original)
  withEnv(t, home)
  const { infos, warns, logger } = makeLogger()
  const ctx = engineCtx([officialEntry({ disabled: true }), commandEntry()], logger)
  const engine = new DcpEngine(ctx, {})
  t.after(() => { disposeAll(ctx); rmSync(home, { recursive: true, force: true }) })

  const isolation = symbolState(engine, 'dsh-dcp.isolation')
  assert.equal(isolation.isolated, false, 'registers on the root scope for this run')
  assert.equal(isolation.why, 'legacy-setup-mount')
  assert.equal(ctx.get('compaction')?.constructor?.name, 'DcpEngine', '/compact target is dsh-dcp this run')

  await sleep(25)
  assert.equal(existsSync(target), true)
  const migrated = readFileSync(target, 'utf8')
  assert.ok(migrated.startsWith('# user header\n'))
  assert.ok(!migrated.includes('disabled: true'))
  assert.ok(migrated.includes("  name: '@deepseek-ai/dsh-compaction-basic'\n  config:\n    auto: false\n"))
  const backups = readdirSync(profileDir).filter((f) => f.startsWith('cordis.patch.yml.bak.'))
  assert.equal(backups.length, 1)
  assert.equal(readFileSync(join(profileDir, backups[0]), 'utf8'), original)
  assert.equal(infos.length, 1)
  assert.match(infos[0], /migrated the mount written by an older setup in /)
  assert.ok(infos[0].includes(target))
  assert.ok(infos[0].includes('this run keeps the previous layout — restart dsh to run beside the official engine.'))
  assert.ok(infos[0].includes(`backup: ${join(profileDir, backups[0])}`))

  shrink(engine)
  emitStatus(ctx)
  await sleep(25)
  assert.deepEqual(warns, [], 'compact-missing warning suppressed after migration')
})

test('auto-migration: hand-written block (no marker) and missing file stay isolated and warn', async (t) => {
  for (const [name, text] of [['handwritten', HANDWRITTEN], ['missing', undefined]]) {
    const home = makeTempHome(name)
    if (text !== undefined) writeFileSync(join(home, 'cordis.patch.yml'), text)
    withEnv(t, home)
    const { infos, warns, logger } = makeLogger()
    const ctx = engineCtx([officialEntry({ disabled: true }), commandEntry()], logger)
    const engine = new DcpEngine(ctx, {})
    t.after(() => { disposeAll(ctx); rmSync(home, { recursive: true, force: true }) })

    const isolation = symbolState(engine, 'dsh-dcp.isolation')
    assert.equal(isolation.isolated, true, `${name}: stays isolated`)
    assert.equal(isolation.why, 'always-isolated')
    assert.equal(isolation.migration, undefined, `${name}: no migration scheduled`)

    shrink(engine)
    emitStatus(ctx)
    await sleep(25)
    assert.equal(infos.length, 0, `${name}: no migration info`)
    assert.equal(warns.length, 1, `${name}: one warning`)
    assert.match(warns[0], /\/compact is unavailable/)
    assert.match(warns[0], /npx dsh-dcp-setup/)
    if (text !== undefined) assert.equal(readFileSync(join(home, 'cordis.patch.yml'), 'utf8'), text)
    assert.deepEqual(readdirSync(home).filter((f) => f.includes('.bak.')), [], `${name}: no backup`)
  }
})

test('auto-migration: root occupied by another engine stays isolated but still migrates the file', async (t) => {
  const home = makeTempHome('occupied')
  const target = join(home, 'cordis.patch.yml')
  const original = OLD_BLOCK
  writeFileSync(target, original)
  withEnv(t, home)
  const { infos, warns, logger } = makeLogger()
  const ctx = engineCtx([officialEntry({ disabled: true }), commandEntry()], logger)
  registerOtherEngine(ctx, { id: 'other-engine', name: 'other-engine-pkg', state: 2, auto: true, isolated: false })
  const engine = new DcpEngine(ctx, {})
  t.after(() => { disposeAll(ctx); rmSync(home, { recursive: true, force: true }) })

  const isolation = symbolState(engine, 'dsh-dcp.isolation')
  assert.equal(isolation.isolated, true, 'stays isolated when root is occupied')
  assert.equal(ctx.get('compaction')?.constructor?.name, 'Object', 'the other engine keeps the root service')

  await sleep(25)
  assert.ok(!readFileSync(target, 'utf8').includes('disabled: true'), 'file still migrated')
  assert.equal(readdirSync(home).filter((f) => f.startsWith('cordis.patch.yml.bak.')).length, 1)
  assert.ok(infos.some((l) => l.includes('migrated the mount written by an older setup')))
  assert.ok(infos.some((l) => l.includes('root compaction scope is occupied') && l.includes('isolated registration')))

  shrink(engine)
  emitStatus(ctx)
  await sleep(25)
  assert.deepEqual(warns.filter((w) => w.includes('/compact is unavailable')), [])
})

test('auto-migration: a write failure warns with manual steps and the engine keeps working', async (t) => {
  const home = makeTempHome('readonly')
  const target = join(home, 'cordis.patch.yml')
  const original = OLD_BLOCK
  writeFileSync(target, original)
  // Read-only directory: backup copy fails, migration must degrade to a warning.
  chmodSync(home, 0o500)
  withEnv(t, home)
  const { infos, warns, logger } = makeLogger()
  const ctx = engineCtx([officialEntry({ disabled: true }), commandEntry()], logger)
  const engine = new DcpEngine(ctx, {})
  t.after(() => {
    disposeAll(ctx)
    try { chmodSync(home, 0o700) } catch { /* ignore */ }
    rmSync(home, { recursive: true, force: true })
  })

  const isolation = symbolState(engine, 'dsh-dcp.isolation')
  assert.equal(isolation.isolated, false, 'still registered at root for this run')

  await sleep(25)
  assert.equal(readFileSync(target, 'utf8'), original, 'file untouched')
  assert.equal(infos.length, 0)
  assert.equal(warns.length, 1)
  assert.match(warns[0], /could not migrate the mount written by an older setup/)
  assert.match(warns[0], /\/compact is unavailable/)
  assert.match(warns[0], /npx dsh-dcp-setup/)
  assert.equal(symbolState(engine, 'dsh-dcp.isolation').migration.status, 'failed')
  assert.ok(ctx.__commands.length >= 1, 'engine and commands still registered')

  shrink(engine)
  emitStatus(ctx)
  await sleep(25)
  assert.equal(warns.filter((w) => w.includes('/compact is unavailable')).length, 1, 'no duplicate compact-missing warning')
})

test('auto-migration: the fallback locator picks home over profiles, and ignores non-matching blocks', (t) => {
  const home = makeTempHome('locator')
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const otherProfile = join(home, 'profiles', 'a')
  const ourProfile = join(home, 'profiles', 'b')
  mkdirSync(otherProfile, { recursive: true })
  mkdirSync(ourProfile, { recursive: true })
  writeFileSync(join(home, 'cordis.patch.yml'), HANDWRITTEN)
  writeFileSync(join(otherProfile, 'cordis.patch.yml'), OLD_BLOCK.replace('id: dsh-dcp', 'id: some-other-id'))
  writeFileSync(join(ourProfile, 'cordis.patch.yml'), OLD_BLOCK)

  assert.deepEqual(candidatePatchFiles(home), [
    join(home, 'cordis.patch.yml'),
    join(home, 'profiles', 'a', 'cordis.patch.yml'),
    join(home, 'profiles', 'b', 'cordis.patch.yml'),
  ])
  assert.equal(findSetupMountFile({ id: 'dsh-dcp', home }), join(ourProfile, 'cordis.patch.yml'))
  assert.equal(findSetupMountFile({ id: 'not-ours', home }), null)
  assert.equal(findSetupMountFile({ id: 'dsh-dcp', home: join(home, 'nope') }), null)

  // Home patch wins when it also carries our setup block.
  writeFileSync(join(home, 'cordis.patch.yml'), OLD_BLOCK)
  assert.equal(findSetupMountFile({ id: 'dsh-dcp', home }), join(home, 'cordis.patch.yml'))

  // resolvePatchFile prefers a valid loader-provided path, else falls back.
  assert.deepEqual(resolvePatchFile({ id: 'dsh-dcp', loaderFile: join(ourProfile, 'cordis.patch.yml'), home }), {
    file: join(ourProfile, 'cordis.patch.yml'),
    source: 'loader',
  })
  assert.deepEqual(resolvePatchFile({ id: 'dsh-dcp', loaderFile: join(otherProfile, 'cordis.patch.yml'), home }), {
    file: join(home, 'cordis.patch.yml'),
    source: 'fallback',
  })
  assert.deepEqual(resolvePatchFile({ id: 'dsh-dcp', loaderFile: null, home }), {
    file: join(home, 'cordis.patch.yml'),
    source: 'fallback',
  })
})

test('setupMountIds and applyMigration: shared helpers used by the script and the engine', (t) => {
  assert.deepEqual(setupMountIds(OLD_BLOCK), ['dsh-dcp'])
  assert.deepEqual(setupMountIds(HANDWRITTEN), [])
  assert.deepEqual(setupMountIds(''), [])

  const dir = makeTempHome('apply')
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const target = join(dir, 'cordis.patch.yml')
  writeFileSync(target, OLD_BLOCK)
  const plan = planPatch(OLD_BLOCK, { name: '@aiwayds/dsh-dcp' })
  assert.equal(plan.action, 'migrate')
  const now = new Date(2026, 11, 24, 10, 20, 30)
  const result = applyMigration(target, plan, { now, name: '@aiwayds/dsh-dcp' })
  assert.equal(result.backup, `${target}.bak.20261224-102030`)
  assert.equal(result.text, plan.text)
  assert.equal(readFileSync(result.backup, 'utf8'), OLD_BLOCK)
  assert.equal(readFileSync(target, 'utf8'), plan.text)
  assert.equal(planPatch(readFileSync(target, 'utf8'), { name: '@aiwayds/dsh-dcp' }).action, 'skip')
})
