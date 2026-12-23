/**
 * dsh-dcp setup — safe patching of a user's cordis.patch.yml.
 *
 * The user's file may already carry their own entries (and comments), so this
 * never parses-and-rewrites the whole document: it only APPENDS the dsh-dcp
 * mount block, and only when the mount is not already present. An existing
 * file is backed up (date-stamped) before any change; a missing file is
 * generated fresh. Old setup blocks that disabled the official compaction
 * engine are migrated in place (one line only) to keep the engine loaded with
 * its automatic compaction switched off.
 *
 * @module dsh-dcp/setup
 */
import { readdirSync, readFileSync } from 'node:fs'

/** The patch entry that switches off the official engine's automatic
 *  compaction while keeping it loaded (`/compact` keeps working). The `name`
 *  is a guard, not an override: if a future host renames or drops the row, the
 *  entry is skipped with a loader warning instead of silently reconfiguring an
 *  unrelated component (the same pattern dsh-tui-pi's patch uses). */
const OFFICIAL_ENTRY = `- id: compaction-basic
  name: '@deepseek-ai/dsh-compaction-basic'
  config:
    auto: false`

/** The dsh-dcp mount block, one YAML list item, appended to the file. */
export function mountBlock({ name, includeOfficial }) {
  const parts = []
  if (includeOfficial) parts.push(OFFICIAL_ENTRY)
  parts.push(`- insert:
    - id: dsh-dcp
      name: ${name}
      config:
        thresholdRatio: 0.7
        language: zh`)
  return '\n# dsh-dcp — deterministic compaction backend (added by @aiwayds/dsh-dcp setup).\n' + parts.join('\n') + '\n'
}

/** Whether the given patch text already mounts dsh-dcp (idempotency guard). */
export function isMounted(text) {
  return /(^|\n)\s*-\s+id:\s*dsh-dcp\b/.test(text)
}

/** Whether the patch text already has an entry with the given id. */
export function hasEntry(text, id) {
  return new RegExp(`(^|\\n)\\s*-\\s+id:\\s*${id}\\b`).test(text)
}

/** Read one YAML scalar value: strip paired quotes or a trailing comment. */
function yamlScalar(raw) {
  const value = raw.trim()
  if (!value) return ''
  const quote = value[0]
  if (quote === "'" || quote === '"') {
    const end = value.indexOf(quote, 1)
    return end === -1 ? value.slice(1) : value.slice(1, end)
  }
  return value.replace(/\s+#.*$/, '').trim()
}

/**
 * Find a "replacement mount" in the patch text: an entry whose `id` is
 * `compaction-basic` but whose `name` points at dsh-dcp (text-level match,
 * tolerating indentation and optional quotes).
 *
 * @param {string | undefined | null} text
 * @returns {{ found: boolean, line: number | null }} `line` is the 1-based
 *   line of the matching `id:` line.
 */
export function findReplacementMount(text) {
  if (typeof text !== 'string' || text === '') return { found: false, line: null }
  const lines = text.split(/\r?\n/)
  for (let i = 0; i < lines.length; i += 1) {
    const head = /^(\s*)-\s+id:\s*(['"]?)compaction-basic\2\s*(?:#.*)?$/.exec(lines[i])
    if (!head) continue
    const itemIndent = head[1].length
    for (let j = i + 1; j < lines.length; j += 1) {
      const line = lines[j]
      if (line.trim() === '') continue
      const leading = (/^\s*/.exec(line) ?? [''])[0].length
      if (leading <= itemIndent) break
      const nameMatch = /^\s*name:\s*(.*)$/.exec(line)
      if (!nameMatch) continue
      if (yamlScalar(nameMatch[1]).includes('dsh-dcp')) return { found: true, line: i + 1 }
      break
    }
  }
  return { found: false, line: null }
}

/** Manual migration steps for a replacement-mount user (Chinese + English). */
function replacementMountNote(line) {
  const where = line === null ? '' : ` (line ${line})`
  return [
    `检测到替换式挂载${where}：compaction-basic 条目的 name 指向了 dsh-dcp。请把它改回官方引擎并关闭其自动压缩：将该条目的 name 改为 '@deepseek-ai/dsh-compaction-basic'，并加上 config: { auto: false }；然后另加一段 "- insert:" 挂载 id: dsh-dcp / name: '@aiwayds/dsh-dcp'（可带自己的 config）。`,
    `Replacement mount detected${where}: the compaction-basic entry's name points at dsh-dcp. Restore the official engine and disable its auto compaction: change that entry's name to '@deepseek-ai/dsh-compaction-basic' and add config: { auto: false }; then add a separate "- insert:" item mounting id: dsh-dcp / name: '@aiwayds/dsh-dcp' (with your own config if needed).`,
  ].join('\n')
}

/**
 * Profiles under `profilesDir` that already bundle the given package (so a
 * home-patch mount of the same package would duplicate its entry id).
 * @param {string} profilesDir - `$DSH_HOME/profiles`.
 * @param {string} pkg - package name, e.g. '@aiwayds/dsh-dcp'.
 * @returns {string[]} profile names that bundle it.
 */
export function findBundledProfiles(profilesDir, pkg) {
  if (!profilesDir || !pkg) return []
  let names
  try {
    names = readdirSync(profilesDir)
  } catch {
    return []
  }
  const bundled = []
  for (const name of names) {
    try {
      const manifest = JSON.parse(readFileSync(`${profilesDir}/${name}/package.json`, 'utf8'))
      if (manifest?.dsh?.profile?.bundles?.includes(pkg)) bundled.push(name)
    } catch { /* not a profile dir / unreadable manifest */ }
  }
  return bundled
}

/**
 * Locate the setup-written block following a marker line: the top-level
 * items up to and including the dsh-dcp insert item. Returns the exclusive
 * end index, or null when no insert item follows the marker.
 *
 * @param {string[]} lines
 * @param {number} marker - index of the marker comment line
 * @returns {{ start: number, end: number } | null}
 */
function setupBlockRange(lines, marker) {
  let i = marker + 1
  while (i < lines.length) {
    const line = lines[i]
    if (line === '') { i++; continue }
    if (line.startsWith('- ')) {
      let j = i + 1
      while (j < lines.length && (lines[j] === '' ? j < lines.length - 1 : lines[j].startsWith(' ') || lines[j].startsWith('\t'))) j++
      if (line.startsWith('- insert')) return { start: marker + 1, end: j }
      i = j
      continue
    }
    return null
  }
  return null
}

/**
 * Find the old-shape official entry inside the setup block: a top-level
 * `compaction-basic` item carrying the official package name and `disabled:
 * true`. Returns the line index of the `disabled` line and its indentation.
 *
 * @param {string[]} lines
 * @param {{ start: number, end: number }} range
 * @returns {{ disabledIndex: number, indent: string } | null}
 */
function findOldOfficialEntry(lines, range) {
  for (let i = range.start; i < range.end; i += 1) {
    const head = /^-\s+id:\s*(['"]?)compaction-basic\1\s*(?:#.*)?\r?$/.exec(lines[i])
    if (!head) continue
    let official = false
    let disabledIndex = -1
    let indent = ''
    for (let j = i + 1; j < range.end; j += 1) {
      const line = lines[j]
      if (line === '' || line === '\r') continue
      if (!line.startsWith(' ') && !line.startsWith('\t')) break
      const nameMatch = /^\s+name:\s*(.*?)\r?$/.exec(line)
      if (nameMatch) {
        official = yamlScalar(nameMatch[1]) === '@deepseek-ai/dsh-compaction-basic'
        continue
      }
      const disabledMatch = /^(\s*)disabled:\s*true\s*\r?$/.exec(line)
      if (disabledMatch && disabledIndex === -1) {
        disabledIndex = j
        indent = disabledMatch[1]
      }
    }
    if (official && disabledIndex !== -1) return { disabledIndex, indent }
  }
  return null
}

/**
 * Migrate an old setup block in place: replace the single `disabled: true`
 * line of the official entry with `config:` / `auto: false`, same indentation.
 * Every other byte of the file is preserved.
 *
 * @param {string} text
 * @returns {{ action: 'migrate', text: string } | { action: 'skip' }}
 */
function migrateOldBlock(text) {
  const lines = text.split('\n')
  const marker = lines.findIndex((line) => line.includes(MOUNT_MARKER))
  if (marker === -1) return { action: 'skip' }
  const range = setupBlockRange(lines, marker)
  if (range === null) return { action: 'skip' }
  const old = findOldOfficialEntry(lines, range)
  if (old === null) return { action: 'skip' }
  const cr = lines[old.disabledIndex].endsWith('\r') ? '\r' : ''
  const replacement = [
    `${old.indent}config:${cr}`,
    `${old.indent}  auto: false${cr}`,
  ]
  const next = [
    ...lines.slice(0, old.disabledIndex),
    ...replacement,
    ...lines.slice(old.disabledIndex + 1),
  ]
  return { action: 'migrate', text: next.join('\n') }
}

/**
 * Decide what to do for one target patch file.
 *
 * @param {string|undefined} text - existing file content, or undefined when the file is absent.
 * @param {{ name: string }} options - the resolvable dsh-dcp entry specifier to mount.
 * @returns {{ action: 'create'|'patch', block: string, note?: string }
 *   | { action: 'migrate', text: string, note?: string }
 *   | { action: 'skip', note?: string }}
 */
export function planPatch(text, { name }) {
  if (text === undefined || text === null) {
    return { action: 'create', block: mountBlock({ name, includeOfficial: true }) }
  }
  if (isMounted(text)) {
    return migrateOldBlock(text)
  }
  const replacement = findReplacementMount(text)
  if (replacement.found) {
    return { action: 'skip', note: replacementMountNote(replacement.line) }
  }
  const alreadyHasBasic = hasEntry(text, 'compaction-basic')
  if (alreadyHasBasic) {
    return {
      action: 'patch',
      block: mountBlock({ name, includeOfficial: false }),
      note: 'compaction-basic already has an entry in this file; make sure it sets config: { auto: false }, otherwise two engines would both auto-compact.',
    }
  }
  return { action: 'patch', block: mountBlock({ name, includeOfficial: true }) }
}

/** Date-stamped backup suffix, e.g. `.bak.20260818-1130`. */
export function backupStamp(date = new Date()) {
  const p = (n) => String(n).padStart(2, '0')
  return `${date.getFullYear()}${p(date.getMonth() + 1)}${p(date.getDate())}-${p(date.getHours())}${p(date.getMinutes())}`
}

/** The marker comment every setup-written mount block starts with. */
const MOUNT_MARKER = 'added by @aiwayds/dsh-dcp setup'

/**
 * Reverse of planPatch/mountBlock: remove the setup-appended dsh-dcp mount
 * block — the marker comment, the official engine entry it added (whether the
 * current auto-off form or the old `disabled: true` form), and the insert
 * item including any config the user tuned inside it — from one patch
 * file's text. Hand-written mounts without the marker are NOT touched (the
 * human wrote it; the human removes it); user entries after the block are
 * preserved byte-for-byte.
 *
 * Uninstalling the package without this reverse step leaves the mount
 * pointing at the vanished absolute entry path, which fails the profile's
 * whole boot with a module-not-found error.
 *
 * @param {string|undefined} text - the patch file content.
 * @returns {{ removed: boolean, text: string, note?: string }} `text` with
 *   the block gone ('' when nothing else remains — the caller may delete the
 *   file); `removed: false` leaves `text` untouched and sets `note`.
 */
export function planRemoval(text) {
  if (!text) return { removed: false, text: text ?? '' }
  const lines = text.split('\n')
  const marker = lines.findIndex((line) => line.includes(MOUNT_MARKER))
  if (marker === -1) {
    return { removed: false, text, note: 'no setup-written dsh-dcp mount block found (hand-written mounts are left alone)' }
  }
  let i = marker + 1
  let end = lines.length
  let sawInsert = false
  while (i < lines.length) {
    const line = lines[i]
    if (line === '') { i++; continue }
    if (line.startsWith('- ')) {
      // One top-level list item: the entry line plus its indented body (and
      // any blank lines inside it the user added while tuning config). The
      // split artifact after a final newline is EOF, not a blank to consume.
      let j = i + 1
      while (j < lines.length && (lines[j] === '' ? j < lines.length - 1 : lines[j].startsWith(' ') || lines[j].startsWith('\t'))) j++
      if (line.startsWith('- insert')) {
        sawInsert = true
        end = j
        break
      }
      i = j
      continue
    }
    // Anything else at column 0 (a user comment or entry) ends our block.
    end = i
    break
  }
  if (!sawInsert) {
    return { removed: false, text, note: 'the setup marker was found but the dsh-dcp insert item is missing — leaving the file untouched' }
  }
  let start = marker
  // The block was appended with one leading blank line; take it so repeated
  // mount/unmount cycles do not accumulate blank runs.
  if (start > 0 && lines[start - 1].trim() === '') start -= 1
  const remaining = [...lines.slice(0, start), ...lines.slice(end)].join('\n')
  return { removed: true, text: remaining.trim() === '' ? '' : remaining }
}
