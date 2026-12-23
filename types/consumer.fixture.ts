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

// Invalid calls: each line must fail type checking.
// @ts-expect-error dcp must be an object, not null
export const nullDcp = summarizeDeterministically({ messages }, null)
// @ts-expect-error messages must be an array of message objects, not a string
export const stringMessages = summarizeDeterministically({ messages: 'not-an-array' })
// @ts-expect-error maxSummaryTokens must be a number
export const stringBudget = summarizeDeterministically({ messages }, { maxSummaryTokens: '1024' })
// @ts-expect-error language only accepts 'en' | 'zh'
export const unsupportedLanguage = summarizeDeterministically({ messages }, { language: 'fr' })
