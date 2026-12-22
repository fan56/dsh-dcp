import { test } from 'node:test'
import assert from 'node:assert/strict'
import { registerDcpStatsRpc, DCP_STATS_API_PATH, DCP_STATS_METHOD } from '../lib/stats-rpc.js'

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
