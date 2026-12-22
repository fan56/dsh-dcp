/**
 * Glob matching, protection checks, multi-tool file path extraction, and
 * canonical tool-call signatures for dsh-dcp.
 *
 * Ideas adapted from Opencode-DCP/opencode-dynamic-context-pruning
 * (`lib/protected-patterns.ts` and `lib/strategies/deduplication.ts`),
 * preserving dsh-dcp's existing substring semantics for plain tool names
 * (so `['write', 'edit', 'apply_patch']` still matches `fs.edit`).
 *
 * @module dsh-dcp/patterns
 */

/** Standard arg keys naming a single filesystem path (highest priority). */
const PRIMARY_PATH_KEYS = ['file_path', 'filePath', 'absolute_path', 'notebook_path', 'path']
/** Fallback arg keys naming a search root or glob pattern. */
const FALLBACK_PATH_KEYS = ['glob', 'pattern']
/** Glob metacharacters that switch a tool-name pattern into glob mode. */
const GLOB_CHARS = /[*?]/

/** Normalize Windows path separators to POSIX forward slashes. */
function normalizePath(input) {
  return String(input).replaceAll('\\', '/')
}

/** Escape one regex metacharacter. */
function escapeRegExpChar(ch) {
  return /[\\.^$+{}()|[\]]/.test(ch) ? `\\${ch}` : ch
}

/**
 * Match a path or tool name against a glob pattern (`**` + `/`, `**`, `*`, `?`).
 * Windows backslashes in both input and pattern are normalized to `/`.
 *
 * @param {string} inputPath - candidate path or name.
 * @param {string} pattern - glob pattern.
 * @returns {boolean}
 */
export function matchesGlob(inputPath, pattern) {
  if (!pattern) return false

  const input = normalizePath(inputPath)
  const pat = normalizePath(pattern)

  let regex = '^'
  for (let i = 0; i < pat.length; i += 1) {
    const ch = pat[i]
    if (ch === '*') {
      const next = pat[i + 1]
      if (next === '*') {
        const after = pat[i + 2]
        if (after === '/') {
          regex += '(?:.*/)?'
          i += 2
          continue
        }
        regex += '.*'
        i += 1
        continue
      }
      regex += '[^/]*'
      continue
    }
    if (ch === '?') {
      regex += '[^/]'
      continue
    }
    if (ch === '/') {
      regex += '/'
      continue
    }
    regex += escapeRegExpChar(ch)
  }
  regex += '$'

  return new RegExp(regex).test(input)
}

/**
 * Check whether a tool name is protected by `protectedTools`.
 * Patterns containing `*` or `?` match as globs; plain patterns keep
 * dsh-dcp's substring semantics (`toolName === p || toolName.includes(p)`).
 *
 * @param {string} toolName
 * @param {readonly string[]} [patterns]
 * @returns {boolean}
 */
export function isToolNameProtected(toolName, patterns = []) {
  if (!toolName || !Array.isArray(patterns) || patterns.length === 0) return false
  for (const pattern of patterns) {
    if (typeof pattern !== 'string' || pattern.length === 0) continue
    if (GLOB_CHARS.test(pattern)) {
      if (matchesGlob(toolName, pattern)) return true
    } else if (toolName === pattern || toolName.includes(pattern)) {
      return true
    }
  }
  return false
}

/**
 * Extract unique non-empty file paths from parsed tool-call arguments.
 * Covers `apply_patch` / `patch` (embedded `*** Add/Delete/Update File:` and
 * unified diff `+++ b/` headers), `multiedit` (top-level + nested `edits[]`),
 * standard single-path keys, and (only when nothing else matched) `glob` /
 * `pattern`.
 *
 * @param {string} toolName
 * @param {unknown} parsed
 * @returns {string[]}
 */
export function getFilePathsFromParameters(toolName, parsed) {
  if (typeof parsed !== 'object' || parsed === null) return []
  const params = /** @type {Record<string, any>} */ (parsed)
  const paths = []
  const lowerTool = String(toolName ?? '').toLowerCase()

  // 1. apply_patch / patch embedded headers (OpenAI patch & unified diff)
  if (lowerTool === 'apply_patch' || lowerTool === 'patch' || lowerTool.endsWith('.apply_patch')) {
    for (const field of ['patchText', 'patch', 'input']) {
      const text = params[field]
      if (typeof text !== 'string' || text.length === 0) continue
      const opRegex = /\*\*\* (?:Add|Delete|Update) File:\s*([^\n\r]+)/g
      let match
      while ((match = opRegex.exec(text)) !== null) {
        const p = match[1].trim()
        if (p.length > 0) paths.push(p)
      }
      const diffRegex = /^\+\+\+ b\/([^\n\r]+)/gm
      while ((match = diffRegex.exec(text)) !== null) {
        const p = match[1].trim()
        if (p.length > 0 && p !== '/dev/null') paths.push(p)
      }
    }
  }

  // 2. multiedit top-level path and nested edits array
  if (lowerTool.includes('multiedit') && Array.isArray(params.edits)) {
    for (const key of PRIMARY_PATH_KEYS) {
      if (typeof params[key] === 'string' && params[key].length > 0) {
        paths.push(params[key])
        break
      }
    }
    for (const edit of params.edits) {
      if (typeof edit !== 'object' || edit === null) continue
      for (const key of PRIMARY_PATH_KEYS) {
        if (typeof edit[key] === 'string' && edit[key].length > 0) {
          paths.push(edit[key])
          break
        }
      }
    }
  }

  // 3. Standard single-path keys
  for (const key of PRIMARY_PATH_KEYS) {
    const value = params[key]
    if (typeof value === 'string' && value.length > 0) {
      paths.push(value)
      break
    }
  }

  // 4. Fallback search/glob keys only if no concrete file path was found
  if (paths.length === 0) {
    for (const key of FALLBACK_PATH_KEYS) {
      const value = params[key]
      if (typeof value === 'string' && value.length > 0) {
        paths.push(value)
        break
      }
    }
  }

  return [...new Set(paths)].filter((p) => p.length > 0)
}

/**
 * Check whether any extracted file path matches `protectedFilePatterns`.
 * A pattern without `/` matches either the full path or its basename under any
 * directory (prefixing double-star slash), so `*.env` or `AGENTS.md` protects nested files.
 *
 * @param {readonly string[]} filePaths
 * @param {readonly string[]} [patterns]
 * @returns {boolean}
 */
export function isFilePathProtected(filePaths, patterns = []) {
  if (!Array.isArray(filePaths) || filePaths.length === 0) return false
  if (!Array.isArray(patterns) || patterns.length === 0) return false
  for (const filePath of filePaths) {
    for (const pattern of patterns) {
      if (typeof pattern !== 'string' || pattern.length === 0) continue
      if (matchesGlob(filePath, pattern)) return true
      if (!normalizePath(pattern).includes('/') && matchesGlob(filePath, `**/${pattern}`)) {
        return true
      }
    }
  }
  return false
}

/**
 * Combined protection check for dedup / error-pruning strategies.
 *
 * @param {string} toolName
 * @param {unknown} parsed
 * @param {readonly string[]} [protectedTools]
 * @param {readonly string[]} [protectedFilePatterns]
 * @returns {boolean}
 */
export function isToolProtected(toolName, parsed, protectedTools = [], protectedFilePatterns = []) {
  if (isToolNameProtected(toolName, protectedTools)) return true
  const filePaths = getFilePathsFromParameters(toolName, parsed)
  return isFilePathProtected(filePaths, protectedFilePatterns)
}

/** Recursively strip null/undefined object fields and sort keys canonically. */
function canonicalize(value) {
  if (typeof value !== 'object' || value === null) return value
  if (Array.isArray(value)) return value.map(canonicalize)
  const out = /** @type {Record<string, unknown>} */ ({})
  for (const key of Object.keys(value).sort()) {
    const entry = /** @type {Record<string, unknown>} */ (value)[key]
    if (entry !== undefined && entry !== null) out[key] = canonicalize(entry)
  }
  return out
}

/**
 * Build a canonical dedup signature for one tool call.
 * Identical calls with reordered JSON keys or omitted null/undefined fields
 * produce the same signature. Unparseable arguments fall back to raw text.
 *
 * @param {string} toolName
 * @param {unknown} parsed
 * @param {string} [rawArgs]
 * @returns {string}
 */
export function createToolSignature(toolName, parsed, rawArgs) {
  if (parsed === undefined) {
    return `${toolName}\u0000${String(rawArgs ?? '')}`
  }
  return `${toolName}\u0000${JSON.stringify(canonicalize(parsed))}`
}
