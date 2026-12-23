# dsh-dcp public mode interface (`dshDcp`)

Integration guide for plugin authors: how another plugin reads and switches dsh-dcp's `mode` (`auto` / `manual`) and how changes are persisted to the host configuration file. Implementation: `lib/mode.js`, `lib/index.js`; type declarations: `types/mode.d.ts` (package export `@aiwayds/dsh-dcp/mode`); Chinese version: [mode-interface.md](mode-interface.md).

## 1. Getting the service

dsh-dcp exposes a plain object service on its **entry ctx** (not the isolated `compaction` scope) via `ctx.provide('dshDcp', …)`. The engine instance and this service object stay the same for as long as dsh-dcp is loaded: `setMode` never remounts the engine and never replaces the service object.

**Do not fetch the service once synchronously in your plugin's `apply()` (load function) and keep it.** The host decides plugin load order, so when your `apply()` runs dsh-dcp may not be loaded yet: `ctx.get('dshDcp')` returns `undefined` then and does not fill in later; after dsh-dcp unloads, an old reference is dead too (`setMode` throws `not-loaded`). Use dependency injection, or fetch it lazily when you actually use it:

```js
// Recommended: dependency injection — the callback runs once dshDcp is ready,
// and this scope is torn down and rebuilt when dsh-dcp unloads/reloads.
ctx.inject(['dshDcp'], (ctx) => {
  const dsh = ctx.dshDcp // never undefined here
  const mode = dsh.getMode() // 'auto' | 'manual'
})

// Or: fetch lazily at each use (do not fetch once at load and hold it)
function currentMode(ctx) {
  const dsh = ctx.get('dshDcp')
  if (!dsh) return undefined // dsh-dcp is not loaded yet or has been unloaded
  return dsh.getMode()
}
```

- `ctx.inject(['dshDcp'], cb)` runs the callback once the `dshDcp` service is available and passes a scope with `dshDcp` on it; the scope is disposed when the service unloads. Equivalently, declare `inject: ['dshDcp']` statically in your plugin and read `ctx.dshDcp`; without that declaration, reading `ctx.dshDcp` triggers the host's inject guard error.
- `ctx.get('dshDcp')` returns `undefined` when the service is not provided (it does not throw); the service is unregistered when dsh-dcp unloads, so caching an old reference is meaningless.
- dsh-dcp may unload while a save is in flight: when the write already succeeded before the unload, `setMode` returns its result normally (including `revision`) and emits no event; when the write fails, the normal failure rules apply (no rollback). Only a call whose engine was already unloaded when it started (including a queued call that had not started yet) throws `DcpModeError('not-loaded')`. Handle it (see section 7); do not swallow it with `.catch(() => {})`.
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
- `setMode(mode, options?)`: changes the mode, persisting by default; see below. Accepts only lowercase `'auto'` / `'manual'` (case-sensitive; see section 6 for the other entry point).

## 2. Mode semantics

| mode | meaning |
|---|---|
| `auto` (default) | All four automatic trigger paths run: pressure, context-overflow recovery, round interval (`roundInterval`), and model switch (`onModelSwitch: auto`). |
| `manual` | All four automatic trigger paths are off; manual commands (`/dcp compact`, `/dcp prune`, `/dcp set …`) still work. dsh-dcp starts no automatic compaction on its own. |

- After a switch, dsh-dcp immediately re-evaluates its yield gate and logs the transition once (entering `manual`: `dsh-dcp: automatic compaction is off (mode: manual); /dcp compact still works`; returning to `auto`: `dsh-dcp: automatic compaction resumed`).
- If the config is already `manual` at startup: startup logs one info line (the same `automatic compaction is off` line); switching back to `auto` later logs one `resumed` line.
- Coexistence `coexist.pauseReason`: when `manual` and "another engine is running" both hold, the reason is `'manual'` (`manual` wins).
- The config line of `/dcp status` includes `mode=<current value>` (e.g. `mode=auto` / `mode=manual`).

## 3. `setMode` options and return value

```ts
interface DcpModeSetOptions {
  expectedRevision?: number          // revision from the host settings.describe() (non-negative integer); mismatch throws conflict; ignored when persist: false
  persist?: boolean | 'required'     // default true: write config; false: this run only; 'required': throw and roll back when write fails
}

interface DcpModeSetResult {
  mode: 'auto' | 'manual'            // mode in effect after the call
  previous: 'auto' | 'manual'        // mode before the call (the real value read inside the serialized queue)
  persisted: boolean                 // whether the host configuration was written
  reason?: 'not-requested' | 'not-writable' // present only when persisted is false
  revision?: number                  // when persisted is true, the namespace's new revision after the write
}

interface DcpModeEventInfo {
  persisted: boolean
  reason?: 'not-requested' | 'not-writable' // present only when persisted is false
}
```

Option validation (before anything is changed):

- `options` may be omitted; when given it must be a plain object (not `null`, not an array).
- `persist` defaults to `true`; only `true`, `false` and `'required'` are accepted.
- `expectedRevision` may be omitted, or must be a non-negative integer (`0` is fine; negative, fractional and string values are not).
- Any violation throws `DcpModeError` with `code === 'invalid-options'`, without touching memory and without emitting an event.
- With `persist: false`, `expectedRevision` is **ignored**: no `describe()` read, no revision comparison, no `conflict` on account of it.

Execution order and concurrency:

1. Validate `mode`: anything other than lowercase `'auto'` / `'manual'` throws `DcpModeError('invalid-mode')`.
2. Validate `options` (above): invalid input throws `DcpModeError('invalid-options')`.
3. **Serialization**: `setMode` calls on one engine run one at a time in arrival order; a later call takes effect after the previous one finishes, and the final state is the last call's result. Each call reads the `mode` at execution time as `previous` (the real value inside the queue, not the value when the call was made). If the engine is unloaded, throws `DcpModeError('not-loaded')`.
4. When `expectedRevision` is given and `persist !== false`: read `settings.describe()` and locate this entry's namespace (normally `dsh-dcp`; actually the entry id). A missing namespace is treated as “not writable”; a revision mismatch throws `DcpModeError('conflict')` **without touching memory**.
5. **Apply memory first**: update the in-memory `mode` (`getMode()` reflects the new value immediately afterwards) and record this run's override (see section 6) so a later save of another config key cannot sync the old value back.
6. Persist (when `persist !== false`) through host `settings.mutate(namespace, [{ op: 'set', path: ['mode'], value: mode }], expectedRevision)`: **the host's effective config object is not rewritten and the engine is not remounted**; after a successful write the host's hot-update mechanism (`loader/volatile-update`) syncs the config into the engine. The engine instance and the `dshDcp` service object stay the same, so consecutive calls never report `not-loaded`.
   - Success: clear this run's override (the host value takes over), return `persisted: true`, with `revision` read back from a fresh `describe()`.
   - Host throws `SETTINGS_CONFLICT` (config changed elsewhere between the preflight and the write): if memory still holds this call's value, roll memory back to `previous`; throw `DcpModeError('conflict')`.
   - Any other failure (no `settings` service, entry not writable, host rejects the write, …): with `persist === 'required'`, if memory still holds this call's value roll it back to `previous` and throw `DcpModeError('not-writable')` (`detail` carries the host reason); otherwise keep the in-memory change and this run's override, and return `persisted: false, reason: 'not-writable'`.
   - `persist === false`: skip the host, keep the in-memory change and this run's override, return `persisted: false, reason: 'not-requested'`.
   - **Rollback condition**: any rollback (`SETTINGS_CONFLICT`, a `'required'` write failure) runs only when memory still holds this call's value; if a later call already changed it, memory is left alone.
   - **Unloaded mid-save**: memory is not changed and no event is emitted; if the write already succeeded before the unload, the result is returned normally (including `revision`), otherwise the normal failure rules return or throw (no rollback). Only a call whose engine was already unloaded when it started (including a queued call that had not started yet) throws `not-loaded`.
   - Requesting the `mode` that is already current: still runs (idempotent write, not skipped; the event has `previous === mode`).
7. Emit `dsh-dcp/mode` on the entry ctx with `(mode, previous, info)`, where `info` is `{ persisted, reason? }` (`reason` present only when not persisted); then immediately re-evaluate the yield gate and log the transition (when the state changed).

Failure and memory summary: validation failures and a preflight `conflict` / `not-loaded` throw before memory is touched; among persistence failures only `SETTINGS_CONFLICT` and `persist: 'required'` roll memory back. With the default `persist: true`, an ordinary write failure does not throw: it keeps the in-memory change and returns `persisted: false, reason: 'not-writable'`.

## 4. Error codes

`DcpModeError extends Error` with fields: `code` (stable machine code), `message`, `detail?` (underlying host reason).

| `code` | When it is thrown | Memory state |
|---|---|---|
| `invalid-mode` | `mode` is not lowercase `'auto'` or `'manual'` | unchanged |
| `invalid-options` | `options` is not an object (and not omitted), `persist` is not `true`/`false`/`'required'`, or `expectedRevision` is not a non-negative integer | unchanged |
| `not-loaded` | the dsh-dcp engine was already unloaded when the call started (including a queued call that had not started yet) | unchanged |
| `conflict` | `expectedRevision` differs from the current revision, or `settings.mutate` throws `SETTINGS_CONFLICT` | unchanged for the former; for the latter, rolled back to `previous` if memory still holds this call's value |
| `not-writable` | Only with `persist: 'required'` when the write fails (no `settings`, namespace not configurable, host rejects write) | on write failure, rolled back to `previous` if memory still holds this call's value; `detail` carries the host reason |

With the default `persist: true`, ordinary write failures do **not** throw: `setMode` returns `persisted: false, reason: 'not-writable'`, leaving the caller to decide whether to warn or retry.

## 5. Event

```js
ctx.on('dsh-dcp/mode', (mode, previous, info) => {
  // mode: new value; previous: old value (the real value read inside the serialized queue; emitted even when equal to mode)
  // info: DcpModeEventInfo — { persisted: boolean, reason?: 'not-requested' | 'not-writable' }
})
```

- `info.reason` appears only when not persisted (`info.persisted === false`), and is `'not-requested'` or `'not-writable'`; on a successful persist `reason` is `undefined`.
- Emitted only when `setMode` returns normally (memory changed); throwing calls (`invalid-mode`, `invalid-options`, `not-loaded`, `conflict`, `not-writable`) and calls unloaded mid-save emit nothing.
- It is still emitted when `persisted: false`.
- Mode changes via `/dcp set mode …` or hot config updates (`loader/volatile-update`) do **not** emit this event; to observe all sources, also listen to `loader/volatile-update` or poll `getMode()`.

## 6. Persistence, the run override and known limitations

- `setMode` persists through the host `settings` service: a successful write updates the profile's `cordis.patch.yml` (namespace is dsh-dcp's entry id, `dsh-dcp` by default for an insert mount), without remounting the engine, synced by the host hot-update mechanism, and survives a restart.
- **The run-scoped override**: `persist: false`, the not-writable fallback (default `persist: true` returning `persisted: false, reason: 'not-writable'`), and `/dcp set mode` all set a "this run" override. It **survives saves of other config keys**: saving other keys later (config panel saves, host hot updates, …) does not sync this session's mode change back to the old file value. This differs from the other `/dcp set` keys — in-session changes to those keys are reset by a later config save, which is existing behavior. The override is cleared in exactly two cases: a persisted `setMode` succeeds; or the `mode` in the file is changed elsewhere (e.g. `mode` edited in the config panel).
- **`/dcp set mode` and `setMode` have different entry rules**: `/dcp set mode` accepts `auto` / `manual` / `自动` / `手动`, case-insensitively; `setMode()` accepts strictly lowercase `'auto'` / `'manual'`.
- **Known limitation (entry only in the home patch or a command-line overlay)**: when the dsh-dcp entry is inserted only in the home patch (`~/.dsh/cordis.patch.yml`, the default target of `npx dsh-dcp-setup`) or in a command-line overlay, host `settings.mutate` rejects the write (typically `Configuration for "dsh-dcp" is overridden by a home patch or command-line overlay`); the default `setMode` returns `persisted: false, reason: 'not-writable'` (the in-memory change lasts this session only, held as an override that survives saves of other keys), and `persist: 'required'` throws `not-writable` with that reason in `detail`. To persist the mode, install as a bundle (`dsh plugin add @aiwayds/dsh-dcp`), or use `npx dsh-dcp-setup --profile <name>` to target a specific profile's patch (or edit the profile's `cordis.patch.yml` directly).
- Hosts without a `settings` service (e.g. `sdk-minimal`) take the same “not writable” path.
- `/dcp set mode manual|auto` (also `手动` / `自动`, case-insensitive) changes only the current session's memory and **does not write config**; use `setMode` or edit the config file to persist.
- To guard against concurrent overwrites, pass the namespace's `revision` from `settings.describe()` as `expectedRevision`; a mismatch yields `conflict`. `expectedRevision` is ignored when `persist: false`.

## 7. Minimal example (live-compact-style plugin)

```js
// Another plugin: briefly pause dsh-dcp automatic compaction and restore on dispose.
import { DcpModeError, DCP_MODE_EVENT } from '@aiwayds/dsh-dcp/mode'

export const name = 'my-compact-plugin'

export function apply(ctx) {
  // Dependency injection: runs once dshDcp is ready; this scope is torn down and
  // rebuilt when dsh-dcp unloads/reloads. Do not fetch ctx.get('dshDcp') once in
  // apply() and hold it — dsh-dcp may not be loaded yet at that point.
  ctx.inject(['dshDcp'], (ctx) => {
    const dsh = ctx.dshDcp

    ctx.effect(() => {
      let active = true
      let previous
      const off = ctx.on(DCP_MODE_EVENT, (mode, prev, info) => {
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
          if (error instanceof DcpModeError && error.code === 'not-loaded') return // dsh-dcp unloaded, nothing to switch
          ctx.logger?.warn?.(`could not switch dsh-dcp to manual: ${error?.message ?? error}`)
        }
      })()
      return () => {
        active = false
        off?.()
        // Restore the previous mode; log failures or handle not-loaded explicitly — do not swallow errors.
        void (async () => {
          try {
            await dsh.setMode(previous ?? 'auto')
          } catch (error) {
            if (error instanceof DcpModeError && error.code === 'not-loaded') return // engine unloaded, nothing to restore
            ctx.logger?.warn?.(`could not restore dsh-dcp mode: ${error?.message ?? error}`)
          }
        })()
      }
    }, 'my-compact-plugin dsh-dcp mode coordination')
  })
}
```

Key points: do not fetch `ctx.get('dshDcp')` synchronously in `apply()` and hold it — use `ctx.inject(['dshDcp'], …)` or fetch `ctx.get('dshDcp')` lazily at use; a write may only change memory (check `result.persisted` / `reason`); restore in the `ctx.effect` cleanup; handle `not-loaded` explicitly, never with `.catch(() => {})`; when strictness is required, pass `persist: 'required'` and catch `DcpModeError`.

## 8. TypeScript usage

```ts
import type { DshDcpService, DcpModeSetResult, DcpModeEventInfo } from '@aiwayds/dsh-dcp/mode'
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
      // error.code: 'invalid-mode' | 'invalid-options' | 'conflict' | 'not-writable' | 'not-loaded'
      // error.detail: host reason (may be undefined)
      ctx.logger?.warn?.(`dsh-dcp setMode failed (${error.code}): ${error.detail ?? error.message}`)
    }
    throw error
  }
}

function onMode(info: DcpModeEventInfo): void {
  // info.reason: 'not-requested' | 'not-writable' | undefined (present only when persisted: false)
  void info
}
```

The declaration file imports no host type packages; `@aiwayds/dsh-dcp/mode` exports both runtime constants (`DCP_MODES`, `DCP_SERVICE_NAME`, `DCP_MODE_EVENT`, `DCP_MODE_KEY`, `DCP_MODE_FIELDS`, `DCP_MODE_REASONS`, `DCP_MODE_ERROR_CODES`, `DcpModeError`, `parseDcpMode`) and the types above (`DcpMode`, `DcpModeErrorCode`, `DcpModeSetOptions`, `DcpModeSetResult`, `DcpModeEventInfo`, `DshDcpService`).
