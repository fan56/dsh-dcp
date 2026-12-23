/**
 * Type-level consumer fixture for `@aiwayds/dsh-dcp/mode`. Type-checked only
 * (never executed or published) to prove the public declaration compiles
 * under strict settings from a consumer's perspective.
 */
import {
  DCP_MODE_EVENT,
  DCP_MODES,
  DCP_MODE_ERROR_CODES,
  DCP_SERVICE_NAME,
  DcpModeError,
  parseDcpMode,
} from '@aiwayds/dsh-dcp/mode'
import type {
  DcpMode,
  DcpModeSetOptions,
  DcpModeSetResult,
  DshDcpService,
} from '@aiwayds/dsh-dcp/mode'

declare const service: DshDcpService
declare const maybeService: DshDcpService | undefined

const auto: DcpMode = 'auto'
const manual: DcpMode = 'manual'
const parsed: DcpMode = parseDcpMode('manual')
const serviceName: 'dshDcp' = DCP_SERVICE_NAME
const modeEvent: 'dsh-dcp/mode' = DCP_MODE_EVENT
const allModes: readonly DcpMode[] = DCP_MODES
const invalidCode: 'invalid-mode' = DCP_MODE_ERROR_CODES.invalidMode

const options: DcpModeSetOptions = { persist: true, expectedRevision: 3 }
const optionsRequired: DcpModeSetOptions = { persist: 'required' }
const optionsInMemory: DcpModeSetOptions = { persist: false }

async function setModeExamples(): Promise<DcpModeSetResult> {
  const first: DcpModeSetResult = await service.setMode('manual')
  const second: DcpModeSetResult = await service.setMode('auto', options)
  const third: DcpModeSetResult = await service.setMode('manual', optionsRequired)
  const fourth: DcpModeSetResult = await service.setMode('auto', optionsInMemory)

  const mode: DcpMode = first.mode
  const previous: DcpMode = first.previous
  const persisted: boolean = first.persisted
  const reason: string | undefined = first.reason
  const revision: number | undefined = first.revision

  void second
  void third
  void fourth
  return { mode, previous, persisted, reason, revision }
}

function getModeExample(): DcpMode {
  return service.getMode()
}

function errorNarrowing(error: unknown): string | undefined {
  if (error instanceof DcpModeError) {
    const code: 'invalid-mode' | 'conflict' | 'not-writable' | 'not-loaded' = error.code
    const detail: string | undefined = error.detail
    const message: string = error.message
    return `${code}:${detail ?? ''}:${message}`
  }
  return undefined
}

const maybeMode: DcpMode | undefined = maybeService?.getMode()

// @ts-expect-error invalid mode literal is rejected
void service.setMode('off')

// @ts-expect-error expectedRevision must be a number
void service.setMode('manual', { expectedRevision: '3' })

// @ts-expect-error persist only accepts boolean or 'required'
void service.setMode('manual', { persist: 'yes' })

// @ts-expect-error a returned DcpModeSetResult.mode is not an arbitrary string
const badMode: DcpMode = service.getMode() as string

export {
  auto,
  manual,
  parsed,
  serviceName,
  modeEvent,
  allModes,
  invalidCode,
  setModeExamples,
  getModeExample,
  errorNarrowing,
  maybeMode,
  badMode,
}
