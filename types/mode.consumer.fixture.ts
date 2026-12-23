/**
 * Type-level consumer fixture for `@aiwayds/dsh-dcp/mode`. Type-checked only
 * (never executed or published) to prove the public declaration compiles
 * under strict settings from a consumer's perspective.
 */
import {
  DCP_MODE_EVENT,
  DCP_MODE_ERROR_CODES,
  DCP_MODE_FIELDS,
  DCP_MODE_KEY,
  DCP_MODE_REASONS,
  DCP_MODES,
  DCP_SERVICE_NAME,
  DcpModeError,
  parseDcpMode,
} from '@aiwayds/dsh-dcp/mode'
import type {
  DcpMode,
  DcpModeErrorCode,
  DcpModeEventInfo,
  DcpModeReason,
  DcpModeSetOptions,
  DcpModeSetResult,
  DcpModeStorage,
  DshDcpService,
} from '@aiwayds/dsh-dcp/mode'

declare const service: DshDcpService
declare const maybeService: DshDcpService | undefined
declare const eventInfo: DcpModeEventInfo

/** Exact type equality (assignability alone would allow extra or wider members). */
type Equal<A, B> =
  (<T>() => T extends A ? 1 : 2) extends (<T>() => T extends B ? 1 : 2)
    ? (<T>() => T extends B ? 1 : 2) extends (<T>() => T extends A ? 1 : 2)
      ? true
      : false
    : false
type Assert<T extends true> = T

// Runtime export shapes: exact keys and exact literal values.
type _ErrorCodesShape = Assert<Equal<typeof DCP_MODE_ERROR_CODES, Readonly<{
  invalidMode: 'invalid-mode'
  invalidOptions: 'invalid-options'
  conflict: 'conflict'
  notWritable: 'not-writable'
  notLoaded: 'not-loaded'
}>>>
type _ReasonsShape = Assert<Equal<typeof DCP_MODE_REASONS, Readonly<{
  notRequested: 'not-requested'
  notWritable: 'not-writable'
}>>>
type _FieldsShape = Assert<Equal<typeof DCP_MODE_FIELDS, Readonly<{
  mode: 'mode'
  previous: 'previous'
  persisted: 'persisted'
  reason: 'reason'
  revision: 'revision'
  storage: 'storage'
  expectedRevision: 'expectedRevision'
  persist: 'persist'
}>>>
type _ModeKeyShape = Assert<Equal<typeof DCP_MODE_KEY, 'mode'>>
type _ServiceNameShape = Assert<Equal<typeof DCP_SERVICE_NAME, 'dshDcp'>>
type _ModeEventShape = Assert<Equal<typeof DCP_MODE_EVENT, 'dsh-dcp/mode'>>
type _ModesShape = Assert<Equal<typeof DCP_MODES, readonly DcpMode[]>>
type _ErrorCodeUnion = Assert<Equal<
  DcpModeErrorCode,
  'invalid-mode' | 'invalid-options' | 'conflict' | 'not-writable' | 'not-loaded'
>>
type _ReasonUnion = Assert<Equal<DcpModeReason, 'not-requested' | 'not-writable'>>
type _StorageUnion = Assert<Equal<DcpModeStorage, 'settings' | 'file'>>
type _EventInfoReason = Assert<Equal<DcpModeEventInfo['reason'], DcpModeReason | undefined>>
type _EventInfoStorage = Assert<Equal<DcpModeEventInfo['storage'], DcpModeStorage | undefined>>
type _ResultReason = Assert<Equal<DcpModeSetResult['reason'], DcpModeReason | undefined>>
type _ResultStorage = Assert<Equal<DcpModeSetResult['storage'], DcpModeStorage | undefined>>
type _ServiceKeys = Assert<Equal<keyof DshDcpService, 'version' | 'getMode' | 'setMode'>>

const auto: DcpMode = 'auto'
const manual: DcpMode = 'manual'
const parsed: DcpMode = parseDcpMode('manual')
const serviceName: 'dshDcp' = DCP_SERVICE_NAME
const modeEvent: 'dsh-dcp/mode' = DCP_MODE_EVENT
const modeKey: 'mode' = DCP_MODE_KEY
const allModes: readonly DcpMode[] = DCP_MODES
const invalidModeCode: 'invalid-mode' = DCP_MODE_ERROR_CODES.invalidMode
const invalidOptionsCode: 'invalid-options' = DCP_MODE_ERROR_CODES.invalidOptions
const conflictCode: 'conflict' = DCP_MODE_ERROR_CODES.conflict
const notWritableCode: 'not-writable' = DCP_MODE_ERROR_CODES.notWritable
const notLoadedCode: 'not-loaded' = DCP_MODE_ERROR_CODES.notLoaded
const notRequestedReason: 'not-requested' = DCP_MODE_REASONS.notRequested
const notWritableReason: 'not-writable' = DCP_MODE_REASONS.notWritable
const fieldPersist: 'persist' = DCP_MODE_FIELDS.persist
const fieldStorage: 'storage' = DCP_MODE_FIELDS.storage

const options: DcpModeSetOptions = { persist: true, expectedRevision: 3 }
const optionsRequired: DcpModeSetOptions = { persist: 'required' }
const optionsInMemory: DcpModeSetOptions = { persist: false, expectedRevision: 0 }
const optionsEmpty: DcpModeSetOptions = {}

const eventInfoPersisted: boolean = eventInfo.persisted
const eventInfoReason: 'not-requested' | 'not-writable' | undefined = eventInfo.reason
const eventInfoStorage: 'settings' | 'file' | undefined = eventInfo.storage

async function setModeExamples(): Promise<DcpModeSetResult> {
  const first: DcpModeSetResult = await service.setMode('manual')
  const second: DcpModeSetResult = await service.setMode('auto', options)
  const third: DcpModeSetResult = await service.setMode('manual', optionsRequired)
  const fourth: DcpModeSetResult = await service.setMode('auto', optionsInMemory)
  const fifth: DcpModeSetResult = await service.setMode('manual', optionsEmpty)

  const mode: DcpMode = first.mode
  const previous: DcpMode = first.previous
  const persisted: boolean = first.persisted
  const reason: 'not-requested' | 'not-writable' | undefined = first.reason
  const revision: number | undefined = first.revision
  const storage: 'settings' | 'file' | undefined = first.storage

  void second
  void third
  void fourth
  void fifth
  return { mode, previous, persisted, reason, revision, storage }
}

const m: DcpMode = service.getMode()

function getModeExample(): DcpMode {
  return service.getMode()
}

function errorNarrowing(error: unknown): string | undefined {
  if (error instanceof DcpModeError) {
    const code: DcpModeErrorCode = error.code
    const detail: string | undefined = error.detail
    const message: string = error.message
    return `${code}:${detail ?? ''}:${message}`
  }
  return undefined
}

const maybeMode: DcpMode | undefined = maybeService?.getMode()

// @ts-expect-error invalid mode literal is rejected
void service.setMode('off')

// @ts-expect-error setMode only accepts the lowercase literals
void service.setMode('AUTO')

// @ts-expect-error expectedRevision must be a number
void service.setMode('manual', { expectedRevision: '3' })

// @ts-expect-error expectedRevision must be a number
void service.setMode('manual', { expectedRevision: '0' })

// @ts-expect-error persist only accepts boolean or 'required'
void service.setMode('manual', { persist: 'yes' })

// @ts-expect-error persist only accepts boolean or 'required'
void service.setMode('manual', { persist: 'bogus' })

// @ts-expect-error an unknown key is not part of DCP_MODE_ERROR_CODES
const badCodeKey: keyof typeof DCP_MODE_ERROR_CODES = 'bogus'

export {
  auto,
  manual,
  parsed,
  serviceName,
  modeEvent,
  modeKey,
  allModes,
  invalidModeCode,
  invalidOptionsCode,
  conflictCode,
  notWritableCode,
  notLoadedCode,
  notRequestedReason,
  notWritableReason,
  fieldPersist,
  fieldStorage,
  options,
  optionsRequired,
  optionsInMemory,
  optionsEmpty,
  eventInfoPersisted,
  eventInfoReason,
  eventInfoStorage,
  setModeExamples,
  m,
  getModeExample,
  errorNarrowing,
  maybeMode,
  badCodeKey,
}
