/**
 * Test sandbox preload: point `DSH_HOME` at a fresh temp directory for the
 * whole `node --test` run unless the caller set it explicitly, so unit tests
 * never read or write the real `~/.dsh`. Removed on exit.
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

if (!process.env.DSH_HOME) {
  const home = mkdtempSync(join(tmpdir(), 'dcp-test-dsh-home-'))
  process.env.DSH_HOME = home
  process.on('exit', () => {
    try { rmSync(home, { recursive: true, force: true }) } catch { /* ignore */ }
  })
}
