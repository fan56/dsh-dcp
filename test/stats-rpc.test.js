import { test } from 'node:test'
import assert from 'node:assert/strict'
import { registerDcpStatsRpc, buildStatsSnapshot, DCP_STATS_API_PATH, DCP_STATS_METHOD } from '../lib/stats-rpc.js'
import { DcpEngine } from '../lib/index.js'
import { OFFICIAL_PACKAGE, COMMAND_COMPACT_PACKAGE } from '../lib/coexist.js'
import { createMockCtx, registerOtherEngine } from './helpers/mock-ctx.js'

test('registerDcpStatsRpc skips silently when connection.fetch.register is absent', () => {
  assert.equal(registerDcpStatsRpc({}, {}, '0.15.2'), false)
  assert.equal(registerDcpStatsRpc({ connection: {} }, {}, '0.15.2'), false)
})

test('registerDcpStatsRpc registers exact route and returns valid envelope', async () => {
  /** @type {any} */
  let registered
  const ctx = {
    connection: {
      fetch: {
        register(route) { registered = route },
      },
    },
  }
  const engine = {
    dcp: { language: 'zh', dedup: true },
    config: { thresholdRatio: 0.7, headroomTokens: 65536, retainRatio: 0.16, auto: true },
    dcpStats: { compactions: 3, shadowedTokens: 900, prunedTools: 4, prunedTokens: 1200, lastAt: 1700000000000 },
    sessionStatsOverview: () => [{ id: 's1', compactions: 3, shadowedTokens: 900 }],
  }
  assert.equal(registerDcpStatsRpc(ctx, engine, '0.15.2'), true)
  assert.equal(registered.path, DCP_STATS_API_PATH)
  assert.deepEqual(registered.methods, ['POST'])

  const okResp = await registered.fetch(new Request(`http://localhost${DCP_STATS_API_PATH}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ type: 'client-request', rpcId: 'r1', method: DCP_STATS_METHOD, payload: {} }),
  }))
  assert.equal(okResp.status, 200)
  const body = await okResp.json()
  assert.equal(body.type, 'server-response')
  assert.equal(body.rpcId, 'r1')
  assert.equal(body.result.ok, true)
  assert.equal(body.result.value.version, '0.15.2')
  assert.equal(body.result.value.stats.prunedTools, 4)
  assert.equal(body.result.value.perSession[0].id, 's1')
  assert.equal(body.result.value.config.thresholdRatio, 0.7)

  const badType = await registered.fetch(new Request(`http://localhost${DCP_STATS_API_PATH}`, {
    method: 'POST',
    headers: { 'content-type': 'text/plain' },
    body: 'nope',
  }))
  assert.equal(badType.status, 415)

  const badEnv = await registered.fetch(new Request(`http://localhost${DCP_STATS_API_PATH}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ type: 'wrong' }),
  }))
  assert.equal(badEnv.status, 400)

  const badPayload = await registered.fetch(new Request(`http://localhost${DCP_STATS_API_PATH}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ type: 'client-request', rpcId: 'r2', method: DCP_STATS_METHOD, payload: { extra: 1 } }),
  }))
  const badBody = await badPayload.json()
  assert.equal(badBody.result.ok, false)
  assert.equal(badBody.result.error.code, 'invalid_input')
})

test('buildStatsSnapshot omits coexist when the engine has no coexistStatus method', () => {
  assert.equal(buildStatsSnapshot({}, 'v').coexist, undefined)
  assert.equal(buildStatsSnapshot({ coexistStatus: () => { throw new Error('boom') } }, 'v').coexist, undefined)
  const stub = { coexistStatus: () => ({ isolated: true, mount: 'isolated' }) }
  assert.deepEqual(buildStatsSnapshot(stub, 'v').coexist, { isolated: true, mount: 'isolated' })
})

test('buildStatsSnapshot coexist stays within whitelisted keys and slash-free string values', () => {
  const dcpEntry = {
    id: 'dsh-dcp',
    options: { id: 'dsh-dcp', name: '/secret/node_modules/@aiwayds/dsh-dcp/lib/index.js' },
  }
  const ctx = createMockCtx({
    fiber: { state: 2, name: 'DcpEngine', entry: dcpEntry },
    entries: [
      {
        id: 'compaction-basic',
        options: { id: 'compaction-basic', name: `/secret/node_modules/${OFFICIAL_PACKAGE}/lib/index.js` },
        disabled: false,
        ctx: { fiber: { state: 2 } },
      },
      {
        id: 'command-compact',
        options: { id: 'command-compact', name: `/secret/node_modules/${COMMAND_COMPACT_PACKAGE}/lib/index.js` },
        disabled: false,
        ctx: { fiber: { state: 2 } },
      },
    ],
  })
  registerOtherEngine(ctx, {
    id: 'compaction-basic',
    name: OFFICIAL_PACKAGE,
    state: 2,
    auto: true,
    isolated: false,
  })
  const engine = new DcpEngine(ctx, {})
  const snapshot = buildStatsSnapshot(engine, '0.17.2')
  assert.ok(snapshot.coexist && typeof snapshot.coexist === 'object')
  const allowed = new Set(['isolated', 'replacementMount', 'auto', 'pauseReason', 'officialAuto', 'compactEngine', 'mount'])
  const keys = Object.keys(snapshot.coexist)
  assert.equal(keys.length, allowed.size)
  for (const key of keys) assert.ok(allowed.has(key), `unexpected coexist key ${key}`)
  for (const [key, value] of Object.entries(snapshot.coexist)) {
    if (value === null || typeof value === 'boolean') continue
    assert.equal(typeof value, 'string', `${key} must be a boolean, null or string enum`)
    assert.ok(!value.includes('/'), `${key} leaks a path: ${value}`)
    assert.ok(!value.includes('@'), `${key} leaks a package name: ${value}`)
  }
  const serialized = JSON.stringify(snapshot)
  assert.ok(!serialized.includes('/secret/'))
  assert.ok(!serialized.includes('@deepseek-ai/'))
})

test('stats RPC envelope carries the coexist snapshot', async () => {
  /** @type {any} */
  let registered
  const ctx = {
    connection: { fetch: { register(route) { registered = route } } },
  }
  const engine = {
    dcp: {}, config: {}, dcpStats: {},
    coexistStatus: () => ({ isolated: true, replacementMount: false, auto: 'on', pauseReason: null, officialAuto: 'off', compactEngine: 'official', mount: 'isolated' }),
  }
  assert.equal(registerDcpStatsRpc(ctx, engine, '0.17.2'), true)
  const response = await registered.fetch(new Request(`http://localhost${DCP_STATS_API_PATH}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ type: 'client-request', rpcId: 'r-coexist', method: DCP_STATS_METHOD, payload: {} }),
  }))
  const body = await response.json()
  assert.equal(body.result.ok, true)
  assert.deepEqual(body.result.value.coexist, engine.coexistStatus())
})
