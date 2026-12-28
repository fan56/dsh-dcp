/**
 * dsh-dcp configuration: the dcp-specific knobs layered on top of
 * compaction-basic's policy keys. Everything here is optional — the resolved
 * defaults are the documented out-of-the-box behavior.
 *
 * @module dsh-dcp/config
 */

import { showValue } from './show-value.js'

/** dcp-specific keys this plugin adds on top of compaction-basic. */
export const DCP_CONFIG_KEYS = [
  'dedup',
  'purgeErrors',
  'pruneBeforeCompact',
  'purgeErrorTurns',
  'maxItems',
  'maxItemChars',
  'maxSummaryTokens',
  'language',
  'uiLanguage',
  'tokenEstimate',
  'protectedTools',
  'protectedFilePatterns',
  'roundInterval',
  'notice',
  'onModelSwitch',
  'modelSwitchMinTokens',
  'mode',
  'showInSidebar',
]

/** compaction-basic policy keys forwarded to the parent engine verbatim. */
export const BASIC_CONFIG_KEYS = [
  'thresholdRatio',
  'headroomTokens',
  'retainTail',
  'retainRatio',
  'retainTokens',
  'quoteRatio',
  'quoteTokens',
  'quoteBeforeSummary',
  'includeFailedToolCalls',
  'summarizationProvider',
  'summarizationModel',
  'maxTokens',
  'minSummaryTokens',
  'maxSummaryOmissions',
  'summaryToolResultLimits',
  'maxPressureFailures',
  'maxOverflowRetries',
  'modelPolicies',
  'auto',
]

// Single source of truth for the write-side protection default: the plugin
// schema (index.js) and the resolver default must agree, and they must share
// one constant. The host materializes a declared-but-default-less schema
// field as [] — which the resolver's `!== undefined` check then accepts,
// silently overriding the module default and turning write-side protection
// off (fan56/dsh-dcp#1). With a schema default in place the materialized
// value IS the default; an explicit `protectedTools: []` still resolves to
// "protect nothing".
export const PROTECTED_TOOLS = Object.freeze(['write', 'edit', 'apply_patch'])

// Single source of truth for the compaction-notice default. The plugin schema
// (index.js), the resolver default, the bundle patch and both READMEs must all
// agree: notices are OFF by default (each row rides the model context for
// ~15-25 tokens). As with PROTECTED_TOOLS (#1), a declared-but-default-less
// `z.boolean()` schema field is materialized by the host as `undefined`, so
// the schema carries `.default(NOTICE_DEFAULT)` to make the effective value
// match the documented default while an explicit `notice: true` still wins.
export const NOTICE_DEFAULT = false

/** Default values for dsh-dcp's own config keys. */
export const DEFAULTS = Object.freeze({
  dedup: true,
  purgeErrors: true,
  pruneBeforeCompact: true,
  purgeErrorTurns: 4,
  maxItems: 10,
  maxItemChars: 200,
  maxSummaryTokens: 2048,
  language: 'en',
  uiLanguage: 'auto',
  tokenEstimate: 'cjk',
  protectedTools: PROTECTED_TOOLS,
  protectedFilePatterns: Object.freeze([]),
  roundInterval: 50,
  notice: NOTICE_DEFAULT,
  onModelSwitch: 'notice',
  modelSwitchMinTokens: 32768,
  mode: 'auto',
  showInSidebar: true,
})

/** Upstream compaction-basic defaults referenced during volatile hot-updates. */
export const BASIC_DEFAULTS = Object.freeze({
  thresholdRatio: 0.9,
  headroomTokens: 32768,
  retainRatio: 0.16,
  maxOverflowRetries: 1,
  auto: true,
})

/**
 * True when `value` is a Cordis `Volatile<T>` reference box (`{ get(): T }`).
 * @param {unknown} value
 * @returns {boolean}
 */
export function isVolatileLike(value) {
  return value !== null && typeof value === 'object' && typeof (/** @type {any} */ (value)).get === 'function'
}

/**
 * Unwrap any top-level `Volatile<T>` references into plain values without
 * mutating the input object.
 *
 * @param {Record<string, unknown>} [config]
 * @returns {Record<string, unknown>}
 */
export function unwrapConfig(config = {}) {
  const plain = /** @type {Record<string, unknown>} */ ({})
  for (const [key, value] of Object.entries(config)) {
    plain[key] = isVolatileLike(value) ? (/** @type {{ get: () => unknown }} */ (value)).get() : value
  }
  return plain
}

/**
 * Split one loader-level plugin config into the parent engine's keys and the
 * dcp keys, unwrapping any Cordis `Volatile<T>` references and rejecting
 * unknown keys loudly (mirrors compaction-basic's own fail-fast validation
 * so typos never hide behind defaults).
 *
 * @param {Record<string, unknown>} config - untrusted plugin configuration.
 * @returns {{ basic: Record<string, unknown>, dcp: Record<string, unknown> }}
 */
export function splitConfig(config = {}) {
  const plain = unwrapConfig(config)
  const known = new Set([...BASIC_CONFIG_KEYS, ...DCP_CONFIG_KEYS])
  for (const key of Object.keys(plain)) {
    if (!known.has(key)) throw new Error(`DcpConfig: unknown key "${key}"`)
  }
  const basic = /** @type {Record<string, unknown>} */ ({})
  for (const key of BASIC_CONFIG_KEYS) {
    if (plain[key] !== undefined) basic[key] = plain[key]
  }
  const dcp = /** @type {Record<string, unknown>} */ ({})
  for (const key of DCP_CONFIG_KEYS) {
    if (plain[key] !== undefined) dcp[key] = plain[key]
  }
  return { basic, dcp }
}

/**
 * Validate only the dcp config fields actually present on `raw` (a key whose
 * value is `undefined` counts as absent), rejecting the first invalid one
 * with a `TypeError` that names the field and the received value. Unknown
 * keys are ignored here: `splitConfig` rejects them at plugin-load time,
 * while runtime callers may carry extras without breaking.
 *
 * Internal to this module: the shared validation rules are reached publicly
 * through {@link resolveDcpConfig}, not as a separate export.
 *
 * @param {Record<string, unknown>} raw - partial dcp config to check.
 * @returns {void}
 */
function validateDcpConfig(raw) {
  const fail = (key, expectation, value) => {
    throw new TypeError(`DcpConfig: ${key} ${expectation} (got ${showValue(value)})`)
  }
  if (raw.dedup !== undefined && typeof raw.dedup !== 'boolean') {
    fail('dedup', 'must be a boolean', raw.dedup)
  }
  if (raw.purgeErrors !== undefined && typeof raw.purgeErrors !== 'boolean') {
    fail('purgeErrors', 'must be a boolean', raw.purgeErrors)
  }
  if (raw.pruneBeforeCompact !== undefined && typeof raw.pruneBeforeCompact !== 'boolean') {
    fail('pruneBeforeCompact', 'must be a boolean', raw.pruneBeforeCompact)
  }
  if (raw.purgeErrorTurns !== undefined) {
    const value = raw.purgeErrorTurns
    if (typeof value !== 'number' || !Number.isInteger(value) || value < 0) {
      fail('purgeErrorTurns', 'must be a non-negative integer (0 disables age delay)', value)
    }
  }
  if (raw.language !== undefined && raw.language !== 'en' && raw.language !== 'zh') {
    fail('language', 'must be "en" or "zh"', raw.language)
  }
  if (raw.uiLanguage !== undefined && raw.uiLanguage !== 'auto' && raw.uiLanguage !== 'zh' && raw.uiLanguage !== 'en' && raw.uiLanguage !== 'ru') {
    fail('uiLanguage', 'must be one of "auto", "zh", "en", "ru"', raw.uiLanguage)
  }
  if (raw.tokenEstimate !== undefined && raw.tokenEstimate !== 'cjk' && raw.tokenEstimate !== 'ascii') {
    fail('tokenEstimate', 'must be "cjk" or "ascii"', raw.tokenEstimate)
  }
  for (const key of ['maxItems', 'maxItemChars', 'maxSummaryTokens']) {
    const value = raw[key]
    if (value !== undefined && (typeof value !== 'number' || !Number.isInteger(value) || value < 1)) {
      fail(key, 'must be a positive integer', value)
    }
  }
  if (raw.protectedTools !== undefined) {
    if (!Array.isArray(raw.protectedTools) || raw.protectedTools.some((item) => typeof item !== 'string' || item.length === 0)) {
      fail('protectedTools', 'must be an array of non-empty strings', raw.protectedTools)
    }
  }
  if (raw.protectedFilePatterns !== undefined) {
    if (!Array.isArray(raw.protectedFilePatterns) || raw.protectedFilePatterns.some((item) => typeof item !== 'string' || item.length === 0)) {
      fail('protectedFilePatterns', 'must be an array of non-empty strings', raw.protectedFilePatterns)
    }
  }
  if (raw.roundInterval !== undefined) {
    const value = raw.roundInterval
    if (typeof value !== 'number' || !Number.isInteger(value) || value < 0) {
      fail('roundInterval', 'must be a non-negative integer (0 disables the round trigger)', value)
    }
  }
  if (raw.notice !== undefined && typeof raw.notice !== 'boolean') {
    fail('notice', 'must be a boolean', raw.notice)
  }
  if (raw.onModelSwitch !== undefined && raw.onModelSwitch !== 'off' && raw.onModelSwitch !== 'notice' && raw.onModelSwitch !== 'auto') {
    fail('onModelSwitch', 'must be "off", "notice", or "auto"', raw.onModelSwitch)
  }
  if (raw.modelSwitchMinTokens !== undefined) {
    const value = raw.modelSwitchMinTokens
    if (typeof value !== 'number' || !Number.isInteger(value) || value < 0) {
      fail('modelSwitchMinTokens', 'must be a non-negative integer (0 disables the size gate)', value)
    }
  }
  if (raw.mode !== undefined && raw.mode !== 'auto' && raw.mode !== 'manual') {
    fail('mode', 'must be "auto" or "manual"', raw.mode)
  }
  if (raw.showInSidebar !== undefined && typeof raw.showInSidebar !== 'boolean') {
    fail('showInSidebar', 'must be a boolean', raw.showInSidebar)
  }
}

/**
 * Validate and resolve dcp defaults.
 *
 * @param {Record<string, unknown>} raw - the dcp half of {@link splitConfig}.
 * @returns {Readonly<{dedup: boolean, purgeErrors: boolean, pruneBeforeCompact: boolean, purgeErrorTurns: number, maxItems: number, maxItemChars: number, maxSummaryTokens: number, language: 'en'|'zh', uiLanguage: 'auto'|'zh'|'en'|'ru', tokenEstimate: 'cjk'|'ascii', protectedTools: readonly string[], protectedFilePatterns: readonly string[], roundInterval: number, notice: boolean, onModelSwitch: 'off'|'notice'|'auto', modelSwitchMinTokens: number, mode: 'auto'|'manual', showInSidebar: boolean}>}
 */
export function resolveDcpConfig(raw = {}) {
  validateDcpConfig(raw)
  return Object.freeze({ ...DEFAULTS, ...raw })
}

/** Keys `/dcp set` may adjust at runtime, with their value kind for parsing. */
export const RUNTIME_SETTABLE = Object.freeze({
  dedup: 'boolean',
  purgeErrors: 'boolean',
  pruneBeforeCompact: 'boolean',
  purgeErrorTurns: 'nonnegative-integer',
  maxItems: 'positive-integer',
  maxItemChars: 'positive-integer',
  maxSummaryTokens: 'positive-integer',
  language: 'language',
  tokenEstimate: 'token-estimate',
  thresholdRatio: 'ratio',
  headroomTokens: 'nonnegative-integer',
  retainRatio: 'ratio',
  retainTokens: 'nonnegative-integer',
  roundInterval: 'nonnegative-integer',
  notice: 'boolean',
  onModelSwitch: 'model-switch-mode',
  modelSwitchMinTokens: 'nonnegative-integer',
  mode: 'mode',
})
