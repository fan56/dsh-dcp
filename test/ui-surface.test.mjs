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

function makeMockSurface() {
  const statuses = []
  const updates = []
  const opened = []
  let disposed = 0
  /** @type {any} */
  let registeredPanel
  /** @type {any} */
  const surface = {
    forPlugin() { return surface },
    registerStatus(spec) {
      statuses.push(spec)
      return { dispose() { disposed++ } }
    },
    registerPanel(spec) {
      registeredPanel = spec
      return { dispose() { disposed++ } }
    },
    updatePanel(id, patch) {
      updates.push({ id, patch })
    },
    openPanel(id) {
      opened.push(id)
    },
  }
  return { surface, statuses, updates, opened, get disposed() { return disposed }, get panel() { return registeredPanel } }
}

test('resolveUiSurface guards Cordis 4 throwing getter and scopes via forPlugin', () => {
  let scopedName
  const base = {
    registerStatus() { return { dispose() {} } },
    registerPanel() { return { dispose() {} } },
    openPanel() {},
    updatePanel() {},
    forPlugin(name) {
      scopedName = name
      return { ...base, scoped: true }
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
  assert.equal(/** @type {any} */ (resolved).scoped, true)

  const bareThrowingCtx = {
    get uiSurface() {
      throw new Error('cannot get property "uiSurface" without inject')
    },
  }
  assert.equal(resolveUiSurface(bareThrowingCtx), undefined)
  assert.equal(resolveUiSurface({ get: () => ({ setStatus() {} }) }), undefined)
})

test('without ctx.uiSurface, /dcp ui degrades cleanly to status text', async () => {
  const engine = fakeEngine()
  const ui = mountUiSurface({ ctx: {}, engine, version: '0.17.2' })
  assert.equal(ui.active, false)
  const res = await executeDcp({}, { rawInput: 'ui' }, engine, '0.17.2')
  assert.equal(res.kind, 'success')
  assert.match(res.text, /dsh-dcp 0\.17\.2/)
  assert.match(res.text, /2 compactions/)
})

test('with ctx.uiSurface, registers status + 2-tab panel per ui-protocol v1, refreshes, opens, and disposes', async () => {
  const engine = fakeEngine()
  const mock = makeMockSurface()
  const ui = mountUiSurface({ ctx: { get: (k) => (k === 'uiSurface' ? mock.surface : undefined) }, engine, version: '0.17.2' })
  engine.uiSurface = ui
  assert.equal(ui.active, true)
  assert.equal(mock.statuses[0].text, 'DCP 2c/4p')
  assert.equal(mock.panel.blocks[0].type, 'tabs')
  assert.equal(mock.panel.blocks[0].tabs.length, 2)

  engine.dcpStats.compactions = 3
  mock.panel.onAction('refresh')
  assert.equal(mock.statuses.at(-1).text, 'DCP 3c/4p')
  assert.equal(mock.updates.at(-1).id, 'overview')
  assert.equal(mock.updates.at(-1).patch.blocks[0].type, 'tabs')

  const res = await executeDcp({}, { rawInput: 'panel' }, engine, '0.17.2')
  assert.equal(res.kind, 'success')
  assert.deepEqual(mock.opened, ['overview'])

  assert.equal(buildDcpStatusSpec(engine, '0.17.2').tone, 'accent')
  assert.equal(buildDcpPanelBlocks(engine, '0.17.2', 'overview').some((b) => b.type === 'table'), true)

  ui.dispose()
  assert.equal(mock.disposed, 2)
})
