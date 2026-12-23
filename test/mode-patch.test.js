import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { rewritePatchMode } from '../lib/mode-patch.js'

const require = createRequire(import.meta.url)

/** Load the host closure's YAML parser (duplicate keys are an error). */
function loadHostYaml() {
  let closureRequire
  try {
    const entry = require.resolve('@deepseek-ai/dsh-compaction-basic')
    closureRequire = createRequire(entry)
  } catch {
    closureRequire = require
  }
  for (const id of ['yaml', 'js-yaml']) {
    try {
      return closureRequire(id)
    } catch { /* try next */ }
  }
  throw new Error('no YAML parser reachable from @deepseek-ai/dsh-compaction-basic')
}

const hostYaml = loadHostYaml()

function parseYamlStrict(text) {
  if (typeof hostYaml.parse === 'function') return hostYaml.parse(text, { uniqueKeys: true })
  if (typeof hostYaml.load === 'function') return hostYaml.load(text)
  throw new Error('unsupported YAML parser shape')
}

function findEntry(doc, id = 'dsh-dcp') {
  assert.ok(Array.isArray(doc), 'patch root is a YAML sequence')
  const matches = []
  for (const item of doc) {
    if (!item || typeof item !== 'object' || !Array.isArray(item.insert)) continue
    for (const entry of item.insert) {
      if (entry && typeof entry === 'object' && entry.id === id) matches.push(entry)
    }
  }
  return matches
}

/**
 * Assert the only semantic difference between `beforeText` and `afterText` is
 * our entry's `config.mode` becoming `expectedMode` (or nothing for null).
 */
function assertOnlyModeChanged(beforeText, afterText, expectedMode, id = 'dsh-dcp') {
  // The host YAML parser rejects a leading BOM; strip it for the semantic
  // comparison (the byte-level BOM preservation is asserted separately).
  const strip = (text) => text.replace(/^\uFEFF/, '')
  const beforeDoc = parseYamlStrict(strip(beforeText))
  const afterDoc = parseYamlStrict(strip(afterText))
  const expectedDoc = structuredClone(beforeDoc)
  const expectedMatches = findEntry(expectedDoc, id)
  assert.equal(expectedMatches.length, 1, 'fixture has one entry')
  if (expectedMode === null) {
    if (expectedMatches[0].config) delete expectedMatches[0].config.mode
  } else {
    if (!expectedMatches[0].config || typeof expectedMatches[0].config !== 'object') expectedMatches[0].config = {}
    expectedMatches[0].config.mode = expectedMode
  }
  assert.deepEqual(afterDoc, expectedDoc)
}

/** @param {string} text @param {string} expectedText @param {any} options @param {{ id?: string }} [param] */
function assertUpdate(text, expectedText, options, param = {}) {
  const { id } = param
  const plan = rewritePatchMode(text, { mode: 'manual', ...options })
  assert.equal(plan.action, 'update')
  assert.equal(plan.text, expectedText)
  const mode = (options && options.mode) || 'manual'
  assertOnlyModeChanged(text, plan.text, mode, id)
}

const NAME = "'@aiwayds/dsh-dcp'"

test('mode-patch: adds config and mode under an entry without config, preserving surrounding bytes', () => {
  const before = `# user header
- id: compaction-basic
  name: '@deepseek-ai/dsh-compaction-basic'
  config:
    auto: false
- insert:
    - id: dsh-dcp
      name: ${NAME}
# user tail
`
  const after = `# user header
- id: compaction-basic
  name: '@deepseek-ai/dsh-compaction-basic'
  config:
    auto: false
- insert:
    - id: dsh-dcp
      name: ${NAME}
      config:
        mode: manual
# user tail
`
  assertUpdate(before, after, {})
})

test('mode-patch: adds mode to an existing config block with other keys', () => {
  const before = `- insert:
    - id: dsh-dcp
      name: '@aiwayds/dsh-dcp'
      config:
        thresholdRatio: 0.7
        language: zh
`
  const after = `- insert:
    - id: dsh-dcp
      name: '@aiwayds/dsh-dcp'
      config:
        thresholdRatio: 0.7
        language: zh
        mode: manual
`
  assertUpdate(before, after, {})
})

test('mode-patch: replaces an existing mode value and keeps its trailing comment', () => {
  const before = `- insert:
    - id: dsh-dcp
      config:
        thresholdRatio: 0.7
        mode: auto   # keep me
        language: zh
`
  const after = `- insert:
    - id: dsh-dcp
      config:
        thresholdRatio: 0.7
        mode: manual   # keep me
        language: zh
`
  assertUpdate(before, after, {})
})

test('mode-patch: preserves single and double quoted keys/values', () => {
  const before = `- insert:
    - 'id': "dsh-dcp"   # quoted id
      "name": '@aiwayds/dsh-dcp'
      'config':   # quoted config
        "mode": 'auto'  # quoted value
        'language': zh
`
  const after = `- insert:
    - 'id': "dsh-dcp"   # quoted id
      "name": '@aiwayds/dsh-dcp'
      'config':   # quoted config
        "mode": 'manual'  # quoted value
        'language': zh
`
  assertUpdate(before, after, {})
})

test('mode-patch: trailing comments on id/config lines and odd spacing are preserved', () => {
  const before = `- insert:   # entries
    - id: dsh-dcp   # ours
      config:   # settings
        thresholdRatio: 0.7   # ratio
`
  const after = `- insert:   # entries
    - id: dsh-dcp   # ours
      config:   # settings
        thresholdRatio: 0.7   # ratio
        mode: manual
`
  assertUpdate(before, after, {})
})

test('mode-patch: preserves CRLF line endings', () => {
  const before = '- insert:\r\n    - id: dsh-dcp\r\n      config:\r\n        thresholdRatio: 0.7\r\n'
  const after = '- insert:\r\n    - id: dsh-dcp\r\n      config:\r\n        thresholdRatio: 0.7\r\n        mode: manual\r\n'
  assertUpdate(before, after, {})
  const existing = '- insert:\r\n    - id: dsh-dcp\r\n      config:\r\n        mode: auto\r\n'
  const existingAfter = '- insert:\r\n    - id: dsh-dcp\r\n      config:\r\n        mode: manual\r\n'
  assertUpdate(existing, existingAfter, {})
})

test('mode-patch: handles 4-space nested indentation and uniformly indented files', () => {
  const before = `- insert:
      - id: dsh-dcp
        name: '@aiwayds/dsh-dcp'
        config:
            thresholdRatio: 0.7
`
  const after = `- insert:
      - id: dsh-dcp
        name: '@aiwayds/dsh-dcp'
        config:
            thresholdRatio: 0.7
            mode: manual
`
  assertUpdate(before, after, {})

  const indentedBefore = `  - insert:
      - id: dsh-dcp
        name: '@aiwayds/dsh-dcp'
`
  const indentedAfter = `  - insert:
      - id: dsh-dcp
        name: '@aiwayds/dsh-dcp'
        config:
          mode: manual
`
  assertUpdate(indentedBefore, indentedAfter, {})
})

test('mode-patch: content before and after the insert block is preserved', () => {
  const before = `# top comment
- id: other
  name: '@deepseek-ai/other'
  config:
    mode: auto
- insert:
    - id: other-plugin
      name: other
    - id: dsh-dcp
      name: '@aiwayds/dsh-dcp'
      config:
        thresholdRatio: 0.7
- id: trailing
  name: trailing
`
  const after = before.replace('        thresholdRatio: 0.7\n', '        thresholdRatio: 0.7\n        mode: manual\n')
  assertUpdate(before, after, {})
})

test('mode-patch: a hand-written insert block without the setup marker is writable', () => {
  const before = `- insert:
    - id: dsh-dcp
      name: '@aiwayds/dsh-dcp'
`
  const after = `- insert:
    - id: dsh-dcp
      name: '@aiwayds/dsh-dcp'
      config:
        mode: auto
`
  assertUpdate(before, after, { mode: 'auto' })
})

test('mode-patch: preserves nested other config values (lists) and adds mode after them', () => {
  const before = `- insert:
    - id: dsh-dcp
      config:
        protectedTools:
          - write
          - edit
        language: zh
`
  const after = `- insert:
    - id: dsh-dcp
      config:
        protectedTools:
          - write
          - edit
        language: zh
        mode: manual
`
  assertUpdate(before, after, {})
})

test('mode-patch: already at target returns unchanged with exact text (quoted or plain)', () => {
  const plain = `- insert:\n    - id: dsh-dcp\n      config:\n        mode: manual # c\n`
  const quoted = `- insert:\n    - id: 'dsh-dcp'\n      config:\n        'mode': "manual"\n`
  for (const text of [plain, quoted]) {
    const plan = rewritePatchMode(text, { mode: 'manual' })
    assert.deepEqual(plan, { action: 'unchanged', text })
  }
})

test('mode-patch: flow-style config is unwritable and leaves text untouched', () => {
  for (const text of [
    `- insert:\n    - id: dsh-dcp\n      config: { thresholdRatio: 0.7 }\n`,
    `- insert:\n    - id: dsh-dcp\n      config: {}\n`,
    `- insert:\n    - id: dsh-dcp\n      config: null\n`,
  ]) {
    const plan = rewritePatchMode(text, { mode: 'manual' })
    assert.equal(plan.action, 'unwritable')
    assert.equal('text' in plan, false)
  }
})

test('mode-patch: config written as a sequence or scalar is unwritable', () => {
  const seq = `- insert:\n    - id: dsh-dcp\n      config:\n        - a\n        - b\n`
  assert.equal(rewritePatchMode(seq, { mode: 'manual' }).action, 'unwritable')
})

test('mode-patch: duplicate entries (same block or across blocks) are unwritable', () => {
  const sameBlock = `- insert:
    - id: dsh-dcp
      config:
        thresholdRatio: 0.7
    - id: dsh-dcp
      config:
        thresholdRatio: 0.8
`
  assert.equal(rewritePatchMode(sameBlock, { mode: 'manual' }).action, 'unwritable')
  const twoBlocks = `- insert:
    - id: dsh-dcp
      config:
        thresholdRatio: 0.7
- insert:
    - id: dsh-dcp
      config:
        thresholdRatio: 0.8
`
  assert.equal(rewritePatchMode(twoBlocks, { mode: 'manual' }).action, 'unwritable')
})

test('mode-patch: absent when id does not match or no insert block exists', () => {
  const otherId = `- insert:\n    - id: other\n      config:\n        mode: auto\n`
  assert.deepEqual(rewritePatchMode(otherId, { mode: 'manual' }), { action: 'absent' })
  const direct = `- id: dsh-dcp\n  name: '@aiwayds/dsh-dcp'\n`
  assert.deepEqual(rewritePatchMode(direct, { mode: 'manual' }), { action: 'absent' })
  assert.deepEqual(rewritePatchMode('', { mode: 'manual' }), { action: 'absent' })
  assert.deepEqual(rewritePatchMode('# comment only\n', { mode: 'manual' }), { action: 'absent' })
})

test('mode-patch: duplicate mode keys in config are unwritable', () => {
  const before = `- insert:\n    - id: dsh-dcp\n      config:\n        mode: auto\n        mode: manual\n`
  assert.equal(rewritePatchMode(before, { mode: 'manual' }).action, 'unwritable')
})

test('mode-patch: mode key with nested content is unwritable', () => {
  const before = `- insert:\n    - id: dsh-dcp\n      config:\n        mode:\n          nested: true\n`
  assert.equal(rewritePatchMode(before, { mode: 'manual' }).action, 'unwritable')
})

test('mode-patch: entry without an inline id on the dash line (dash alone) is handled', () => {
  const before = `- insert:\n    -\n      id: dsh-dcp\n      name: x\n`
  const plan = rewritePatchMode(before, { mode: 'manual' })
  assert.equal(plan.action, 'update')
  assertOnlyModeChanged(before, plan.text, 'manual')
})

test('mode-patch: extra whitespace after the dash and quoted insert keys are recognised', () => {
  const spaced = rewritePatchMode(
    `-   insert:\n    - id: dsh-dcp\n      config:\n        thresholdRatio: 0.7\n`,
    { mode: 'manual' },
  )
  assert.equal(spaced.action, 'update')
  assert.ok(spaced.text.startsWith('-   insert:\n'))
  assertOnlyModeChanged(`-   insert:\n    - id: dsh-dcp\n      config:\n        thresholdRatio: 0.7\n`, spaced.text, 'manual')

  for (const key of ["'insert'", '"insert"']) {
    const before = `- ${key}:\n    - id: dsh-dcp\n      config:\n        thresholdRatio: 0.7\n`
    const after = `- ${key}:\n    - id: dsh-dcp\n      config:\n        thresholdRatio: 0.7\n        mode: manual\n`
    const plan = rewritePatchMode(before, { mode: 'manual' })
    assert.equal(plan.action, 'update', key)
    assert.equal(plan.text, after, key)
    assertOnlyModeChanged(before, plan.text, 'manual')
  }
})

test('mode-patch: mode:auto without whitespace after the colon is unwritable', () => {
  for (const text of [
    `- insert:\n    - id: dsh-dcp\n      config:\n        mode:auto\n`,
    `- insert:\n    - id: dsh-dcp\n      config:\n        mode:'auto'\n`,
  ]) {
    const plan = rewritePatchMode(text, { mode: 'manual' })
    assert.equal(plan.action, 'unwritable')
    assert.equal('text' in plan, false)
  }
})

test('mode-patch: a leading BOM does not hide the first insert block', () => {
  const before = `\uFEFF- insert:\n    - id: dsh-dcp\n      config:\n        thresholdRatio: 0.7\n`
  const after = `\uFEFF- insert:\n    - id: dsh-dcp\n      config:\n        thresholdRatio: 0.7\n        mode: manual\n`
  const plan = rewritePatchMode(before, { mode: 'manual' })
  assert.equal(plan.action, 'update')
  assert.equal(plan.text, after)
  assert.equal(plan.text.charCodeAt(0), 0xFEFF, 'BOM is preserved')
  assertOnlyModeChanged(before, plan.text, 'manual')
})

test('mode-patch: a flow-style insert list is unwritable', () => {
  for (const text of [
    `- insert: [{ id: dsh-dcp, config: { thresholdRatio: 0.7 } }]\n`,
    `- insert: []\n`,
  ]) {
    const plan = rewritePatchMode(text, { mode: 'manual' })
    assert.equal(plan.action, 'unwritable')
  }
})
