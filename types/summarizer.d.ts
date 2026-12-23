/**
 * Public type declarations for the `@aiwayds/dsh-dcp/summarizer` subpath.
 *
 * These types describe the stable, host-independent surface of the
 * deterministic summarizer. They intentionally avoid importing host type
 * packages (`@deepseek-ai/dsh-*`) so a consumer can type-check calls without
 * installing the host closure, and they mirror only the message fields the
 * summarizer actually reads.
 */

/** Supported summary output languages. */
export type DcpSummaryLanguage = 'en' | 'zh'

/** Supported built-in token-estimation modes. */
export type DcpTokenEstimate = 'cjk' | 'ascii'

/**
 * One content block of a message-shaped object, as read by the summarizer.
 *
 * The summary only inspects `text` blocks (role `'assistant'`, `'tool'`, and
 * user-role messages) and `tool-call` blocks (`id`, `name`, `arguments`).
 */
export interface DcpSummaryContentBlock {
  /** Block discriminator, e.g. `'text'` or `'tool-call'`. */
  type: string
  /** Text payload of a `'text'` block. */
  text?: string
  /** Tool-call id of a `'tool-call'` block. */
  id?: string
  /** Tool name of a `'tool-call'` block. */
  name?: string
  /** JSON-encoded arguments string of a `'tool-call'` block. */
  arguments?: string
}

/**
 * Producer metadata attached to a message, as read by the summarizer. A
 * message may omit `source` or pass `source: null`; both are treated as a
 * message without producer metadata.
 *
 * `kind` separates user text, prior checkpoints, injected context and dsh-dcp
 * notices; `form` / `summary` / `callId` are consulted for notice rows,
 * snapshot context, and tool-error attribution respectively.
 */
export interface DcpMessageSource {
  kind?: string
  form?: string
  summary?: string
  callId?: string
}

/**
 * Loose subset of the host message shape that the summarizer reads.
 *
 * This is not the host's `Message` type: extra host fields are allowed and
 * ignored, and `content` is `readonly` so a host `Message` (whose `content`
 * is a readonly array and whose type is an interface without an index
 * signature) is directly assignable. `content` must be an array at runtime
 * (the summarizer throws `TypeError` naming `messages[i].content` otherwise).
 */
export interface DcpSummaryMessage {
  /** Message role (`'user'`, `'assistant'`, `'tool'`, or other). */
  role?: string
  /** Content blocks; only `'text'` and `'tool-call'` blocks are inspected. */
  content: readonly DcpSummaryContentBlock[]
  /** Optional producer metadata (source kind/form/summary/callId); `null` is treated like omission. */
  source?: DcpMessageSource | null
  /** True when a role-`'tool'` result is a tool error. */
  isError?: boolean
  /** Tool-call id linking a role-`'tool'` result to its call. */
  toolCallId?: string
}

/** Input object accepted by {@link summarizeDeterministically}. */
export interface DcpSummaryInput {
  /** Replayed region messages in surface order. */
  messages: readonly DcpSummaryMessage[]
}

/**
 * Partial dsh-dcp config accepted by {@link summarizeDeterministically}.
 *
 * Every field is optional; omitted fields take the package defaults from
 * `lib/config.js` (`DEFAULTS`). Only the fields the summarizer reads are
 * typed here. Other known dsh-dcp config keys present on the object are still
 * validated by the shared config validator, and unknown keys are ignored.
 */
export interface DcpSummaryOptions {
  /** Output language; section headers stay English either way. Default `'en'`. */
  language?: DcpSummaryLanguage
  /** Built-in estimator mode used when no custom estimator is passed. Default `'cjk'`. */
  tokenEstimate?: DcpTokenEstimate
  /** Summary token budget ceiling (positive integer). Default `2048`. */
  maxSummaryTokens?: number
  /** Max items per section (positive integer). Default `10`. */
  maxItems?: number
  /** Max characters per item (positive integer). Default `200`. */
  maxItemChars?: number
  /** Fold repeated identical tool calls into a dedup note. Default `true`. */
  dedup?: boolean
  /** Collapse older errors into an elision note. Default `true`. */
  purgeErrors?: boolean
  /** Tool names/patterns shielded from dedup folding. Default `['write', 'edit', 'apply_patch']`. */
  protectedTools?: readonly string[]
  /** File glob patterns shielded from pruning and sorted first. Default `[]`. */
  protectedFilePatterns?: readonly string[]
  [key: string]: unknown
}

/**
 * Return shape of {@link summarizeDeterministically}: a single text block plus
 * the producer identity. `provider` is currently `'dsh-dcp'` and `model` is
 * currently `'deterministic-v1'`.
 */
export interface DcpSummaryResult {
  summary: { type: 'text'; text: string }[]
  provider: string
  model: string
}

/**
 * Deterministically summarize one compaction region under a token budget.
 *
 * Pure and synchronous: zero model calls, stable output for identical input,
 * and no dependency on the dsh-dcp plugin being activated. Validates the call
 * shape and config and throws a descriptive `TypeError` naming the field and
 * received value. Omitted `dcp` fields take defaults; unknown keys are
 * ignored. The optional `estimateMessageLike` receives each region message
 * object and synthetic `{ role: 'user', content: [{ type: 'text', text }],
 * source: { kind: 'user' } }` messages for candidate summaries, and must
 * return a finite number.
 */
export function summarizeDeterministically(
  input: DcpSummaryInput,
  dcp?: Partial<DcpSummaryOptions>,
  estimateMessageLike?: (message: DcpSummaryMessage) => number,
): DcpSummaryResult

/**
 * Built-in heuristic token estimate for one message-shaped object.
 *
 * Sums `'text'` block text and `'tool-call'` arguments, joined with newlines.
 * `mode` defaults to `'cjk'` (CJK characters priced at ~2 chars/token, ASCII
 * at 4); `'ascii'` prices every character at 4 chars/token. This is a
 * character heuristic, not the host token meter.
 */
export function estimateMessageTokens(message: DcpSummaryMessage, mode?: DcpTokenEstimate): number
