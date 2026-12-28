# Summarizer contract

Public contract of `@aiwayds/dsh-dcp/summarizer`: inputs, validation errors, return shape, budget boundary, and the estimator convention. Facts match this repo's source (verified 2026-12-23; sources: `lib/summarizer.js`, `lib/config.js`; type declarations: `types/summarizer.d.ts`).

## Purpose and usage

```js
import { summarizeDeterministically } from '@aiwayds/dsh-dcp/summarizer'

const { summary, provider, model } = summarizeDeterministically(
  { messages },
  { language: 'zh', maxSummaryTokens: 1024 },
)
const text = summary[0].text
```

- Pure, synchronous, deterministic: identical input always yields identical output, with zero model calls.
- Requires no activated dsh-dcp plugin and no Cordis; at runtime the module graph only references the `@deepseek-ai/dsh-compaction/checkpoint` leaf subpath plus local `lib/config.js`, `lib/patterns.js`, and `lib/show-value.js`.
- The same subpath also exports `estimateMessageTokens(message, mode?)` so callers can recompute the default heuristic.

## Inputs

`summarizeDeterministically(input, dcp?, estimateMessageLike?)`

- `input`: `{ messages }`; `messages` must be an array, each element must be an object whose `content` is an array, and each `content` element must be an object (see `DcpSummaryMessage` in `types/summarizer.d.ts` — a loose subset of the host message shape, extra fields ignored; `messages`/`content` are declared readonly arrays so a host `Message[]` is directly assignable). Note: in TypeScript a directly written object literal carrying extra host fields (e.g. `id`) fails the excess-property check with `TS2353`; pass the message via a variable, a function return value, or an interface-typed value instead (a host `Message[]` can be passed directly). A message may omit `source` or pass `source: null`; both are treated as an ordinary message without producer metadata.
- `dcp`: optional, may be partial. Omitted fields take the `DEFAULTS` in `lib/config.js`; the fields the summarizer actually reads:

| Field | Default | Meaning |
|---|---|---|
| `language` | `'en'` | `'en'` or `'zh'` |
| `tokenEstimate` | `'cjk'` | Default estimator mode: `'cjk'` or `'ascii'` |
| `maxSummaryTokens` | `2048` | Summary token budget ceiling (positive integer) |
| `maxItems` | `10` | Max items per section (positive integer) |
| `maxItemChars` | `200` | Max characters per item (positive integer) |
| `dedup` | `true` | Fold repeated tool calls |
| `purgeErrors` | `true` | Collapse older errors |
| `protectedTools` | `['write', 'edit', 'apply_patch']` | Protected tool list |
| `protectedFilePatterns` | `[]` | Protected file glob list |

- Other known dsh-dcp config keys (`pruneBeforeCompact`, `purgeErrorTurns`, `roundInterval`, `notice`, `onModelSwitch`, `modelSwitchMinTokens`, `uiLanguage`) are still validated by the rules shared with the plugin config when present, but the summarizer does not read their values.
- Unknown keys are ignored: neither validated nor copied into the resolved config.
- `estimateMessageLike`: optional token estimator, see below.

## Validation and errors

Every validation failure throws a `TypeError` whose message names the field and the received value (strings are JSON-quoted; other values render via `String`/JSON):

| Condition | Error message |
|---|---|
| `input` not an object (`null`, array, primitive) | `summarizeDeterministically: input must be an object with a messages array (got ...)` |
| `messages` missing or not an array | `summarizeDeterministically: input.messages must be an array (got ...)` |
| `dcp` not an object (`null`, array, primitive) | `summarizeDeterministically: dcp must be an object (got ...)` |
| Invalid `dcp` field such as `maxSummaryTokens` | `DcpConfig: <field> <expectation> (got <value>)`, e.g. `DcpConfig: maxSummaryTokens must be a positive integer (got "2048")` |
| Invalid `language` | `DcpConfig: language must be "en" or "zh" (got "fr")` |
| Invalid `tokenEstimate` | `DcpConfig: tokenEstimate must be "cjk" or "ascii" (got ...)` |
| `estimateMessageLike` not a function | `summarizeDeterministically: estimateMessageLike must be a function (got ...)` |
| `estimateMessageLike` returns a non-number or non-finite value | `summarizeDeterministically: estimateMessageLike must return a finite number (got ...)` |
| `messages[i]` not an object | `summarizeDeterministically: messages[i] must be an object (got ...)` |
| `messages[i].content` not an array | `summarizeDeterministically: messages[i].content must be an array (got ...)` |
| `messages[i].content[j]` not an object | `summarizeDeterministically: messages[i].content[j] must be an object (got ...)` |

Validation order: `input` shape → `dcp` object and fields → `estimateMessageLike` is a function → early return for an empty array → per-element `messages[i]`, `messages[i].content`, and its elements `messages[i].content[j]`. An empty input therefore still validates `dcp` fields and the estimator type, but never invokes the estimator.

## Return shape

```js
{
  summary: [{ type: 'text', text: '<summary text>' }],
  provider: 'dsh-dcp',
  model: 'deterministic-v1',
}
```

`summary` is always a single text block; `provider` / `model` are currently `'dsh-dcp'` and `'deterministic-v1'`.

## Budget

- Region estimate `regionTokens` = the estimator called once per message in `messages`, summed.
- Effective target budget `targetTokens = min(maxSummaryTokens, floor(regionTokens × 0.45))`.
- The output text's estimate does not exceed `targetTokens`, with **one exception**: when the truncation-floor text (up to 40 code points) itself exceeds the budget (e.g. `maxSummaryTokens: 1`, or a region estimate so small that `targetTokens` is tiny). That floor text is still returned.
- Generation path: full summary → progressive degradation attempts (`sectionCap: 3 / itemChars: 80 / dropEmpty`, `sectionCap: 2 / itemChars: 60 / dropEmpty`, fixed-shape terse text), then a code-point binary-search truncation that never goes below `min(text length, 40)` code points.
- The estimate is a CJK/ASCII character heuristic (`cjk`: CJK characters at ~2 chars/token, ASCII at 4; `ascii`: everything at 4 chars/token), **not** the host tokenMeter — callers must leave their own headroom. For example, if a caller wraps the summary into a checkpoint message with leading text and then re-checks frame size, the wrapper's tokens (leading text, markers, …) count too.

## Empty input

`messages: []` returns:

```js
{ summary: [{ type: 'text', text: '' }], provider: 'dsh-dcp', model: 'deterministic-v1' }
```

No error (provided `input`/`dcp`/estimator types are valid); the estimator is not invoked.

Callers should not call this on an empty region: the empty text returned is not a submittable checkpoint (the host requires at least one non-empty text block and the summary must be smaller than the replaced interval). On an empty region the caller should no-op instead of constructing a checkpoint message for it.

## Language

- Chosen by `dcp.language` (`'en'` / `'zh'`); the input language is never auto-detected.
- Section headers are always English: `Primary Request and Intent`, `Key Technical Concepts`, `Files and Code`, `Errors and Fixes`, `Pending Jobs`, `Current Work`, `Next Step`, `Critical Context`.
- `language: 'zh'` switches notice-style strings (`（无）` for empty sections, elision notes, dedup note, context note, terse header, recent-commands label) and additionally enables Chinese error keywords and「待办：」todo markers; the terse fallback's `Request:` / `Files:` / `Errors:` / `Next:` / `Prior:` labels stay English.

## Estimator convention

`estimateMessageLike(message)` is supplied by the caller and wrapped with a check (a non-finite return throws `TypeError`):

- Called once per message in the region; the argument is the caller's message object itself (not cloned).
- When estimating candidate summary text it receives a synthetic message: `{ role: 'user', content: [{ type: 'text', text }], source: { kind: 'user' } }`. Candidate estimates may be invoked multiple times during attempt selection and binary-search truncation.
- Must synchronously return a finite number; Promises are not supported.
- When omitted, the built-in `estimateMessageTokens(message, dcp.tokenEstimate)` is used.

## Promised surface

The minimal promise covers only:

- Public function names and arity: `summarizeDeterministically(input, dcp?, estimateMessageLike?)` and `estimateMessageTokens(message, mode?)`.
- Input shape (`input.messages`, optional/partial `dcp`, optional estimator).
- Return shape (`summary: [{ type: 'text', text }]`, `provider`, `model`).
- The budget boundary: output estimate ≤ `targetTokens`, except for the 40-code-point floor exception itself.

**Not promised**: summary paragraphs, wording, item ordering or counts, or degradation-path details. Promised-surface changes are announced in the CHANGELOG one minor version ahead.

## Behavior changes in 0.18.0 (vs 0.17.x)

- Empty input now returns an empty text `''` instead of the first 40 characters of a generated summary.
- Omitting `protectedTools` now defaults to `['write', 'edit', 'apply_patch']` (previously a library call omitting it behaved like `[]`).
- Invalid input or config throws an explanatory `TypeError` naming the field and value (previously a `NaN` budget or a deep bare error).
- `./summarizer` no longer pulls Cordis into the runtime graph (now the `@deepseek-ai/dsh-compaction/checkpoint` leaf subpath).
- `resolveDcpConfig` exported from `@aiwayds/dsh-dcp/config` now throws `TypeError` on validation failure (previously `Error`); `maxItems`/`maxItemChars`/`maxSummaryTokens` changed from `DcpConfig: <field> (<value>) must be a positive integer` to `DcpConfig: <field> must be a positive integer (got <value>)`, while the other 12 fields keep their rule wording and only append `(got <value>)` (string values are JSON-quoted).
- An `estimateMessageLike` returning a non-number or non-finite value (`NaN`, `Infinity`, a string, …) now throws `TypeError` (previously it silently produced a result).
- A partial `dcp` config now fills omitted fields from `DEFAULTS` (previously missing fields surfaced deep bare errors).
- Messages omitting `source` or passing `source: null` are treated as ordinary messages (previously the checkpoint predicate threw a bare `TypeError`).
- Each `messages[i].content` element must be an object, otherwise an indexed `TypeError` is thrown.
