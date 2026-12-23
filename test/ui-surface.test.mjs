import test from 'node:test'
import assert from 'node:assert/strict'
import { mountUiSurface, resolveUiSurface, buildDcpStatusSpec, buildDcpPanelBlocks } from '../lib/ui-surface.js'
import { executeDcp } from '../lib/command.js'

function fakeEngine() {
  return {
    dcp: {
      dedup: true,
      purgeErrors: true,
      pruneBeforeCompact: true,
      roundInterval: 50,
      language: 'en',
      onModelSwitch: 'notice',
      protectedTools: [],
    },
    config: {
      auto: true,
      thresholdRatio: 0.7,
      headroomTokens: 16000,
      retainRatio: 0.2,
    },
    dcpStats: { compactions: 2, shadowedTokens: 12500, prunedTools: 4, prunedTokens: 3200, lastAt: 1700000000000 },
    sessionStatsOverview() {
      return [{ id: 'sess-1', compactions: 2, shadowedTokens: 12500 }]
    },
  }
}

test('resolveUiSurface guards Cordis 4 throwing getter and scopes via forPlugin', () => {
  let scopedName
  const base = {
    forPlugin(name) {
      scopedName = name
      return { scoped: true, setStatus() {}, registerPanel() {} }
    },
  }
  const throwingCtx = {
    get(key) {
      return key === 'uiSurface' ? base : undefined
    },
    get uiSurface() {
      throw new Error('cannot get property "uiSurface" without inject')
    },
  }
  const resolved = resolveUiSurface(throwingCtx, '@aiwayds/dsh-dcp')
  assert.equal(scopedName, '@aiwayds/dsh-dcp')
  assert.equal(resolved.scoped, true)

  const bareThrowingCtx = {
    get uiSurface() {
      throw new Error('cannot get property "uiSurface" without inject')
    },
  }
  assert.equal(resolveUiSurface(bareThrowingCtx), undefined)
})

test('without ctx.uiSurface, /dcp ui degrades cleanly to status text', async () => {
  const engine = fakeEngine()
  const ui = mountUiSurface({ ctx: {}, engine, version: '0.17.1' })
  assert.equal(ui.active, false)
  const res = await executeDcp({}, { rawInput: 'ui' }, engine, '0.17.1')
  assert.equal(res.kind, 'success')
  assert.match(res.text, /dsh-dcp 0\.17\.1/)
  assert.match(res.text, /2 compactions/)
})

test('with ctx.uiSurface, registers status + 2-tab panel, refreshes, opens on /dcp ui, and disposes', async () => {
  const engine = fakeEngine()
  const statuses = []
  const updates = []
  let opened = 0
  let disposed = 0
  /** @type {any} */
  let registeredPanel
  const surface = {
    forPlugin() {
      return surface
    },
    setStatus(spec) {
      statuses.push(spec)
      return { dispose() { disposed++ } }
    },
    registerPanel(spec) {
      registeredPanel = spec
      return {
        update(next) { updates.push(next) },
        open() { opened++ },
        dispose() { disposed++ },
      }
    },
  }
  const ui = mountUiSurface({ ctx: { get: (k) => (k === 'uiSurface' ? surface : undefined) }, engine, version: '0.17.1' })
  engine.uiSurface = ui
  assert.equal(ui.active, true)
  assert.equal(statuses[0].text, 'DCP 2c/4p')
  assert.equal(registeredPanel.tabs.length, 2)

  // Tab switch renders policy tab
  registeredPanel.onTab('policy')
  assert.equal(updates.at(-1).activeTab, 'policy')
  assert.ok(updates.at(-1).blocks.some((b) => b.kind === 'kv'))

  // Refresh after stats update
  engine.dcpStats.compactions = 3
  registeredPanel.onAction('refresh')
  assert.equal(statuses.at(-1).text, 'DCP 3c/4p')

  const res = await executeDcp({}, { rawInput: 'panel' }, engine, '0.17.1')
  assert.equal(res.kind, 'success')
  assert.equal(opened, 1)

  const statusSpec = buildDcpStatusSpec(engine, '0.17.1')
  assert.equal(statusSpec.tone, 'accent')
  const overviewBlocks = buildDcpPanelBlocks(engine, '0.17.1', 'overview')
  assert.equal(overviewBlocks.some((b) => b.kind === 'table'), true)

  ui.dispose()
  assert.equal(disposed, 2)
})
