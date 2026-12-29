import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  OFFICIAL_PACKAGE,
  OFFICIAL_ENTRY_ID,
  COMMAND_COMPACT_PACKAGE,
  normalizeEntryName,
  classifyProviderEntry,
  listCompactionProviders,
  scanCompactionProviders,
  decidePause,
  detectReplacementMount,
  decideIsolation,
  officialAutoState,
  decideCompactMissing,
  decideOfficialAutoNotice,
  buildStatusSnapshot,
  listLoaderEntries,
  classifyLoaderEntry,
  buildCoexistFacts,
} from '../lib/coexist.js'

/** Build one synthetic ProviderInfo. */
function provider(overrides = {}) {
  return {
    key: Symbol('scope'),
    name: 'compaction',
    fiberName: null,
    entryId: null,
    entryName: undefined,
    state: 2,
    isActive: true,
    isTransitioning: false,
    isDcp: false,
    sameScopeAsRoot: false,
    impl: null,
    classify: 'other',
    ...overrides,
  }
}

/** Build one synthetic Scan. */
function scan(partial = {}) {
  return { mine: [], official: [], siblings: [], others: [], rootActive: null, rootHeld: null, error: null, ...partial }
}

/** An impl whose readable config carries `auto` (or no auto key when omitted). */
function implConfig(config) {
  return { value: { config } }
}

// ---- normalizeEntryName ----

test('normalizeEntryName handles bare, versioned, aliased, URL and path forms', () => {
  assert.equal(normalizeEntryName(OFFICIAL_PACKAGE), OFFICIAL_PACKAGE)
  assert.equal(normalizeEntryName('@deepseek-ai/dsh-compaction-basic@0.3.0-rc.1'), OFFICIAL_PACKAGE)
  assert.equal(normalizeEntryName('@deepseek-ai/dsh-compaction-basic@npm:foo@1'), 'foo')
  assert.equal(normalizeEntryName('npm:@deepseek-ai/dsh-compaction-basic'), OFFICIAL_PACKAGE)
  assert.equal(normalizeEntryName('npm:@deepseek-ai/dsh-compaction-basic@^1'), OFFICIAL_PACKAGE)
  assert.equal(
    normalizeEntryName('file:///Users/me/node_modules/@deepseek-ai/dsh-compaction-basic/lib/index.js'),
    '/Users/me/node_modules/@deepseek-ai/dsh-compaction-basic/lib/index.js',
  )
  assert.equal(
    normalizeEntryName('/Users/me/node_modules/@deepseek-ai/dsh-compaction-basic/lib/index.js'),
    '/Users/me/node_modules/@deepseek-ai/dsh-compaction-basic/lib/index.js',
  )
  assert.equal(
    normalizeEntryName('C:\\Users\\me\\node_modules\\@deepseek-ai\\dsh-compaction-basic\\lib\\index.js'),
    'c:/Users/me/node_modules/@deepseek-ai/dsh-compaction-basic/lib/index.js',
  )
})

test('normalizeEntryName strips BOM, paired quotes and whitespace; rejects non-strings/empty', () => {
  assert.equal(normalizeEntryName("\uFEFF '@deepseek-ai/dsh-compaction-basic' "), OFFICIAL_PACKAGE)
  assert.equal(normalizeEntryName('"@deepseek-ai/dsh-compaction-basic"'), OFFICIAL_PACKAGE)
  assert.equal(normalizeEntryName(''), null)
  assert.equal(normalizeEntryName('   '), null)
  assert.equal(normalizeEntryName("''"), null)
  assert.equal(normalizeEntryName(undefined), null)
  assert.equal(normalizeEntryName(null), null)
  assert.equal(normalizeEntryName(42), null)
  assert.equal(normalizeEntryName({}), null)
})

// ---- classifyProviderEntry ----

test('classifyProviderEntry recognizes the official package and its node_modules path', () => {
  assert.equal(classifyProviderEntry({ name: OFFICIAL_PACKAGE }), 'official')
  assert.equal(classifyProviderEntry({ name: `'${OFFICIAL_PACKAGE}'` }), 'official')
  assert.equal(classifyProviderEntry({ name: 'npm:@deepseek-ai/dsh-compaction-basic@^1' }), 'official')
  assert.equal(
    classifyProviderEntry({ name: '/x/node_modules/@deepseek-ai/dsh-compaction-basic/lib/index.js' }),
    'official',
  )
  assert.equal(
    classifyProviderEntry({ name: 'C:\\x\\node_modules\\@deepseek-ai\\dsh-compaction-basic\\lib\\index.js' }),
    'official',
  )
})

test('classifyProviderEntry reports other engines and unknown missing names', () => {
  assert.equal(classifyProviderEntry({ name: '@aiwayds/dsh-dcp' }), 'other')
  assert.equal(classifyProviderEntry({ name: '/x/node_modules/@aiwayds/dsh-dcp/lib/index.js' }), 'other')
  assert.equal(classifyProviderEntry({ name: 'some-third-party-compactor' }), 'other')
  assert.equal(classifyProviderEntry({ name: '' }), 'unknown')
  assert.equal(classifyProviderEntry({}), 'unknown')
  assert.equal(classifyProviderEntry(null), 'unknown')
  assert.equal(classifyProviderEntry(undefined), 'unknown')
})

// ---- list / scan over a synthetic reflect store ----

test('listCompactionProviders enumerates only compaction entries across scopes', () => {
  const kRoot = Symbol.for('cordis.root')
  const kIsolate = Symbol.for('cordis.isolate')
  const rootScope = Symbol('root')
  const otherScope = Symbol('isolated')
  const root = { [kIsolate]: { compaction: rootScope }, reflect: { store: Object.create(null) } }
  root[kRoot] = root

  const fiberA = { name: 'DcpEngine', state: 2, entry: { id: 'dsh-dcp', options: { id: 'dsh-dcp', name: '/x/dsh-dcp/lib/index.js' } } }
  const fiberB = { name: 'BasicCompactionEngine', state: 2, entry: { id: 'compaction-basic', options: { id: 'compaction-basic', name: OFFICIAL_PACKAGE } } }
  root.reflect.store[rootScope] = { name: 'compaction', ctx: { fiber: fiberB }, value: { config: { auto: true } } }
  root.reflect.store[otherScope] = { name: 'compaction', ctx: { fiber: fiberA }, value: {} }
  root.reflect.store[Symbol('unrelated')] = { name: 'llm', ctx: { fiber: fiberA } }

  const { providers, error } = listCompactionProviders(root)
  assert.equal(error, null)
  assert.equal(providers.length, 2)
  const basic = /** @type {any} */ (providers.find((p) => p.entryId === 'compaction-basic'))
  assert.equal(basic.sameScopeAsRoot, true)
  assert.equal(basic.classify, 'official')
  assert.equal(basic.isActive, true)
  assert.equal(basic.fiberName, 'BasicCompactionEngine')
  assert.equal(basic.entryName, OFFICIAL_PACKAGE)
  const mine = /** @type {any} */ (providers.find((p) => p.entryId === 'dsh-dcp'))
  assert.equal(mine.sameScopeAsRoot, false)
  assert.equal(mine.classify, 'other')
})

test('scanCompactionProviders partitions mine/official/others and surfaces rootActive', () => {
  const kRoot = Symbol.for('cordis.root')
  const kIsolate = Symbol.for('cordis.isolate')
  const rootScope = Symbol('root')
  const otherScope = Symbol('isolated')
  const thirdScope = Symbol('third')
  const root = { [kIsolate]: { compaction: rootScope }, reflect: { store: Object.create(null) } }
  root[kRoot] = root

  const ownFiber = { name: 'DcpEngine', state: 2, entry: { id: 'dsh-dcp', options: { id: 'dsh-dcp', name: '/x/dsh-dcp' } } }
  const officialFiber = { name: 'BasicCompactionEngine', state: 2, entry: { id: 'compaction-basic', options: { id: 'compaction-basic', name: OFFICIAL_PACKAGE } } }
  const thirdFiber = { name: 'ThirdEngine', state: 2, entry: { id: 'third', options: { id: 'third', name: 'third-compactor' } } }
  const officialImpl = { name: 'compaction', ctx: { fiber: officialFiber }, value: { config: { auto: true } } }
  root.reflect.store[rootScope] = officialImpl
  root.reflect.store[otherScope] = { name: 'compaction', ctx: { fiber: ownFiber }, value: {} }
  root.reflect.store[thirdScope] = { name: 'compaction', ctx: { fiber: thirdFiber }, value: { config: { auto: true } } }

  const result = scanCompactionProviders(root, ownFiber)
  assert.equal(result.error, null)
  assert.equal(result.mine.length, 1)
  assert.equal(result.mine[0].entryId, 'dsh-dcp')
  assert.equal(result.official.length, 1)
  assert.equal(result.official[0].entryId, 'compaction-basic')
  assert.equal(result.others.length, 1)
  assert.equal(result.others[0].entryId, 'third')
  assert.deepEqual(result.siblings, [])
  assert.equal(result.rootActive, result.official[0])
  assert.equal(result.rootHeld, result.official[0])
})

test('scanCompactionProviders matches our own instance by value when the fiber differs', () => {
  const kRoot = Symbol.for('cordis.root')
  const kIsolate = Symbol.for('cordis.isolate')
  const rootScope = Symbol('root')
  const otherScope = Symbol('isolated')
  const root = { [kIsolate]: { compaction: rootScope }, reflect: { store: Object.create(null) } }
  root[kRoot] = root

  const otherFiber = { name: 'Stub', state: 2, entry: { id: 'third', options: { id: 'third', name: 'third-compactor' } } }
  const selfInstance = { marker: 'self' }
  root.reflect.store[otherScope] = { name: 'compaction', ctx: { fiber: otherFiber }, value: selfInstance }

  const ownFiber = { name: 'OwnFiber', state: 2, entry: { id: 'dsh-dcp', options: { id: 'dsh-dcp', name: '/x/dsh-dcp' } } }
  const result = scanCompactionProviders(root, ownFiber, selfInstance)
  assert.equal(result.error, null)
  assert.equal(result.mine.length, 1)
  assert.equal(result.mine[0].key, otherScope)
  assert.equal(result.others.length, 0)
  assert.equal(result.official.length, 0)
  assert.equal(result.rootActive, null)
  assert.equal(result.rootHeld, null)
})

test('scanCompactionProviders separates other dsh-dcp instances into siblings', () => {
  const kRoot = Symbol.for('cordis.root')
  const kIsolate = Symbol.for('cordis.isolate')
  const rootScope = Symbol('root')
  const mineScope = Symbol('mine')
  const siblingScope = Symbol('sibling')
  const otherScope = Symbol('other')
  const root = { [kIsolate]: { compaction: rootScope }, reflect: { store: Object.create(null) } }
  root[kRoot] = root

  class DcpEngine {
    static isDcpEngine = true
    constructor(ctx, config) { this.ctx = ctx; this.config = config }
  }
  class OtherEngine {
    constructor(config) { this.config = config }
  }
  const config = { auto: true }
  const selfInstance = new DcpEngine({}, config)
  const siblingInstance = new DcpEngine({}, config)
  const otherInstance = new OtherEngine(config)
  const ownFiber = { name: 'DcpEngine', state: 2, entry: { id: 'dsh-dcp', options: { id: 'dsh-dcp', name: '/x/dsh-dcp' } } }
  const siblingFiber = { name: 'DcpEngine', state: 2, entry: { id: 'dsh-dcp-2', options: { id: 'dsh-dcp-2', name: '/x/dsh-dcp' } } }
  root.reflect.store[mineScope] = { name: 'compaction', ctx: { fiber: ownFiber }, value: selfInstance }
  root.reflect.store[siblingScope] = { name: 'compaction', ctx: { fiber: siblingFiber }, value: siblingInstance }

  const result = scanCompactionProviders(root, ownFiber, selfInstance)
  assert.equal(result.error, null)
  assert.equal(result.mine.length, 1)
  assert.equal(result.mine[0].key, mineScope)
  assert.equal(result.mine[0].isDcp, true)
  assert.equal(result.siblings.length, 1)
  assert.equal(result.siblings[0].key, siblingScope)
  assert.equal(result.siblings[0].isDcp, true)
  assert.equal(result.others.length, 0)
  assert.deepEqual(decidePause(result), { paused: false, reason: null, byEntryId: null })

  const otherFiber = { name: 'ThirdEngine', state: 2, entry: { id: 'third', options: { id: 'third', name: 'third-compactor' } } }
  root.reflect.store[otherScope] = { name: 'compaction', ctx: { fiber: otherFiber }, value: otherInstance }
  const withOther = scanCompactionProviders(root, ownFiber, selfInstance)
  assert.equal(withOther.siblings.length, 1)
  assert.equal(withOther.others.length, 1)
  assert.equal(withOther.others[0].entryId, 'third')
  assert.equal(withOther.others[0].isDcp, false)
})

test('scan/list tolerate a malformed provider entry and report an unavailable store as error', () => {
  const kRoot = Symbol.for('cordis.root')
  const kIsolate = Symbol.for('cordis.isolate')
  const rootScope = Symbol('root')
  const root = { [kIsolate]: { compaction: rootScope }, reflect: { store: Object.create(null) } }
  root[kRoot] = root

  const goodFiber = { name: 'BasicCompactionEngine', state: 2, entry: { id: 'compaction-basic', options: { id: 'compaction-basic', name: OFFICIAL_PACKAGE } } }
  root.reflect.store[rootScope] = { name: 'compaction', ctx: { fiber: goodFiber }, value: { config: { auto: true } } }
  const badKey = Symbol('bad')
  Object.defineProperty(root.reflect.store, badKey, {
    enumerable: true,
    get() { throw new Error('poisoned entry') },
  })

  const { providers, error } = listCompactionProviders(root)
  assert.equal(error, null)
  assert.equal(providers.length, 1)

  const failed = listCompactionProviders({})
  assert.ok(failed.error)
  assert.deepEqual(failed.providers, [])
  const failedScan = scanCompactionProviders({}, null)
  assert.ok(failedScan.error)
  assert.deepEqual(failedScan.mine, [])
  assert.deepEqual(failedScan.official, [])
  assert.deepEqual(failedScan.others, [])
  assert.deepEqual(failedScan.siblings, [])
  assert.equal(failedScan.rootActive, null)
})

// ---- decidePause ----

test('decidePause does not pause for another dsh-dcp instance or an official engine', () => {
  const sibling = provider({ entryId: 'dsh-dcp-2', isDcp: true, impl: implConfig({ auto: true }) })
  const scanSibling = scan({ siblings: [sibling] })
  assert.deepEqual(decidePause(scanSibling), { paused: false, reason: null, byEntryId: null })

  const officialAutoOn = provider({
    entryId: 'preset-official',
    classify: 'official',
    impl: implConfig({ auto: true }),
  })
  const scanOfficial = scan({ official: [officialAutoOn] })
  assert.deepEqual(decidePause(scanOfficial), { paused: false, reason: null, byEntryId: null })
})

test('decidePause does not pause without another active engine', () => {
  assert.deepEqual(decidePause(scan()), { paused: false, reason: null, byEntryId: null })

  const inactive = provider({ entryId: 'third', isActive: false, state: 1, impl: implConfig({ auto: true }) })
  assert.equal(decidePause(scan({ others: [inactive] })).paused, false)

  const officialActive = provider({ entryId: 'compaction-basic', classify: 'official', impl: implConfig({ auto: true }) })
  assert.equal(decidePause(scan({ official: [officialActive] })).paused, false)

  const mineActive = provider({ entryId: 'dsh-dcp', impl: implConfig({ auto: true }) })
  assert.equal(decidePause(scan({ mine: [mineActive] })).paused, false)
})

test('decidePause yields to an active other engine whose auto is not explicitly false', () => {
  const noAuto = provider({ entryId: 'third', impl: implConfig({}) })
  assert.deepEqual(decidePause(scan({ others: [noAuto] })), {
    paused: true,
    reason: 'other-engine',
    byEntryId: 'third',
  })

  const autoOn = provider({ entryId: 'third', impl: implConfig({ auto: true }) })
  assert.deepEqual(decidePause(scan({ others: [autoOn] })), {
    paused: true,
    reason: 'other-engine',
    byEntryId: 'third',
  })

  const autoOff = provider({ entryId: 'third', impl: implConfig({ auto: false }) })
  assert.deepEqual(decidePause(scan({ others: [autoOff] })), { paused: false, reason: null, byEntryId: null })
})

test('decidePause yields conservatively when the other config is unreadable', () => {
  const missingConfig = provider({ entryId: 'third', impl: { value: {} } })
  assert.deepEqual(decidePause(scan({ others: [missingConfig] })), {
    paused: true,
    reason: 'other-engine-unreadable',
    byEntryId: 'third',
  })

  const throwing = provider({
    entryId: 'boom',
    impl: { get value() { throw new Error('nope') } },
  })
  assert.deepEqual(decidePause(scan({ others: [throwing] })), {
    paused: true,
    reason: 'other-engine-unreadable',
    byEntryId: 'boom',
  })

  const nonBoolean = provider({ entryId: 'weird', impl: implConfig({ auto: 'yes' }) })
  assert.deepEqual(decidePause(scan({ others: [nonBoolean] })), {
    paused: true,
    reason: 'other-engine-unreadable',
    byEntryId: 'weird',
  })
})

test('decidePause yields unreadable when the scan itself failed', () => {
  assert.deepEqual(decidePause(scan({ error: 'store unavailable' })), {
    paused: true,
    reason: 'other-engine-unreadable',
    byEntryId: null,
  })
})

test('decidePause prefers unreadable over a readable auto:true other engine', () => {
  const readable = provider({ entryId: 'third', impl: implConfig({ auto: true }) })
  const unreadable = provider({ entryId: 'broken', impl: null })
  assert.deepEqual(decidePause(scan({ others: [readable, unreadable] })), {
    paused: true,
    reason: 'other-engine-unreadable',
    byEntryId: 'broken',
  })
})

// ---- detectReplacementMount ----

test('detectReplacementMount recognizes a dsh-dcp path under the official id', () => {
  const selfUrl = 'file:///Users/me/node_modules/@aiwayds/dsh-dcp/lib/coexist.js'
  const result = detectReplacementMount({
    options: { id: OFFICIAL_ENTRY_ID, name: '/Users/me/node_modules/@aiwayds/dsh-dcp/lib/coexist.js' },
  }, selfUrl)
  assert.deepEqual(result, { replacement: true, pathMatch: true })

  const quoted = detectReplacementMount({
    options: { id: OFFICIAL_ENTRY_ID, name: `'${selfUrl}'` },
  }, selfUrl)
  assert.deepEqual(quoted, { replacement: true, pathMatch: true })
})

test('detectReplacementMount is false for the official package or another id', () => {
  const selfUrl = 'file:///Users/me/dsh-dcp/lib/coexist.js'
  assert.deepEqual(detectReplacementMount({
    options: { id: OFFICIAL_ENTRY_ID, name: OFFICIAL_PACKAGE },
  }, selfUrl), { replacement: false, pathMatch: false })

  assert.deepEqual(detectReplacementMount({
    options: { id: 'other-id', name: '/Users/me/dsh-dcp/lib/index.js' },
  }, selfUrl), { replacement: false, pathMatch: false })

  assert.deepEqual(detectReplacementMount(null, selfUrl), { replacement: false, pathMatch: null })
  assert.deepEqual(detectReplacementMount({ options: { id: OFFICIAL_ENTRY_ID } }, selfUrl), {
    replacement: true,
    pathMatch: null,
  })
})

// ---- decideIsolation ----

test('decideIsolation keeps root behavior only for an unoccupied replacement mount', () => {
  assert.deepEqual(decideIsolation({ scan: scan(), replacement: true }), {
    isolate: false,
    why: 'replacement-mount',
  })

  const occupied = provider({ entryId: 'compaction-basic', classify: 'official', sameScopeAsRoot: true })
  assert.deepEqual(decideIsolation({ scan: scan({ rootHeld: occupied }), replacement: true }), {
    isolate: true,
    why: 'root-occupied',
  })

  assert.deepEqual(decideIsolation({ scan: scan(), replacement: false }), {
    isolate: true,
    why: 'always-isolated',
  })

  assert.deepEqual(decideIsolation({ scan: scan({ error: 'boom' }), replacement: true }), {
    isolate: true,
    why: 'always-isolated',
  })

  const mine = provider({ entryId: 'dsh-dcp', sameScopeAsRoot: true })
  assert.deepEqual(decideIsolation({ scan: scan({ mine: [mine], rootHeld: mine }), replacement: true }), {
    isolate: false,
    why: 'replacement-mount',
  })
})

test('decideIsolation treats pending, loading, failed and unloading root providers as occupied', () => {
  const kRoot = Symbol.for('cordis.root')
  const kIsolate = Symbol.for('cordis.isolate')
  const rootScope = Symbol('root')
  const scanAt = (state) => {
    const root = { [kIsolate]: { compaction: rootScope }, reflect: { store: Object.create(null) } }
    root[kRoot] = root
    const fiber = {
      name: 'ThirdEngine',
      state,
      entry: { id: 'third', options: { id: 'third', name: 'third-compactor' } },
    }
    root.reflect.store[rootScope] = { name: 'compaction', ctx: { fiber }, value: {} }
    return scanCompactionProviders(root, undefined)
  }

  for (const state of [0, 1, 3, 5]) {
    assert.deepEqual(
      decideIsolation({ scan: scanAt(state), replacement: true }),
      { isolate: true, why: 'root-occupied' },
      `state ${state}`,
    )
  }

  assert.deepEqual(
    decideIsolation({ scan: scanAt(4), replacement: true }),
    { isolate: false, why: 'replacement-mount' },
    'state 4 (disposed)',
  )
})

test('scanCompactionProviders sets rootHeld for every non-disposed state', () => {
  const kRoot = Symbol.for('cordis.root')
  const kIsolate = Symbol.for('cordis.isolate')
  const rootScope = Symbol('root')
  const root = { [kIsolate]: { compaction: rootScope }, reflect: { store: Object.create(null) } }
  root[kRoot] = root

  /** @type {Record<number, string | null>} */
  const expected = { 0: 'pending', 1: 'loading', 2: 'active', 3: 'failed', 4: null, 5: 'unloading' }
  for (const [stateKey, name] of Object.entries(expected)) {
    const state = Number(stateKey)
    const fiber = {
      name: 'Engine',
      state,
      entry: { id: 'compaction-basic', options: { id: 'compaction-basic', name: OFFICIAL_PACKAGE } },
    }
    root.reflect.store = Object.create(null)
    root.reflect.store[rootScope] = { name: 'compaction', ctx: { fiber }, value: {} }
    const result = scanCompactionProviders(root, undefined)
    assert.equal(result.rootHeld === null ? null : result.rootHeld.entryId, name === null ? null : 'compaction-basic', `state ${state}`)
    assert.equal(result.rootActive === null ? null : result.rootActive.entryId, state === 2 ? 'compaction-basic' : null, `state ${state} active`)
  }
})

// ---- officialAutoState ----

test('officialAutoState reports absent/on/off/unknown and loading', () => {
  assert.deepEqual(officialAutoState(scan()), { state: 'absent', loading: false })

  const loadingOfficial = provider({
    classify: 'official',
    state: 1,
    isActive: false,
    isTransitioning: true,
    impl: implConfig({ auto: true }),
  })
  assert.deepEqual(officialAutoState(scan({ official: [loadingOfficial] })), {
    state: 'absent',
    loading: true,
  })

  const activeOff = provider({ classify: 'official', impl: implConfig({ auto: false }) })
  assert.deepEqual(officialAutoState(scan({ official: [activeOff] })), { state: 'off', loading: false })

  const activeOn = provider({ classify: 'official', impl: implConfig({ auto: true }) })
  assert.deepEqual(officialAutoState(scan({ official: [activeOn] })), { state: 'on', loading: false })

  const activeUnset = provider({ classify: 'official', impl: implConfig({}) })
  assert.deepEqual(officialAutoState(scan({ official: [activeUnset] })), { state: 'on', loading: false })

  const unreadable = provider({ classify: 'official', impl: null })
  assert.deepEqual(officialAutoState(scan({ official: [unreadable] })), { state: 'unknown', loading: false })

  assert.deepEqual(officialAutoState(scan({ error: 'boom' })), { state: 'unknown', loading: false })

  const mixed = scan({ official: [loadingOfficial, activeOff] })
  assert.deepEqual(officialAutoState(mixed), { state: 'off', loading: true })

  const activeUnsetAgain = provider({ classify: 'official', impl: implConfig({}) })
  assert.deepEqual(officialAutoState(scan({ official: [activeOff, activeUnsetAgain] })), {
    state: 'on',
    loading: false,
  })
  assert.deepEqual(officialAutoState(scan({ official: [activeOff, provider({ classify: 'official', impl: implConfig({ auto: false }) })] })), {
    state: 'off',
    loading: false,
  })
  assert.deepEqual(officialAutoState(scan({ official: [activeOff, provider({ classify: 'official', impl: null })] })), {
    state: 'unknown',
    loading: false,
  })
  assert.deepEqual(officialAutoState(scan({ official: [activeOn, provider({ classify: 'official', impl: null })] })), {
    state: 'on',
    loading: false,
  })
})

// ---- decideCompactMissing ----

test('decideCompactMissing ignores the replacement flag and judges by facts alone', () => {
  assert.deepEqual(decideCompactMissing({
    replacement: true,
    official: 'active',
    rootActive: true,
    commandCompact: 'enabled',
  }), { warn: false, defer: false, why: 'official-active' })

  assert.deepEqual(decideCompactMissing({
    replacement: true,
    official: 'loading',
    rootActive: false,
    commandCompact: 'enabled',
  }), { warn: false, defer: true, why: 'loading' })

  assert.deepEqual(decideCompactMissing({
    replacement: true,
    official: 'disabled',
    rootActive: false,
    commandCompact: 'enabled',
  }), { warn: true, defer: false, why: 'official-disabled' })
})

test('decideCompactMissing warns when the official engine is unusable and /compact is enabled', () => {
  for (const replacement of [false, true]) {
    for (const official of /** @type {Array<'disabled' | 'absent' | 'error'>} */ (['disabled', 'absent', 'error'])) {
      assert.deepEqual(decideCompactMissing({
        replacement,
        official,
        rootActive: false,
        commandCompact: 'enabled',
      }), { warn: true, defer: false, why: `official-${official}` }, `${official} replacement=${replacement}`)
    }
  }
})

test('decideCompactMissing warns when the official engine is unusable and /compact is enabled', () => {
  /** @type {Array<'disabled' | 'absent' | 'error'>} */
  const unusable = ['disabled', 'absent', 'error']
  for (const official of unusable) {
    assert.deepEqual(decideCompactMissing({
      replacement: false,
      official,
      rootActive: false,
      commandCompact: 'enabled',
    }), { warn: true, defer: false, why: `official-${official}` })
  }
})

test('decideCompactMissing stays quiet when root is active, command is off, or loading', () => {
  assert.equal(decideCompactMissing({
    replacement: false,
    official: 'disabled',
    rootActive: true,
    commandCompact: 'enabled',
  }).warn, false)

  assert.equal(decideCompactMissing({
    replacement: false,
    official: 'disabled',
    rootActive: false,
    commandCompact: 'disabled',
  }).warn, false)

  assert.equal(decideCompactMissing({
    replacement: false,
    official: 'disabled',
    rootActive: false,
    commandCompact: 'absent',
  }).warn, false)

  assert.deepEqual(decideCompactMissing({
    replacement: false,
    official: 'loading',
    rootActive: false,
    commandCompact: 'enabled',
  }), { warn: false, defer: true, why: 'loading' })

  assert.deepEqual(decideCompactMissing({
    replacement: false,
    official: 'active',
    rootActive: true,
    commandCompact: 'loading',
  }), { warn: false, defer: true, why: 'loading' })

  assert.deepEqual(decideCompactMissing({
    replacement: false,
    official: 'active',
    rootActive: true,
    commandCompact: 'enabled',
  }), { warn: false, defer: false, why: 'official-active' })
})

// ---- buildStatusSnapshot ----

test('buildStatusSnapshot reports the isolated/on/official baseline', () => {
  const officialActive = provider({ entryId: 'compaction-basic', classify: 'official', sameScopeAsRoot: true, impl: implConfig({ auto: true }) })
  const snapshot = buildStatusSnapshot({
    scan: scan({ official: [officialActive], rootActive: officialActive }),
    isolate: true,
    replacement: false,
  })
  assert.deepEqual(snapshot, {
    isolated: true,
    replacementMount: false,
    auto: 'on',
    pauseReason: null,
    officialAuto: 'on',
    compactEngine: 'official',
  })
})

test('buildStatusSnapshot reports paused/manual/compactEngine variants', () => {
  const third = provider({ entryId: 'third', impl: implConfig({ auto: true }) })
  const paused = buildStatusSnapshot({
    scan: scan({ others: [third], rootActive: third }),
    isolate: true,
    replacement: false,
  })
  assert.equal(paused.auto, 'paused')
  assert.equal(paused.pauseReason, 'other-engine')
  assert.equal(paused.officialAuto, 'absent')
  assert.equal(paused.compactEngine, 'other')

  const manual = buildStatusSnapshot({
    scan: scan({ others: [third] }),
    isolate: false,
    replacement: true,
    mode: 'manual',
  })
  assert.equal(manual.auto, 'off')
  assert.equal(manual.pauseReason, 'manual')
  assert.equal(manual.isolated, false)
  assert.equal(manual.replacementMount, true)
  assert.equal(manual.compactEngine, 'none')

  const mine = provider({ entryId: 'dsh-dcp', sameScopeAsRoot: true })
  const mineSnapshot = buildStatusSnapshot({
    scan: scan({ mine: [mine], rootActive: mine }),
    isolate: false,
    replacement: true,
  })
  assert.equal(mineSnapshot.compactEngine, 'mine')

  const unreadable = provider({ entryId: 'broken', impl: null })
  const pausedUnreadable = buildStatusSnapshot({
    scan: scan({ others: [unreadable] }),
    isolate: true,
    replacement: false,
  })
  assert.equal(pausedUnreadable.auto, 'paused')
  assert.equal(pausedUnreadable.pauseReason, 'other-engine-unreadable')

  const failed = buildStatusSnapshot({
    scan: scan({ error: 'store unavailable' }),
    isolate: true,
    replacement: false,
  })
  assert.equal(failed.auto, 'paused')
  assert.equal(failed.pauseReason, 'other-engine-unreadable')
  assert.equal(failed.officialAuto, 'unknown')
})

test('buildStatusSnapshot reports official compactEngine for active preset-scoped official providers', () => {
  const presetOfficialOn = provider({
    entryId: 'compaction-basic',
    classify: 'official',
    sameScopeAsRoot: false,
    isActive: true,
    impl: implConfig({ auto: true }),
  })
  const onSnapshot = buildStatusSnapshot({
    scan: scan({ official: [presetOfficialOn], rootActive: null }),
    isolate: true,
    replacement: false,
  })
  assert.deepEqual(onSnapshot, {
    isolated: true,
    replacementMount: false,
    auto: 'on',
    pauseReason: null,
    officialAuto: 'on',
    compactEngine: 'official',
  })

  const presetOfficialOff = provider({
    entryId: 'compaction-basic',
    classify: 'official',
    sameScopeAsRoot: false,
    isActive: true,
    impl: implConfig({ auto: false }),
  })
  const offSnapshot = buildStatusSnapshot({
    scan: scan({ official: [presetOfficialOff], rootActive: null }),
    isolate: true,
    replacement: false,
  })
  assert.deepEqual(offSnapshot, {
    isolated: true,
    replacementMount: false,
    auto: 'on',
    pauseReason: null,
    officialAuto: 'off',
    compactEngine: 'official',
  })
})

test('buildStatusSnapshot keeps compactEngine none for non-active preset official providers or scan errors', () => {
  for (const state of [0, 1, 3, 4, 5]) {
    const inactive = provider({
      entryId: 'compaction-basic',
      classify: 'official',
      sameScopeAsRoot: false,
      state,
      isActive: false,
      isTransitioning: state === 0 || state === 1 || state === 5,
      impl: implConfig({ auto: true }),
    })
    const snapshot = buildStatusSnapshot({
      scan: scan({ official: [inactive], rootActive: null }),
      isolate: true,
      replacement: false,
    })
    assert.equal(snapshot.compactEngine, 'none', `state=${state}`)
  }

  const presetActive = provider({
    entryId: 'compaction-basic',
    classify: 'official',
    sameScopeAsRoot: false,
    isActive: true,
    impl: implConfig({ auto: true }),
  })
  const errorSnapshot = buildStatusSnapshot({
    scan: scan({ official: [presetActive], rootActive: null, error: 'store unavailable' }),
    isolate: true,
    replacement: false,
  })
  assert.equal(errorSnapshot.compactEngine, 'none')
})

test('buildStatusSnapshot prefers root-scoped mine or other over preset-scoped official providers', () => {
  const presetOfficial = provider({
    entryId: 'compaction-basic',
    classify: 'official',
    sameScopeAsRoot: false,
    isActive: true,
    impl: implConfig({ auto: true }),
  })
  const mine = provider({ entryId: 'dsh-dcp', sameScopeAsRoot: true, isActive: true })
  assert.equal(
    buildStatusSnapshot({
      scan: scan({ mine: [mine], official: [presetOfficial], rootActive: mine }),
      isolate: false,
      replacement: true,
    }).compactEngine,
    'mine',
  )

  const third = provider({ entryId: 'third', sameScopeAsRoot: true, isActive: true, impl: implConfig({ auto: true }) })
  assert.equal(
    buildStatusSnapshot({
      scan: scan({ others: [third], official: [presetOfficial], rootActive: third }),
      isolate: true,
      replacement: false,
    }).compactEngine,
    'other',
  )
})

test('scanCompactionProviders + buildStatusSnapshot handle DSH 0.4 Web/Desktop preset layout', () => {
  const kRoot = Symbol.for('cordis.root')
  const kIsolate = Symbol.for('cordis.isolate')
  const rootScope = Symbol('root')
  const dcpScope = Symbol('dsh-dcp')
  const standardPresetScope = Symbol('preset-standard')
  const ptcPresetScope = Symbol('preset-ptc')
  const root = { [kIsolate]: { compaction: rootScope }, reflect: { store: Object.create(null) } }
  root[kRoot] = root

  const ownFiber = { name: 'DcpEngine', state: 2, entry: { id: 'dsh-dcp', options: { id: 'dsh-dcp', name: '@aiwayds/dsh-dcp' } } }
  const standardFiber = { name: 'BasicCompactionEngine', state: 2, entry: { id: 'compaction-basic', options: { id: 'compaction-basic', name: OFFICIAL_PACKAGE } } }
  const ptcFiber = { name: 'BasicCompactionEngine', state: 2, entry: { id: 'compaction-basic', options: { id: 'compaction-basic', name: OFFICIAL_PACKAGE } } }

  root.reflect.store[dcpScope] = { name: 'compaction', ctx: { fiber: ownFiber }, value: { config: { auto: true } } }
  root.reflect.store[standardPresetScope] = { name: 'compaction', ctx: { fiber: standardFiber }, value: { config: { auto: true } } }
  root.reflect.store[ptcPresetScope] = { name: 'compaction', ctx: { fiber: ptcFiber }, value: { config: { auto: true } } }

  const result = scanCompactionProviders(root, ownFiber)
  assert.equal(result.error, null)
  assert.equal(result.rootActive, null)
  assert.equal(result.official.length, 2)
  assert.equal(result.mine.length, 1)

  const snapshot = buildStatusSnapshot({ scan: result, isolate: true, replacement: false })
  assert.deepEqual(snapshot, {
    isolated: true,
    replacementMount: false,
    auto: 'on',
    pauseReason: null,
    officialAuto: 'on',
    compactEngine: 'official',
  })
})

test('buildStatusSnapshot never leaks raw paths, fiber refs or entry names', () => {
  const third = provider({
    entryId: 'third',
    entryName: '/secret/path/node_modules/third/index.js',
    impl: implConfig({ auto: true }),
  })
  const snapshot = buildStatusSnapshot({
    scan: scan({ others: [third] }),
    isolate: true,
    replacement: false,
  })
  const serialized = JSON.stringify(snapshot)
  assert.ok(!serialized.includes('/secret/path'))
  assert.ok(!serialized.includes('third/index.js'))
  assert.equal(snapshot.pauseReason, 'other-engine')
})

// ---- loader entries / coexistence facts ----

/** Build a synthetic loader plugin entry. */
function loaderEntry(overrides = {}) {
  return {
    id: 'plugin',
    options: { id: 'plugin', name: 'some-plugin' },
    disabled: false,
    ctx: { fiber: { state: 2 } },
    ...overrides,
  }
}

function officialLoaderEntry(overrides = {}) {
  return loaderEntry({
    id: OFFICIAL_ENTRY_ID,
    options: { id: OFFICIAL_ENTRY_ID, name: OFFICIAL_PACKAGE },
    ...overrides,
  })
}

function commandCompactLoaderEntry(overrides = {}) {
  return loaderEntry({
    id: 'command-compact',
    options: { id: 'command-compact', name: COMMAND_COMPACT_PACKAGE },
    ...overrides,
  })
}

test('listLoaderEntries accepts arrays and iterables from the root loader', () => {
  const kRoot = Symbol.for('cordis.root')
  const root = { loader: { entries: () => ['a', 'b'] } }
  root[kRoot] = root
  const child = { [kRoot]: root }
  assert.deepEqual(listLoaderEntries(root), { entries: ['a', 'b'], error: null })
  assert.deepEqual(listLoaderEntries(child), { entries: ['a', 'b'], error: null })

  const generator = listLoaderEntries({
    loader: {
      * entries() {
        yield 'a'
        yield 'b'
      },
    },
  })
  assert.deepEqual(generator, { entries: ['a', 'b'], error: null })

  const set = listLoaderEntries({ loader: { entries: () => new Set(['a', 'b']) } })
  assert.deepEqual(set, { entries: ['a', 'b'], error: null })

  const lazyThrowing = listLoaderEntries({
    loader: {
      * entries() {
        yield 'a'
        throw new Error('midway boom')
      },
    },
  })
  assert.deepEqual(lazyThrowing.entries, null)
  assert.match(String(lazyThrowing.error), /midway boom/)
})

test('listLoaderEntries reports loader failures without throwing', () => {
  const noLoader = listLoaderEntries({})
  assert.deepEqual(noLoader.entries, null)
  assert.match(String(noLoader.error), /loader/)

  const nonIterable = listLoaderEntries({ loader: { entries: () => ({}) } })
  assert.deepEqual(nonIterable.entries, null)
  assert.ok(nonIterable.error)

  const throwing = listLoaderEntries({ loader: { entries: () => { throw new Error('loader boom') } } })
  assert.deepEqual(throwing.entries, null)
  assert.match(String(throwing.error), /loader boom/)

  const hostile = listLoaderEntries({ get loader() { throw new Error('getter boom') } })
  assert.deepEqual(hostile.entries, null)
  assert.match(String(hostile.error), /getter boom/)
  assert.deepEqual(listLoaderEntries(null), { entries: null, error: 'plugin loader unavailable' })
})

test('classifyLoaderEntry classifies official, command-compact, other and unknown entries', () => {
  assert.equal(classifyLoaderEntry(officialLoaderEntry()), 'official')
  assert.equal(classifyLoaderEntry(officialLoaderEntry({
    options: { id: OFFICIAL_ENTRY_ID, name: `${OFFICIAL_PACKAGE}@0.3.0` },
  })), 'official')
  assert.equal(classifyLoaderEntry(officialLoaderEntry({
    options: { id: OFFICIAL_ENTRY_ID, name: '/x/node_modules/@deepseek-ai/dsh-compaction-basic/lib/index.js' },
  })), 'official')
  assert.equal(classifyLoaderEntry(officialLoaderEntry({
    options: { id: OFFICIAL_ENTRY_ID, name: 'C:\\x\\node_modules\\@deepseek-ai\\dsh-compaction-basic\\lib\\index.js' },
  })), 'official')

  assert.equal(classifyLoaderEntry(commandCompactLoaderEntry()), 'command-compact')
  assert.equal(classifyLoaderEntry(commandCompactLoaderEntry({
    options: { id: 'command-compact', name: `${COMMAND_COMPACT_PACKAGE}@0.3.0` },
  })), 'command-compact')
  assert.equal(classifyLoaderEntry(commandCompactLoaderEntry({
    options: { id: 'command-compact', name: '/x/node_modules/@deepseek-ai/dsh-command-compact/lib/index.js' },
  })), 'command-compact')

  assert.equal(classifyLoaderEntry(loaderEntry()), 'other')
  assert.equal(classifyLoaderEntry(loaderEntry({
    options: { id: 'dsh-dcp', name: '/x/node_modules/@aiwayds/dsh-dcp/lib/index.js' },
  })), 'other')

  assert.equal(classifyLoaderEntry(loaderEntry({ options: {} })), 'unknown')
  assert.equal(classifyLoaderEntry({}), 'unknown')
  assert.equal(classifyLoaderEntry(null), 'unknown')
  assert.equal(classifyLoaderEntry(loaderEntry({ options: { name: '' } })), 'unknown')
  assert.equal(classifyLoaderEntry({ get options() { throw new Error('boom') } }), 'unknown')
})

test('buildCoexistFacts reports the normal installed coexistence state', () => {
  const officialActive = provider({
    entryId: OFFICIAL_ENTRY_ID,
    classify: 'official',
    sameScopeAsRoot: true,
    impl: implConfig({ auto: false }),
  })
  const facts = buildCoexistFacts({
    scan: scan({ official: [officialActive], rootActive: officialActive, rootHeld: officialActive }),
    entries: { entries: [officialLoaderEntry(), commandCompactLoaderEntry()], error: null },
  })
  assert.deepEqual(facts, {
    official: 'active',
    officialAuto: 'off',
    rootHeld: true,
    commandCompact: 'enabled',
  })
})

test('buildCoexistFacts reports a disabled, absent or failed official entry from the loader', () => {
  const disabled = buildCoexistFacts({
    scan: scan(),
    entries: { entries: [officialLoaderEntry({ disabled: true }), commandCompactLoaderEntry()], error: null },
  })
  assert.deepEqual(disabled, {
    official: 'disabled',
    officialAuto: 'absent',
    rootHeld: false,
    commandCompact: 'enabled',
  })

  const parentDisabled = buildCoexistFacts({
    scan: scan(),
    entries: {
      entries: [officialLoaderEntry({ disabled: undefined, parent: { disabled: true } }), commandCompactLoaderEntry()],
      error: null,
    },
  })
  assert.equal(parentDisabled.official, 'disabled')

  const absent = buildCoexistFacts({
    scan: scan(),
    entries: { entries: [commandCompactLoaderEntry()], error: null },
  })
  assert.deepEqual(absent, {
    official: 'absent',
    officialAuto: 'absent',
    rootHeld: false,
    commandCompact: 'enabled',
  })

  const failed = buildCoexistFacts({
    scan: scan(),
    entries: { entries: [officialLoaderEntry({ ctx: { fiber: { state: 3 } } }), commandCompactLoaderEntry()], error: null },
  })
  assert.deepEqual(failed, {
    official: 'error',
    officialAuto: 'absent',
    rootHeld: false,
    commandCompact: 'enabled',
  })

  const fiberOnEntry = buildCoexistFacts({
    scan: scan(),
    entries: { entries: [officialLoaderEntry({ ctx: undefined, fiber: { state: 3 } }), commandCompactLoaderEntry()], error: null },
  })
  assert.equal(fiberOnEntry.official, 'error')

  const enabledNotYetActive = buildCoexistFacts({
    scan: scan(),
    entries: { entries: [officialLoaderEntry({ ctx: { fiber: { state: 1 } } }), commandCompactLoaderEntry()], error: null },
  })
  assert.equal(enabledNotYetActive.official, 'loading')
})

test('buildCoexistFacts prefers entry.fiber.state over entry.ctx.fiber.state and honors disabled getter', () => {
  const realShape = buildCoexistFacts({
    scan: scan(),
    entries: {
      entries: [
        officialLoaderEntry({ fiber: { state: 3 }, ctx: { fiber: { state: 2 } } }),
        commandCompactLoaderEntry(),
      ],
      error: null,
    },
  })
  assert.equal(realShape.official, 'error')

  const failedWithOpenCtx = buildCoexistFacts({
    scan: scan(),
    entries: {
      entries: [
        officialLoaderEntry({ fiber: { state: 2 }, ctx: { fiber: { state: 3 } } }),
        commandCompactLoaderEntry(),
      ],
      error: null,
    },
  })
  assert.equal(failedWithOpenCtx.official, 'loading')

  const getterDisabled = buildCoexistFacts({
    scan: scan(),
    entries: {
      entries: [
        officialLoaderEntry({ disabled: true, options: { id: OFFICIAL_ENTRY_ID, name: OFFICIAL_PACKAGE, disabled: false } }),
        commandCompactLoaderEntry(),
      ],
      error: null,
    },
  })
  assert.equal(getterDisabled.official, 'disabled')

  const getterEnabled = buildCoexistFacts({
    scan: scan(),
    entries: {
      entries: [
        officialLoaderEntry({ disabled: false, options: { id: OFFICIAL_ENTRY_ID, name: OFFICIAL_PACKAGE, disabled: true } }),
        commandCompactLoaderEntry(),
      ],
      error: null,
    },
  })
  assert.equal(getterEnabled.official, 'loading')
})

test('buildCoexistFacts prefers the provider store over loader entries', () => {
  const presetOfficial = provider({
    entryId: 'preset-official',
    classify: 'official',
    impl: implConfig({ auto: true }),
  })
  // Store has an ACTIVE official engine, loader lists no official entry at all.
  const facts = buildCoexistFacts({
    scan: scan({ official: [presetOfficial] }),
    entries: { entries: [], error: null },
  })
  assert.deepEqual(facts, {
    official: 'active',
    officialAuto: 'on',
    rootHeld: false,
    commandCompact: 'absent',
  })

  // Store shows the official engine still loading.
  const loadingOfficial = provider({
    classify: 'official',
    state: 1,
    isActive: false,
    isTransitioning: true,
    sameScopeAsRoot: true,
    impl: implConfig({ auto: false }),
  })
  const loading = buildCoexistFacts({
    scan: scan({ official: [loadingOfficial], rootHeld: loadingOfficial }),
    entries: { entries: [officialLoaderEntry({ ctx: { fiber: { state: 1 } } }), commandCompactLoaderEntry()], error: null },
  })
  assert.deepEqual(loading, {
    official: 'loading',
    officialAuto: 'loading',
    rootHeld: true,
    commandCompact: 'enabled',
  })
})

test('buildCoexistFacts reports unknown when the loader or scan is unavailable', () => {
  const unavailable = buildCoexistFacts({
    scan: scan(),
    entries: { entries: null, error: 'plugin loader unavailable' },
  })
  assert.deepEqual(unavailable, {
    official: 'unknown',
    officialAuto: 'absent',
    rootHeld: false,
    commandCompact: 'unknown',
  })

  const officialFromStore = provider({ classify: 'official', impl: implConfig({ auto: true }) })
  const storeOnly = buildCoexistFacts({
    scan: scan({ official: [officialFromStore], rootActive: officialFromStore, rootHeld: officialFromStore }),
    entries: { entries: null, error: 'plugin loader unavailable' },
  })
  assert.deepEqual(storeOnly, {
    official: 'active',
    officialAuto: 'on',
    rootHeld: true,
    commandCompact: 'unknown',
  })

  const scanFailed = buildCoexistFacts({
    scan: scan({ error: 'store unavailable' }),
    entries: { entries: [commandCompactLoaderEntry()], error: null },
  })
  assert.deepEqual(scanFailed, {
    official: 'unknown',
    officialAuto: 'unknown',
    rootHeld: false,
    commandCompact: 'enabled',
  })

  assert.deepEqual(buildCoexistFacts(), {
    official: 'unknown',
    officialAuto: 'unknown',
    rootHeld: false,
    commandCompact: 'unknown',
  })
  assert.deepEqual(buildCoexistFacts({ scan: null, entries: [] }), {
    official: 'unknown',
    officialAuto: 'unknown',
    rootHeld: false,
    commandCompact: 'absent',
  })
})

test('buildCoexistFacts reports command-compact absent, disabled or enabled', () => {
  const absent = buildCoexistFacts({
    scan: scan(),
    entries: { entries: [officialLoaderEntry()], error: null },
  })
  assert.equal(absent.commandCompact, 'absent')

  const disabled = buildCoexistFacts({
    scan: scan(),
    entries: {
      entries: [officialLoaderEntry(), commandCompactLoaderEntry({ disabled: undefined, options: { id: 'command-compact', name: COMMAND_COMPACT_PACKAGE, disabled: true } })],
      error: null,
    },
  })
  assert.equal(disabled.commandCompact, 'disabled')

  const enabled = buildCoexistFacts({
    scan: scan(),
    entries: { entries: [officialLoaderEntry(), commandCompactLoaderEntry()], error: null },
  })
  assert.equal(enabled.commandCompact, 'enabled')
})

test('buildCoexistFacts treats a loading root provider as rootHeld', () => {
  const loadingRoot = provider({
    entryId: 'third',
    state: 1,
    isActive: false,
    isTransitioning: true,
    sameScopeAsRoot: true,
    impl: implConfig({ auto: true }),
  })
  const facts = buildCoexistFacts({
    scan: scan({ otherRoot: loadingRoot, rootHeld: loadingRoot }),
    entries: { entries: [officialLoaderEntry({ disabled: true }), commandCompactLoaderEntry()], error: null },
  })
  assert.equal(facts.rootHeld, true)
})

test('decideCompactMissing stays quiet and never defers on unknown facts', () => {
  /** @type {{ replacement: boolean, official: 'disabled', rootActive: boolean, commandCompact: 'enabled' }} */
  const base = { replacement: false, official: 'disabled', rootActive: false, commandCompact: 'enabled' }
  assert.deepEqual(decideCompactMissing({ ...base, official: 'unknown' }), {
    warn: false,
    defer: false,
    why: 'unknown',
  })
  assert.deepEqual(decideCompactMissing({ ...base, commandCompact: 'unknown' }), {
    warn: false,
    defer: false,
    why: 'unknown',
  })
  assert.deepEqual(decideCompactMissing({ ...base, official: 'unknown', replacement: true }), {
    warn: false,
    defer: false,
    why: 'unknown',
  })
  assert.deepEqual(decideCompactMissing({ ...base, official: 'loading', commandCompact: 'unknown' }), {
    warn: false,
    defer: false,
    why: 'unknown',
  })
})

test('decideOfficialAutoNotice covers replacement, own-auto, paused, loading and on', () => {
  /** @type {{ officialAuto: 'on', ownAuto: boolean, paused: boolean, replacement: boolean }} */
  const base = { officialAuto: 'on', ownAuto: true, paused: false, replacement: false }
  assert.deepEqual(decideOfficialAutoNotice({ ...base, replacement: true }), {
    warn: false,
    defer: false,
    why: 'replacement-mount',
  })
  assert.deepEqual(decideOfficialAutoNotice({ ...base, ownAuto: false }), {
    warn: false,
    defer: false,
    why: 'own-auto-off',
  })
  assert.deepEqual(decideOfficialAutoNotice({ ...base, paused: true }), {
    warn: false,
    defer: false,
    why: 'paused',
  })
  assert.deepEqual(decideOfficialAutoNotice({ ...base, officialAuto: 'loading' }), {
    warn: false,
    defer: true,
    why: 'loading',
  })
  assert.deepEqual(decideOfficialAutoNotice(base), {
    warn: true,
    defer: false,
    why: 'official-auto-on',
  })

  for (const officialAuto of /** @type {const} */ (['off', 'unknown', 'absent'])) {
    assert.deepEqual(decideOfficialAutoNotice({ ...base, officialAuto }), {
      warn: false,
      defer: false,
      why: 'ok',
    }, officialAuto)
  }

  // Earlier gates win over loading (no defer when our own auto is off or replaced).
  assert.deepEqual(decideOfficialAutoNotice({ ...base, officialAuto: 'loading', ownAuto: false }), {
    warn: false,
    defer: false,
    why: 'own-auto-off',
  })
  assert.deepEqual(decideOfficialAutoNotice({ ...base, officialAuto: 'loading', replacement: true }), {
    warn: false,
    defer: false,
    why: 'replacement-mount',
  })
})
