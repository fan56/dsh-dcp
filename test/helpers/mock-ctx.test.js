import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  createMockCtx,
  emit,
  listCommands,
  listEffects,
  listListeners,
} from './mock-ctx.js'
import { listCompactionProviders } from '../../lib/coexist.js'

test('isolate: providers are invisible in both directions', () => {
  const root = createMockCtx()
  const rootProvider = { name: 'root' }
  root.reflect.provide('compaction', rootProvider)
  assert.equal(root.get('compaction'), rootProvider)

  const iso = root.isolate('compaction')
  assert.equal(iso.get('compaction'), undefined, 'parent provider is hidden below the isolate')

  const isoProvider = { name: 'iso' }
  iso.reflect.provide('compaction', isoProvider)
  assert.equal(iso.get('compaction'), isoProvider)
  assert.equal(root.get('compaction'), rootProvider, 'isolated provider stays below the isolate')

  const sibling = root.isolate('compaction')
  assert.equal(sibling.get('compaction'), undefined, 'fresh isolate does not see the first isolate')
})

test('isolate: unlabeled scopes are independent; same label shares one scope', () => {
  const root = createMockCtx()
  const first = root.isolate('compaction')
  const second = root.isolate('compaction')
  const a = root.isolate('compaction', 'shared-label')
  const b = root.isolate('compaction', 'shared-label')
  const otherLabel = root.isolate('compaction', 'other-label')

  a.reflect.provide('compaction', { tag: 'a' })
  assert.deepEqual(b.get('compaction'), { tag: 'a' }, 'same label joins the scope')
  assert.equal(otherLabel.get('compaction'), undefined, 'different label is independent')

  first.reflect.provide('compaction', { tag: 'first' })
  assert.deepEqual(first.get('compaction'), { tag: 'first' })
  assert.equal(second.get('compaction'), undefined, 'unlabeled isolate is independent')
  assert.equal(a.get('compaction')?.tag, 'a')
})

test('isolate splits only the named service; other names keep resolving normally', () => {
  const root = createMockCtx()
  root.reflect.provide('compaction', { tag: 'root-compaction' })
  root.reflect.provide('other', { tag: 'root-other' })

  const iso = root.isolate('compaction')
  assert.equal(iso.get('compaction'), undefined)
  assert.deepEqual(iso.get('other'), { tag: 'root-other' }, 'other service names stay shared')

  iso.reflect.provide('extra', { tag: 'derived-extra' })
  assert.deepEqual(root.get('extra'), { tag: 'derived-extra' }, 'providing a non-isolated name is shared')

  const nested = iso.isolate('other')
  assert.deepEqual(nested.get('other'), undefined, 'nested isolate shadows the newly isolated name')
  assert.equal(nested.get('extra').tag, 'derived-extra', 'unrelated names remain visible through nesting')
})

test('derived ctx shares listeners, effects, logger warnings, commands and services', () => {
  const root = createMockCtx()
  const iso = root.isolate('compaction')
  const seen = []
  const handler = (...args) => seen.push(args)
  iso.on('session/event', handler)
  assert.deepEqual(listListeners(root, 'session/event'), [handler])
  assert.deepEqual(listListeners(iso, 'session/event'), [handler])
  emit(root, 'session/event', 'session', { type: 'x' })
  emit(iso, 'session/event', 'session', { type: 'y' })
  assert.deepEqual(seen, [['session', { type: 'x' }], ['session', { type: 'y' }]])

  const disposed = []
  const dispose = iso.effect(function* () {
    yield () => disposed.push('one')
    yield () => disposed.push('two')
  }, 'derived-effect')
  assert.equal(listEffects(root).length, 1)
  assert.equal(listEffects(root)[0].label, 'derived-effect')
  assert.equal(listEffects(iso).length, 1)
  dispose()
  assert.deepEqual(disposed, ['one', 'two'])
  assert.equal(listEffects(iso, { active: true }).length, 0)

  iso.logger.warn('derived warning')
  assert.deepEqual(root.__warnings, ['derived warning'])

  iso.commands.register({ name: 'dcp' })
  assert.deepEqual(listCommands(root).map((command) => command.name), ['dcp'])

  root.sessions = { list: () => ['session'] }
  assert.deepEqual(iso.sessions.list(), ['session'], 'late service properties are visible through inheritance')
  assert.equal(iso.get('tokenMeter'), root.tokenMeter, 'service properties resolve through get()')
})

test('fiber.entry and loader.entries() are injected from options', () => {
  const bare = createMockCtx()
  assert.equal(bare.fiber, undefined)
  assert.equal(bare.loader, undefined)

  const entry = { id: 'entry-1', name: 'dsh-dcp', disabled: false, config: { auto: true } }
  const entries = [
    { id: 'entry-1', name: 'dsh-dcp', state: 2, disabled: false, config: { auto: true } },
    { id: 'entry-2', name: 'dsh-compaction-basic', state: 3, disabled: true },
  ]
  const ctx = createMockCtx({ entry, entries })
  assert.deepEqual(ctx.fiber.entry, entry)
  const listed = ctx.loader.entries()
  assert.equal(Array.isArray(listed), false, 'default loader.entries() is a generator')
  assert.equal(typeof listed[Symbol.iterator], 'function')
  const materialized = [...listed]
  assert.equal(materialized.length, 2)
  const first = materialized[0]
  assert.deepEqual(first.options, { id: 'entry-1', name: 'dsh-dcp', config: { auto: true } })
  assert.deepEqual(first.fiber, { state: 2 })
  assert.deepEqual(first.ctx.fiber, { state: 2 })
  assert.equal(first.parent, null)
  assert.equal(first.disabled, false)

  const second = materialized[1]
  assert.deepEqual(second.options, { id: 'entry-2', name: 'dsh-compaction-basic' })
  assert.equal(second.fiber.state, 3)
  assert.equal(second.ctx.fiber.state, 3)
  assert.equal(second.disabled, true)
  second.disabled = false
  assert.equal(second.disabled, false, 'disabled setter stays mutable for tests')

  const iso = ctx.isolate('compaction')
  assert.deepEqual(iso.fiber.entry, entry)
  assert.equal([...iso.loader.entries()].length, 2)

  const withFiber = createMockCtx({ fiber: { name: 'fiber-x' }, entry })
  assert.equal(withFiber.fiber.name, 'fiber-x')
  assert.deepEqual(withFiber.fiber.entry, entry)

  const fullEntries = createMockCtx({
    entries: [
      {
        options: { id: 'full', name: 'full-engine', config: { auto: false } },
        fiber: { state: 3 },
        ctx: { fiber: { state: 3 } },
        parent: null,
        get disabled() { return false },
      },
    ],
  })
  const [full] = [...fullEntries.loader.entries()]
  assert.equal(full.options.id, 'full')
  assert.equal(full.options.config.auto, false)
  assert.equal(full.fiber.state, 3)
  assert.equal(full.ctx.fiber.state, 3)
  assert.equal(full.disabled, false)

  const asArray = createMockCtx({ entries: entries.map((item) => ({ ...item })), entriesAsArray: true })
  assert.ok(Array.isArray(asArray.loader.entries()), 'entriesAsArray switches back to a plain array')

  const loader = { entries: () => [{ id: 'custom' }] }
  const custom = createMockCtx({ loader })
  assert.equal(custom.loader, loader)
})

test('sessions option accepts a list or a service object and stays absent otherwise', () => {
  const sessions = [{ header: { id: 's1' } }]
  const fromList = createMockCtx({ sessions })
  assert.deepEqual(fromList.sessions.list(), sessions)
  assert.equal(fromList.get('sessions'), fromList.sessions)

  const service = { list: () => [], flush: async () => {} }
  const fromService = createMockCtx({ sessions: service })
  assert.equal(fromService.sessions, service)

  assert.equal(createMockCtx().sessions, undefined)
})

test('duplicate provide in one scope throws; disposer releases the slot', () => {
  const ctx = createMockCtx()
  const dispose = ctx.reflect.provide('compaction', { id: 1 })
  assert.throws(() => ctx.reflect.provide('compaction', { id: 2 }), /already|registered/)
  dispose()
  const second = { id: 2 }
  ctx.reflect.provide('compaction', second)
  assert.equal(ctx.get('compaction'), second)

  const iso = ctx.isolate('compaction')
  iso.reflect.provide('compaction', { id: 3 })
  assert.notEqual(ctx.get('compaction'), iso.get('compaction'))
})

test('reflect.store records scope ownership and disposers delete entries', () => {
  const entry = { id: 'dsh-dcp', options: { id: 'dsh-dcp', name: '/x/dsh-dcp/lib/index.js' } }
  const ctx = createMockCtx({ fiber: { state: 2, name: 'DcpEngine', entry } })
  const kRoot = Symbol.for('cordis.root')
  const kIsolate = Symbol.for('cordis.isolate')
  assert.equal(ctx[kRoot], ctx)
  assert.equal(ctx.fiber.state, 2)
  assert.equal(ctx.fiber.name, 'DcpEngine')
  assert.deepEqual(ctx.fiber.entry, entry)

  const iso = ctx.isolate('compaction')
  assert.equal(iso.fiber, ctx.fiber, 'isolated child shares the parent fiber')
  assert.equal(iso[kRoot], ctx, 'isolated child shares the root symbol')

  const rootProvider = { id: 'root' }
  const disposeRoot = ctx.reflect.provide('compaction', rootProvider)
  const rootKey = ctx[kIsolate].compaction
  assert.ok(rootKey)
  assert.deepEqual(ctx.reflect.store[rootKey], { name: 'compaction', ctx, value: rootProvider })

  const isoProvider = { id: 'iso' }
  const disposeIso = iso.reflect.provide('compaction', isoProvider)
  const isoKey = iso[kIsolate].compaction
  assert.notEqual(isoKey, rootKey)
  assert.deepEqual(ctx.reflect.store[isoKey], { name: 'compaction', ctx: iso, value: isoProvider })

  const listed = listCompactionProviders(ctx)
  assert.equal(listed.error, null)
  const rootInfo = listed.providers.find((p) => p.key === rootKey)
  const isoInfo = listed.providers.find((p) => p.key === isoKey)
  assert.ok(rootInfo)
  assert.ok(isoInfo)
  assert.equal(rootInfo.sameScopeAsRoot, true)
  assert.equal(isoInfo.sameScopeAsRoot, false)

  disposeIso()
  assert.equal(iso.reflect.store[isoKey], undefined)
  assert.equal(iso.get('compaction'), undefined)
  assert.equal(ctx.get('compaction'), rootProvider, 'root provider untouched')

  disposeRoot()
  assert.equal(ctx.reflect.store[rootKey], undefined)
  assert.equal(ctx.get('compaction'), undefined)
})
