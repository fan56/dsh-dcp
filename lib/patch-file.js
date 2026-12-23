/**
 * Locate the patch files that participate in this boot and may carry a mount
 * written by an older setup: the current profile's patch and the home patch,
 * in layer order. Pure file inspection (no Cordis dependency); the profile
 * directory is derived from the loader entry's include tree filename.
 *
 * @module dsh-dcp/patch-file
 */
import { copyFileSync, readFileSync, realpathSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { atomicWrite, planPatch, resolveWriteTarget } from './setup.js'
import { rewritePatchMode } from './mode-patch.js'

/**
 * The dsh home directory: `$DSH_HOME`, else `$HOME/.dsh`.
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {string}
 */
export function dshHome(env = process.env) {
  return env.DSH_HOME || join(homedir(), '.dsh')
}

/** Normalize a path through the filesystem when it exists, else compare strings. */
function realOrString(path) {
  try {
    return realpathSync.native(path)
  } catch {
    return path
  }
}

/**
 * Derive the profile directory from the include tree filename the loader
 * exposes for our entry (`<profileDir>/cordis.yml` under `/profiles/<name>/`).
 * The derived directory must also live under `$DSH_HOME/profiles/` (both sides
 * resolved through `realpath`); returns null for any other shape or location.
 *
 * @param {unknown} filename
 * @param {{ home?: string, env?: NodeJS.ProcessEnv }} [options]
 * @returns {string | null}
 */
export function profileDirFromTreeFilename(filename, options = {}) {
  if (typeof filename !== 'string' || filename === '') return null
  let path = filename
  if (path.startsWith('file://')) {
    try { path = fileURLToPath(path) } catch { return null }
  }
  const normalized = path.replace(/\\/g, '/')
  if (!/\/profiles\/[^/]+\/cordis\.yml$/.test(normalized)) return null
  const dir = dirname(path)
  const home = options.home ?? dshHome(options.env ?? process.env)
  const profilesRoot = join(home, 'profiles')
  try {
    const realDir = realpathSync.native(dir)
    const realRoot = realpathSync.native(profilesRoot)
    if (!realDir.startsWith(realRoot + sep)) return null
  } catch {
    return null
  }
  return dir
}

/**
 * Derive the current profile directory from a loader entry
 * (`entry.parent.tree.filename`), without throwing.
 *
 * @param {any} entry
 * @returns {string | null}
 */
export function profileDirFromEntry(entry) {
  try {
    return profileDirFromTreeFilename(entry?.parent?.tree?.filename)
  } catch {
    return null
  }
}

/**
 * The patch files participating in this boot, in layer order: the current
 * profile's patch (when its directory is known), then the home patch.
 * Other profiles' patches are never included. Duplicates are detected after
 * normalizing both paths through `realpath` (falling back to a string compare
 * when a file does not exist yet).
 *
 * @param {{ home?: string, profileDir?: string | null }} [options]
 * @returns {Array<{ file: string, source: 'profile' | 'home' }>}
 */
export function candidatePatchFiles(options = {}) {
  const home = options.home ?? dshHome()
  /** @type {Array<{ file: string, source: 'profile' | 'home' }>} */
  const list = []
  /** @type {string[]} */
  const seen = []
  if (typeof options.profileDir === 'string' && options.profileDir !== '') {
    const profilePatch = join(options.profileDir, 'cordis.patch.yml')
    list.push({ file: profilePatch, source: 'profile' })
    seen.push(realOrString(profilePatch))
  }
  const homePatch = join(home, 'cordis.patch.yml')
  const normalizedHome = realOrString(homePatch)
  if (!seen.includes(normalizedHome)) {
    list.push({ file: homePatch, source: 'home' })
  }
  return list
}

/** Whether an fs error means the candidate path is absent. */
function isMissingPathError(error) {
  return Boolean(error && typeof error === 'object' && (/** @type {any} */ (error).code === 'ENOENT' || /** @type {any} */ (error).code === 'ENOTDIR'))
}

/**
 * Write the `mode` setting into the first candidate patch file that has an
 * `- insert:` entry with our id. A changed file is backed up to one rolling
 * backup (`<real file>.bak.dsh-dcp`) and replaced atomically. After writing,
 * the file is re-read and re-planned: it must be `unchanged` under
 * `rewritePatchMode` and equal to the text just written, otherwise the backup
 * is restored and the result is `persisted: false` with `rolledBack: true`,
 * the `backup` path and whether `restored` succeeded. An absent entry, an
 * ambiguous/flow entry, an unreadable candidate (other than ENOENT/ENOTDIR),
 * or a filesystem failure reports `persisted: false`.
 *
 * @param {{ id?: string, mode: 'auto' | 'manual', home?: string, profileDir?: string | null }} options
 * @returns {{ persisted: boolean, storage?: 'file', file?: string, source?: 'profile' | 'home', backup?: string, rolledBack?: boolean, restored?: boolean, restoreError?: string, reason?: string }}
 */
export function writeModeToPatchFile(options) {
  const id = options.id ?? 'dsh-dcp'
  for (const candidate of candidatePatchFiles({ home: options.home, profileDir: options.profileDir })) {
    let text
    try {
      text = readFileSync(candidate.file, 'utf8')
    } catch (error) {
      if (isMissingPathError(error)) continue
      return {
        persisted: false,
        file: candidate.file,
        source: candidate.source,
        reason: error instanceof Error ? error.message : String(error),
      }
    }
    let plan
    try { plan = rewritePatchMode(text, { id, mode: options.mode }) } catch (error) {
      return { persisted: false, file: candidate.file, source: candidate.source, reason: error instanceof Error ? error.message : String(error) }
    }
    if (plan.action === 'absent') continue
    if (plan.action === 'unwritable') {
      return { persisted: false, file: candidate.file, source: candidate.source, reason: plan.reason }
    }
    if (plan.action === 'unchanged') {
      return { persisted: true, storage: 'file', file: candidate.file, source: candidate.source }
    }
    let target
    try {
      target = resolveWriteTarget(candidate.file)
    } catch (error) {
      return { persisted: false, file: candidate.file, source: candidate.source, reason: error instanceof Error ? error.message : String(error) }
    }
    const backup = `${target}.bak.dsh-dcp`
    try {
      copyFileSync(target, backup)
    } catch (error) {
      return { persisted: false, file: candidate.file, source: candidate.source, reason: error instanceof Error ? error.message : String(error) }
    }
    try {
      atomicWrite(target, plan.text)
      const written = readFileSync(target, 'utf8')
      const check = rewritePatchMode(written, { id, mode: options.mode })
      if (written !== plan.text || check.action !== 'unchanged' || check.text !== written) {
        throw new Error('mode write verification failed: the written patch does not read back as the target mode')
      }
    } catch (error) {
      let restored = true
      /** @type {string | undefined} */
      let restoreError
      try {
        atomicWrite(target, readFileSync(backup, 'utf8'))
      } catch (restoreFailure) {
        restored = false
        restoreError = restoreFailure instanceof Error ? restoreFailure.message : String(restoreFailure)
      }
      return {
        persisted: false,
        file: candidate.file,
        source: candidate.source,
        reason: error instanceof Error ? error.message : String(error),
        backup,
        rolledBack: true,
        restored,
        ...(restored ? {} : { restoreError }),
      }
    }
    return { persisted: true, storage: 'file', file: candidate.file, source: candidate.source, backup }
  }
  return { persisted: false }
}

/**
 * Plan migrations for every candidate file that `planPatch` reports as
 * `migrate`. Missing/unreadable files and non-migratable patches are skipped;
 * one candidate's failure never affects the other. Each plan keeps the source
 * text it was computed from (`sourceText`) for log comparison only — the
 * write path always re-reads and re-plans.
 *
 * @param {{ home?: string, profileDir?: string | null, name?: string }} [options]
 * @returns {Array<{ file: string, source: 'profile' | 'home', plan: { action: 'migrate', text: string, sourceText: string } }>}
 */
export function planMigrationCandidates(options = {}) {
  const name = options.name ?? '@aiwayds/dsh-dcp'
  const migrations = []
  for (const candidate of candidatePatchFiles(options)) {
    let text
    try { text = readFileSync(candidate.file, 'utf8') } catch { continue }
    let plan
    try { plan = planPatch(text, { name }) } catch { continue }
    if (plan.action === 'migrate') migrations.push({ ...candidate, plan: { ...plan, sourceText: text } })
  }
  return migrations
}
