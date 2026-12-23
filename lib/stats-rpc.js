/**
 * Host-side read-only `/api/dsh-dcp/stats` RPC route serving live compaction
 * and pruning metrics to the Web/Desktop configuration page.
 *
 * Follows the exact dsh `/api` buffered JSON-RPC envelope contract:
 *   POST /api/dsh-dcp/stats
 *   body: { type: 'client-request', rpcId, method: 'dsh-dcp/stats', payload: {} }
 *   resp: { type: 'server-response', rpcId, result: { ok: true, value } }
 *
 * Soft-guarded: hosts without `ctx.connection.fetch.register` skip silently.
 *
 * @module dsh-dcp/stats-rpc
 */

/** Exact HTTP route path registered on `ctx.connection.fetch`. */
export const DCP_STATS_API_PATH = '/api/dsh-dcp/stats'
/** Channel-relative RPC method expected in `client-request` envelopes. */
export const DCP_STATS_METHOD = 'dsh-dcp/stats'

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/** Build the stats snapshot payload served to the browser client. */
export function buildStatsSnapshot(engine, version) {
  const stats = engine?.dcpStats ?? {}
  const dcp = engine?.dcp ?? {}
  const basic = engine?.config ?? {}
  let coexist
  try {
    coexist = typeof engine?.coexistStatus === 'function' ? engine.coexistStatus() : undefined
  } catch {
    coexist = undefined
  }
  return {
    version,
    stats: {
      compactions: Number(stats.compactions) || 0,
      shadowedTokens: Number(stats.shadowedTokens) || 0,
      prunedTools: Number(stats.prunedTools) || 0,
      prunedTokens: Number(stats.prunedTokens) || 0,
      lastAt: typeof stats.lastAt === 'number' ? stats.lastAt : null,
    },
    perSession: typeof engine?.sessionStatsOverview === 'function' ? engine.sessionStatsOverview() : [],
    config: {
      ...dcp,
      thresholdRatio: basic.thresholdRatio,
      headroomTokens: basic.headroomTokens,
      retainRatio: basic.retainRatio,
      retainTokens: basic.retainTokens,
      auto: basic.auto,
    },
    coexist,
  }
}

/**
 * Register `/api/dsh-dcp/stats` on `ctx.connection.fetch` when available.
 *
 * @param {any} ctx
 * @param {any} engine
 * @param {string} version
 * @returns {boolean} true if registered, false when the seam is absent.
 */
export function registerDcpStatsRpc(ctx, engine, version) {
  const connection = typeof ctx?.get === 'function'
    ? ctx.get('connection')
    : ctx?.connection ?? ctx
  const register = connection?.fetch?.register
  if (typeof register !== 'function') return false
  register.call(connection.fetch, {
    path: DCP_STATS_API_PATH,
    methods: ['POST'],
    requestBody: 'buffered',
    async fetch(request) {
      const contentType = request.headers.get('content-type')?.split(';', 1)[0]?.trim().toLowerCase()
      if (contentType !== 'application/json') {
        return Response.json({ error: 'unsupported_media_type' }, { status: 415 })
      }
      let raw
      try {
        raw = await request.json()
      } catch {
        return Response.json({ error: 'invalid_json' }, { status: 400 })
      }
      if (!isRecord(raw) || raw.type !== 'client-request' || typeof raw.rpcId !== 'string' || raw.method !== DCP_STATS_METHOD) {
        return Response.json({ error: 'invalid_rpc_envelope' }, { status: 400 })
      }
      const rpcId = raw.rpcId
      try {
        request.signal?.throwIfAborted?.()
        if (raw.payload !== undefined && (!isRecord(raw.payload) || Object.keys(raw.payload).length > 0)) {
          return Response.json({
            type: 'server-response',
            rpcId,
            result: { ok: false, error: { code: 'invalid_input', message: 'payload must be {}', details: {} } },
          })
        }
        return Response.json({
          type: 'server-response',
          rpcId,
          result: { ok: true, value: buildStatsSnapshot(engine, version) },
        })
      } catch (error) {
        return Response.json({
          type: 'server-response',
          rpcId,
          result: { ok: false, error: { code: 'io_error', message: error instanceof Error ? error.message : String(error), details: {} } },
        })
      }
    },
  })
  return true
}
