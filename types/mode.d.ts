/**
 * Public mode contract for dsh-dcp: the `dshDcp` service, its constants and
 * the `DcpModeError` codes. No host type packages are imported.
 */

export type DcpMode = 'auto' | 'manual'

export type DcpModeErrorCode = 'invalid-mode' | 'conflict' | 'not-writable' | 'not-loaded'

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
  expectedRevision: 'expectedRevision'
  persist: 'persist'
}>

export declare const DCP_MODE_REASONS: Readonly<{
  notRequested: 'not-requested'
  notWritable: 'not-writable'
}>

export declare const DCP_MODE_ERROR_CODES: Readonly<{
  invalidMode: 'invalid-mode'
  conflict: 'conflict'
  notWritable: 'not-writable'
  notLoaded: 'not-loaded'
}>

export declare class DcpModeError extends Error {
  constructor(code: DcpModeErrorCode, message: string, detail?: string)
  code: DcpModeErrorCode
  detail: string | undefined
}

export declare function parseDcpMode(value: unknown): DcpMode

export interface DcpModeSetOptions {
  /** Revision from the host settings descriptor; mismatches reject with `conflict`. */
  expectedRevision?: number
  /** `true` (default) persist; `false` in-memory only; `'required'` reject unless persisted. */
  persist?: boolean | 'required'
}

export interface DcpModeSetResult {
  mode: DcpMode
  previous: DcpMode
  persisted: boolean
  reason?: string
  revision?: number
}

export interface DshDcpService {
  readonly version: string
  getMode(): DcpMode
  setMode(mode: DcpMode, options?: DcpModeSetOptions): Promise<DcpModeSetResult>
}
