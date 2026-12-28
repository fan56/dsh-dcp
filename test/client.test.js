import { mock, test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const clientSource = readFileSync(path.join(repoRoot, 'client', 'index.js'), 'utf8')

function loadClientModule(customReact) {
  /** @type {any} */
  let captured
  const fakeReact = customReact ?? {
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

function depsEqual(a, b) {
  if (a === b) return true
  if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false
  return a.every((item, index) => Object.is(item, b[index]))
}

/** Minimal hooks runtime so tests can re-render DcpConfigPage after state updates. */
function createTestRuntime() {
  const slots = []
  let cursor = 0
  let focusedNode = null
  const attachRefs = (node) => {
    if (node === null || node === undefined || node === false || node === true) return
    if (Array.isArray(node)) {
      for (const item of node) attachRefs(item)
      return
    }
    if (typeof node !== 'object' || !node.type) return
    const ref = node.props && node.props.ref
    const handle = {
      node,
      focus: () => { focusedNode = node },
    }
    if (ref && typeof ref === 'object') {
      ref.current = handle
    } else if (typeof ref === 'function') {
      ref(handle)
    }
    if (Array.isArray(node.children)) {
      for (const child of node.children) attachRefs(child)
    }
  }
  const React = {
    createElement: (type, props, ...children) => ({ type, props: props ?? {}, children }),
    useCallback(fn, deps) {
      const index = cursor++
      const prev = slots[index]
      if (prev && depsEqual(prev.deps, deps)) return prev.value
      slots[index] = { value: fn, deps }
      return fn
    },
    useMemo(fn, deps) {
      const index = cursor++
      const prev = slots[index]
      if (prev && depsEqual(prev.deps, deps)) return prev.value
      const value = fn()
      slots[index] = { value, deps }
      return value
    },
    useEffect(fn, deps) {
      const index = cursor++
      const prev = slots[index]
      if (prev && depsEqual(prev.deps, deps)) return
      slots[index] = {
        deps,
        effect: fn,
        ran: false,
        prevCleanup: prev && typeof prev.cleanup === 'function' ? prev.cleanup : undefined,
      }
    },
    useRef(init) {
      const index = cursor++
      if (!(index in slots)) slots[index] = { current: init }
      return slots[index]
    },
    useState(init) {
      const index = cursor++
      if (!(index in slots)) slots[index] = { value: typeof init === 'function' ? init() : init }
      const slot = slots[index]
      return [slot.value, (updater) => {
        slot.value = typeof updater === 'function' ? updater(slot.value) : updater
      }]
    },
  }
  const runCleanup = (slot) => {
    if (!slot || typeof slot.cleanup !== 'function') return
    const cleanup = slot.cleanup
    slot.cleanup = undefined
    cleanup()
  }
  return {
    React,
    render(fn, props) {
      cursor = 0
      const tree = fn(props)
      attachRefs(tree)
      for (const slot of slots) {
        if (slot && slot.effect && !slot.ran) {
          slot.ran = true
          const prevCleanup = slot.prevCleanup
          slot.prevCleanup = undefined
          if (typeof prevCleanup === 'function') prevCleanup()
          slot.cleanup = slot.effect()
        }
      }
      return tree
    },
    /** Simulate unmount: run every effect cleanup but keep slot state readable. */
    unmount() {
      for (const slot of slots) runCleanup(slot)
    },
    /** Simulate React StrictMode's mount -> cleanup -> mount cycle for effects. */
    strictRemount() {
      for (const slot of slots) runCleanup(slot)
      for (const slot of slots) {
        if (slot && slot.effect) slot.cleanup = slot.effect()
      }
    },
    focused: () => focusedNode,
    reset() {
      slots.length = 0
      cursor = 0
      focusedNode = null
    },
  }
}

function walk(node, visit, ancestors = []) {
  if (node === null || node === undefined || node === false || node === true) return
  if (Array.isArray(node)) {
    for (const item of node) walk(item, visit, ancestors)
    return
  }
  if (typeof node !== 'object' || !node.type) return
  visit(node, ancestors)
  const nextAncestors = ancestors.concat([node])
  if (Array.isArray(node.children)) {
    for (const child of node.children) walk(child, visit, nextAncestors)
  }
}

function findAll(tree, predicate) {
  const out = []
  walk(tree, (node, ancestors) => {
    if (predicate(node, ancestors)) out.push(node)
  })
  return out
}

function findOne(tree, predicate) {
  return findAll(tree, predicate)[0]
}

function textOf(node) {
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (Array.isArray(node)) return node.map(textOf).join('')
  if (node && node.type && Array.isArray(node.children)) return node.children.map(textOf).join('')
  return ''
}

function deferred() {
  /** @type {(value?: any) => void} */
  let resolve = () => {}
  /** @type {(reason?: any) => void} */
  let reject = () => {}
  const promise = new Promise((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

function flush() {
  return new Promise((resolve) => setImmediate(resolve))
}

/** @param {{ connection?: any, state?: any, locale?: string, mutate?: (ops: any, revision: any) => any }} [options] */
function mountPage(options = {}) {
  const connection = options.connection
  const hasState = Object.prototype.hasOwnProperty.call(options, 'state')
  const state = options.state
  const locale = options.locale === 'en' ? 'en' : options.locale === 'ru' ? 'ru' : 'zh'
  const rt = createTestRuntime()
  const { mod } = loadClientModule(rt.React)
  const { DcpConfigPage, dictionaries } = mod.__test
  const t = (key) => dictionaries[locale][key] ?? key
  const props = {
    t,
    state: hasState
      ? state
      : {
        status: 'ready',
        value: { thresholdRatio: 0.7, language: 'zh' },
        revision: 1,
        writable: true,
      },
    mutate: options.mutate ?? (async () => true),
    connection,
  }
  return {
    rt,
    mod,
    props,
    t,
    dictionaries,
    render: () => rt.render(DcpConfigPage, props),
  }
}

function rpcController() {
  const calls = []
  const connection = {
    rpc: {
      call: (api, method, payload) => {
        const d = deferred()
        calls.push({ api, method, payload, d })
        return d.promise
      },
    },
  }
  return { connection, calls }
}

function byTestId(tree, id) {
  return findOne(tree, (n) => n.props && n.props['data-testid'] === id)
}

function fieldInput(tree, key) {
  return findOne(tree, (n) => n.props && n.props['data-field'] === key)
}

function saveStatusNode(tree) {
  return findOne(tree, (n) => n.props && typeof n.props.className === 'string' && n.props.className.includes('dsh-dcp-save-status'))
}

function segButton(tree, fieldKey, value) {
  const row = findOne(tree, (n) => n.props && n.props['data-field-row'] === fieldKey)
  assert.ok(row, `${fieldKey} row must render`)
  return findOne(row, (n) => n.props && n.props['data-value'] === value)
}

function mountTagEditor(options = {}) {
  const rt = createTestRuntime()
  const { mod } = loadClientModule(rt.React)
  const { DcpConfigPage, dictionaries } = mod.__test
  const t = (key) => dictionaries.zh[key] ?? key
  const throwaway = rt.render(DcpConfigPage, {
    t,
    state: { status: 'ready', value: {}, revision: 1, writable: true },
    mutate: async () => true,
    connection: null,
  })
  const tagNode = findOne(throwaway, (n) => typeof n.type === 'function' && n.props && n.props.fieldKey === 'protectedTools')
  assert.ok(tagNode, 'DcpConfigPage must render a TagEditor for protectedTools')
  const TagEditor = tagNode.type
  rt.reset()
  let values = options.values ?? ['write', 'edit', 'apply_patch']
  const changes = []
  const props = {
    fieldKey: options.fieldKey ?? 'protectedTools',
    placeholder: 'placeholder',
    disabled: Boolean(options.disabled),
    t,
    onChange: (next) => {
      changes.push(next)
      values = next
    },
  }
  return {
    rt,
    t,
    changes,
    fieldKey: props.fieldKey,
    get values() { return values },
    render: () => rt.render(TagEditor, { ...props, values }),
  }
}

test('client/index.js registers plugins.bundle.config, main panel, and sidebar entry', () => {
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
  assert.ok(dictRegistered[0].dict.zh && dictRegistered[0].dict.en && dictRegistered[0].dict.ru)
  assert.deepEqual(Object.keys(dictRegistered[0].dict), ['zh', 'en', 'ru'])
  const registered = regs.map((r) => [r.opts.name, r.opts.key ?? r.opts.id])
  assert.deepEqual(registered, [
    ['plugins.bundle.config', '@aiwayds/dsh-dcp'],
    ['main', 'dsh-dcp'],
    ['sidebar.panellist', 'dsh-dcp'],
  ])
  assert.ok(!registered.some(([name]) => name === 'plugins.row.config'))
  const bundleEntry = regs.find((r) => r.opts.name === 'plugins.bundle.config')
  assert.equal(bundleEntry.opts.locale, 'dshDcp')
  const sidebarEntry = regs.find((r) => r.opts.name === 'sidebar.panellist')
  assert.equal(sidebarEntry.opts.label(), 'DCP')
  const iconEl = sidebarEntry.component({ size: 18 })
  assert.equal(iconEl.type, 'svg')
  assert.equal(iconEl.props.width, 18)
  for (const dispose of disposers) dispose()
})

test('client helpers: normalizeConfig, validateDraft, and diffOps', () => {
  const { mod } = loadClientModule()
  const { normalizeConfig, numericInputsOf, validateDraft, diffOps, dictionaries, PRESETS } = mod.__test
  const tEn = (key) => dictionaries.en[key] ?? key

  const def = normalizeConfig({})
  assert.equal(def.notice, false, 'client default notice matches NOTICE_DEFAULT = false')
  assert.equal(def.showInSidebar, true, 'client default showInSidebar is true')
  assert.equal(normalizeConfig({ showInSidebar: false }).showInSidebar, false)
  assert.deepEqual(diffOps({ showInSidebar: true }, { ...def, showInSidebar: false }), [
    { op: 'set', path: ['showInSidebar'], value: false },
  ])
  assert.equal(def.thresholdRatio, 0.9)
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

  // uiLanguage defaults to auto and diffs from/to auto without spurious ops
  assert.equal(def.uiLanguage, 'auto', 'client default uiLanguage is auto')
  assert.deepEqual(diffOps({}, def), [])
  assert.deepEqual(diffOps({}, { ...def, uiLanguage: 'ru' }), [
    { op: 'set', path: ['uiLanguage'], value: 'ru' },
  ])
  assert.deepEqual(diffOps({ uiLanguage: 'ru' }, { ...def, uiLanguage: 'auto' }), [
    { op: 'set', path: ['uiLanguage'], value: 'auto' },
  ])
  assert.deepEqual(diffOps({ uiLanguage: 'auto' }, def), [])
  const badLang = validateDraft({ ...def, uiLanguage: 'ja' }, numericInputsOf(def), tEn)
  assert.ok(badLang.errors.uiLanguage, 'invalid uiLanguage draft fails validation')
  assert.ok(badLang.errors.uiLanguage.includes('Invalid interface language'))
  assert.equal(validateDraft(def, numericInputsOf(def), tEn).errors.uiLanguage, undefined)
})

test('DcpConfigPage renders three tabs, all 23 fields without duplicates, and sections in order', () => {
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

  const sections = findAll(tree, (node) => node.type === 'section' && node.props && node.props['data-section'])
    .map((node) => node.props['data-section'])
  assert.deepEqual(sections, ['stats', 'presets', 'triggers', 'pruning', 'density', 'advanced'])

  const tabs = findAll(tree, (node) => node.props && node.props.role === 'tab')
  assert.equal(tabs.length, 3)
  assert.equal(findAll(tree, (node) => node.props && node.props.role === 'tablist').length, 1)
  assert.equal(findAll(tree, (node) => node.props && node.props['data-tab-panel']).length, 3)
  assert.equal(tabs[0].props['aria-selected'], 'true')
  assert.equal(tabs[1].props['aria-selected'], 'false')
  assert.equal(tabs[2].props['aria-selected'], 'false')

  const fieldRows = []
  walk(tree, (node, ancestors) => {
    if (!node.props || typeof node.props['data-field-row'] !== 'string') return
    const panel = [...ancestors].reverse().find((a) => a.props && a.props['data-tab-panel'])
    fieldRows.push({
      key: node.props['data-field-row'],
      tab: panel ? panel.props['data-tab-panel'] : null,
    })
  })
  const expectedStrategy = [
    'mode', 'thresholdRatio', 'headroomTokens', 'retainRatio', 'retainTokens', 'roundInterval',
    'onModelSwitch', 'modelSwitchMinTokens', 'pruneBeforeCompact', 'dedup', 'purgeErrors',
    'purgeErrorTurns', 'language', 'uiLanguage', 'tokenEstimate', 'notice',
  ]
  const expectedProtect = [
    'maxItems', 'maxItemChars', 'maxSummaryTokens', 'protectedTools', 'protectedFilePatterns',
    'maxOverflowRetries',
  ]
  const byTab = { status: [], strategy: [], protect: [] }
  for (const row of fieldRows) byTab[row.tab].push(row.key)
  assert.equal(fieldRows.length, 23)
  assert.deepEqual(byTab.status, ['showInSidebar'])
  assert.deepEqual(byTab.strategy, expectedStrategy)
  assert.deepEqual(byTab.protect, expectedProtect)
  const uniqueKeys = new Set(fieldRows.map((row) => row.key))
  assert.equal(uniqueKeys.size, 23)
  assert.deepEqual([...uniqueKeys].sort(), ['showInSidebar', ...expectedStrategy, ...expectedProtect].sort())

  const panel = mod.__test.DcpSidebarPanel({ ctx: null, t })
  assert.equal(panel.type, 'div')
  assert.equal(panel.props['data-dcp-sidebar-panel'], '')
  assert.equal(panel.children[0].props.header.type, 'header')
  assert.equal(textOf(panel.children[0].props.header), 'dsh-dcp 上下文压缩零 LLM 确定性压缩与表面剪枝；保存后立即生效，无需重启。')
})

test('tab switching and keyboard navigation update panels and selection', () => {
  const { rt, render } = mountPage({ connection: null })
  let tree = render()
  const statusPanel = () => findOne(tree, (n) => n.props && n.props.id === 'dsh-dcp-panel-status')
  const strategyPanel = () => findOne(tree, (n) => n.props && n.props.id === 'dsh-dcp-panel-strategy')
  const protectPanel = () => findOne(tree, (n) => n.props && n.props.id === 'dsh-dcp-panel-protect')
  const tabNode = (key) => findOne(tree, (n) => n.props && n.props.role === 'tab' && n.props.id === `dsh-dcp-tab-${key}`)
  assert.equal(statusPanel().props.hidden, undefined)
  assert.equal(strategyPanel().props.hidden, true)
  assert.equal(protectPanel().props.hidden, true)

  const strategyTab = tabNode('strategy')
  strategyTab.props.onClick()
  tree = render()
  assert.equal(statusPanel().props.hidden, true)
  assert.equal(strategyPanel().props.hidden, undefined)

  let prevented = false
  const strategyBefore = tabNode('strategy')
  const protectBefore = tabNode('protect')
  strategyBefore.props.onKeyDown({ key: 'ArrowRight', preventDefault: () => { prevented = true } })
  assert.ok(prevented)
  assert.equal(rt.focused(), protectBefore, 'ArrowRight moves focus to the next tab')
  tree = render()
  assert.equal(protectPanel().props.hidden, undefined)
  assert.equal(tabNode('protect').props['aria-selected'], 'true')

  // ArrowLeft moves back to the previous tab and focuses it.
  const protectBeforeLeft = tabNode('protect')
  const strategyBeforeLeft = tabNode('strategy')
  protectBeforeLeft.props.onKeyDown({ key: 'ArrowLeft', preventDefault: () => {} })
  assert.equal(rt.focused(), strategyBeforeLeft, 'ArrowLeft moves focus to the previous tab')
  tree = render()
  assert.equal(strategyPanel().props.hidden, undefined)
  assert.equal(tabNode('strategy').props['aria-selected'], 'true')

  // End jumps to the last tab and focuses it.
  const strategyBeforeEnd = tabNode('strategy')
  const protectBeforeEnd = tabNode('protect')
  strategyBeforeEnd.props.onKeyDown({ key: 'End', preventDefault: () => {} })
  assert.equal(rt.focused(), protectBeforeEnd, 'End moves focus to the last tab')
  tree = render()
  assert.equal(protectPanel().props.hidden, undefined)
  assert.equal(tabNode('protect').props['aria-selected'], 'true')

  // Home jumps to the first tab and focuses it.
  const protectBeforeHome = tabNode('protect')
  const statusBeforeHome = tabNode('status')
  protectBeforeHome.props.onKeyDown({ key: 'Home', preventDefault: () => {} })
  assert.equal(rt.focused(), statusBeforeHome, 'Home moves focus to the first tab')
  tree = render()
  assert.equal(statusPanel().props.hidden, undefined)
  assert.equal(tabNode('status').props['aria-selected'], 'true')

  // ArrowLeft from the first tab wraps to the last tab and focuses it.
  const statusBeforeWrap = tabNode('status')
  const protectBeforeWrap = tabNode('protect')
  statusBeforeWrap.props.onKeyDown({ key: 'ArrowLeft', preventDefault: () => {} })
  assert.equal(rt.focused(), protectBeforeWrap, 'ArrowLeft wraps focus to the last tab')
  tree = render()
  assert.equal(protectPanel().props.hidden, undefined)
  assert.equal(tabNode('protect').props['aria-selected'], 'true')
})

test('advanced retry validation errors render inline with aria-invalid and visible feedback', () => {
  const { render } = mountPage({ connection: null })
  let tree = render()
  const protectTab = findOne(tree, (n) => n.props && n.props.role === 'tab' && n.props.id === 'dsh-dcp-tab-protect')
  protectTab.props.onClick()
  tree = render()

  for (const key of ['maxOverflowRetries']) {
    const input = findOne(tree, (n) => n.props && n.props['data-field'] === key)
    assert.ok(input, `${key} input must render`)
    input.props.onChange({ target: { value: '-1' } })
  }
  tree = render()

  for (const key of ['maxOverflowRetries']) {
    const input = findOne(tree, (n) => n.props && n.props['data-field'] === key)
    assert.equal(input.props['aria-invalid'], 'true')
    const row = findOne(tree, (n) => n.props && n.props['data-field-row'] === key)
    assert.ok(row)
    const feedback = findOne(row, (n) => n.props && n.props.id === `dsh-dcp-fb-${key}`)
    assert.ok(feedback, `${key} feedback node must render`)
    assert.equal(feedback.props.role, 'status')
    assert.equal(textOf(feedback), '请输入 0 或正整数。')
    assert.ok(feedback.props.className.includes('dsh-dcp-fb-err'))
  }
  const status = findOne(tree, (n) => n.props && n.props.role === 'status' && n.props.className && n.props.className.includes('dsh-dcp-save-status'))
  assert.equal(textOf(status), '请先修正上方标红的配置项。')
  const save = findOne(tree, (n) => n.props && n.props['data-testid'] === 'dcp-save')
  assert.equal(save.props.disabled, true)
})

test('stats area distinguishes loading, ready, empty, failed, stale, and unavailable', async () => {
  // loading (first render before RPC settles)
  {
    const { connection, calls } = rpcController()
    const { render } = mountPage({ connection })
    let tree = render()
    const loading = findOne(tree, (n) => n.props && n.props['data-stats-state'] === 'loading')
    assert.ok(loading)
    assert.equal(loading.props.role, 'status')
    assert.ok(textOf(loading).includes('读取中…'))
    assert.equal(calls.length, 1)
    assert.equal(calls[0].method, 'dsh-dcp/stats')
    const refresh = findOne(tree, (n) => n.props && n.props['data-testid'] === 'dcp-stats-refresh')
    assert.equal(refresh.props.disabled, undefined)
    assert.equal(refresh.props['aria-disabled'], 'true')
    assert.equal(textOf(refresh), '刷新中…')
  }

  // ready + content details
  {
    const { connection, calls } = rpcController()
    const { render } = mountPage({ connection })
    let tree = render()
    calls[0].d.resolve({
      ok: true,
      value: {
        stats: { compactions: 128, shadowedTokens: 482300, prunedTools: 37, prunedTokens: 91240, lastAt: Date.UTC(2026, 11, 22, 10, 42, 18) },
        perSession: Array.from({ length: 12 }, (_, i) => ({ id: `sess-${i + 1}`, compactions: 12 - i, shadowedTokens: 48200 - i * 2300 })),
      },
    })
    await calls[0].d.promise
    tree = render()
    const ready = findOne(tree, (n) => n.props && n.props['data-stats-state'] === 'ready')
    assert.ok(ready)
    assert.ok(textOf(ready).includes('482,300'))
    const badges = findAll(ready, (n) => n.type === 'li' && n.props && n.props.className === 'dsh-dcp-session-badge')
    assert.equal(badges.length, 8)
    assert.ok(textOf(ready).includes('另有 4 个会话未显示'))
    assert.ok(!textOf(tree).includes('节省 LLM 摘要调用'))
    assert.ok(!textOf(tree).includes('LLM calls avoided'))
    assert.ok(!textOf(tree).includes('上次更新'))
    assert.ok(textOf(ready).includes('上次操作'))
    const topRefresh = findOne(tree, (n) => n.props && n.props['data-testid'] === 'dcp-stats-refresh')
    assert.ok(topRefresh)
    assert.equal(topRefresh.props['aria-disabled'], undefined)
  }

  // empty result (RPC ok but no stats payload)
  {
    const { connection, calls } = rpcController()
    const { render } = mountPage({ connection })
    render()
    calls[0].d.resolve({ ok: true, value: { perSession: [] } })
    await calls[0].d.promise
    const tree = render()
    const empty = findOne(tree, (n) => n.props && n.props['data-stats-state'] === 'empty')
    assert.ok(empty)
    assert.ok(textOf(empty).includes('暂无状态数据'))
    assert.ok(findOne(empty, (n) => n.props && n.props['data-testid'] === 'dcp-stats-reload'))
    assert.equal(findOne(tree, (n) => n.props && n.props['data-testid'] === 'dcp-stats-refresh'), undefined)
  }

  // first failure (no previous data)
  {
    const { connection, calls } = rpcController()
    const { render } = mountPage({ connection })
    render()
    calls[0].d.reject(new Error('连接超时'))
    await calls[0].d.promise.catch(() => {})
    const tree = render()
    const failed = findOne(tree, (n) => n.props && n.props['data-stats-state'] === 'failed')
    assert.ok(failed)
    assert.ok(textOf(failed).includes('读取运行状态失败：连接超时'))
    assert.ok(textOf(failed).includes('请检查连接后重试。'))
    assert.ok(findOne(failed, (n) => n.props && n.props['data-testid'] === 'dcp-stats-retry'))
    assert.equal(findOne(tree, (n) => n.props && n.props['data-testid'] === 'dcp-stats-refresh'), undefined)
    assert.ok(!textOf(tree).includes('上次更新'))
  }

  // stale: refresh after data keeps old metrics and shows error banner
  {
    const { connection, calls } = rpcController()
    const { render } = mountPage({ connection })
    let tree = render()
    calls[0].d.resolve({
      ok: true,
      value: {
        stats: { compactions: 9, shadowedTokens: 100, prunedTools: 2, prunedTokens: 3, lastAt: null },
        perSession: [],
      },
    })
    await calls[0].d.promise
    tree = render()
    assert.ok(findOne(tree, (n) => n.props && n.props['data-stats-state'] === 'ready'))
    const refresh = findOne(tree, (n) => n.props && n.props['data-testid'] === 'dcp-stats-refresh')
    refresh.props.onClick()
    assert.equal(calls.length, 2)
    tree = render()
    const loadingRefresh = findOne(tree, (n) => n.props && n.props['data-testid'] === 'dcp-stats-refresh')
    assert.equal(loadingRefresh.props['aria-disabled'], 'true')
    loadingRefresh.props.onClick()
    assert.equal(calls.length, 2)
    calls[1].d.reject(new Error('timeout'))
    await calls[1].d.promise.catch(() => {})
    tree = render()
    const stale = findOne(tree, (n) => n.props && n.props['data-stats-state'] === 'stale')
    assert.ok(stale)
    const banner = findOne(tree, (n) => n.props && n.props.role === 'alert')
    assert.ok(banner)
    assert.equal(textOf(banner).includes('刷新失败，当前显示的是上次成功读取的数据。'), true)
    assert.ok(findOne(banner, (n) => n.props && n.props['data-testid'] === 'dcp-stats-retry'))
    assert.equal(findOne(tree, (n) => n.props && n.props['data-testid'] === 'dcp-stats-refresh'), undefined)
    assert.ok(textOf(stale).includes('9'))
    assert.ok(textOf(stale).includes('暂无活跃会话'))
    assert.ok(textOf(stale).includes('暂无记录'))
    assert.ok(!textOf(tree).includes('上次更新'))
  }

  // unavailable (no connection): no refresh button
  {
    const { render } = mountPage({ connection: null })
    render()
    const tree = render()
    const unavailable = findOne(tree, (n) => n.props && n.props['data-stats-state'] === 'unavailable')
    assert.ok(unavailable)
    assert.ok(textOf(unavailable).includes('当前环境未连接实时统计接口'))
    assert.equal(findOne(tree, (n) => n.props && n.props['data-testid'] === 'dcp-stats-refresh'), undefined)
  }
})

test('refresh/retry/reload keep focus and block duplicate in-flight requests', async () => {
  // Context retry (failed -> loading): focus moves to the loading-area refresh button.
  {
    const { connection, calls } = rpcController()
    const { render, rt } = mountPage({ connection })
    render()
    calls[0].d.reject(new Error('timeout'))
    await calls[0].d.promise.catch(() => {})
    let tree = render()
    const retry = findOne(tree, (n) => n.props && n.props['data-testid'] === 'dcp-stats-retry')
    assert.ok(retry)
    retry.props.onClick()
    retry.props.onClick()
    assert.equal(calls.length, 2, 'duplicate retry clicks must not issue another RPC')
    tree = render()
    const loadingRefresh = findOne(tree, (n) => n.props && n.props['data-testid'] === 'dcp-stats-refresh')
    assert.ok(loadingRefresh)
    assert.equal(loadingRefresh.props['aria-disabled'], 'true')
    assert.equal(rt.focused(), loadingRefresh)
    calls[1].d.resolve({ ok: true, value: { stats: { compactions: 1, shadowedTokens: 2, prunedTools: 0, prunedTokens: 0, lastAt: null }, perSession: [] } })
    await calls[1].d.promise
    tree = render()
    assert.ok(findOne(tree, (n) => n.props && n.props['data-stats-state'] === 'ready'))
  }

  // Empty-state reload restores focus too.
  {
    const { connection, calls } = rpcController()
    const { render, rt } = mountPage({ connection })
    render()
    calls[0].d.resolve({ ok: true, value: { perSession: [] } })
    await calls[0].d.promise
    let tree = render()
    const reload = findOne(tree, (n) => n.props && n.props['data-testid'] === 'dcp-stats-reload')
    assert.ok(reload)
    reload.props.onClick()
    reload.props.onClick()
    assert.equal(calls.length, 2, 'duplicate reload clicks must not issue another RPC')
    tree = render()
    const loadingRefresh = findOne(tree, (n) => n.props && n.props['data-testid'] === 'dcp-stats-refresh')
    assert.ok(loadingRefresh)
    assert.equal(rt.focused(), loadingRefresh)
    calls[1].d.resolve({ ok: true, value: { stats: { compactions: 1, shadowedTokens: 2, prunedTools: 0, prunedTokens: 0, lastAt: null }, perSession: [] } })
    await calls[1].d.promise
    tree = render()
    assert.ok(findOne(tree, (n) => n.props && n.props['data-stats-state'] === 'ready'))
  }

  // Stale-banner retry restores focus too.
  {
    const { connection, calls } = rpcController()
    const { render, rt } = mountPage({ connection })
    render()
    calls[0].d.resolve({ ok: true, value: { stats: { compactions: 1, shadowedTokens: 2, prunedTools: 0, prunedTokens: 0, lastAt: null }, perSession: [] } })
    await calls[0].d.promise
    let tree = render()
    findOne(tree, (n) => n.props && n.props['data-testid'] === 'dcp-stats-refresh').props.onClick()
    tree = render()
    calls[1].d.reject(new Error('timeout'))
    await calls[1].d.promise.catch(() => {})
    tree = render()
    const retry = findOne(tree, (n) => n.props && n.props['data-testid'] === 'dcp-stats-retry')
    assert.ok(retry)
    retry.props.onClick()
    tree = render()
    const loadingRefresh = findOne(tree, (n) => n.props && n.props['data-testid'] === 'dcp-stats-refresh')
    assert.ok(loadingRefresh)
    assert.equal(rt.focused(), loadingRefresh)
    assert.equal(calls.length, 3)
  }

  // Top refresh: aria-disabled during loading, duplicate clicks ignored.
  {
    const { connection, calls } = rpcController()
    const { render } = mountPage({ connection })
    let tree = render()
    calls[0].d.resolve({ ok: true, value: { stats: { compactions: 1, shadowedTokens: 2, prunedTools: 0, prunedTokens: 0, lastAt: null }, perSession: [] } })
    await calls[0].d.promise
    tree = render()
    const refresh = findOne(tree, (n) => n.props && n.props['data-testid'] === 'dcp-stats-refresh')
    assert.equal(refresh.props['aria-disabled'], undefined)
    refresh.props.onClick()
    assert.equal(calls.length, 2)
    tree = render()
    const loadingRefresh = findOne(tree, (n) => n.props && n.props['data-testid'] === 'dcp-stats-refresh')
    assert.equal(loadingRefresh.props['aria-disabled'], 'true')
    assert.equal(loadingRefresh.props.disabled, undefined)
    loadingRefresh.props.onClick()
    assert.equal(calls.length, 2)
  }
})

test('threshold ratio slider and percent keep the last valid value on invalid input', () => {
  const { render } = mountPage({ connection: null })
  let tree = render()
  const input = () => findOne(tree, (n) => n.props && n.props['data-field'] === 'thresholdRatio')
  const range = () => findOne(tree, (n) => n.type === 'input' && n.props && n.props.type === 'range')
  const percent = () => findOne(tree, (n) => n.props && n.props.className && n.props.className.includes('dsh-dcp-percent'))
  assert.equal(range().props.value, 0.7)
  assert.equal(textOf(percent()), '70%')

  input().props.onChange({ target: { value: '1.5' } })
  tree = render()
  assert.equal(input().props['aria-invalid'], 'true')
  assert.equal(range().props['aria-invalid'], 'true')
  assert.equal(range().props.value, 0.7)
  assert.equal(textOf(percent()), '70%')
  assert.ok(percent().props.className.includes('is-err'))
  assert.ok(!textOf(tree).includes('150%'))

  input().props.onChange({ target: { value: '0.9' } })
  tree = render()
  assert.equal(input().props['aria-invalid'], 'false')
  assert.equal(range().props['aria-invalid'], 'false')
  assert.equal(range().props.value, 0.9)
  assert.equal(textOf(percent()), '90%')
  assert.ok(!percent().props.className.includes('is-err'))

  input().props.onChange({ target: { value: '1.5' } })
  tree = render()
  assert.equal(input().props['aria-invalid'], 'true')
  assert.equal(range().props.value, 0.9)
  assert.equal(textOf(percent()), '90%')
  assert.ok(percent().props.className.includes('is-err'))

  input().props.onChange({ target: { value: '0.01' } })
  tree = render()
  assert.equal(input().props['aria-invalid'], 'true')
  assert.equal(range().props.value, 0.9)
  assert.equal(textOf(percent()), '90%')
})

test('tag editor rows are wide, use host clearance, and avoid prototype theme hooks', () => {
  const { render } = mountPage({ connection: null })
  const tree = render()
  const tagRows = findAll(tree, (n) => n.props && typeof n.props['data-field-row'] === 'string' && (n.props.className || '').includes('is-tags'))
  assert.deepEqual(tagRows.map((n) => n.props['data-field-row']), ['protectedTools', 'protectedFilePatterns'])
  assert.ok(clientSource.includes('.dsh-dcp-field-row.is-tags'))
  assert.ok(clientSource.includes('flex: 1 1 360px'))
  assert.ok(clientSource.includes('var(--dsh-frame-top-clearance, 0px)'))
  assert.ok(!clientSource.includes('--frame-top-clearance'))
  assert.ok(!clientSource.includes('data-theme'))
})

test('switches are native role=switch buttons with boolean aria-checked and localized on/off text', () => {
  for (const [locale, onText, offText] of [['zh', '开', '关'], ['en', 'On', 'Off'], ['ru', 'Вкл.', 'Выкл.']]) {
    const { render } = mountPage({ connection: null, locale })
    const tree = render()
    const switches = findAll(tree, (n) => n.props && n.props.role === 'switch')
    assert.equal(switches.length, 5)
    for (const sw of switches) {
      assert.equal(sw.type, 'button')
      assert.equal(typeof sw.props['aria-checked'], 'boolean')
      const label = textOf(sw)
      const expected = sw.props['aria-checked'] ? onText : offText
      assert.equal(label, expected, `switch text (${locale}) must follow dictionary`)
    }
  }
})

test('i18n zh/en key sets match, new keys exist, unused key is removed', () => {
  const { mod } = loadClientModule()
  const { dictionaries } = mod.__test
  const zhKeys = Object.keys(dictionaries.zh).sort()
  const enKeys = Object.keys(dictionaries.en).sort()
  assert.deepEqual(zhKeys, enKeys)
  for (const key of zhKeys) {
    assert.equal(typeof dictionaries.zh[key], 'string', `zh.${key}`)
    assert.ok(dictionaries.zh[key].length > 0, `zh.${key} must be non-empty`)
    assert.equal(typeof dictionaries.en[key], 'string', `en.${key}`)
    assert.ok(dictionaries.en[key].length > 0, `en.${key} must be non-empty`)
  }
  const newKeys = [
    'tabStatus', 'tabStrategy', 'tabProtect', 'statsLoading', 'statsLoadFailed',
    'statsLoadFailedHint', 'statsStaleNotice', 'statsRetry', 'statsReload', 'statsEmptyTitle',
    'statsEmptyDesc', 'statsSessionsEmpty', 'statsSessionsOverflow', 'formLoading',
  ]
  for (const key of newKeys) {
    assert.ok(Object.prototype.hasOwnProperty.call(dictionaries.zh, key), `zh.${key} must exist`)
    assert.ok(Object.prototype.hasOwnProperty.call(dictionaries.en, key), `en.${key} must exist`)
  }
  assert.ok(!('statsAvoided' in dictionaries.zh))
  assert.ok(!('statsAvoided' in dictionaries.en))
  assert.ok(!('lastUpdated' in dictionaries.zh))
  assert.ok(!('lastUpdated' in dictionaries.en))
  assert.equal(dictionaries.zh.statsStaleNotice, '刷新失败，当前显示的是上次成功读取的数据。')
  assert.equal(dictionaries.en.statsStaleNotice, 'Refresh failed. Showing data from the last successful fetch.')
  assert.ok(!('pruneOn' in dictionaries.zh))
  assert.ok(!('pruneOff' in dictionaries.zh))
  assert.ok(!('summaryLine' in dictionaries.zh))
  assert.ok(!('roundOff' in dictionaries.zh))
})

test('i18n ru dictionary mirrors en keys, placeholders, and localized strings', () => {
  const { mod } = loadClientModule()
  const { dictionaries } = mod.__test
  const en = dictionaries.en
  const ru = dictionaries.ru
  assert.ok(ru, 'ru dictionary must be registered')
  const enKeys = Object.keys(en)
  assert.deepEqual(Object.keys(ru), enKeys, 'ru key order must match en')
  // Language-neutral values: brand names and language endonyms.
  const neutral = new Map([
    ['langZh', 'language endonym "中文 (zh)" is identical in every locale'],
    ['langEn', 'language endonym "English (en)" is identical in every locale'],
    ['langRu', 'language endonym "Русский (ru)" is identical in every locale'],
    ['coexistCompactOwnerMine', 'plugin brand name "dsh-dcp" is language-neutral'],
    ['coexistCompactMine', '"dsh-dcp" is the owner shown after the fixed "/compact: " prefix'],
  ])
  const CYRILLIC = /[\u0400-\u04FF]/
  const placeholders = (value) => (value.match(/\{\w+\}/g) ?? []).sort()
  for (const key of enKeys) {
    assert.equal(typeof ru[key], 'string', `ru.${key}`)
    assert.ok(ru[key].length > 0, `ru.${key} must be non-empty`)
    assert.deepEqual(placeholders(ru[key]), placeholders(en[key]), `ru.${key} placeholders must match en`)
    if (neutral.has(key)) continue
    assert.notEqual(ru[key], en[key], `ru.${key} must differ from en`)
    assert.ok(CYRILLIC.test(ru[key]), `ru.${key} must contain Cyrillic`)
  }
})

test('locale/ru.json metadata matches en/zh shape and its detail page exists', () => {
  const readLocale = (name) => JSON.parse(readFileSync(path.join(repoRoot, 'locale', `${name}.json`), 'utf8'))
  const en = readLocale('en')
  const zh = readLocale('zh')
  const ru = readLocale('ru')
  assert.deepEqual(Object.keys(ru), Object.keys(en))
  assert.deepEqual(Object.keys(ru.meta), Object.keys(en.meta))
  assert.deepEqual(Object.keys(ru.meta), Object.keys(zh.meta))
  assert.equal(ru.meta.title, en.meta.title)
  assert.equal(ru.meta.detail, 'detail/DETAIL.ru.md')
  for (const [name, locale] of [['en', en], ['zh', zh], ['ru', ru]]) {
    for (const key of Object.keys(locale.meta)) {
      assert.equal(typeof locale.meta[key], 'string', `${name}.meta.${key}`)
    }
    assert.ok(locale.meta.title.trim().length > 0, `${name}.meta.title must be non-empty`)
    assert.ok(locale.meta.description.trim().length > 0, `${name}.meta.description must be non-empty`)
    assert.ok(existsSync(path.join(repoRoot, locale.meta.detail)), `${name}.meta.detail must exist in the repo`)
  }
})

test('save success and discard restore focus to the save status only after commit', async () => {
  // Discard: handler only schedules focus; the effect runs after the rerender commits.
  {
    const { render, rt } = mountPage({ connection: null })
    let tree = render()
    const input = findOne(tree, (n) => n.props && n.props['data-field'] === 'roundInterval')
    input.props.onChange({ target: { value: '35' } })
    tree = render()
    const discard = findOne(tree, (n) => n.props && n.props['data-testid'] === 'dcp-discard')
    assert.ok(discard)
    discard.props.onClick()
    assert.equal(rt.focused(), null, 'discard must not focus synchronously before render')
    tree = render()
    const status = findOne(tree, (n) => n.props && n.props.className && n.props.className.includes('dsh-dcp-save-status'))
    assert.equal(rt.focused(), status)
  }

  // Save success: mutate resolves later; restore happens after the saved render commits.
  {
    const gate = deferred()
    const calls = []
    const { render, rt } = mountPage({
      connection: null,
      mutate: (ops, revision) => {
        calls.push({ ops, revision })
        return gate.promise
      },
    })
    let tree = render()
    const input = findOne(tree, (n) => n.props && n.props['data-field'] === 'roundInterval')
    input.props.onChange({ target: { value: '35' } })
    tree = render()
    const save = findOne(tree, (n) => n.props && n.props['data-testid'] === 'dcp-save')
    save.props.onClick()
    tree = render()
    assert.equal(rt.focused(), null, 'save must not focus synchronously while in flight')
    gate.resolve(true)
    await gate.promise
    await flush()
    tree = render()
    const status = findOne(tree, (n) => n.props && n.props.className && n.props.className.includes('dsh-dcp-save-status'))
    assert.equal(rt.focused(), status)
  }
})

test('focus restoration branches on the real document.activeElement state', async () => {
  const body = { tagName: 'BODY', isConnected: true }
  const setActiveElement = (activeElement) => {
    globalThis.document = { activeElement, body }
  }
  const findStatus = (tree) => findOne(tree, (n) => n.props && typeof n.props.className === 'string' && n.props.className.includes('dsh-dcp-save-status'))
  const changeInput = (tree) => {
    const input = findOne(tree, (n) => n.props && n.props['data-field'] === 'roundInterval')
    input.props.onChange({ target: { value: '35' } })
  }
  try {
    // Live, connected activeElement -> focus is not lost, discard must not steal it.
    {
      setActiveElement({ isConnected: true, tagName: 'BUTTON' })
      const { render, rt } = mountPage({ connection: null })
      let tree = render()
      changeInput(tree)
      tree = render()
      findOne(tree, (n) => n.props && n.props['data-testid'] === 'dcp-discard').props.onClick()
      tree = render()
      assert.equal(rt.focused(), null, 'discard must not steal focus while activeElement is still connected')
    }

    // activeElement collapsed to body -> focus lost, restore to status.
    {
      setActiveElement(body)
      const { render, rt } = mountPage({ connection: null })
      let tree = render()
      changeInput(tree)
      tree = render()
      findOne(tree, (n) => n.props && n.props['data-testid'] === 'dcp-discard').props.onClick()
      tree = render()
      assert.equal(rt.focused(), findStatus(tree), 'discard restores focus when activeElement is body')
    }

    // Detached activeElement (isConnected=false) counts as lost too.
    {
      setActiveElement({ isConnected: false, tagName: 'BUTTON' })
      const { render, rt } = mountPage({ connection: null })
      let tree = render()
      changeInput(tree)
      tree = render()
      findOne(tree, (n) => n.props && n.props['data-testid'] === 'dcp-discard').props.onClick()
      tree = render()
      assert.equal(rt.focused(), findStatus(tree), 'discard restores focus when activeElement is disconnected')
    }

    // Save success with a still-connected activeElement -> no focus grab.
    {
      setActiveElement({ isConnected: true, tagName: 'BUTTON' })
      const gate = deferred()
      const { render, rt } = mountPage({ connection: null, mutate: () => gate.promise })
      let tree = render()
      changeInput(tree)
      tree = render()
      findOne(tree, (n) => n.props && n.props['data-testid'] === 'dcp-save').props.onClick()
      tree = render()
      gate.resolve(true)
      await gate.promise
      await flush()
      tree = render()
      assert.equal(rt.focused(), null, 'save must not steal focus while activeElement is still connected')
    }

    // Save success with activeElement lost -> restore to status.
    {
      setActiveElement({ isConnected: false, tagName: 'BUTTON' })
      const gate = deferred()
      const { render, rt } = mountPage({ connection: null, mutate: () => gate.promise })
      let tree = render()
      changeInput(tree)
      tree = render()
      findOne(tree, (n) => n.props && n.props['data-testid'] === 'dcp-save').props.onClick()
      tree = render()
      gate.resolve(true)
      await gate.promise
      await flush()
      tree = render()
      assert.equal(rt.focused(), findStatus(tree), 'save restores focus when activeElement is disconnected')
    }
  } finally {
    delete globalThis.document
  }
})

test('failed retry/reload again keeps focus on the context button instead of BODY', async () => {
  // failed -> retry -> failed again
  {
    const { connection, calls } = rpcController()
    const { render, rt } = mountPage({ connection })
    render()
    calls[0].d.reject(new Error('timeout'))
    await calls[0].d.promise.catch(() => {})
    let tree = render()
    findOne(tree, (n) => n.props && n.props['data-testid'] === 'dcp-stats-retry').props.onClick()
    tree = render()
    assert.equal(rt.focused().props['data-testid'], 'dcp-stats-refresh')
    calls[1].d.reject(new Error('timeout again'))
    await calls[1].d.promise.catch(() => {})
    tree = render()
    const retryAgain = findOne(tree, (n) => n.props && n.props['data-testid'] === 'dcp-stats-retry')
    assert.ok(retryAgain)
    assert.equal(rt.focused(), retryAgain)
    const title = findOne(tree, (n) => n.props && n.props.className && n.props.className.includes('dsh-dcp-state-title'))
    assert.equal(title.props.tabIndex, -1)
  }

  // empty -> reload -> empty again
  {
    const { connection, calls } = rpcController()
    const { render, rt } = mountPage({ connection })
    render()
    calls[0].d.resolve({ ok: true, value: { perSession: [] } })
    await calls[0].d.promise
    let tree = render()
    findOne(tree, (n) => n.props && n.props['data-testid'] === 'dcp-stats-reload').props.onClick()
    tree = render()
    assert.equal(rt.focused().props['data-testid'], 'dcp-stats-refresh')
    calls[1].d.resolve({ ok: true, value: { perSession: [] } })
    await calls[1].d.promise
    tree = render()
    const reloadAgain = findOne(tree, (n) => n.props && n.props['data-testid'] === 'dcp-stats-reload')
    assert.ok(reloadAgain)
    assert.equal(rt.focused(), reloadAgain)
  }

  // stale -> retry -> stale again
  {
    const { connection, calls } = rpcController()
    const { render, rt } = mountPage({ connection })
    render()
    calls[0].d.resolve({ ok: true, value: { stats: { compactions: 1, shadowedTokens: 2, prunedTools: 0, prunedTokens: 0, lastAt: null }, perSession: [] } })
    await calls[0].d.promise
    let tree = render()
    findOne(tree, (n) => n.props && n.props['data-testid'] === 'dcp-stats-refresh').props.onClick()
    tree = render()
    calls[1].d.reject(new Error('timeout'))
    await calls[1].d.promise.catch(() => {})
    tree = render()
    findOne(tree, (n) => n.props && n.props['data-testid'] === 'dcp-stats-retry').props.onClick()
    tree = render()
    assert.equal(rt.focused().props['data-testid'], 'dcp-stats-refresh')
    calls[2].d.reject(new Error('timeout again'))
    await calls[2].d.promise.catch(() => {})
    tree = render()
    const retryAgain = findOne(tree, (n) => n.props && n.props['data-testid'] === 'dcp-stats-retry')
    assert.ok(retryAgain)
    assert.equal(rt.focused(), retryAgain)
    assert.equal(findOne(tree, (n) => n.props && n.props['data-stats-state'] === 'stale') !== undefined, true)
  }
})

test('save during in-flight stats queues a follow-up fetch; hung RPC times out and unlocks refresh', async () => {
  // Save success while initial stats fetch is still in flight.
  {
    const { connection, calls } = rpcController()
    const { render } = mountPage({ connection, mutate: async () => true })
    let tree = render()
    assert.equal(calls.length, 1)
    const input = findOne(tree, (n) => n.props && n.props['data-field'] === 'roundInterval')
    input.props.onChange({ target: { value: '35' } })
    tree = render()
    findOne(tree, (n) => n.props && n.props['data-testid'] === 'dcp-save').props.onClick()
    await flush()
    assert.equal(calls.length, 1)
    calls[0].d.resolve({
      ok: true,
      value: { stats: { compactions: 1, shadowedTokens: 2, prunedTools: 0, prunedTokens: 0, lastAt: null }, perSession: [] },
    })
    await calls[0].d.promise
    await flush()
    assert.equal(calls.length, 2, 'pending save-triggered refresh must be sent after in-flight fetch settles')
    calls[1].d.resolve({
      ok: true,
      value: { stats: { compactions: 2, shadowedTokens: 4, prunedTools: 0, prunedTokens: 0, lastAt: null }, perSession: [] },
    })
    await calls[1].d.promise
    tree = render()
    const ready = findOne(tree, (n) => n.props && n.props['data-stats-state'] === 'ready')
    assert.ok(ready)
    assert.ok(textOf(ready).includes('2'))
  }

  // Hung RPC times out, falls back to failed with localized fallback text, and unlocks retry.
  {
    mock.timers.enable({ apis: ['setTimeout'] })
    try {
      const { connection, calls } = rpcController()
      const { render, mod } = mountPage({ connection })
      const { STATS_RPC_TIMEOUT_MS } = mod.__test
      let tree = render()
      assert.equal(calls.length, 1)
      assert.ok(findOne(tree, (n) => n.props && n.props['data-stats-state'] === 'loading'))
      mock.timers.tick(STATS_RPC_TIMEOUT_MS + 1)
      await flush()
      tree = render()
      const failed = findOne(tree, (n) => n.props && n.props['data-stats-state'] === 'failed')
      assert.ok(failed)
      assert.ok(textOf(failed).includes('读取运行状态失败：未知错误'))
      const retry = findOne(failed, (n) => n.props && n.props['data-testid'] === 'dcp-stats-retry')
      assert.ok(retry)
      retry.props.onClick()
      assert.equal(calls.length, 2, 'timed-out in-flight flag must reset so refresh/retry works again')
      tree = render()
      assert.ok(findOne(tree, (n) => n.props && n.props['data-stats-state'] === 'loading'))
    } finally {
      mock.timers.reset()
    }
  }
})

test('late stats result after a timeout is ignored', async () => {
  mock.timers.enable({ apis: ['setTimeout'] })
  try {
    const { connection, calls } = rpcController()
    const { render, mod } = mountPage({ connection })
    const { STATS_RPC_TIMEOUT_MS } = mod.__test
    let tree = render()
    assert.equal(calls.length, 1)
    mock.timers.tick(STATS_RPC_TIMEOUT_MS + 1)
    await flush()
    tree = render()
    assert.ok(findOne(tree, (n) => n.props && n.props['data-stats-state'] === 'failed'))

    calls[0].d.resolve({
      ok: true,
      value: { stats: { compactions: 9, shadowedTokens: 1, prunedTools: 0, prunedTokens: 0, lastAt: null }, perSession: [] },
    })
    await calls[0].d.promise
    await flush()
    tree = render()
    assert.ok(findOne(tree, (n) => n.props && n.props['data-stats-state'] === 'failed'), 'late result must not replace the timed-out state')
    assert.equal(findOne(tree, (n) => n.props && n.props['data-stats-state'] === 'ready'), undefined)
    assert.equal(calls.length, 1, 'late result must not trigger a refetch')
  } finally {
    mock.timers.reset()
  }
})

test('stats refetch queued by a connection swap uses the latest connection', async () => {
  const first = rpcController()
  const second = rpcController()
  const { render, props } = mountPage({ connection: first.connection })
  let tree = render()
  assert.equal(first.calls.length, 1)
  assert.equal(second.calls.length, 0)

  props.connection = second.connection
  tree = render()
  assert.equal(second.calls.length, 0, 'new connection waits for the in-flight fetch to settle')

  first.calls[0].d.resolve({
    ok: true,
    value: { stats: { compactions: 1, shadowedTokens: 0, prunedTools: 0, prunedTokens: 0, lastAt: null }, perSession: [] },
  })
  await first.calls[0].d.promise
  await flush()
  assert.equal(first.calls.length, 1, 'old connection must not be hit again')
  assert.equal(second.calls.length, 1, 'queued refetch must hit the new connection')

  second.calls[0].d.resolve({
    ok: true,
    value: { stats: { compactions: 2, shadowedTokens: 0, prunedTools: 0, prunedTokens: 0, lastAt: null }, perSession: [] },
  })
  await second.calls[0].d.promise
  await flush()
  tree = render()
  assert.ok(findOne(tree, (n) => n.props && n.props['data-stats-state'] === 'ready'))
})

test('StrictMode effect double-invoke does not send a duplicate stats RPC', async () => {
  const { connection, calls } = rpcController()
  const { render, rt } = mountPage({ connection })
  render()
  assert.equal(calls.length, 1)
  rt.strictRemount()
  assert.equal(calls.length, 1, 'effect re-run over the same connection must not queue another RPC')
  calls[0].d.resolve({
    ok: true,
    value: { stats: { compactions: 1, shadowedTokens: 0, prunedTools: 0, prunedTokens: 0, lastAt: null }, perSession: [] },
  })
  await calls[0].d.promise
  await flush()
  render()
  assert.equal(calls.length, 1, 'settled fetch must not trigger a queued follow-up RPC')
})

test('unmounting the config page clears the stats timeout timer and ignores late results', async () => {
  mock.timers.enable({ apis: ['setTimeout'] })
  try {
    const { connection, calls } = rpcController()
    const { render, rt, mod } = mountPage({ connection })
    const { STATS_RPC_TIMEOUT_MS } = mod.__test
    let tree = render()
    assert.ok(findOne(tree, (n) => n.props && n.props['data-stats-state'] === 'loading'))

    rt.unmount()
    await flush()
    mock.timers.tick(STATS_RPC_TIMEOUT_MS + 1)
    await flush()
    calls[0].d.resolve({
      ok: true,
      value: { stats: { compactions: 3, shadowedTokens: 0, prunedTools: 0, prunedTokens: 0, lastAt: null }, perSession: [] },
    })
    await calls[0].d.promise
    await flush()
    tree = render()
    assert.ok(findOne(tree, (n) => n.props && n.props['data-stats-state'] === 'loading'), 'unmounted page must not flip to failed or ready after unmount')
    assert.equal(calls.length, 1)
  } finally {
    mock.timers.reset()
  }
})

test('a save that resolves after unmount sends no stats RPC and arms no timeout timer', async () => {
  const { connection, calls } = rpcController()
  const pendingSave = deferred()
  const { render, rt } = mountPage({ connection, mutate: () => pendingSave.promise })
  let tree = render()
  assert.equal(calls.length, 1)
  calls[0].d.resolve({
    ok: true,
    value: { stats: { compactions: 1, shadowedTokens: 0, prunedTools: 0, prunedTokens: 0, lastAt: null }, perSession: [] },
  })
  await calls[0].d.promise
  await flush()

  const input = findOne(tree, (n) => n.props && n.props['data-field'] === 'roundInterval')
  input.props.onChange({ target: { value: '35' } })
  tree = render()
  findOne(tree, (n) => n.props && n.props['data-testid'] === 'dcp-save').props.onClick()
  await flush()
  assert.equal(calls.length, 1, 'save must not refetch stats before mutate settles')

  rt.unmount()
  await flush()

  const originalSetTimeout = /** @type {any} */ (globalThis.setTimeout)
  let timersArmed = 0
  globalThis.setTimeout = /** @type {any} */ ((...args) => {
    timersArmed += 1
    return originalSetTimeout(...args)
  })
  try {
    pendingSave.resolve(true)
    await pendingSave.promise
    await flush()
  } finally {
    globalThis.setTimeout = originalSetTimeout
  }
  assert.equal(calls.length, 1, 'post-save stats refetch must be skipped after unmount')
  assert.equal(timersArmed, 0, 'post-save stats timeout must not be armed after unmount')
})

test('LiveConfigHost shows unavailable without a form and times out a missing snapshot', () => {
  // No form at all -> unavailable immediately.
  {
    const rt = createTestRuntime()
    const { mod } = loadClientModule(rt.React)
    const { LiveConfigHost, dictionaries } = mod.__test
    const t = (key) => dictionaries.zh[key] ?? key
    const tree = rt.render(LiveConfigHost, { ctx: { get: () => undefined }, t })
    const unavailable = findOne(tree, (n) => n.props && n.props['data-dcp-config-unavailable'] !== undefined)
    assert.ok(unavailable)
    assert.equal(textOf(unavailable), dictionaries.zh.unavailable)
  }

  // Form exists but snapshot never arrives -> loading card, then unavailable after timeout.
  {
    mock.timers.enable({ apis: ['setTimeout'] })
    try {
      const rt = createTestRuntime()
      const { mod } = loadClientModule(rt.React)
      const { LiveConfigHost, dictionaries, FORM_LOAD_TIMEOUT_MS } = mod.__test
      const t = (key) => dictionaries.zh[key] ?? key
      const form = {
        getSnapshot: () => undefined,
        subscribe: () => () => {},
        mutate: async () => true,
      }
      let tree = rt.render(LiveConfigHost, { ctx: null, t, providedForm: form })
      const loading = findOne(tree, (n) => n.props && n.props['data-dcp-config-loading'] !== undefined)
      assert.ok(loading)
      assert.equal(loading.props.role, 'status')
      assert.ok(textOf(loading).includes('正在读取配置…'))
      mock.timers.tick(FORM_LOAD_TIMEOUT_MS + 1)
      tree = rt.render(LiveConfigHost, { ctx: null, t, providedForm: form })
      const unavailable = findOne(tree, (n) => n.props && n.props['data-dcp-config-unavailable'] !== undefined)
      assert.ok(unavailable)
      assert.equal(textOf(unavailable), dictionaries.zh.unavailable)
    } finally {
      mock.timers.reset()
    }
  }
})

test('unmounting LiveConfigHost clears the form-load timeout timer', () => {
  mock.timers.enable({ apis: ['setTimeout'] })
  try {
    const rt = createTestRuntime()
    const { mod } = loadClientModule(rt.React)
    const { LiveConfigHost, dictionaries, FORM_LOAD_TIMEOUT_MS } = mod.__test
    const t = (key) => dictionaries.zh[key] ?? key
    const form = {
      getSnapshot: () => undefined,
      subscribe: () => () => {},
      mutate: async () => true,
    }
    let tree = rt.render(LiveConfigHost, { ctx: null, t, providedForm: form })
    assert.ok(findOne(tree, (n) => n.props && n.props['data-dcp-config-loading'] !== undefined))

    rt.unmount()
    mock.timers.tick(FORM_LOAD_TIMEOUT_MS + 1)
    tree = rt.render(LiveConfigHost, { ctx: null, t, providedForm: form })
    assert.ok(findOne(tree, (n) => n.props && n.props['data-dcp-config-loading'] !== undefined), 'unmounted host must not enter the timed-out unavailable state')
    assert.equal(findOne(tree, (n) => n.props && n.props['data-dcp-config-unavailable'] !== undefined), undefined)
  } finally {
    mock.timers.reset()
  }
})

test('hidden purgeErrorTurns stops blocking save when purgeErrors is turned off', () => {
  const { render } = mountPage({ connection: null })
  let tree = render()
  const turns = findOne(tree, (n) => n.props && n.props['data-field'] === 'purgeErrorTurns')
  turns.props.onChange({ target: { value: '-1' } })
  tree = render()
  let input = findOne(tree, (n) => n.props && n.props['data-field'] === 'purgeErrorTurns')
  assert.equal(input.props['aria-invalid'], 'true')
  let save = findOne(tree, (n) => n.props && n.props['data-testid'] === 'dcp-save')
  assert.equal(save.props.disabled, true)

  const purgeSwitch = findOne(tree, (n) => n.props && n.props['data-testid'] === 'dcp-switch-purgeErrors')
  assert.equal(purgeSwitch.props['aria-checked'], true)
  purgeSwitch.props.onClick()
  tree = render()
  const row = findOne(tree, (n) => n.props && n.props['data-field-row'] === 'purgeErrorTurns')
  assert.equal(row.props.hidden, true)
  input = findOne(tree, (n) => n.props && n.props['data-field'] === 'purgeErrorTurns')
  assert.equal(input.props['aria-invalid'], 'false')
  save = findOne(tree, (n) => n.props && n.props['data-testid'] === 'dcp-save')
  assert.equal(save.props.disabled, false)
})

test('re-enabling purgeErrors surfaces the retained invalid purgeErrorTurns error again', () => {
  const { render } = mountPage({ connection: null })
  let tree = render()
  findOne(tree, (n) => n.props && n.props['data-field'] === 'purgeErrorTurns').props.onChange({ target: { value: '-1' } })
  tree = render()
  assert.equal(findOne(tree, (n) => n.props && n.props['data-testid'] === 'dcp-save').props.disabled, true)

  // Turn purgeErrors off: row hidden and the invalid value no longer blocks save.
  findOne(tree, (n) => n.props && n.props['data-testid'] === 'dcp-switch-purgeErrors').props.onClick()
  tree = render()
  assert.equal(findOne(tree, (n) => n.props && n.props['data-testid'] === 'dcp-save').props.disabled, false)

  // Turn it back on: the raw invalid input is still there and validation reports it again.
  findOne(tree, (n) => n.props && n.props['data-testid'] === 'dcp-switch-purgeErrors').props.onClick()
  tree = render()
  const row = findOne(tree, (n) => n.props && n.props['data-field-row'] === 'purgeErrorTurns')
  assert.notEqual(row.props.hidden, true, 'purgeErrorTurns row must become visible again')
  const input = findOne(tree, (n) => n.props && n.props['data-field'] === 'purgeErrorTurns')
  assert.equal(input.props['aria-invalid'], 'true', 'invalid purgeErrorTurns error must reappear')
  const save = findOne(tree, (n) => n.props && n.props['data-testid'] === 'dcp-save')
  assert.equal(save.props.disabled, true, 'invalid purgeErrorTurns must block save again')
})

test('missing props do not throw', () => {
  const { mod } = loadClientModule()
  const { DcpConfigPage, DcpSidebarPanel, dictionaries } = mod.__test
  const t = (key) => dictionaries.zh[key] ?? key
  assert.doesNotThrow(() => DcpConfigPage({}))
  assert.doesNotThrow(() => DcpConfigPage({ t }))
  assert.doesNotThrow(() => DcpConfigPage({ t, state: {}, mutate: undefined, connection: undefined }))
  assert.doesNotThrow(() => DcpSidebarPanel({}))
  assert.doesNotThrow(() => DcpSidebarPanel({ ctx: null, t }))
})

test('save submits the minimal ops diff with revision and reports feedback states', async () => {
  // Success: only the edited key is submitted, revision is passed through, and the saving state is visible.
  {
    const calls = []
    const { render } = mountPage({
      connection: null,
      state: { status: 'ready', value: { thresholdRatio: 0.7, language: 'zh' }, revision: 7, writable: true },
      mutate: async (ops, revision) => {
        calls.push({ ops, revision })
        return true
      },
    })
    let tree = render()
    assert.equal(byTestId(tree, 'dcp-save').props.disabled, true)
    assert.equal(saveStatusNode(tree).props['data-tone'], 'neutral')
    fieldInput(tree, 'roundInterval').props.onChange({ target: { value: '35' } })
    tree = render()
    assert.equal(textOf(saveStatusNode(tree)), '有 1 项未保存更改')
    const save = byTestId(tree, 'dcp-save')
    assert.equal(save.props.disabled, false)
    save.props.onClick()
    tree = render()
    assert.equal(calls.length, 1)
    assert.equal(byTestId(tree, 'dcp-save').props.disabled, true)
    assert.equal(textOf(byTestId(tree, 'dcp-save')), '保存中…')
    assert.equal(byTestId(tree, 'dcp-discard').props.disabled, true)
    await flush()
    tree = render()
    assert.deepEqual(calls[0].ops, [{ op: 'set', path: ['roundInterval'], value: 35 }])
    assert.equal(calls[0].revision, 7)
    assert.equal(saveStatusNode(tree).props['data-tone'], 'ok')
    assert.equal(textOf(saveStatusNode(tree)), '已保存，立即生效，无需重启。')
    assert.equal(textOf(byTestId(tree, 'dcp-save')), '保存配置')
  }

  // Multiple edits produce one minimal diff including array sets, in DEFAULTS key order.
  {
    const calls = []
    const { render } = mountPage({
      connection: null,
      state: { status: 'ready', value: { thresholdRatio: 0.7, language: 'zh' }, revision: 2, writable: true },
      mutate: async (ops, revision) => {
        calls.push({ ops, revision })
        return true
      },
    })
    let tree = render()
    fieldInput(tree, 'roundInterval').props.onChange({ target: { value: '35' } })
    tree = render()
    byTestId(tree, 'dcp-switch-dedup').props.onClick()
    tree = render()
    const tagNode = findOne(tree, (n) => typeof n.type === 'function' && n.props && n.props.fieldKey === 'protectedTools')
    assert.ok(tagNode)
    tagNode.props.onChange(['write'])
    tree = render()
    byTestId(tree, 'dcp-save').props.onClick()
    await flush()
    assert.equal(calls.length, 1)
    assert.equal(calls[0].revision, 2)
    assert.deepEqual(calls[0].ops, [
      { op: 'set', path: ['dedup'], value: false },
      { op: 'set', path: ['protectedTools'], value: ['write'] },
      { op: 'set', path: ['roundInterval'], value: 35 },
    ])
  }

  // Clearing retainTokens submits an unset op.
  {
    const calls = []
    const { render } = mountPage({
      connection: null,
      state: { status: 'ready', value: { thresholdRatio: 0.7, language: 'zh', retainTokens: 4096 }, revision: 9, writable: true },
      mutate: async (ops, revision) => {
        calls.push({ ops, revision })
        return true
      },
    })
    let tree = render()
    assert.equal(fieldInput(tree, 'retainTokens').props.value, '4096')
    fieldInput(tree, 'retainTokens').props.onChange({ target: { value: '' } })
    tree = render()
    byTestId(tree, 'dcp-save').props.onClick()
    await flush()
    assert.equal(calls.length, 1)
    assert.equal(calls[0].revision, 9)
    assert.deepEqual(calls[0].ops, [{ op: 'unset', path: ['retainTokens'] }])
  }

  // mutate returning false reports the localized failure.
  {
    const { render } = mountPage({ connection: null, mutate: async () => false })
    let tree = render()
    fieldInput(tree, 'roundInterval').props.onChange({ target: { value: '35' } })
    tree = render()
    byTestId(tree, 'dcp-save').props.onClick()
    await flush()
    tree = render()
    assert.equal(saveStatusNode(tree).props['data-tone'], 'err')
    assert.equal(textOf(saveStatusNode(tree)), '保存失败，请检查配置权限或稍后重试。')
    assert.equal(textOf(byTestId(tree, 'dcp-save')), '保存配置')
    assert.equal(byTestId(tree, 'dcp-save').props.disabled, false)
  }

  // mutate throwing uses the exception message, falling back to saveFailed when empty.
  {
    const { render } = mountPage({
      connection: null,
      mutate: async () => { throw new Error('disk full') },
    })
    let tree = render()
    fieldInput(tree, 'roundInterval').props.onChange({ target: { value: '35' } })
    tree = render()
    byTestId(tree, 'dcp-save').props.onClick()
    await flush()
    tree = render()
    assert.equal(saveStatusNode(tree).props['data-tone'], 'err')
    assert.equal(textOf(saveStatusNode(tree)), 'disk full')
  }
  {
    const { render } = mountPage({
      connection: null,
      mutate: async () => { throw new Error('') },
    })
    let tree = render()
    fieldInput(tree, 'roundInterval').props.onChange({ target: { value: '35' } })
    tree = render()
    byTestId(tree, 'dcp-save').props.onClick()
    await flush()
    tree = render()
    assert.equal(saveStatusNode(tree).props['data-tone'], 'err')
    assert.equal(textOf(saveStatusNode(tree)), '保存失败，请检查配置权限或稍后重试。')
  }

  // No mutate call when clean or when validation errors exist.
  {
    const calls = []
    const { render } = mountPage({
      connection: null,
      mutate: async (...args) => {
        calls.push(args)
        return true
      },
    })
    let tree = render()
    assert.equal(byTestId(tree, 'dcp-save').props.disabled, true)
    byTestId(tree, 'dcp-save').props.onClick()
    await flush()
    assert.equal(calls.length, 0, 'clean draft must not call mutate')
    fieldInput(tree, 'roundInterval').props.onChange({ target: { value: '-1' } })
    tree = render()
    assert.equal(byTestId(tree, 'dcp-save').props.disabled, true)
    byTestId(tree, 'dcp-save').props.onClick()
    await flush()
    tree = render()
    assert.equal(calls.length, 0, 'invalid draft must not call mutate')
    assert.equal(textOf(saveStatusNode(tree)), '请先修正上方标红的配置项。')
  }
})

test('read-only and missing state disable every control and show the read-only status', () => {
  const cases = [
    { label: 'state.writable=false', state: { status: 'ready', value: { thresholdRatio: 0.7, language: 'zh' }, revision: 1, writable: false } },
    { label: 'state missing (undefined)', state: undefined },
    { label: 'state missing (null)', state: null },
  ]
  for (const { label, state } of cases) {
    const { render } = mountPage({ connection: null, state })
    let tree = render()
    const status = saveStatusNode(tree)
    assert.equal(status.props['data-tone'], 'neutral', label)
    assert.equal(textOf(status), '当前配置为只读，无法从界面修改。', label)

    const inputs = findAll(tree, (n) => n.type === 'input' && n.props && n.props['data-field'])
    assert.ok(inputs.length >= 11, `${label}: inputs rendered`)
    for (const input of inputs) {
      assert.equal(input.props.disabled, true, `${label}: input ${input.props['data-field']} disabled`)
    }
    const ranges = findAll(tree, (n) => n.type === 'input' && n.props && n.props.type === 'range')
    assert.equal(ranges.length, 1, label)
    for (const range of ranges) assert.equal(range.props.disabled, true, `${label}: range disabled`)

    const switches = findAll(tree, (n) => n.props && n.props.role === 'switch')
    assert.equal(switches.length, 5, label)
    for (const sw of switches) assert.equal(sw.props.disabled, true, `${label}: switch disabled`)

    const segBtns = findAll(tree, (n) => n.type === 'button' && n.props && n.props['data-value'] !== undefined)
    assert.ok(segBtns.length >= 7, `${label}: segmented buttons rendered`)
    for (const btn of segBtns) assert.equal(btn.props.disabled, true, `${label}: seg ${btn.props['data-value']} disabled`)

    const presets = findAll(tree, (n) => n.props && n.props['data-preset'])
    assert.equal(presets.length, 3, label)
    for (const preset of presets) assert.equal(preset.props.disabled, true, `${label}: preset ${preset.props['data-preset']} disabled`)

    const tagEditors = findAll(tree, (n) => typeof n.type === 'function' && n.props && n.props.fieldKey)
    assert.equal(tagEditors.length, 2, `${label}: tag editors rendered`)
    for (const editor of tagEditors) assert.equal(editor.props.disabled, true, `${label}: ${editor.props.fieldKey} tag editor disabled`)

    assert.equal(byTestId(tree, 'dcp-reset-defaults').props.disabled, true, `${label}: reset disabled`)
    assert.equal(byTestId(tree, 'dcp-save').props.disabled, true, `${label}: save disabled`)
    assert.equal(byTestId(tree, 'dcp-discard'), undefined, `${label}: no discard while clean`)

    // Force a dirty draft to surface the discard button and confirm it is disabled too.
    fieldInput(tree, 'roundInterval').props.onChange({ target: { value: '35' } })
    tree = render()
    const discard = byTestId(tree, 'dcp-discard')
    assert.ok(discard, `${label}: discard appears when dirty`)
    assert.equal(discard.props.disabled, true, `${label}: discard disabled`)
    assert.equal(textOf(saveStatusNode(tree)), '当前配置为只读，无法从界面修改。', `${label}: readOnly status wins over dirty`)

    // Disabled handlers guard their own clicks.
    const sw = byTestId(tree, 'dcp-switch-pruneBeforeCompact')
    const before = sw.props['aria-checked']
    sw.props.onClick()
    segButton(tree, 'onModelSwitch', 'off').props.onClick()
    tree = render()
    assert.equal(byTestId(tree, 'dcp-switch-pruneBeforeCompact').props['aria-checked'], before, `${label}: disabled switch ignores clicks`)
    assert.equal(segButton(tree, 'onModelSwitch', 'off').props['aria-pressed'], 'false', `${label}: disabled segmented option ignores clicks`)
  }
})

test('presets, reset defaults, and discard only edit the draft without calling mutate', () => {
  const calls = []
  const { render } = mountPage({
    connection: null,
    state: {
      status: 'ready',
      value: { thresholdRatio: 0.9, retainRatio: 0.5, roundInterval: 99, onModelSwitch: 'off', language: 'zh', mode: 'manual' },
      revision: 3,
      writable: true,
    },
    mutate: (...args) => {
      calls.push(args)
      return true
    },
  })
  let tree = render()
  assert.equal(textOf(saveStatusNode(tree)), '配置已同步，改动保存后立即生效。')
  assert.equal(byTestId(tree, 'dcp-discard'), undefined)

  for (const [preset, threshold, round] of [
    ['recommended', '0.7', '50'],
    ['aggressive', '0.55', '25'],
    ['conservative', '0.85', '0'],
  ]) {
    const button = findOne(tree, (n) => n.props && n.props['data-preset'] === preset)
    assert.ok(button, `${preset} preset button must render`)
    button.props.onClick()
    tree = render()
    assert.equal(fieldInput(tree, 'thresholdRatio').props.value, threshold, `${preset} threshold`)
    assert.equal(fieldInput(tree, 'roundInterval').props.value, round, `${preset} roundInterval`)
    assert.equal(segButton(tree, 'language', 'zh').props['aria-pressed'], 'true', `${preset} keeps untouched language`)
    assert.equal(segButton(tree, 'mode', 'auto').props['aria-pressed'], 'true', `${preset} resets mode to auto`)
    assert.ok(textOf(saveStatusNode(tree)).startsWith('有 '), `${preset} shows dirty hint`)
    assert.ok(byTestId(tree, 'dcp-discard'), `${preset} keeps draft discardable`)
    assert.equal(calls.length, 0, `${preset} must not call mutate`)
  }

  byTestId(tree, 'dcp-reset-defaults').props.onClick()
  tree = render()
  assert.equal(fieldInput(tree, 'thresholdRatio').props.value, '0.9')
  assert.equal(fieldInput(tree, 'roundInterval').props.value, '50')
  assert.equal(segButton(tree, 'language', 'en').props['aria-pressed'], 'true')
  assert.equal(segButton(tree, 'mode', 'auto').props['aria-pressed'], 'true', 'reset defaults sets mode to auto')
  assert.ok(textOf(saveStatusNode(tree)).startsWith('有 '))
  assert.equal(calls.length, 0, 'reset defaults must not call mutate')

  byTestId(tree, 'dcp-discard').props.onClick()
  tree = render()
  assert.equal(fieldInput(tree, 'thresholdRatio').props.value, '0.9')
  assert.equal(fieldInput(tree, 'roundInterval').props.value, '99')
  assert.equal(segButton(tree, 'onModelSwitch', 'off').props['aria-pressed'], 'true')
  assert.equal(segButton(tree, 'language', 'zh').props['aria-pressed'], 'true')
  assert.equal(segButton(tree, 'mode', 'manual').props['aria-pressed'], 'true', 'discard restores mode from accepted state')
  assert.equal(textOf(saveStatusNode(tree)), '配置已同步，改动保存后立即生效。')
  assert.equal(byTestId(tree, 'dcp-discard'), undefined)
  assert.equal(calls.length, 0, 'discard must not call mutate')
})

test('switch clicks toggle draft state and disabled switches ignore clicks', () => {
  const { render } = mountPage({ connection: null })
  let tree = render()
  let sw = byTestId(tree, 'dcp-switch-pruneBeforeCompact')
  assert.equal(sw.props['aria-checked'], true)
  assert.equal(textOf(sw), '开')
  sw.props.onClick()
  tree = render()
  sw = byTestId(tree, 'dcp-switch-pruneBeforeCompact')
  assert.equal(sw.props['aria-checked'], false)
  assert.equal(textOf(sw), '关')
  assert.ok(textOf(saveStatusNode(tree)).startsWith('有 '))
  sw.props.onClick()
  tree = render()
  assert.equal(byTestId(tree, 'dcp-switch-pruneBeforeCompact').props['aria-checked'], true)

  const ro = mountPage({
    connection: null,
    state: { status: 'ready', value: {}, revision: 1, writable: false },
  })
  tree = ro.render()
  sw = byTestId(tree, 'dcp-switch-pruneBeforeCompact')
  assert.equal(sw.props.disabled, true)
  sw.props.onClick()
  tree = ro.render()
  assert.equal(byTestId(tree, 'dcp-switch-pruneBeforeCompact').props['aria-checked'], true)
})

test('TagEditor supports enter/comma splitting, dedupe, add button, remove, restore defaults, and composition', () => {
  const editor = mountTagEditor()
  let tree = editor.render()
  const input = () => findOne(tree, (n) => n.props && n.props['data-tag-input'] === 'protectedTools')
  const tags = () => findAll(tree, (n) => n.type === 'button' && typeof n.props.className === 'string' && n.props.className.includes('dsh-dcp-tag-rm'))
  const addButton = () => findOne(tree, (n) => n.type === 'button' && textOf(n) === '添加')
  const restoreButton = () => findOne(tree, (n) => n.props && n.props['data-tag-restore'] === 'protectedTools')
  assert.equal(tags().length, 3)
  assert.equal(restoreButton(), undefined, 'restore hidden when list matches defaults')
  assert.equal(addButton().props.disabled, true)

  // Enter commits whitespace/comma separated values, dedupes, and clears the input.
  input().props.onChange({ target: { value: '  mcp__*  edit, new1,new2 , ' } })
  tree = editor.render()
  assert.equal(addButton().props.disabled, false)
  let prevented = false
  input().props.onKeyDown({ key: 'Enter', nativeEvent: { isComposing: false }, preventDefault: () => { prevented = true } })
  assert.ok(prevented)
  assert.deepEqual(editor.changes.at(-1), ['write', 'edit', 'apply_patch', 'mcp__*', 'new1', 'new2'])
  tree = editor.render()
  assert.equal(input().props.value, '')
  assert.equal(tags().length, 6)

  // Add button commits too.
  input().props.onChange({ target: { value: 'extra' } })
  tree = editor.render()
  addButton().props.onClick()
  assert.deepEqual(editor.changes.at(-1), ['write', 'edit', 'apply_patch', 'mcp__*', 'new1', 'new2', 'extra'])
  tree = editor.render()
  assert.equal(input().props.value, '')
  assert.equal(tags().length, 7)
  assert.ok(restoreButton(), 'restore appears when protectedTools differs from defaults')

  // Enter during IME composition does not commit.
  const beforeCompose = editor.changes.length
  input().props.onChange({ target: { value: 'composed' } })
  tree = editor.render()
  let composePrevented = false
  input().props.onKeyDown({ key: 'Enter', nativeEvent: { isComposing: true }, preventDefault: () => { composePrevented = true } })
  assert.equal(composePrevented, false)
  assert.equal(editor.changes.length, beforeCompose)
  tree = editor.render()
  assert.equal(input().props.value, 'composed')

  // × removes one tag.
  const removeEdit = findOne(tree, (n) => n.type === 'button' && n.props['aria-label'] === '移除 edit')
  assert.ok(removeEdit)
  removeEdit.props.onClick()
  assert.ok(!editor.changes.at(-1).includes('edit'))
  tree = editor.render()
  assert.equal(tags().length, 6)

  // Restore defaults brings back the default tool list and hides the button.
  restoreButton().props.onClick()
  assert.deepEqual(editor.changes.at(-1), ['write', 'edit', 'apply_patch'])
  tree = editor.render()
  assert.equal(tags().length, 3)
  assert.equal(restoreButton(), undefined)

  // Empty state + file patterns never show restore.
  const files = mountTagEditor({ fieldKey: 'protectedFilePatterns', values: ['*.env'] })
  tree = files.render()
  assert.equal(findOne(tree, (n) => n.props && n.props['data-tag-restore']), undefined)
  const empty = mountTagEditor({ fieldKey: 'protectedFilePatterns', values: [] })
  tree = empty.render()
  assert.ok(textOf(tree).includes('（当前为空）'))
  assert.equal(findOne(tree, (n) => n.type === 'button' && textOf(n) === '添加').props.disabled, true)

  // Disabled editor ignores every action.
  const disabled = mountTagEditor({ values: ['write'], disabled: true })
  tree = disabled.render()
  const dInput = findOne(tree, (n) => n.props && n.props['data-tag-input'] === 'protectedTools')
  const dAdd = findOne(tree, (n) => n.type === 'button' && textOf(n) === '添加')
  const dRestore = findOne(tree, (n) => n.props && n.props['data-tag-restore'] === 'protectedTools')
  const dRemove = findOne(tree, (n) => n.type === 'button' && n.props['aria-label'] === '移除 write')
  assert.equal(dInput.props.disabled, true)
  assert.equal(dAdd.props.disabled, true)
  assert.equal(dRestore.props.disabled, true)
  assert.equal(dRemove.props.disabled, true)
  dInput.props.onChange({ target: { value: 'x' } })
  tree = disabled.render()
  findOne(tree, (n) => n.props && n.props['data-tag-input'] === 'protectedTools')
    .props.onKeyDown({ key: 'Enter', nativeEvent: { isComposing: false }, preventDefault: () => {} })
  findOne(tree, (n) => n.type === 'button' && textOf(n) === '添加').props.onClick()
  findOne(tree, (n) => n.type === 'button' && n.props['aria-label'] === '移除 write').props.onClick()
  findOne(tree, (n) => n.props && n.props['data-tag-restore'] === 'protectedTools').props.onClick()
  assert.equal(disabled.changes.length, 0)
})

test('onModelSwitch off disables modelSwitchMinTokens and purgeErrors off hides purgeErrorTurns', () => {
  const { render } = mountPage({ connection: null })
  let tree = render()
  assert.equal(fieldInput(tree, 'modelSwitchMinTokens').props.disabled, false)
  assert.ok(!findOne(tree, (n) => n.props && n.props['data-field-row'] === 'modelSwitchMinTokens').props.className.includes('is-muted'))
  segButton(tree, 'onModelSwitch', 'off').props.onClick()
  tree = render()
  assert.equal(fieldInput(tree, 'modelSwitchMinTokens').props.disabled, true)
  assert.ok(findOne(tree, (n) => n.props && n.props['data-field-row'] === 'modelSwitchMinTokens').props.className.includes('is-muted'))
  segButton(tree, 'onModelSwitch', 'notice').props.onClick()
  tree = render()
  assert.equal(fieldInput(tree, 'modelSwitchMinTokens').props.disabled, false)

  let purgeRow = findOne(tree, (n) => n.props && n.props['data-field-row'] === 'purgeErrorTurns')
  assert.equal(purgeRow.props.hidden, undefined)
  byTestId(tree, 'dcp-switch-purgeErrors').props.onClick()
  tree = render()
  purgeRow = findOne(tree, (n) => n.props && n.props['data-field-row'] === 'purgeErrorTurns')
  assert.equal(purgeRow.props.hidden, true)
  assert.equal(byTestId(tree, 'dcp-switch-purgeErrors').props['aria-checked'], false)
})

test('mode segmented field toggles the draft, shows labels, and saves without remount', async () => {
  const { mod } = loadClientModule()
  const { dictionaries } = mod.__test
  assert.equal(dictionaries.zh.mode, '自动压缩模式 (mode)')
  assert.equal(dictionaries.zh.modeHint, 'manual 关闭全部自动触发，只保留手动 /dcp compact；/compact 不受影响。')
  assert.equal(dictionaries.en.mode, 'Automatic compaction mode (mode)')
  assert.equal(dictionaries.en.modeHint, 'manual turns off every automatic trigger and keeps manual /dcp compact; /compact is unaffected.')

  const calls = []
  const { render } = mountPage({
    connection: null,
    state: { status: 'ready', value: { thresholdRatio: 0.7, language: 'zh' }, revision: 4, writable: true },
    mutate: async (ops, revision) => {
      calls.push({ ops, revision })
      return true
    },
  })
  let tree = render()
  assert.equal(segButton(tree, 'mode', 'auto').props['aria-pressed'], 'true')
  assert.equal(segButton(tree, 'mode', 'manual').props['aria-pressed'], 'false')
  assert.equal(textOf(segButton(tree, 'mode', 'manual')), '手动 (manual)')
  segButton(tree, 'mode', 'manual').props.onClick()
  tree = render()
  assert.equal(segButton(tree, 'mode', 'manual').props['aria-pressed'], 'true')
  assert.equal(segButton(tree, 'mode', 'auto').props['aria-pressed'], 'false')
  assert.ok(textOf(saveStatusNode(tree)).startsWith('有 1 项'))
  byTestId(tree, 'dcp-save').props.onClick()
  await flush()
  assert.equal(calls.length, 1)
  assert.deepEqual(calls[0].ops, [{ op: 'set', path: ['mode'], value: 'manual' }])
  assert.equal(calls[0].revision, 4)
  tree = render()
  assert.equal(saveStatusNode(tree).props['data-tone'], 'ok')
  assert.equal(segButton(tree, 'mode', 'manual').props['aria-pressed'], 'true')
})

test('uiLanguage segmented field renders four options with localized copy and saves only when changed', async () => {
  const expected = {
    zh: { title: '界面语言 (uiLanguage)', hint: '插件界面文字使用的语言。不影响摘要和通知的输出语言。', auto: '跟随 dsh' },
    en: { title: 'Interface language (uiLanguage)', hint: "Language of this plugin's interface text. Does not affect the output language of summaries and notices.", auto: 'Auto (follow dsh)' },
    ru: { title: 'Язык интерфейса (uiLanguage)', hint: 'Язык текста интерфейса плагина. Не влияет на язык сводок и уведомлений.', auto: 'Авто (как в dsh)' },
  }
  for (const locale of ['zh', 'en', 'ru']) {
    const { render } = mountPage({ connection: null, locale })
    const tree = render()
    const row = findOne(tree, (n) => n.props && n.props['data-field-row'] === 'uiLanguage')
    assert.ok(row, `${locale}: uiLanguage row renders`)
    assert.ok(textOf(row).includes(expected[locale].title), `${locale}: uiLanguage title`)
    assert.ok(textOf(row).includes(expected[locale].hint), `${locale}: uiLanguage hint`)
    const options = findAll(row, (n) => n.type === 'button' && n.props && n.props['data-value'] !== undefined)
    assert.deepEqual(options.map((n) => n.props['data-value']), ['auto', 'zh', 'en', 'ru'], `${locale}: four options in order`)
    assert.equal(textOf(segButton(tree, 'uiLanguage', 'auto')), expected[locale].auto, `${locale}: auto label`)
    assert.equal(textOf(segButton(tree, 'uiLanguage', 'zh')), '中文 (zh)', `${locale}: zh endonym`)
    assert.equal(textOf(segButton(tree, 'uiLanguage', 'en')), 'English (en)', `${locale}: en endonym`)
    assert.equal(textOf(segButton(tree, 'uiLanguage', 'ru')), 'Русский (ru)', `${locale}: ru endonym`)
    assert.equal(segButton(tree, 'uiLanguage', 'auto').props['aria-pressed'], 'true', `${locale}: auto is the default`)
  }

  const calls = []
  const { render } = mountPage({
    connection: null,
    state: { status: 'ready', value: { thresholdRatio: 0.7, language: 'zh' }, revision: 5, writable: true },
    mutate: async (ops, revision) => {
      calls.push({ ops, revision })
      return true
    },
  })
  let tree = render()
  assert.equal(segButton(tree, 'uiLanguage', 'auto').props['aria-pressed'], 'true', 'missing config value defaults to auto')
  assert.equal(byTestId(tree, 'dcp-save').props.disabled, true, 'clean draft disables save')
  byTestId(tree, 'dcp-save').props.onClick()
  await flush()
  assert.equal(calls.length, 0, 'untouched uiLanguage produces no mutate call')

  segButton(tree, 'uiLanguage', 'ru').props.onClick()
  tree = render()
  assert.equal(segButton(tree, 'uiLanguage', 'ru').props['aria-pressed'], 'true')
  assert.equal(segButton(tree, 'uiLanguage', 'auto').props['aria-pressed'], 'false')
  byTestId(tree, 'dcp-save').props.onClick()
  await flush()
  assert.equal(calls.length, 1)
  assert.deepEqual(calls[0].ops, [{ op: 'set', path: ['uiLanguage'], value: 'ru' }])
  assert.equal(calls[0].revision, 5)
})

test('status tab renders the structured coexist card for every state including official /compact and hides it when absent', async () => {
  const base = {
    isolated: true,
    replacementMount: false,
    officialAuto: 'on',
    compactEngine: 'official',
    mount: 'isolated',
  }
  const cases = [
    {
      label: 'on',
      coexist: { ...base, auto: 'on', pauseReason: null },
      zhBadge: '自动压缩：开',
      enBadge: 'Auto: On',
      zh: '自动压缩：开',
      en: 'auto: on',
      hasJump: false,
    },
    {
      label: 'paused other-engine',
      coexist: { ...base, auto: 'paused', pauseReason: 'other-engine' },
      zhBadge: '自动压缩：暂停',
      enBadge: 'Auto: Paused',
      zh: '自动压缩：暂停（另一个压缩引擎在运行）',
      en: 'auto: paused (another compaction engine is active)',
      hasJump: false,
    },
    {
      label: 'paused other-engine-unreadable',
      coexist: { ...base, auto: 'paused', pauseReason: 'other-engine-unreadable' },
      zhBadge: '自动压缩：暂停',
      enBadge: 'Auto: Paused',
      zh: '自动压缩：暂停（读不到其他压缩引擎的状态）',
      en: 'auto: paused (other compaction providers are unreadable)',
      hasJump: false,
    },
    {
      label: 'off manual',
      coexist: { ...base, auto: 'off', pauseReason: 'manual' },
      zhBadge: '自动压缩：关',
      enBadge: 'Auto: Off',
      zh: '自动压缩：关（手动模式，仅响应 /dcp compact）',
      en: 'auto: off (manual mode; /dcp compact only)',
      hasJump: true,
    },
    {
      label: 'off auto-off',
      coexist: { ...base, auto: 'off', pauseReason: 'auto-off' },
      zhBadge: '自动压缩：关',
      enBadge: 'Auto: Off',
      zh: '自动压缩：关（配置 auto 已关闭）',
      en: 'auto: off (auto config is disabled)',
      hasJump: false,
    },
  ]
  for (const { label, coexist, zhBadge, enBadge, zh, en, hasJump } of cases) {
    for (const locale of ['zh', 'en']) {
      const { connection, calls } = rpcController()
      const { render } = mountPage({ connection, locale })
      render()
      calls[0].d.resolve({
        ok: true,
        value: {
          stats: { compactions: 1, shadowedTokens: 2, prunedTools: 0, prunedTokens: 0, lastAt: null },
          perSession: [],
          coexist,
        },
      })
      await calls[0].d.promise
      const tree = render()
      const card = findOne(tree, (n) => n.props && Object.prototype.hasOwnProperty.call(n.props, 'data-coexist-card'))
      assert.ok(card, `${label}/${locale}: coexist card renders`)
      assert.equal(card.props['data-section'], undefined, `${label}/${locale}: coexist card must not carry data-section`)
      assert.equal(card.props['data-coexist-auto'], coexist.auto)
      const badge = findOne(card, (n) => n.props && typeof n.props.className === 'string' && n.props.className.includes('dsh-dcp-state-badge'))
      assert.equal(textOf(badge), locale === 'zh' ? zhBadge : enBadge)
      const row = findOne(card, (n) => n.props && typeof n.props.className === 'string' && n.props.className.includes('dsh-dcp-coexist-status'))
      assert.equal(textOf(row), locale === 'zh' ? zh : en)
      const compactNode = findOne(card, (n) => n.props && n.props['data-coexist-compact'] === 'official')
      assert.ok(compactNode, `${label}/${locale}: official /compact must be explicitly shown`)
      assert.equal(textOf(compactNode), locale === 'zh' ? '官方引擎（compaction-basic）' : 'Official engine (compaction-basic)')
      const officialAutoNode = findOne(card, (n) => n.props && n.props['data-coexist-official-auto'] === 'on')
      assert.equal(textOf(officialAutoNode), locale === 'zh' ? '开启' : 'Enabled')
      const mountNode = findOne(card, (n) => n.props && n.props['data-coexist-mount'] === 'isolated')
      assert.equal(textOf(mountNode), locale === 'zh' ? '隔离挂载（与官方引擎共存）' : 'Isolated (coexists with official engine)')
      const jump = findOne(card, (n) => n.props && n.props['data-testid'] === 'dcp-coexist-go-strategy')
      assert.equal(Boolean(jump), hasJump, `${label}/${locale}: jump button visibility`)
    }
  }

  for (const [compactEngine, zh, en] of [
    ['official', '官方引擎（compaction-basic）', 'Official engine (compaction-basic)'],
    ['mine', 'dsh-dcp', 'dsh-dcp'],
    ['other', '其他压缩引擎', 'Another compaction engine'],
    ['none', '不可用（根作用域没有压缩引擎）', 'Unavailable (no compaction engine at the root scope)'],
  ]) {
    for (const locale of ['zh', 'en']) {
      const { connection, calls } = rpcController()
      const { render } = mountPage({ connection, locale })
      render()
      calls[0].d.resolve({
        ok: true,
        value: {
          stats: { compactions: 1, shadowedTokens: 2, prunedTools: 0, prunedTokens: 0, lastAt: null },
          perSession: [],
          coexist: { ...base, auto: 'on', pauseReason: null, compactEngine },
        },
      })
      await calls[0].d.promise
      const tree = render()
      const compactNode = findOne(tree, (n) => n.props && n.props['data-coexist-compact'] === compactEngine)
      assert.ok(compactNode, `${compactEngine}/${locale}: compact handler row renders`)
      assert.equal(textOf(compactNode), locale === 'zh' ? zh : en)
    }
  }

  // Missing officialAuto/mount rows are omitted; legacy isolated/replacementMount fallback works.
  {
    const { connection, calls } = rpcController()
    const { render } = mountPage({ connection, locale: 'zh' })
    render()
    calls[0].d.resolve({
      ok: true,
      value: {
        stats: { compactions: 1, shadowedTokens: 2, prunedTools: 0, prunedTokens: 0, lastAt: null },
        perSession: [],
        coexist: { auto: 'on', pauseReason: null, compactEngine: 'mine', replacementMount: true },
      },
    })
    await calls[0].d.promise
    const tree = render()
    const card = findOne(tree, (n) => n.props && Object.prototype.hasOwnProperty.call(n.props, 'data-coexist-card'))
    assert.ok(card)
    assert.equal(findOne(card, (n) => n.props && n.props['data-coexist-official-auto']), undefined)
    const mountNode = findOne(card, (n) => n.props && n.props['data-coexist-mount'] === 'replacement')
    assert.equal(textOf(mountNode), '替换挂载（接管官方槽位）')
  }

  {
    const { connection, calls } = rpcController()
    const { render } = mountPage({ connection })
    render()
    calls[0].d.resolve({
      ok: true,
      value: {
        stats: { compactions: 1, shadowedTokens: 2, prunedTools: 0, prunedTokens: 0, lastAt: null },
        perSession: [],
      },
    })
    await calls[0].d.promise
    const tree = render()
    assert.ok(findOne(tree, (n) => n.props && n.props['data-stats-state'] === 'ready'))
    assert.equal(findOne(tree, (n) => n.props && Object.prototype.hasOwnProperty.call(n.props, 'data-coexist-card')), undefined)
  }
})

test('coexist card quick-jump switches to strategy tab and focuses the active mode button', async () => {
  const { connection, calls } = rpcController()
  const { render, rt } = mountPage({
    connection,
    state: { status: 'ready', value: { mode: 'manual', language: 'zh' }, revision: 1, writable: true },
  })
  render()
  calls[0].d.resolve({
    ok: true,
    value: {
      stats: { compactions: 2, shadowedTokens: 100, prunedTools: 0, prunedTokens: 0, lastAt: null },
      perSession: [],
      coexist: {
        isolated: true,
        replacementMount: false,
        auto: 'off',
        pauseReason: 'manual',
        officialAuto: 'off',
        compactEngine: 'official',
        mount: 'isolated',
      },
    },
  })
  await calls[0].d.promise
  let tree = render()
  const jumpBtn = findOne(tree, (n) => n.props && n.props['data-testid'] === 'dcp-coexist-go-strategy')
  assert.ok(jumpBtn)
  jumpBtn.props.onClick()
  tree = render()
  const strategyTab = findOne(tree, (n) => n.props && n.props.role === 'tab' && n.props.id === 'dsh-dcp-tab-strategy')
  assert.equal(strategyTab.props['aria-selected'], 'true')
  const manualModeBtn = segButton(tree, 'mode', 'manual')
  assert.equal(rt.focused(), manualModeBtn, 'focus should land on the active mode button after jumping')
})

test('manual mode renders a warning notice and mutes automatic trigger rows without disabling them', () => {
  const { render } = mountPage({
    connection: null,
    state: { status: 'ready', value: { mode: 'auto', onModelSwitch: 'notice', language: 'zh' }, revision: 1, writable: true },
  })
  let tree = render()
  assert.equal(findOne(tree, (n) => n.props && Object.prototype.hasOwnProperty.call(n.props, 'data-mode-manual-notice')), undefined)
  const rowOf = (key) => findOne(tree, (n) => n.props && n.props['data-field-row'] === key)
  const isMuted = (key) => String(rowOf(key).props.className || '').includes('is-muted')
  const mutedKeys = ['thresholdRatio', 'headroomTokens', 'roundInterval', 'onModelSwitch', 'modelSwitchMinTokens']
  const retainedKeys = ['mode', 'retainRatio', 'retainTokens']
  for (const key of [...mutedKeys, ...retainedKeys]) assert.equal(isMuted(key), false, `auto: ${key}`)

  segButton(tree, 'mode', 'manual').props.onClick()
  tree = render()
  const notice = findOne(tree, (n) => n.props && Object.prototype.hasOwnProperty.call(n.props, 'data-mode-manual-notice'))
  assert.ok(notice, 'manual notice renders')
  assert.equal(notice.props.role, 'status')
  assert.ok(textOf(notice).includes('当前为手动模式（manual）'))
  for (const key of mutedKeys) assert.equal(isMuted(key), true, `manual muted: ${key}`)
  for (const key of retainedKeys) assert.equal(isMuted(key), false, `manual unmuted: ${key}`)
  const thresholdInput = findOne(tree, (n) => n.props && n.props['data-field'] === 'thresholdRatio')
  assert.equal(thresholdInput.props.disabled, false, 'automatic trigger inputs stay editable in manual mode')

  segButton(tree, 'mode', 'auto').props.onClick()
  tree = render()
  assert.equal(findOne(tree, (n) => n.props && Object.prototype.hasOwnProperty.call(n.props, 'data-mode-manual-notice')), undefined)
  for (const key of mutedKeys) assert.equal(isMuted(key), false, `auto restored: ${key}`)
})

test('CSS keeps descendant resets inside :where() and defines light/dark ok-bg and warn tokens', () => {
  const match = clientSource.match(/const CSS = `([\s\S]*?)`/)
  assert.ok(match, 'CSS template literal exists')
  const css = match[1]
  for (const token of ['--dcp-ok-bg: #E2F1E9;', '--dcp-warn: #7E4A0D;', '--dcp-warn-bg: #FBF0DC;', '--dcp-ok-bg: #14261C;', '--dcp-warn: #E3AD63;', '--dcp-warn-bg: #2A2115;']) {
    assert.ok(css.includes(token), `missing token ${token}`)
  }
  const blockRe = /([^{}]+)\{([^{}]*)\}/g
  let block
  while ((block = blockRe.exec(css)) !== null) {
    const selectorList = block[1].trim()
    const body = block[2]
    if (!/\b(color|font|font-size|font-weight|font-family|font-style)\s*:/.test(body)) continue
    for (const sel of selectorList.split(',')) {
      const trimmed = sel.trim()
      if (!trimmed || trimmed.includes(':where(')) continue
      const bad = /^\.(?:dsh-dcp-panel|dsh-dcp-cfg)\s+(?:button|input|select|textarea)\b/.test(trimmed)
      assert.ok(!bad, `unscoped descendant element reset must use :where(): ${trimmed}`)
    }
  }
})

test('new UI copy matches 03-IA design spec verbatim in zh and en', () => {
  const { mod } = loadClientModule()
  const { dictionaries } = mod.__test
  const expected = {
    tabStatus: ['状态', 'Status'],
    tabStrategy: ['压缩策略', 'Compaction strategy'],
    tabProtect: ['保护与高级', 'Protection & advanced'],
    statsLoading: ['读取中…', 'Reading…'],
    statsStaleNotice: ['刷新失败，当前显示的是上次成功读取的数据。', 'Refresh failed. Showing data from the last successful fetch.'],
    statsLoadFailed: ['读取运行状态失败：{msg}', 'Failed to read runtime status: {msg}'],
    statsLoadFailedHint: ['请检查连接后重试。', 'Check the connection and try again.'],
    statsRetry: ['重试', 'Retry'],
    statsReload: ['重新读取', 'Reload'],
    statsEmptyTitle: ['暂无状态数据', 'No status data yet'],
    statsEmptyDesc: ['暂时没有可显示的运行状态，可重新读取或检查连接。', 'No runtime status to show yet. Try reading again or check your connection.'],
    statsSessionsEmpty: ['暂无活跃会话', 'No active sessions'],
    statsSessionsOverflow: ['另有 {count} 个会话未显示', '{count} more sessions not shown'],
    formLoading: ['正在读取配置…', 'Loading configuration…'],
    statsUnknownError: ['未知错误', 'Unknown error'],
    toggleOn: ['开', 'On'],
    toggleOff: ['关', 'Off'],
  }
  assert.equal(Object.keys(expected).length, 17)
  for (const [key, [zh, en]] of Object.entries(expected)) {
    assert.equal(dictionaries.zh[key], zh, `zh.${key}`)
    assert.equal(dictionaries.en[key], en, `en.${key}`)
  }
})

test('client source avoids prototype theme hooks and hardcoded switch labels', () => {
  for (const banned of ['--dsw-', '演示', '演示数据', 'data-theme', '--frame-top-clearance']) {
    assert.ok(!clientSource.includes(banned), `client/index.js must not contain ${banned}`)
  }
  // Exact '开' / '关' literals may only live in the dictionary entries the switch reads through tr().
  assert.equal((clientSource.match(/'开'/g) || []).length, 1)
  assert.equal((clientSource.match(/'关'/g) || []).length, 1)
  assert.ok(clientSource.includes("toggleOn: '开'"))
  assert.ok(clientSource.includes("toggleOff: '关'"))
  assert.ok(clientSource.includes("tr('toggleOn')"))
  assert.ok(clientSource.includes("tr('toggleOff')"))
  assert.ok(!/\?\s*'开'\s*:\s*'关'/.test(clientSource))
})

test('DcpPluginConfig renders embedded view without duplicate title and binds late configForms', () => {
  const rt = createTestRuntime()
  const { mod } = loadClientModule(rt.React)
  const { DcpPluginConfig, LiveConfigHost, dictionaries } = mod.__test
  const t = (key) => dictionaries.zh[key] ?? key

  // Embedded wrapper has no duplicate title header and no standalone panel class.
  const embedded = DcpPluginConfig({ ctx: null, t, form: undefined })
  assert.equal(embedded.type, 'div')
  assert.equal(embedded.props['data-dcp-plugin-config'], '')
  assert.equal(embedded.props.className, 'dsh-dcp-embedded')
  assert.equal(embedded.props['data-dcp-sidebar-panel'], undefined)
  assert.equal(embedded.children[0].props.header, null)
  assert.equal(embedded.children[0].props.providedForm, undefined)

  // Late configForms activation via ctx.inject(['configForms'], cb).
  let snapshot = { status: 'ready', value: { showInSidebar: true }, revision: 1, writable: true }
  const listeners = new Set()
  const form = {
    getSnapshot: () => snapshot,
    subscribe(fn) {
      listeners.add(fn)
      return () => { listeners.delete(fn) }
    },
    mutate: async () => true,
  }
  /** @type {((s: any) => void) | null} */
  let injectCb = null
  let formsReady = false
  const ctx = {
    get(name) {
      if (name === 'configForms' && formsReady) return { get: (id) => (id === 'dsh-dcp' ? form : undefined) }
      return undefined
    },
    inject(deps, cb) {
      if (Array.isArray(deps) && deps.includes('configForms')) injectCb = cb
      return () => { injectCb = null }
    },
  }

  let tree = rt.render(LiveConfigHost, { ctx, t, providedForm: undefined, header: null })
  assert.ok(findOne(tree, (n) => n.props && n.props['data-dcp-config-unavailable'] !== undefined))
  assert.equal(typeof injectCb, 'function', 'LiveConfigHost must subscribe to late configForms')

  formsReady = true
  const fire = /** @type {any} */ (injectCb)
  fire(ctx)
  tree = rt.render(LiveConfigHost, { ctx, t, providedForm: undefined, header: null })
  assert.equal(tree.type, mod.__test.DcpConfigPage)
  assert.equal(tree.props.header, null)
  assert.deepEqual(tree.props.state, snapshot)
  const pageRt = createTestRuntime()
  const { mod: pageMod } = loadClientModule(pageRt.React)
  const pageTree = pageRt.render(pageMod.__test.DcpConfigPage, tree.props)
  assert.equal(findOne(pageTree, (n) => n.type === 'header' && n.props && n.props.className === 'dsh-dcp-panel-head'), undefined)
  assert.ok(findOne(pageTree, (n) => n.props && n.props['data-field-row'] === 'showInSidebar'))
  pageRt.unmount()
  rt.unmount()
})

test('sidebar.panellist mounts and disposes reactively on showInSidebar while main stays registered', () => {
  const { mod } = loadClientModule()
  const { shouldShowSidebar } = mod.__test
  assert.equal(shouldShowSidebar(undefined), true)
  assert.equal(shouldShowSidebar({ status: 'loading', value: { showInSidebar: false } }), true)
  assert.equal(shouldShowSidebar({ status: 'error', value: { showInSidebar: false } }), true)
  assert.equal(shouldShowSidebar({ status: 'ready', value: {} }), true)
  assert.equal(shouldShowSidebar({ status: 'ready', value: { showInSidebar: true } }), true)
  assert.equal(shouldShowSidebar({ status: 'ready', value: { showInSidebar: false } }), false)

  const mountLifecycle = (initialSnapshot, late = false) => {
    let snapshot = initialSnapshot
    const listeners = new Set()
    const form = {
      getSnapshot: () => snapshot,
      subscribe(fn) {
        listeners.add(fn)
        return () => { listeners.delete(fn) }
      },
    }
    let formsReady = !late
    /** @type {((s: any) => void) | null} */
  let injectCb = null
    const active = new Map()
    const events = []
    const disposers = []
    const ctx = {
      effect(fn) {
        const d = fn()
        if (typeof d === 'function') disposers.push(d)
      },
      get(name) {
        if (name === 'configForms' && formsReady) return { get: (id) => (id === 'dsh-dcp' ? form : undefined) }
        return undefined
      },
      inject(deps, cb) {
        if (Array.isArray(deps) && deps.includes('configForms')) injectCb = cb
        return () => { injectCb = null }
      },
      locale: {
        register: () => () => {},
        bind: () => (k) => k,
      },
      slots: {
        inject(_name, cb) {
          return cb()
        },
        register(opts) {
          const slotKey = `${opts.name}:${opts.key ?? opts.id}`
          active.set(slotKey, opts)
          events.push(['mount', slotKey])
          return () => {
            active.delete(slotKey)
            events.push(['dispose', slotKey])
          }
        },
      },
    }
    mod.apply(ctx)
    return {
      active,
      events,
      setSnapshot(next) {
        snapshot = next
        for (const fn of [...listeners]) fn()
      },
      activateForms() {
        formsReady = true
        if (injectCb) injectCb(ctx)
      },
      disposeAll() {
        for (const d of disposers) d()
      },
    }
  }

  // Case 1: Starts hidden when showInSidebar is already false; main & bundle config stay mounted.
  {
    const h = mountLifecycle({ status: 'ready', value: { showInSidebar: false } })
    assert.equal(h.active.has('main:dsh-dcp'), true)
    assert.equal(h.active.has('plugins.bundle.config:@aiwayds/dsh-dcp'), true)
    assert.equal(h.active.has('sidebar.panellist:dsh-dcp'), false)

    // Turning true remounts sidebar entry immediately.
    h.setSnapshot({ status: 'ready', value: { showInSidebar: true } })
    assert.equal(h.active.has('sidebar.panellist:dsh-dcp'), true)
    assert.equal(h.active.has('main:dsh-dcp'), true)

    // Turning false disposes sidebar entry immediately while main stays registered.
    h.setSnapshot({ status: 'ready', value: { showInSidebar: false } })
    assert.equal(h.active.has('sidebar.panellist:dsh-dcp'), false)
    assert.equal(h.active.has('main:dsh-dcp'), true)

    // Loading/error snapshots fail open.
    h.setSnapshot({ status: 'error', value: { showInSidebar: false } })
    assert.equal(h.active.has('sidebar.panellist:dsh-dcp'), true)

    h.disposeAll()
    assert.equal(h.active.has('sidebar.panellist:dsh-dcp'), false)
  }

  // Case 2: Late configForms activation starts mounted (fail-open), then hides when snapshot reports false.
  {
    const h = mountLifecycle({ status: 'ready', value: { showInSidebar: false } }, true)
    assert.equal(h.active.has('sidebar.panellist:dsh-dcp'), true)
    h.activateForms()
    assert.equal(h.active.has('sidebar.panellist:dsh-dcp'), false)
    assert.equal(h.active.has('main:dsh-dcp'), true)
    h.setSnapshot({ status: 'ready', value: { showInSidebar: true } })
    assert.equal(h.active.has('sidebar.panellist:dsh-dcp'), true)
    h.disposeAll()
  }
})

test('resolveUiTranslator: auto and invalid values defer to host; explicit languages fall back ru→en→key', () => {
  const { mod } = loadClientModule()
  const { resolveUiTranslator, uiLanguageOfSnapshot, dictionaries, DEFAULTS } = mod.__test
  const hostCalls = []
  const hostT = (key) => {
    hostCalls.push(key)
    return `host:${key}`
  }

  for (const value of ['auto', undefined, null, '', 'fr', 'ZH', 123, {}]) {
    assert.equal(resolveUiTranslator(value, hostT), hostT, `${String(value)} must return the host translator unchanged`)
  }
  assert.equal(DEFAULTS.uiLanguage, 'auto')

  for (const lang of ['zh', 'en', 'ru']) {
    const tr = resolveUiTranslator(lang, hostT)
    assert.equal(typeof tr, 'function')
    assert.equal(tr('panelTitle'), dictionaries[lang].panelTitle)
    assert.equal(tr('tabStatus'), dictionaries[lang].tabStatus)
    assert.equal(hostCalls.length, 0, `${lang}: host translator must not be called`)
  }
  const ruFirst = resolveUiTranslator('ru', hostT)
  assert.equal(resolveUiTranslator('ru', hostT), ruFirst, 'explicit language translator keeps a stable identity across resolves')
  assert.equal(resolveUiTranslator('ru', (key) => key), ruFirst, 'explicit language translator identity does not depend on the host translator')
  assert.equal(resolveUiTranslator('auto', hostT), hostT, 'auto still returns the exact host translator')

  dictionaries.en.__onlyEn = 'English only'
  dictionaries.ru.__onlyRu = 'Только ru'
  const trRu = resolveUiTranslator('ru', hostT)
  assert.equal(trRu('__onlyRu'), 'Только ru')
  assert.equal(trRu('__onlyEn'), 'English only', 'missing ru key falls back to en')
  assert.equal(trRu('__missing__'), '__missing__', 'missing everywhere falls back to the key')
  const trZh = resolveUiTranslator('zh', hostT)
  assert.equal(trZh('__onlyRu'), '__onlyRu', 'zh missing key falls back to en, never to another explicit language')
  assert.equal(trZh('__onlyEn'), 'English only')

  assert.equal(uiLanguageOfSnapshot(undefined), 'auto')
  assert.equal(uiLanguageOfSnapshot({ status: 'loading', value: { uiLanguage: 'ru' } }), 'auto')
  assert.equal(uiLanguageOfSnapshot({ status: 'error', value: { uiLanguage: 'ru' } }), 'auto')
  assert.equal(uiLanguageOfSnapshot({ status: 'ready', value: {} }), 'auto')
  assert.equal(uiLanguageOfSnapshot({ status: 'ready', value: { uiLanguage: 'bogus' } }), 'auto')
  assert.equal(uiLanguageOfSnapshot({ status: 'ready', value: { uiLanguage: 'ru' } }), 'ru')
})

test('DcpConfigPage renders interface text from uiLanguage; auto and invalid values use the host translator', () => {
  for (const lang of ['zh', 'en', 'ru']) {
    const rt = createTestRuntime()
    const { mod } = loadClientModule(rt.React)
    const { DcpConfigPage, dictionaries } = mod.__test
    const hostCalls = []
    const hostT = (key) => {
      hostCalls.push(key)
      return `host:${key}`
    }
    const tree = rt.render(DcpConfigPage, {
      t: hostT,
      state: { status: 'ready', value: { uiLanguage: lang, thresholdRatio: 0.7 }, revision: 1, writable: true },
      mutate: async () => true,
      connection: null,
    })
    assert.equal(hostCalls.length, 0, `${lang}: explicit language must bypass host translator`)
    const text = textOf(tree)
    assert.ok(text.includes(dictionaries[lang].tabStatus), `${lang}: tab label`)
    assert.ok(text.includes(dictionaries[lang].uiLanguage), `${lang}: settings field title`)
    assert.ok(text.includes(dictionaries[lang].save), `${lang}: save button`)
    assert.ok(!text.includes('host:tabStatus'), `${lang}: host text must not leak`)
  }

  for (const value of [{}, { uiLanguage: 'auto' }, { uiLanguage: 'fr' }, { uiLanguage: null }]) {
    const rt = createTestRuntime()
    const { mod } = loadClientModule(rt.React)
    const { DcpConfigPage, dictionaries } = mod.__test
    const hostCalls = []
    const hostT = (key) => {
      hostCalls.push(key)
      return `host:${key}`
    }
    const tree = rt.render(DcpConfigPage, {
      t: hostT,
      state: { status: 'ready', value, revision: 1, writable: true },
      mutate: async () => true,
      connection: null,
    })
    assert.ok(hostCalls.includes('tabStatus'), `${JSON.stringify(value)}: host path must be exercised`)
    assert.ok(textOf(tree).includes('host:tabStatus'))
    assert.ok(!textOf(tree).includes(dictionaries.ru.tabStatus), `${JSON.stringify(value)}: no explicit language applied`)
  }
})

test('LiveConfigHost and DcpSidebarPanel re-render in place when uiLanguage changes from auto to ru', () => {
  const hostT = (key) => `host:${key}`

  // Settings page host (embedded or standalone) follows the form snapshot.
  {
    const rt = createTestRuntime()
    const { mod } = loadClientModule(rt.React)
    const { LiveConfigHost, DcpConfigPage, dictionaries } = mod.__test
    let snapshot = { status: 'ready', value: { uiLanguage: 'auto', thresholdRatio: 0.7 }, revision: 1, writable: true }
    const listeners = new Set()
    const form = {
      getSnapshot: () => snapshot,
      subscribe(fn) {
        listeners.add(fn)
        return () => { listeners.delete(fn) }
      },
      mutate: async () => true,
    }
    const ctx = {
      get(name) {
        return name === 'configForms' ? { get: (id) => (id === 'dsh-dcp' ? form : undefined) } : undefined
      },
    }
    let tree = rt.render(LiveConfigHost, { ctx, t: hostT, providedForm: form, header: null })
    assert.equal(tree.type, DcpConfigPage)
    assert.equal(tree.props.t('tabStatus'), 'host:tabStatus')
    assert.equal(listeners.size, 1, 'one form subscription')

    snapshot = { status: 'ready', value: { uiLanguage: 'ru', thresholdRatio: 0.7 }, revision: 2, writable: true }
    for (const fn of [...listeners]) fn()
    tree = rt.render(LiveConfigHost, { ctx, t: hostT, providedForm: form, header: null })
    assert.equal(tree.type, DcpConfigPage)
    assert.equal(tree.props.t('tabStatus'), dictionaries.ru.tabStatus)
    assert.equal(tree.props.state, snapshot)
    assert.equal(listeners.size, 1, 'subscription stays attached across language switch')

    const pageRt = createTestRuntime()
    const { mod: pageMod } = loadClientModule(pageRt.React)
    const pageTree = pageRt.render(pageMod.__test.DcpConfigPage, tree.props)
    assert.equal(findAll(pageTree, (n) => n.props && n.props['data-dcp-config-page'] !== undefined).length, 1, 'single page root')
    assert.ok(textOf(pageTree).includes(dictionaries.ru.tabStatus))
    assert.ok(!textOf(pageTree).includes('host:tabStatus'))
  }

  // Sidebar panel header (and its embedded config page host) follows the snapshot.
  {
    const rt = createTestRuntime()
    const { mod } = loadClientModule(rt.React)
    const { DcpSidebarPanel, LiveConfigHost, dictionaries } = mod.__test
    let snapshot = { status: 'ready', value: { uiLanguage: 'auto' }, revision: 1, writable: true }
    const listeners = new Set()
    const form = {
      getSnapshot: () => snapshot,
      subscribe(fn) {
        listeners.add(fn)
        return () => { listeners.delete(fn) }
      },
    }
    const ctx = {
      get(name) {
        return name === 'configForms' ? { get: (id) => (id === 'dsh-dcp' ? form : undefined) } : undefined
      },
    }
    let tree = rt.render(DcpSidebarPanel, { ctx, t: hostT })
    assert.equal(findAll(tree, (n) => n.props && n.props['data-dcp-sidebar-panel'] !== undefined).length, 1)
    let hostEl = findOne(tree, (n) => n.type === LiveConfigHost)
    assert.ok(hostEl, 'panel renders the live settings host')
    assert.ok(textOf(hostEl.props.header).includes('host:panelTitle'))
    assert.ok(textOf(hostEl.props.header).includes('host:panelDesc'))

    snapshot = { status: 'ready', value: { uiLanguage: 'ru' }, revision: 2, writable: true }
    for (const fn of [...listeners]) fn()
    tree = rt.render(DcpSidebarPanel, { ctx, t: hostT })
    assert.equal(findAll(tree, (n) => n.props && n.props['data-dcp-sidebar-panel'] !== undefined).length, 1, 'no duplicate panel root')
    hostEl = findOne(tree, (n) => n.type === LiveConfigHost)
    assert.ok(hostEl, 'panel still renders the live settings host')
    assert.equal(findAll(hostEl.props.header, (n) => n.props && n.props.className === 'dsh-dcp-panel-head').length, 1, 'single header')
    assert.ok(textOf(hostEl.props.header).includes(dictionaries.ru.panelTitle), 'header handed to the page is Russian')
    assert.ok(textOf(hostEl.props.header).includes(dictionaries.ru.panelDesc))
    assert.equal(listeners.size, 1, 'single subscription for the panel host')

    // The nested settings host reuses the panel's live snapshot instead of subscribing again.
    const nestedRt = createTestRuntime()
    const { mod: nestedMod } = loadClientModule(nestedRt.React)
    const nestedTree = nestedRt.render(nestedMod.__test.LiveConfigHost, hostEl.props)
    assert.equal(listeners.size, 1, 'nested LiveConfigHost must not add a second subscription')
    assert.equal(nestedTree.type, nestedMod.__test.DcpConfigPage)
    assert.equal(nestedTree.props.t('tabStatus'), dictionaries.ru.tabStatus)
    assert.equal(nestedTree.props.state, snapshot)
    nestedRt.unmount()
    assert.equal(listeners.size, 1, 'unmounting the nested host must not drop the panel subscription')
    rt.unmount()
    assert.equal(listeners.size, 0, 'unmounting the panel drops its single subscription')
  }

  // Direct page rerender keeps its own state (active tab) in place.
  {
    const { render, props, dictionaries } = mountPage({
      connection: null,
      state: { status: 'ready', value: { uiLanguage: 'auto', thresholdRatio: 0.7 }, revision: 1, writable: true },
    })
    let tree = render()
    findOne(tree, (n) => n.props && n.props.id === 'dsh-dcp-tab-strategy').props.onClick()
    tree = render()
    assert.equal(findOne(tree, (n) => n.props && n.props.id === 'dsh-dcp-tab-strategy').props['aria-selected'], 'true')
    props.state = { status: 'ready', value: { uiLanguage: 'ru', thresholdRatio: 0.7 }, revision: 2, writable: true }
    tree = render()
    assert.equal(findAll(tree, (n) => n.props && n.props['data-dcp-config-page'] !== undefined).length, 1)
    assert.equal(
      findOne(tree, (n) => n.props && n.props.id === 'dsh-dcp-tab-strategy').props['aria-selected'],
      'true',
      'tab selection survives the language switch',
    )
    assert.ok(textOf(tree).includes(dictionaries.ru.tabStrategy))
  }
})

test('loading or error configForms snapshots render with the host translator without throwing', () => {
  const hostCalls = []
  const hostT = (key) => {
    hostCalls.push(key)
    return `host:${key}`
  }

  {
    const rt = createTestRuntime()
    const { mod } = loadClientModule(rt.React)
    const form = {
      getSnapshot: () => undefined,
      subscribe: () => () => {},
    }
    const tree = rt.render(mod.__test.LiveConfigHost, { ctx: null, t: hostT, providedForm: form, header: null })
    assert.ok(findOne(tree, (n) => n.props && n.props['data-dcp-config-loading'] !== undefined))
    assert.ok(textOf(tree).includes('host:formLoading'))
    assert.ok(hostCalls.includes('formLoading'))
  }

  {
    hostCalls.length = 0
    const rt = createTestRuntime()
    const { mod } = loadClientModule(rt.React)
    const form = {
      getSnapshot: () => ({ status: 'loading', value: { uiLanguage: 'ru' } }),
      subscribe: () => () => {},
    }
    const tree = rt.render(mod.__test.LiveConfigHost, { ctx: null, t: hostT, providedForm: form, header: null })
    assert.equal(tree.type, mod.__test.DcpConfigPage)
    assert.equal(tree.props.t('tabStatus'), 'host:tabStatus', 'loading snapshot falls back to auto')
  }

  {
    hostCalls.length = 0
    const rt = createTestRuntime()
    const { mod } = loadClientModule(rt.React)
    const form = {
      getSnapshot: () => ({ status: 'error', value: { uiLanguage: 'ru' } }),
      subscribe: () => () => {},
    }
    const tree = rt.render(mod.__test.LiveConfigHost, { ctx: null, t: hostT, providedForm: form, header: null })
    assert.equal(tree.type, mod.__test.DcpConfigPage)
    assert.equal(tree.props.t('tabStatus'), 'host:tabStatus', 'error snapshot falls back to auto')
  }
})

test('sidebar.panellist label follows explicit uiLanguage and updates on change; auto keeps host label', () => {
  const { mod } = loadClientModule()
  const { dictionaries } = mod.__test
  let hostLang = 'zh'
  let snapshot = { status: 'ready', value: { uiLanguage: 'auto', showInSidebar: true }, revision: 1, writable: true }
  const listeners = new Set()
  const form = {
    getSnapshot: () => snapshot,
    subscribe(fn) {
      listeners.add(fn)
      return () => { listeners.delete(fn) }
    },
  }
  const active = new Map()
  const events = []
  const disposers = []
  const ctx = {
    effect(fn) {
      const d = fn()
      if (typeof d === 'function') disposers.push(d)
    },
    get(name) {
      return name === 'configForms' ? { get: (id) => (id === 'dsh-dcp' ? form : undefined) } : undefined
    },
    inject() { return () => {} },
    locale: {
      register: () => () => {},
      bind: () => (key) => `${hostLang}:${key}`,
    },
    slots: {
      inject(_name, cb) { return cb() },
      register(opts, component) {
        const slotKey = `${opts.name}:${opts.key ?? opts.id}`
        active.set(slotKey, { opts, component })
        events.push(['mount', slotKey])
        return () => {
          active.delete(slotKey)
          events.push(['dispose', slotKey])
        }
      },
    },
  }
  mod.apply(ctx)
  const sidebarLabel = () => active.get('sidebar.panellist:dsh-dcp').opts.label()
  const mountCount = (slotKey) => events.filter(([kind, slot]) => kind === 'mount' && slot === slotKey).length
  const sidebarEvents = () => events.filter(([, slot]) => slot === 'sidebar.panellist:dsh-dcp')

  assert.equal(sidebarLabel(), 'zh:panelLabel', 'auto keeps host locale resolution')
  assert.equal(mountCount('sidebar.panellist:dsh-dcp'), 1)

  // Host locale changes still flow through the auto label thunk without re-registering.
  hostLang = 'en'
  assert.equal(sidebarLabel(), 'en:panelLabel')
  assert.equal(mountCount('sidebar.panellist:dsh-dcp'), 1)

  const setSnapshot = (next) => {
    snapshot = next
    for (const fn of [...listeners]) fn()
  }

  setSnapshot({ status: 'ready', value: { uiLanguage: 'ru', showInSidebar: true }, revision: 2, writable: true })
  assert.equal(active.has('sidebar.panellist:dsh-dcp'), true)
  assert.equal(sidebarLabel(), dictionaries.ru.panelLabel, 'ru label from plugin dictionary')
  assert.equal(mountCount('sidebar.panellist:dsh-dcp'), 2, 'explicit language switch re-registers the entry')
  assert.equal(sidebarEvents().at(-2)[0], 'dispose')
  assert.equal(mountCount('main:dsh-dcp'), 1, 'main panel stays registered')
  assert.equal(mountCount('plugins.bundle.config:@aiwayds/dsh-dcp'), 1, 'bundle config stays registered')

  // Unrelated snapshot updates with the same language do not churn registrations.
  const before = events.length
  setSnapshot({ status: 'ready', value: { uiLanguage: 'ru', showInSidebar: true, thresholdRatio: 0.5 }, revision: 3, writable: true })
  assert.equal(events.length, before)
  assert.equal(sidebarLabel(), dictionaries.ru.panelLabel)

  setSnapshot({ status: 'ready', value: { uiLanguage: 'zh', showInSidebar: true }, revision: 4, writable: true })
  assert.equal(sidebarLabel(), dictionaries.zh.panelLabel)
  setSnapshot({ status: 'ready', value: { uiLanguage: 'en', showInSidebar: true }, revision: 5, writable: true })
  assert.equal(sidebarLabel(), dictionaries.en.panelLabel)

  // Invalid values fall back to auto / host resolution.
  setSnapshot({ status: 'ready', value: { uiLanguage: 'fr', showInSidebar: true }, revision: 6, writable: true })
  assert.equal(sidebarLabel(), 'en:panelLabel')

  // Hidden while the language changes; re-shown with the new language applied.
  setSnapshot({ status: 'ready', value: { uiLanguage: 'ru', showInSidebar: false }, revision: 7, writable: true })
  assert.equal(active.has('sidebar.panellist:dsh-dcp'), false)
  setSnapshot({ status: 'ready', value: { uiLanguage: 'en', showInSidebar: true }, revision: 8, writable: true })
  assert.equal(sidebarLabel(), dictionaries.en.panelLabel)

  for (const dispose of disposers) dispose()
  assert.equal(active.has('sidebar.panellist:dsh-dcp'), false)
})
