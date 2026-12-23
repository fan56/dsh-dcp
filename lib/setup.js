/**
 * dsh-dcp setup — safe patching of a user's cordis.patch.yml.
 *
 * The user's file may already carry their own entries (and comments), so this
 * never parses-and-rewrites the whole document: it only APPENDS the dsh-dcp
 * mount block, and only when the mount is not already present. An existing
 * file is backed up (date-stamped) before any change; a missing file is
 * generated fresh. Old setup blocks that disabled the official compaction
 * engine are migrated in place to keep the engine loaded with its automatic
 * compaction switched off (merging `auto: false` into an existing `config:`
 * block when the user added one).
 *
 * @module dsh-dcp/setup
 */
import { closeSync, copyFileSync, existsSync, fchmodSync, fsyncSync, lstatSync, openSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { normalizeEntryName, OFFICIAL_PACKAGE } from './coexist.js'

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
  const value = String(raw ?? '').trim()
  if (!value) return ''
  const quote = value[0]
  if (quote === "'" || quote === '"') {
    const end = value.indexOf(quote, 1)
    return end === -1 ? value.slice(1) : value.slice(1, end)
  }
  return value.replace(/\s+#.*$/, '').trim()
}

/** Trim whitespace and a trailing YAML comment from an inline value. */
function stripInlineComment(raw) {
  const value = String(raw ?? '').trim()
  if (value === '' || value.startsWith('#')) return ''
  return value.replace(/\s+#.*$/, '').trim()
}

/** Parse a YAML boolean-ish scalar (true/yes/on, false/no/off). */
function parseBoolish(raw) {
  const value = yamlScalar(raw).toLowerCase()
  if (value === 'true' || value === 'yes' || value === 'on') return true
  if (value === 'false' || value === 'no' || value === 'off') return false
  return null
}

/** Length of a line's leading whitespace. */
function indentOf(line) {
  return (/^[ \t]*/.exec(line) ?? [''])[0].length
}

/** A line's leading whitespace text. */
function indentTextOf(line) {
  return (/^[ \t]*/.exec(line) ?? [''])[0]
}

/** Whether a line is blank (also handles CRLF and whitespace-only lines). */
function isBlankLine(line) {
  return line.trim() === ''
}

/** Whether a line is a YAML comment. */
function isCommentLine(line) {
  return line.trimStart().startsWith('#')
}

/** Whether a line starts a YAML list item. */
function isListItem(line) {
  const trimmed = line.trimStart()
  return /^-\s/.test(trimmed) || trimmed.trim() === '-'
}

/** Parse a `key: value` mapping line (head or body). */
function parseKey(text) {
  const m = /^([A-Za-z0-9_.-]+):(?:\s+(.*))?$/.exec(text.trim())
  if (!m) return null
  return { key: m[1], value: m[2] ?? '' }
}

/**
 * Parse one YAML list item: its head line plus its indented body, collecting
 * direct mapping keys (not nested sub-keys or nested list items).
 *
 * @param {string[]} lines
 * @param {number} headIndex
 * @param {number} [limit]
 * @returns {{ headIndex: number, headIndent: number, end: number,
 *   keys: Map<string, { index: number, indent: number, indentText: string, rawValue: string }> }}
 */
function parseItem(lines, headIndex, limit = lines.length) {
  const headIndent = indentOf(lines[headIndex])
  let end = headIndex + 1
  while (end < limit) {
    const line = lines[end]
    if (isBlankLine(line)) {
      // The split artifact after a final newline is EOF, not a blank to eat.
      if (end >= lines.length - 1) break
      end += 1
      continue
    }
    if (indentOf(line) <= headIndent) break
    end += 1
  }
  const keys = new Map()
  const headContent = lines[headIndex].trimStart().replace(/^-\s*/, '').trim()
  const headKey = parseKey(headContent)
  if (headKey) {
    keys.set(headKey.key, {
      index: headIndex,
      indent: headIndent,
      indentText: indentTextOf(lines[headIndex]),
      rawValue: headKey.value,
    })
  }
  let keyIndent = null
  for (let j = headIndex + 1; j < end; j += 1) {
    const line = lines[j]
    if (isBlankLine(line) || isCommentLine(line) || isListItem(line)) continue
    const ind = indentOf(line)
    if (keyIndent === null || ind < keyIndent) keyIndent = ind
  }
  if (keyIndent !== null) {
    for (let j = headIndex + 1; j < end; j += 1) {
      const line = lines[j]
      if (isBlankLine(line) || isCommentLine(line) || isListItem(line)) continue
      if (indentOf(line) !== keyIndent) continue
      const kv = parseKey(line.trim())
      if (!kv || keys.has(kv.key)) continue
      keys.set(kv.key, {
        index: j,
        indent: keyIndent,
        indentText: indentTextOf(line),
        rawValue: kv.value,
      })
    }
  }
  return { headIndex, headIndent, end, keys }
}

/**
 * Direct sub-keys of an item's block-form `config:` mapping (lines indented
 * deeper than the `config:` key itself). Stops at the first dedented key.
 */
function configBlockSubkeys(lines, item, configKey) {
  const baseIndent = indentOf(lines[configKey.index])
  const subkeys = []
  let childIndent = null
  for (let j = configKey.index + 1; j < item.end; j += 1) {
    const line = lines[j]
    if (isBlankLine(line) || isCommentLine(line)) continue
    const ind = indentOf(line)
    if (ind <= baseIndent) break
    if (childIndent === null) childIndent = ind
    if (ind !== childIndent) continue
    const kv = parseKey(line.trim())
    if (!kv) continue
    subkeys.push({
      key: kv.key,
      rawValue: kv.value,
      index: j,
      indent: ind,
      indentText: indentTextOf(line),
    })
  }
  return subkeys
}

/**
 * Inspect compaction-basic entries in a patch text: official-name or id
 * `compaction-basic` list items, with their `disabled` flag and `config.auto`
 * value. Used by setup notes and the post-removal warning.
 *
 * @param {string} text
 * @returns {Array<{ line: number, id: string, name: string | null, disabled: boolean,
 *   auto: boolean | null, configKind: string, item: any, configKey: any, disabledKey: any }>}
 */
export function inspectBasicEntries(text) {
  if (typeof text !== 'string' || text === '') return []
  const lines = text.split('\n')
  const entries = []
  for (let i = 0; i < lines.length; i += 1) {
    if (!isListItem(lines[i])) continue
    const item = parseItem(lines, i)
    const idKey = item.keys.get('id')
    const nameKey = item.keys.get('name')
    const id = idKey ? yamlScalar(idKey.rawValue) : ''
    const nameNorm = nameKey ? normalizeEntryName(yamlScalar(nameKey.rawValue)) : null
    const isOfficialName = nameNorm === OFFICIAL_PACKAGE
      || (nameNorm !== null && nameNorm.includes('/node_modules/@deepseek-ai/dsh-compaction-basic/'))
    if (id !== 'compaction-basic' && !isOfficialName) continue
    const disabledKey = item.keys.get('disabled')
    const disabled = disabledKey ? parseBoolish(disabledKey.rawValue) === true : false
    const configKey = item.keys.get('config')
    const entry = {
      line: i + 1,
      id,
      name: nameNorm,
      disabled,
      auto: /** @type {boolean | null} */ (null),
      configKind: 'none',
      item,
      configKey,
      disabledKey,
    }
    if (configKey) {
      const inline = stripInlineComment(configKey.rawValue)
      if (inline !== '') {
        entry.configKind = 'inline'
        const m = /(?:^|[{,\s])auto\s*:\s*([^,}\s]+)/.exec(inline)
        if (m) entry.auto = parseBoolish(m[1])
      } else {
        const subkeys = configBlockSubkeys(lines, item, configKey)
        entry.configKind = subkeys.length > 0 ? 'block' : 'block-empty'
        if (subkeys.length > 0) {
          const autoKey = subkeys.find((k) => k.key === 'auto')
          if (autoKey) entry.auto = parseBoolish(autoKey.rawValue)
        }
      }
    }
    entries.push(entry)
  }
  return entries
}

/** Whether a normalized entry `name` points at dsh-dcp (package alias or a
 *  path with a `dsh-dcp` segment) without matching look-alikes such as
 *  `dsh-dcp-extra`). */
function isDcpEntryName(raw) {
  const normalized = normalizeEntryName(raw)
  if (normalized === null) return false
  if (normalized === '@aiwayds/dsh-dcp') return true
  return normalized.includes('/') && normalized.split('/').includes('dsh-dcp')
}

/**
 * Find a "replacement mount" in the patch text: an entry whose `id` is
 * `compaction-basic` but whose `name` points at dsh-dcp (text-level match,
 * tolerating indentation and optional quotes; `name` normalized through
 * `lib/coexist.js` so version suffixes and `npm:` aliases count while look-alike
 * package names do not).
 *
 * @param {string | undefined | null} text
 * @returns {{ found: boolean, line: number | null }} `line` is the 1-based
 *   line of the matching `id:` line.
 */
export function findReplacementMount(text) {
  if (typeof text !== 'string' || text === '') return { found: false, line: null }
  const lines = text.split(/\r?\n/)
  for (let i = 0; i < lines.length; i += 1) {
    if (!isListItem(lines[i])) continue
    const headContent = lines[i].trimStart().replace(/^-\s*/, '').trim()
    const headKey = parseKey(headContent)
    if (!headKey || headKey.key !== 'id' || yamlScalar(headKey.value) !== 'compaction-basic') continue
    const item = parseItem(lines, i)
    const nameKey = item.keys.get('name')
    if (!nameKey) continue
    if (isDcpEntryName(yamlScalar(nameKey.rawValue))) return { found: true, line: i + 1 }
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

/** Manual migration steps when a setup block's official entry cannot be
 *  auto-migrated safely (inline config / no config sub-keys / existing auto). */
function manualMigrationNote(line, reason) {
  return [
    `setup 无法自动迁移第 ${line} 行的 setup 写入块（${reason}）。请手动修改：删除该条目的 disabled: true，并在其 config 下加 auto: false（若已有 auto 则设为 false），然后重启 dsh；setup 只自动迁移自己写入的简单块。`,
    `setup cannot migrate the setup-written block at line ${line} automatically (${reason}). Edit it by hand: remove disabled: true from that entry and set auto: false under its config: block (or change the existing auto to false), then restart dsh; setup only auto-migrates simple blocks it wrote itself.`,
  ].join('\n')
}

/** Actionable note when dsh-dcp is mounted but an official compaction-basic
 *  entry is still disabled outside the auto-migrated setup block. */
function disabledOfficialNote(line) {
  return [
    `dsh-dcp 已挂载，但官方 compaction-basic 条目仍是禁用状态（第 ${line} 行），/compact 不可用；请手动把 disabled: true 换成 config: { auto: false }（setup 只自动迁移它自己写入的块），然后重启 dsh。`,
    `dsh-dcp is already mounted, but the official compaction-basic entry is still disabled (line ${line}), so /compact is unavailable; replace disabled: true with config: { auto: false } by hand (setup only auto-migrates blocks it wrote itself), then restart dsh.`,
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
 * Locate the setup-written block following a marker line: the top-level items
 * up to and including the dsh-dcp insert item. The block baseline is the
 * indentation of the first list item after the marker, so uniformly indented
 * files work too. Returns the exclusive end index, or null when no insert item
 * follows the marker.
 *
 * @param {string[]} lines
 * @param {number} marker - index of the marker comment line
 * @returns {{ start: number, end: number, baseline: number } | null}
 */
function setupBlockRange(lines, marker) {
  let baseline = null
  let firstItem = null
  for (let i = marker + 1; i < lines.length; i += 1) {
    const line = lines[i]
    if (isBlankLine(line) || isCommentLine(line)) continue
    if (!isListItem(line)) return null
    baseline = indentOf(line)
    firstItem = i
    break
  }
  if (baseline === null || firstItem === null) return null
  let i = firstItem
  while (i < lines.length) {
    const line = lines[i]
    if (isBlankLine(line)) { i += 1; continue }
    if (isCommentLine(line) && indentOf(line) <= baseline) { i += 1; continue }
    if (isListItem(line) && indentOf(line) === baseline) {
      const item = parseItem(lines, i)
      if (/^-\s+insert\b/.test(line.trimStart())) {
        return { start: marker + 1, end: item.end, baseline }
      }
      i = item.end
      continue
    }
    return null
  }
  return null
}

/**
 * Find the old-shape official entry inside the setup block: a baseline
 * `compaction-basic` item carrying the official package name and a truthy
 * `disabled:` (true / 'true' / "true" / yes / on, trailing comments allowed).
 *
 * @param {string[]} lines
 * @param {{ start: number, end: number, baseline: number }} range
 * @returns {{ item: any, disabledKey: any, configKey: any } | null}
 */
function findOldOfficialEntry(lines, range) {
  let i = range.start
  while (i < range.end) {
    const line = lines[i]
    if (isBlankLine(line) || isCommentLine(line)) { i += 1; continue }
    if (isListItem(line) && indentOf(line) === range.baseline) {
      const item = parseItem(lines, i, range.end)
      const idKey = item.keys.get('id')
      const nameKey = item.keys.get('name')
      const id = idKey ? yamlScalar(idKey.rawValue) : ''
      const nameNorm = nameKey ? normalizeEntryName(yamlScalar(nameKey.rawValue)) : null
      const disabledKey = item.keys.get('disabled')
      if (
        id === 'compaction-basic'
        && nameNorm === OFFICIAL_PACKAGE
        && disabledKey
        && parseBoolish(disabledKey.rawValue) === true
      ) {
        return { item, disabledKey, configKey: item.keys.get('config') ?? null }
      }
      i = item.end
      continue
    }
    i += 1
  }
  return null
}

/**
 * Migrate an old setup block in place to keep the official engine loaded with
 * its automatic compaction off:
 * - no `config:` key: replace the `disabled` line with `config:` / `auto: false`
 * - block-form `config:` without `auto`: insert `auto: false` as the first
 *   sub-key (same indentation) and delete the `disabled` line
 * - inline `config: { ... }`, an empty `config:`, or a `config:` that already
 *   sets `auto`: leave the file untouched and return a skip note with manual
 *   steps (never write a duplicate `config:` key)
 * Every other byte of the file is preserved.
 *
 * @param {string} text
 * @returns {{ action: 'migrate', text: string } | { action: 'skip', note?: string }}
 */
function migrateOldBlock(text) {
  const lines = text.split('\n')
  const marker = lines.findIndex((line) => line.includes(MOUNT_MARKER))
  if (marker === -1) return { action: 'skip' }
  const range = setupBlockRange(lines, marker)
  if (range === null) return { action: 'skip' }
  const old = findOldOfficialEntry(lines, range)
  if (old === null) return { action: 'skip' }
  const { item, disabledKey, configKey } = old
  const cr = lines[disabledKey.index].endsWith('\r') ? '\r' : ''
  if (configKey === null) {
    const replacement = [
      `${disabledKey.indentText}config:${cr}`,
      `${disabledKey.indentText}  auto: false${cr}`,
    ]
    const next = [
      ...lines.slice(0, disabledKey.index),
      ...replacement,
      ...lines.slice(disabledKey.index + 1),
    ]
    return { action: 'migrate', text: next.join('\n') }
  }
  const inline = stripInlineComment(configKey.rawValue)
  if (inline !== '') {
    return { action: 'skip', note: manualMigrationNote(item.headIndex + 1, 'inline config') }
  }
  const subkeys = configBlockSubkeys(lines, item, configKey)
  if (subkeys.length === 0) {
    return { action: 'skip', note: manualMigrationNote(item.headIndex + 1, 'config has no sub-keys') }
  }
  if (subkeys.some((k) => k.key === 'auto')) {
    return { action: 'skip', note: manualMigrationNote(item.headIndex + 1, 'config already sets auto') }
  }
  const first = subkeys[0]
  const subCr = lines[first.index].endsWith('\r') ? '\r' : cr
  const autoLine = `${first.indentText}auto: false${subCr}`
  const next = []
  for (let i = 0; i < lines.length; i += 1) {
    if (i === disabledKey.index) continue
    if (i === first.index) next.push(autoLine)
    next.push(lines[i])
  }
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
    const migrated = migrateOldBlock(text)
    if (migrated.action === 'migrate' || migrated.note) return migrated
    const disabled = inspectBasicEntries(text).find((entry) => entry.disabled)
    if (disabled) {
      return { action: 'skip', note: disabledOfficialNote(disabled.line) }
    }
    return migrated
  }
  const replacement = findReplacementMount(text)
  if (replacement.found) {
    return { action: 'skip', note: replacementMountNote(replacement.line) }
  }
  const alreadyHasBasic = hasEntry(text, 'compaction-basic')
  if (alreadyHasBasic) {
    const disabled = inspectBasicEntries(text).find((entry) => entry.disabled)
    return {
      action: 'patch',
      block: mountBlock({ name, includeOfficial: false }),
      note: disabled
        ? 'compaction-basic already has an entry in this file, and it is still disabled: true — replace disabled: true with config: { auto: false } to restore /compact.'
        : 'compaction-basic already has an entry in this file; make sure it sets config: { auto: false }, otherwise two engines would both auto-compact.',
    }
  }
  return { action: 'patch', block: mountBlock({ name, includeOfficial: true }) }
}

/** Date-stamped backup suffix, e.g. `.bak.20260818-090503`. */
export function backupStamp(date = new Date()) {
  const p = (n) => String(n).padStart(2, '0')
  return `${date.getFullYear()}${p(date.getMonth() + 1)}${p(date.getDate())}-${p(date.getHours())}${p(date.getMinutes())}${p(date.getSeconds())}`
}

/**
 * Collision-free backup path for `target`: `<target>.bak.<stamp>`, then
 * `-1`, `-2`, … when a backup with that stamp already exists.
 */
export function backupPath(target, date = new Date()) {
  const base = `${target}.bak.${backupStamp(date)}`
  if (!existsSync(base)) return base
  for (let n = 1; ; n += 1) {
    const candidate = `${base}-${n}`
    if (!existsSync(candidate)) return candidate
  }
}

/**
 * Resolve the concrete file a write to `file` should target: a symbolic link
 * is followed to its real file so an atomic rename never replaces the link
 * with a regular file. A missing target resolves to itself. Other lstat or
 * realpath failures propagate so callers never write through an unresolvable
 * link.
 *
 * @param {string} file
 * @returns {string}
 */
export function resolveWriteTarget(file) {
  let stats
  try {
    stats = lstatSync(file)
  } catch (error) {
    if (error && typeof error === 'object' && /** @type {any} */ (error).code === 'ENOENT') return file
    throw error
  }
  if (!stats.isSymbolicLink()) return file
  return realpathSync(file)
}

/**
 * Write `content` to `file` atomically: same-directory temp file (in the
 * resolved target's directory), fsync, rename, then fsync the directory.
 * A symbolic-link target is resolved to its real file and the link is left
 * intact; the original file mode is restored on the temp file with `fchmod`
 * before the rename (a chmod failure aborts the write rather than silently
 * loosening permissions). Directory fsync failures are ignored for platforms
 * or filesystems that do not support it.
 *
 * @param {string} file
 * @param {string} content
 * @returns {string} the resolved file that was written
 */
export function atomicWrite(file, content) {
  const target = resolveWriteTarget(file)
  const dir = dirname(target)
  /** @type {number | undefined} */
  let mode
  try {
    mode = statSync(target).mode & 0o7777
  } catch (error) {
    if (!(error && typeof error === 'object' && /** @type {any} */ (error).code === 'ENOENT')) throw error
  }
  const tmp = join(dir, `.${basename(target)}.${process.pid}.${Date.now()}.tmp`)
  let fd
  try {
    fd = openSync(tmp, 'w', mode === undefined ? 0o666 : mode)
    writeFileSync(fd, content)
    if (mode !== undefined) fchmodSync(fd, mode)
    fsyncSync(fd)
    closeSync(fd)
    fd = undefined
    renameSync(tmp, target)
  } catch (error) {
    if (fd !== undefined) { try { closeSync(fd) } catch { /* ignore */ } }
    try { rmSync(tmp, { force: true }) } catch { /* ignore */ }
    throw error
  }
  try {
    const dirFd = openSync(dir, 'r')
    try {
      fsyncSync(dirFd)
    } catch {
      // Directory fsync is not supported on every platform/filesystem.
    } finally {
      try { closeSync(dirFd) } catch { /* ignore */ }
    }
  } catch {
    // Opening a directory for fsync is not supported everywhere; ignore.
  }
  return target
}

/**
 * Restore `target` from `backup` and describe the outcome for an error
 * message. Never throws.
 *
 * @param {string} target
 * @param {string} backup
 * @returns {string}
 */
function restoreFromBackup(target, backup) {
  try {
    atomicWrite(target, readFileSync(backup, 'utf8'))
    return `; the original file was restored from ${backup}`
  } catch (error) {
    return `; restoring ${backup} failed: ${error instanceof Error ? error.message : String(error)}`
  }
}

/**
 * Apply one `migrate` plan to `target`: re-read the file and re-plan from its
 * current content (a plan computed at startup may be stale), back up the
 * existing file, write the migrated text atomically, then re-read and verify
 * the result. When the file is no longer migratable (already migrated or
 * edited by someone else), nothing is written and the result is `skipped`.
 *
 * Verification treats a setup-block migration that leaves another hand-written
 * `disabled: true` entry in place as success (the returned `note` carries the
 * manual step). A real verification failure (re-read fails, unparsable, our
 * block is still in the old shape) restores the original file from the backup
 * before throwing. Shared by `scripts/setup.mjs` and the engine's startup
 * auto-migration.
 *
 * @param {string} target - patch file path.
 * @param {{ action: 'migrate', text: string, note?: string, sourceText?: string }} plan
 * @param {{ now?: Date, name?: string }} [options]
 * @returns {{ action: 'migrated', backup: string, text: string, note?: string, sourceChanged?: boolean }
 *   | { action: 'skipped', backup: null, text: string, note?: string, sourceChanged?: boolean }}
 */
export function applyMigration(target, plan, options = {}) {
  if (!plan || plan.action !== 'migrate' || typeof plan.text !== 'string') {
    throw new Error('applyMigration requires a migrate plan')
  }
  const name = options.name ?? '@aiwayds/dsh-dcp'
  const date = options.now instanceof Date ? options.now : new Date()
  let current
  try {
    current = readFileSync(target, 'utf8')
  } catch (error) {
    throw new Error(`migration failed: could not read ${target}: ${error instanceof Error ? error.message : String(error)}`)
  }
  let fresh
  try {
    fresh = planPatch(current, { name })
  } catch (error) {
    throw new Error(`migration failed: could not plan a patch for ${target}: ${error instanceof Error ? error.message : String(error)}`)
  }
  if (fresh.action !== 'migrate') {
    return {
      action: 'skipped',
      backup: null,
      text: current,
      ...(fresh.note === undefined ? {} : { note: fresh.note }),
      ...(typeof plan.sourceText === 'string' && plan.sourceText !== current ? { sourceChanged: true } : {}),
    }
  }
  const realTarget = resolveWriteTarget(target)
  const backup = backupPath(realTarget, date)
  copyFileSync(realTarget, backup)
  atomicWrite(realTarget, fresh.text)
  let written
  try {
    written = readFileSync(realTarget, 'utf8')
  } catch (error) {
    const restored = restoreFromBackup(realTarget, backup)
    throw new Error(`migration verification failed: could not re-read ${target} after writing: ${error instanceof Error ? error.message : String(error)}${restored}`)
  }
  let verify
  try {
    verify = planPatch(written, { name })
  } catch (error) {
    const restored = restoreFromBackup(realTarget, backup)
    throw new Error(`migration verification failed: the written patch could not be parsed: ${error instanceof Error ? error.message : String(error)}${restored}`)
  }
  const sourceChanged = typeof plan.sourceText === 'string' && plan.sourceText !== current
  if (verify.action === 'skip' && verify.note && /still disabled|仍是禁用/.test(verify.note)) {
    return { action: 'migrated', backup, text: written, note: verify.note, ...(sourceChanged ? { sourceChanged } : {}) }
  }
  if (verify.action !== 'skip') {
    const restored = restoreFromBackup(realTarget, backup)
    const why = verify.note ? ` (${verify.note})` : ''
    throw new Error(`migration verification failed: the written patch is not a clean skip${why}${restored}`)
  }
  return { action: 'migrated', backup, text: written, ...(sourceChanged ? { sourceChanged } : {}) }
}

/** The marker comment every setup-written mount block starts with. */
const MOUNT_MARKER = 'added by @aiwayds/dsh-dcp setup'

/**
 * Reverse of planPatch/mountBlock: remove the setup-appended dsh-dcp mount
 * block — the marker comment, the official engine entry it added (whether the
 * current auto-off form or the old `disabled: true` form), and the insert
 * item including any config the user tuned inside it — from one patch
 * file's text. Comments at column 0 or the block baseline and CRLF blank lines
 * inside the block are tolerated; uniformly indented blocks are handled using
 * the first list item's indentation as baseline. Hand-written mounts without
 * the marker are NOT touched (the human wrote it; the human removes it); user
 * entries after the block are preserved byte-for-byte.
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
  let baseline = null
  let i = marker + 1
  for (; i < lines.length; i += 1) {
    const line = lines[i]
    if (isBlankLine(line) || isCommentLine(line)) continue
    if (!isListItem(line)) {
      return { removed: false, text, note: `the setup block contains unrecognized content at line ${i + 1} — leaving the file untouched; remove that block by hand` }
    }
    baseline = indentOf(line)
    break
  }
  if (baseline === null) {
    return { removed: false, text, note: 'the setup marker was found but the dsh-dcp insert item is missing — leaving the file untouched' }
  }
  let sawInsert = false
  let end = lines.length
  while (i < lines.length) {
    const line = lines[i]
    if (isBlankLine(line)) { i += 1; continue }
    if (isCommentLine(line) && indentOf(line) <= baseline) { i += 1; continue }
    if (isListItem(line) && indentOf(line) === baseline) {
      // One list item: the entry line plus its indented body (and any blank
      // lines inside it the user added while tuning config).
      const item = parseItem(lines, i)
      if (/^-\s+insert\b/.test(line.trimStart())) {
        sawInsert = true
        end = item.end
        break
      }
      i = item.end
      continue
    }
    // Anything else at/below the block baseline that is not a comment or a
    // list item: unrecognized content — refuse rather than guess.
    return { removed: false, text, note: `the setup block contains unrecognized content at line ${i + 1} — leaving the file untouched; remove that block by hand` }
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
