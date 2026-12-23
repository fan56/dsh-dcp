import { test } from 'node:test'
import assert from 'node:assert/strict'
import { DcpEngine } from '../lib/index.js'
import { scanCompactionProviders, OFFICIAL_PACKAGE } from '../lib/coexist.js'
import { createMockCtx, createSiblingCtx } from './helpers/mock-ctx.js'

const kIsolate = Symbol.for('cordis.isolate')

/** Engine's registration context (protected on Service's type). */
const ctxOf = (engine) => /** @type {any} */ (engine).ctx

const dcpEntry = {
  id: 'dsh-dcp',
  options: { id: 'dsh-dcp', name: '/x/node_modules/@aiwayds/dsh-dcp/lib/index.js' },
}

const replacementEntry = {
  id: 'compaction-basic',
  options: { id: 'compaction-basic', name: '/x/node_modules/@aiwayds/dsh-dcp/lib/index.js' },
}

/** Context whose fiber is the DcpEngine entry under test. */
function engineCtx(entry, options = {}) {
  return createMockCtx({
    ...options,
    fiber: { state: 2, name: 'DcpEngine', entry },
  })
}

/**
 * Seed an ACTIVE compaction provider in the root scope, owned by a different
 * fiber (the mock's provide always uses the root ctx's own fiber, so rewrite
 * the store record's ctx to a separate fiber).
 */
function seedRootProvider(ctx, value, entryId, entryName, state = 2) {
  const dispose = ctx.reflect.provide('compaction', value)
  const rootKey = ctx[kIsolate].compaction
  const fiber = {
    name: 'OtherEngine',
    state,
    entry: { id: entryId, options: { id: entryId, name: entryName } },
  }
  ctx.reflect.store[rootKey] = { name: 'compaction', ctx: { fiber }, value }
  return { dispose, rootKey }
}

test('default insert mount registers compaction in an isolated scope', () => {
  const ctx = engineCtx(dcpEntry)
  const engine = new DcpEngine(ctx, {})
  assert.equal(ctx.get('compaction'), undefined, 'root compaction scope stays free')
  assert.notEqual(ctxOf(engine), ctx, 'engine holds an isolated scope')
  assert.equal(ctxOf(engine).get('compaction'), engine)

  const scan = scanCompactionProviders(ctx, ctx.fiber, engine)
  assert.equal(scan.error, null)
  assert.equal(scan.mine.length, 1)
  assert.equal(scan.mine[0].entryId, 'dsh-dcp')
  assert.equal(scan.official.length, 0)
  assert.equal(scan.others.length, 0)
  assert.equal(scan.rootHeld, null)
  assert.deepEqual(ctx.__warnings, [])
})

test('an official provider already on the root stays rootHeld while dsh-dcp isolates', () => {
  const ctx = engineCtx(dcpEntry)
  const official = { config: { auto: true } }
  const { dispose } = seedRootProvider(ctx, official, 'compaction-basic', OFFICIAL_PACKAGE)
  const engine = new DcpEngine(ctx, {})
  assert.equal(ctx.get('compaction'), official, 'official engine keeps the root scope')
  assert.notEqual(ctxOf(engine), ctx)
  assert.notEqual(ctx.get('compaction'), engine)

  const scan = scanCompactionProviders(ctx, ctx.fiber, engine)
  assert.equal(scan.error, null)
  assert.equal(scan.rootHeld?.entryId, 'compaction-basic')
  assert.equal(scan.rootHeld?.classify, 'official')
  assert.equal(scan.rootActive, scan.rootHeld)
  assert.equal(scan.mine.length, 1)
  assert.equal(scan.official.length, 1)
  dispose()
})

test('a replacement mount with a free root registers on the root and warns', () => {
  const ctx = engineCtx(replacementEntry)
  const engine = new DcpEngine(ctx, {})
  assert.equal(ctxOf(engine), ctx, 'replacement mount keeps the entry ctx')
  assert.equal(ctx.get('compaction'), engine)

  const scan = scanCompactionProviders(ctx, ctx.fiber, engine)
  assert.equal(scan.error, null)
  assert.equal(scan.mine.length, 1)
  assert.equal(scan.mine[0].sameScopeAsRoot, true)
  assert.equal(scan.rootHeld, scan.mine[0])
  assert.equal(scan.others.length, 0)

  assert.equal(ctx.__warnings.length, 1)
  const warning = ctx.__warnings[0]
  assert.match(warning, /replacement mount/i)
  assert.ok(warning.includes('@deepseek-ai/dsh-compaction-basic'))
  assert.ok(warning.includes('auto: false'))
  assert.ok(warning.includes('- insert:'))
  assert.ok(warning.includes('dsh-dcp'))
})

test('a replacement mount isolates when the root is held by another active engine', () => {
  const ctx = engineCtx(replacementEntry)
  const other = { config: { auto: true } }
  const { dispose } = seedRootProvider(ctx, other, 'third', 'third-compactor')
  const engine = new DcpEngine(ctx, {})
  assert.notEqual(ctxOf(engine), ctx, 'isolated away from the occupied root')
  assert.equal(ctx.get('compaction'), other, 'other engine keeps the root scope')
  assert.equal(ctxOf(engine).get('compaction'), engine)
  assert.equal(ctx.__warnings.length, 1)
  const warning = ctx.__warnings[0]
  assert.match(warning, /isolated scope/)
  assert.match(warning, /\/compact goes to that root engine/)
  assert.ok(warning.includes('@deepseek-ai/dsh-compaction-basic'))
  assert.ok(warning.includes('- insert:'))
  assert.ok(warning.includes('dsh-dcp'))

  const scan = scanCompactionProviders(ctx, ctx.fiber, engine)
  assert.equal(scan.rootHeld?.entryId, 'third')
  assert.equal(scan.others.length, 1)
  assert.equal(scan.mine.length, 1)
  dispose()
})

test('a missing reflect store isolates instead of throwing', () => {
  const ctx = engineCtx(dcpEntry)
  ctx.reflect.store = undefined
  const engine = new DcpEngine(ctx, {})
  assert.notEqual(ctxOf(engine), ctx)
  assert.equal(ctx.get('compaction'), undefined)
  assert.equal(ctxOf(engine).get('compaction'), engine)
})

test('a ctx without isolate falls back to root registration and warns', () => {
  const ctx = engineCtx(dcpEntry)
  ctx.isolate = undefined
  const engine = new DcpEngine(ctx, {})
  assert.equal(ctxOf(engine), ctx)
  assert.equal(ctx.get('compaction'), engine)
  assert.equal(ctx.__warnings.length, 1)
  assert.match(ctx.__warnings[0], /no ctx\.isolate\(\)/)
  assert.match(ctx.__warnings[0], /root compaction scope/)
})

test('two dsh-dcp engines on one root see each other as siblings and neither pauses', () => {
  const root = engineCtx(dcpEntry)
  const first = new DcpEngine(root, {})
  const secondCtx = createSiblingCtx(root, {
    id: 'dsh-dcp-2',
    name: '/x/node_modules/@aiwayds/dsh-dcp/lib/index.js',
    state: 2,
  })
  const second = new DcpEngine(secondCtx, {})

  function scanOf(engine) {
    let proto = Object.getPrototypeOf(engine)
    while (proto) {
      const key = Object.getOwnPropertySymbols(proto).find((symbol) => symbol.description === 'dsh-dcp.scanProviders')
      if (key) return engine[key]()
      proto = Object.getPrototypeOf(proto)
    }
    throw new Error('scanProviders symbol not found')
  }

  const firstScan = scanOf(first)
  assert.equal(firstScan.mine.length, 1)
  assert.equal(firstScan.mine[0].entryId, 'dsh-dcp')
  assert.equal(firstScan.siblings.length, 1)
  assert.equal(firstScan.siblings[0].entryId, 'dsh-dcp-2')
  assert.equal(firstScan.others.length, 0)

  const secondScan = scanOf(second)
  assert.equal(secondScan.mine.length, 1)
  assert.equal(secondScan.mine[0].entryId, 'dsh-dcp-2')
  assert.equal(secondScan.siblings.length, 1)
  assert.equal(secondScan.siblings[0].entryId, 'dsh-dcp')
  assert.equal(secondScan.others.length, 0)

  assert.equal(first.coexistStatus().auto, 'on')
  assert.equal(second.coexistStatus().auto, 'on')
})

test('coexistStatus reports mount modes, auto off and a conservative scan failure', () => {
  const ctx = engineCtx(dcpEntry)
  seedRootProvider(ctx, { config: { auto: false } }, 'compaction-basic', OFFICIAL_PACKAGE)
  const isolated = new DcpEngine(ctx, { auto: false })
  assert.deepEqual(isolated.coexistStatus(), {
    isolated: true,
    replacementMount: false,
    auto: 'off',
    pauseReason: 'auto-off',
    officialAuto: 'off',
    compactEngine: 'official',
    mount: 'isolated',
  })

  const rootCtx = engineCtx(dcpEntry)
  rootCtx.isolate = undefined
  const rootEngine = new DcpEngine(rootCtx, {})
  assert.equal(rootEngine.coexistStatus().mount, 'root')
  assert.equal(rootEngine.coexistStatus().isolated, false)

  const replacementCtx = engineCtx(replacementEntry)
  const replacementEngine = new DcpEngine(replacementCtx, {})
  const replacementStatus = replacementEngine.coexistStatus()
  assert.equal(replacementStatus.mount, 'replacement')
  assert.equal(replacementStatus.isolated, false)
  assert.equal(replacementStatus.replacementMount, true)
  assert.equal(replacementStatus.compactEngine, 'mine')

  const brokenCtx = engineCtx(dcpEntry)
  brokenCtx.reflect.store = undefined
  const brokenEngine = new DcpEngine(brokenCtx, {})
  const brokenStatus = brokenEngine.coexistStatus()
  assert.equal(brokenStatus.isolated, true)
  assert.equal(brokenStatus.auto, 'paused')
  assert.equal(brokenStatus.pauseReason, 'other-engine-unreadable')
  assert.equal(brokenStatus.officialAuto, 'unknown')
  assert.equal(brokenStatus.compactEngine, 'none')
  assert.equal(brokenStatus.mount, 'isolated')
})
