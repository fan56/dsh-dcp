import { test } from 'node:test'
import assert from 'node:assert/strict'
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DcpEngine } from '../lib/index.js'
import { OFFICIAL_PACKAGE, COMMAND_COMPACT_PACKAGE } from '../lib/coexist.js'
import { candidatePatchFiles, profileDirFromTreeFilename, planMigrationCandidates } from '../lib/patch-file.js'
import { applyMigration, planPatch } from '../lib/setup.js'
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

function entryWithTree(filename) {
  return {
    id: 'dsh-dcp',
    options: { id: 'dsh-dcp', name: ENTRY_NAME },
    parent: { tree: { filename } },
  }
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const emitStatus = (ctx) => ctx.emit('internal/status', {}, 1)

function makeTempHome(name) {
  return mkdtempSync(join(tmpdir(), `dcp-auto-${name}-`))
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

function engineCtx(entries, logger, entry = dcpEntry) {
  return createMockCtx({
    fiber: { state: 2, name: 'DcpEngine', entry },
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

test('auto-migration: migratable profile setup block -> root registration, rewrite, info log, no compact-missing warning', async (t) => {
  const home = makeTempHome('ok')
  const profileDir = join(home, 'profiles', 'main')
  mkdirSync(profileDir, { recursive: true })
  const target = join(profileDir, 'cordis.patch.yml')
  const original = `# user header\n${OLD_BLOCK}`
  writeFileSync(target, original)
  withEnv(t, home)
  const { infos, warns, logger } = makeLogger()
  const ctx = engineCtx(
    [officialEntry({ disabled: true }), commandEntry()],
    logger,
    entryWithTree(join(profileDir, 'cordis.yml')),
  )
  const engine = new DcpEngine(ctx, {})
  t.after(() => { disposeAll(ctx); rmSync(home, { recursive: true, force: true }) })

  const isolation = symbolState(engine, 'dsh-dcp.isolation')
  assert.equal(isolation.isolated, false, 'registers on the root scope for this run')
  assert.equal(isolation.why, 'legacy-setup-mount')
  assert.equal(isolation.migration.entries.length, 1)
  assert.equal(isolation.migration.entries[0].source, 'profile')
  assert.equal(ctx.get('compaction')?.constructor?.name, 'DcpEngine', '/compact target is dsh-dcp this run')

  await sleep(25)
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
  for (const [name, text] of [['handwritten', HANDWRITTEN], ['missing', undefined], ['other-profile-only', undefined]]) {
    const home = makeTempHome(name)
    const profileDir = join(home, 'profiles', 'main')
    mkdirSync(profileDir, { recursive: true })
    if (name === 'handwritten') writeFileSync(join(profileDir, 'cordis.patch.yml'), String(text))
    if (name === 'other-profile-only') {
      const other = join(home, 'profiles', 'other')
      mkdirSync(other, { recursive: true })
      writeFileSync(join(other, 'cordis.patch.yml'), OLD_BLOCK)
    }
    withEnv(t, home)
    const { infos, warns, logger } = makeLogger()
    const ctx = engineCtx(
      [officialEntry({ disabled: true }), commandEntry()],
      logger,
      entryWithTree(join(profileDir, 'cordis.yml')),
    )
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
    if (name === 'handwritten') assert.equal(readFileSync(join(profileDir, 'cordis.patch.yml'), 'utf8'), text)
    if (name === 'other-profile-only') {
      assert.equal(readFileSync(join(home, 'profiles', 'other', 'cordis.patch.yml'), 'utf8'), OLD_BLOCK, 'other profile untouched')
      assert.deepEqual(readdirSync(join(home, 'profiles', 'other')).filter((f) => f.includes('.bak.')), [])
    }
    assert.deepEqual(readdirSync(profileDir).filter((f) => f.includes('.bak.')), [], `${name}: no backup`)
  }
})

test('auto-migration: current profile and home patches both migrate in one boot', async (t) => {
  const home = makeTempHome('both')
  const profileDir = join(home, 'profiles', 'main')
  mkdirSync(profileDir, { recursive: true })
  const profilePatch = join(profileDir, 'cordis.patch.yml')
  const homePatch = join(home, 'cordis.patch.yml')
  const profileOriginal = `# profile header\n${OLD_BLOCK}`
  const homeOriginal = `# home header\n${OLD_BLOCK}`
  writeFileSync(profilePatch, profileOriginal)
  writeFileSync(homePatch, homeOriginal)
  withEnv(t, home)
  const { infos, warns, logger } = makeLogger()
  const ctx = engineCtx(
    [officialEntry({ disabled: true }), commandEntry()],
    logger,
    entryWithTree(join(profileDir, 'cordis.yml')),
  )
  const engine = new DcpEngine(ctx, {})
  t.after(() => { disposeAll(ctx); rmSync(home, { recursive: true, force: true }) })

  const isolation = symbolState(engine, 'dsh-dcp.isolation')
  assert.equal(isolation.why, 'legacy-setup-mount')
  assert.deepEqual(isolation.migration.entries.map((e) => [e.file, e.source]), [
    [profilePatch, 'profile'],
    [homePatch, 'home'],
  ])

  await sleep(25)
  for (const [file, original, dir] of [[profilePatch, profileOriginal, profileDir], [homePatch, homeOriginal, home]]) {
    const migrated = readFileSync(file, 'utf8')
    assert.ok(!migrated.includes('disabled: true'), `${file} migrated`)
    assert.ok(migrated.includes('  config:\n    auto: false\n'))
    const backups = readdirSync(dir).filter((f) => f.startsWith('cordis.patch.yml.bak.'))
    assert.equal(backups.length, 1, `${file} has its own backup`)
    assert.equal(readFileSync(join(dir, backups[0]), 'utf8'), original)
  }
  assert.equal(infos.length, 2, 'one info line per file')
  assert.ok(infos.some((l) => l.includes(profilePatch)))
  assert.ok(infos.some((l) => l.includes(homePatch)))

  shrink(engine)
  emitStatus(ctx)
  await sleep(25)
  assert.deepEqual(warns, [])
})

test('auto-migration: a malformed tree.filename falls back to the home patch only', async (t) => {
  const home = makeTempHome('badshape')
  const strayDir = join(home, 'not-a-profile')
  mkdirSync(strayDir, { recursive: true })
  const strayPatch = join(strayDir, 'cordis.patch.yml')
  const homePatch = join(home, 'cordis.patch.yml')
  writeFileSync(strayPatch, OLD_BLOCK)
  writeFileSync(homePatch, OLD_BLOCK)
  withEnv(t, home)
  const { infos, logger } = makeLogger()

  assert.equal(profileDirFromTreeFilename(join(strayDir, 'cordis.yml')), null)
  assert.equal(profileDirFromTreeFilename(join(home, 'profiles', 'odd', 'other.yml')), null)

  const ctx = engineCtx(
    [officialEntry({ disabled: true }), commandEntry()],
    logger,
    entryWithTree(join(strayDir, 'cordis.yml')),
  )
  const engine = new DcpEngine(ctx, {})
  t.after(() => { disposeAll(ctx); rmSync(home, { recursive: true, force: true }) })

  const isolation = symbolState(engine, 'dsh-dcp.isolation')
  assert.deepEqual(isolation.migration.entries.map((e) => [e.file, e.source]), [[homePatch, 'home']])
  await sleep(25)
  assert.equal(readFileSync(strayPatch, 'utf8'), OLD_BLOCK, 'unrecognized directory is not touched')
  assert.ok(readFileSync(homePatch, 'utf8').includes('  config:\n    auto: false\n'))
  assert.equal(infos.length, 1)
  assert.ok(infos[0].includes(homePatch))
})

test('auto-migration: a failing first file does not stop the second file', async (t) => {
  const home = makeTempHome('partial')
  const profileDir = join(home, 'profiles', 'main')
  mkdirSync(profileDir, { recursive: true })
  const homePatch = join(home, 'cordis.patch.yml')
  writeFileSync(join(profileDir, 'cordis.patch.yml'), OLD_BLOCK)
  writeFileSync(homePatch, OLD_BLOCK)
  // Profile directory read-only: its backup fails; home patch must still migrate.
  chmodSync(profileDir, 0o500)
  withEnv(t, home)
  const { infos, warns, logger } = makeLogger()
  const ctx = engineCtx(
    [officialEntry({ disabled: true }), commandEntry()],
    logger,
    entryWithTree(join(profileDir, 'cordis.yml')),
  )
  const engine = new DcpEngine(ctx, {})
  t.after(() => {
    disposeAll(ctx)
    try { chmodSync(profileDir, 0o700) } catch { /* ignore */ }
    rmSync(home, { recursive: true, force: true })
  })

  await sleep(25)
  const migration = symbolState(engine, 'dsh-dcp.isolation').migration
  assert.equal(migration.entries[0].status, 'failed')
  assert.equal(migration.entries[1].status, 'done')
  assert.ok(readFileSync(homePatch, 'utf8').includes('  config:\n    auto: false\n'))
  assert.equal(warns.length, 1)
  assert.match(warns[0], /could not migrate the mount written by an older setup/)
  assert.match(warns[0], /\/compact is unavailable/)
  assert.equal(infos.length, 1)
  assert.ok(infos[0].includes(homePatch))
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

test('auto-migration: the locator only considers the current profile patch and the home patch', (t) => {
  const home = makeTempHome('locator')
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const otherProfile = join(home, 'profiles', 'other')
  const ourProfile = join(home, 'profiles', 'main')
  mkdirSync(otherProfile, { recursive: true })
  mkdirSync(ourProfile, { recursive: true })
  writeFileSync(join(otherProfile, 'cordis.patch.yml'), OLD_BLOCK)
  writeFileSync(join(ourProfile, 'cordis.patch.yml'), HANDWRITTEN)

  assert.deepEqual(candidatePatchFiles({ home, profileDir: ourProfile }), [
    { file: join(ourProfile, 'cordis.patch.yml'), source: 'profile' },
    { file: join(home, 'cordis.patch.yml'), source: 'home' },
  ])
  assert.deepEqual(candidatePatchFiles({ home }), [
    { file: join(home, 'cordis.patch.yml'), source: 'home' },
  ])
  // Another profile's setup block is never considered.
  assert.deepEqual(planMigrationCandidates({ home, profileDir: ourProfile, name: '@aiwayds/dsh-dcp' }), [])

  // Current profile wins over home when both have a setup block.
  writeFileSync(join(ourProfile, 'cordis.patch.yml'), OLD_BLOCK)
  writeFileSync(join(home, 'cordis.patch.yml'), OLD_BLOCK)
  assert.deepEqual(planMigrationCandidates({ home, profileDir: ourProfile, name: '@aiwayds/dsh-dcp' }).map((m) => m.source), ['profile', 'home'])
})

test('auto-migration: profileDirFromTreeFilename only accepts directories under $DSH_HOME/profiles', (t) => {
  const home = makeTempHome('profile-root')
  const otherHome = makeTempHome('profile-other')
  const inside = join(home, 'profiles', 'main')
  const outside = join(otherHome, 'profiles', 'main')
  mkdirSync(inside, { recursive: true })
  mkdirSync(outside, { recursive: true })
  t.after(() => {
    rmSync(home, { recursive: true, force: true })
    rmSync(otherHome, { recursive: true, force: true })
  })
  withEnv(t, home)
  assert.equal(profileDirFromTreeFilename(join(inside, 'cordis.yml')), inside)
  assert.equal(profileDirFromTreeFilename(join(outside, 'cordis.yml')), null, 'another home is rejected')
  assert.equal(profileDirFromTreeFilename(join(home, 'profiles', 'missing', 'cordis.yml')), null, 'missing dir is rejected')
})

/** Plan a migration and narrow the result to the migrate variant. */
function migratePlan(text, sourceText) {
  const plan = planPatch(text, { name: '@aiwayds/dsh-dcp' })
  if (plan.action !== 'migrate') throw new Error(`expected a migrate plan, got ${plan.action}`)
  return sourceText === undefined ? plan : { ...plan, sourceText }
}

test('applyMigration: shared helper re-plans from the current file and preserves a concurrent edit', (t) => {
  const dir = makeTempHome('apply')
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const target = join(dir, 'cordis.patch.yml')
  writeFileSync(target, OLD_BLOCK)
  const plan = migratePlan(OLD_BLOCK, OLD_BLOCK)
  // The plan was computed at startup; before the timer fires the user adds a
  // `mode: manual` line under the dsh-dcp entry.
  const edited = OLD_BLOCK.replace('        language: zh\n', '        language: zh\n        mode: manual\n')
  writeFileSync(target, edited)
  const now = new Date(2026, 11, 24, 10, 20, 30)
  const result = applyMigration(target, plan, { now, name: '@aiwayds/dsh-dcp' })
  if (result.action !== 'migrated') throw new Error('expected a migrated result')
  assert.equal(result.backup, `${target}.bak.20261224-102030`)
  assert.equal(result.sourceChanged, true)
  const migrated = readFileSync(target, 'utf8')
  assert.ok(migrated.includes('        mode: manual\n'), 'concurrent edit is preserved')
  assert.ok(migrated.includes('  config:\n    auto: false\n'), 'old block is migrated')
  assert.ok(!migrated.includes('disabled: true'))
  assert.equal(readFileSync(result.backup, 'utf8'), edited)
  assert.equal(planPatch(migrated, { name: '@aiwayds/dsh-dcp' }).action, 'skip')
})

test('applyMigration: skips without writing when the file was already migrated or cannot be read', (t) => {
  const dir = makeTempHome('apply-skip')
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const target = join(dir, 'cordis.patch.yml')
  const plan = migratePlan(OLD_BLOCK)
  writeFileSync(target, plan.text)
  const skipped = applyMigration(target, plan, { name: '@aiwayds/dsh-dcp' })
  assert.equal(skipped.action, 'skipped')
  assert.equal(skipped.backup, null)
  assert.equal(readFileSync(target, 'utf8'), plan.text)
  assert.deepEqual(readdirSync(dir).filter((f) => f.includes('.bak.')), [])

  const missing = join(dir, 'missing.yml')
  assert.throws(() => applyMigration(missing, plan, { name: '@aiwayds/dsh-dcp' }), /migration failed: could not read/)
})

test('applyMigration: preserves the original file mode (0600) and keeps a symlink intact', (t) => {
  const dir = makeTempHome('perms')
  const realDir = join(dir, 'real')
  mkdirSync(realDir, { recursive: true })
  t.after(() => rmSync(dir, { recursive: true, force: true }))

  const modeTarget = join(dir, 'mode.yml')
  writeFileSync(modeTarget, OLD_BLOCK)
  chmodSync(modeTarget, 0o600)
  const plan = migratePlan(OLD_BLOCK)
  applyMigration(modeTarget, plan, { name: '@aiwayds/dsh-dcp' })
  assert.equal(statSync(modeTarget).mode & 0o777, 0o600, '0600 survives migration')
  assert.ok(readFileSync(modeTarget, 'utf8').includes('    auto: false\n'))

  const real = join(realDir, 'cordis.patch.yml')
  writeFileSync(real, OLD_BLOCK)
  chmodSync(real, 0o640)
  const link = join(dir, 'cordis.patch.yml')
  symlinkSync(real, link)
  const result = applyMigration(link, plan, { name: '@aiwayds/dsh-dcp' })
  if (result.action !== 'migrated') throw new Error('expected a migrated result')
  assert.equal(lstatSync(link).isSymbolicLink(), true, 'symlink is still a symlink')
  assert.equal(readlinkSync(link), real, 'symlink target is unchanged')
  assert.ok(readFileSync(real, 'utf8').includes('    auto: false\n'), 'real file content updated')
  assert.equal(statSync(real).mode & 0o777, 0o640, 'real file mode preserved')
  assert.ok(result.backup.startsWith(`${realpathSync(real)}.bak.`), 'backup sits next to the real file')
  assert.equal(readFileSync(result.backup, 'utf8'), OLD_BLOCK)
})

test('applyMigration: a residual hand-written disabled entry still counts as a migrated setup block', (t) => {
  const dir = makeTempHome('residual')
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const target = join(dir, 'cordis.patch.yml')
  const text = `${OLD_BLOCK}- id: compaction-basic\n  name: '@deepseek-ai/dsh-compaction-basic'\n  disabled: true\n`
  writeFileSync(target, text)
  const plan = migratePlan(text)
  const result = applyMigration(target, plan, { name: '@aiwayds/dsh-dcp' })
  assert.equal(result.action, 'migrated')
  assert.match(String(result.note), /still disabled/)
  const migrated = readFileSync(target, 'utf8')
  assert.ok(migrated.includes('    auto: false\n'), 'setup block migrated')
  assert.ok(migrated.includes("- id: compaction-basic\n  name: '@deepseek-ai/dsh-compaction-basic'\n  disabled: true\n"), 'hand-written entry kept')
})

test('applyMigration: a true verification failure restores the original file from the backup', (t) => {
  const dir = makeTempHome('verify-fail')
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const target = join(dir, 'cordis.patch.yml')
  // Two disabled official entries inside the setup block: migrating one leaves
  // the other, so the written file is not a clean skip -> verification fails.
  const text = `${MARKER}
- id: compaction-basic
  name: '@deepseek-ai/dsh-compaction-basic'
  disabled: true
- id: compaction-basic
  name: '@deepseek-ai/dsh-compaction-basic'
  disabled: true
- insert:
    - id: dsh-dcp
      name: '@aiwayds/dsh-dcp'
`
  writeFileSync(target, text)
  const plan = migratePlan(text)
  assert.throws(
    () => applyMigration(target, plan, { name: '@aiwayds/dsh-dcp' }),
    /migration verification failed.*restored/,
  )
  assert.equal(readFileSync(target, 'utf8'), text, 'original file restored')
})

test('auto-migration: an absent official entry stays isolated while the file is still migrated', async (t) => {
  const home = makeTempHome('absent')
  const target = join(home, 'cordis.patch.yml')
  writeFileSync(target, OLD_BLOCK)
  withEnv(t, home)
  const { infos, logger } = makeLogger()
  const ctx = engineCtx([commandEntry()], logger)
  const engine = new DcpEngine(ctx, {})
  t.after(() => { disposeAll(ctx); rmSync(home, { recursive: true, force: true }) })

  const isolation = symbolState(engine, 'dsh-dcp.isolation')
  assert.equal(isolation.isolated, true, 'an absent official entry does not allow occupying the root')
  assert.equal(isolation.why, 'always-isolated')

  await sleep(25)
  assert.ok(!readFileSync(target, 'utf8').includes('disabled: true'), 'file still migrated for the next boot')
  assert.ok(infos.some((line) => line.includes('migrated the mount written by an older setup')))
  assert.ok(infos.some((line) => line.includes('isolated registration')))
})
