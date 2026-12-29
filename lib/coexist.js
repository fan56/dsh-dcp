/**
 * Coexistence logic for dsh-dcp: pure, side-effect-free helpers that scan the
 * `compaction` providers registered in Cordis's reflect store, classify them
 * (official `compaction-basic`, one of ours, or another engine), and decide
 * whether our automatic triggers must yield and whether our engine should be
 * isolated from the root scope.
 *
 * None of these functions log or throw: scanner failures are returned as an
 * `error` string and every decision falls back to the conservative answer.
 *
 * @module dsh-dcp/coexist
 */
import { fileURLToPath } from 'node:url'

/** The stock compaction engine package. */
export const OFFICIAL_PACKAGE = '@deepseek-ai/dsh-compaction-basic'

/** The stock compaction engine's patch entry id. */
export const OFFICIAL_ENTRY_ID = 'compaction-basic'

/** The stock `/compact` command plugin package. */
export const COMMAND_COMPACT_PACKAGE = '@deepseek-ai/dsh-command-compact'

// `FiberState` from @deepseek-ai/cordis src/fiber.ts (`export const enum
// FiberState { PENDING, LOADING, ACTIVE, FAILED, DISPOSED, UNLOADING }`);
// numeric values are inlined by the TypeScript const-enum compilation.
const FIBER_PENDING = 0
const FIBER_LOADING = 1
const FIBER_ACTIVE = 2
const FIBER_FAILED = 3
const FIBER_DISPOSED = 4
const FIBER_UNLOADING = 5

// Cordis context symbols (cordis/src/utils.ts): Symbol.for('cordis.isolate')
// and Symbol.for('cordis.root').
const kIsolate = Symbol.for('cordis.isolate')
const kRoot = Symbol.for('cordis.root')

/**
 * Extract a readable message from an unknown thrown value.
 * @param {unknown} error
 * @returns {string}
 */
function errorMessage(error) {
  return error instanceof Error ? error.message : String(error)
}

/**
 * Normalize a patch entry `name` to its module/package identity.
 *
 * Steps: strip BOM and paired surrounding quotes; strip an `npm:` alias and
 * keep the target package name; strip the version suffix while preserving a
 * scoped package name; convert `file:` URLs to paths; convert backslashes to
 * slashes; lowercase a Windows drive letter.
 *
 * @param {unknown} name
 * @returns {string | null} normalized name, or `null` for non-strings/empty.
 */
export function normalizeEntryName(name) {
  if (typeof name !== 'string') return null
  let value = name.replace(/^\uFEFF+/, '').trim()
  if (value.length >= 2) {
    const first = value[0]
    const last = value[value.length - 1]
    if ((first === '"' || first === "'") && first === last) {
      value = value.slice(1, -1).trim()
    }
  }
  if (value === '') return null

  // Strip an `npm:` alias and keep the target package name. This also covers
  // `@scope/pkg@npm:target@1`, whose target is `target@1`.
  const npmIndex = value.indexOf('npm:')
  if (npmIndex !== -1) {
    value = value.slice(npmIndex + 4).trim()
    if (value === '') return null
  }

  // Strip a version suffix without cutting paths or scoped names:
  // `@scope/pkg@1` keeps `@scope/pkg`; `pkg@1` keeps `pkg`; paths keep theirs.
  if (value.startsWith('@')) {
    const slash = value.indexOf('/')
    if (slash !== -1) {
      const at = value.indexOf('@', slash + 1)
      if (at !== -1) value = value.slice(0, at)
    }
  } else if (!value.includes('/') && !value.includes('\\')) {
    const at = value.indexOf('@')
    if (at > 0) value = value.slice(0, at)
  }
  if (value === '') return null

  if (/^file:/i.test(value)) {
    try {
      value = fileURLToPath(value)
    } catch {
      value = value.replace(/^file:\/\//i, '')
    }
  }

  value = value.replace(/\\/g, '/')
  value = value.replace(/^([A-Za-z]):/, (_, drive) => `${String(drive).toLowerCase()}:`)
  return value === '' ? null : value
}

/**
 * Classify one patch entry by its `name` option.
 *
 * `official` when the normalized name is the stock package or a path inside
 * that package's `node_modules` directory; `other` for any other non-empty
 * string; `unknown` when the name is missing or non-string.
 *
 * @param {{ name?: unknown } | null | undefined} options
 * @returns {'official' | 'other' | 'unknown'}
 */
export function classifyProviderEntry(options) {
  const normalized = normalizeEntryName(options?.name)
  if (normalized === null) return 'unknown'
  if (normalized === OFFICIAL_PACKAGE) return 'official'
  if (normalized.includes('/node_modules/@deepseek-ai/dsh-compaction-basic/')) return 'official'
  return 'other'
}

/**
 * Enumerate the root plugin loader's entries without throwing.
 *
 * The loader's `entries()` may return an array, a generator, a `Set` or any
 * other iterable (real cordis-plugin-loader returns a generator); the result
 * is materialized into a plain array. A generator that throws while being
 * expanded is caught and reported as `error`. `entries` is `null` only when
 * the loader is missing, `entries` is not a function, or its return value is
 * not iterable.
 *
 * @param {any} ctx - root (or any child) Cordis context
 * @returns {{ entries: any[] | null, error: string | null }}
 */
export function listLoaderEntries(ctx) {
  try {
    const root = ctx && typeof ctx === 'object' && ctx[kRoot] ? ctx[kRoot] : ctx
    const loader = root && typeof root === 'object' ? root.loader : undefined
    if (!loader || typeof loader.entries !== 'function') {
      return { entries: null, error: 'plugin loader unavailable' }
    }
    const iterable = loader.entries()
    if (
      iterable === null
      || iterable === undefined
      || typeof /** @type {any} */ (iterable)[Symbol.iterator] !== 'function'
    ) {
      return { entries: null, error: 'plugin loader entries unavailable' }
    }
    return { entries: [...iterable], error: null }
  } catch (error) {
    return { entries: null, error: errorMessage(error) }
  }
}

/** Read an entry's raw `options.name` (or `name`) without throwing. */
function entryName(entry) {
  try {
    if (!entry || typeof entry !== 'object') return undefined
    const options = entry.options
    if (options && typeof options === 'object' && options.name !== undefined) return options.name
    return entry.name
  } catch {
    return undefined
  }
}

/**
 * Whether an entry is disabled, without throwing.
 *
 * A real cordis-loader `Entry` exposes a boolean `disabled` getter that
 * already folds in its ancestors, so when `entry.disabled` is a boolean it
 * decides. Otherwise (hand-built fixtures) fall back to walking the entry and
 * its `parent` chain for `options.disabled === true` (or a boolean `disabled`
 * on an ancestor).
 */
function entryDisabled(entry) {
  try {
    if (!entry || typeof entry !== 'object') return false
    let flag
    try {
      flag = /** @type {any} */ (entry).disabled
    } catch {
      flag = undefined
    }
    if (typeof flag === 'boolean') return flag
  } catch {
    return false
  }
  try {
    let current = entry
    for (let depth = 0; depth < 8 && current && typeof current === 'object'; depth += 1) {
      if (/** @type {any} */ (current).disabled === true) return true
      const options = /** @type {any} */ (current).options
      if (options && typeof options === 'object' && options.disabled === true) return true
      current = /** @type {any} */ (current).parent
    }
    return false
  } catch {
    return false
  }
}

/**
 * Read an entry's fiber state without throwing. A real `Entry` owns its own
 * `entry.fiber`; `entry.ctx.fiber` belongs to the loader/parent context and is
 * only a fallback for hand-built fixtures. Priority: `entry.fiber.state` →
 * `entry.ctx.fiber.state` → `entry.state`.
 */
function entryFiberState(entry) {
  if (!entry || typeof entry !== 'object') return null
  const source = /** @type {any} */ (entry)
  /** @param {() => unknown} readState */
  const read = (readState) => {
    try {
      const value = readState()
      return typeof value === 'number' ? value : undefined
    } catch {
      return undefined
    }
  }
  const candidates = [
    read(() => source.fiber?.state),
    read(() => source.ctx?.fiber?.state),
    read(() => source.state),
  ]
  for (const value of candidates) {
    if (value !== undefined) return value
  }
  return null
}

/**
 * Classify one loader plugin entry by its `options.name`.
 *
 * `official` for the stock compaction engine package (or a path inside it),
 * `command-compact` for the stock `/compact` command plugin, `other` for any
 * other readable name, `unknown` when the name is missing/non-string.
 *
 * @param {any} entry
 * @returns {'official' | 'command-compact' | 'other' | 'unknown'}
 */
export function classifyLoaderEntry(entry) {
  try {
    const normalized = normalizeEntryName(entryName(entry))
    if (normalized === null) return 'unknown'
    if (classifyProviderEntry({ name: normalized }) === 'official') return 'official'
    if (
      normalized === COMMAND_COMPACT_PACKAGE
      || normalized.includes(`/node_modules/${COMMAND_COMPACT_PACKAGE}/`)
    ) return 'command-compact'
    return 'other'
  } catch {
    return 'unknown'
  }
}

/**
 * Normalize a loader listing input (`listLoaderEntries` result or a bare array).
 * @param {unknown} value
 * @returns {{ entries: any[] | null, error: string | null }}
 */
function normalizeLoaderListing(value) {
  if (Array.isArray(value)) return { entries: value, error: null }
  if (value && typeof value === 'object') {
    const record = /** @type {any} */ (value)
    if (record.error !== null && record.error !== undefined) {
      return { entries: null, error: String(record.error) }
    }
    if (Array.isArray(record.entries)) return { entries: record.entries, error: null }
  }
  return { entries: null, error: 'plugin loader unavailable' }
}

/**
 * @typedef {object} CoexistFacts
 * @property {'active' | 'disabled' | 'absent' | 'error' | 'loading' | 'unknown'} official
 * @property {'on' | 'off' | 'unknown' | 'absent' | 'loading'} officialAuto
 * @property {boolean} rootHeld - a provider occupies (or is loading into) the root scope
 * @property {'enabled' | 'disabled' | 'absent' | 'unknown'} commandCompact
 */

/**
 * Combine the compaction provider scan with the root loader's plugin entries
 * into coexistence facts. The provider store wins over loader entries: a
 * preset may carry an official engine instance that the root loader's entry
 * list does not show. `rootHeld` mirrors `scan.rootHeld` (any non-disposed
 * root provider holds the scope) and falls back to `scan.rootActive`. Never
 * throws.
 *
 * @param {{ scan?: Scan | null, entries?: { entries: any[] | null, error: string | null } | any[] | null }} [input]
 * @returns {CoexistFacts}
 */
export function buildCoexistFacts(input) {
  try {
    const scanIn = input && typeof input === 'object' ? input.scan : undefined
    const scan = scanIn && typeof scanIn === 'object'
      ? /** @type {Scan} */ (scanIn)
      : /** @type {Scan} */ ({ mine: [], official: [], siblings: [], others: [], rootActive: null, rootHeld: null, error: 'scan unavailable' })
    const listing = normalizeLoaderListing(input ? input.entries : undefined)
    const scanFailed = scan.error !== null && scan.error !== undefined
    const autoState = officialAutoState(scan)
    /** @type {CoexistFacts['official']} */
    let official
    if (scanFailed) {
      official = 'unknown'
    } else if (Array.isArray(scan.official) && scan.official.some((provider) => provider && provider.isActive === true)) {
      official = 'active'
    } else if (autoState.loading) {
      official = 'loading'
    } else if (listing.error !== null || listing.entries === null) {
      official = 'unknown'
    } else {
      const officialEntries = listing.entries.filter((entry) => classifyLoaderEntry(entry) === 'official')
      if (officialEntries.length === 0) {
        official = 'absent'
      } else {
        const enabled = officialEntries.filter((entry) => !entryDisabled(entry))
        if (enabled.length === 0) official = 'disabled'
        else if (enabled.every((entry) => entryFiberState(entry) === 3)) official = 'error'
        else official = 'loading'
      }
    }
    /** @type {CoexistFacts['officialAuto']} */
    let officialAuto = autoState.state
    if (official === 'loading') officialAuto = 'loading'
    const rootHeld = Boolean(
      (scan.rootHeld !== null && scan.rootHeld !== undefined)
      || (scan.rootActive !== null && scan.rootActive !== undefined),
    )
    /** @type {CoexistFacts['commandCompact']} */
    let commandCompact
    if (listing.error !== null || listing.entries === null) {
      commandCompact = 'unknown'
    } else {
      const commandEntries = listing.entries.filter((entry) => classifyLoaderEntry(entry) === 'command-compact')
      if (commandEntries.length === 0) commandCompact = 'absent'
      else if (commandEntries.every((entry) => entryDisabled(entry))) commandCompact = 'disabled'
      else commandCompact = 'enabled'
    }
    return { official, officialAuto, rootHeld, commandCompact }
  } catch {
    return { official: 'unknown', officialAuto: 'unknown', rootHeld: false, commandCompact: 'unknown' }
  }
}

/**
 * @typedef {object} ProviderInfo
 * @property {symbol} key - isolation key in the reflect store
 * @property {string} name - service name (always `'compaction'`)
 * @property {string | null} fiberName
 * @property {string | null} entryId
 * @property {unknown} entryName - raw `entry.options.name`
 * @property {number | null} state - numeric FiberState
 * @property {boolean} isActive
 * @property {boolean} isTransitioning
 * @property {boolean} isDcp - the service instance's class carries `static isDcpEngine === true`
 * @property {boolean} sameScopeAsRoot
 * @property {object | null} impl - the Impl record from `reflect.store`
 * @property {'official' | 'other' | 'unknown'} classify
 */

/**
 * @typedef {object} Scan
 * @property {ProviderInfo[]} mine
 * @property {ProviderInfo[]} official
 * @property {ProviderInfo[]} siblings - other dsh-dcp instances (never cause a pause)
 * @property {ProviderInfo[]} others - other non-official engines (never dsh-dcp)
 * @property {ProviderInfo | null} rootActive
 * @property {ProviderInfo | null} rootHeld - first root-scope provider in any
 *   occupying state (PENDING, LOADING, ACTIVE, FAILED, UNLOADING); only
 *   DISPOSED (4) or no provider leaves the root scope free
 * @property {string | null} error
 */

/**
 * Enumerate every `compaction` provider in the root reflect store.
 *
 * Each store entry is isolated in its own try/catch so one malformed record
 * cannot abort the scan; an unavailable store returns an `error` instead of
 * throwing.
 *
 * @param {any} rootCtx - root (or any child) Cordis context
 * @returns {{ providers: ProviderInfo[], error: string | null }}
 */
export function listCompactionProviders(rootCtx) {
  try {
    const root = rootCtx && typeof rootCtx === 'object' && rootCtx[kRoot] ? rootCtx[kRoot] : rootCtx
    const store = root && typeof root === 'object' ? root.reflect?.store : undefined
    if (!store || typeof store !== 'object') {
      return { providers: [], error: 'compaction provider store unavailable' }
    }
    const isolateTable = root[kIsolate]
    const rootScopeKey = isolateTable && typeof isolateTable === 'object' ? isolateTable.compaction : undefined
    /** @type {ProviderInfo[]} */
    const providers = []
    for (const key of Object.getOwnPropertySymbols(store)) {
      try {
        const impl = store[key]
        if (!impl || impl.name !== 'compaction') continue
        const fiber = impl.ctx?.fiber
        const entry = fiber?.entry
        const options = entry?.options
        const state = fiber && typeof fiber.state === 'number' ? fiber.state : null
        const fiberName = fiber && typeof fiber.name === 'string' ? fiber.name : null
        const entryId = entry && typeof entry.id === 'string' ? entry.id : null
        providers.push({
          key,
          name: 'compaction',
          fiberName,
          entryId,
          entryName: options ? options.name : undefined,
          state,
          isActive: state === FIBER_ACTIVE,
          isTransitioning: state === FIBER_PENDING || state === FIBER_LOADING || state === FIBER_UNLOADING,
          isDcp: providerValueIsDcp(impl),
          sameScopeAsRoot: rootScopeKey !== undefined && key === rootScopeKey,
          impl,
          classify: classifyProviderEntry(options),
        })
      } catch {
        // One malformed provider entry must not abort the whole scan.
      }
    }
    return { providers, error: null }
  } catch (error) {
    return { providers: [], error: errorMessage(error) }
  }
}

/**
 * Whether a provider's service instance is a dsh-dcp engine, without throwing.
 * The engine class carries `static isDcpEngine === true`.
 * @param {unknown} impl
 * @returns {boolean}
 */
function providerValueIsDcp(impl) {
  try {
    const value = /** @type {any} */ (impl)?.value
    return value?.constructor?.isDcpEngine === true
  } catch {
    return false
  }
}

/**
 * Read the providing fiber of a scanned provider without throwing.
 * @param {ProviderInfo} provider
 * @returns {any}
 */
function providerFiber(provider) {
  try {
    return /** @type {any} */ (provider.impl)?.ctx?.fiber ?? null
  } catch {
    return null
  }
}

/**
 * Check whether a scanned provider owns a given service instance without
 * throwing.
 * @param {ProviderInfo} provider
 * @param {unknown} self
 * @returns {boolean}
 */
function providerIsInstance(provider, self) {
  if (self === undefined) return false
  try {
    return /** @type {any} */ (provider.impl)?.value === self
  } catch {
    return false
  }
}

/**
 * List and partition compaction providers relative to our own fiber: `mine`
 * (the impl's fiber is `ownFiber`, or its impl value is `self`), `official`,
 * `siblings` (other dsh-dcp instances, matched by `ProviderInfo.isDcp`, which
 * never cause a pause), and `others` (including `unknown`, never dsh-dcp).
 * Also surfaces the ACTIVE provider occupying the root scope, if any (which
 * may be ours in replacement-mount mode), and `rootHeld`: the first
 * root-scope provider in any occupying state (PENDING, LOADING, ACTIVE,
 * FAILED, UNLOADING); only DISPOSED leaves the root free.
 *
 * @param {any} rootCtx
 * @param {any} ownFiber
 * @param {unknown} [self] - our own service instance, to match by identity
 * @returns {Scan}
 */
export function scanCompactionProviders(rootCtx, ownFiber, self) {
  const { providers, error } = listCompactionProviders(rootCtx)
  if (error !== null) return { mine: [], official: [], siblings: [], others: [], rootActive: null, rootHeld: null, error }
  /** @type {ProviderInfo[]} */
  const mine = []
  /** @type {ProviderInfo[]} */
  const official = []
  /** @type {ProviderInfo[]} */
  const siblings = []
  /** @type {ProviderInfo[]} */
  const others = []
  /** @type {ProviderInfo | null} */
  let rootActive = null
  /** @type {ProviderInfo | null} */
  let rootHeld = null
  for (const provider of providers) {
    const isMine = (ownFiber !== undefined && ownFiber !== null && providerFiber(provider) === ownFiber)
      || providerIsInstance(provider, self)
    if (isMine) mine.push(provider)
    else if (provider.classify === 'official') official.push(provider)
    else if (provider.isDcp) siblings.push(provider)
    else others.push(provider)
    if (provider.sameScopeAsRoot && provider.isActive) rootActive = provider
    if (
      rootHeld === null
      && provider.sameScopeAsRoot
      && provider.state !== null
      && provider.state !== FIBER_DISPOSED
    ) rootHeld = provider
  }
  return { mine, official, siblings, others, rootActive, rootHeld, error: null }
}

/**
 * Read `impl.value.config.auto` without throwing.
 * @param {object | null} impl
 * @returns {{ readable: boolean, value: unknown }}
 */
function readProviderAuto(impl) {
  try {
    if (!impl || typeof impl !== 'object') return { readable: false, value: undefined }
    const value = /** @type {any} */ (impl).value
    if (value === null || typeof value !== 'object') return { readable: false, value: undefined }
    const config = value.config
    if (config === null || typeof config !== 'object') return { readable: false, value: undefined }
    return { readable: true, value: config.auto }
  } catch {
    return { readable: false, value: undefined }
  }
}

/**
 * Decide whether dsh-dcp's automatic triggers must yield to another engine.
 *
 * Pauses when `others` contains an ACTIVE provider whose config.auto is not
 * explicitly `false`; an unreadable config (or a non-boolean auto) yields
 * conservatively with `other-engine-unreadable`.
 *
 * @param {Scan} scan
 * @returns {{ paused: boolean, reason: null | 'other-engine' | 'other-engine-unreadable', byEntryId: string | null }}
 */
export function decidePause(scan) {
  if (scan.error !== null) {
    return { paused: true, reason: 'other-engine-unreadable', byEntryId: null }
  }
  /** @type {{ paused: true, reason: 'other-engine', byEntryId: string | null } | null} */
  let fallback = null
  for (const provider of scan.others) {
    if (!provider.isActive) continue
    const auto = readProviderAuto(provider.impl)
    if (!auto.readable) {
      return { paused: true, reason: 'other-engine-unreadable', byEntryId: provider.entryId }
    }
    if (auto.value === false) continue
    if (auto.value === true || auto.value === undefined) {
      if (fallback === null) fallback = { paused: true, reason: 'other-engine', byEntryId: provider.entryId }
      continue
    }
    return { paused: true, reason: 'other-engine-unreadable', byEntryId: provider.entryId }
  }
  return fallback ?? { paused: false, reason: null, byEntryId: null }
}

/**
 * Detect a "replacement mount": a patch entry keeping the official entry id
 * `compaction-basic` but whose `name` no longer resolves to the official
 * package (i.e. the user swapped dsh-dcp into the official slot).
 *
 * @param {{ options?: { id?: unknown, name?: unknown } } | null | undefined} entry
 * @param {string} selfUrl - this module's/base URL, to compare against `name`.
 * @returns {{ replacement: boolean, pathMatch: boolean | null }}
 */
export function detectReplacementMount(entry, selfUrl) {
  const options = entry && typeof entry === 'object' ? entry.options : undefined
  const id = options && typeof options === 'object' ? options.id : undefined
  const replacement = id === OFFICIAL_ENTRY_ID && classifyProviderEntry(options) !== 'official'
  const rawName = options && typeof options === 'object' ? options.name : undefined
  const normalizedName = normalizeEntryName(rawName)
  const normalizedSelf = normalizeEntryName(selfUrl)
  const pathMatch = normalizedName !== null && normalizedSelf !== null
    ? normalizedName === normalizedSelf
    : null
  return { replacement, pathMatch }
}

/**
 * Decide whether our engine must register under `ctx.isolate('compaction')`.
 *
 * Isolation is skipped only for replacement-mount users whose root scope is
 * not held by another provider — including one pending, loading, failed or
 * unloading, since registering on the root would collide with it (only a
 * disposed provider leaves the scope free). Preserves the old root behavior
 * for replacement-mount users.
 *
 * @param {{ scan: Scan, replacement: boolean }} args
 * @returns {{ isolate: boolean, why: 'replacement-mount' | 'always-isolated' | 'root-occupied' }}
 */
export function decideIsolation(args) {
  const { scan, replacement } = args
  if (scan.error !== null) return { isolate: true, why: 'always-isolated' }
  if (!replacement) return { isolate: true, why: 'always-isolated' }
  const rootHeld = scan.rootHeld
  const occupiedByOther = rootHeld !== null && rootHeld !== undefined && !scan.mine.includes(rootHeld)
  if (occupiedByOther) return { isolate: true, why: 'root-occupied' }
  return { isolate: false, why: 'replacement-mount' }
}

/**
 * State of the official engine's automatic compaction, across every ACTIVE
 * official provider (web/desktop presets may carry their own official
 * instance alongside the root one).
 *
 * Any ACTIVE official with `config.auto` `true` or `undefined` yields `'on'`;
 * all ACTIVE officials explicitly `false` yields `'off'`; an unreadable config
 * (or non-boolean auto) yields `'unknown'` unless another one is `'on'`; no
 * ACTIVE official yields `'absent'`. `loading` stays true while any official
 * provider is still transitioning.
 *
 * @param {Scan} scan
 * @returns {{ state: 'on' | 'off' | 'unknown' | 'absent', loading: boolean }}
 */
export function officialAutoState(scan) {
  if (scan.error !== null) return { state: 'unknown', loading: false }
  const official = scan.official
  const loading = official.some((provider) => provider.isTransitioning)
  let activeCount = 0
  let anyOn = false
  let anyUnknown = false
  for (const provider of official) {
    if (!provider.isActive) continue
    activeCount += 1
    const auto = readProviderAuto(provider.impl)
    if (!auto.readable) {
      anyUnknown = true
      continue
    }
    if (auto.value === true || auto.value === undefined) anyOn = true
    else if (auto.value !== false) anyUnknown = true
  }
  if (activeCount === 0) return { state: 'absent', loading }
  if (anyOn) return { state: 'on', loading }
  if (anyUnknown) return { state: 'unknown', loading }
  return { state: 'off', loading }
}

/**
 * Decide whether to warn that `/compact` is unavailable.
 *
 * Purely fact-driven: warns when the official engine is not usable
 * (`disabled`/`absent`/`error`), no provider holds the root compaction scope
 * (a failed/loading/unloading provider counts as holding it), and `/compact`
 * is still enabled. Unknown facts (`official` or `commandCompact` is
 * `unknown`) never warn and never defer: the state is unreadable, not broken.
 * Defers while either side is still loading.
 *
 * `facts.replacement` is accepted for compatibility with existing callers but
 * **ignored** — a replacement mount no longer short-circuits to a warning.
 *
 * @param {{
 *   replacement?: boolean,
 *   official: 'active' | 'disabled' | 'absent' | 'error' | 'loading' | 'unknown',
 *   rootActive: boolean,
 *   commandCompact: 'enabled' | 'disabled' | 'absent' | 'unknown' | 'loading',
 * }} facts
 * @returns {{ warn: boolean, defer: boolean, why: string }}
 */
export function decideCompactMissing(facts) {
  const { official, rootActive, commandCompact } = facts
  if (official === 'unknown' || commandCompact === 'unknown') {
    return { warn: false, defer: false, why: 'unknown' }
  }
  const defer = official === 'loading' || commandCompact === 'loading'
  if (
    (official === 'disabled' || official === 'absent' || official === 'error')
    && !rootActive
    && commandCompact === 'enabled'
  ) {
    return { warn: true, defer, why: `official-${official}` }
  }
  let why = 'ok'
  if (defer) why = 'loading'
  else if (official === 'active') why = 'official-active'
  else if (commandCompact !== 'enabled') why = `command-${commandCompact}`
  else if (rootActive) why = 'root-active'
  return { warn: false, defer, why }
}

/**
 * Decide whether to warn that the official engine's automatic compaction is
 * still on alongside ours. A replacement mount, our own auto switch being
 * off, or an already-paused dsh-dcp (another engine is responsible) all
 * suppress the warning; `loading` defers until the official engine settles.
 *
 * @param {{
 *   officialAuto: 'on' | 'off' | 'unknown' | 'absent' | 'loading',
 *   ownAuto: boolean,
 *   paused: boolean,
 *   replacement: boolean,
 * }} facts
 * @returns {{ warn: boolean, defer: boolean, why: string }}
 */
export function decideOfficialAutoNotice(facts) {
  const { officialAuto, ownAuto, paused, replacement } = facts
  if (replacement) return { warn: false, defer: false, why: 'replacement-mount' }
  if (!ownAuto) return { warn: false, defer: false, why: 'own-auto-off' }
  if (paused) return { warn: false, defer: false, why: 'paused' }
  if (officialAuto === 'loading') return { warn: false, defer: true, why: 'loading' }
  if (officialAuto === 'on') return { warn: true, defer: false, why: 'official-auto-on' }
  return { warn: false, defer: false, why: 'ok' }
}

/**
 * Whitelisted status/stats snapshot: booleans, enums and reason codes only
 * (no module paths, fiber references, or other entries' raw names).
 *
 * When the root compaction scope is empty (as on DSH 0.4 Web/Desktop, where
 * presets mount `compaction-basic` inside isolated preset groups), active
 * preset-scoped official providers resolve `compactEngine` to `'official'`
 * (consistent with `buildCoexistFacts` and `officialAutoState`).
 *
 * @param {{ scan: Scan, isolate: boolean, replacement: boolean, mode?: 'auto' | 'manual' }} input
 * @returns {{
 *   isolated: boolean,
 *   replacementMount: boolean,
 *   auto: 'on' | 'paused' | 'off',
 *   pauseReason: null | 'manual' | 'auto-off' | 'other-engine' | 'other-engine-unreadable',
 *   officialAuto: 'on' | 'off' | 'unknown' | 'absent',
 *   compactEngine: 'mine' | 'official' | 'other' | 'none',
 * }}
 */
export function buildStatusSnapshot(input) {
  const { scan, isolate, replacement, mode } = input
  const pause = decidePause(scan)
  const official = officialAutoState(scan)
  /** @type {'on' | 'paused' | 'off'} */
  let auto
  /** @type {null | 'manual' | 'auto-off' | 'other-engine' | 'other-engine-unreadable'} */
  let pauseReason = null
  if (mode === 'manual') {
    auto = 'off'
    pauseReason = 'manual'
  } else if (pause.paused) {
    auto = 'paused'
    pauseReason = pause.reason
  } else {
    auto = 'on'
  }
  /** @type {'mine' | 'official' | 'other' | 'none'} */
  let compactEngine = 'none'
  const rootActive = scan.rootActive
  if (rootActive !== null) {
    if (scan.mine.includes(rootActive)) compactEngine = 'mine'
    else if (rootActive.classify === 'official') compactEngine = 'official'
    else compactEngine = 'other'
  } else if (
    (scan.error === null || scan.error === undefined)
    && Array.isArray(scan.official)
    && scan.official.some((provider) => provider && provider.isActive === true)
  ) {
    compactEngine = 'official'
  }
  return {
    isolated: isolate,
    replacementMount: replacement,
    auto,
    pauseReason,
    officialAuto: official.state,
    compactEngine,
  }
}
