/**
 * Locate the patch file that carries the dsh-dcp mount written by an older
 * setup. Pure file inspection (no Cordis dependency): the engine passes in an
 * optional loader-derived path, and falls back to scanning the dsh home.
 *
 * @module dsh-dcp/patch-file
 */
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { setupMountIds } from './setup.js'

/**
 * The dsh home directory: `$DSH_HOME`, else `$HOME/.dsh`.
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {string}
 */
export function dshHome(env = process.env) {
  return env.DSH_HOME || join(env.HOME ?? '.', '.dsh')
}

/**
 * Candidate patch files under `home`: the home patch first, then each
 * profile's patch (profile directories whose patch is absent are still
 * listed; readers tolerate missing files).
 * @param {string} home
 * @returns {string[]}
 */
export function candidatePatchFiles(home) {
  const files = [join(home, 'cordis.patch.yml')]
  let names = []
  try { names = readdirSync(join(home, 'profiles')) } catch { /* no profiles dir */ }
  for (const name of names) files.push(join(home, 'profiles', name, 'cordis.patch.yml'))
  return files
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
 * Find the patch file whose setup-written block mounts `id`, scanning
 * `$DSH_HOME/cordis.patch.yml` then `$DSH_HOME/profiles/*\/cordis.patch.yml`.
 * Hand-written blocks without the setup marker never match.
 *
 * @param {{ id?: string, home?: string }} [options]
 * @returns {string | null}
 */
export function findSetupMountFile(options = {}) {
  const id = options.id
  if (typeof id !== 'string' || id === '') return null
  const home = options.home ?? dshHome()
  for (const file of candidatePatchFiles(home)) {
    let text
    try { text = readFileSync(file, 'utf8') } catch { continue }
    if (hasSetupMount(text, id)) return file
  }
  return null
}

/**
 * Prefer the loader-provided patch path when it exists and actually carries a
 * setup block mounting `id`; otherwise fall back to the home/profile scan.
 *
 * @param {{ id?: string, loaderFile?: string | null, home?: string }} [options]
 * @returns {{ file: string, source: 'loader' | 'fallback' } | null}
 */
export function resolvePatchFile(options = {}) {
  const { id, loaderFile } = options
  if (typeof loaderFile === 'string' && loaderFile !== '' && existsSync(loaderFile)) {
    try {
      const text = readFileSync(loaderFile, 'utf8')
      if (hasSetupMount(text, id)) return { file: loaderFile, source: 'loader' }
    } catch { /* fall through to the scan */ }
  }
  const file = findSetupMountFile(options)
  return file === null ? null : { file, source: 'fallback' }
}
