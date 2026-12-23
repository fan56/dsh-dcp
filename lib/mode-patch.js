/**
 * Pure text rewrite for the `mode` setting inside a dsh patch file.
 *
 * The host refuses `settings.mutate` for plugins mounted through a patch, so
 * the mode change is written directly into the `config:` block of our entry
 * inside the patch file's `- insert:` list. This module does no IO: it takes
 * the file text and returns the rewritten text (or reports that the entry is
 * absent / cannot be rewritten safely). Everything outside our entry's
 * `config:` block is preserved byte-for-byte, including comments, quoting and
 * line endings.
 *
 * @module dsh-dcp/mode-patch
 */

/** Default entry id used by the setup-written mount block. */
export const DEFAULT_ENTRY_ID = 'dsh-dcp'

/**
 * @typedef {{ action: 'absent' }} ModePatchAbsent
 * @typedef {{ action: 'unwritable', reason: string }} ModePatchUnwritable
 * @typedef {{ action: 'unchanged', text: string }} ModePatchUnchanged
 * @typedef {{ action: 'update', text: string }} ModePatchUpdate
 * @typedef {ModePatchAbsent | ModePatchUnwritable | ModePatchUnchanged | ModePatchUpdate} ModePatchPlan
 */

/** @param {string[]} lines @param {number} index */
function hasCR(lines, index) {
  return index >= 0 && index < lines.length && lines[index].endsWith('\r')
}

/** @param {string[]} lines */
function detectCR(lines) {
  let crlf = 0
  let lf = 0
  for (const line of lines) {
    if (line.endsWith('\r')) crlf += 1
    else if (line.includes('\n')) lf += 1
  }
  return crlf > lf
}

/** Strip one trailing carriage return, keeping the rest of the line byte-exact. */
function withoutCR(line) {
  return line.endsWith('\r') ? line.slice(0, -1) : line
}

/** @param {string} text */
function splitLines(text) {
  return text.split('\n')
}

function indentOf(content) {
  const m = /^ */.exec(content)
  return m ? m[0].length : 0
}

function isBlank(content) {
  return content.trim() === ''
}

function isComment(content) {
  return content.trimStart().startsWith('#')
}

/** Whether the body (after `-`) starts a flow value or is empty. */
function parseListHead(content, dashIndent) {
  const afterDash = content.slice(dashIndent + 1)
  const m = /^( *)(.*)$/.exec(afterDash)
  const spaces = m ? m[1].length : 0
  const rest = m ? m[2] : ''
  return { keyCol: dashIndent + 1 + spaces, rest }
}

/**
 * Parse a block mapping line (`key: value`), allowing single/double quoted
 * keys. Returns the key and the absolute index of the colon, or null.
 *
 * @param {string} content
 * @returns {{ indent: number, key: string, colonIndex: number } | null}
 */
function parseMappingLine(content) {
  const indent = indentOf(content)
  const body = content.slice(indent)
  if (body === '' || body.startsWith('#') || body.startsWith('- ') || body === '-') return null
  let key
  let afterKey
  if (body[0] === "'") {
    let i = 1
    let value = ''
    let closed = false
    while (i < body.length) {
      if (body[i] === "'") {
        if (body[i + 1] === "'") { value += "'"; i += 2; continue }
        i += 1
        closed = true
        break
      }
      value += body[i]
      i += 1
    }
    if (!closed) return null
    key = value
    afterKey = i
  } else if (body[0] === '"') {
    let i = 1
    let value = ''
    let closed = false
    while (i < body.length) {
      if (body[i] === '\\' && i + 1 < body.length) {
        const next = body[i + 1]
        if (next === '"' || next === '\\') value += next
        else value += `\\${next}`
        i += 2
        continue
      }
      if (body[i] === '"') { i += 1; closed = true; break }
      value += body[i]
      i += 1
    }
    if (!closed) return null
    key = value
    afterKey = i
  } else {
    const m = /^([^\s:#{}\[\],&*!|>'"%@`]+)[ \t]*:/.exec(body)
    if (!m) return null
    key = m[1]
    afterKey = m[0].length - 1
  }
  while (afterKey < body.length && (body[afterKey] === ' ' || body[afterKey] === '\t')) afterKey += 1
  if (body[afterKey] !== ':') return null
  return { indent, key, colonIndex: indent + afterKey }
}

/**
 * Analyze the scalar text after a mapping colon (without CR). Comments are
 * only recognized after whitespace (or at the start), as YAML specifies.
 *
 * @param {string} raw
 */
function analyzeScalar(raw) {
  // YAML requires whitespace (or end of line) after a mapping colon: a value
  // like `mode:auto` is not a mapping key/value pair at all.
  if (raw !== '' && raw[0] !== ' ' && raw[0] !== '\t') {
    return { kind: /** @type {const} */ ('invalid'), leading: '', body: raw }
  }
  const leadMatch = /^[ \t]*/.exec(raw)
  const leading = leadMatch ? leadMatch[0] : ''
  const body = raw.slice(leading.length)
  if (body === '' || body.startsWith('#')) {
    return { kind: /** @type {const} */ ('empty'), leading, body }
  }
  const quote = body[0]
  if (quote === "'" || quote === '"') {
    let i = 1
    let value = ''
    let closed = false
    while (i < body.length) {
      const ch = body[i]
      if (quote === "'") {
        if (ch === "'") {
          if (body[i + 1] === "'") { value += "'"; i += 2; continue }
          i += 1
          closed = true
          break
        }
        value += ch
        i += 1
      } else {
        if (ch === '\\' && i + 1 < body.length) {
          const next = body[i + 1]
          if (next === '"' || next === '\\') value += next
          else value += `\\${next}`
          i += 2
          continue
        }
        if (ch === '"') { i += 1; closed = true; break }
        value += ch
        i += 1
      }
    }
    if (!closed) return { kind: /** @type {const} */ ('invalid'), leading, body }
    const after = body.slice(i)
    if (!/^[ \t]*(?:#.*)?$/.test(after)) return { kind: /** @type {const} */ ('invalid'), leading, body }
    return { kind: /** @type {const} */ ('quoted'), quote, value, leading, body, after, afterLength: after.length }
  }
  const m = /^(\S+)([ \t]*(?:#.*)?)$/.exec(body)
  if (!m) return { kind: /** @type {const} */ ('invalid'), leading, body }
  const token = m[1]
  if ('{[|>&*!%@`'.includes(token[0])) {
    return { kind: /** @type {const} */ ('invalid'), leading, body }
  }
  return { kind: /** @type {const} */ ('plain'), value: token, leading, body, tail: m[2] }
}

/**
 * @param {{ action: 'absent' } | { action: 'unwritable', reason: string }} result
 */
function failed(result) {
  return result
}

/** Strip a leading BOM from the first line for analysis, preserving the raw line. */
function analysisContent(content, index) {
  return index === 0 && content.startsWith('\uFEFF') ? content.slice(1) : content
}

/**
 * Parse the mapping key on a sequence-item line (`- key: value`), tolerating
 * extra whitespace after the dash and quoted keys. Returns the key and the
 * raw text after the colon, or null when the line is not a mapping item.
 *
 * @param {string} content
 * @param {number} dashIndent
 * @returns {{ key: string, valuePart: string } | null}
 */
function parseDashMappingHead(content, dashIndent) {
  const trimmed = content.slice(dashIndent)
  if (!trimmed.startsWith('-')) return null
  let i = 1
  if (i >= trimmed.length) return null
  if (trimmed[i] !== ' ' && trimmed[i] !== '\t') return null
  while (i < trimmed.length && (trimmed[i] === ' ' || trimmed[i] === '\t')) i += 1
  if (i >= trimmed.length) return null
  let key
  if (trimmed[i] === "'" || trimmed[i] === '"') {
    const quote = trimmed[i]
    i += 1
    let value = ''
    let closed = false
    while (i < trimmed.length) {
      const ch = trimmed[i]
      if (quote === "'") {
        if (ch === "'") {
          if (trimmed[i + 1] === "'") { value += "'"; i += 2; continue }
          i += 1
          closed = true
          break
        }
        value += ch
        i += 1
      } else {
        if (ch === '\\' && i + 1 < trimmed.length) {
          const next = trimmed[i + 1]
          if (next === '"' || next === '\\') value += next
          else value += `\\${next}`
          i += 2
          continue
        }
        if (ch === '"') { i += 1; closed = true; break }
        value += ch
        i += 1
      }
    }
    if (!closed) return null
    key = value
    while (i < trimmed.length && (trimmed[i] === ' ' || trimmed[i] === '\t')) i += 1
    if (trimmed[i] !== ':') return null
    i += 1
  } else {
    const m = /^([^\s:#{}\[\],&*!|>'"%@`]+)[ \t]*:/.exec(trimmed.slice(i))
    if (!m) return null
    key = m[1]
    i += m[0].length
  }
  return { key, valuePart: trimmed.slice(i) }
}

/**
 * Locate every `- insert:` block at the patch file's root indentation.
 *
 * @param {string[]} lines - raw lines (with optional trailing CR)
 * @returns {Array<{ start: number, end: number, dashIndent: number, flow: boolean }>}
 */
function findInsertBlocks(lines) {
  let baseline = null
  for (let i = 0; i < lines.length; i += 1) {
    const content = analysisContent(withoutCR(lines[i]), i)
    if (isBlank(content) || isComment(content)) continue
    const indent = indentOf(content)
    if (baseline === null || indent < baseline) baseline = indent
  }
  if (baseline === null) return []
  const blocks = []
  for (let i = 0; i < lines.length; i += 1) {
    const content = analysisContent(withoutCR(lines[i]), i)
    if (isBlank(content) || isComment(content)) continue
    const indent = indentOf(content)
    if (indent !== baseline) continue
    const head = parseDashMappingHead(content, indent)
    if (!head || head.key !== 'insert') continue
    const flow = !/^[ \t]*(?:#.*)?$/.test(head.valuePart)
    let end = i + 1
    if (!flow) {
      while (end < lines.length) {
        const next = withoutCR(lines[end])
        if (isBlank(next) || isComment(next)) { end += 1; continue }
        if (indentOf(next) <= indent) break
        end += 1
      }
    }
    blocks.push({ start: i, end, dashIndent: indent, flow })
    i = end - 1
  }
  return blocks
}

/**
 * Parse one sequence item inside an insert block.
 *
 * @param {string[]} lines
 * @param {number} start - index of the `- ...` line
 * @param {number} end - exclusive end of the block
 * @param {number} childDashIndent
 */
function parseItem(lines, start, end, childDashIndent) {
  const headContent = withoutCR(lines[start])
  const { keyCol, rest } = parseListHead(headContent, childDashIndent)
  /** @type {Array<{ line: number, key: string, colonIndex: number }>} */
  const keys = []
  let keyIndent = keyCol
  let ambiguous = false
  if (rest.startsWith('{') || rest.startsWith('[')) {
    return { id: undefined, keys, ambiguous: true, flow: true, itemStart: start, itemEnd: start, contentEnd: start, keyIndent, childDashIndent }
  }
  if (rest !== '') {
    const synthetic = ' '.repeat(keyCol) + rest
    const parsed = parseMappingLine(synthetic)
    if (!parsed || parsed.indent !== keyCol) ambiguous = true
    else keys.push({ line: start, key: parsed.key, colonIndex: parsed.colonIndex })
  }
  let itemEnd = start + 1
  for (let j = start + 1; j < end; j += 1) {
    const content = withoutCR(lines[j])
    if (isBlank(content) || isComment(content)) { itemEnd = j + 1; continue }
    const indent = indentOf(content)
    if (indent <= childDashIndent) break
    if (rest === '' && keys.length === 0) {
      const parsed = parseMappingLine(content)
      if (!parsed || parsed.indent !== indent) { ambiguous = true; itemEnd = j + 1; break }
      keyIndent = indent
      keys.push({ line: j, key: parsed.key, colonIndex: parsed.colonIndex })
      itemEnd = j + 1
      continue
    }
    if (indent < keyIndent) { ambiguous = true; itemEnd = j + 1; continue }
    if (indent === keyIndent) {
      const parsed = parseMappingLine(content)
      if (!parsed || parsed.indent !== keyIndent) { ambiguous = true; itemEnd = j + 1; continue }
      keys.push({ line: j, key: parsed.key, colonIndex: parsed.colonIndex })
    }
    // Lines indented deeper than keyIndent are nested values of a direct key.
    itemEnd = j + 1
  }
  // Trim trailing blank/comment lines from the item's effective end so a new
  // sibling key is inserted right after the last real content line.
  let contentEnd = itemEnd - 1
  while (contentEnd >= start) {
    const content = withoutCR(lines[contentEnd])
    if (isBlank(content) || isComment(content)) contentEnd -= 1
    else break
  }
  const keyCounts = new Map()
  for (const entry of keys) keyCounts.set(entry.key, (keyCounts.get(entry.key) || 0) + 1)
  for (const count of keyCounts.values()) if (count > 1) ambiguous = true
  const idKey = keys.find((entry) => entry.key === 'id')
  let id
  if (idKey) {
    const content = withoutCR(lines[idKey.line])
    const scalar = analyzeScalar(content.slice(idKey.colonIndex + 1))
    if (scalar.kind === 'quoted' || scalar.kind === 'plain') id = scalar.value
    else ambiguous = true
  }
  return { id, keys, ambiguous, flow: false, itemStart: start, itemEnd, contentEnd, keyIndent, childDashIndent }
}

/**
 * Rewrite the `mode` setting for the entry `id` inside the `- insert:` blocks
 * of a patch file.
 *
 * @param {string} text
 * @param {{ id?: string, mode: 'auto' | 'manual' }} options
 * @returns {ModePatchPlan}
 */
export function rewritePatchMode(text, options) {
  const id = options.id ?? DEFAULT_ENTRY_ID
  const mode = options.mode
  if (mode !== 'auto' && mode !== 'manual') {
    throw new TypeError(`rewritePatchMode: mode must be "auto" or "manual" (got ${String(mode)})`)
  }
  if (typeof text !== 'string' || typeof id !== 'string' || id === '') {
    return failed({ action: 'unwritable', reason: 'invalid input' })
  }
  const lines = splitLines(text)
  const blocks = findInsertBlocks(lines)
  /** @type {Array<ReturnType<typeof parseItem>>} */
  const matches = []
  let sawAmbiguousId = false
  let sawFlowInsert = false
  for (const block of blocks) {
    if (block.flow) { sawFlowInsert = true; continue }
    let childDashIndent = null
    let i = block.start + 1
    for (; i < block.end; i += 1) {
      const content = withoutCR(lines[i])
      if (isBlank(content) || isComment(content)) continue
      childDashIndent = indentOf(content)
      break
    }
    if (childDashIndent === null) continue
    while (i < block.end) {
      const content = withoutCR(lines[i])
      if (isBlank(content) || isComment(content)) { i += 1; continue }
      const indent = indentOf(content)
      if (indent !== childDashIndent) {
        // Not a child list item at the block's item level: unusual structure.
        if (indent > block.dashIndent) sawAmbiguousId = true
        i += 1
        continue
      }
      const trimmed = content.slice(indent)
      if (!/^-(?: |$)/.test(trimmed)) { i += 1; continue }
      const item = parseItem(lines, i, block.end, childDashIndent)
      if (item.id === id) matches.push(item)
      if (item.id === undefined && item.ambiguous) {
        const raw = lines.slice(item.itemStart, item.itemEnd).join('\n')
        if (raw.includes(id)) sawAmbiguousId = true
      }
      const next = item.itemEnd > i ? item.itemEnd : i + 1
      i = next
    }
  }
  if (sawFlowInsert) return failed({ action: 'unwritable', reason: 'insert block is written inline (flow style)' })
  if (matches.length === 0) {
    if (sawAmbiguousId) return failed({ action: 'unwritable', reason: 'ambiguous insert block structure' })
    return { action: 'absent' }
  }
  if (matches.length > 1) return failed({ action: 'unwritable', reason: 'entry appears more than once' })
  const item = matches[0]
  if (item.ambiguous) return failed({ action: 'unwritable', reason: 'ambiguous entry structure' })

  const configKey = item.keys.find((entry) => entry.key === 'config')
  if (!configKey) {
    // No config block: append one at the end of the item, following its indent.
    let step = 2
    for (const entry of item.keys) {
      for (let j = entry.line + 1; j < item.itemEnd; j += 1) {
        const content = withoutCR(lines[j])
        if (isBlank(content) || isComment(content)) continue
        const indent = indentOf(content)
        if (indent > item.keyIndent) { step = indent - item.keyIndent; break }
        if (indent === item.keyIndent) break
      }
      if (step !== 2) break
    }
    const eolCR = hasCR(lines, item.contentEnd) ? '\r' : (detectCR(lines) ? '\r' : '')
    const keyLine = ' '.repeat(item.keyIndent) + 'config:' + eolCR
    const modeLine = ' '.repeat(item.keyIndent + step) + 'mode: ' + mode + eolCR
    const next = lines.slice()
    next.splice(item.contentEnd + 1, 0, keyLine, modeLine)
    return { action: 'update', text: next.join('\n') }
  }

  const configContent = withoutCR(lines[configKey.line])
  const configScalar = analyzeScalar(configContent.slice(configKey.colonIndex + 1))
  if (configScalar.kind !== 'empty') {
    return failed({ action: 'unwritable', reason: 'config is written inline (flow style)' })
  }
  const configIndent = item.keyIndent
  let configEnd = configKey.line + 1
  while (configEnd < item.itemEnd) {
    const content = withoutCR(lines[configEnd])
    if (isBlank(content) || isComment(content)) { configEnd += 1; continue }
    if (indentOf(content) <= configIndent) break
    configEnd += 1
  }
  /** @type {Array<{ line: number, indent: number, key: string, colonIndex: number }>} */
  const configKeys = []
  let childIndent = null
  let lastContent = configKey.line
  for (let j = configKey.line + 1; j < configEnd; j += 1) {
    const content = withoutCR(lines[j])
    if (isBlank(content) || isComment(content)) continue
    const indent = indentOf(content)
    lastContent = j
    if (childIndent === null) childIndent = indent
    if (indent < childIndent) return failed({ action: 'unwritable', reason: 'ambiguous config indentation' })
    if (indent === childIndent) {
      const parsed = parseMappingLine(content)
      if (!parsed || parsed.indent !== childIndent) {
        return failed({ action: 'unwritable', reason: 'config is not a block mapping' })
      }
      configKeys.push({ line: j, indent, key: parsed.key, colonIndex: parsed.colonIndex })
    }
  }
  const modeKeys = configKeys.filter((entry) => entry.key === 'mode')
  if (modeKeys.length > 1) return failed({ action: 'unwritable', reason: 'mode key appears more than once' })
  const eolCR = hasCR(lines, configKey.line) ? '\r' : (detectCR(lines) ? '\r' : '')
  if (modeKeys.length === 0) {
    const indent = childIndent === null ? configIndent + 2 : childIndent
    const line = ' '.repeat(indent) + 'mode: ' + mode + eolCR
    const next = lines.slice()
    next.splice(lastContent + 1, 0, line)
    return { action: 'update', text: next.join('\n') }
  }
  const modeKey = modeKeys[0]
  // A `mode:` key with nested children (mapping/sequence) is not a scalar.
  for (let j = modeKey.line + 1; j < configEnd; j += 1) {
    const content = withoutCR(lines[j])
    if (isBlank(content) || isComment(content)) continue
    if (indentOf(content) > (childIndent ?? modeKey.indent)) {
      return failed({ action: 'unwritable', reason: 'mode has nested content' })
    }
    break
  }
  const modeContent = withoutCR(lines[modeKey.line])
  const scalar = analyzeScalar(modeContent.slice(modeKey.colonIndex + 1))
  if (scalar.kind === 'invalid') return failed({ action: 'unwritable', reason: 'ambiguous mode value' })
  if ((scalar.kind === 'quoted' || scalar.kind === 'plain') && scalar.value === mode) {
    return { action: 'unchanged', text }
  }
  const prefix = modeContent.slice(0, modeKey.colonIndex + 1)
  let nextContent
  if (scalar.kind === 'quoted') {
    nextContent = `${prefix}${scalar.leading}${scalar.quote}${mode}${scalar.quote}${scalar.after}`
  } else if (scalar.kind === 'plain') {
    nextContent = `${prefix}${scalar.leading}${mode}${scalar.tail}`
  } else {
    const spacing = scalar.leading || ' '
    nextContent = scalar.body.startsWith('#')
      ? `${prefix}${spacing}${mode} ${scalar.body}`
      : `${prefix}${spacing}${mode}`
  }
  const next = lines.slice()
  next[modeKey.line] = nextContent + (hasCR(lines, modeKey.line) ? '\r' : '')
  return { action: 'update', text: next.join('\n') }
}
