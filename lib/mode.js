/**
 * Public mode service contract for dsh-dcp: constants, mode parsing and the
 * typed error shared by the `dshDcp` service, its consumers and the docs.
 *
 * Pure module: no Cordis import, no host types, safe to import from any plugin
 * (the package exports it as `@aiwayds/dsh-dcp/mode`).
 *
 * @module dsh-dcp/mode
 */

/** Allowed values of the `mode` configuration key. */
/** @type {readonly DcpMode[]} */
export const DCP_MODES = Object.freeze(['auto', 'manual'])

/** Name the `dshDcp` service is provided under on the entry context. */
export const DCP_SERVICE_NAME = 'dshDcp'

/** Event emitted on the entry context after a successful mode change. */
export const DCP_MODE_EVENT = 'dsh-dcp/mode'

/** The configuration key persisted through the host settings service. */
export const DCP_MODE_KEY = 'mode'

/** Field names used by `setMode` options, results and the mode event payload. */
/** @type {{ readonly mode: 'mode', readonly previous: 'previous', readonly persisted: 'persisted', readonly reason: 'reason', readonly revision: 'revision', readonly storage: 'storage', readonly expectedRevision: 'expectedRevision', readonly persist: 'persist' }} */
export const DCP_MODE_FIELDS = Object.freeze({
  mode: 'mode',
  previous: 'previous',
  persisted: 'persisted',
  reason: 'reason',
  revision: 'revision',
  storage: 'storage',
  expectedRevision: 'expectedRevision',
  persist: 'persist',
})

/** `reason` values reported when the mode change was not persisted. */
/** @type {{ readonly notRequested: 'not-requested', readonly notWritable: 'not-writable' }} */
export const DCP_MODE_REASONS = Object.freeze({
  notRequested: 'not-requested',
  notWritable: 'not-writable',
})

/** Stable machine codes carried by {@link DcpModeError}. */
/** @type {{ readonly invalidMode: 'invalid-mode', readonly invalidOptions: 'invalid-options', readonly conflict: 'conflict', readonly notWritable: 'not-writable', readonly notLoaded: 'not-loaded' }} */
export const DCP_MODE_ERROR_CODES = Object.freeze({
  invalidMode: 'invalid-mode',
  invalidOptions: 'invalid-options',
  conflict: 'conflict',
  notWritable: 'not-writable',
  notLoaded: 'not-loaded',
})

/**
 * Error thrown by mode parsing and the `dshDcp.setMode` service.
 */
export class DcpModeError extends Error {
  /**
   * @param {DcpModeErrorCode} code
   * @param {string} message
   * @param {string} [detail] - underlying host/cause message, when available
   */
  constructor(code, message, detail) {
    super(message)
    this.name = 'DcpModeError'
    /** @type {DcpModeErrorCode} */
    this.code = code
    /** @type {string | undefined} */
    this.detail = detail
  }
}

/**
 * Validate a mode value and return it as a `DcpMode`.
 *
 * @param {unknown} value
 * @returns {DcpMode}
 * @throws {DcpModeError} `invalid-mode` for any value other than `auto` or `manual`
 */
export function parseDcpMode(value) {
  if (value === 'auto' || value === 'manual') return value
  let shown
  if (typeof value === 'string') {
    shown = JSON.stringify(value)
  } else {
    try {
      shown = String(value)
    } catch {
      // Null-prototype objects and objects with a hostile/absent toString throw
      // from String(); classify them structurally instead of leaking a TypeError.
      shown = Object.prototype.toString.call(value)
    }
  }
  throw new DcpModeError(
    DCP_MODE_ERROR_CODES.invalidMode,
    `dsh-dcp: mode must be "auto" or "manual" (got ${shown})`,
  )
}

/**
 * @typedef {'auto' | 'manual'} DcpMode
 */

/**
 * @typedef {'invalid-mode' | 'invalid-options' | 'conflict' | 'not-writable' | 'not-loaded'} DcpModeErrorCode
 */
