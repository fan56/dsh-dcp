import { test } from 'node:test'
import assert from 'node:assert/strict'
import { DcpEngine } from '../lib/index.js'
import { splitConfig, resolveDcpConfig, DCP_CONFIG_KEYS, PROTECTED_TOOLS, NOTICE_DEFAULT, RUNTIME_SETTABLE } from '../lib/config.js'

test('splitConfig forwards basic keys and dcp keys', () => {
  const { basic, dcp } = splitConfig({
    thresholdRatio: 0.7,
    retainRatio: 0.1,
    dedup: false,
    maxItems: 5,
  })
  assert.deepEqual(basic, { thresholdRatio: 0.7, retainRatio: 0.1 })
  assert.deepEqual(dcp, { dedup: false, maxItems: 5 })
})

test('splitConfig rejects unknown keys', () => {
  assert.throws(() => splitConfig({ dedupx: true }), /unknown key "dedupx"/)
})

test('resolveDcpConfig fills defaults and freezes', () => {
  const resolved = resolveDcpConfig({})
  assert.equal(resolved.dedup, true)
  assert.equal(resolved.purgeErrors, true)
  assert.equal(resolved.pruneBeforeCompact, true)
  assert.equal(resolved.purgeErrorTurns, 4)
  assert.equal(resolved.maxItems, 10)
  assert.equal(resolved.maxItemChars, 200)
  assert.equal(resolved.maxSummaryTokens, 2048)
  assert.equal(resolved.language, 'en')
  assert.equal(resolved.showInSidebar, true)
  assert.deepEqual(resolved.protectedTools, ['write', 'edit', 'apply_patch'])
  assert.deepEqual(resolved.protectedFilePatterns, [])
  assert.throws(() => { /** @type {any} */ (resolved).dedup = false }, /Cannot assign/)
})

test('resolveDcpConfig validates new prune and protection keys', () => {
  assert.equal(resolveDcpConfig({ pruneBeforeCompact: false }).pruneBeforeCompact, false)
  assert.throws(() => resolveDcpConfig({ pruneBeforeCompact: 'no' }), /pruneBeforeCompact must be a boolean/)
  assert.equal(resolveDcpConfig({ purgeErrorTurns: 0 }).purgeErrorTurns, 0)
  assert.equal(resolveDcpConfig({ purgeErrorTurns: 6 }).purgeErrorTurns, 6)
  assert.throws(() => resolveDcpConfig({ purgeErrorTurns: -1 }), /purgeErrorTurns must be a non-negative integer/)
  assert.throws(() => resolveDcpConfig({ purgeErrorTurns: 1.5 }), /purgeErrorTurns must be a non-negative integer/)
  assert.deepEqual(resolveDcpConfig({ protectedFilePatterns: ['*.env', '**/AGENTS.md'] }).protectedFilePatterns, ['*.env', '**/AGENTS.md'])
  assert.throws(() => resolveDcpConfig({ protectedFilePatterns: '*.env' }), /protectedFilePatterns must be an array of non-empty strings/)
  assert.throws(() => resolveDcpConfig({ protectedFilePatterns: [''] }), /protectedFilePatterns must be an array of non-empty strings/)
})

test('resolveDcpConfig validates types', () => {
  assert.throws(() => resolveDcpConfig({ dedup: 'yes' }), /dedup must be a boolean/)
  assert.throws(() => resolveDcpConfig({ language: 'fr' }), /language/)
  assert.throws(() => resolveDcpConfig({ maxItems: 0 }), /maxItems/)
  assert.throws(() => resolveDcpConfig({ maxItemChars: 1.5 }), /maxItemChars/)
  assert.throws(() => resolveDcpConfig({ protectedTools: 'x' }), /protectedTools must be an array of non-empty strings/)
  assert.throws(() => resolveDcpConfig({ protectedTools: [1] }), /protectedTools must be an array of non-empty strings/)
})

test('resolveDcpConfig defaults and validates tokenEstimate', () => {
  assert.equal(resolveDcpConfig({}).tokenEstimate, 'cjk')
  assert.equal(resolveDcpConfig({ tokenEstimate: 'ascii' }).tokenEstimate, 'ascii')
  assert.throws(() => resolveDcpConfig({ tokenEstimate: 'auto' }), /tokenEstimate must be "cjk" or "ascii"/)
})

test('resolveDcpConfig defaults roundInterval and notice to off, and validates both', () => {
  assert.equal(resolveDcpConfig({}).roundInterval, 50)
  assert.equal(resolveDcpConfig({}).notice, false, 'compaction notices are off by default')
  assert.equal(NOTICE_DEFAULT, false, 'NOTICE_DEFAULT is the single source of truth')
  assert.equal(resolveDcpConfig({ roundInterval: 100 }).roundInterval, 100)
  assert.equal(resolveDcpConfig({ roundInterval: 0 }).roundInterval, 0)
  assert.throws(() => resolveDcpConfig({ roundInterval: -1 }), /roundInterval must be a non-negative integer/)
  assert.throws(() => resolveDcpConfig({ roundInterval: 2.5 }), /roundInterval must be a non-negative integer/)
  assert.throws(() => resolveDcpConfig({ roundInterval: '100' }), /roundInterval must be a non-negative integer/)
  assert.equal(resolveDcpConfig({ notice: true }).notice, true, 'an explicit notice: true still opts in')
  assert.throws(() => resolveDcpConfig({ notice: 'no' }), /notice must be a boolean/)
})

test('resolveDcpConfig and splitConfig handle showInSidebar as a volatile DCP knob', () => {
  assert.equal(resolveDcpConfig({}).showInSidebar, true)
  assert.equal(resolveDcpConfig({ showInSidebar: false }).showInSidebar, false)
  assert.throws(() => resolveDcpConfig({ showInSidebar: 'no' }), /showInSidebar must be a boolean/)

  const { basic, dcp } = splitConfig({ thresholdRatio: 0.7, showInSidebar: false })
  assert.deepEqual(basic, { thresholdRatio: 0.7 })
  assert.deepEqual(dcp, { showInSidebar: false })

  const empty = /** @type {any} */ (DcpEngine.Config({}))
  assert.equal(typeof empty.showInSidebar?.get, 'function', 'showInSidebar is a volatile reference')
  assert.equal(empty.showInSidebar.get(), true)
  const hidden = /** @type {any} */ (DcpEngine.Config({ showInSidebar: false }))
  assert.equal(hidden.showInSidebar.get(), false)
})

test('uiLanguage defaults to auto, accepts the four values, and rejects others with an actionable message', () => {
  assert.ok(DCP_CONFIG_KEYS.includes('uiLanguage'), 'DCP_CONFIG_KEYS lists uiLanguage')
  assert.equal(resolveDcpConfig({}).uiLanguage, 'auto')
  for (const value of ['auto', 'zh', 'en', 'ru']) {
    assert.equal(resolveDcpConfig({ uiLanguage: value }).uiLanguage, value)
  }
  for (const bad of ['ja', '', 3]) {
    assert.throws(
      () => resolveDcpConfig({ uiLanguage: bad }),
      (err) => err instanceof TypeError &&
        err.message.includes('uiLanguage must be one of "auto", "zh", "en", "ru"') &&
        err.message.includes(`(got ${JSON.stringify(bad)})`),
      `uiLanguage ${JSON.stringify(bad)} must be rejected with an actionable message`,
    )
  }

  const schemaDefault = /** @type {any} */ (DcpEngine.Config({}))
  assert.equal(typeof schemaDefault.uiLanguage?.get, 'function', 'uiLanguage is a volatile reference')
  assert.equal(schemaDefault.uiLanguage.get(), 'auto', 'schema default is auto')
  for (const value of ['auto', 'zh', 'en', 'ru']) {
    const materialized = /** @type {any} */ (DcpEngine.Config({ uiLanguage: value }))
    assert.equal(materialized.uiLanguage.get(), value, `schema materializes ${value}`)
  }
})

test('runtime settable keys are a closed documented set', () => {
  assert.deepEqual(Object.keys(RUNTIME_SETTABLE).sort(), [
    'dedup', 'headroomTokens', 'language', 'maxItemChars', 'maxItems', 'maxSummaryTokens', 'mode', 'modelSwitchMinTokens', 'notice', 'onModelSwitch', 'pruneBeforeCompact', 'purgeErrorTurns', 'purgeErrors', 'retainRatio', 'retainTokens', 'roundInterval', 'thresholdRatio', 'tokenEstimate',
  ])
})

test('protectedTools keeps the explicit-empty semantics and shares one default constant (#1)', () => {
  // The resolver default is THE constant — schema and parser must agree by
  // construction, not by two hand-copied literals.
  const resolved = resolveDcpConfig({})
  assert.equal(resolved.protectedTools, PROTECTED_TOOLS, 'resolver default is the shared PROTECTED_TOOLS constant')

  // An explicit empty array means "protect nothing" — the resolver must not
  // resurrect the default over an explicit value.
  assert.deepEqual(resolveDcpConfig({ protectedTools: [] }).protectedTools, [])
  assert.deepEqual(resolveDcpConfig({ protectedTools: ['write'] }).protectedTools, ['write'])
})

test('the plugin schema carries the protectedTools default as volatile (#1)', () => {
  // The host materializes declared-but-default-less schema fields as []:
  // with the schema default in place, an unset config materializes to the
  // documented default instead, and an explicit [] still stays [].
  const materialized = /** @type {any} */ (DcpEngine.Config({}))
  assert.equal(typeof materialized.protectedTools?.get, 'function', 'protectedTools is a volatile reference')
  assert.deepEqual(materialized.protectedTools.get(), ['write', 'edit', 'apply_patch'])
  const explicitEmpty = /** @type {any} */ (DcpEngine.Config({ protectedTools: [] }))
  assert.deepEqual(explicitEmpty.protectedTools.get(), [])
})

test('the plugin schema materializes the notice default as volatile and keeps explicit true', () => {
  // Same seam as #1: a declared-but-default-less z.boolean() is materialized
  // by the host as undefined, so the effective default came from the resolver.
  // With .default(NOTICE_DEFAULT).volatile() the materialized value IS the
  // documented default, and an explicit notice: true still opts in.
  const empty = /** @type {any} */ (DcpEngine.Config({}))
  assert.equal(typeof empty.notice?.get, 'function', 'notice is a volatile reference')
  assert.equal(empty.notice.get(), NOTICE_DEFAULT)
  assert.equal(Object.prototype.hasOwnProperty.call(empty, 'notice'), true, 'notice key is materialized')
  const optedIn = /** @type {any} */ (DcpEngine.Config({ notice: true }))
  assert.equal(optedIn.notice.get(), true)
})

test('splitConfig unwraps volatile reference boxes cleanly', () => {
  const box = (v) => ({ get: () => v })
  const { basic, dcp } = splitConfig({
    thresholdRatio: box(0.65),
    headroomTokens: box(32768),
    dedup: box(false),
    protectedFilePatterns: box(['*.env']),
  })
  assert.deepEqual(basic, { thresholdRatio: 0.65, headroomTokens: 32768 })
  assert.deepEqual(dcp, { dedup: false, protectedFilePatterns: ['*.env'] })
})
