/**
 * Zero-LLM, replay-safe pre-compaction surface pruner for dsh-dcp.
 *
 * Prunes two kinds of wasted context directly on the session surface using
 * the exact same `compaction/prune` + `tool/result` replace protocol as
 * `@deepseek-ai/dsh-compaction-tool-result-pruner`:
 *
 * 1. **Duplicate tool outputs** — when an identical non-error, non-protected
 *    tool call ran multiple times, older outputs are replaced with a compact
 *    placeholder while the latest output remains verbatim.
 * 2. **Stale verbose error outputs** — when a non-protected errored tool
 *    result is at least `purgeErrorTurns` assistant turns old and exceeds
 *    `MIN_ERROR_PRUNABLE_CHARS`, the verbose body is replaced with its most
 *    informative error line plus a short marker.
 *
 * Every replacement is strictly smaller than the original and keeps non-text
 * blocks intact. The underlying session log remains append-only and intact.
 *
 * @module dsh-dcp/pruner
 */

import { freezeMessage } from '@deepseek-ai/dsh-llm'
import { createToolSignature, getFilePathsFromParameters, isToolProtected } from './patterns.js'
import { clip, extractErrorLine } from './summarizer.js'

/** Replacement marker for superseded duplicate tool-result text blocks. */
export const PRUNED_DUP_MARKER = '[dsh-dcp: duplicate tool output pruned — superseded by a newer identical call]'
/** Suffix appended to the retained error line when a stale error body is pruned. */
export const PRUNED_ERR_SUFFIX = '\n[dsh-dcp: verbose stale error output pruned]'
/** Minimum text char length before a duplicate tool output is worth replacing. */
export const MIN_PRUNABLE_CHARS = 240
/** Minimum text char length before a stale error output is worth replacing. */
export const MIN_ERROR_PRUNABLE_CHARS = 400

/** Freeze a replacement message, falling back cleanly for minimal mock hosts. */
function safeFreezeMessage(message) {
  return typeof freezeMessage === 'function' ? freezeMessage(message) : Object.freeze(message)
}

/** Collect all text content and its total length for one message. */
function textInfoOf(message) {
  let text = ''
  let chars = 0
  let first = true
  for (const block of message?.content ?? []) {
    if (block?.type !== 'text' || typeof block.text !== 'string') continue
    chars += block.text.length
    text += first ? block.text : `\n${block.text}`
    first = false
  }
  return { text, chars }
}

/** True when a tool result already carries a dsh-dcp prune marker. */
function isAlreadyPruned(text) {
  return text.includes(PRUNED_DUP_MARKER) || text.includes(PRUNED_ERR_SUFFIX)
}

/** Build replacement content blocks for one duplicate tool result. */
function buildDuplicateContent(originalContent) {
  const nonText = (originalContent ?? []).filter((block) => block?.type !== 'text')
  return [{ type: 'text', text: PRUNED_DUP_MARKER }, ...nonText]
}

/** Build replacement content blocks for one stale verbose error result. */
function buildErrorContent(originalContent, text, language, maxItemChars) {
  const nonText = (originalContent ?? []).filter((block) => block?.type !== 'text')
  const line = clip(extractErrorLine(text, language), Math.min(maxItemChars ?? 200, 240))
  return [{ type: 'text', text: `${line}${PRUNED_ERR_SUFFIX}` }, ...nonText]
}

/**
 * Inspect the live session surface and identify prunable duplicate / stale
 * error tool results plus per-role token breakdown. Reused by both
 * {@link pruneSurface} and `/dcp context`.
 *
 * @param {any} session - dsh session with `.surface.nodes`, `.eventAt(seq)`, `.deriveEventMessage(event)`.
 * @param {Record<string, any>} dcp - resolved dcp config.
 * @param {(message: any) => number} estimateMessage - token estimator.
 */
export function analyzeSurface(session, dcp, estimateMessage) {
  const nodes = session?.surface?.nodes ? [...session.surface.nodes] : []
  const roleCounts = { user: 0, assistant: 0, tool: 0 }
  const roleTokens = { user: 0, assistant: 0, tool: 0 }
  let totalTokens = 0
  let totalAssistantTurns = 0

  /** @type {Map<string, {name: string, parsed: any, rawArgs: string, signature: string, assistantTurn: number, filePaths: string[]}>} */
  const callsById = new Map()
  /** @type {Array<{seq: any, event: any, message: any, callId: string|undefined, call: any, text: string, textChars: number, isError: boolean, assistantTurn: number, tokens: number}>} */
  const toolCandidates = []

  for (const seq of nodes) {
    const event = typeof session.eventAt === 'function' ? session.eventAt(seq) : undefined
    if (event === undefined || event === null) continue
    const message = typeof session.deriveEventMessage === 'function'
      ? session.deriveEventMessage(event)
      : event.data?.message
    if (message === undefined || message === null) continue

    const tokens = Number(estimateMessage(message)) || 0
    totalTokens += tokens

    if (event.type === 'user/message' || message.role === 'user') {
      roleCounts.user += 1
      roleTokens.user += tokens
      continue
    }

    if (event.type === 'assistant/message' || message.role === 'assistant') {
      totalAssistantTurns += 1
      roleCounts.assistant += 1
      roleTokens.assistant += tokens
      for (const block of message.content ?? []) {
        if (block?.type !== 'tool-call') continue
        let parsed
        try {
          parsed = typeof block.arguments === 'string' ? JSON.parse(block.arguments) : block.arguments
        } catch {
          parsed = undefined
        }
        const rawArgs = typeof block.arguments === 'string' ? block.arguments : ''
        const filePaths = getFilePathsFromParameters(block.name, parsed)
        const signature = createToolSignature(block.name, parsed, rawArgs)
        callsById.set(block.id, {
          name: block.name,
          parsed,
          rawArgs,
          signature,
          assistantTurn: totalAssistantTurns,
          filePaths,
        })
      }
      continue
    }

    if (event.type === 'tool/result' || message.role === 'tool') {
      roleCounts.tool += 1
      roleTokens.tool += tokens
      const { text, chars } = textInfoOf(message)
      if (isAlreadyPruned(text)) continue
      const callId = message.toolCallId ?? message.source?.callId ?? event.data?.message?.source?.callId
      const call = callId !== undefined ? callsById.get(callId) : undefined
      toolCandidates.push({
        seq,
        event,
        message,
        callId,
        call,
        text,
        textChars: chars,
        isError: message.isError === true,
        assistantTurn: call?.assistantTurn ?? totalAssistantTurns,
        tokens,
      })
    }
  }

  const protectedTools = dcp?.protectedTools ?? []
  const protectedFilePatterns = dcp?.protectedFilePatterns ?? []
  const purgeErrorTurns = typeof dcp?.purgeErrorTurns === 'number' ? dcp.purgeErrorTurns : 4

  /** @type {Array<{kind: 'dup', candidate: any, replacementContent: any[], beforeTokens: number, afterTokens: number}>} */
  const dupCandidates = []
  const dupSeqs = new Set()

  if (dcp?.dedup !== false) {
    /** @type {Map<string, any[]>} */
    const groups = new Map()
    for (const candidate of toolCandidates) {
      if (candidate.isError) continue
      if (candidate.call === undefined) continue
      if (isToolProtected(candidate.call.name, candidate.call.parsed, protectedTools, protectedFilePatterns)) continue
      const bucket = groups.get(candidate.call.signature) ?? []
      bucket.push(candidate)
      groups.set(candidate.call.signature, bucket)
    }
    for (const bucket of groups.values()) {
      if (bucket.length < 2) continue
      // Keep only the last (most recent) output; older ones above MIN_PRUNABLE_CHARS are prunable.
      for (const candidate of bucket.slice(0, -1)) {
        if (candidate.textChars < MIN_PRUNABLE_CHARS) continue
        const replacementContent = buildDuplicateContent(candidate.message.content)
        const replacement = { ...candidate.message, content: replacementContent }
        const afterTokens = Number(estimateMessage(replacement)) || 0
        if (afterTokens >= candidate.tokens) continue
        dupSeqs.add(candidate.seq)
        dupCandidates.push({
          kind: 'dup',
          candidate,
          replacementContent,
          beforeTokens: candidate.tokens,
          afterTokens,
        })
      }
    }
  }

  /** @type {Array<{kind: 'error', candidate: any, replacementContent: any[], beforeTokens: number, afterTokens: number}>} */
  const errorCandidates = []
  if (dcp?.purgeErrors !== false) {
    for (const candidate of toolCandidates) {
      if (!candidate.isError) continue
      if (dupSeqs.has(candidate.seq)) continue
      if (candidate.call !== undefined && isToolProtected(candidate.call.name, candidate.call.parsed, protectedTools, protectedFilePatterns)) {
        continue
      }
      const age = totalAssistantTurns - candidate.assistantTurn
      if (age < purgeErrorTurns) continue
      if (candidate.textChars < MIN_ERROR_PRUNABLE_CHARS) continue
      const replacementContent = buildErrorContent(candidate.message.content, candidate.text, dcp?.language ?? 'en', dcp?.maxItemChars ?? 200)
      const replacement = { ...candidate.message, content: replacementContent }
      const afterTokens = Number(estimateMessage(replacement)) || 0
      if (afterTokens >= candidate.tokens) continue
      errorCandidates.push({
        kind: 'error',
        candidate,
        replacementContent,
        beforeTokens: candidate.tokens,
        afterTokens,
      })
    }
  }

  const dupReclaimableTokens = dupCandidates.reduce((sum, item) => sum + (item.beforeTokens - item.afterTokens), 0)
  const errorReclaimableTokens = errorCandidates.reduce((sum, item) => sum + (item.beforeTokens - item.afterTokens), 0)

  return {
    totalNodes: nodes.length,
    totalTokens,
    totalAssistantTurns,
    roleCounts,
    roleTokens,
    dupCandidates,
    errorCandidates,
    dupReclaimableTokens,
    errorReclaimableTokens,
  }
}

/**
 * Commit replay-safe duplicate and stale-error tool-result prunes on `session`.
 * Each replacement emits a `compaction/prune` shadow-price event immediately
 * followed by a `tool/result` surface replacement.
 *
 * @param {any} session
 * @param {Record<string, any>} dcp
 * @param {{ estimateMessage: (message: any) => number }} tokenMeter
 * @returns {{ prunedCount: number, dupPruned: number, errorPruned: number, tokensSaved: number }}
 */
export function pruneSurface(session, dcp, tokenMeter) {
  const estimateMessage = (message) => tokenMeter.estimateMessage(message)
  const analysis = analyzeSurface(session, dcp, estimateMessage)
  const actions = [...analysis.dupCandidates, ...analysis.errorCandidates]
  if (actions.length === 0) {
    return { prunedCount: 0, dupPruned: 0, errorPruned: 0, tokensSaved: 0 }
  }

  const orderBySeq = new Map()
  const surfaceNodes = session?.surface?.nodes ? [...session.surface.nodes] : []
  surfaceNodes.forEach((seq, index) => orderBySeq.set(seq, index))
  actions.sort((a, b) => (orderBySeq.get(a.candidate.seq) ?? 0) - (orderBySeq.get(b.candidate.seq) ?? 0))

  let prunedCount = 0
  let dupPruned = 0
  let errorPruned = 0
  let tokensSaved = 0

  for (const action of actions) {
    const { candidate, replacementContent, beforeTokens, afterTokens } = action
    if (afterTokens >= beforeTokens) continue
    const message = safeFreezeMessage({
      ...candidate.message,
      content: replacementContent,
    })
    session.append('compaction/prune', {
      shadowedRange: { start: candidate.seq, end: candidate.seq },
      shadowedSeqs: [candidate.seq],
      shadowedTokenCount: beforeTokens,
    })
    session.append('tool/result', {
      ...candidate.event.data,
      message,
    }, {
      surfaceOp: { op: 'replace', startSeq: candidate.seq, endSeq: candidate.seq },
      sourceEventSeqs: [candidate.seq],
    })
    prunedCount += 1
    if (action.kind === 'dup') dupPruned += 1
    else errorPruned += 1
    tokensSaved += beforeTokens - afterTokens
  }

  return { prunedCount, dupPruned, errorPruned, tokensSaved }
}
