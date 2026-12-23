/**
 * Public mode contract for dsh-dcp: the `dshDcp` service, its constants and
 * the `DcpModeError` codes. No host type packages are imported.
 */

export type DcpMode = 'auto' | 'manual'

export type DcpModeErrorCode =
  | 'invalid-mode'
  | 'invalid-options'
  | 'conflict'
  | 'not-writable'
  | 'not-loaded'

/** Why a `setMode` call was not persisted; present only when `persisted` is `false`. */
export type DcpModeReason = 'not-requested' | 'not-writable'

/** Where a persisted mode change was written; present only when `persisted` is `true`. */
export type DcpModeStorage = 'settings' | 'file'

export declare const DCP_MODES: readonly DcpMode[]

export declare const DCP_SERVICE_NAME: 'dshDcp'

export declare const DCP_MODE_EVENT: 'dsh-dcp/mode'

export declare const DCP_MODE_KEY: 'mode'

export declare const DCP_MODE_FIELDS: Readonly<{
  mode: 'mode'
  previous: 'previous'
  persisted: 'persisted'
  reason: 'reason'
  revision: 'revision'
  storage: 'storage'
  expectedRevision: 'expectedRevision'
  persist: 'persist'
}>

export declare const DCP_MODE_REASONS: Readonly<{
  notRequested: 'not-requested'
  notWritable: 'not-writable'
}>

export declare const DCP_MODE_ERROR_CODES: Readonly<{
  invalidMode: 'invalid-mode'
  invalidOptions: 'invalid-options'
  conflict: 'conflict'
  notWritable: 'not-writable'
  notLoaded: 'not-loaded'
}>

export declare class DcpModeError extends Error {
  constructor(code: DcpModeErrorCode, message: string, detail?: string)
  code: DcpModeErrorCode
  detail: string | undefined
}

/**
 * Validate a mode value and return it as a `DcpMode`. Case-sensitive: only
 * the lowercase literals `'auto'` and `'manual'` are accepted (`/dcp set mode`
 * accepts more; see `docs/mode-interface.md`). Throws `DcpModeError` with
 * `code === 'invalid-mode'` for anything else.
 */
export declare function parseDcpMode(value: unknown): DcpMode

export interface DcpModeSetOptions {
  /**
   * Revision of the host settings namespace, from `settings.describe()`.
   * Must be a non-negative integer; a mismatch rejects with `conflict` before
   * memory is touched. Ignored when `persist` is `false`.
   */
  expectedRevision?: number
  /**
   * `true` (default) persists through the host settings service; `false`
   * changes this run only (sets the run-scoped override and ignores
   * `expectedRevision`); `'required'` persists or throws `not-writable` and
   * rolls back. Any other value rejects with `invalid-options`.
   */
  persist?: boolean | 'required'
}

export interface DcpModeSetResult {
  /** Mode in effect after the call. */
  mode: DcpMode
  /** Mode before the call, as read inside the engine's serialized queue. */
  previous: DcpMode
  /** Whether the host configuration was written. */
  persisted: boolean
  /** Present only when `persisted` is `false`. */
  reason?: DcpModeReason
  /** The namespace's new revision after a settings write; absent for a file fallback write. */
  revision?: number
  /** Where the mode was persisted; present only when `persisted` is `true`. */
  storage?: DcpModeStorage
}

/** Third argument of the `dsh-dcp/mode` event. */
export interface DcpModeEventInfo {
  persisted: boolean
  /** Present only when `persisted` is `false`. */
  reason?: DcpModeReason
  /** Where the mode was persisted; present only when `persisted` is `true`. */
  storage?: DcpModeStorage
}

export interface DshDcpService {
  /** Package version of dsh-dcp. */
  readonly version: string
  /**
   * Current in-memory mode. Reflects a successful `setMode` as soon as memory
   * is updated (before persistence finishes); also changes when `/dcp set mode`
   * or a host config hot update changes the mode.
   */
  getMode(): DcpMode
  /**
   * Change the mode. The engine instance and this service object stay the
   * same across calls: `setMode` never remounts the engine and never rewrites
   * the host's effective config object. Persistence goes through the host
   * `settings.mutate` first; when the host refuses or is unavailable, it
   * falls back to rewriting this entry's `mode:` line in the patch file
   * (`storage: 'file'`, read at the next boot), synced by the host
   * hot-update mechanism, so consecutive calls never report `not-loaded`
   * while the engine stays loaded.
   *
   * Calls on one engine are serialized: they run one after another in call
   * order, the last call wins, `previous` is the value read inside the queue,
   * and a rollback runs only while memory still holds this call's value.
   *
   * Memory changes first (`getMode()` reflects the new value immediately). On
   * a persistence failure: `persist: 'required'` throws `not-writable` and
   * rolls back; the default keeps the in-memory change and returns
   * `{ persisted: false, reason: 'not-writable' }`.
   *
   * `persist: false`, the not-writable fallback, `/dcp set mode` and a
   * file-fallback write keep a run-scoped override that survives saves of
   * other config keys. The override is cleared only by a successful
   * `storage: 'settings'` write (the only path whose write clears it), or when
   * a host config update carries the same value as the override; a
   * file-fallback override is kept across updates that still carry the older
   * loader value, because the file is authoritative until the next boot. A
   * request for the mode already in effect still runs (idempotent write; the
   * event has `previous === mode`).
   *
   * Options: `options` is an object or omitted; `persist` is
   * `true | false | 'required'` (default `true`); `expectedRevision` is a
   * non-negative integer (ignored when `persist: false`). Violations throw
   * `DcpModeError` with `code === 'invalid-options'`. If the engine unloads
   * while a save is in flight, memory is not changed and no event is emitted;
   * a write that already succeeded returns normally, otherwise the normal
   * failure rules apply.
   *
   * Errors: `DcpModeError` with `code` one of `'invalid-mode'`,
   * `'invalid-options'`, `'conflict'`, `'not-writable'`, `'not-loaded'`.
   * Emits `dsh-dcp/mode` on the entry ctx with `(mode, previous, info)`, where
   * `info` is a {@link DcpModeEventInfo} (`reason` present only when not
   * persisted).
   */
  setMode(mode: DcpMode, options?: DcpModeSetOptions): Promise<DcpModeSetResult>
}
