/**
 * Internal helper: render a received value for validation error messages.
 * Not part of the package `exports` map; shared by `lib/config.js` and
 * `lib/summarizer.js` so both validation surfaces format values identically.
 *
 * @module dsh-dcp/show-value
 */

/**
 * Render a received value the same way across validation errors: strings are
 * JSON-quoted, primitives use `String`, objects use JSON with a `String`
 * fallback (circular or bigint values).
 *
 * @param {unknown} value
 * @returns {string}
 */
export function showValue(value) {
  if (typeof value === 'string') return JSON.stringify(value)
  if (typeof value === 'number' || typeof value === 'boolean' || typeof value === 'bigint') return String(value)
  if (typeof value === 'symbol' || typeof value === 'function') return String(value)
  try {
    return JSON.stringify(value) ?? String(value)
  } catch {
    return String(value)
  }
}
