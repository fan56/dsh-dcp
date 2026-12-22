import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const clientSource = readFileSync(path.join(repoRoot, 'client', 'index.js'), 'utf8')

function loadClientModule() {
  /** @type {any} */
  let captured
  const fakeReact = {
    createElement: (type, props, ...children) => ({ type, props: props ?? {}, children }),
    useCallback: (fn) => fn,
    useEffect: () => {},
    useMemo: (fn) => fn(),
    useRef: (init) => ({ current: init }),
    useState: (init) => [typeof init === 'function' ? init() : init, () => {}],
  }
  new Function('window', clientSource)({
    __ModuleLoader__: { load: (entry) => { captured = entry } },
  })
  assert.ok(captured, 'client/index.js must call window.__ModuleLoader__.load')
  assert.equal(captured.id, '@aiwayds/dsh-dcp')
  const mod = captured.factory((id) => {
    if (id === 'react') return fakeReact
    throw new Error(`unexpected require(${id})`)
  })
  return { mod, fakeReact }
}

test('client/index.js registers plugin config slots, main panel, and sidebar entry', () => {
  const { mod } = loadClientModule()
  const regs = []
  const disposers = []
  const dictRegistered = []
  const ctx = {
    effect(fn) {
      const d = fn()
      if (typeof d === 'function') disposers.push(d)
    },
    locale: {
      register(ns, dict) {
        dictRegistered.push({ ns, dict })
        return () => {}
      },
      bind(ns) {
        const table = dictRegistered.find((entry) => entry.ns === ns)?.dict?.en ?? {}
        return (key) => table[key] ?? key
      },
    },
    slots: {
      inject(name, cb) {
        return cb()
      },
      register(opts, component) {
        regs.push({ opts, component })
        return () => {}
      },
    },
  }
  mod.apply(ctx)
  assert.deepEqual(mod.inject, ['slots', 'locale'])
  assert.equal(dictRegistered.length, 1)
  assert.ok(dictRegistered[0].dict.zh && dictRegistered[0].dict.en)
  assert.deepEqual(regs.map((r) => [r.opts.name, r.opts.key ?? r.opts.id]), [
    ['plugins.bundle.config', '@aiwayds/dsh-dcp'],
    ['plugins.row.config', '@aiwayds/dsh-dcp#dsh-dcp'],
    ['main', 'dsh-dcp'],
    ['sidebar.panellist', 'dsh-dcp'],
  ])
  const sidebarEntry = regs.find((r) => r.opts.name === 'sidebar.panellist')
  assert.equal(sidebarEntry.opts.label(), 'DCP')
  const iconEl = sidebarEntry.component({ size: 18 })
  assert.equal(iconEl.type, 'svg')
  assert.equal(iconEl.props.width, 18)
  for (const dispose of disposers) dispose()
})

test('client helpers: normalizeConfig, validateDraft, diffOps, and renderSummary', () => {
  const { mod } = loadClientModule()
  const { normalizeConfig, numericInputsOf, validateDraft, diffOps, renderSummary, dictionaries, PRESETS } = mod.__test
  const tEn = (key) => dictionaries.en[key] ?? key
  const tZh = (key) => dictionaries.zh[key] ?? key

  const def = normalizeConfig({})
  assert.equal(def.notice, false, 'client default notice matches NOTICE_DEFAULT = false')
  assert.equal(def.thresholdRatio, 0.8)
  assert.equal(def.retainRatio, 0.16)
  assert.equal(def.pruneBeforeCompact, true)
  assert.deepEqual(def.protectedTools, ['write', 'edit', 'apply_patch'])

  // Clean diff when nothing changed
  assert.deepEqual(diffOps({}, def), [])

  // Preset diff only emits changed keys
  const agg = { ...def, ...PRESETS.aggressive }
  const ops = diffOps({}, agg)
  assert.ok(ops.some((op) => op.op === 'set' && op.path[0] === 'thresholdRatio' && op.value === 0.55))
  assert.ok(ops.some((op) => op.op === 'set' && op.path[0] === 'onModelSwitch' && op.value === 'auto'))

  // retainTokens unset when cleared
  const unsetOps = diffOps({ retainTokens: 4096 }, { ...def, retainTokens: undefined })
  assert.deepEqual(unsetOps, [{ op: 'unset', path: ['retainTokens'] }])

  // Validation catches retainRatio >= thresholdRatio
  const badNums = numericInputsOf({ ...def, thresholdRatio: 0.3, retainRatio: 0.5 })
  const badResult = validateDraft(def, badNums, tEn)
  assert.ok(badResult.errors.retainRatio)
  assert.ok(badResult.errors.retainRatio.includes('strictly less'))

  // Summary view renders in both locales
  const enSummary = renderSummary({ value: { thresholdRatio: 0.7, roundInterval: 0, language: 'en', pruneBeforeCompact: true } }, tEn)
  assert.ok(enSummary.includes('70%'))
  assert.ok(enSummary.includes('off'))
  const zhSummary = renderSummary({ value: { thresholdRatio: 0.7, roundInterval: 50, language: 'zh', pruneBeforeCompact: true } }, tZh)
  assert.ok(zhSummary.includes('70%'))
  assert.ok(zhSummary.includes('50'))
})

test('DcpConfigPage renders all sections cleanly without throwing', () => {
  const { mod } = loadClientModule()
  const { DcpConfigPage, dictionaries } = mod.__test
  const t = (key) => dictionaries.zh[key] ?? key
  const tree = DcpConfigPage({
    t,
    state: { status: 'ready', value: { thresholdRatio: 0.7, language: 'zh' }, revision: 1, writable: true },
    mutate: async () => true,
    connection: null,
  })
  assert.equal(tree.type, 'div')
  assert.equal(tree.props['data-dcp-config-page'], '')
  const sections = tree.children.filter((child) => child && child.type === 'section').map((s) => s.props['data-section'])
  assert.deepEqual(sections, ['stats', 'presets', 'triggers', 'pruning', 'density', 'advanced'])

  const panel = mod.__test.DcpSidebarPanel({ ctx: null, t })
  assert.equal(panel.type, 'div')
  assert.equal(panel.props['data-dcp-sidebar-panel'], '')
  assert.equal(panel.children[0].type, 'header')
})
