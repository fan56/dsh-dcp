/**
 * dsh-dcp — deterministic context-pruning compaction backend for dsh.
 *
 * Replaces `compaction-basic`'s LLM summarization with a deterministic,
 * template-based checkpoint extractor: zero auxiliary LLM calls per
 * compaction, stable output for identical input, Chinese-friendly trigger
 * tuning via the usual policy keys. Everything else — pressure triggers,
 * retention, overflow recovery, durable transactions, tool-pairing safety —
 * is inherited from `BasicCompactionEngine`, whose `summarize()` is the sole
 * customization seam (see docs/subsystems/compaction.md in deepseek-harness).
 *
 * Coexists with the official `@deepseek-ai/dsh-compaction-basic` engine by
 * default: dsh-dcp registers `compaction` in an isolated scope
 * (`ctx.isolate('compaction')`), so the official engine keeps the root scope.
 * A legacy replacement mount (a `compaction-basic` entry whose `name` points
 * at dsh-dcp) still registers in the root scope when that scope is free —
 * preserving `/compact` for those profiles — and logs a migration warning.
 *
 * Design references Opencode-DCP/opencode-dynamic-context-pruning: dedup
 * repeated tool calls, purge stale errors, technical summaries instead of
 * prose, `/dcp` command, defaults that work with no configuration.
 *
 * Mount (home-level patch, `~/.dsh/cordis.patch.yml`):
 *
 * ```yaml
 * # keep the official engine available for /compact, without its auto triggers
 * - id: compaction-basic
 *   name: '@deepseek-ai/dsh-compaction-basic'
 *   config:
 *     auto: false
 * # mount dsh-dcp in its own isolated compaction scope
 * - insert:
 *     - id: dsh-dcp
 *       name: '@aiwayds/dsh-dcp'
 *       config:
 *         thresholdRatio: 0.7   # optional; 0.7 = this bundle patch's mount value, package default is 0.8; every key is optional
 *         roundInterval: 100    # optional; also compact every N assistant messages, one per LLM roundtrip (default 50)
 *         onModelSwitch: auto   # optional; after a model switch: notice (default) | auto-compact | off
 * ```
 *
 * @module dsh-dcp
 */

import { createRequire } from 'node:module'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import z from '@deepseek-ai/schemastery'
import { BasicCompactionEngine } from '@deepseek-ai/dsh-compaction-basic'
import { boundContextSummary, createUserMessage } from '@deepseek-ai/dsh-llm'
import { ManualCompactionError } from '@deepseek-ai/dsh-compaction'
import { splitConfig, resolveDcpConfig, PROTECTED_TOOLS, NOTICE_DEFAULT, BASIC_DEFAULTS } from './config.js'
import {
  DCP_SERVICE_NAME,
  DCP_MODE_EVENT,
  DCP_MODE_KEY,
  DCP_MODE_FIELDS,
  DCP_MODE_REASONS,
  DCP_MODE_ERROR_CODES,
  DcpModeError,
  parseDcpMode,
} from './mode.js'
import { detectReplacementMount, scanCompactionProviders, decideIsolation, decidePause, buildStatusSnapshot, listLoaderEntries, buildCoexistFacts, decideCompactMissing, decideOfficialAutoNotice } from './coexist.js'
import { planPatch, applyMigration } from './setup.js'
import { planMigrationCandidates, profileDirFromEntry, dshHome, writeModeToPatchFile } from './patch-file.js'
import { summarizeDeterministically, noticeText, pruneNoticeText, modelSwitchNoticeText } from './summarizer.js'
import { pruneSurface } from './pruner.js'
import { registerDcpStatsRpc } from './stats-rpc.js'
import { registerDcpCommand } from './command.js'
import { mountUiSurface } from './ui-surface.js'
import { skillProvider } from './skill.js'

const require = createRequire(import.meta.url)
const { version: VERSION } = require('../package.json')

/**
 * Patch-file writer used by `setMode`'s file fallback. Replaceable only so
 * tests can exercise the rollback-logging path (see `__test`); production
 * always calls `writeModeToPatchFile`.
 */
let patchModeWriter = writeModeToPatchFile

/**
 * Per-engine state uses module-scoped symbol keys, never `#private` members.
 * Cordis hands services to consuming fibers through derived receivers —
 * `ctx.mixin` binds methods to a withProps proxy and `createTraceable` calls
 * them on Object.create-derived shadows — so `/compact` and `/dcp compact`
 * (both `ctx.compaction.compactNow(...)`) routinely execute engine methods
 * with a `this` this class's constructor never initialized. Private members
 * brand-check against exactly that and throw
 * "Cannot read private member #triggerLabels from an object whose class did
 * not declare it", while symbol lookups traverse those receivers to this
 * instance's own state.
 *
 * Verified against dsh 0.1.2-alpha.3 (cordis 4.0.2): `withProps` /
 * `createTraceable` / `applyTraceable` receivers and the `ctx.mixin` service
 * forwarding are unchanged, and the base engine still brands no `#private`
 * state — the symbol-keyed approach remains both necessary and valid.
 */
const kRawConfig = Symbol('dsh-dcp.rawConfig')
const kModeOverride = Symbol('dsh-dcp.modeOverride')
const kModeOverrideSource = Symbol('dsh-dcp.modeOverrideSource')
const kModePersisting = Symbol('dsh-dcp.modePersisting')
const kLastSyncedMode = Symbol('dsh-dcp.lastSyncedMode')
const kFileModeState = Symbol('dsh-dcp.fileModeState')
const kModeQueue = Symbol('dsh-dcp.modeQueue')
const kSyncVolatileConfig = Symbol('dsh-dcp.syncVolatileConfig')
const kRecordPruneStats = Symbol('dsh-dcp.recordPruneStats')
const kAppendPruneNotice = Symbol('dsh-dcp.appendPruneNotice')
const kRounds = Symbol('dsh-dcp.rounds')
const kTriggerLabels = Symbol('dsh-dcp.triggerLabels')
const kRoundInFlight = Symbol('dsh-dcp.roundInFlight')
const kSessionStats = Symbol('dsh-dcp.sessionStats')
const kRoutes = Symbol('dsh-dcp.routes')
const kSwitchPending = Symbol('dsh-dcp.switchPending')
const kRegisterAssistantMessageCounter = Symbol('dsh-dcp.registerAssistantMessageCounter')
const kRegisterRoundTrigger = Symbol('dsh-dcp.registerRoundTrigger')
const kMaybeRoundCompact = Symbol('dsh-dcp.maybeRoundCompact')
const kRegisterModelSwitchWatch = Symbol('dsh-dcp.registerModelSwitchWatch')
const kMaybeOnModelSwitch = Symbol('dsh-dcp.maybeOnModelSwitch')
const kAttemptSwitchCompaction = Symbol('dsh-dcp.attemptSwitchCompaction')
const kRecordStats = Symbol('dsh-dcp.recordStats')
const kRecordSessionStats = Symbol('dsh-dcp.recordSessionStats')
const kAppendNotice = Symbol('dsh-dcp.appendNotice')
const kAppendSwitchNotice = Symbol('dsh-dcp.appendSwitchNotice')
const kMeetsMinTokens = Symbol('dsh-dcp.meetsMinTokens')
const kIsolation = Symbol('dsh-dcp.isolation')
const kScanProviders = Symbol('dsh-dcp.scanProviders')
const kSelf = Symbol('dsh-dcp.self')
const kPauseLogState = Symbol('dsh-dcp.pauseLogState')
const kShouldYield = Symbol('dsh-dcp.shouldYield')
const kLogPauseTransition = Symbol('dsh-dcp.logPauseTransition')
const kSessions = Symbol('dsh-dcp.sessions')
const kLogger = Symbol('dsh-dcp.logger')
const kUnload = Symbol('dsh-dcp.unload')
const kInFlight = Symbol('dsh-dcp.inFlight')
const kTouched = Symbol('dsh-dcp.touched')
const kOnUnload = Symbol('dsh-dcp.onUnload')
const kIsUnloadAbort = Symbol('dsh-dcp.isUnloadAbort')
const kWarnUnload = Symbol('dsh-dcp.warnUnload')
const kStartupChecks = Symbol('dsh-dcp.startupChecks')
const kEvaluateStartup = Symbol('dsh-dcp.evaluateStartup')
const kReportStartupAlert = Symbol('dsh-dcp.reportStartupAlert')
const kStartupTimings = Symbol('dsh-dcp.startupTimings')
const kStartupState = Symbol('dsh-dcp.startupState')
const kServiceState = Symbol('dsh-dcp.serviceState')
const kScheduleMigration = Symbol('dsh-dcp.scheduleMigration')

/** Map a `/compact`-unavailable reason code to the official engine's state word. */
/** @type {Record<string, string>} */
const COMPACT_UNAVAILABLE_STATES = Object.freeze({
  'official-disabled': 'disabled',
  'official-absent': 'missing',
  'official-error': 'failed',
})

/**
 * Whether a `loader/volatile-update` payload lists the `mode` config path.
 * The host emits one argument: an array of path arrays (e.g. `[['mode']]`);
 * an array of path strings (`['mode']`) is accepted too.
 * @param {unknown} paths
 * @returns {boolean}
 */
function volatilePathsIncludeMode(paths) {
  if (!Array.isArray(paths)) return false
  for (const entry of paths) {
    if (typeof entry === 'string') {
      if (entry === DCP_MODE_KEY) return true
    } else if (Array.isArray(entry) && entry.length > 0) {
      if (entry[0] === DCP_MODE_KEY) return true
    }
  }
  return false
}

/**
 * Build the `/compact`-unavailable startup warning, or `null` for reasons
 * that have no user-facing message here (e.g. a replacement mount already
 * announced by the constructor).
 * @param {string} why
 * @returns {string | null}
 */
function compactUnavailableMessage(why) {
  const state = COMPACT_UNAVAILABLE_STATES[why]
  if (!state) return null
  return `dsh-dcp: /compact is unavailable because no compaction engine provides the root scope (the official compaction-basic engine is ${state}). dsh-dcp's own automatic compaction and /dcp compact keep working. To restore /compact, re-enable the compaction-basic entry with config: { auto: false } — rerun "npx dsh-dcp-setup" to migrate a mount written by an older setup.`
}

const OFFICIAL_AUTO_ON_MESSAGE = 'dsh-dcp: the official compaction-basic engine still has automatic compaction on, so both engines compact automatically. Set config: { auto: false } on the compaction-basic entry (rerun "npx dsh-dcp-setup" for a setup-written mount). Note: web/desktop presets mount their own compaction-basic inside each preset; a root patch cannot change those entries.'

/**
 * Detect whether this boot is staring at a `/compact`-unavailable layout caused
 * by mounts written by an older setup (official entry disabled/absent, the
 * `/compact` command enabled) in the patch files that participate in this boot:
 * the current profile's patch and the home patch. Every candidate that
 * `planPatch` reports as `migrate` is collected; other profiles' patches are
 * never consulted. Never throws; returns null when any condition or read fails.
 *
 * @param {any} ctx
 * @param {any} scan
 * @param {boolean} replacement
 * @returns {{ migrations: Array<{ file: string, source: 'profile' | 'home', plan: any }>,
 *   entryName: string, official: string, rootFree: boolean, rootOccupied: boolean } | null}
 */
function detectLegacyMigration(ctx, scan, replacement) {
  try {
    if (replacement) return null
    const facts = buildCoexistFacts({ scan, entries: listLoaderEntries(ctx) })
    const missing = decideCompactMissing({
      official: facts.official,
      rootActive: facts.rootHeld,
      commandCompact: facts.commandCompact,
    })
    const officialBroken = facts.official === 'disabled' || facts.official === 'absent' || facts.official === 'error'
    if (!officialBroken || facts.commandCompact !== 'enabled') return null
    const entryName = ctx?.fiber?.entry?.options?.name ?? '@aiwayds/dsh-dcp'
    const profileDir = profileDirFromEntry(ctx?.fiber?.entry)
    const migrations = planMigrationCandidates({
      home: dshHome(),
      profileDir,
      name: entryName,
    })
    if (migrations.length === 0) return null
    return {
      migrations,
      entryName,
      official: facts.official,
      // Only a loader-visible, present-but-disabled official entry lets this
      // boot take the root scope; an absent official entry stays isolated
      // (the file is still migrated for the next boot).
      rootFree: missing.warn === true && facts.official === 'disabled',
      rootOccupied: facts.rootHeld === true,
    }
  } catch {
    return null
  }
}

/**
 * A model switch detected fewer than this many assistant messages after the
 * session's last committed compaction is ignored (both notice and auto
 * modes): a switch right after a compaction has no stale history to shadow,
 * so prompting (or compacting again) would only add noise and rewrites.
 * Deliberately not a config key — it is a guard rail, not a user-intent knob.
 * The token-size counterpart is the user-tunable `modelSwitchMinTokens`.
 */
const MODEL_SWITCH_MIN_ROUNDS = 10

/**
 * Overall wall-clock budget for the unload cleanup (abort in-flight work, let
 * it settle, flush sessions). Host shutdown waits ~5s for the root fiber's
 * disposers before killing the process, so this stays well below that and
 * reserves the tail for the flush stage.
 */
const UNLOAD_BUDGET_MS = 2000
const UNLOAD_FLUSH_RESERVE_MS = 500

/**
 * Wait for `work` to settle (resolve or reject), but resolve `false` once
 * `ms` milliseconds have elapsed first. Rejections are deliberately swallowed
 * here: callers wrap per-item error logging around each unit of work.
 * @param {Promise<unknown> | unknown} work
 * @param {number} ms
 * @returns {Promise<boolean>} true when `work` settled within the budget
 */
function settleWithin(work, ms) {
  return new Promise((resolve) => {
    let settled = false
    const timer = setTimeout(() => {
      if (settled) return
      settled = true
      resolve(false)
    }, Math.max(0, ms))
    const finish = () => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve(true)
    }
    Promise.resolve(work).then(finish, finish)
  })
}

/**
 * Deterministic compaction engine: `summarize()` overridden, everything else
 * inherited. Registers the `/dcp` command beside the inherited `/compact`,
 * and serves the bundled usage/config guide through the host skill registry.
 */
/** Element schema mirroring compaction-basic's model-policy override shape. */
const modelPolicy = z.object({
  provider: z.string().required(),
  model: z.string().required(),
  thresholdRatio: z.number(),
  headroomTokens: z.number().step(1).min(0),
  retainRatio: z.number(),
  retainTokens: z.number().step(1).min(0),
  summarizationProvider: z.string(),
  summarizationModel: z.string(),
  maxTokens: z.number().step(1).min(1),
  maxOverflowRetries: z.number().step(1).min(0),
})

export class DcpEngine extends BasicCompactionEngine {
  // Cordis array inject replaces rather than merges, so inherited entries
  // must be listed explicitly or parent additions are silently dropped.
  static inject = ['llm', 'tokenMeter', 'sessions', 'sessionProjections', 'commands', 'skills']

  /** @type {any} */
  static Config = z.object({
    // compaction-basic policy keys (volatile subset editable live without remount)
    thresholdRatio: z.number().min(0.05).max(1).volatile(),
    headroomTokens: z.number().step(1).min(0).volatile(),
    retainRatio: z.number().min(0).max(0.95).volatile(),
    retainTokens: z.number().step(1).min(0).volatile(),
    summarizationProvider: z.string(),
    summarizationModel: z.string(),
    maxTokens: z.number().step(1).min(1),
    maxOverflowRetries: z.number().step(1).min(0).volatile(),
    modelPolicies: z.array(modelPolicy),
    auto: z.boolean(),
    // dsh-dcp knobs (all volatile so the Web/Desktop sidebar config panel hot-applies changes)
    dedup: z.boolean().default(true).volatile(),
    purgeErrors: z.boolean().default(true).volatile(),
    pruneBeforeCompact: z.boolean().default(true).volatile(),
    purgeErrorTurns: z.number().step(1).min(0).default(4).volatile(),
    maxItems: z.number().step(1).min(1).default(10).volatile(),
    maxItemChars: z.number().step(1).min(1).default(200).volatile(),
    maxSummaryTokens: z.number().step(1).min(1).default(2048).volatile(),
    language: z.union([z.const('en'), z.const('zh')]).default('en').volatile(),
    uiLanguage: z.union([z.const('auto'), z.const('zh'), z.const('en'), z.const('ru')]).default('auto').volatile(),
    tokenEstimate: z.union([z.const('cjk'), z.const('ascii')]).default('cjk').volatile(),
    protectedTools: z.array(z.string()).default([...PROTECTED_TOOLS]).volatile(),
    protectedFilePatterns: z.array(z.string()).default([]).volatile(),
    roundInterval: z.number().step(1).min(0).default(50).volatile(),
    notice: z.boolean().default(NOTICE_DEFAULT).volatile(),
    onModelSwitch: z.union([z.const('off'), z.const('notice'), z.const('auto')]).default('notice').volatile(),
    modelSwitchMinTokens: z.number().step(1).min(0).default(32768).volatile(),
    // master switch for automatic triggers: `manual` turns pressure, overflow
    // recovery, round and model-switch triggers off; /dcp compact still works.
    mode: z.union([z.const('auto'), z.const('manual')]).default('auto').volatile(),
    // Show or hide the left-sidebar navigation entry without affecting `/dcp`
    // or the plugin detail Settings tab (`plugins.bundle.config`).
    showInSidebar: z.boolean().default(true).volatile(),
  })

  /** Resolved dcp knobs; mutable at runtime through `/dcp set` and volatile HMR. */
  dcp

  /** Compaction and pruning counters surfaced by `/dcp` and `/api/dsh-dcp/stats`. */
  /** @type {{compactions: number, shadowedTokens: number, prunedTools: number, prunedTokens: number, lastAt: number|null}} */
  dcpStats

  /** Absolute module path, echoed by `/dcp set` for persistence snippets. */
  pluginPath

  constructor(ctx, config = {}) {
    const { basic, dcp } = splitConfig(config)
    // Decide the registration scope before `super()` registers the service.
    // `self` is undefined here: scan only sees other/root providers, ours is
    // not registered yet.
    const replacement = detectReplacementMount(ctx?.fiber?.entry, import.meta.url).replacement
    const scan = scanCompactionProviders(ctx, undefined)
    /** @type {{ isolate: boolean, why: 'always-isolated' | 'replacement-mount' | 'root-occupied' | 'legacy-setup-mount' }} */
    let decision = decideIsolation({ scan, replacement })
    const legacy = detectLegacyMigration(ctx, scan, replacement)
    if (legacy && legacy.rootFree) decision = { isolate: false, why: 'legacy-setup-mount' }
    const canIsolate = typeof ctx?.isolate === 'function'
    const scope = decision.isolate && canIsolate ? ctx.isolate('compaction') : ctx
    super(scope, basic)
    /** Original instance, kept for receivers whose `this.ctx` is a caller ctx. */
    this[kSelf] = this
    /** Last logged automatic-compaction pause state (for transition-only logs). */
    this[kPauseLogState] = { paused: false, reason: null, byEntryId: null }
    /**
     * Service references captured at construction time. A disposed plugin's
     * `ctx` property reads throw, while the captured service objects stay
     * callable — the unload cleanup flushes through these.
     */
    this[kSessions] = undefined
    this[kLogger] = undefined
    try {
      this[kSessions] = ctx?.sessions
    } catch {
      // A hostile/unavailable ctx must never block engine startup.
    }
    try {
      this[kLogger] = ctx?.logger
    } catch {
      // non-fatal
    }
    /** This instance's unload abort source and the reason it aborts with. */
    this[kUnload] = { controller: new AbortController(), reason: new Error('dsh-dcp is unloading') }
    /** In-flight compaction promises, awaited during unload. */
    this[kInFlight] = new Set()
    /**
     * Sessions touched by compactions, flushed once on unload if not
     * committed. Held as WeakRefs so a failed transaction's session can still
     * be garbage-collected before the plugin unloads; a live session is
     * dereferenced and flushed at unload.
     */
    this[kTouched] = new Set()
    // Constructor assignments, not class fields: Node 26's V8 silently drops
    // every symbol-keyed class field after the first one in a derived class
    // (plain string-keyed and base-class fields are unaffected).
    /** Mount facts: whether the service registered under an isolated scope. */
    this[kIsolation] = {
      isolated: scope !== ctx,
      replacement,
      why: decision.why,
      migration: legacy
        ? {
            rootFree: legacy.rootFree,
            rootOccupied: legacy.rootOccupied,
            disposed: false,
            entries: legacy.migrations.map((candidate) => ({
              file: candidate.file,
              source: candidate.source,
              plan: candidate.plan,
              name: legacy.entryName,
              official: legacy.official,
              status: 'pending',
              backup: null,
              error: null,
            })),
          }
        : undefined,
    }
    if (decision.why === 'replacement-mount') {
      try {
        this.ctx.logger?.warn?.(
          "dsh-dcp replacement mount detected: the compaction-basic entry's name points at dsh-dcp, so dsh-dcp registers in the root compaction scope and the official engine is absent. To isolate dsh-dcp and keep the official engine, change that entry's name back to '@deepseek-ai/dsh-compaction-basic' and add config: { auto: false }, then add a separate \"- insert:\" item mounting id: dsh-dcp / name: '@aiwayds/dsh-dcp'.",
        )
      } catch {
        // A warning failure must never block engine startup.
      }
    } else if (decision.why === 'root-occupied') {
      try {
        this.ctx.logger?.warn?.(
          "dsh-dcp: the compaction-basic entry's name points at dsh-dcp, but another compaction engine already holds the root scope, so dsh-dcp registered in an isolated scope and /compact goes to that root engine. To migrate to an insert mount, change the compaction-basic entry's name back to '@deepseek-ai/dsh-compaction-basic' with config: { auto: false }, then add a separate \"- insert:\" item mounting id: dsh-dcp / name: '@aiwayds/dsh-dcp'.",
        )
      } catch {
        // A warning failure must never block engine startup.
      }
    }
    if (decision.isolate && !canIsolate) {
      try {
        this.ctx.logger?.warn?.(
          'dsh-dcp: this host has no ctx.isolate(), so dsh-dcp registered in the root compaction scope. Make sure no other compaction engine is mounted there, or /compact and automatic compaction may collide.',
        )
      } catch {
        // A warning failure must never block engine startup.
      }
    }
    /** Retained loader config reference so `loader/volatile-update` reads live refs. */
    this[kRawConfig] = config
    /** Per-session assistant-message counters since the last dsh-dcp compaction. */
    this[kRounds] = new WeakMap()
    /** Sessions whose next `compactNow` is a round-interval trigger, not manual. */
    this[kTriggerLabels] = new WeakMap()
    /** Sessions with a round-triggered compaction still in flight. */
    this[kRoundInFlight] = new WeakSet()
    /** Per-session compaction records for `/dcp` (weak so disposed sessions drop out). */
    this[kSessionStats] = new WeakMap()
    /** Per-session last routed `{provider, model}` for model-switch detection. */
    this[kRoutes] = new WeakMap()
    /** Sessions with a model-switch auto compaction waiting for an idle boundary. */
    this[kSwitchPending] = new WeakSet()
    this.dcp = { ...resolveDcpConfig(dcp) }
    /**
     * Runtime-only `mode` override (non-persisted `/dcp set mode`, `persist:
     * false`, not-writable fallbacks, file-fallback writes). Re-applied after
     * volatile config syncs and cleared when a persisted settings write lands
     * or when a config update carries the same value. The source records
     * whether the override came from a file-fallback write (`'file'`, the file
     * is authoritative) or a session-only change (`'session'`).
     * @type {'auto' | 'manual' | undefined}
     */
    this[kModeOverride] = undefined
    /** @type {'file' | 'session' | undefined} */
    this[kModeOverrideSource] = undefined
    /** Number of `setMode` persistence operations currently in flight. */
    this[kModePersisting] = 0
    /** Last `mode` read from the raw config (constructor or volatile sync). */
    this[kLastSyncedMode] = this.dcp.mode
    /** Promise chain serializing `setMode` calls on this engine. */
    this[kModeQueue] = Promise.resolve()
    this.dcpStats = { compactions: 0, shadowedTokens: 0, prunedTools: 0, prunedTokens: 0, lastAt: null }
    this.pluginPath = fileURLToPath(import.meta.url)
    const engine = this
    /**
     * Public `dshDcp` service: the entry context (not the isolated
     * `compaction` scope) provides it so any other plugin can read and change
     * our `mode`. A duplicate-name failure must never block engine startup.
     */
    const serviceState = { loaded: true }
    this[kServiceState] = serviceState
    const namespace = ctx?.fiber?.entry?.options?.id ?? 'dsh-dcp'
    /**
     * Read the entry's explicitly written `mode` from the loader's raw config.
     * `known` is false when the loader entry cannot be inspected.
     * @returns {{ known: boolean, mode: string | undefined }}
     */
    const readRawFileMode = () => {
      try {
        const listing = listLoaderEntries(ctx)
        const entries = listing && listing.entries
        if (!Array.isArray(entries)) return { known: false, mode: undefined }
        const entry = entries.find((row) => row && row.options && row.options.id === namespace)
        if (!entry) return { known: false, mode: undefined }
        const config = entry.options.config
        const raw = config && typeof config === 'object' ? config[DCP_MODE_KEY] : undefined
        return { known: true, mode: typeof raw === 'string' ? raw : undefined }
      } catch {
        return { known: false, mode: undefined }
      }
    }
    const MODE = DCP_MODE_FIELDS.mode
    const PREVIOUS = DCP_MODE_FIELDS.previous
    const PERSISTED = DCP_MODE_FIELDS.persisted
    const REASON = DCP_MODE_FIELDS.reason
    const REVISION = DCP_MODE_FIELDS.revision
    const STORAGE = DCP_MODE_FIELDS.storage
    const EXPECTED_REVISION = DCP_MODE_FIELDS.expectedRevision
    const PERSIST = DCP_MODE_FIELDS.persist
    const modeKey = DCP_MODE_KEY
    const readSettings = () => {
      try {
        return typeof ctx?.get === 'function' ? ctx.get('settings') : undefined
      } catch {
        return undefined
      }
    }
    /** @param {any} settings @returns {any} */
    const findDescriptor = (settings) => {
      if (!settings || typeof settings.describe !== 'function') return undefined
      try {
        return settings.describe().find((row) => row && row.ns === namespace)
      } catch {
        return undefined
      }
    }
    /** @param {any} settings @returns {number | undefined} */
    const readRevision = (settings) => {
      const descriptor = findDescriptor(settings)
      return descriptor && typeof descriptor.revision === 'number' ? descriptor.revision : undefined
    }
    /** Last `mode` explicitly written in the raw config (absent key → undefined). */
    this[kFileModeState] = readRawFileMode()
    /** Safe display of an invalid option value (never throws). */
    const describeOption = (value) => {
      if (typeof value === 'string') return JSON.stringify(value)
      try {
        return String(value)
      } catch {
        return Object.prototype.toString.call(value)
      }
    }
    /** @param {string} message */
    const invalidOptions = (message) => new DcpModeError(
      DCP_MODE_ERROR_CODES.invalidOptions,
      `dsh-dcp: invalid setMode options: ${message}`,
    )
    /**
     * Run one validated setMode call inside the per-engine queue.
     * @param {'auto' | 'manual'} next
     * @param {boolean | 'required'} persistValue
     * @param {number | undefined} expectedRevision
     */
    const executeSetMode = async (next, persistValue, expectedRevision) => {
      if (!serviceState.loaded) {
        throw new DcpModeError(DCP_MODE_ERROR_CODES.notLoaded, 'dsh-dcp: engine is not loaded')
      }
      const previous = engine.dcp.mode
      const overrideBefore = engine[kModeOverride]
      const settings = readSettings()
      /** @type {number | undefined} */
      let revision
      /** @type {string | undefined} */
      let preflightDetail
      if (persistValue !== false && expectedRevision !== undefined) {
        const descriptor = findDescriptor(settings)
        if (!descriptor) {
          preflightDetail = `settings namespace "${namespace}" is not configurable`
        } else if (descriptor.revision !== expectedRevision) {
          throw new DcpModeError(
            DCP_MODE_ERROR_CODES.conflict,
            `dsh-dcp: mode revision conflict (expected ${String(expectedRevision)}, actual ${String(descriptor.revision)})`,
            `expected revision ${String(expectedRevision)}, actual ${String(descriptor.revision)}`,
          )
        } else {
          revision = expectedRevision
        }
      }
      const overrideSourceBefore = engine[kModeOverrideSource]
      // Change memory together with the runtime override: the override keeps
      // the value alive across volatile syncs triggered by unrelated keys and
      // is cleared once a persisted settings write succeeds (or when a config
      // update carries the same value in `[kSyncVolatileConfig]`).
      const applyMemory = () => {
        engine.dcp.mode = next
        engine[kModeOverride] = next
        engine[kModeOverrideSource] = 'session'
      }
      const rollbackMemory = () => {
        if (engine.dcp.mode !== next) return
        engine.dcp.mode = previous
        engine[kModeOverride] = overrideBefore
        engine[kModeOverrideSource] = overrideSourceBefore
      }
      applyMemory()
      let persisted = false
      /** @type {string | undefined} */
      let reason
      /** @type {'settings' | 'file' | undefined} */
      let storage
      /**
       * Host refused the write (or settings is unavailable): fall back to
       * rewriting our entry's `mode` in the active patch file. Never called
       * for `persist: false` or a revision conflict.
       */
      const attemptFilePersistence = () => {
        if (persistValue === false) return false
        // An unloaded engine must never touch the user's patch file.
        if (!serviceState.loaded) return false
        try {
          const outcome = patchModeWriter({
            id: namespace,
            mode: next,
            home: dshHome(),
            profileDir: profileDirFromEntry(ctx?.fiber?.entry),
          })
          if (!outcome.persisted) {
            // A write that was rolled back changed the user's file and put it
            // back: never leave that silent. Unwritable cases that never wrote
            // (absent entry, flow config, duplicate entry) carry no rollback.
            if (outcome.rolledBack) {
              try {
                const logger = this[kLogger] ?? ctx?.logger
                if (outcome.restored === false) {
                  logger?.warn?.(`dsh-dcp: could not persist mode in ${outcome.file}: ${outcome.reason}; restoring ${outcome.backup} failed: ${outcome.restoreError}.`)
                } else {
                  logger?.warn?.(`dsh-dcp: could not persist mode in ${outcome.file}: ${outcome.reason}; the original file was restored from ${outcome.backup}.`)
                }
              } catch {
                // A logger failure must never break setMode.
              }
            }
            return false
          }
        } catch {
          return false
        }
        persisted = true
        storage = 'file'
        revision = undefined
        return true
      }
      // Our own patch write makes the host announce a settings document
      // change while `mutate` is still in flight; that announcement describes
      // a file write we initiated and must not be treated as an external edit.
      engine[kModePersisting] = (engine[kModePersisting] ?? 0) + 1
      try {
        if (persistValue === false) {
          reason = DCP_MODE_REASONS.notRequested
        } else if (preflightDetail !== undefined) {
          if (!attemptFilePersistence()) {
            if (persistValue === 'required') {
              rollbackMemory()
              throw new DcpModeError(
                DCP_MODE_ERROR_CODES.notWritable,
                'dsh-dcp: mode could not be persisted',
                preflightDetail,
              )
            }
            reason = DCP_MODE_REASONS.notWritable
          }
        } else if (!settings || typeof settings.mutate !== 'function') {
          if (!attemptFilePersistence()) {
            const detail = 'settings service is unavailable'
            if (persistValue === 'required') {
              rollbackMemory()
              throw new DcpModeError(DCP_MODE_ERROR_CODES.notWritable, 'dsh-dcp: mode could not be persisted', detail)
            }
            reason = DCP_MODE_REASONS.notWritable
          }
        } else {
          // Read the revision through the already-captured service reference
          // before the write: a successful write can finish after this engine
          // unloads, when `describe()` no longer lists our namespace.
          const revisionBefore = readRevision(settings)
          try {
            await settings.mutate(
              namespace,
              [{ op: 'set', path: [modeKey], value: next }],
              expectedRevision,
            )
            persisted = true
            storage = 'settings'
            const nextRevision = readRevision(settings)
            revision = nextRevision
              ?? (typeof revision === 'number'
                ? revision + 1
                : typeof revisionBefore === 'number' ? revisionBefore + 1 : undefined)
          } catch (error) {
            const detail = error instanceof Error ? error.message : String(error)
            if (error !== null && typeof error === 'object' && /** @type {any} */ (error).code === 'SETTINGS_CONFLICT') {
              if (serviceState.loaded) rollbackMemory()
              throw new DcpModeError(
                DCP_MODE_ERROR_CODES.conflict,
                'dsh-dcp: mode revision conflict while saving',
                detail,
              )
            }
            if (!attemptFilePersistence()) {
              if (persistValue === 'required') {
                if (serviceState.loaded) rollbackMemory()
                throw new DcpModeError(DCP_MODE_ERROR_CODES.notWritable, 'dsh-dcp: mode could not be persisted', detail)
              }
              reason = DCP_MODE_REASONS.notWritable
            }
          }
        }
      } finally {
        engine[kModePersisting] -= 1
      }
      const result = {
        [MODE]: next,
        [PREVIOUS]: previous,
        [PERSISTED]: persisted,
        ...(reason === undefined ? {} : { [REASON]: reason }),
        ...(persisted && typeof revision === 'number' ? { [REVISION]: revision } : {}),
        ...(persisted && storage !== undefined ? { [STORAGE]: storage } : {}),
      }
      // The engine may have unloaded while `settings.mutate` was in flight:
      // never touch memory or emit after unload, but still report the outcome.
      if (serviceState.loaded) {
        if (persisted && storage === 'settings') {
          if (engine.dcp.mode === next) {
            engine[kModeOverride] = undefined
            engine[kModeOverrideSource] = undefined
          }
        } else {
          // File-fallback success/failure and runtime-only changes: make sure
          // memory and the override still hold the target value; a host
          // document-updated or volatile sync during the write may have
          // overwritten memory with the loader's older value.
          if (engine.dcp.mode !== next || engine[kModeOverride] !== next) {
            engine.dcp.mode = next
            engine[kModeOverride] = next
          }
          engine[kModeOverrideSource] = persisted && storage === 'file' ? 'file' : 'session'
        }
        const eventInfo = {
          [PERSISTED]: persisted,
          ...(reason === undefined ? {} : { [REASON]: reason }),
          ...(persisted && storage !== undefined ? { [STORAGE]: storage } : {}),
        }
        try {
          ctx.emit?.(DCP_MODE_EVENT, next, previous, eventInfo)
        } catch {
          // A listener failure must never turn a completed mode change into an error.
        }
        engine[kShouldYield]()
      }
      return result
    }
    const api = Object.freeze({
      version: VERSION,
      /** @returns {string} */
      getMode() {
        return engine.dcp.mode
      },
      /**
       * Change the engine mode in memory and optionally persist it through the
       * host settings service. See docs/mode-interface.md for the full contract.
       *
       * @param {unknown} mode
       * @param {{ expectedRevision?: number, persist?: boolean | 'required' }} [options]
       * @returns {Promise<{ mode: string, previous: string, persisted: boolean, reason?: string, revision?: number, storage?: string }>}
       */
      async setMode(mode, options) {
        const next = parseDcpMode(mode)
        if (options !== undefined && (options === null || typeof options !== 'object' || Array.isArray(options))) {
          throw invalidOptions(`options must be an object (got ${describeOption(options)})`)
        }
        const opts = /** @type {{ [key: string]: any }} */ (options ?? {})
        const persistOption = opts[PERSIST]
        if (persistOption !== undefined && persistOption !== true && persistOption !== false && persistOption !== 'required') {
          throw invalidOptions(`persist must be true, false or "required" (got ${describeOption(persistOption)})`)
        }
        const persistValue = persistOption === undefined ? true : persistOption
        const expectedRevision = opts[EXPECTED_REVISION]
        if (expectedRevision !== undefined && (typeof expectedRevision !== 'number' || !Number.isSafeInteger(expectedRevision) || expectedRevision < 0)) {
          throw invalidOptions(`expectedRevision must be a non-negative safe integer (got ${describeOption(expectedRevision)})`)
        }
        if (!serviceState.loaded) {
          throw new DcpModeError(DCP_MODE_ERROR_CODES.notLoaded, 'dsh-dcp: engine is not loaded')
        }
        const previousQueue = engine[kModeQueue] ?? Promise.resolve()
        /** @type {() => void} */
        let release = () => {}
        const own = new Promise((resolve) => { release = () => resolve(undefined) })
        engine[kModeQueue] = previousQueue.then(() => own, () => own)
        await previousQueue
        try {
          return await executeSetMode(
            next,
            /** @type {boolean | 'required'} */ (persistValue),
            /** @type {number | undefined} */ (expectedRevision),
          )
        } finally {
          release()
        }
      },
    })
    try {
      if (typeof ctx?.provide === 'function') {
        const disposeProvide = ctx.provide(DCP_SERVICE_NAME, api)
        if (typeof ctx?.effect === 'function') {
          ctx.effect(() => () => {
            serviceState.loaded = false
            try {
              disposeProvide?.()
            } catch {
              // The host may already have disposed the provision effect.
            }
          }, 'dsh-dcp dshDcp service')
        }
      }
    } catch (error) {
      try {
        const message = error instanceof Error ? error.message : String(error)
        ctx?.logger?.warn?.(`dsh-dcp: failed to provide service "${DCP_SERVICE_NAME}": ${message}`)
      } catch {
        // A warning failure must never block engine startup.
      }
    }
    // Bundled usage/config guide. Soft-guarded: engines constructed in exotic
    // hosts without the skill registry must still boot; losing the bundled
    // guide is non-fatal. On the real host, `skills` in `static inject`
    // guarantees the service is present (verified by scripts/smoke-boot.mjs).
    try {
      ctx?.skills?.registerProvider?.(() => skillProvider)
    } catch {
      // non-fatal — see comment above
    }
    this.uiSurface = mountUiSurface({ ctx, engine, version: VERSION })
    // Registered before the command effect so it is disposed after the
    // command lifecycle: unloading first tears down the command surface, then
    // aborts in-flight compactions and flushes touched sessions.
    ctx.effect(() => () => this[kOnUnload](), 'dsh-dcp unload flush')
    ctx.effect(function* () {
      yield registerDcpCommand(scope, engine, VERSION)
      yield () => engine.uiSurface?.dispose?.()
    }, 'dsh-dcp /dcp command lifecycle')
    // Live HMR: re-read volatile references when the sidebar config panel saves edits.
    ctx.on('loader/volatile-update', (paths) => {
      this[kSyncVolatileConfig](paths)
      this[kFileModeState] = readRawFileMode()
    })
    // An explicit write of the same resolved value (e.g. `mode: auto` written
    // while the file previously had no `mode` key) leaves the volatile
    // reference unchanged, so the loader emits no `loader/volatile-update`.
    // The settings service still announces the document change; treat a
    // changed explicit `mode` in the raw config as a mode write.
    try {
      ctx.on('settings/document-updated', (ns) => {
        if (ns !== namespace) return
        const current = readRawFileMode()
        if (!current.known) return
        if (this[kModePersisting] > 0) {
          // Our own setMode persistence triggered this announcement (the host
          // noticed the patch file changed); ignore it for config sync.
          this[kFileModeState] = current
          return
        }
        const previous = this[kFileModeState]
        this[kFileModeState] = current
        if (!previous || !previous.known || current.mode === previous.mode) return
        this[kSyncVolatileConfig]([[modeKey]], 'document')
      })
    } catch {
      // A host without the settings document event still gets volatile HMR.
    }
    // Read-only stats RPC for the Web/Desktop configuration page.
    // Use `ctx.get` (never raw `ctx.connection`) so headless hosts without
    // `connection` in `static inject` never throw Cordis's inject guard.
    const directConnection = typeof ctx?.get === 'function' ? ctx.get('connection') : undefined
    if (directConnection?.fetch?.register) {
      registerDcpStatsRpc(directConnection, engine, VERSION)
    } else if (typeof ctx?.inject === 'function') {
      ctx.inject(['connection'], (scope) => {
        registerDcpStatsRpc(scope, engine, VERSION)
      })
    }
    // The counter is unconditional: the round trigger reads it, and so does
    // the model-switch recency gate. Counting also continues while the round
    // trigger is disabled (`roundInterval: 0`), so `/dcp set roundInterval N`
    // can arm it mid-session and the switch gate stays meaningful.
    this[kRegisterAssistantMessageCounter]()
    if (this.config.auto) this[kRegisterRoundTrigger]()
    this[kRegisterModelSwitchWatch]()
    /** Startup-check durations (mutable so tests can shrink them). */
    this[kStartupTimings] = { quietMs: 800, maxWaitMs: 8000 }
    /** Startup-check timers and per-alert dedup state. */
    this[kStartupState] = {
      quietTimer: null,
      maxTimer: null,
      maxDeadline: 0,
      maxFired: false,
      disposed: false,
      alerted: new Map(),
    }
    this[kStartupChecks]()
    if (this[kIsolation]?.migration) this[kScheduleMigration]()
    // Starting in manual mode announces it once and records the transition
    // state, so a later switch to auto logs "automatic compaction resumed".
    if (this.dcp.mode === 'manual') {
      this[kPauseLogState] = { paused: true, reason: 'manual', byEntryId: null }
      try {
        const logger = this[kLogger] ?? this.ctx?.logger
        logger?.info?.('dsh-dcp: automatic compaction is off (mode: manual); /dcp compact still works')
      } catch {
        // Logging failure must never block engine startup.
      }
    }
  }

  /**
   * Change `mode` for the current run only (no persistence), keeping the value
   * alive across unrelated volatile config updates. Used by `/dcp set mode`.
   * @param {'auto' | 'manual'} mode
   */
  setSessionMode(mode) {
    const next = parseDcpMode(mode)
    this[kModeOverride] = next
    this[kModeOverrideSource] = 'session'
    this.dcp.mode = next
  }

  /**
   * Read-only coexistence status snapshot: mount mode, our own auto state,
   * the official engine's auto state and the root `/compact` owner. Never
   * throws and never leaks raw entry ids, module names or paths.
   *
   * @returns {{
   *   isolated: boolean,
   *   replacementMount: boolean,
   *   auto: 'on' | 'paused' | 'off',
   *   pauseReason: null | 'manual' | 'auto-off' | 'other-engine' | 'other-engine-unreadable',
   *   officialAuto: 'on' | 'off' | 'unknown' | 'absent',
   *   compactEngine: 'mine' | 'official' | 'other' | 'none',
   *   mount: 'isolated' | 'root' | 'replacement',
   * }}
   */
  coexistStatus() {
    const isolation = this[kIsolation] && typeof this[kIsolation] === 'object' ? this[kIsolation] : undefined
    const isolated = isolation ? isolation.isolated !== false : true
    const replacement = isolation?.replacement === true
    const mount = isolated ? 'isolated' : replacement ? 'replacement' : 'root'
    let autoOff = false
    try {
      autoOff = this.config?.auto === false
    } catch {
      autoOff = false
    }
    let mode
    try {
      mode = this.dcp?.mode
    } catch {
      mode = undefined
    }
    try {
      const scan = this[kScanProviders]()
      const snapshot = buildStatusSnapshot({
        scan,
        isolate: isolated,
        replacement,
        mode,
      })
      if (autoOff && mode !== 'manual') {
        return { ...snapshot, auto: 'off', pauseReason: 'auto-off', mount }
      }
      return { ...snapshot, mount }
    } catch {
      const off = autoOff && mode !== 'manual'
      return {
        isolated,
        replacementMount: replacement,
        auto: off || mode === 'manual' ? 'off' : 'paused',
        pauseReason: off ? 'auto-off' : mode === 'manual' ? 'manual' : 'other-engine-unreadable',
        officialAuto: 'unknown',
        compactEngine: 'none',
        mount,
      }
    }
  }

  /**
   * Re-scan the compaction providers around this instance (root scope view,
   * matching ourselves by fiber or by instance identity). Never throws: a
   * failed scan comes back as `error`.
   */
  [kScanProviders]() {
    const self = this[kSelf] ?? this
    try {
      return scanCompactionProviders(self.ctx, self.ctx?.fiber, self)
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      return { mine: [], official: [], siblings: [], others: [], rootActive: null, rootHeld: null, error: message }
    }
  }

  /**
   * Decide whether our automatic compaction triggers must yield to another
   * engine, logging only on state transitions (entry to pause, a changed
   * reason/source, or resuming). Never throws: the scan and decision are
   * conservative, and log failures are swallowed. The `self` handed to the
   * scan is the original instance captured in the constructor, because a
   * derived receiver's `ctx`/`this` can be the caller's context rather than
   * ours — matching by identity must still recognize our own provider.
   */
  [kShouldYield]() {
    let decision
    if (this.dcp?.mode === 'manual') {
      decision = { paused: true, reason: 'manual', byEntryId: null }
    } else {
      try {
        decision = decidePause(this[kScanProviders]())
      } catch {
        decision = { paused: true, reason: 'other-engine-unreadable', byEntryId: null }
      }
    }
    const state = this[kPauseLogState]
    if (state && typeof state === 'object') {
      try {
        if (decision.paused) {
          if (!state.paused || state.reason !== decision.reason || state.byEntryId !== decision.byEntryId) {
            state.paused = true
            state.reason = decision.reason
            state.byEntryId = decision.byEntryId
            this[kLogPauseTransition](decision)
          }
        } else if (state.paused) {
          state.paused = false
          state.reason = null
          state.byEntryId = null
          this[kLogPauseTransition](decision)
        }
      } catch {
        // Logging/bookkeeping must never block or throw from an auto trigger.
      }
    }
    return decision
  }

  /**
   * Emit one transition log line for a pause decision. `manual` and
   * `other-engine` use info; `other-engine-unreadable` uses warn to surface
   * the unreadable scan.
   * @param {{ paused: boolean, reason: null | 'manual' | 'other-engine' | 'other-engine-unreadable', byEntryId: string | null }} decision
   */
  [kLogPauseTransition](decision) {
    const self = this[kSelf] ?? this
    const logger = self.ctx?.logger ?? this.ctx?.logger
    if (!logger) return
    if (!decision.paused) {
      logger.info?.('dsh-dcp: automatic compaction resumed')
      return
    }
    if (decision.reason === 'manual') {
      logger.info?.('dsh-dcp: automatic compaction is off (mode: manual); /dcp compact still works')
      return
    }
    const id = JSON.stringify(String(decision.byEntryId ?? 'unknown entry')).slice(0, 160)
    if (decision.reason === 'other-engine') {
      logger.info?.(`dsh-dcp: automatic compaction paused — another compaction engine is active (${id}); pressure, context-overflow recovery, round and model-switch triggers are off, /dcp compact still works`)
    } else {
      logger.warn?.(`dsh-dcp: automatic compaction paused — cannot read compaction providers (${id}); pressure, context-overflow recovery, round and model-switch triggers are off, /dcp compact still works`)
    }
  }

  /**
   * Apply the pending legacy-setup patch migration after the constructor has
   * returned. The write runs on a timer owned by a `ctx.effect`, so unload
   * cancels it and any failure is confined to a warning (the engine keeps
   * working either way). `applyMigration` re-reads and re-plans the file
   * before writing, so the startup plan is only a hint.
   */
  [kScheduleMigration]() {
    const migration = this[kIsolation]?.migration
    if (!migration) return
    const self = this[kSelf] ?? this
    const ctx = self.ctx ?? this.ctx
    const layoutNote = () => {
      if (migration.rootFree) return 'this run keeps the previous layout — restart dsh to run beside the official engine.'
      if (migration.rootOccupied) return 'the root compaction scope is occupied by another compaction engine, so this run keeps an isolated registration and /compact keeps going to that engine.'
      return 'the official compaction-basic engine is not loaded this run, so dsh-dcp keeps an isolated registration and /compact stays unavailable; restart dsh once the official entry is restored.'
    }
    const run = () => {
      Promise.resolve().then(() => {
        if (migration.disposed) return
        for (const item of migration.entries) {
          if (migration.disposed) break
          if (item.status !== 'pending') continue
          item.status = 'running'
          try {
            const result = applyMigration(item.file, item.plan, { name: item.name })
            if (result.action === 'skipped') {
              item.status = 'skipped'
              item.backup = null
              try {
                const logger = this[kLogger] ?? ctx?.logger
                logger?.info?.(`dsh-dcp: no legacy-setup migration was needed for ${item.file}: the file was already migrated or changed since it was detected.${result.sourceChanged ? ' (the content changed after startup detection)' : ''}`)
              } catch {
                // Logging failure must never escape migration.
              }
              continue
            }
            item.status = 'done'
            item.backup = result.backup
            try {
              const logger = this[kLogger] ?? ctx?.logger
              const residual = typeof result.note === 'string' && /still disabled|仍是禁用/.test(result.note)
              const base = residual
                ? `dsh-dcp: the setup block was migrated in ${item.file} (backup: ${result.backup}); another hand-written disabled entry still needs manual attention — change it to config: { auto: false } by hand.`
                : `dsh-dcp: migrated the mount written by an older setup in ${item.file} (backup: ${result.backup}${result.sourceChanged ? "; re-planned from the file's current content" : ''}).`
              logger?.info?.(`${base} ${layoutNote()}`)
            } catch {
              // Logging failure must never escape migration.
            }
          } catch (error) {
            item.status = 'failed'
            item.error = error instanceof Error ? error.message : String(error)
            try {
              const logger = this[kLogger] ?? ctx?.logger
              const state = COMPACT_UNAVAILABLE_STATES[`official-${item.official ?? 'disabled'}`] ?? 'disabled'
              logger?.warn?.(`dsh-dcp: could not migrate the mount written by an older setup in ${item.file}: ${item.error}. /compact is unavailable because the official compaction-basic engine is ${state}. Change the compaction-basic entry to config: { auto: false } by hand (edit the file directly, or rerun "npx dsh-dcp-setup" once the file is writable), then restart dsh.`)
            } catch {
              // A warning failure must never block engine startup.
            }
          }
        }
      })
    }
    if (typeof ctx?.effect === 'function') {
      try {
        ctx.effect(() => {
          const timer = setTimeout(run, 0)
          timer?.unref?.()
          return () => {
            migration.disposed = true
            try { clearTimeout(timer) } catch { /* already gone */ }
          }
        }, 'dsh-dcp legacy patch migration')
        return
      } catch {
        // Fall through to the unguarded timer below.
      }
    }
    const timer = setTimeout(run, 0)
    timer?.unref?.()
  }

  /**
   * Subscribe to host lifecycle status events and run the coexistence
   * startup evaluation after `quietMs` of silence, or forcibly after
   * `maxWaitMs` from construction even under a continuous event storm.
   * Timers are unref'd and cleared by the effect disposer on unload.
   */
  [kStartupChecks]() {
    const self = this[kSelf] ?? this
    const ctx = self.ctx ?? this.ctx
    const timings = this[kStartupTimings]
    const state = this[kStartupState]
    if (!timings || !state || !ctx) return
    /** @type {Function | undefined} */
    let off
    /** @type {Function | undefined} */
    let offVolatile
    const clearQuiet = () => {
      if (state.quietTimer !== null) {
        try { clearTimeout(state.quietTimer) } catch { /* already gone */ }
        state.quietTimer = null
      }
    }
    const clearMax = () => {
      if (state.maxTimer !== null) {
        try { clearTimeout(state.maxTimer) } catch { /* already gone */ }
        state.maxTimer = null
      }
    }
    const armQuiet = () => {
      clearQuiet()
      const delay = Math.max(0, Number(timings.quietMs) || 0)
      state.quietTimer = setTimeout(() => {
        state.quietTimer = null
        this[kEvaluateStartup]()
      }, delay)
      state.quietTimer?.unref?.()
    }
    const armMax = () => {
      if (state.maxFired) return
      const delay = Math.max(0, Number(timings.maxWaitMs) || 0)
      const deadline = Date.now() + delay
      if (state.maxTimer !== null && deadline >= state.maxDeadline) return
      clearMax()
      state.maxDeadline = deadline
      state.maxTimer = setTimeout(() => {
        state.maxTimer = null
        state.maxDeadline = 0
        state.maxFired = true
        this[kEvaluateStartup]()
      }, Math.max(0, deadline - Date.now()))
      state.maxTimer?.unref?.()
    }
    const dispose = () => {
      if (state.disposed) return
      state.disposed = true
      clearQuiet()
      clearMax()
      try { off?.() } catch { /* listener already gone */ }
      try { offVolatile?.() } catch { /* listener already gone */ }
    }
    if (typeof ctx.on === 'function') {
      const onLifecycleEvent = () => {
        if (state.disposed) return
        armQuiet()
        armMax()
      }
      try {
        off = ctx.on('internal/status', onLifecycleEvent)
      } catch {
        off = undefined
      }
      try {
        // A live config edit may change coexistence conditions without any
        // internal/status event; re-evaluate through the same quiet timer.
        offVolatile = /** @type {any} */ (ctx).on('loader/volatile-update', onLifecycleEvent)
      } catch {
        offVolatile = undefined
      }
    }
    if (typeof ctx.effect === 'function') {
      try {
        ctx.effect(() => dispose, 'dsh-dcp startup checks')
      } catch {
        // Non-fatal: the timers are unref'd and will not hold the process.
      }
    }
    armMax()
  }

  /**
   * Run one coexistence startup evaluation: scan providers + loader entries,
   * then report `/compact`-unavailable and official-auto-on warnings (each
   * deduped per reason while its condition persists).
   */
  [kEvaluateStartup]() {
    const state = this[kStartupState]
    if (!state || state.disposed) return
    let facts
    let replacement = false
    try {
      const self = this[kSelf] ?? this
      const scan = this[kScanProviders]()
      const entries = listLoaderEntries(self.ctx ?? this.ctx)
      facts = buildCoexistFacts({ scan, entries })
      const isolation = this[kIsolation]
      replacement = isolation?.replacement === true
    } catch {
      return
    }
    const migration = this[kIsolation]?.migration
    const missing = migration
      ? { warn: false, defer: false, why: 'legacy-setup-migration' }
      : decideCompactMissing({
        official: facts.official,
        rootActive: facts.rootHeld,
        commandCompact: facts.commandCompact,
      })
    let ownAuto = true
    try {
      ownAuto = this.config?.auto !== false
    } catch {
      ownAuto = true
    }
    let paused = true
    try {
      paused = this[kShouldYield]().paused === true
    } catch {
      paused = true
    }
    const officialAuto = decideOfficialAutoNotice({
      officialAuto: facts.officialAuto,
      ownAuto,
      paused,
      replacement,
    })
    this[kReportStartupAlert]('compact-missing', missing)
    this[kReportStartupAlert]('official-auto', officialAuto)
  }

  /**
   * Emit one startup warning per category/reason while the condition holds.
   * A non-deferred evaluation with no warning clears the category so the same
   * warning can fire again if the condition returns.
   * @param {'compact-missing' | 'official-auto'} category
   * @param {{ warn: boolean, defer: boolean, why: string }} decision
   */
  [kReportStartupAlert](category, decision) {
    const state = this[kStartupState]
    if (!state || state.disposed || !(state.alerted instanceof Map)) return
    if (decision.defer) return
    let message = null
    if (decision.warn) {
      if (category === 'compact-missing') message = compactUnavailableMessage(decision.why)
      else if (category === 'official-auto' && decision.why === 'official-auto-on') message = OFFICIAL_AUTO_ON_MESSAGE
    }
    if (message === null) {
      state.alerted.delete(category)
      return
    }
    if (state.alerted.get(category) === decision.why) return
    state.alerted.set(category, decision.why)
    try {
      const logger = this[kLogger] ?? this.ctx?.logger
      logger?.warn?.(message)
    } catch {
      // Logging failure must never escape startup checks.
    }
  }

  /**
   * Commit volatile edits from the loader's live config references without
   * remounting the engine. Rejects invalid cross-field ratios (`retainRatio >=
   * thresholdRatio`) by warning and retaining the previous policy values.
   *
   * Mode override handling depends on where the signal came from:
   * - `'volatile'` (`loader/volatile-update`): an explicit `mode` path or a
   *   changed value clears the override when the override is session-scoped
   *   (the host wins); a file-fallback override is kept (the file is the
   *   authoritative store) and only cleared when the loader carries the same
   *   value.
   * - `'document'` (`settings/document-updated`): a file-fallback override is
   *   never overwritten by a different loader value and is cleared only when
   *   the loader value equals the override; a session-scoped override yields
   *   to an explicit host write.
   *
   * @param {unknown} [paths] `loader/volatile-update` payload naming the
   * changed config paths, when the caller has one.
   * @param {'volatile' | 'document'} [source]
   */
  [kSyncVolatileConfig](paths, source = 'volatile') {
    try {
      const { basic, dcp } = splitConfig(this[kRawConfig] ?? {})
      const nextDcp = resolveDcpConfig(dcp)
      const nextThreshold = basic.thresholdRatio !== undefined ? /** @type {number} */ (basic.thresholdRatio) : BASIC_DEFAULTS.thresholdRatio
      const nextRetainTokens = basic.retainTokens
      const nextRetainRatio = nextRetainTokens === undefined
        ? (basic.retainRatio !== undefined ? /** @type {number} */ (basic.retainRatio) : BASIC_DEFAULTS.retainRatio)
        : this.config.retainRatio
      if (nextRetainTokens === undefined && nextRetainRatio !== undefined && nextRetainRatio >= nextThreshold) {
        this.ctx.logger.warn(`dsh-dcp volatile update ignored: retainRatio (${nextRetainRatio}) must stay below thresholdRatio (${nextThreshold})`)
        return
      }
      this.dcp = { ...nextDcp }
      const nextMode = nextDcp.mode
      const modePaths = volatilePathsIncludeMode(paths)
      const modeChanged = nextMode !== this[kLastSyncedMode]
      const override = this[kModeOverride]
      if (source === 'document') {
        if (override === undefined) {
          this[kLastSyncedMode] = nextMode
        } else if (nextMode === override) {
          this[kModeOverride] = undefined
          this[kModeOverrideSource] = undefined
          this[kLastSyncedMode] = nextMode
        } else if (this[kModeOverrideSource] === 'file') {
          // A different loader value is usually our own file-fallback write
          // or an unrelated key's save; the file is authoritative until the
          // next boot, so keep the override and memory.
          this[kLastSyncedMode] = nextMode
        } else {
          // A session-scoped override yields to an explicit host write.
          this[kModeOverride] = undefined
          this[kModeOverrideSource] = undefined
          this[kLastSyncedMode] = nextMode
        }
      } else if (modePaths || modeChanged) {
        if (override === undefined) {
          this[kLastSyncedMode] = nextMode
        } else if (nextMode === override) {
          this[kModeOverride] = undefined
          this[kModeOverrideSource] = undefined
          this[kLastSyncedMode] = nextMode
        } else if (this[kModeOverrideSource] === 'file') {
          // The file fallback wrote the authoritative value; the loader still
          // reflects the pre-write config until the next boot.
          try {
            this.ctx.logger?.debug?.(`dsh-dcp: keeping the file-persisted mode "${override}" despite a config update carrying "${nextMode}"`)
          } catch {
            // Debug logging must never block a config sync.
          }
          this[kLastSyncedMode] = nextMode
        } else {
          this[kModeOverride] = undefined
          this[kModeOverrideSource] = undefined
          this[kLastSyncedMode] = nextMode
        }
      }
      if (this[kModeOverride] !== undefined) this.dcp.mode = this[kModeOverride]
      const nextBasic = /** @type {Record<string, any>} */ ({
        ...this.config,
        thresholdRatio: nextThreshold,
        headroomTokens: basic.headroomTokens !== undefined ? basic.headroomTokens : BASIC_DEFAULTS.headroomTokens,
        maxOverflowRetries: basic.maxOverflowRetries !== undefined ? basic.maxOverflowRetries : BASIC_DEFAULTS.maxOverflowRetries,
      })
      if (nextRetainTokens !== undefined) {
        nextBasic.retainTokens = nextRetainTokens
      } else {
        delete nextBasic.retainTokens
        nextBasic.retainRatio = nextRetainRatio
      }
      /** @type {any} */ (this).config = Object.freeze(nextBasic)
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      this.ctx.logger.warn(`dsh-dcp volatile update ignored: ${message}`)
    }
  }

  /**
   * Unconditional per-session assistant-message counting: every assembled
   * assistant message is one completed LLM roundtrip, so this WeakMap is the
   * "rounds since the session's last committed compaction" clock shared by
   * the round trigger and the model-switch recency gate.
   */
  [kRegisterAssistantMessageCounter]() {
    const { ctx } = this
    ctx.on('session/event', (session, event) => {
      if (event.type !== 'assistant/message') return
      this[kRounds].set(session, (this[kRounds].get(session) ?? 0) + 1)
    })
  }

  /**
   * Round-interval trigger: once the session's assistant-message clock
   * (kept by `[kRegisterAssistantMessageCounter]`) reaches the configured
   * `roundInterval`, compact at the agent's next idle boundary through the
   * manual-compaction seam (`compactNow`). In-process subagents run through
   * the same session/event and agent/status dispatch, so continuable
   * children are covered exactly like the top-level session — and because
   * one-shot subagents emit many assistant messages inside a single turn,
   * they now trigger too.
   */
  [kRegisterRoundTrigger]() {
    const { ctx } = this
    ctx.on('agent/status', ({ agent, status }) => {
      if (status === 'idle') this[kMaybeRoundCompact](agent)
    })
  }

  /**
   * Attempt one round-triggered compaction for an idle agent. The attempt is
   * single-flight per session. `busy` (queued waking work won the race) and
   * `cancelled` (the agent was interrupted mid-compaction) both keep the
   * accumulated rounds for the next idle boundary — cancelling one attempt
   * must not cancel the N assistant messages behind it. Any other failure warns
   * and releases the boundary: the pressure trigger remains the safety net.
   */
  [kMaybeRoundCompact](agent) {
    const interval = this.dcp.roundInterval
    if (!interval) return
    const session = agent?.session
    if (session === undefined || this[kRoundInFlight].has(session)) return
    if ((this[kRounds].get(session) ?? 0) < interval) return
    if (this[kShouldYield]().paused) return
    this[kTriggerLabels].set(session, 'round')
    this[kRoundInFlight].add(session)
    const settle = () => this[kRoundInFlight].delete(session)
    const consume = () => {
      this[kRounds].delete(session)
      settle()
    }
    void this.compactNow(agent, new AbortController().signal).then(consume, (error) => {
      if (this[kIsUnloadAbort](error)) return settle()
      if (error instanceof ManualCompactionError && (error.code === 'busy' || error.code === 'cancelled')) {
        return settle()
      }
      this.ctx.logger.warn(`round-interval compaction failed: ${error instanceof Error ? error.message : String(error)}`)
      consume()
    })
  }

  /**
   * Model-switch watch: fold `request/context` (the per-request routing
   * snapshot, logged on change) per session; a provider or model change from
   * the session's previous route is a switch. Covers every entry point — TUI
   * `/model`, web clients, changed default settings — because it observes the
   * effective route rather than any client's selection intent. Subagent
   * sessions fold independently, mirroring the round trigger's stance.
   */
  [kRegisterModelSwitchWatch]() {
    const { ctx } = this
    ctx.on('session/event', (session, event) => {
      if (event.type !== 'request/context') return
      const data = /** @type {{data?: {provider?: unknown, model?: unknown}}} */ (event).data
      if (typeof data?.provider !== 'string' || typeof data?.model !== 'string') return
      const route = { provider: data.provider, model: data.model }
      const previous = this[kRoutes].get(session)
      this[kRoutes].set(session, route)
      // First observed request only seeds the baseline: without a previous
      // route there is no "switched from" to report.
      if (previous === undefined) return
      if (previous.provider === route.provider && previous.model === route.model) return
      this[kMaybeOnModelSwitch](session, previous, route)
    })
    // The auto mode's compaction needs a real agent (`runMaintenance`, routed
    // options), which `session/event` never carries — so pending switches
    // wait for the same idle boundary the round trigger uses.
    ctx.on('agent/status', ({ agent, status }) => {
      if (status === 'idle') this[kAttemptSwitchCompaction](agent)
    })
  }

  /**
   * Handle one detected model switch. Two gates guard every mode: the
   * recency gate (fewer than `MODEL_SWITCH_MIN_ROUNDS` assistant messages
   * since the session's last committed compaction — nothing stale has
   * accumulated, so prompting or compacting again only adds noise and
   * rewrites) and the size gate (`modelSwitchMinTokens` — the context is
   * too small for shadowing to be worth anything). `notice` appends the
   * suggest-`/dcp compact` row; `auto` appends the in-progress row and
   * marks the session for the next idle boundary. The `auto` mode is an
   * automatic compaction trigger, so the `auto: false` master switch
   * downgrades it to `notice`.
   */
  [kMaybeOnModelSwitch](session, previous, route) {
    let mode = this.dcp.onModelSwitch
    if (mode === 'off') return
    if (mode === 'auto' && !this.config.auto) mode = 'notice'
    if ((this[kRounds].get(session) ?? 0) < MODEL_SWITCH_MIN_ROUNDS) return
    if (!this[kMeetsMinTokens](session)) return
    if (this[kShouldYield]().paused) return
    const from = `${previous.provider}/${previous.model}`
    const to = `${route.provider}/${route.model}`
    if (mode === 'notice') {
      this[kAppendSwitchNotice](session, 'notice', from, to)
      return
    }
    this[kSwitchPending].add(session)
    this[kAppendSwitchNotice](session, 'auto', from, to)
  }

  /**
   * Size gate for the model-switch feature: the session's current priced
   * surface must reach `modelSwitchMinTokens` before a switch is worth
   * announcing — below it there is not enough history for shadowing to save
   * anything meaningful. `0` disables the gate. Measured per switch (the
   * `request/context` event only fires on route changes, so this is rare).
   * Measurement failure or absence fails open: the recency gate still
   * applies, and a meterless exotic host keeps the feature alive.
   */
  [kMeetsMinTokens](session) {
    const min = this.dcp.modelSwitchMinTokens
    if (!min) return true
    try {
      // tokenMeter arrives through `static inject`, which checkJs cannot see
      // on the Context type — the optional chain plus cast is the contract.
      const meter = /** @type {{measure?: (s: unknown) => {surfaceTokens?: number} | null}} */ (/** @type {any} */ (this.ctx).tokenMeter)
      const measurement = meter?.measure?.(session)
      if (typeof measurement?.surfaceTokens !== 'number') return true
      return measurement.surfaceTokens >= min
    } catch {
      return true
    }
  }

  /**
   * Serve one pending model-switch compaction at an idle boundary. The
   * attempt shares the round trigger's single-flight WeakSet, so the two
   * idle listeners can never drive concurrent `compactNow` calls on the
   * same agent; the trigger label is claimed here (not at detection time)
   * so a manual `/dcp compact` in between cannot steal it. `busy` and
   * `cancelled` restore the pending mark for the next boundary, mirroring
   * the round trigger; any other failure warns and drops it — the pressure
   * trigger remains the safety net.
   */
  [kAttemptSwitchCompaction](agent) {
    const session = agent?.session
    if (session === undefined || !this[kSwitchPending].has(session)) return
    if (this[kRoundInFlight].has(session)) return
    if (this[kShouldYield]().paused) return
    this[kSwitchPending].delete(session)
    this[kTriggerLabels].set(session, 'model-switch')
    this[kRoundInFlight].add(session)
    const settle = () => this[kRoundInFlight].delete(session)
    void this.compactNow(agent, new AbortController().signal).then(settle, (error) => {
      settle()
      if (this[kIsUnloadAbort](error)) return
      if (error instanceof ManualCompactionError && (error.code === 'busy' || error.code === 'cancelled')) {
        this[kSwitchPending].add(session)
        return
      }
      this.ctx.logger.warn(`model-switch compaction failed: ${error instanceof Error ? error.message : String(error)}`)
    })
  }

  /**
   * Append the model-switch notice row (same collapsed-row channel as the
   * compaction notice). Failures never surface as switch-handling failures —
   * in auto mode the compaction still proceeds, in notice mode the switch is
   * simply unannounced.
   */
  [kAppendSwitchNotice](session, mode, from, to) {
    const summary = boundContextSummary(modelSwitchNoticeText(this.dcp.language, mode, from, to))
    try {
      session.append('user/message', createUserMessage({
        content: [{ type: 'text', text: summary }],
        // Producer-owned kind (dsh 0.1.7 removed the 'plugin' catch-all);
        // declared for checkJs in lib/sources.d.ts.
        source: { kind: 'dsh-dcp', form: 'notice', summary },
      }), { surfaceOp: 'append' })
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      this.ctx.logger.warn(`dsh-dcp model-switch notice append failed: ${message}`)
    }
  }

  /**
   * The sole overridden seam: condense the replayed region deterministically.
   * No LLM call, no cancellation window beyond the fast synchronous walk.
   * Budgeting uses the CJK-aware estimator unless `tokenEstimate: ascii` is set.
   */
  async summarize(input, agent, signal) {
    signal?.throwIfAborted()
    try {
      return summarizeDeterministically(input, this.dcp)
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      throw new Error(`dsh-dcp deterministic summarization failed: ${message}`, { cause: error })
    }
  }

  /**
   * Automatic triggers (pressure, overflow): when `pruneBeforeCompact` is on,
   * run zero-LLM duplicate/stale-error surface pruning first. If pressure drops
   * back below the threshold after pruning, skip lossy summarization entirely.
   * Otherwise fall through to `super.compactIfNeeded`, emitting ONE notice row
   * per committed trigger event.
   */
  async compactIfNeeded(agent, trigger, signal) {
    if (this[kShouldYield]().paused) return null
    const label = trigger === 'context-overflow' ? 'overflow' : 'auto'
    const shouldPrePrune = this.dcp.pruneBeforeCompact && (this.dcp.dedup || this.dcp.purgeErrors)
    const meter = /** @type {any} */ (this.ctx).tokenMeter
    if (shouldPrePrune && agent?.session && meter?.estimateMessage) {
      if (trigger === 'context-overflow') {
        try {
          const pruned = pruneSurface(agent.session, this.dcp, meter)
          if (pruned.prunedCount > 0) this[kRecordPruneStats](pruned)
        } catch (error) {
          this.ctx.logger.warn(`dsh-dcp pre-overflow prune failed: ${error instanceof Error ? error.message : String(error)}`)
        }
      } else {
        try {
          const header = agent.session.requestHeader?.()?.config
          if (header?.provider && header?.model && typeof this.ctx.llm?.resolveModelInfo === 'function') {
            const info = await this.ctx.llm.resolveModelInfo(header.provider, header.model, signal)
            const contextWindow = info?.context?.contextWindow
            if (typeof contextWindow === 'number' && Number.isInteger(contextWindow) && contextWindow > 0) {
              const override = (this.config.modelPolicies ?? []).find(
                (policy) => policy.provider === header.provider && policy.model === header.model,
              )
              const thresholdRatio = override?.thresholdRatio ?? this.config.thresholdRatio
              const headroomTokens = override?.headroomTokens ?? this.config.headroomTokens
              const reserved = header.maxTokens ?? info.defaultMaxTokens ?? 0
              const pressureBudget = contextWindow - reserved - headroomTokens
              if (pressureBudget > 0) {
                const thresholdTokens = Math.floor(Math.min(contextWindow * thresholdRatio, pressureBudget))
                const before = meter.measure(agent.session)
                if (before.totalTokens >= thresholdTokens) {
                  const pruned = pruneSurface(agent.session, this.dcp, meter)
                  if (pruned.prunedCount > 0) {
                    this[kRecordPruneStats](pruned)
                    const after = meter.measure(agent.session)
                    if (after.totalTokens < thresholdTokens) {
                      this[kAppendPruneNotice](agent.session, pruned, 'prune')
                      return null
                    }
                  }
                }
              }
            }
          }
        } catch (error) {
          this.ctx.logger.warn(`dsh-dcp pre-pressure prune skipped: ${error instanceof Error ? error.message : String(error)}`)
        }
      }
    }
    const result = await super.compactIfNeeded(agent, trigger, signal)
    if (result !== null) this[kAppendNotice](agent.session, result, label)
    return result
  }

  /**
   * Manually run zero-LLM duplicate and stale-error surface pruning on an idle
   * agent (backing `/dcp prune`). Reuses the same `agent.runMaintenance` lock
   * and error mapping as `BasicCompactionEngine.compactNow`.
   */
  async pruneNow(agent, signal) {
    signal?.throwIfAborted()
    try {
      return await agent.runMaintenance(async (agentSignal) => {
        const operationSignal = signal ? AbortSignal.any([agentSignal, signal]) : agentSignal
        try {
          operationSignal.throwIfAborted()
          const result = pruneSurface(agent.session, this.dcp, /** @type {any} */ (this.ctx).tokenMeter)
          if (result.prunedCount > 0) {
            this[kRecordPruneStats](result)
            this[kAppendPruneNotice](agent.session, result, 'manual-prune')
            await this.ctx.sessions?.flush?.(agent.session)
          }
          return result
        } catch (error) {
          if (agentSignal.aborted && operationSignal.reason === agentSignal.reason) {
            throw new ManualCompactionError('cancelled', 'manual prune was cancelled', { cause: error })
          }
          operationSignal.throwIfAborted()
          throw error
        }
      })
    } catch (error) {
      if (error instanceof ManualCompactionError) throw error
      throw new ManualCompactionError(
        'busy',
        'manual prune requires an idle agent with no waking queued work',
        { cause: error },
      )
    }
  }

  /**
   * Whether `error` represents an abort caused by this instance's unload
   * signal: either the abort reason itself or a wrapper (e.g.
   * `ManualCompactionError`) whose `cause` chain reaches that reason.
   */
  [kIsUnloadAbort](error) {
    const reason = this[kUnload]?.reason
    if (reason === undefined || error === null || error === undefined) return false
    let current = error
    for (let depth = 0; depth < 8; depth += 1) {
      if (current === reason) return true
      if (current === null || (typeof current !== 'object' && typeof current !== 'function')) return false
      current = current.cause
      if (current === undefined) return false
    }
    return false
  }

  /** Unload-time warning through the construction-time captured logger. */
  [kWarnUnload](message) {
    try {
      this[kLogger]?.warn?.(message)
    } catch {
      // Logging failure must never escape unload cleanup.
    }
  }

  /**
   * Plugin unload finalizer. Aborts this engine's in-flight compactions, waits
   * (within a bounded budget) for them to settle, then flushes every session
   * they touched through the construction-time captured sessions service —
   * `this.ctx` is already invalid while disposers run. Never throws.
   */
  async [kOnUnload]() {
    const serviceState = this[kServiceState]
    if (serviceState && typeof serviceState === 'object') serviceState.loaded = false
    const deadline = Date.now() + UNLOAD_BUDGET_MS
    try {
      const inFlight = this[kInFlight] ? [...this[kInFlight]] : []
      const state = this[kUnload]
      try {
        state?.controller?.abort(state.reason)
      } catch {
        // Aborting an already-aborted or exotic controller is not fatal.
      }
      if (inFlight.length > 0) {
        const waitBudget = Math.max(0, Math.min(UNLOAD_BUDGET_MS - UNLOAD_FLUSH_RESERVE_MS, deadline - Date.now()))
        const settled = await settleWithin(Promise.allSettled(inFlight), waitBudget)
        if (!settled) {
          this[kWarnUnload](`dsh-dcp unload: ${inFlight.length} in-flight compaction(s) did not settle within ${waitBudget}ms; continuing with flush`)
        }
      }
      const touched = []
      for (const ref of this[kTouched] ?? []) {
        const session = ref && typeof ref.deref === 'function' ? ref.deref() : undefined
        if (session !== undefined && session !== null) touched.push(session)
      }
      this[kTouched]?.clear()
      if (touched.length === 0) return
      const sessions = this[kSessions]
      if (!sessions || typeof sessions.flush !== 'function') {
        this[kWarnUnload](`dsh-dcp unload: sessions service unavailable; skipped flushing ${touched.length} session(s)`)
        return
      }
      for (const session of touched) {
        const remaining = deadline - Date.now()
        if (remaining <= 0) {
          this[kWarnUnload]('dsh-dcp unload: flush budget exhausted; remaining sessions were not flushed')
          break
        }
        const ok = await settleWithin(
          Promise.resolve().then(() => sessions.flush(session)).catch((error) => {
            const message = error instanceof Error ? error.message : String(error)
            this[kWarnUnload](`dsh-dcp unload: session flush failed: ${message}`)
          }),
          remaining,
        )
        if (!ok) {
          this[kWarnUnload](`dsh-dcp unload: session flush timed out after ${remaining}ms`)
          break
        }
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      this[kWarnUnload](`dsh-dcp unload cleanup failed: ${message}`)
    }
  }

  /**
   * Manual seam (`/dcp compact`, `/compact`) and this plugin's own automatic
   * idle-boundary triggers (round interval, model switch) — the parent's
   * `compactNow` bypasses `compactRegion` (it drives `compactSurfaceRegion`
   * directly), so without this override those paths would miss stats and the
   * transcript notice.
   *
   * alpha.3 note: the base dereferences `signal` unguarded
   * (`signal.throwIfAborted()`), so the signal is required — both this
   * plugin's triggers and the command invocation always pass one. The
   * effective signal is combined with this instance's unload signal so a
   * plugin unload aborts an in-flight transaction; a caller abort still
   * carries the caller's exact reason.
   */
  async compactNow(agent, signal, sourceCommandId) {
    const session = agent.session
    const trigger = this[kTriggerLabels].get(session) ?? 'manual'
    const unloadSignal = this[kUnload]?.controller?.signal
    const operationSignal = signal === undefined
      ? unloadSignal
      : unloadSignal === undefined ? signal : AbortSignal.any([signal, unloadSignal])
    const touchedRef = session !== undefined && session !== null
      && (typeof session === 'object' || typeof session === 'function')
      ? new WeakRef(session)
      : undefined
    if (touchedRef !== undefined) this[kTouched]?.add(touchedRef)
    /** @type {Promise<any> | undefined} */
    let transaction
    try {
      transaction = super.compactNow(agent, operationSignal, sourceCommandId)
      this[kInFlight]?.add(transaction)
      const result = await transaction
      if (touchedRef !== undefined) this[kTouched]?.delete(touchedRef)
      // `null` means no useful range existed: release the round counter so an
      // early-session interval boundary cannot retry every idle boundary.
      // Manual compactions share the release: a user-driven compact restarts
      // interval counting whether or not it found anything to compact.
      if (result === null) this[kRounds].delete(session)
      else this.recordCompaction(session, result, trigger)
      return result
    } finally {
      if (transaction !== undefined) this[kInFlight]?.delete(transaction)
      this[kTriggerLabels].delete(session)
    }
  }

  /** Stats and round-counter restart for every committed region. */
  async compactRegion(start, end, agent, signal) {
    const session = agent?.session
    const unloadSignal = this[kUnload]?.controller?.signal
    const operationSignal = signal === undefined
      ? unloadSignal
      : unloadSignal === undefined ? signal : AbortSignal.any([signal, unloadSignal])
    const touchedRef = session !== undefined && session !== null
      && (typeof session === 'object' || typeof session === 'function')
      ? new WeakRef(session)
      : undefined
    if (touchedRef !== undefined) this[kTouched]?.add(touchedRef)
    /** @type {Promise<any> | undefined} */
    let transaction
    try {
      transaction = super.compactRegion(start, end, agent, operationSignal)
      this[kInFlight]?.add(transaction)
      const result = await transaction
      if (touchedRef !== undefined) this[kTouched]?.delete(touchedRef)
      this[kRecordStats](session, result)
      return result
    } finally {
      if (transaction !== undefined) this[kInFlight]?.delete(transaction)
    }
  }

  /**
   * Record one committed compaction: bump the `/dcp` counters and restart
   * the round-interval counting. A committed compaction also clears any
   * pending model-switch compaction — the stale history the switch was
   * going to shadow is now shadowed by this compaction, whatever triggered
   * it.
   */
  [kRecordStats](session, result) {
    this.dcpStats.compactions += 1
    this.dcpStats.shadowedTokens += result.shadowedTokenCount
    this.dcpStats.lastAt = Date.now()
    this[kRounds].delete(session)
    this[kSwitchPending].delete(session)
    this[kRecordSessionStats](session, result.shadowedTokenCount)
    this.uiSurface?.refresh?.()
  }

  /**
   * Accumulate one committed compaction against its session. WeakMap keys
   * must be objects, so a session-less recording (should not happen) is
   * skipped rather than thrown on.
   */
  [kRecordSessionStats](session, shadowedTokenCount) {
    if (session === undefined || session === null || typeof session !== 'object') return
    const entry = this[kSessionStats].get(session) ?? { compactions: 0, shadowedTokens: 0 }
    entry.compactions += 1
    entry.shadowedTokens += shadowedTokenCount
    this[kSessionStats].set(session, entry)
  }

  /** Accumulate surface-pruning counters onto `dcpStats`. */
  [kRecordPruneStats](result) {
    this.dcpStats.prunedTools += result.prunedCount
    this.dcpStats.prunedTokens += result.tokensSaved
    this.dcpStats.lastAt = Date.now()
    this.uiSurface?.refresh?.()
  }

  /** Append a one-line notice row after a surface prune pass. */
  [kAppendPruneNotice](session, result, trigger) {
    if (!this.dcp.notice || !result || result.prunedCount <= 0) return
    const summary = boundContextSummary(pruneNoticeText(this.dcp.language, result.prunedCount, result.tokensSaved, trigger))
    try {
      session.append('user/message', createUserMessage({
        content: [{ type: 'text', text: summary }],
        source: { kind: 'dsh-dcp', form: 'notice', summary },
      }), { surfaceOp: 'append' })
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      this.ctx.logger.warn(`dsh-dcp prune notice append failed: ${message}`)
    }
  }

  /** Return the current assistant-message count since the last compaction for `session`. */
  roundsOf(session) {
    return session && typeof session === 'object' ? (this[kRounds].get(session) ?? 0) : 0
  }

  /**
   * Append the one-line notice row for one committed compaction. The notice
   * is a `notice`-form plugin message, so every dsh frontend renders it as a
   * collapsed transcript row, live and on replay.
   */
  [kAppendNotice](session, result, trigger) {
    if (!this.dcp.notice) return
    const summary = boundContextSummary(noticeText(this.dcp.language, result.shadowedSeqs.length, result.shadowedTokenCount, trigger))
    try {
      session.append('user/message', createUserMessage({
        content: [{ type: 'text', text: summary }],
        // Producer-owned kind (dsh 0.1.7 removed the 'plugin' catch-all);
        // declared for checkJs in lib/sources.d.ts.
        source: { kind: 'dsh-dcp', form: 'notice', summary },
      }), { surfaceOp: 'append' })
    } catch (error) {
      // The compaction already committed; a display-row failure must never
      // surface as a compaction failure.
      const message = error instanceof Error ? error.message : String(error)
      this.ctx.logger.warn(`dsh-dcp notice append failed: ${message}`)
    }
  }

  /**
   * Record stats and append the notice row for one `compactNow`-path
   * compaction.
   *
   * Internal seam: `compactNow` calls it after its durable commit; tests
   * drive it directly instead of mocking the upstream region machinery.
   * Public-named but not part of the dsh compaction contract.
   */
  recordCompaction(session, result, trigger) {
    this[kRecordStats](session, result)
    this[kAppendNotice](session, result, trigger)
  }

  /**
   * Per-session compaction overview for `/dcp`: one entry per live session
   * that has recorded at least one compaction. The WeakMap is not enumerable
   * and must never retain sessions, so this walks the sessions service and
   * looks each live session up. Disposed sessions (including one-shot
   * subagents) fall out of the store, and their records with them.
   *
   * @returns {Array<{id: string, compactions: number, shadowedTokens: number}>}
   */
  sessionStatsOverview() {
    const overview = []
    // Services live on ctx for a cordis plugin instance (`inject` only
    // declares them); this.sessions is undefined in production.
    for (const session of this.ctx.sessions?.list?.() ?? []) {
      const entry = this[kSessionStats].get(session)
      if (entry === undefined) continue
      overview.push({
        id: session.header?.id ?? '<unknown>',
        compactions: entry.compactions,
        shadowedTokens: entry.shadowedTokens,
      })
    }
    return overview
  }
}

/**
 * Yield guard for the base engine's direct pre-step model-switch path, which
 * calls `this.compactPressure(...)` without going through `compactIfNeeded`.
 *
 * `BasicCompactionEngine` declares `compactPressure` as `private` in its
 * published `.d.ts`; declaring a same-named method in the subclass makes
 * checkJs reject the class ("separate declarations of a private property").
 * Installing it on the prototype at runtime keeps the guard without
 * `@ts-ignore`, and calls the base prototype method captured up front.
 */
// Marker read by lib/coexist.js (`providerValueIsDcp`) to recognize sibling
// dsh-dcp instances, so two dsh-dcp engines never treat each other as another
// compaction engine and pause each other.
/** @type {any} */ (DcpEngine).isDcpEngine = true

const baseCompactPressure = /** @type {any} */ (BasicCompactionEngine.prototype).compactPressure
Object.defineProperty(/** @type {any} */ (DcpEngine.prototype), 'compactPressure', {
  value: async function compactPressure(agent, header, signal, requireBelowThreshold) {
    if (this[kShouldYield]().paused) return null
    return baseCompactPressure.call(this, agent, header, signal, requireBelowThreshold)
  },
  writable: true,
  configurable: true,
  enumerable: false,
})

export const __test = {
  /** @param {typeof writeModeToPatchFile | undefined} [writer] */
  setPatchModeWriter(writer) {
    patchModeWriter = writer ?? writeModeToPatchFile
  },
}

export default DcpEngine
