# dsh-dcp public mode interface (`dshDcp`)

Integration guide for plugin authors: how another plugin reads and switches dsh-dcp's `mode` (`auto` / `manual`) and how changes are persisted to the host configuration file. Implementation: `lib/mode.js`, `lib/index.js`; type declarations: `types/mode.d.ts` (package export `@aiwayds/dsh-dcp/mode`); Chinese version: [mode-interface.md](mode-interface.md).

## 1. Getting the service

dsh-dcp exposes a plain object service on its **entry ctx** (not the isolated `compaction` scope) via `ctx.provide('dshDcp', …)`:

```js
const dsh = ctx.get('dshDcp')
if (!dsh) return // dsh-dcp is not loaded or has been unloaded
const mode = dsh.getMode() // 'auto' | 'manual'
```

- You can also declare `['dshDcp']` in your plugin's `inject` and read `ctx.dshDcp` directly.
- `ctx.get('dshDcp')` returns `undefined` when the service is not provided (it does not throw); the service is unregistered when dsh-dcp unloads.
- Event and service names, field names and error codes are exported as constants from `@aiwayds/dsh-dcp/mode`; consumers should use the constants rather than hard-coded strings.

Service shape:

```ts
interface DshDcpService {
  readonly version: string
  getMode(): 'auto' | 'manual'
  setMode(mode: 'auto' | 'manual', options?: DcpModeSetOptions): Promise<DcpModeSetResult>
}
```

- `version`: the dsh-dcp package version.
- `getMode()`: synchronously reads the current in-memory `mode` (the same value dsh-dcp's trigger gate uses).
- `setMode(mode, options?)`: changes the mode, persisting by default; see below.

## 2. Mode semantics

| mode | meaning |
|---|---|
| `auto` (default) | All four automatic trigger paths run: pressure, context-overflow recovery, round interval (`roundInterval`), and model switch (`onModelSwitch: auto`). |
| `manual` | All four automatic trigger paths are off; manual commands (`/dcp compact`, `/dcp prune`, `/dcp set …`) still work. dsh-dcp starts no automatic compaction on its own. |

After a switch, dsh-dcp immediately re-evaluates its yield gate and logs the transition once (entering `manual`: `dsh-dcp: automatic compaction is off (mode: manual); /dcp compact still works`; returning to `auto`: `dsh-dcp: automatic compaction resumed`).

## 3. `setMode` options and return value

```ts
interface DcpModeSetOptions {
  expectedRevision?: number          // revision from the host settings.describe(); mismatch throws conflict
  persist?: boolean | 'required'     // default true: write config; false: memory only; 'required': throw and roll back when write fails
}

interface DcpModeSetResult {
  mode: 'auto' | 'manual'            // mode in effect after the call
  previous: 'auto' | 'manual'        // mode before the call
  persisted: boolean                 // whether the host configuration was written
  reason?: string                    // why persisted is false: 'not-requested' | 'not-writable'
  revision?: number                  // when persisted is true, the namespace's new revision after the write
}
```

`setMode` runs in this order; every failure throws before mutating memory (or after rolling it back), leaving no half-applied state:

1. Validate `mode`: anything other than `auto`/`manual` throws `DcpModeError('invalid-mode')`.
2. Engine unloaded: throws `DcpModeError('not-loaded')`.
3. When `expectedRevision` is given: read `settings.describe()` and locate this entry's namespace (normally `dsh-dcp`; actually the entry id). A missing namespace is treated as “not writable”; a revision mismatch throws `DcpModeError('conflict')` **without touching memory**.
4. Apply memory first: `dcp.mode = mode`, and update `mode` on the retained raw config object too (so a later `loader/volatile-update` for another key cannot sync the old value back).
5. Persist (when `persist !== false`) through host `settings.mutate(namespace, [{ op: 'set', path: ['mode'], value: mode }], expectedRevision)`:
   - Success: `persisted: true`, with `revision` read back from a fresh `describe()`.
   - Host throws `SETTINGS_CONFLICT` (config changed between `describe()` and `mutate()`): roll memory back to `previous`, throw `DcpModeError('conflict')`.
   - Any other failure (no `settings` service, entry not writable, host rejects the write, …): with `persist === 'required'`, roll memory back and throw `DcpModeError('not-writable')` (`detail` carries the host reason); otherwise keep the in-memory change and return `persisted: false, reason: 'not-writable'`.
   - `persist === false`: skip the host, return `persisted: false, reason: 'not-requested'`.
6. Emit `dsh-dcp/mode` on the entry ctx with `(mode, previous, { persisted, reason })`, then immediately re-evaluate the yield gate (the transition log appears at once).

## 4. Error codes

`DcpModeError extends Error` with fields: `code` (stable machine code), `message`, `detail?` (underlying host reason).

| `code` | When it is thrown | Memory state |
|---|---|---|
| `invalid-mode` | `mode` is neither `'auto'` nor `'manual'` | unchanged |
| `not-loaded` | dsh-dcp engine has been unloaded | unchanged |
| `conflict` | `expectedRevision` differs from the current revision, or `settings.mutate` throws `SETTINGS_CONFLICT` | unchanged for the former; rolled back to `previous` for the latter |
| `not-writable` | Only with `persist: 'required'` when the write fails (no `settings`, namespace not configurable, host rejects write) | rolled back to `previous`; `detail` carries the host reason |

With the default `persist: true`, ordinary write failures do **not** throw: `setMode` returns `persisted: false, reason: 'not-writable'`, leaving the caller to decide whether to warn or retry.

## 5. Event

```js
ctx.on('dsh-dcp/mode', (mode, previous, info) => {
  // mode: new value; previous: old value
  // info: { persisted: boolean, reason?: string }
})
```

- Emitted only when `setMode` returns normally (memory changed); throwing calls (`invalid-mode`, `not-loaded`, `conflict`, `not-writable`) emit nothing.
- It is still emitted when `persisted: false`; `info.reason` is `'not-requested'` or `'not-writable'`.
- Mode changes via `/dcp set mode …` or hot config updates (`loader/volatile-update`) do **not** emit this event; to observe all sources, also listen to `loader/volatile-update` or poll `getMode()`.

## 6. Persistence and known limitations

- `setMode` persists through the host `settings` service: a successful write updates the profile's `cordis.patch.yml` (namespace is dsh-dcp's entry id, `dsh-dcp` by default for an insert mount), without remounting the engine, and survives a restart.
- **Known limitation (entry only in the home patch or a command-line overlay)**: when the dsh-dcp entry is inserted only in the home patch (`~/.dsh/cordis.patch.yml`, the default target of `npx dsh-dcp-setup`) or in a command-line overlay, host `settings.mutate` rejects the write (typically `Configuration for "dsh-dcp" is overridden by a home patch or command-line overlay`); the default `setMode` returns `persisted: false, reason: 'not-writable'` (the in-memory change lasts this session only), and `persist: 'required'` throws `not-writable` with that reason in `detail`. To persist the mode, install as a bundle (`dsh plugin add @aiwayds/dsh-dcp`) or use `npx dsh-dcp-setup --profile <name>` to target a specific profile's patch (or edit the profile's `cordis.patch.yml` directly).
- Hosts without a `settings` service (e.g. `sdk-minimal`) take the same “not writable” path.
- `/dcp set mode manual|auto` (also accepts `手动` / `自动`) changes only the current session's memory and **does not write config**; use `setMode` or edit the config file to persist.
- To guard against concurrent overwrites, pass the namespace's `revision` from `settings.describe()` as `expectedRevision`; a mismatch yields `conflict`.

## 7. Minimal example (live-compact-style plugin)

```js
// Another plugin: briefly pause dsh-dcp automatic compaction and restore on dispose.
export const name = 'my-compact-plugin'

export function apply(ctx) {
  const dsh = ctx.get('dshDcp')
  if (!dsh) return // dsh-dcp is not installed

  let previous
  ctx.effect(() => {
    let active = true
    const off = ctx.on('dsh-dcp/mode', (mode, prev, info) => {
      ctx.logger?.info?.(`dsh-dcp mode: ${prev} -> ${mode} (persisted=${info.persisted}${info.reason ? `, ${info.reason}` : ''})`)
    })
    previous = dsh.getMode()
    void (async () => {
      if (!active) return
      try {
        const result = await dsh.setMode('manual')
        if (!result.persisted) {
          ctx.logger?.warn?.(`dsh-dcp mode not persisted (${result.reason}); manual is session-only`)
        }
      } catch (error) {
        ctx.logger?.warn?.(`could not switch dsh-dcp to manual: ${error?.message ?? error}`)
      }
    })()
    return () => {
      active = false
      off?.()
      // Restore the previous mode; on failure this still resets memory best-effort.
      void dsh.setMode(previous ?? 'auto').catch(() => {})
    }
  }, 'my-compact-plugin dsh-dcp mode coordination')
}
```

Key points: `ctx.get('dshDcp')` may return `undefined`; a write may only change memory (check `result.persisted` / `reason`); restore in the `ctx.effect` cleanup; when strictness is required, pass `persist: 'required'` and catch `DcpModeError`.

## 8. TypeScript usage

```ts
import type { DshDcpService, DcpModeSetResult } from '@aiwayds/dsh-dcp/mode'
import { DcpModeError } from '@aiwayds/dsh-dcp/mode'

function getDshDcp(ctx: { get(name: string): unknown }): DshDcpService | undefined {
  return ctx.get('dshDcp') as DshDcpService | undefined
}

async function pause(ctx: { get(name: string): unknown }): Promise<DcpModeSetResult | undefined> {
  const dsh = getDshDcp(ctx)
  if (!dsh) return undefined
  try {
    return await dsh.setMode('manual', { persist: 'required' })
  } catch (error) {
    if (error instanceof DcpModeError) {
      // error.code: 'invalid-mode' | 'conflict' | 'not-writable' | 'not-loaded'
      // error.detail: host reason (may be undefined)
      ctx.logger?.warn?.(`dsh-dcp setMode failed (${error.code}): ${error.detail ?? error.message}`)
    }
    throw error
  }
}
```

The declaration file imports no host type packages; `@aiwayds/dsh-dcp/mode` exports both runtime constants (`DCP_MODES`, `DCP_SERVICE_NAME`, `DCP_MODE_EVENT`, `DCP_MODE_FIELDS`, `DCP_MODE_REASONS`, `DCP_MODE_ERROR_CODES`, `DcpModeError`, `parseDcpMode`) and the types above.
