import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { planPatch, planRemoval, mountBlock, isMounted, hasEntry, backupStamp, findBundledProfiles, findReplacementMount } from '../lib/setup.js'

const NAME = '/x/node_modules/@aiwayds/dsh-dcp/lib/index.js'

test('planPatch on a missing file returns create with official auto-off + insert', () => {
  const plan = planPatch(undefined, { name: NAME })
  assert.equal(plan.action, 'create')
  assert.ok(plan.block.includes('- id: compaction-basic'))
  assert.ok(plan.block.includes('config:\n    auto: false'))
  assert.ok(!plan.block.includes('disabled: true'))
  assert.ok(plan.block.includes(`- insert:`))
  assert.ok(plan.block.includes(`name: ${NAME}`))
})

test('planPatch on an empty file patches with both entries', () => {
  const plan = planPatch('', { name: NAME })
  assert.equal(plan.action, 'patch')
  assert.ok(plan.block.includes('id: compaction-basic'))
  assert.ok(plan.block.includes('auto: false'))
  assert.ok(!plan.block.includes('disabled: true'))
  assert.ok(plan.block.includes('id: dsh-dcp'))
})

test('planPatch skips when dsh-dcp is already mounted', () => {
  const text = `- id: anysearch\n  name: '@deepseek-ai/dsh-mcp-client'\n\n- insert:\n    - id: dsh-dcp\n      name: '@aiwayds/dsh-dcp'\n`
  assert.equal(planPatch(text, { name: NAME }).action, 'skip')
})

test('planPatch never duplicates an existing compaction-basic entry', () => {
  const text = `- id: compaction-basic\n  disabled: true\n`
  const plan = planPatch(text, { name: NAME })
  assert.equal(plan.action, 'patch')
  assert.ok(!plan.block.includes('id: compaction-basic'), 'must not re-add the official entry')
  assert.ok(plan.block.includes('id: dsh-dcp'))
  assert.ok(plan.note, 'must warn about the existing compaction-basic entry')
  assert.ok(plan.note.includes('config: { auto: false }'))
})

test('mountBlock appends cleanly after existing content (append-only)', () => {
  const original = `# my comment\n- id: anysearch\n  name: x\n`
  const plan = planPatch(original, { name: NAME })
  const merged = original + (/** @type {{action: string, block: string}} */ (plan)).block
  // the user's original content is byte-for-byte intact at the front
  assert.ok(merged.startsWith(original))
  // and the appended block is valid as additional YAML list items
  assert.ok(merged.includes('\n# dsh-dcp'))
  assert.ok(merged.includes('id: dsh-dcp'))
})

test('isMounted and hasEntry are idempotency-safe across indentations', () => {
  assert.ok(isMounted('\n- insert:\n    - id: dsh-dcp\n'))
  assert.ok(isMounted('  - id: dsh-dcp\n'))
  assert.ok(!isMounted('- id: dcp\n'))
  assert.ok(hasEntry('\n- id: compaction-basic\n', 'compaction-basic'))
  assert.ok(!hasEntry('- id: compaction\n', 'compaction-basic'))
})

test('backupStamp is a dated YYYYMMDD-HHMM stamp', () => {
  const stamp = backupStamp(new Date(2026, 7, 18, 9, 5)) // Aug 18 09:05
  assert.equal(stamp, '20260818-0905')
})

test('findBundledProfiles lists profiles that bundle a package', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dcp-setup-'))
  try {
    mkdirSync(join(dir, 'tui'), { recursive: true })
    mkdirSync(join(dir, 'headless'), { recursive: true })
    writeFileSync(join(dir, 'tui', 'package.json'), JSON.stringify({ dsh: { profile: { bundles: ['@deepseek-ai/dsh-base', '@aiwayds/dsh-dcp'] } } }))
    writeFileSync(join(dir, 'headless', 'package.json'), JSON.stringify({ dsh: { profile: { bundles: ['@deepseek-ai/dsh-base'] } } }))
    assert.deepEqual(findBundledProfiles(dir, '@aiwayds/dsh-dcp'), ['tui'])
    assert.deepEqual(findBundledProfiles(dir, '@aiwayds/nope'), [])
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

// ---- planRemoval: the uninstall reverse of planPatch/mountBlock ----

test('planRemoval undoes planPatch exactly: user content preserved, nothing of ours left', () => {
  const original = `# my comment\n- id: anysearch\n  name: x\n`
  const plan = planPatch(original, { name: NAME })
  const merged = original + (/** @type {{action: string, block: string}} */ (plan)).block
  const removal = planRemoval(merged)
  assert.equal(removal.removed, true)
  assert.equal(removal.text, original)
  assert.ok(!removal.text.includes('dsh-dcp'))
  assert.ok(!removal.text.includes('compaction-basic'), 'the official entry the setup added must go too')
})

test('planRemoval on a setup-created fresh file leaves empty text (caller deletes the file)', () => {
  const plan = planPatch(undefined, { name: NAME })
  const removal = planRemoval((/** @type {{action: string, block: string}} */ (plan)).block)
  assert.equal(removal.removed, true)
  assert.equal(removal.text, '')
})

test('planRemoval keeps user entries appended AFTER the mount block', () => {
  const mounted = `# mine\n` + mountBlock({ name: NAME, includeOfficial: true })
  const merged = mounted + `- id: context7\n  name: '@deepseek-ai/dsh-mcp-client'\n`
  const removal = planRemoval(merged)
  assert.equal(removal.removed, true)
  assert.ok(removal.text.includes('id: context7'))
  assert.ok(!removal.text.includes('dsh-dcp'))
})

test('planRemoval removes the block even when the user tuned config inside the insert item', () => {
  const mounted = mountBlock({ name: NAME, includeOfficial: true })
    .replace('thresholdRatio: 0.7', 'thresholdRatio: 0.9')
    .replace('language: zh', 'language: en')
  const removal = planRemoval(`# keep\n${mounted}- id: after\n  name: y\n`)
  assert.equal(removal.removed, true)
  assert.equal(removal.text, '# keep\n- id: after\n  name: y\n')
})

test('planRemoval is idempotent: a second run is a no-op', () => {
  const merged = `# mine\n` + mountBlock({ name: NAME, includeOfficial: true })
  const first = planRemoval(merged)
  const second = planRemoval(first.text)
  assert.equal(second.removed, false)
  assert.equal(second.text, first.text)
})

test('planRemoval leaves hand-written mounts (no setup marker) untouched', () => {
  const handWritten = `- insert:\n    - id: dsh-dcp\n      name: '/some/absolute/path/lib/index.js'\n`
  const removal = planRemoval(handWritten)
  assert.equal(removal.removed, false)
  assert.equal(removal.text, handWritten)
  assert.ok(removal.note)
})

test('planRemoval on undefined/empty text is a no-op', () => {
  assert.equal(planRemoval(undefined).removed, false)
  assert.equal(planRemoval('').removed, false)
})

test('mountBlock writes the compaction-basic name guard so a host rename cannot silently reconfigure an unrelated row', () => {
  const block = mountBlock({ name: NAME, includeOfficial: true })
  assert.ok(block.includes("name: '@deepseek-ai/dsh-compaction-basic'"))
  assert.ok(block.includes('  config:\n    auto: false'))
  assert.ok(!block.includes('disabled: true'))
})

// ---- replacement-mount detection ----

test('findReplacementMount matches quoted and unquoted dsh-dcp names, indented or not', () => {
  const quoted = `# mine\n- id: compaction-basic\n  name: '/x/node_modules/@aiwayds/dsh-dcp/lib/index.js'\n  config:\n    thresholdRatio: 0.7\n`
  assert.deepEqual(findReplacementMount(quoted), { found: true, line: 2 })

  const unquoted = `- id: compaction-basic\n  name: /x/node_modules/@aiwayds/dsh-dcp/lib/index.js\n`
  assert.deepEqual(findReplacementMount(unquoted), { found: true, line: 1 })

  const indented = `- insert:\n    - id: compaction-basic\n      name: "@aiwayds/dsh-dcp"\n`
  assert.deepEqual(findReplacementMount(indented), { found: true, line: 2 })
})

test('findReplacementMount ignores the official name, other entries and absent text', () => {
  const official = `- id: compaction-basic\n  name: '@deepseek-ai/dsh-compaction-basic'\n  disabled: true\n`
  assert.deepEqual(findReplacementMount(official), { found: false, line: null })
  const other = `- id: other\n  name: '/x/node_modules/@aiwayds/dsh-dcp/lib/index.js'\n`
  assert.deepEqual(findReplacementMount(other), { found: false, line: null })
  assert.deepEqual(findReplacementMount(undefined), { found: false, line: null })
  assert.deepEqual(findReplacementMount(''), { found: false, line: null })
})

test('planPatch skips a replacement mount with bilingual manual steps and appends no mount', () => {
  const text = `- id: compaction-basic\n  name: '/x/node_modules/@aiwayds/dsh-dcp/lib/index.js'\n  config:\n    thresholdRatio: 0.7\n`
  const plan = planPatch(text, { name: NAME })
  assert.equal(plan.action, 'skip')
  assert.ok(!('block' in plan))
  assert.ok(plan.note)
  assert.ok(plan.note.includes('@deepseek-ai/dsh-compaction-basic'))
  assert.ok(plan.note.includes('auto: false'))
  assert.ok(plan.note.includes('- insert:'))
  assert.ok(plan.note.includes('id: dsh-dcp'))
  assert.ok(plan.note.includes("'@aiwayds/dsh-dcp'"))
  assert.ok(plan.note.includes('替换式挂载'), 'Chinese guide present')
  assert.ok(plan.note.includes('Replacement mount detected'), 'English guide present')
})

test('planPatch still patches when an official compaction-basic entry exists and dsh-dcp is absent', () => {
  const text = `- id: compaction-basic\n  name: '@deepseek-ai/dsh-compaction-basic'\n  disabled: true\n`
  const plan = planPatch(text, { name: NAME })
  assert.equal(plan.action, 'patch')
  assert.ok(plan.block.includes('id: dsh-dcp'))
  assert.ok(!plan.block.includes('id: compaction-basic'))
})

test('planPatch is idempotent on replacement-mount text', () => {
  const text = `- id: compaction-basic\n  name: /x/node_modules/@aiwayds/dsh-dcp/lib/index.js\n`
  const first = planPatch(text, { name: NAME })
  const second = planPatch(text, { name: NAME })
  assert.deepEqual(second, first)
})

// ---- old-shape setup block migration (disabled: true -> config: { auto: false }) ----

const OLD_BLOCK = `\n# dsh-dcp — deterministic compaction backend (added by @aiwayds/dsh-dcp setup).\n- id: compaction-basic\n  name: '@deepseek-ai/dsh-compaction-basic'\n  disabled: true\n- insert:\n    - id: dsh-dcp\n      name: ${NAME}\n      config:\n        thresholdRatio: 0.7\n        language: zh\n`

test('planPatch migrates an old setup block: only the disabled line changes, other bytes intact', () => {
  const before = `# user comment\n- id: my-entry\n  name: foo\n  disabled: true\n`
  const after = `\n# user trailer\n- id: after\n  name: bar\n`
  const text = before + OLD_BLOCK + after
  const plan = planPatch(text, { name: NAME })
  assert.equal(plan.action, 'migrate')
  assert.ok(!('block' in plan))
  const expected = before + OLD_BLOCK
    .replace('  disabled: true\n', '  config:\n    auto: false\n') + after
  assert.equal(plan.text, expected)
  assert.ok(plan.text.startsWith(before), 'user prefix byte-for-byte intact')
  assert.ok(plan.text.endsWith(after), 'user suffix byte-for-byte intact')
  assert.ok(plan.text.includes('dsh-dcp'), 'mount retained')
  assert.ok(!plan.text.includes('disabled: true\n- insert'), 'old disabled line gone from the setup block')
})

test('planPatch migration is idempotent: a migrated file is skipped next time', () => {
  const plan = planPatch(OLD_BLOCK, { name: NAME })
  assert.equal(plan.action, 'migrate')
  const again = planPatch(plan.text, { name: NAME })
  assert.equal(again.action, 'skip')
  assert.ok(!('text' in again))
  assert.ok(!('block' in again))
})

test('planPatch migration preserves CRLF line endings and the entry indentation', () => {
  const text = `# mine\r\n- id: x\r\n  name: y\r\n` + `\n# c (added by @aiwayds/dsh-dcp setup)\r\n- id: compaction-basic\r\n  name: '@deepseek-ai/dsh-compaction-basic'\r\n  disabled: true\r\n- insert:\r\n    - id: dsh-dcp\r\n      name: ${NAME}\r\n`
  // note: the leading "\n" on the marker line is LF-separated in this fixture; keep everything else CRLF
  const plan = planPatch(text, { name: NAME })
  assert.equal(plan.action, 'migrate')
  assert.ok(plan.text.includes("- id: compaction-basic\r\n  name: '@deepseek-ai/dsh-compaction-basic'\r\n  config:\r\n    auto: false\r\n- insert:"))
  assert.ok(plan.text.startsWith('# mine\r\n- id: x\r\n  name: y\r\n'))
})

test('planPatch skips a setup block already in the new auto-off shape', () => {
  const text = `# mine\n` + mountBlock({ name: NAME, includeOfficial: true })
  const plan = planPatch(text, { name: NAME })
  assert.equal(plan.action, 'skip')
  assert.ok(!plan.note)
})

test('planPatch skips a setup block without an official entry (includeOfficial: false form)', () => {
  const text = `# mine\n` + mountBlock({ name: NAME, includeOfficial: false })
  const plan = planPatch(text, { name: NAME })
  assert.equal(plan.action, 'skip')
})

test('planPatch does not migrate disabled: true on a user entry outside the setup block', () => {
  const newBlock = mountBlock({ name: NAME, includeOfficial: true })
  const userAfter = `- id: compaction-basic\n  name: '@deepseek-ai/dsh-compaction-basic'\n  disabled: true\n`
  const text = `# mine\n` + newBlock + userAfter
  const plan = planPatch(text, { name: NAME })
  assert.equal(plan.action, 'skip')
  assert.ok(!('text' in plan))
})

test('planPatch does not migrate disabled: true on a user entry before the setup block', () => {
  const userBefore = `- id: compaction-basic\n  name: '@deepseek-ai/dsh-compaction-basic'\n  disabled: true\n`
  const newBlock = mountBlock({ name: NAME, includeOfficial: true })
  const plan = planPatch(userBefore + newBlock, { name: NAME })
  assert.equal(plan.action, 'skip')
})

test('planPatch does not migrate a setup block whose official entry was pointed at dsh-dcp', () => {
  const text = `# mine\n\n# dsh-dcp — deterministic compaction backend (added by @aiwayds/dsh-dcp setup).\n- id: compaction-basic\n  name: ${NAME}\n  disabled: true\n- insert:\n    - id: dsh-dcp\n      name: ${NAME}\n`
  const plan = planPatch(text, { name: NAME })
  assert.equal(plan.action, 'skip')
})

// ---- planRemoval handles both the new shape and the old shape ----

test('planRemoval removes a new-shape setup block and preserves surrounding user bytes', () => {
  const before = `# keep me\n- id: other\n  name: x\n`
  const after = `- id: after\n  name: y\n`
  const mounted = before + mountBlock({ name: NAME, includeOfficial: true }) + after
  const removal = planRemoval(mounted)
  assert.equal(removal.removed, true)
  assert.equal(removal.text, before + after)
  assert.ok(!removal.text.includes('compaction-basic'))
  assert.ok(!removal.text.includes('dsh-dcp'))
  assert.ok(!removal.text.includes('auto: false'))
})

test('planRemoval removes an old-shape setup block (disabled: true) and preserves user bytes', () => {
  const before = `# keep me\n- id: other\n  name: x\n`
  const after = `- id: after\n  name: y\n`
  const mounted = before + OLD_BLOCK + after
  const removal = planRemoval(mounted)
  assert.equal(removal.removed, true)
  assert.equal(removal.text, before + after)
  assert.ok(!removal.text.includes('compaction-basic'))
  assert.ok(!removal.text.includes('dsh-dcp'))
  assert.ok(!removal.text.includes('disabled: true'))
})

test('planRemoval removes only the setup block even when a user compaction-basic entry sits before it', () => {
  const userEntry = `# my own entry\n- id: compaction-basic\n  name: custom\n  disabled: true\n`
  const mounted = userEntry + mountBlock({ name: NAME, includeOfficial: true })
  const removal = planRemoval(mounted)
  assert.equal(removal.removed, true)
  assert.equal(removal.text, userEntry)
})

test('planRemoval removes the migrated block cleanly', () => {
  const before = `# keep me\n`
  const after = `- id: after\n  name: y\n`
  const migrated = planPatch(before + OLD_BLOCK + after, { name: NAME })
  assert.equal(migrated.action, 'migrate')
  const removal = planRemoval(migrated.text)
  assert.equal(removal.removed, true)
  assert.equal(removal.text, before + after)
})
