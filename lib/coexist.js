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

// `FiberState` from @deepseek-ai/cordis src/fiber.ts (`export const enum
// FiberState { PENDING, LOADING, ACTIVE, FAILED, DISPOSED, UNLOADING }`);
// numeric values are inlined by the TypeScript const-enum compilation.
const FIBER_PENDING = 0
const FIBER_LOADING = 1
const FIBER_ACTIVE = 2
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
 * @typedef {object} ProviderInfo
 * @property {symbol} key - isolation key in the reflect store
 * @property {string} name - service name (always `'compaction'`)
 * @property {string | null} fiberName
 * @property {string | null} entryId
 * @property {unknown} entryName - raw `entry.options.name`
 * @property {number | null} state - numeric FiberState
 * @property {boolean} isActive
 * @property {boolean} isTransitioning
 * @property {boolean} sameScopeAsRoot
 * @property {object | null} impl - the Impl record from `reflect.store`
 * @property {'official' | 'other' | 'unknown'} classify
 */

/**
 * @typedef {object} Scan
 * @property {ProviderInfo[]} mine
 * @property {ProviderInfo[]} official
 * @property {ProviderInfo[]} others
 * @property {ProviderInfo | null} rootActive
 * @property {ProviderInfo | null} rootHeld - first root-scope provider in any
 *   occupying state (PENDING, LOADING, ACTIVE, UNLOADING)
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
 * and `others` (including `unknown`). Also surfaces the ACTIVE provider
 * occupying the root scope, if any (which may be ours in replacement-mount
 * mode), and `rootHeld`: the first root-scope provider in any occupying state
 * (PENDING, LOADING, ACTIVE, UNLOADING).
 *
 * @param {any} rootCtx
 * @param {any} ownFiber
 * @param {unknown} [self] - our own service instance, to match by identity
 * @returns {Scan}
 */
export function scanCompactionProviders(rootCtx, ownFiber, self) {
  const { providers, error } = listCompactionProviders(rootCtx)
  if (error !== null) return { mine: [], official: [], others: [], rootActive: null, rootHeld: null, error }
  /** @type {ProviderInfo[]} */
  const mine = []
  /** @type {ProviderInfo[]} */
  const official = []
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
    else others.push(provider)
    if (provider.sameScopeAsRoot && provider.isActive) rootActive = provider
    if (
      rootHeld === null
      && provider.sameScopeAsRoot
      && (provider.isActive || provider.isTransitioning)
    ) rootHeld = provider
  }
  return { mine, official, others, rootActive, rootHeld, error: null }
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
 * not held by another provider — including one still loading or unloading,
 * since registering on the root would collide with it. Preserves the old root
 * behavior for replacement-mount users.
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
 * State of the official engine's automatic compaction.
 *
 * @param {Scan} scan
 * @returns {{ state: 'on' | 'off' | 'unknown' | 'absent', loading: boolean }}
 */
export function officialAutoState(scan) {
  if (scan.error !== null) return { state: 'unknown', loading: false }
  const official = scan.official
  const loading = official.some((provider) => provider.isTransitioning)
  const active = official.find((provider) => provider.isActive)
  if (active === undefined) return { state: 'absent', loading }
  const auto = readProviderAuto(active.impl)
  if (!auto.readable) return { state: 'unknown', loading }
  if (auto.value === false) return { state: 'off', loading }
  return { state: 'on', loading }
}

/**
 * Decide whether to warn that `/compact` is unavailable.
 *
 * Warns on a replacement mount, or when the official engine is not usable
 * (`disabled`/`absent`/`error`), nothing occupies the root compaction scope,
 * and `/compact` is still advertised. Defers while either side is loading.
 *
 * @param {{
 *   replacement: boolean,
 *   official: 'active' | 'disabled' | 'absent' | 'error' | 'loading',
 *   rootActive: boolean,
 *   commandCompact: 'enabled' | 'disabled' | 'absent' | 'loading',
 * }} facts
 * @returns {{ warn: boolean, defer: boolean, why: string }}
 */
export function decideCompactMissing(facts) {
  const { replacement, official, rootActive, commandCompact } = facts
  const defer = official === 'loading' || commandCompact === 'loading'
  if (replacement) return { warn: true, defer, why: 'replacement-mount' }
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
 * Whitelisted status/stats snapshot: booleans, enums and reason codes only
 * (no module paths, fiber references, or other entries' raw names).
 *
 * @param {{ scan: Scan, isolate: boolean, replacement: boolean, mode?: 'auto' | 'manual' }} input
 * @returns {{
 *   isolated: boolean,
 *   replacementMount: boolean,
 *   auto: 'on' | 'paused' | 'off',
 *   pauseReason: null | 'other-engine' | 'other-engine-unreadable',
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
  /** @type {null | 'other-engine' | 'other-engine-unreadable'} */
  let pauseReason = null
  if (mode === 'manual') {
    auto = 'off'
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
