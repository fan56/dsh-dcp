import { mock, test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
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
    if (ref && typeof ref === 'object') {
      ref.current = {
        node,
        focus: () => { focusedNode = node },
      }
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
      slots[index] = { deps, effect: fn, ran: false }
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
  return {
    React,
    render(fn, props) {
      cursor = 0
      const tree = fn(props)
      attachRefs(tree)
      for (const slot of slots) {
        if (slot && slot.effect && !slot.ran) {
          slot.ran = true
          slot.cleanup = slot.effect()
        }
      }
      return tree
    },
    focused: () => focusedNode,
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
  const state = options.state
  const locale = options.locale === 'en' ? 'en' : 'zh'
  const rt = createTestRuntime()
  const { mod } = loadClientModule(rt.React)
  const { DcpConfigPage, dictionaries } = mod.__test
  const t = (key) => dictionaries[locale][key] ?? key
  const props = {
    t,
    state: state ?? {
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

test('client/index.js registers main panel and sidebar entry only', () => {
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
  const registered = regs.map((r) => [r.opts.name, r.opts.key ?? r.opts.id])
  assert.deepEqual(registered, [
    ['main', 'dsh-dcp'],
    ['sidebar.panellist', 'dsh-dcp'],
  ])
  // Regression guard: configuration must not be exposed on the Plugins page.
  assert.ok(!registered.some(([name]) => name === 'plugins.bundle.config' || name === 'plugins.row.config'))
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
})

test('DcpConfigPage renders three tabs, all 21 fields without duplicates, and sections in order', () => {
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
    'thresholdRatio', 'headroomTokens', 'retainRatio', 'retainTokens', 'roundInterval',
    'onModelSwitch', 'modelSwitchMinTokens', 'pruneBeforeCompact', 'dedup', 'purgeErrors',
    'purgeErrorTurns', 'language', 'tokenEstimate', 'notice',
  ]
  const expectedProtect = [
    'maxItems', 'maxItemChars', 'maxSummaryTokens', 'protectedTools', 'protectedFilePatterns',
    'compactionRetries', 'maxOverflowRetries',
  ]
  const byTab = { status: [], strategy: [], protect: [] }
  for (const row of fieldRows) byTab[row.tab].push(row.key)
  assert.equal(fieldRows.length, 21)
  assert.deepEqual(byTab.status, [])
  assert.deepEqual(byTab.strategy, expectedStrategy)
  assert.deepEqual(byTab.protect, expectedProtect)
  const uniqueKeys = new Set(fieldRows.map((row) => row.key))
  assert.equal(uniqueKeys.size, 21)
  assert.deepEqual([...uniqueKeys].sort(), [...expectedStrategy, ...expectedProtect].sort())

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
  assert.equal(statusPanel().props.hidden, undefined)
  assert.equal(strategyPanel().props.hidden, true)
  assert.equal(protectPanel().props.hidden, true)

  const strategyTab = findOne(tree, (n) => n.props && n.props.role === 'tab' && n.props.id === 'dsh-dcp-tab-strategy')
  strategyTab.props.onClick()
  tree = render()
  assert.equal(statusPanel().props.hidden, true)
  assert.equal(strategyPanel().props.hidden, undefined)

  const activeTab = findOne(tree, (n) => n.props && n.props.role === 'tab' && n.props.id === 'dsh-dcp-tab-strategy')
  let prevented = false
  activeTab.props.onKeyDown({ key: 'ArrowRight', preventDefault: () => { prevented = true } })
  tree = render()
  assert.ok(prevented)
  assert.equal(protectPanel().props.hidden, undefined)
  assert.equal(findOne(tree, (n) => n.props && n.props.id === 'dsh-dcp-tab-protect').props['aria-selected'], 'true')

  const protectTab = findOne(tree, (n) => n.props && n.props.role === 'tab' && n.props.id === 'dsh-dcp-tab-protect')
  protectTab.props.onKeyDown({ key: 'Home', preventDefault: () => {} })
  tree = render()
  assert.equal(statusPanel().props.hidden, undefined)
  assert.equal(findOne(tree, (n) => n.props && n.props.id === 'dsh-dcp-tab-status').props['aria-selected'], 'true')
  assert.ok(rt)
})

test('advanced retry validation errors render inline with aria-invalid and visible feedback', () => {
  const { render } = mountPage({ connection: null })
  let tree = render()
  const protectTab = findOne(tree, (n) => n.props && n.props.role === 'tab' && n.props.id === 'dsh-dcp-tab-protect')
  protectTab.props.onClick()
  tree = render()

  for (const key of ['compactionRetries', 'maxOverflowRetries']) {
    const input = findOne(tree, (n) => n.props && n.props['data-field'] === key)
    assert.ok(input, `${key} input must render`)
    input.props.onChange({ target: { value: '-1' } })
  }
  tree = render()

  for (const key of ['compactionRetries', 'maxOverflowRetries']) {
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
  for (const [locale, onText, offText] of [['zh', '开', '关'], ['en', 'On', 'Off']]) {
    const { render } = mountPage({ connection: null, locale })
    const tree = render()
    const switches = findAll(tree, (n) => n.props && n.props.role === 'switch')
    assert.equal(switches.length, 4)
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
