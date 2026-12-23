/**
 * Optional Tier-A `ctx.uiSurface` integration for `dsh-opentui` (`@aiwayds/dsh-ui-protocol` v1).
 *
 * Zero new dependencies: structural shapes only, Cordis 4-safe lookup via
 * `ctx.get('uiSurface')` with `try/catch` around direct property fallback,
 * and namespace isolation via `forPlugin('@aiwayds/dsh-dcp')`.
 *
 * @module dsh-dcp/ui-surface
 */

import { buildStatsSnapshot } from './stats-rpc.js'

const PLUGIN_NAME = '@aiwayds/dsh-dcp'
const STATUS_ID = 'status'
const PANEL_ID = 'overview'

function fmtTokens(n) {
  const value = Number(n) || 0
  if (value >= 1_000_000) return `${(value / 1_000_000).toFixed(1)}M`
  if (value >= 1_000) return `${(value / 1_000).toFixed(1)}k`
  return String(Math.round(value))
}

/**
 * Safely resolve and scope the optional `uiSurface` service without tripping
 * Cordis 4's uninjected property guard.
 */
export function resolveUiSurface(ctx, pluginName = PLUGIN_NAME) {
  if (!ctx || typeof ctx !== 'object') return undefined
  let candidate
  if (typeof ctx.get === 'function') {
    try {
      candidate = ctx.get('uiSurface')
    } catch {
      candidate = undefined
    }
  }
  if (!candidate) {
    try {
      candidate = ctx.uiSurface
    } catch {
      candidate = undefined
    }
  }
  if (!candidate || typeof candidate !== 'object') return undefined
  if (
    typeof candidate.registerStatus !== 'function' ||
    typeof candidate.registerPanel !== 'function' ||
    typeof candidate.openPanel !== 'function' ||
    typeof candidate.updatePanel !== 'function'
  ) {
    return undefined
  }
  if (typeof candidate.forPlugin === 'function') {
    try {
      const scoped = candidate.forPlugin(pluginName)
      if (scoped && typeof scoped === 'object') return scoped
    } catch {
      return candidate
    }
  }
  return candidate
}

/** Build the footer status pill spec from the current DCP engine snapshot. */
export function buildDcpStatusSpec(engine, version) {
  const snap = buildStatsSnapshot(engine, version)
  const { compactions, prunedTools } = snap.stats
  const enabled = snap.config.auto !== false
  const text = compactions > 0 || prunedTools > 0
    ? `DCP ${compactions}c/${prunedTools}p`
    : enabled
      ? 'DCP on'
      : 'DCP manual'
  return {
    id: STATUS_ID,
    text,
    tone: enabled ? 'accent' : 'muted',
  }
}

/** Build declarative `UiBlock[]` for one tab or the tabbed panel body. */
export function buildDcpPanelBlocks(engine, version, tabId) {
  const snap = buildStatsSnapshot(engine, version)
  const c = snap.config
  const { compactions, shadowedTokens, prunedTools, prunedTokens, lastAt } = snap.stats

  /** @type {any[]} */
  const overviewBody = [
    {
      type: 'kv',
      rows: [
        { key: 'Compactions', value: String(compactions) },
        { key: 'Shadowed tokens', value: `~${fmtTokens(shadowedTokens)}` },
        { key: 'Pruned tool results', value: String(prunedTools) },
        { key: 'Reclaimed tokens', value: `~${fmtTokens(prunedTokens)}` },
        { key: 'LLM summary calls saved', value: String(compactions) },
        { key: 'Last compaction', value: lastAt ? new Date(lastAt).toLocaleString() : 'never' },
      ],
    },
  ]
  if (snap.perSession.length > 0) {
    overviewBody.push({
      type: 'table',
      columns: ['Session', 'Compactions', 'Shadowed'],
      rows: snap.perSession.slice(0, 12).map((s) => [
        String(s.id),
        String(s.compactions),
        `~${fmtTokens(s.shadowedTokens)}`,
      ]),
    })
  } else {
    overviewBody.push({
      type: 'text',
      text: 'No session compactions recorded yet.',
      tone: 'muted',
    })
  }

  /** @type {any[]} */
  const policyBody = [
    {
      type: 'kv',
      rows: [
        { key: 'Version', value: String(snap.version ?? '') },
        { key: 'Auto compact', value: c.auto === false ? 'off' : 'on' },
        { key: 'Threshold ratio', value: String(c.thresholdRatio ?? 'default') },
        { key: 'Headroom tokens', value: String(c.headroomTokens ?? 'default') },
        { key: 'Retain ratio', value: String(c.retainRatio ?? 'default') },
        { key: 'Retain tokens', value: String(c.retainTokens ?? 'default') },
        { key: 'Round interval', value: String(c.roundInterval ?? 0) },
        { key: 'Dedup', value: String(c.dedup ?? true) },
        { key: 'Purge errors', value: String(c.purgeErrors ?? true) },
        { key: 'Prune before compact', value: String(c.pruneBeforeCompact ?? true) },
        { key: 'On model switch', value: String(c.onModelSwitch ?? 'notice') },
        { key: 'Language', value: String(c.language ?? 'en') },
      ],
    },
    {
      type: 'text',
      text: 'Use /dcp set <key> <value> for session-scoped overrides.',
      tone: 'muted',
    },
  ]

  if (tabId === 'overview') return overviewBody
  if (tabId === 'policy') return policyBody
  return [
    {
      type: 'tabs',
      activeId: 'overview',
      tabs: [
        { id: 'overview', title: 'Overview & Stats', body: overviewBody },
        { id: 'policy', title: 'Policy & Knobs', body: policyBody },
      ],
    },
  ]
}

/**
 * Mount the optional status pill and 2-tab panel onto `ctx.uiSurface`.
 * Returns a no-op handle when no UI surface is present.
 */
export function mountUiSurface({ ctx, engine, version }) {
  const surface = resolveUiSurface(ctx, PLUGIN_NAME)
  if (!surface) {
    return {
      active: false,
      refresh() {},
      openPanel() {},
      dispose() {},
    }
  }

  let statusHandle
  let panelHandle
  let disposed = false

  const pushStatus = () => {
    if (disposed) return
    try {
      statusHandle = surface.registerStatus(buildDcpStatusSpec(engine, version))
    } catch {
      // Never break compaction over UI rendering.
    }
  }

  const pushPanel = () => {
    if (disposed) return
    try {
      surface.updatePanel(PANEL_ID, {
        title: 'DCP Compaction',
        blocks: buildDcpPanelBlocks(engine, version),
      })
    } catch {
      // Never break compaction over UI rendering.
    }
  }

  pushStatus()
  try {
    panelHandle = surface.registerPanel({
      id: PANEL_ID,
      title: 'DCP Compaction',
      size: 'large',
      blocks: buildDcpPanelBlocks(engine, version),
      actions: [{ id: 'refresh', label: 'Refresh', tone: 'ghost' }],
      onAction: (actionId) => {
        if (actionId === 'refresh') {
          pushStatus()
          pushPanel()
        }
        return { ok: true }
      },
    })
  } catch {
    panelHandle = undefined
  }

  return {
    active: true,
    refresh() {
      pushStatus()
      pushPanel()
    },
    openPanel() {
      pushStatus()
      pushPanel()
      try {
        surface.openPanel(PANEL_ID)
      } catch {}
    },
    dispose() {
      disposed = true
      try {
        panelHandle?.dispose?.()
      } catch {}
      try {
        statusHandle?.dispose?.()
      } catch {}
    },
  }
}
