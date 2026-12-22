import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  analyzeSurface,
  pruneSurface,
  PRUNED_DUP_MARKER,
  PRUNED_ERR_SUFFIX,
} from '../lib/pruner.js'
import { DcpEngine } from '../lib/index.js'

const meter = {
  estimateMessage: (msg) => {
    let chars = 0
    for (const block of msg?.content ?? []) {
      if (block.type === 'text') chars += block.text.length
      else if (block.type === 'tool-call') chars += String(block.arguments ?? '').length
    }
    return Math.ceil(chars / 4)
  },
  measure(session) {
    let totalTokens = 0
    for (const seq of session.surface.nodes) {
      const ev = session.eventAt(seq)
      if (ev) totalTokens += meter.estimateMessage(session.deriveEventMessage(ev))
    }
    return { totalTokens, surfaceTokens: totalTokens, nodes: [] }
  },
}

function makeSession(initialEvents) {
  const events = new Map()
  const nodes = []
  const appended = []
  let nextSeq = 1
  for (const ev of initialEvents) {
    const seq = nextSeq++
    events.set(seq, ev)
    nodes.push(seq)
  }
  return {
    appended,
    events,
    surface: { nodes },
    eventAt: (seq) => events.get(seq),
    deriveEventMessage: (ev) => ev.data.message,
    requestHeader: () => ({ config: { provider: 'p', model: 'm', maxTokens: 0 } }),
    append(type, data, meta) {
      const seq = nextSeq++
      const ev = { type, data, meta }
      events.set(seq, ev)
      appended.push({ seq, type, data, meta })
      if (meta?.surfaceOp?.op === 'replace') {
        const idx = nodes.indexOf(meta.surfaceOp.startSeq)
        if (idx !== -1) nodes[idx] = seq
      } else if (meta?.surfaceOp === 'append') {
        nodes.push(seq)
      }
      return { seq }
    },
  }
}

const assistantCall = (id, name, args) => ({
  type: 'assistant/message',
  data: { message: { role: 'assistant', content: [{ type: 'tool-call', id, name, arguments: JSON.stringify(args) }] } },
})

const toolRes = (callId, text, isError = false) => ({
  type: 'tool/result',
  data: { message: { role: 'tool', toolCallId: callId, isError, content: [{ type: 'text', text }] } },
})

const baseDcp = {
  dedup: true,
  purgeErrors: true,
  pruneBeforeCompact: true,
  purgeErrorTurns: 2,
  maxItems: 10,
  maxItemChars: 200,
  language: 'en',
  protectedTools: ['write', 'edit', 'apply_patch'],
  protectedFilePatterns: ['AGENTS.md'],
}

test('pruneSurface prunes older duplicate outputs, keeps latest, and is idempotent', () => {
  const big = 'line content '.repeat(30) // > 240 chars
  const session = makeSession([
    assistantCall('c1', 'fs.read', { path: 'src/a.ts' }),
    toolRes('c1', big),
    assistantCall('c2', 'fs.read', { path: 'src/a.ts' }),
    toolRes('c2', big),
  ])

  const first = pruneSurface(session, baseDcp, meter)
  assert.equal(first.prunedCount, 1)
  assert.equal(first.dupPruned, 1)
  assert.equal(first.errorPruned, 0)
  assert.ok(first.tokensSaved > 0)

  // Verify adjacent compaction/prune + tool/result replace protocol
  assert.equal(session.appended.length, 2)
  assert.equal(session.appended[0].type, 'compaction/prune')
  assert.equal(session.appended[1].type, 'tool/result')
  assert.deepEqual(session.appended[1].meta.surfaceOp, { op: 'replace', startSeq: 2, endSeq: 2 })
  assert.equal(session.appended[1].data.message.content[0].text, PRUNED_DUP_MARKER)
  assert.equal(session.eventAt(4).data.message.content[0].text, big)

  // Idempotent second run
  const second = pruneSurface(session, baseDcp, meter)
  assert.equal(second.prunedCount, 0)
})

test('pruneSurface skips protected tools and protected file patterns', () => {
  const big = 'data '.repeat(80)
  const session = makeSession([
    assistantCall('c1', 'fs.edit', { path: 'src/a.ts' }),
    toolRes('c1', big),
    assistantCall('c2', 'fs.edit', { path: 'src/a.ts' }),
    toolRes('c2', big),
    assistantCall('c3', 'fs.read', { path: 'AGENTS.md' }),
    toolRes('c3', big),
    assistantCall('c4', 'fs.read', { path: 'AGENTS.md' }),
    toolRes('c4', big),
  ])
  const result = pruneSurface(session, baseDcp, meter)
  assert.equal(result.prunedCount, 0)
})

test('pruneSurface prunes stale verbose errors while respecting purgeErrorTurns', () => {
  const verboseErr = `> pkg@1.0.0 test\n${'stack frame detail\n'.repeat(30)}AssertionError: FAILED boom\n`
  const session = makeSession([
    assistantCall('e1', 'bash', { command: 'npm test' }),
    toolRes('e1', verboseErr, true),
    assistantCall('t2', 'fs.read', { path: 'a.ts' }),
    toolRes('t2', 'ok'),
    assistantCall('t3', 'fs.read', { path: 'b.ts' }),
    toolRes('t3', 'ok'),
    assistantCall('e2', 'bash', { command: 'npm run lint' }),
    toolRes('e2', verboseErr, true),
  ])
  const analysis = analyzeSurface(session, baseDcp, meter.estimateMessage)
  assert.equal(analysis.errorCandidates.length, 1, 'only old error (age >= 2) qualifies')

  const result = pruneSurface(session, baseDcp, meter)
  assert.equal(result.errorPruned, 1)
  const replacedText = session.appended[1].data.message.content[0].text
  assert.ok(replacedText.includes('FAILED boom'))
  assert.ok(replacedText.endsWith(PRUNED_ERR_SUFFIX))
})

test('compactIfNeeded pre-prunes and skips full compaction when pressure drops below threshold', async () => {
  const big = 'payload '.repeat(120) // ~960 chars = 240 tokens each
  const session = makeSession([
    assistantCall('c1', 'fs.read', { path: 'src/x.ts' }),
    toolRes('c1', big),
    assistantCall('c2', 'fs.read', { path: 'src/x.ts' }),
    toolRes('c2', big),
  ])
  const ctx = {
    on: () => () => {},
    effect: () => () => {},
    reflect: { provide: () => {} },
    commands: { register: () => () => {} },
    skills: { registerProvider: () => () => {} },
    sessionProjections: { register: () => Promise.resolve({ stateOf: () => undefined }) },
    logger: { info: () => {}, warn: () => {} },
    tokenMeter: meter,
    llm: { resolveModelInfo: async () => ({ context: { contextWindow: 650 }, defaultMaxTokens: 0 }) },
  }
  const engine = new DcpEngine(ctx, { thresholdRatio: 0.7, headroomTokens: 0, maxTokens: 1024, notice: true })
  const res = await engine.compactIfNeeded({ session }, 'pressure', new AbortController().signal)
  assert.equal(res, null, 'dropped below threshold after zero-LLM prune, skipped summarization')
  assert.equal(engine.dcpStats.prunedTools, 1)
  assert.ok(engine.dcpStats.prunedTokens > 0)
  assert.equal(engine.dcpStats.compactions, 0)
})
