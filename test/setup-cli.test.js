import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const setupScript = join(repoRoot, 'scripts', 'setup.mjs')
const entry = join(repoRoot, 'lib', 'index.js')

function withTemp(fn) {
  const dir = mkdtempSync(join(tmpdir(), 'dcp-setup-cli-'))
  try {
    return fn(dir)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

function runSetup(args) {
  return spawnSync(process.execPath, [setupScript, ...args], { encoding: 'utf8' })
}

function backupsIn(dir, fileName) {
  return readdirSync(dir).filter((name) => name.startsWith(`${fileName}.bak.`))
}

const MARKER = '# dsh-dcp — deterministic compaction backend (added by @aiwayds/dsh-dcp setup).'

function oldBlock(name = entry) {
  return `\n${MARKER}\n- id: compaction-basic\n  name: '@deepseek-ai/dsh-compaction-basic'\n  disabled: true\n- insert:\n    - id: dsh-dcp\n      name: ${name}\n      config:\n        thresholdRatio: 0.7\n        language: zh\n`
}

test('setup.mjs creates a fresh patch file with the auto-off official entry and insert block', () => {
  withTemp((dir) => {
    const target = join(dir, 'cordis.patch.yml')
    const result = runSetup([target])
    assert.equal(result.status, 0, result.stderr)
    assert.match(result.stdout, /no .*cordis\.patch\.yml — will generate a fresh patch file/)
    assert.match(result.stdout, /created /)
    assert.match(result.stdout, /restart dsh, then run \/dcp status to verify\./)
    const text = readFileSync(target, 'utf8')
    assert.ok(text.includes(MARKER))
    assert.ok(text.includes("- id: compaction-basic\n  name: '@deepseek-ai/dsh-compaction-basic'\n  config:\n    auto: false"))
    assert.ok(!text.includes('disabled: true'))
    assert.ok(text.includes('- insert:'))
    assert.ok(text.includes(`- id: dsh-dcp\n      name: ${entry}`))
    assert.deepEqual(backupsIn(dir, 'cordis.patch.yml'), [], 'no backup for a freshly created file')
  })
})

test('setup.mjs migrates an old setup block, backs up, and a rerun is a no-op', () => {
  withTemp((dir) => {
    const target = join(dir, 'cordis.patch.yml')
    const before = `# user header\n- id: my-entry\n  name: '@user/pkg'\n`
    const after = `\n- id: my-other\n  name: x\n`
    const original = before + oldBlock() + after
    writeFileSync(target, original)
    const result = runSetup([target])
    assert.equal(result.status, 0, result.stderr)
    assert.match(result.stdout, /backup: /)
    assert.match(result.stdout, /migrated the official compaction-basic entry from disabled: true to config: \{ auto: false \} in /)
    assert.match(result.stdout, /restart dsh, then run \/dcp status to verify\./)
    const migrated = readFileSync(target, 'utf8')
    assert.equal(
      migrated,
      before + oldBlock().replace('  disabled: true\n', '  config:\n    auto: false\n') + after,
    )
    assert.ok(migrated.startsWith(before))
    assert.ok(migrated.endsWith(after))
    const backups = backupsIn(dir, 'cordis.patch.yml')
    assert.equal(backups.length, 1)
    assert.equal(readFileSync(join(dir, backups[0]), 'utf8'), original)

    const rerun = runSetup([target])
    assert.equal(rerun.status, 0, rerun.stderr)
    assert.match(rerun.stdout, /already mounted in this patch file — nothing to do\./)
    assert.equal(readFileSync(target, 'utf8'), migrated, 'rerun leaves the file untouched')
    assert.equal(backupsIn(dir, 'cordis.patch.yml').length, 1, 'rerun makes no new backup')
  })
})

test('setup.mjs outputs the note when skipping a replacement mount', () => {
  withTemp((dir) => {
    const target = join(dir, 'cordis.patch.yml')
    const original = `- id: compaction-basic\n  name: '${entry}'\n  config:\n    thresholdRatio: 0.7\n`
    writeFileSync(target, original)
    const result = runSetup([target])
    assert.equal(result.status, 0, result.stderr)
    assert.match(result.stdout, /already mounted in this patch file — nothing to do\./)
    assert.match(result.stderr, /WARN: 检测到替换式挂载/)
    assert.match(result.stderr, /Replacement mount detected/)
    assert.equal(readFileSync(target, 'utf8'), original, 'file untouched on skip')
    assert.deepEqual(backupsIn(dir, 'cordis.patch.yml'), [])
  })
})

test('setup.mjs --remove deletes a freshly created file and keeps a backup', () => {
  withTemp((dir) => {
    const target = join(dir, 'cordis.patch.yml')
    const created = runSetup([target])
    assert.equal(created.status, 0, created.stderr)
    const original = readFileSync(target, 'utf8')
    const removed = runSetup(['--remove', target])
    assert.equal(removed.status, 0, removed.stderr)
    assert.match(removed.stdout, /removed .*cordis\.patch\.yml \(the file held nothing else\)/)
    const backups = backupsIn(dir, 'cordis.patch.yml')
    assert.equal(backups.length, 1)
    assert.equal(readFileSync(join(dir, backups[0]), 'utf8'), original)
    assert.deepEqual(readdirSync(dir).filter((n) => n === 'cordis.patch.yml'), [])
  })
})

test('setup.mjs --remove strips a new-shape block and preserves user content', () => {
  withTemp((dir) => {
    const target = join(dir, 'cordis.patch.yml')
    const before = `# keep me\n- id: other\n  name: x\n`
    const after = `- id: after\n  name: y\n`
    const created = runSetup([target])
    assert.equal(created.status, 0, created.stderr)
    const block = readFileSync(target, 'utf8')
    const original = before + block + after
    writeFileSync(target, original)
    const removed = runSetup(['--remove', target])
    assert.equal(removed.status, 0, removed.stderr)
    assert.match(removed.stdout, /removed the dsh-dcp mount block from /)
    assert.equal(readFileSync(target, 'utf8'), before + after)
    assert.ok(!readFileSync(target, 'utf8').includes('dsh-dcp'))
    assert.ok(!readFileSync(target, 'utf8').includes('compaction-basic'))
    const backups = backupsIn(dir, 'cordis.patch.yml')
    assert.equal(backups.length, 1)
    assert.equal(readFileSync(join(dir, backups[0]), 'utf8'), original)
  })
})

test('setup.mjs --remove strips an old-shape block and preserves user content', () => {
  withTemp((dir) => {
    const target = join(dir, 'cordis.patch.yml')
    const before = `# keep me\n- id: other\n  name: x\n`
    const after = `- id: after\n  name: y\n`
    const original = before + oldBlock() + after
    writeFileSync(target, original)
    const removed = runSetup(['--remove', target])
    assert.equal(removed.status, 0, removed.stderr)
    assert.match(removed.stdout, /removed the dsh-dcp mount block from /)
    assert.equal(readFileSync(target, 'utf8'), before + after)
    assert.ok(!readFileSync(target, 'utf8').includes('disabled: true'))
    const backups = backupsIn(dir, 'cordis.patch.yml')
    assert.equal(backups.length, 1)
    assert.equal(readFileSync(join(dir, backups[0]), 'utf8'), original)
  })
})

test('setup.mjs --remove reports when nothing matches and leaves the file untouched', () => {
  withTemp((dir) => {
    const target = join(dir, 'cordis.patch.yml')
    mkdirSync(dir, { recursive: true })
    const original = `# hand written\n- insert:\n    - id: dsh-dcp\n      name: ${entry}\n`
    writeFileSync(target, original)
    const removed = runSetup(['--remove', target])
    assert.equal(removed.status, 0, removed.stderr)
    assert.match(removed.stdout, /dsh-dcp mount not removed from /)
    assert.match(removed.stdout, /note: no setup-written dsh-dcp mount block found/)
    assert.equal(readFileSync(target, 'utf8'), original)
    assert.deepEqual(backupsIn(dir, 'cordis.patch.yml'), [])
  })
})
