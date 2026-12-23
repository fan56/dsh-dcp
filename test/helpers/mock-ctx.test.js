import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  createMockCtx,
  emit,
  listCommands,
  listEffects,
  listListeners,
} from './mock-ctx.js'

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
    entry,
    { id: 'entry-2', name: 'dsh-compaction-basic', disabled: false, config: {} },
  ]
  const ctx = createMockCtx({ entry, entries })
  assert.deepEqual(ctx.fiber.entry, entry)
  assert.deepEqual(ctx.loader.entries(), entries)
  const iso = ctx.isolate('compaction')
  assert.deepEqual(iso.fiber.entry, entry)
  assert.deepEqual(iso.loader.entries(), entries)

  const withFiber = createMockCtx({ fiber: { name: 'fiber-x' }, entry })
  assert.equal(withFiber.fiber.name, 'fiber-x')
  assert.deepEqual(withFiber.fiber.entry, entry)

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
