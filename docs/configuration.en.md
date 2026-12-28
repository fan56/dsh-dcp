# Configuration and reference

Technical reference for dsh-dcp: every config key, the full `/dcp` command grammar, trigger mechanics, checkpoint structure, uninstall, and known boundaries. Facts match the remote `main` branch (verified 2026-12-24; sources: `lib/config.js`, `lib/command.js`, `lib/index.js`, `lib/summarizer.js`, `lib/coexist.js`).

## Configuration entry points (three paths)

1. **Web / Desktop visual settings**: click **DCP** / **DCP 压缩** in the left sidebar (configuration is offered only from the sidebar entry; the Plugins → dsh-dcp page shows the plugin's package detail — documentation, version, source — with no configuration controls) to inspect live compaction/pruning stats, apply presets (Recommended / Aggressive savings / Conservative), and edit every key including `protectedTools` and `protectedFilePatterns` tag lists. Editable fields are `.volatile()` on the host, so saving applies immediately via `loader/volatile-update` without restarting.
2. **Session-only tuning**: `/dcp set <key> <value>` — affects the current session only, gone on restart.
3. **Persistent**: the `config:` section of the dsh-dcp mount block. Both mount paths write the same default block:

```yaml
- id: compaction-basic
  name: '@deepseek-ai/dsh-compaction-basic'
  config:
    auto: false
- insert:
    - id: dsh-dcp
      name: <dsh-dcp mount specifier>
      config:
        thresholdRatio: 0.7
        language: zh
```

- **Bundle path** (`dsh plugin add @aiwayds/dsh-dcp`, or listing it under the profile's `bundles`) applies the package's `cordis.patch.yml` automatically: the stock `compaction-basic` stays loaded with `config: { auto: false }` (only its automatic compaction off), plus a separate `id: dsh-dcp` item mounting dsh-dcp in an isolated `compaction` scope.
- **Setup-script path** (`npx dsh-dcp-setup`) appends the same mount block (official auto-off entry + `thresholdRatio: 0.7`, `language: zh`, see `mountBlock()` in `lib/setup.js`) with a date-stamped backup, append-only and idempotent; an old setup block's `disabled: true` is migrated in place automatically on the first start after upgrading (re-running the same setup command also works), merging `auto: false` into an existing `config:` block when the official entry already has one; inline `config`, an empty `config:` or an existing `auto` are left untouched with manual instructions (see "Upgrading and migrating").
- **Default semantics**: `thresholdRatio: 0.7` and `language: zh` are what the **mount block writes**, not the package defaults — with no `config:` block, the package default for `language` is `en` (the `DEFAULTS` table in `lib/config.js`), and `thresholdRatio` falls back to the upstream `compaction-basic` default (0.8). Hand-written mounts need an explicit `language: zh` for Chinese summaries.
- Unknown keys fail fast (`DcpConfig: unknown key "..."`) — typos never hide behind defaults.

## Full config table

### dsh-dcp's own keys

| Key | Default | Meaning |
|---|---|---|
| `dedup` | `true` | Deduplicate repeated tool calls (canonical JSON signature) during pre-compaction pruning and fold them in summaries; calls matching `protectedTools` or `protectedFilePatterns` are shielded |
| `purgeErrors` | `true` | Keep the key error line while collapsing verbose stale error outputs and older summary errors |
| `pruneBeforeCompact` | `true` | On pressure/overflow, run zero-LLM surface pruning first; skip summarization if pressure drops below threshold |
| `purgeErrorTurns` | `4` | Wait at least N assistant turns before pruning an errored tool result (`0` disables age delay) |
| `maxItems` | `10` | Max items per checkpoint section |
| `maxItemChars` | `200` | Max characters per item (clipped with an ellipsis) |
| `maxSummaryTokens` | `2048` | Summary token budget ceiling |
| `language` | `en` (mounts write `zh`) | Summary language; `zh` additionally enables Chinese error keywords (失败/错误/报错/异常/找不到, …) and「待办：」todo markers |
| `uiLanguage` | `auto` | Language of this plugin's own interface text (sidebar panel, settings page, sidebar label): `auto` (follow dsh, same as before) / `zh` / `en` / `ru`. An explicit value overrides this plugin only and is independent of `language`, which stays the output language for summaries, notices and commands. Set it on the Settings tab of the plugin detail page (Compaction strategy tab, right after the Language control) or write the config file directly; it **cannot** be changed with `/dcp set`. It does not cover the plugin-list card title and description (rendered by the host in the dsh language); the TUI read-only status pill stays English. With the dsh language set to Русский, `auto` follows automatically; `uiLanguage: ru` also forces the Russian interface (the plugin card copy and detail page have Russian versions too) |
| `tokenEstimate` | `cjk` | `cjk`: CJK characters at ~2 chars/token, ASCII at 4; `ascii`: flat 4 chars/token, byte-identical to the host meter |
| `protectedTools` | `['write', 'edit', 'apply_patch']` | Tool protection list: exact names, substrings, or globs (e.g. `mcp__*`); matched calls skip dedup/pruning |
| `protectedFilePatterns` | `[]` | File glob protection list (e.g. `**/AGENTS.md`, `*.env`): matched files skip pruning and sort first in checkpoints |
| `roundInterval` | `50` | Compact every N assistant messages; `0` disables. Any compaction (pressure included) restarts the clock |
| `notice` | `false` | Append a one-line compaction notice to the session (~15–25 tokens of context per row, off by default). `/dcp set notice on` for the session, `notice: true` for persistent |
| `onModelSwitch` | `notice` | After a model switch: `notice` suggests `/dcp compact`; `auto` compacts at the next idle boundary (requires the upstream master switch `auto` on, otherwise degrades to `notice`); `off` disables |
| `modelSwitchMinTokens` | `32768` | Minimum priced context size (measured by the host tokenMeter) for a model switch to fire; `0` disables the gate |
| `mode` | `auto` | Master gate for automatic compaction, `volatile` and hot-switchable: `manual` turns off all four automatic triggers (pressure, overflow recovery, round interval, model switch) and keeps only manual `/dcp compact`; `/compact` is unaffected. Similar in effect to the inherited base-class `auto: false`, but `mode` needs no remount. `/dcp set mode` changes this run only (and survives saves of other keys); the `/dcp status` config line includes `mode=<current value>` |

### Keys forwarded to the upstream compaction-basic engine

| Key | Meaning |
|---|---|
| `thresholdRatio` | Pressure trigger as a fraction of the context window; upstream default 0.8, both mount paths write 0.7 |
| `headroomTokens` | Extra pressure-budget margin (non-negative integer, upstream 0.1.7): pressure ceiling = context window − routed output reservation (`maxTokens`) − this margin; lower it for small-window models |
| `retainRatio` / `retainTokens` | Retained tail (inherited); `thresholdRatio` must stay above `retainRatio` |
| `summarizationProvider` / `summarizationModel` | Upstream LLM summarizer routing — dsh-dcp only compacts deterministically and never calls an LLM, so these keys are unused |
| `maxTokens` | Routed output reservation |
| `compactionRetries` / `maxOverflowRetries` | Upstream retry counts |
| `modelPolicies` | Per-provider/model overrides for the keys above (upstream shape) |
| `auto` | Upstream compaction master switch. Off: the round trigger is not registered and model-switch `auto` degrades to `notice` |

## The /dcp command

| Command | Effect |
|---|---|
| `/dcp` | Compact now (zero LLM); same as `/dcp compact` / `/dcp 压缩` |
| `/dcp prune` / `/dcp 剪枝` | Prune duplicate tool results and stale verbose errors in place (zero LLM) |
| `/dcp context` / `/dcp 上下文` | Show live token breakdown, round count, and reclaimable prune savings |
| `/dcp status` / `/dcp 状态` | Status block: mount location and coexistence state (auto on / paused with reason / off, official engine auto state, who owns `/compact`), current config (the config line includes `mode=<current value>`), compaction/prune counts, tokens saved, per-session overview. In `mode: manual` the auto line reads `auto: off (mode: manual; /dcp compact still works)` |
| `/dcp help` / `/dcp 帮助`, `--help`, `-h` | Print the command grammar |
| `/dcp set <key> <value>` / `/dcp 设置 <key> <value>` | Tune a knob for this session, with a persist hint; `mode` accepts `auto` / `manual` (also `自动` / `手动`, case-insensitive) |

> **Behavior change in 0.11.0**: the bare `/dcp` now compacts instead of showing status; the status output moved to `/dcp status`.

**The eighteen keys `/dcp set` accepts**: `dedup`, `purgeErrors`, `pruneBeforeCompact`, `purgeErrorTurns`, `maxItems`, `maxItemChars`, `maxSummaryTokens`, `language`, `tokenEstimate`, `thresholdRatio`, `headroomTokens`, `retainRatio`, `retainTokens`, `roundInterval`, `notice`, `onModelSwitch`, `modelSwitchMinTokens`, `mode` (`auto` / `manual`, also `自动` / `手动`, case-insensitive; changes current session memory only, and that run value survives saves of other keys). Booleans take `on/off/true/false` (and `开/关/开启/关闭/是/否`); `thresholdRatio` must be in (0, 1] and above `retainRatio`; numeric keys are validated as positive/non-negative integers. Output switches to Chinese when `language: zh` or a Chinese subcommand is invoked. Unknown keys and invalid values return an explanatory error and change nothing.

**Typical output**:

```
> /dcp compact
Compacted 42 history items (~613 tokens) deterministically — no LLM call used.

> /dcp status
dsh-dcp 0.20.0 — deterministic compaction backend (zero LLM summarization calls)
config: dedup=true purgeErrors=true maxItems=10 maxItemChars=200 maxSummaryTokens=2048 language=zh tokenEstimate=cjk protectedTools=[write, edit, apply_patch] thresholdRatio=0.7 roundInterval=50 notice=false onModelSwitch=notice minTokens=32768 mode=auto
stats: 2 compactions, ~666 tokens shadowed, 2 LLM summary calls avoided
per-session: session-1 (2 compactions, ~666 tokens)
last compaction: 2026/12/22 10:00:00
```

- `/dcp compact` prints `No compactable history yet.` when there is nothing to shadow; failures return one of six fixed texts (`busy` / `cancelled` / `changed` / `summary` / `commit` / `persistence`) and leave the conversation unchanged.
- A successful `/dcp set` prints a persist hint: write the same key/value into the `config:` section of the dsh-dcp mount in `~/.dsh/cordis.patch.yml`.
- `/dcp set mode manual|auto` (also `手动` / `自动`, case-insensitive) changes current session memory only and writes no config, and that run value **survives saves of other keys** (unlike the other `/dcp set` keys, whose in-session changes are reset by a later config save); the `/dcp status` config line includes `mode=<current value>`, and `manual` also shows `auto: off (mode: manual; /dcp compact still works)`. To persist, use the Web/Desktop panel, the plugin interface `dshDcp.setMode`, or `mode` in the mount block's `config:`.
- The `status` per-session overview lists every session that has compacted (subagents included, counted independently); disposed sessions drop out automatically, the line is capped at the first 10 sessions with `+N more` for the rest.
- `status` also carries the coexistence lines: mount location (isolated / root / replacement), dsh-dcp automatic-compaction state (on / paused with reason / off), the official engine's automatic-compaction state, and who owns `/compact` (dsh-dcp / official / other / none).

## Trigger mechanics

| Trigger | When | Notes |
|---|---|---|
| Pressure | before every request step | tokens ≥ `thresholdRatio` × context window (bounded by the `headroomTokens` margin); inherited; every committed region counts toward stats |
| Overflow recovery | provider reports a context-window error | inherited |
| Round interval | every `roundInterval` accumulated assistant messages (one = one LLM roundtrip; each tool-iteration response counts) | fires at the first idle boundary after the count is reached (below the pressure threshold too); `busy`/`cancelled` keep the accumulation for the next boundary; `0` disables; requires the upstream master switch `auto` on |
| Model switch | the session's effective provider/model route changes | folds the per-request `request/context` routing snapshot, covering every entry point — TUI `/model`, web clients, changed default-model settings; the first observed request only seeds the baseline |
| Manual | `/dcp`, `/dcp compact`; `/compact` goes to the root-scope engine | `/dcp` and `/dcp compact` anytime (also while paused); `/compact` defaults to the official engine (LLM summary) |

- **`mode: manual`** turns off the four automatic triggers in the table above (pressure, overflow recovery, round interval, model switch) and keeps only manual commands; `/compact` is unaffected (it goes to the root-scope engine). See the `mode` config key.

**Two gates on model switch** (both `notice` and `auto` must pass):

1. **Recency gate**: switches fewer than 10 assistant messages after the session's last committed compaction are ignored — nothing stale to shadow (a constant, deliberately not a config key).
2. **Size gate**: switches while the priced context is below `modelSwitchMinTokens` (default 32768) are ignored; measurement failure fails open (the recency gate still applies). `0` disables the gate.

**Subagents are covered**: in-process subagents (continuable and one-shot children included) dispatch through the same events, so all four automatic triggers count and fire per child session independently; the round trigger counts assistant messages, so a one-shot subagent whose whole run is a single turn (many tool iterations) triggers too.

**Visibility**: after every trigger event an optional one-line notice row is appended (frontends render it collapsed). The row also rides the model request context (~15–25 tokens per compaction), so it is off by default; enable with `notice: true` or `/dcp set notice on`. Copy is fixed per language, e.g. `dcp: compacted 12 history items (~444 tokens, round)` / `dcp: model switched provider/a → provider/b — run /dcp compact first ...`.

## Checkpoint structure

dsh-dcp emits the same section names as the stock compaction-basic, so downstream consumers and a later stock compaction can merge across both: `Primary Request and Intent`, `Key Technical Concepts`, `Files and Code`, `Errors and Fixes`, `Pending Jobs`, `Current Work`, `Next Step`, `Critical Context`.

- The summary budget = min(`maxSummaryTokens`, 45% of the compacted region); over budget it degrades stepwise (items 10→3→2, chars 200→80→60) and finally falls back to a fixed-shape terse summary.
- Still-valid sections of the prior checkpoint (intent/concepts/files/errors/context) are carried forward, merged and order-deduped; file lines merge newest-first.
- Injected context (skill catalogs, AGENTS.md-style instructions, producer snapshots) and compaction notice rows never enter a checkpoint — the host re-sends them every turn, so copying them is pure waste.

## Uninstall

**Bundle path**:

```bash
dsh plugin --profile <name> remove @aiwayds/dsh-dcp
```

The host reconciles automatically: the bundles entry is spliced, the patch layer drops with the package, and the stock `compaction-basic` returns to its defaults (automatic compaction on again). Disabling/unloading aborts in-flight compactions, flushes the affected sessions once, and completes within about 2 seconds.

**Setup-script path**:

```bash
npx dsh-dcp-setup --remove                        # default home patch
npx dsh-dcp-setup --remove --profile tui          # a named profile
npx dsh-dcp-setup --remove /path/to/cordis.patch.yml
```

`--remove` removes the whole setup-written block (including any config you tuned and the official `config: { auto: false }` entry setup added), restoring the official engine's defaults, with the same date-stamped backup (second precision; a same-second repeat gets `-1`, `-2`… instead of overwriting); hand-written mounts (no setup marker comment) are left alone; comments at column 0 or the block baseline, CRLF blank lines and uniformly indented blocks are tolerated; the file is deleted when nothing else remains. Two WARN lines: a leftover `compaction-basic` entry is described by its actual shape — `disabled: true` warns that `/compact` is unavailable, missing `auto: false` warns that the official automatic compaction is on, else it notes the official automatic compaction stays off; remove it by hand if it was not meant for dsh-dcp; another dsh-dcp mount in the same file is untouched.

Removing the package without the reverse step leaves the mount pointing at the vanished absolute install path, and the profile boot fails with module-not-found.

## Bundled skill

The package registers the `dsh-dcp-config` skill (`skills/dsh-dcp-config/SKILL.md`, served via `ctx.skills.registerProvider`): compaction, `/dcp` and tuning questions load the guide automatically, with an `ask_user_question` tuning wizard and the persistent `config:` recipe.

## Interface for plugin authors

Other plugins read and switch `mode` through the entry ctx service `dshDcp`. Do not fetch `ctx.get('dshDcp')` once synchronously in your load function and hold it (dsh-dcp may not be loaded yet, so it is `undefined`): use dependency injection, or fetch it lazily at use:

```js
ctx.inject(['dshDcp'], (ctx) => {
  const dsh = ctx.dshDcp
  const mode = dsh.getMode() // 'auto' | 'manual'
  // await dsh.setMode('manual') // { mode, previous, persisted, reason?, revision? }
})
```

- Service shape: `{ version, getMode(), setMode(mode, { expectedRevision?, persist? }) }`; `setMode` updates memory first, then writes config, returning `persisted` / `reason` / `storage` / `revision`; calls on one engine are serialized (the last call wins) and never remount the engine; `setMode` accepts only lowercase `'auto'` / `'manual'`, invalid `options` throw `invalid-options`; when the engine is unloaded mid-save, a write that succeeded still returns its result (including `storage` and `revision`) without emitting an event, a failed write follows the existing failure rules (no rollback), and `not-loaded` is thrown only when the engine is already unloaded at the start of the call (including queued calls that have not begun executing) (do not swallow it).
- On success the result's `storage` is `'settings'` (written through host `settings`, with `revision`) or `'file'` (the host is unavailable or refused the write, so the `mode:` line under the entry's `config:` is rewritten in the patch file; no `revision`; a rolling backup `cordis.patch.yml.bak.dsh-dcp` is left first; entries written by `npx dsh-dcp-setup` use an absolute path, which the host refuses, so setup installs — home patch or `--profile` — always take the file fallback; after a file-fallback write, the host's settings panel still shows the old value until the next start, while `getMode()` and `/dcp status` show the new value). A flow-style `config`, a duplicated entry or a missing entry returns `persisted: false, reason: 'not-writable'` without touching any file.
- Event `dsh-dcp/mode` (`(mode, previous, { persisted, reason?, storage? })`, `reason` present only when not persisted, `storage` present only when persisted); error codes `invalid-mode` / `invalid-options` / `conflict` / `not-writable` / `not-loaded`; import constants and types from `@aiwayds/dsh-dcp/mode`.
- Full contract, options, error codes, examples and limitations: [mode-interface.en.md](mode-interface.en.md).

## Development

```bash
pnpm install && pnpm test
```

Node requirement: `^24.22.3 || >=26.13.1` (the `engines` field in `package.json`).

## Known boundaries

- **No semantic summarization**: facts that appeared are preserved; code is not "understood". For deep semantic checkpoints keep the stock `compaction-basic`.
- **No re-implementation of what dsh already ships**: tool-result pruning (`compaction-tool-result-pruner`), the `/compact` command and UI checkpoint cards are the host's own.
- **Mounted profiles only**: the web profile mounts neither the TUI nor dsh-dcp and keeps the official backend.

## Coexistence and yielding

- **Install defaults**: the stock `compaction-basic` stays loaded with only `config: { auto: false }`; dsh-dcp registers in an isolated `compaction` scope and does not take the root service name. The root-scope service (the official engine by default) owns `/compact` (LLM summarization); `/dcp` and `/dcp compact` run dsh-dcp's own deterministic compaction.
- **Yielding rule**: when one of dsh-dcp's four automatic triggers (pressure, overflow recovery, round interval, model switch) fires, it checks whether another non-official compaction engine is active; if so, dsh-dcp pauses its automatic compaction (unless that engine's own `config.auto` is explicitly `false`). If the engine's config cannot be read, dsh-dcp conservatively pauses and logs a WARN line. The official engine is excluded from this check. Manual `/dcp compact` keeps working while paused. One log line each when the pause state or the engine it yields to changes (no log spam).
- **Coexisting with other compaction engines (e.g. dsh-live-compact)**: the other engine occupies the root scope and decides for itself whether to replace or disable the official engine — if it disables the official engine, `/compact` lands on it. Engine registration and yielding do not depend on install order; the effective `config` value depends on patch layer order.
- **A patch entry's `config` replaces the whole object; layer order decides effective values**: the `config` on a patch entry replaces the lower-layer entry's `config` wholesale (no merge with lower layers). Layer order: bundle layers (in profile `bundles` order) → profile `cordis.patch.yml` → home patch (`$DSH_HOME/cordis.patch.yml`) → `--patch` arguments. If you write your own `config` for `compaction-basic`, include `auto: false` in it, otherwise the official auto compaction turns back on (startup logs a warning). Use `dsh --profile <name> --dump-config` to check the effective config. Standalone `npx dsh-dcp-setup` writes to the home patch (the last layer), so its `compaction-basic` entry's `config` replaces any `config` you gave the official engine in lower layers (bundle layer / profile patch) — put the official config keys you need into the official entry of the setup block.
- **Legacy replacement mounts are skipped by the patch layer on the current host**: when a patch entry has `id: compaction-basic` but its `name` points at dsh-dcp, the current host (verified on dsh 0.3.0-rc.1; rc.4 not verified) skips the row with the log `patch: name mismatch for "compaction-basic" (expected "@deepseek-ai/dsh-compaction-basic", got "..."), skipping` — the official engine stays enabled, dsh-dcp is not loaded, and the `/dcp` command does not exist. Fix: change that entry's `name` back to `@deepseek-ai/dsh-compaction-basic` and add `config: { auto: false }`, add a separate `- insert:` item mounting `id: dsh-dcp` / `name: '@aiwayds/dsh-dcp'`, and restart dsh. This is not a supported install shape; as a fallback, when the engine does encounter an already-materialized replacement entry it still registers in the root scope and logs a migration warning.
- **Visibility**: `/dcp status` shows the mount location (isolated / root / replacement), automatic compaction state (on / paused with reason / off), the official engine's automatic-compaction state, and who owns `/compact`. The Web/Desktop stats endpoint `/api/dsh-dcp/stats` gains a `coexist` field holding only booleans and enums — no other plugin names or paths.

| Command / trigger | Owner |
|---|---|
| `/compact` | root-scope engine — the official `compaction-basic` (LLM summary) by default; whichever engine replaced it otherwise |
| `/dcp`, `/dcp compact` | dsh-dcp deterministic compaction (works while paused) |
| Pressure / overflow recovery / round interval / model switch | dsh-dcp; paused while another non-official compaction engine is active |

## Startup warnings and what to do

Startup logs may carry the following warnings, each with actionable steps:

- **The official engine's automatic compaction is still on** (both engines would auto-compact) → add `config: { auto: false }` to the `compaction-basic` entry, keeping only its manual `/compact`.
- **No compaction engine occupies the root scope and `/compact` is unavailable** (only for hand-written blocks or a failed automatic migration; old setup blocks are migrated automatically on the first start after upgrading) → change that `compaction-basic` entry to `config: { auto: false }` by hand (remove `disabled: true`), or delete the hand-written line and re-run `npx dsh-dcp-setup` once.
- **Replacement mount detected (engine fallback, only when the entry is already materialized)** → follow the warning: change the `compaction-basic` entry's `name` back to `'@deepseek-ai/dsh-compaction-basic'`, add `config: { auto: false }`, add a separate `- insert:` item mounting `id: dsh-dcp` / `name: '@aiwayds/dsh-dcp'`, and restart dsh. Note the current host skips such a row at the patch layer (log `patch: name mismatch for "compaction-basic" ... skipping`): dsh-dcp is not loaded, `/dcp` does not exist, and this engine warning never fires — apply the manual fix above.
- **Yield pause** → the log `dsh-dcp: automatic compaction paused — another compaction engine is active (...); /dcp compact still works` means another non-official compaction engine is running and dsh-dcp paused its automatic compaction; resuming logs `dsh-dcp: automatic compaction resumed`.

## Upgrading and migrating

From 0.17.x and earlier there is **nothing to do**:

- **Automatic migration on first start**: if `/compact` being unavailable is caused by a mount block written by an older `npx dsh-dcp-setup` (a block carrying the setup marker whose official `compaction-basic` entry is `disabled: true`), the first start after upgrading keeps the pre-upgrade layout (registered on the root scope, `/compact` still works) while migrating the setup-written `compaction-basic` entry's `disabled: true` to `config: { auto: false }` in place in the background, logging one info line naming the migrated file; the next start enters the coexist layout automatically. When the official entry already has a block-form `config:`, `auto: false` is merged into it (as the first sub-key, the user's keys preserved); inline `config: { ... }`, an empty `config:` or a `config:` that already sets `auto` are not changed automatically (the startup warning still gives the manual steps: remove `disabled: true` and add `auto: false` under `config`, or set the existing `auto` to `false`). Dated backup first (second precision, `-1`, `-2`… on collision), only the block setup wrote itself is changed, the rest of the file is untouched, and the write is atomic via a same-directory temp file and rename. When the setup block migrated but another hand-written `disabled: true` entry remains elsewhere in the file, one info line says the setup block was migrated and that the hand-written entry still needs the manual `config: { auto: false }` change; a real post-write verification failure (re-read fails, unparsable, the setup block is still in the old shape) restores the original file from the backup before warning with the manual steps.
- **Only two files are checked**: the current profile's `cordis.patch.yml` and the home patch (`$DSH_HOME/cordis.patch.yml`); when both carry an old block both are migrated, other profiles' patches are never touched. When another compaction engine already holds the root scope dsh-dcp stays isolated but the file is still migrated; one file failing (read-only, …) does not stop the other — the failed file gets a warning plus the manual steps, and the plugin keeps working.
- **Re-running `npx dsh-dcp-setup` still works** (same behavior: idempotent, dated backup, append-only), but is no longer a required upgrade step.
- **Hand-written `disabled: true`** (no setup marker) is not migrated automatically: startup still logs one warning naming `/compact` as unavailable and the manual fix (change that entry to `config: { auto: false }`, removing `disabled: true`; or delete the hand-written line and re-run `npx dsh-dcp-setup`). A failed migration logs the same warning and manual steps.
- **Replacement mounts** are not accepted by the patch layer on the current host: when a patch entry has `id: compaction-basic` but its `name` points at dsh-dcp, the current host (verified 0.3.0-rc.1; rc.4 not verified) skips the row with the log `patch: name mismatch for "compaction-basic" (expected "@deepseek-ai/dsh-compaction-basic", got "..."), skipping` — the official engine stays enabled, dsh-dcp is not loaded, `/dcp` does not exist. Apply the manual fix (official `name` + `config: { auto: false }`, plus a `- insert:` mounting `id: dsh-dcp` / `name: '@aiwayds/dsh-dcp'`) and restart. Already-materialized replacement entries are handled by the engine fallback (root registration + migration warning); not a supported install shape.
