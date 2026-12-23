import { test } from 'node:test'
import assert from 'node:assert/strict'
import { DcpEngine } from '../lib/index.js'
import { OFFICIAL_PACKAGE, COMMAND_COMPACT_PACKAGE } from '../lib/coexist.js'
import { createMockCtx, registerOtherEngine, listEffects } from './helpers/mock-ctx.js'

const dcpEntry = {
  id: 'dsh-dcp',
  options: { id: 'dsh-dcp', name: '/x/node_modules/@aiwayds/dsh-dcp/lib/index.js' },
}

const replacementEntry = {
  id: 'compaction-basic',
  options: { id: 'compaction-basic', name: '/x/node_modules/@aiwayds/dsh-dcp/lib/index.js' },
}

function engineCtx(options = {}) {
  return createMockCtx({
    ...options,
    fiber: { state: 2, name: 'DcpEngine', entry: options.entry ?? dcpEntry },
  })
}

function officialEntry({ disabled = false, state = 2 } = {}) {
  return { id: 'compaction-basic', name: OFFICIAL_PACKAGE, state, disabled }
}

function commandEntry({ disabled = false, state = 2 } = {}) {
  return { id: 'command-compact', name: COMMAND_COMPACT_PACKAGE, state, disabled }
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const emitStatus = (ctx) => ctx.emit('internal/status', {}, 1)

function symbolState(engine, description) {
  const key = Object.getOwnPropertySymbols(engine).find((symbol) => symbol.description === description)
  return key ? engine[key] : undefined
}

function timingOf(engine) {
  return symbolState(engine, 'dsh-dcp.startupTimings')
}

function startupStateOf(engine) {
  return symbolState(engine, 'dsh-dcp.startupState')
}

function shrink(engine, { quietMs = 10, maxWaitMs = 1000 } = {}) {
  const timings = timingOf(engine)
  assert.ok(timings, 'startup timing symbol object exists')
  timings.quietMs = quietMs
  timings.maxWaitMs = maxWaitMs
  return timings
}

function disposeStartup(ctx) {
  for (const effect of listEffects(ctx, { active: true })) {
    if (effect.label === 'dsh-dcp startup checks') effect.dispose()
  }
}

test('startup quiet evaluation: normal installation logs no warnings', async (t) => {
  const ctx = engineCtx({ entries: [officialEntry(), commandEntry()] })
  registerOtherEngine(ctx, {
    id: 'compaction-basic',
    name: OFFICIAL_PACKAGE,
    state: 2,
    auto: false,
    isolated: false,
  })
  const engine = new DcpEngine(ctx, {})
  t.after(() => disposeStartup(ctx))
  shrink(engine, { quietMs: 5, maxWaitMs: 1000 })
  emitStatus(ctx)
  await sleep(25)
  assert.deepEqual(ctx.__warnings, [])
})

test('startup: disabled official entry with an enabled /compact command warns once', async (t) => {
  const ctx = engineCtx({ entries: [officialEntry({ disabled: true }), commandEntry()] })
  const engine = new DcpEngine(ctx, {})
  t.after(() => disposeStartup(ctx))
  shrink(engine, { quietMs: 5, maxWaitMs: 1000 })
  emitStatus(ctx)
  await sleep(25)
  assert.equal(ctx.__warnings.length, 1)
  assert.match(ctx.__warnings[0], /\/compact is unavailable/)
  assert.match(ctx.__warnings[0], /official compaction-basic engine is disabled/)
  assert.ok(ctx.__warnings[0].includes('npx dsh-dcp-setup'))
})

test('startup: official engine auto on warns, and another running engine suppresses it', async (t) => {
  const ctx = engineCtx({ entries: [officialEntry(), commandEntry()] })
  registerOtherEngine(ctx, {
    id: 'compaction-basic',
    name: OFFICIAL_PACKAGE,
    state: 2,
    auto: undefined,
    isolated: false,
  })
  const engine = new DcpEngine(ctx, {})
  t.after(() => disposeStartup(ctx))
  shrink(engine, { quietMs: 5, maxWaitMs: 1000 })
  emitStatus(ctx)
  await sleep(25)
  assert.equal(ctx.__warnings.length, 1)
  assert.match(ctx.__warnings[0], /both engines compact automatically/)
  assert.match(ctx.__warnings[0], /config: \{ auto: false \}/)
  assert.match(ctx.__warnings[0], /web\/desktop presets mount their own compaction-basic/)

  const ctx2 = engineCtx({ entries: [officialEntry(), commandEntry()] })
  registerOtherEngine(ctx2, {
    id: 'compaction-basic',
    name: OFFICIAL_PACKAGE,
    state: 2,
    auto: undefined,
    isolated: false,
  })
  registerOtherEngine(ctx2, { id: 'third', name: 'third-compactor', state: 2, auto: true })
  const engine2 = new DcpEngine(ctx2, {})
  t.after(() => disposeStartup(ctx2))
  shrink(engine2, { quietMs: 5, maxWaitMs: 1000 })
  emitStatus(ctx2)
  await sleep(25)
  assert.deepEqual(ctx2.__warnings, [])
})

test('startup: loading official engine defers, then an active auto-off official stays quiet', async (t) => {
  const ctx = engineCtx({ entries: [officialEntry({ state: 1 }), commandEntry()] })
  const official = registerOtherEngine(ctx, {
    id: 'compaction-basic',
    name: OFFICIAL_PACKAGE,
    state: 1,
    auto: false,
    isolated: false,
  })
  const engine = new DcpEngine(ctx, {})
  t.after(() => disposeStartup(ctx))
  shrink(engine, { quietMs: 5, maxWaitMs: 1000 })
  emitStatus(ctx)
  await sleep(25)
  assert.deepEqual(ctx.__warnings, [], 'loading defers both startup checks')

  official.setState(2)
  emitStatus(ctx)
  await sleep(25)
  assert.deepEqual(ctx.__warnings, [])
})

test('startup warning dedupes while the condition persists and re-arms after it clears', async (t) => {
  const official = officialEntry({ disabled: true })
  const command = commandEntry()
  const ctx = engineCtx({ entries: [official, command] })
  const engine = new DcpEngine(ctx, {})
  t.after(() => disposeStartup(ctx))
  shrink(engine, { quietMs: 5, maxWaitMs: 1000 })

  for (let i = 0; i < 3; i += 1) {
    emitStatus(ctx)
    await sleep(20)
  }
  assert.equal(ctx.__warnings.length, 1, 'condition persists across evaluations -> one warning')

  command.disabled = true
  emitStatus(ctx)
  await sleep(20)
  assert.equal(ctx.__warnings.length, 1, 'condition disappeared -> no new warning')

  command.disabled = false
  emitStatus(ctx)
  await sleep(20)
  assert.equal(ctx.__warnings.length, 2, 'condition returned -> warns again')
  assert.match(ctx.__warnings[1], /\/compact is unavailable/)
})

test('startup: unavailable loader suppresses /compact warning but still reports official auto on', async (t) => {
  const ctx = engineCtx()
  registerOtherEngine(ctx, {
    id: 'compaction-basic',
    name: OFFICIAL_PACKAGE,
    state: 2,
    auto: true,
    isolated: false,
  })
  const engine = new DcpEngine(ctx, {})
  t.after(() => disposeStartup(ctx))
  shrink(engine, { quietMs: 5, maxWaitMs: 1000 })
  emitStatus(ctx)
  await sleep(25)
  assert.equal(ctx.__warnings.length, 1)
  assert.match(ctx.__warnings[0], /both engines compact automatically/)
  assert.ok(!ctx.__warnings.some((line) => line.includes('/compact is unavailable')))
})

test('startup: a replacement mount never emits the official-auto warning', async (t) => {
  const ctx = engineCtx({ entry: replacementEntry, entries: [commandEntry()] })
  registerOtherEngine(ctx, {
    id: 'compaction-basic',
    name: OFFICIAL_PACKAGE,
    state: 2,
    auto: true,
    isolated: false,
  })
  const engine = new DcpEngine(ctx, {})
  t.after(() => disposeStartup(ctx))
  shrink(engine, { quietMs: 5, maxWaitMs: 1000 })
  emitStatus(ctx)
  await sleep(25)
  assert.equal(
    ctx.__warnings.some((line) => line.includes('both engines compact automatically')),
    false,
    'replacement mount never emits the official-auto warning',
  )
})

test('startup: no evaluation before quietMs, and a continuous event storm still evaluates at maxWaitMs', async (t) => {
  const ctx = engineCtx({ entries: [officialEntry({ disabled: true }), commandEntry()] })
  const engine = new DcpEngine(ctx, {})
  t.after(() => disposeStartup(ctx))
  shrink(engine, { quietMs: 40, maxWaitMs: 500 })
  emitStatus(ctx)
  await sleep(15)
  assert.equal(ctx.__warnings.length, 0, 'quiet window not elapsed')
  await sleep(45)
  assert.equal(ctx.__warnings.length, 1, 'quiet window elapsed -> evaluated')

  const stormCtx = engineCtx({ entries: [officialEntry({ disabled: true }), commandEntry()] })
  const stormEngine = new DcpEngine(stormCtx, {})
  t.after(() => disposeStartup(stormCtx))
  shrink(stormEngine, { quietMs: 200, maxWaitMs: 30 })
  const started = Date.now()
  emitStatus(stormCtx)
  await sleep(10)
  assert.equal(stormCtx.__warnings.length, 0, 'neither quiet nor max wait reached yet')
  while (Date.now() - started < 90) {
    await sleep(5)
    emitStatus(stormCtx)
  }
  assert.equal(stormCtx.__warnings.length, 1, 'maxWait forced exactly one evaluation during the storm')
})

test('startup: disposing the effect stops timers and event evaluation', async (t) => {
  const official = officialEntry({ disabled: true })
  const ctx = engineCtx({ entries: [official, commandEntry()] })
  const engine = new DcpEngine(ctx, {})
  t.after(() => disposeStartup(ctx))
  shrink(engine, { quietMs: 10, maxWaitMs: 20 })
  emitStatus(ctx)
  const effects = listEffects(ctx, { active: true }).filter((effect) => effect.label === 'dsh-dcp startup checks')
  assert.equal(effects.length, 1)
  effects[0].dispose()
  assert.equal(startupStateOf(engine).disposed, true)
  assert.equal(listEffects(ctx).find((effect) => effect.label === 'dsh-dcp startup checks')?.disposed, true)

  emitStatus(ctx)
  await sleep(60)
  assert.deepEqual(ctx.__warnings, [], 'no evaluation after unload')
})

test('startup: generator loader with real Entry shape warns on a disabled official entry', async (t) => {
  const ctx = engineCtx({
    entries: [
      { id: 'compaction-basic', name: OFFICIAL_PACKAGE, state: 2, disabled: true },
      { id: 'command-compact', name: COMMAND_COMPACT_PACKAGE, state: 2 },
    ],
  })
  assert.equal(Array.isArray(ctx.loader.entries()), false, 'mock loader returns a generator by default')
  const [official] = [...ctx.loader.entries()]
  assert.deepEqual(official.fiber, { state: 2 })
  assert.equal(official.disabled, true)

  const engine = new DcpEngine(ctx, {})
  t.after(() => disposeStartup(ctx))
  shrink(engine, { quietMs: 5, maxWaitMs: 1000 })
  emitStatus(ctx)
  await sleep(25)
  assert.equal(ctx.__warnings.length, 1)
  assert.match(ctx.__warnings[0], /\/compact is unavailable/)
  assert.match(ctx.__warnings[0], /official compaction-basic engine is disabled/)
})

test('startup: an official entry whose own fiber failed to load warns', async (t) => {
  const ctx = engineCtx({
    entries: [
      { id: 'compaction-basic', name: OFFICIAL_PACKAGE, state: 3 },
      { id: 'command-compact', name: COMMAND_COMPACT_PACKAGE, state: 2 },
    ],
  })
  const engine = new DcpEngine(ctx, {})
  t.after(() => disposeStartup(ctx))
  shrink(engine, { quietMs: 5, maxWaitMs: 1000 })
  emitStatus(ctx)
  await sleep(25)
  assert.equal(ctx.__warnings.length, 1)
  assert.match(ctx.__warnings[0], /\/compact is unavailable/)
  assert.match(ctx.__warnings[0], /official compaction-basic engine is failed/)
})

test('startup: a live config edit (loader/volatile-update) re-evaluates and warns', async (t) => {
  const command = commandEntry({ disabled: true })
  const ctx = engineCtx({ entries: [officialEntry({ disabled: true }), command] })
  const engine = new DcpEngine(ctx, {})
  t.after(() => disposeStartup(ctx))
  shrink(engine, { quietMs: 5, maxWaitMs: 1000 })
  await sleep(20)
  assert.deepEqual(ctx.__warnings, [], 'command disabled -> no warning yet')

  command.disabled = false
  ctx.emit('loader/volatile-update')
  await sleep(25)
  assert.equal(ctx.__warnings.length, 1)
  assert.match(ctx.__warnings[0], /\/compact is unavailable/)
})
