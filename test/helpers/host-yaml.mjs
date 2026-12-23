/**
 * Shared host-closure YAML parser lookup for tests.
 *
 * Tests run in two environments:
 *   - with the dsh host closure linked (local worktrees, ci.yml), where the
 *     closure's YAML parser is reachable from @deepseek-ai/dsh-compaction-basic
 *   - without it (release.yml runs `pnpm install` + tests only), where no
 *     YAML parser is installed
 * Returning null lets test files still load and skip only their YAML
 * assertions instead of crashing at module evaluation.
 */
import { createRequire } from 'node:module'

const require = createRequire(import.meta.url)

/**
 * @typedef {{
 *   parse?: (text: string, options?: { uniqueKeys?: boolean }) => any,
 *   load?: (text: string) => any,
 * }} HostYamlParser
 */

/**
 * Load the host closure's YAML parser (duplicate keys are an error).
 * @returns {HostYamlParser | null} null when the dsh closure is not linked
 */
export function loadHostYaml() {
  let closureRequire = require
  try {
    const entry = require.resolve('@deepseek-ai/dsh-compaction-basic')
    closureRequire = createRequire(entry)
  } catch { /* no host closure linked; fall back to repo resolution */ }
  for (const id of ['yaml', 'js-yaml']) {
    try {
      return closureRequire(id)
    } catch { /* try next */ }
  }
  return null
}

/**
 * Parse YAML strictly with the host closure parser (duplicate keys are an error).
 * @param {HostYamlParser} hostYaml
 * @param {string} text
 * @returns {any}
 */
export function parseYamlStrict(hostYaml, text) {
  if (typeof hostYaml.parse === 'function') return hostYaml.parse(text, { uniqueKeys: true })
  if (typeof hostYaml.load === 'function') return hostYaml.load(text)
  throw new Error('unsupported YAML parser shape')
}
