/**
 * Consumer-side type fixture for `@aiwayds/dsh-dcp/summarizer`.
 *
 * Checked by `tsc -p tsconfig.types.json` through the package's own `exports`
 * map (self-reference), so it proves the shipped declaration resolves and
 * rejects malformed calls. It is a type fixture, not a test: it never runs.
 */
import {
  estimateMessageTokens,
  summarizeDeterministically,
} from '@aiwayds/dsh-dcp/summarizer'
import type { DcpSummaryMessage } from '@aiwayds/dsh-dcp/summarizer'

const messages: DcpSummaryMessage[] = [
  { role: 'user', content: [{ type: 'text', text: 'fix the login redirect' }], source: { kind: 'user' } },
  { role: 'assistant', content: [{ type: 'tool-call', id: 'c1', name: 'bash', arguments: '{"command":"npm test"}' }] },
  { role: 'tool', toolCallId: 'c1', isError: true, content: [{ type: 'text', text: 'FAIL' }] },
]

// Valid calls: omitted dcp, partial dcp, custom estimator, direct estimator.
export const omittedConfig = summarizeDeterministically({ messages })
export const partialConfig = summarizeDeterministically({ messages }, { language: 'zh', maxSummaryTokens: 512 })
export const customEstimator = summarizeDeterministically(
  { messages },
  { tokenEstimate: 'ascii' },
  (message) => estimateMessageTokens(message, 'ascii'),
)
export const directEstimate: number = estimateMessageTokens(messages[0]!, 'cjk')
export const emptyInput = summarizeDeterministically({ messages: [] })
export const resultText: string = partialConfig.summary[0]!.text

// Host-shaped messages need no host type package: an interface with a
// readonly content array (the host Message shape) and an `as const` array are
// both directly assignable.
interface HostLikeMessage {
  role: string
  content: readonly { type: string; text: string }[]
}
const hostLikeMessages: readonly HostLikeMessage[] = [
  { role: 'user', content: [{ type: 'text', text: 'fix the login redirect' }] },
]
export const hostLikeCall = summarizeDeterministically(
  { messages: hostLikeMessages },
  { protectedTools: ['write', 'edit'] as const, protectedFilePatterns: [] as const },
)
export const hostLikeEstimate: number = estimateMessageTokens(hostLikeMessages[0]!)

const constMessages = [
  { role: 'user', content: [{ type: 'text', text: 'fix the login redirect' }] },
] as const
export const constCall = summarizeDeterministically({ messages: constMessages })

// A fresh literal with an extra host field is rejected by the excess-property
// check (TS2353); the same data passed via a variable is accepted.
// @ts-expect-error excess-property check (TS2353): `id` does not exist on DcpSummaryMessage
export const literalHostField = summarizeDeterministically({ messages: [{ role: 'user', id: 'm1', content: [{ type: 'text', text: 'hi' }] }] })
const messageWithHostField = { role: 'user', id: 'm1', content: [{ type: 'text', text: 'hi' }] }
export const variableHostField = summarizeDeterministically({ messages: [messageWithHostField] })

// Invalid calls: each line must fail type checking.
// @ts-expect-error dcp must be an object, not null
export const nullDcp = summarizeDeterministically({ messages }, null)
// @ts-expect-error messages must be an array of message objects, not a string
export const stringMessages = summarizeDeterministically({ messages: 'not-an-array' })
// @ts-expect-error maxSummaryTokens must be a number
export const stringBudget = summarizeDeterministically({ messages }, { maxSummaryTokens: '1024' })
// @ts-expect-error language only accepts 'en' | 'zh'
export const unsupportedLanguage = summarizeDeterministically({ messages }, { language: 'fr' })
