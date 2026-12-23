/**
 * Locate the patch files that participate in this boot and may carry a mount
 * written by an older setup: the current profile's patch and the home patch,
 * in layer order. Pure file inspection (no Cordis dependency); the profile
 * directory is derived from the loader entry's include tree filename.
 *
 * @module dsh-dcp/patch-file
 */
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { planPatch, setupMountIds } from './setup.js'

/**
 * The dsh home directory: `$DSH_HOME`, else `$HOME/.dsh`.
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {string}
 */
export function dshHome(env = process.env) {
  return env.DSH_HOME || join(env.HOME ?? '.', '.dsh')
}

/**
 * Derive the profile directory from the include tree filename the loader
 * exposes for our entry (`<profileDir>/cordis.yml` under `/profiles/<name>/`).
 * Returns null for any other shape.
 *
 * @param {unknown} filename
 * @returns {string | null}
 */
export function profileDirFromTreeFilename(filename) {
  if (typeof filename !== 'string' || filename === '') return null
  let path = filename
  if (path.startsWith('file://')) {
    try { path = fileURLToPath(path) } catch { return null }
  }
  const normalized = path.replace(/\\/g, '/')
  if (!/\/profiles\/[^/]+\/cordis\.yml$/.test(normalized)) return null
  return dirname(path)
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
 * Other profiles' patches are never included.
 *
 * @param {{ home?: string, profileDir?: string | null }} [options]
 * @returns {Array<{ file: string, source: 'profile' | 'home' }>}
 */
export function candidatePatchFiles(options = {}) {
  const home = options.home ?? dshHome()
  /** @type {Array<{ file: string, source: 'profile' | 'home' }>} */
  const list = []
  if (typeof options.profileDir === 'string' && options.profileDir !== '') {
    list.push({ file: join(options.profileDir, 'cordis.patch.yml'), source: 'profile' })
  }
  const homePatch = join(home, 'cordis.patch.yml')
  if (!list.some((candidate) => candidate.file === homePatch)) {
    list.push({ file: homePatch, source: 'home' })
  }
  return list
}

/** Whether `text` has a setup-written block mounting `id`. */
function hasSetupMount(text, id) {
  try {
    return setupMountIds(text).includes(id)
  } catch {
    return false
  }
}

/**
 * Find the first candidate patch file whose setup-written block mounts `id`,
 * checking the current profile patch then the home patch. Hand-written blocks
 * without the setup marker never match.
 *
 * @param {{ id?: string, home?: string, profileDir?: string | null }} [options]
 * @returns {{ file: string, source: 'profile' | 'home' } | null}
 */
export function resolvePatchFile(options = {}) {
  const id = options.id
  if (typeof id !== 'string' || id === '') return null
  for (const candidate of candidatePatchFiles(options)) {
    let text
    try { text = readFileSync(candidate.file, 'utf8') } catch { continue }
    if (hasSetupMount(text, id)) return candidate
  }
  return null
}

/**
 * Find the first candidate patch file whose setup-written block mounts `id`.
 * Thin wrapper around `resolvePatchFile` returning just the path.
 *
 * @param {{ id?: string, home?: string, profileDir?: string | null }} [options]
 * @returns {string | null}
 */
export function findSetupMountFile(options = {}) {
  return resolvePatchFile(options)?.file ?? null
}

/**
 * Plan migrations for every candidate file that `planPatch` reports as
 * `migrate`. Missing/unreadable files and non-migratable patches are skipped;
 * one candidate's failure never affects the other.
 *
 * @param {{ id?: string, home?: string, profileDir?: string | null, name?: string }} [options]
 * @returns {Array<{ file: string, source: 'profile' | 'home', plan: { action: 'migrate', text: string } }>}
 */
export function planMigrationCandidates(options = {}) {
  const name = options.name ?? '@aiwayds/dsh-dcp'
  const migrations = []
  for (const candidate of candidatePatchFiles(options)) {
    let text
    try { text = readFileSync(candidate.file, 'utf8') } catch { continue }
    let plan
    try { plan = planPatch(text, { name }) } catch { continue }
    if (plan.action === 'migrate') migrations.push({ ...candidate, plan })
  }
  return migrations
}
