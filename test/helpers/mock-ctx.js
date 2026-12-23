/**
 * Shared cordis-shaped mock context for DcpEngine tests.
 *
 * One constructor replaces the hand-written ctx doubles scattered across the
 * engine test files, and adds an `isolate()`-aware provider view so tests keep
 * working once DcpEngine registers itself under `ctx.isolate('compaction')`.
 *
 * Model:
 *  - listeners, effects, commands, skill providers, warnings and the logger
 *    are shared by every context derived through `isolate()`.
 *  - `get(name)` / `reflect.provide(name, impl)` resolve per-name scopes:
 *    a derived ctx isolates only the requested service name; every other name
 *    keeps resolving against the shared table. A provider registered inside an
 *    isolated scope is invisible to the parent (and vice versa); two
 *    `isolate(name, sameLabel)` calls share one scope, while `isolate(name)`
 *    without a label creates a fresh independent scope each time.
 *  - `fiber.entry` and `loader.entries()` are injected from options for
 *    consumers that inspect entry metadata. The `fiber` option can carry
 *    `state`, `name` and a cordis-shaped `entry` (`{ id, options: { id, name } }`).
 *    `loader.entries()` returns a generator by default, matching the real
 *    cordis loader (`entriesAsArray: true` switches it back to a plain array).
 *    Loader entries are normalized to the real `Entry` shape —
 *    `{ options: { id, name, config }, fiber: { state }, ctx: { fiber: { state: 2 } },
 *    parent, get disabled() }` — accepting either full objects or shorthands
 *    `{ id, name, state, disabled }`; both `fiber.state` and `ctx.fiber.state`
 *    are populated from `state`.
 *  - `isolate(name)` derives a child ctx that shares `fiber` (and the root
 *    symbol and `reflect.store`) with its parent.
 *  - `reflect.store` mirrors cordis's Impl table: an ordinary object keyed by
 *    a per-scope symbol whose values are `{ name, ctx, value }` records; the
 *    root ctx exposes `ctx[Symbol.for('cordis.isolate')]` with each
 *    non-isolated service's root scope key.
 *  - `createSiblingCtx(rootCtx, { id, name, state, fiberName })` builds another
 *    plugin context on the same root/store with its own `fiber`
 *    (`{ state, name, entry: { id, options: { id, name } } }`), so tests can
 *    register a different engine's provider under a separate fiber;
 *    `registerOtherEngine(rootCtx, { id, name, state, auto, isolated })`
 *    wraps that with a scoped `compaction` provider value `{ config: { auto } }`
 *    and returns state/config mutators.
 *
 * Differences from real cordis:
 *  - Plain objects with prototype inheritance, not a Context proxy; service
 *    properties (tokenMeter, logger, ...) are ordinary own properties on the
 *    root ctx, so mutations made after `isolate()` are visible to derivatives.
 *  - `on`/`emit` are synchronous and simple; there is no waterfall/event
 *    dispatch machinery. `emit` just invokes registered listeners.
 *  - `effect(factory)` runs a generator factory synchronously and records its
 *    yielded disposers; there is no async fiber lifecycle, nesting, or
 *    effect-tree metadata.
 *  - No registry, `inject()`, intercepts, or dependency activation. `get()`
 *    does not throw for unknown names (returns undefined), and for a
 *    non-isolated name it falls back to a same-named service property.
 *  - `isolate()` splits only `get`/`reflect.provide` lookup; ordinary property
 *    access on a derived ctx still inherits the root's service properties
 *    (e.g. `iso.compaction` reads a property set on the root ctx). It shares
 *    the parent's `fiber`, root symbol and `reflect.store` like cordis, but
 *    does not create a cordis fiber object.
 *  - `reflect.provide` records the value synchronously and returns a disposer
 *    (like cordis) but does not notify dependents; registering a second value
 *    in the same scope throws like cordis.
 */

/** @typedef {{ value: unknown, hasValue: boolean, key: symbol }} Scope */

const kRoot = Symbol.for('cordis.root')
const kIsolate = Symbol.for('cordis.isolate')

/** @type {WeakMap<object, Record<string, Scope>>} */
const VIEW_SCOPES = new WeakMap()

/** Root ctx -> shared store/listener state, for sibling plugin contexts. */
/** @type {WeakMap<object, { providers: Map<string, unknown>, labelScopes: Map<unknown, Map<string, Scope>>, store: Record<PropertyKey, { name: string, ctx: any, value: unknown }>, rootIsolate: Record<string, symbol> }>} */
const ROOT_SHARED = new WeakMap()

const RESERVED_PROPERTIES = new Set([
  'on',
  'effect',
  'emit',
  'get',
  'isolate',
  'reflect',
  'fiber',
  'loader',
  '__listeners',
  '__warnings',
  '__commands',
  '__effects',
  '__skillProviders',
  '__surfaceTokens',
])

/**
 * @param {{ id?: string, name?: string, disabled?: boolean, config?: unknown }} entry
 * @param {object} [fiber]
 */
function makeFiber(entry, fiber) {
  if (fiber && entry) return { ...fiber, entry }
  if (fiber) return fiber
  if (entry) return { entry }
  return undefined
}

/**
 * Normalize a loader entry to the real cordis `Entry` shape. Accepts either a
 * full entry (`options`, `fiber`, `ctx`, `parent`, `disabled`) or a shorthand
 * `{ id, name, state, disabled }`, mutating the input object in place so tests
 * that hold a reference can still toggle `disabled` or inspect it.
 *
 * @param {any} entry
 * @returns {any}
 */
function normalizeLoaderEntry(entry) {
  if (!entry || typeof entry !== 'object') return entry
  const optionsIn = entry.options && typeof entry.options === 'object' ? entry.options : {}
  const id = optionsIn.id ?? entry.id
  const name = optionsIn.name ?? entry.name
  const config = optionsIn.config ?? entry.config
  const state = typeof entry.fiber?.state === 'number'
    ? entry.fiber.state
    : typeof entry.state === 'number'
      ? entry.state
      : typeof entry.ctx?.fiber?.state === 'number'
        ? entry.ctx.fiber.state
        : 2
  /** @type {Record<string, unknown>} */
  const options = { ...optionsIn }
  if (id !== undefined) options.id = id
  if (name !== undefined) options.name = name
  if (config !== undefined) options.config = config
  const fiber = entry.fiber && typeof entry.fiber === 'object' ? { ...entry.fiber, state } : { state }
  const ctx = entry.ctx && typeof entry.ctx === 'object' && entry.ctx.fiber
    ? entry.ctx
    : { fiber: { state } }
  const parent = entry.parent ?? null
  let disabled = entry.disabled === true || optionsIn.disabled === true

  entry.options = options
  entry.fiber = fiber
  entry.ctx = ctx
  entry.parent = parent
  delete entry.id
  delete entry.name
  delete entry.state
  delete entry.config
  Object.defineProperty(entry, 'disabled', {
    enumerable: true,
    configurable: true,
    get: () => disabled || (parent !== null && parent.disabled === true),
    set: (/** @type {unknown} */ value) => {
      disabled = Boolean(value)
    },
  })
  return entry
}

/**
 * @param {object[]} entries
 * @param {boolean} [asArray]
 */
function makeLoader(entries, asArray = false) {
  if (asArray) return { entries: () => entries }
  return {
    * entries() {
      yield* entries
    },
  }
}

/**
 * @param {object} ctx
 * @returns {Record<string, Scope>}
 */
function scopesOf(ctx) {
  return VIEW_SCOPES.get(ctx) ?? Object.create(null)
}

/**
 * @param {object} ctx
 * @param {string} name
 * @returns {Scope | undefined}
 */
function findScope(ctx, name) {
  const scopes = scopesOf(ctx)
  return name in scopes ? scopes[name] : undefined
}

/**
 * @param {{ providers: Map<string, unknown>, labelScopes: Map<unknown, Map<string, Scope>> }} shared
 * @param {string} name
 * @param {unknown} label
 */
function scopeForLabel(shared, name, label) {
  let byName = shared.labelScopes.get(label)
  if (!byName) {
    byName = new Map()
    shared.labelScopes.set(label, byName)
  }
  let scope = byName.get(name)
  if (!scope) {
    scope = { value: undefined, hasValue: false, key: Symbol(name) }
    byName.set(name, scope)
  }
  return scope
}

/**
 * @param {object} ctx
 * @param {{
 *   providers: Map<string, unknown>,
 *   labelScopes: Map<unknown, Map<string, Scope>>,
 *   store: Record<PropertyKey, { name: string, ctx: any, value: unknown }>,
 *   rootIsolate: Record<string, symbol>,
 * }} shared
 */
function attachViewMethods(ctx, shared) {
  /** @param {string} name */
  ctx.get = (name) => {
    const scope = findScope(ctx, name)
    if (scope) return scope.hasValue ? scope.value : undefined
    if (shared.providers.has(name)) return shared.providers.get(name)
    if (!RESERVED_PROPERTIES.has(name) && name in ctx) return ctx[name]
    return undefined
  }

  /**
   * Minimal `ctx.provide(name, value)` mirroring cordis: register in the
   * shared provider table, return a disposer, and reject duplicate names in
   * the same scope.
   * @param {string} name
   * @param {unknown} value
   * @returns {() => void}
   */
  ctx.provide = (name, value) => ctx.reflect.provide(name, value)

  ctx.isolate = (name, label) => {
    const parentScopes = scopesOf(ctx)
    const scopes = Object.create(parentScopes)
    scopes[name] = label === undefined
      ? { value: undefined, hasValue: false, key: Symbol(name) }
      : scopeForLabel(shared, name, label)
    const child = Object.create(ctx)
    VIEW_SCOPES.set(child, scopes)
    const parentIsolate = /** @type {Record<string, symbol>} */ (ctx[kIsolate] ?? Object.create(null))
    const isolateTable = Object.create(parentIsolate)
    isolateTable[name] = scopes[name].key
    const anyChild = /** @type {any} */ (child)
    anyChild[kIsolate] = isolateTable
    attachViewMethods(child, shared)
    return child
  }

  ctx.reflect = {
    store: shared.store,
    /** @param {string} name @param {unknown} value */
    provide: (name, value) => {
      const scope = findScope(ctx, name)
      if (scope) {
        if (scope.hasValue) throw new Error(`service "${name}" has been registered`)
        scope.value = value
        scope.hasValue = true
        shared.store[scope.key] = { name, ctx, value }
        return () => {
          if (scope.hasValue && scope.value === value) {
            scope.hasValue = false
            scope.value = undefined
            if (shared.store[scope.key]?.value === value) delete shared.store[scope.key]
          }
        }
      }
      if (shared.providers.has(name)) throw new Error(`service "${name}" has been registered`)
      shared.rootIsolate[name] ??= Symbol(name)
      const key = shared.rootIsolate[name]
      shared.providers.set(name, value)
      shared.store[key] = { name, ctx, value }
      return () => {
        if (shared.providers.get(name) === value) shared.providers.delete(name)
        if (shared.store[key]?.value === value) delete shared.store[key]
      }
    },
  }
}

/**
 * Build a cordis-shaped mock context for engine tests.
 *
 * @param {{
 *   tokenMeter?: object,
 *   llm?: object,
 *   sessions?: object[] | object,
 *   sessionProjections?: object,
 *   skills?: object,
 *   logger?: object,
 *   fiber?: object,
 *   entry?: { id?: string, name?: string, disabled?: boolean, config?: unknown },
 *   entries?: object[],
 *   entriesAsArray?: boolean,
 *   loader?: object,
 *   surfaceTokens?: number,
 *   services?: Record<string, unknown>,
 * }} [options]
 * @returns {any} a mock ctx with shared state and isolate-aware get/provide
 */
export function createMockCtx(options = {}) {
  /** @type {Map<string, Function[]>} */
  const listeners = new Map()
  /** @type {string[]} */
  const warnings = []
  /** @type {object[]} */
  const commands = []
  /** @type {object[]} */
  const effects = []
  /** @type {Function[]} */
  const skillProviders = []
  /** @type {Map<string, unknown>} */
  const providers = new Map()
  /** @type {Map<unknown, Map<string, Scope>>} */
  const labelScopes = new Map()
  /** @type {Record<PropertyKey, { name: string, ctx: any, value: unknown }>} */
  const store = Object.create(null)
  /** @type {Record<string, symbol>} */
  const rootIsolate = Object.create(null)
  const shared = { providers, labelScopes, store, rootIsolate }

  const root = {}
  ROOT_SHARED.set(root, shared)

  const anyRoot = /** @type {any} */ (root)
  anyRoot[kRoot] = root
  anyRoot[kIsolate] = rootIsolate

  root.__listeners = listeners
  root.__warnings = warnings
  root.__commands = commands
  root.__effects = effects
  root.__skillProviders = skillProviders
  root.__surfaceTokens = options.surfaceTokens ?? 100000

  root.on = (event, handler) => {
    let handlers = listeners.get(event)
    if (!handlers) {
      handlers = []
      listeners.set(event, handlers)
    }
    handlers.push(handler)
    return () => {
      const list = listeners.get(event)
      if (!list) return
      const index = list.indexOf(handler)
      if (index !== -1) list.splice(index, 1)
    }
  }

  root.emit = (event, ...args) => {
    const handlers = listeners.get(event)
    if (!handlers) return
    for (const handler of [...handlers]) handler(...args)
  }

  root.effect = (factory, label) => {
    const result = factory()
    /** @type {Function[]} */
    const disposers = []
    if (result && typeof result.next === 'function') {
      let step = result.next()
      while (!step.done) {
        if (typeof step.value === 'function') disposers.push(step.value)
        step = result.next()
      }
    } else if (typeof result === 'function') {
      disposers.push(result)
    }
    /** @type {{ label: string | undefined, disposers: Function[], disposed: boolean, dispose: () => void }} */
    const record = {
      label,
      disposers,
      disposed: false,
      dispose: () => {},
    }
    record.dispose = () => {
      if (record.disposed) return
      record.disposed = true
      for (const dispose of disposers) dispose()
    }
    effects.push(record)
    return record.dispose
  }

  root.commands = {
    /** @param {any} command */
    register(command) {
      commands.push(command)
      return () => {
        const index = commands.indexOf(command)
        if (index !== -1) commands.splice(index, 1)
      }
    },
  }

  root.logger = options.logger ?? {
    info: () => {},
    warn: (/** @type {unknown} */ text) => { warnings.push(String(text)) },
  }

  if (options.tokenMeter) {
    root.tokenMeter = options.tokenMeter
  } else {
    root.tokenMeter = {
      estimateMessage: () => 0,
      measure: () => ({ surfaceTokens: root.__surfaceTokens }),
    }
  }

  if (options.skills) {
    root.skills = options.skills
  } else {
    root.skills = {
      /** @param {Function} provider */
      registerProvider(provider) {
        skillProviders.push(provider)
        return () => {
          const index = skillProviders.indexOf(provider)
          if (index !== -1) skillProviders.splice(index, 1)
        }
      },
    }
  }

  root.sessionProjections = options.sessionProjections ?? {
    register: () => () => {},
  }

  if (options.sessions !== undefined) {
    root.sessions = Array.isArray(options.sessions)
      ? { list: () => /** @type {object[]} */ (options.sessions) }
      : options.sessions
  }

  if (options.llm !== undefined) root.llm = options.llm

  const fiber = makeFiber(options.entry ?? /** @type {any} */ (undefined), options.fiber)
  if (fiber !== undefined) root.fiber = fiber

  if (options.loader !== undefined) root.loader = options.loader
  else if (options.entries !== undefined) {
    const entries = options.entries.map((entry) => normalizeLoaderEntry(entry))
    root.loader = makeLoader(entries, options.entriesAsArray === true)
  }

  if (options.services) Object.assign(root, options.services)

  VIEW_SCOPES.set(root, Object.create(null))
  attachViewMethods(root, shared)
  return root
}

// ---------------------------------------------------------------------------
// Observation helpers (the mock state is also exposed as `__listeners`,
// `__warnings`, `__commands`, `__effects`, `__skillProviders` on the ctx).

/**
 * Build a sibling plugin context sharing this root's store, isolate table,
 * listeners and services, but with its own `fiber`. The fiber carries
 * `state` and `entry = { id, options: { id, name } }` so provider scans see
 * the plugin as an independent fiber; mutate `ctx.fiber.state` to simulate
 * lifecycle transitions.
 *
 * @param {any} rootCtx - a context returned by `createMockCtx`
 * @param {{
 *   id?: string,
 *   name?: string,
 *   state?: number,
 *   fiberName?: string,
 * }} [options]
 * @returns {any} a sibling ctx with its own fiber
 */
export function createSiblingCtx(rootCtx, options = {}) {
  const root = rootCtx && typeof rootCtx === 'object' && rootCtx[kRoot] ? rootCtx[kRoot] : rootCtx
  const shared = ROOT_SHARED.get(root)
  if (!shared) throw new Error('createSiblingCtx requires a context built by createMockCtx')
  const ctx = Object.create(root)
  VIEW_SCOPES.set(ctx, Object.create(null))
  const id = options.id ?? 'plugin'
  const name = options.name ?? id
  ctx.fiber = {
    state: options.state ?? 2,
    name: options.fiberName ?? id,
    entry: { id, options: { id, name } },
  }
  attachViewMethods(ctx, shared)
  return ctx
}

/**
 * Register another compaction engine on `rootCtx`'s root/store under its own
 * fiber. By default the provider lives in a fresh isolated `compaction` scope
 * (so it coexists with an isolated dsh-dcp); pass `isolated: false` to claim
 * the root scope. The provider value is `{ config: { auto } }` (with the
 * `auto` key omitted when `auto` is undefined).
 *
 * @param {any} rootCtx
 * @param {{
 *   id?: string,
 *   name?: string,
 *   state?: number,
 *   auto?: unknown,
 *   isolated?: boolean,
 *   fiberName?: string,
 * }} [spec]
 * @returns {{
 *   ctx: any,
 *   scopeCtx: any,
 *   value: { config: Record<string, unknown> },
 *   dispose: () => void,
 *   setState: (state: number) => void,
 *   setAuto: (auto: unknown) => void,
 * }}
 */
export function registerOtherEngine(rootCtx, spec = {}) {
  const ctx = createSiblingCtx(rootCtx, spec)
  const scopeCtx = spec.isolated === false ? ctx : ctx.isolate('compaction')
  const config = spec.auto === undefined ? {} : { auto: spec.auto }
  const value = { config }
  const dispose = scopeCtx.reflect.provide('compaction', value)
  return {
    ctx,
    scopeCtx,
    value,
    dispose,
    setState(state) {
      ctx.fiber.state = state
    },
    setAuto(auto) {
      if (auto === undefined) delete value.config.auto
      else value.config.auto = auto
    },
  }
}

/**
 * Registered listener functions for one event, in registration order.
 *
 * @param {any} ctx
 * @param {string} event
 * @returns {Function[]}
 */
export function listListeners(ctx, event) {
  const handlers = ctx.__listeners?.get(event)
  return handlers ? [...handlers] : []
}

/**
 * Invoke every listener registered for `event` (no waterfall semantics).
 *
 * @param {any} ctx
 * @param {string} event
 * @param {...unknown} args
 */
export function emit(ctx, event, ...args) {
  for (const handler of listListeners(ctx, event)) handler(...args)
}

/**
 * Effect records registered through `ctx.effect()`.
 *
 * @param {any} ctx
 * @param {{ active?: boolean }} [options]
 * @returns {Array<{ label: string | undefined, disposers: Function[], disposed: boolean, dispose: () => void }>}
 */
export function listEffects(ctx, options = {}) {
  const effects = ctx.__effects ?? []
  return options.active ? effects.filter((/** @type {any} */ effect) => !effect.disposed) : [...effects]
}

/**
 * Commands registered through `ctx.commands.register()`.
 *
 * @param {any} ctx
 * @returns {any[]}
 */
export function listCommands(ctx) {
  return [...(ctx.__commands ?? [])]
}
