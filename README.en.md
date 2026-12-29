<div align="center">
  <img src="icon.svg" width="72" height="72" alt="dsh-dcp icon">

  # dsh-dcp

  **Deterministic context-compaction backend for dsh (DeepSeek Harness): compaction without an LLM call, reproducible output, verbatim Chinese — works out of the box.**

  [![npm](https://img.shields.io/npm/v/@aiwayds/dsh-dcp.svg?label=npm)](https://www.npmjs.com/package/@aiwayds/dsh-dcp)
  [![requires dsh](https://img.shields.io/badge/dsh-%3E%3D0.4.0--rc.1-2A7BFF.svg)](https://github.com/deepseek-ai/deepseek-harness)

  [简体中文](README.md) · **English**
</div>

<div align="center">
  <h3>Found it useful? <a href="https://github.com/fan56/dsh-dcp/stargazers">Give it a Star on GitHub</a><br>Follow the author on <a href="https://xhslink.cn/o/Qf1iWPJZiM">Xiaohongshu</a></h3>
</div>

## Highlights

- **Zero LLM calls.** dsh-dcp compacts deterministically on its own: no model rewrite of old history — compaction is instant and costs no extra tokens.
- **Coexists with the official and other compaction engines.** The stock `compaction-basic` stays loaded with only its automatic compaction switched off, and dsh-dcp registers in an isolated scope; it yields to other compaction engines. Engine registration and yielding do not depend on install order (`config` values depend on patch layer order — see below).
- **Reproducible.** The same conversation always yields the same checkpoint — diffable, regression-testable.
- **CJK-friendly.** User text, paths, commands and errors are kept verbatim, not re-transcribed into English; tokens are priced at real CJK density, so Chinese sessions are not starved of budget.
- **Inherits all official safety.** Pressure triggers, retained tail, transaction locks and tool-pairing boundaries are dsh's own machinery, and the checkpoint format stays mutually compatible with the stock backend.
- **Five automatic triggers.** Pressure, overflow recovery, round interval, model switch, manual — pressure/overflow are inherited; round interval and model switch are new in this plugin; subagent sessions count and fire independently.
- **One `/dcp` command (English & Chinese).** Bare `/dcp` compacts now; supports `compact|压缩`, `prune|剪枝`, `context|上下文`, `status|状态`, `help|帮助`, and `set|设置 <key> <value>` (eighteen knobs, including `mode`; Chinese boolean aliases included). Replies in Chinese when `language: zh` or when a Chinese subcommand is used.
- **Web & Desktop config page (sidebar entry).** Configuration lives only under the left sidebar **DCP** / **DCP 压缩** entry (three tabs: Status / Compaction strategy / Protection & advanced); the Plugins → dsh-dcp page shows the plugin's package detail (documentation, version, source) with no configuration controls. View live stats, apply one-click presets, and edit trigger/pruning/density/protection settings with instant volatile hot-reload — no restart required.
- **Zero-LLM pre-compaction pruning.** On pressure/overflow, duplicate tool outputs and stale verbose errors are pruned first (respecting `protectedTools` and `protectedFilePatterns`); if pressure drops below threshold, full summarization is skipped altogether.
- **Ask the agent instead.** The bundled `dsh-dcp-config` skill loads automatically when you ask the agent to tune compaction, with an interactive tuning wizard.

## Effects

| | Stock compaction-basic | dsh-dcp |
|---|---|---|
| Summarization | LLM rewrite per compaction | deterministic code extraction |
| LLM calls per compaction | 1 | **0** |
| Determinism | may differ run to run | identical input → identical output |
| Summary content | semantic prose | verbatim hard facts (paths/commands/errors/todos/user text) |
| Chinese | model re-transcribes | kept verbatim + CJK-aware pricing |
| Triggers/retention/overflow/safety | official | inherited |
| Checkpoint format | official | compatible (mutually mergeable) |

A checkpoint compacted from a real session (Chinese content kept verbatim):

```
## Primary Request and Intent
- 帮我把登录页的重定向 bug 修掉

## Files and Code
- /app/src/auth/login.ts — W×1 R×1

## Errors and Fixes
- bash: FAIL src/auth.test.ts

## Pending Jobs
- add regression test

## Critical Context
- dsh-dcp 确定性压缩了 12 条消息 / 8 次工具调用（未调用 LLM 摘要）
```

It borrows the dedup / error-purge / `/dcp` / technical-summary ideas from [opencode-dcp](https://github.com/Opencode-DCP/opencode-dynamic-context-pruning), re-implemented against dsh's compaction seam.

## Install

Requires **dsh >= 0.4.0-rc.1** (peer range `>=0.4.0-rc.1 <0.5.0`). Pick one path:

**Bundle path (recommended)** — the mount happens automatically with `dsh plugin add`:

```bash
dsh plugin add @aiwayds/dsh-dcp
```

When pairing with [dsh-tui-pi](https://www.npmjs.com/package/@aiwayds/dsh-tui-pi), dsh-dcp already rides along as a dependency — no separate install needed.

**Standalone** — no bundle, write the patch file directly:

```bash
npm i @aiwayds/dsh-dcp
npx dsh-dcp-setup                   # safe script: date-stamped backup → append-only → idempotent
```

Restart dsh after installing. dsh-dcp only affects profiles that mount it; unmounted profiles (such as web) keep the official backend and are unaffected.

Both paths write the same shape: the stock `compaction-basic` stays loaded with `config: { auto: false }` (only its automatic compaction off, so `/compact` remains the official LLM summarizer), plus a separate `id: dsh-dcp` entry registering dsh-dcp in an isolated `compaction` scope without taking the root service name.

**Upgrade note**: from 0.17.x and earlier there is **nothing to do**. On the first start after upgrading, if `/compact` being unavailable is caused by a mount block written by an older `npx dsh-dcp-setup` (a block carrying the setup marker whose official `compaction-basic` entry is `disabled: true`), this run keeps the pre-upgrade layout (registered on the root scope, `/compact` still works) while migrating that block in place in the background to `config: { auto: false }` (dated backup first, only the setup-written block is touched, atomic write) and logging one info line naming the migrated file; the next start enters the coexist layout automatically. Only the current profile's `cordis.patch.yml` and the home patch (`$DSH_HOME/cordis.patch.yml`) are checked; when both carry an old block both are migrated; when another compaction engine already holds the root scope dsh-dcp stays isolated but the file is still migrated. Hand-written `disabled: true` entries without the setup marker are not migrated — startup still logs a warning with the manual steps (change that entry to `config: { auto: false }`); a failed migration (read-only file, …) also logs a warning with the manual steps (change that entry to `config: { auto: false }`: edit the file directly, or rerun `npx dsh-dcp-setup` once it is writable); when the setup block migrated but another hand-written `disabled: true` entry remains, one info line says so and gives the manual change, and a real post-write verification failure restores the original file from the backup before warning; the plugin keeps working. Re-running `npx dsh-dcp-setup` still works, but is no longer required.

## Coexisting with other compaction engines

- **Two manual commands, two owners**: `/compact` goes to the engine in the root scope — the official engine by default (LLM summarization); `/dcp` and `/dcp compact` run dsh-dcp's own deterministic compaction.
- **Yielding rule**: when one of dsh-dcp's four automatic triggers (pressure, overflow recovery, round interval, model switch) fires, it checks whether another non-official compaction engine is active; if so, dsh-dcp pauses its automatic compaction (unless that engine's own `config.auto` is explicitly `false`). The official engine is excluded from this check (it is meant to coexist). Manual `/dcp compact` keeps working while paused. One log line each when the pause state or the engine it yields to changes.
- **Coexisting with other compaction engines (e.g. dsh-live-compact)**: the other engine occupies the root scope and decides for itself whether to replace or disable the official engine — if it disables the official engine, `/compact` lands on it. Engine registration and yielding do not depend on install order; the effective `config` value depends on patch layer order.
- **A patch entry's `config` replaces the whole object; layer order decides effective values**: the `config` on a patch entry replaces the lower-layer entry's `config` wholesale (no merge with lower layers). Layer order: bundle layers (in profile `bundles` order) → profile `cordis.patch.yml` → home patch (`$DSH_HOME/cordis.patch.yml`) → `--patch` arguments. If you write your own `config` for `compaction-basic`, include `auto: false` in it, otherwise the official auto compaction turns back on (startup logs a warning). Use `dsh --profile <name> --dump-config` to check the effective config. Standalone `npx dsh-dcp-setup` writes to the home patch (the last layer), so its `compaction-basic` entry's `config` replaces any `config` you gave the official engine in lower layers (bundle layer / profile patch) — put the official config keys you need into the official entry of the setup block.
- **DSH 0.4 Web/Desktop preset limitation**: `dsh-web-app` disables host-level `compaction-basic` / `command-compact` and mounts a separate `compaction-basic` (default `auto: true`, `thresholdRatio: 0.9`) inside each preset's (`standard`, `ptc`, `chat`, `minimal`, …) isolated `compaction` group. Because Cordis patches do not descend into an `@deepseek-ai/dsh-agent-preset` row's `config.plugins`, the bundle patch cannot disable preset-local `auto` without replacing whole preset definitions. `/compact` keeps working inside presets and is reported as the official engine in the Status card and `/dcp status`; under normal pressure dsh-dcp's default `thresholdRatio: 0.7` runs before `0.9`, while model switches, context overflows, raising `thresholdRatio`, or `manual` mode can still trigger the preset's official engine unless you override the preset definition yourself.
- **Legacy replacement mounts are skipped by the patch layer on the current host**: when a patch entry has `id: compaction-basic` but its `name` points at dsh-dcp, the current host (verified on dsh 0.3.0-rc.1; rc.4 not verified) skips the row with the log `patch: name mismatch for "compaction-basic" (expected "@deepseek-ai/dsh-compaction-basic", got "..."), skipping` — the official engine stays enabled, dsh-dcp is not loaded, and the `/dcp` command does not exist. Fix: change that entry's `name` back to `@deepseek-ai/dsh-compaction-basic` and add `config: { auto: false }`, add a separate `- insert:` item mounting `id: dsh-dcp` / `name: '@aiwayds/dsh-dcp'`, and restart dsh. This is not a supported install shape; as a fallback, when the engine does encounter an already-materialized replacement entry it still registers in the root scope and logs a migration warning.
- **`/dcp status` gains a few lines**: mount location (isolated / root / replacement), automatic compaction state (on / paused with reason / off), the official engine's automatic-compaction state, and who owns `/compact`. The Web/Desktop stats endpoint `/api/dsh-dcp/stats` gains a `coexist` field holding only booleans and enums — no other plugin names or paths.
- **Unloading/disabling the plugin**: in-flight compactions are aborted, affected sessions are flushed once, and the whole cleanup is bounded to about 2 seconds.

| Command / trigger | Owner |
|---|---|
| `/compact` | root-scope engine — the official `compaction-basic` (LLM summary) by default; whichever engine replaced it otherwise |
| `/dcp`, `/dcp compact` | dsh-dcp deterministic compaction (works while paused) |
| Pressure / overflow recovery / round interval / model switch | dsh-dcp; paused while another non-official compaction engine is active |

## Automatic compaction mode: auto / manual

The `mode` config key (default `auto`) is the master gate for dsh-dcp's four automatic triggers (pressure, overflow recovery, round interval, model switch); it is volatile and hot-switchable:

- **`auto`**: all four automatic triggers run as usual.
- **`manual`**: all four automatic triggers are off; only manual `/dcp compact` remains (`/dcp prune` and `/dcp set` still work); `/compact` is unaffected (it belongs to the official engine). Entering `manual` (including a config that is already `manual` at startup) logs `dsh-dcp: automatic compaction is off (mode: manual); /dcp compact still works`; switching back to `auto` later logs `automatic compaction resumed`. The coexistence `coexist.pauseReason` reports `manual` when `manual` and another engine both hold (`manual` wins).
- **Session switch**: `/dcp set mode manual` / `/dcp set mode auto` (also `手动` / `自动`, case-insensitive) changes this run only, without writing config, and that run value **survives saves of other config keys** (other `/dcp set` keys are reset by a later config save — existing behavior); the config line of `/dcp status` includes `mode=<current value>`, and `manual` shows `auto: off (mode: manual; /dcp compact still works)` (Chinese `自动压缩：关（mode: manual；/dcp compact 仍可用）`). `setMode()` accepts only lowercase `'auto'` / `'manual'`.
- Similar in effect to the inherited base-class `auto: false`, except `mode` is volatile: saving it in the panel or calling `setMode` hot-switches without remounting the engine.
- **How `setMode` persists**: by default it goes through the host `settings` path (bundle installs); on success the result and event carry `storage: 'settings'` and a `revision`. When the host's `settings.mutate` is unavailable or refuses the write (anything other than a revision conflict), dsh-dcp rewrites the `mode:` line under the `config:` of its own entry in the patch file directly (leaving one rolling backup `cordis.patch.yml.bak.dsh-dcp`, overwritten each time); the result and event carry `storage: 'file'` and no `revision`. The change takes effect immediately for this run, and from the file on the next start. After a file-fallback write, the host's settings panel still shows the old value until the next start (`getMode()` and `/dcp status` show the new value). Entries written by `npx dsh-dcp-setup` use an absolute entry path, which the host refuses to write, so setup installs (home patch or `--profile`) always take the file fallback. If the entry's `config` is flow-style, the entry appears more than once, or the entry cannot be found, nothing can be written: `persisted: false, reason: 'not-writable'` (`persist: 'required'` throws) and no file is touched. See [docs/mode-interface.en.md](docs/mode-interface.en.md).

## For plugin authors: the `dshDcp` service

dsh-dcp exposes a switch interface on the entry ctx so other plugins can read and switch `mode`:

```js
// Do not fetch ctx.get('dshDcp') once in your load function and hold it
// (dsh-dcp may not be loaded yet); use dependency injection, or fetch
// ctx.get('dshDcp') lazily at each use.
ctx.inject(['dshDcp'], (ctx) => {
  const dsh = ctx.dshDcp
  const mode = dsh.getMode() // 'auto' | 'manual'
  // await dsh.setMode('manual') // { mode, previous, persisted, reason?, revision?, storage? }
})
```

- Service shape: `{ version, getMode(), setMode(mode, { expectedRevision?, persist? }) }`; `setMode` calls on one engine are serialized (the last call wins) and never remount the engine; invalid options/mode throw `invalid-options` / `invalid-mode`; `not-loaded` is thrown only when the engine was already unloaded when the call started (including a queued call that had not started yet) (do not swallow it; an unload mid-save after a successful write still returns the result, including `storage` and `revision`, and emits no event); log the result according to `persisted` / `storage` and restore in the `ctx.effect` cleanup.
- Event `dsh-dcp/mode` (`(mode, previous, { persisted, reason?, storage? })`, `reason` present only when not persisted, `storage` present only when persisted); error codes `invalid-mode` / `invalid-options` / `conflict` / `not-writable` / `not-loaded`; import constants and types from `@aiwayds/dsh-dcp/mode`.
- Full contract, options, error codes, examples and known limitations: [docs/mode-interface.en.md](docs/mode-interface.en.md).

## Turn it on

It works right after install (defaults are usable) — compaction happens automatically on five triggers:

| Trigger | Default behavior |
|---|---|
| Pressure | compacts at 70% of the context window (mount default `thresholdRatio: 0.7`) |
| Overflow recovery | compacts when the provider reports a context-window error (inherited) |
| Round interval | every 50 assistant messages (`roundInterval`, 0 disables) |
| Model switch | appends one row suggesting `/dcp compact` first (`onModelSwitch`; also `auto` / `off`) |
| Manual | `/dcp`, `/dcp compact` anytime; `/compact` goes to the root-scope engine (the official one by default) |

## Use the summarizer as a library

The compaction core `summarizeDeterministically` is exported as a pure function from `@aiwayds/dsh-dcp/summarizer`: identical input always yields identical output, zero LLM calls, no activated dsh-dcp plugin, and no Cordis at runtime. The `dcp` argument may be omitted or partial (omitted fields take package defaults), and the third argument accepts a custom token estimator. See the [summarizer contract](docs/summarizer-contract.en.md) for inputs, return shape, budget boundary, and errors.

```js
import { summarizeDeterministically } from '@aiwayds/dsh-dcp/summarizer'

const { summary } = summarizeDeterministically(
  { messages },
  { language: 'zh', maxSummaryTokens: 1024 },
)
const text = summary[0].text
```

## More details

- **Full config table, `/dcp` command reference, trigger mechanics, uninstall and known boundaries** — [English](docs/configuration.en.md) · [简体中文](docs/configuration.md)
- **The `dshDcp` service for plugin authors and the `@aiwayds/dsh-dcp/mode` export** — [English](docs/mode-interface.en.md) · [简体中文](docs/mode-interface.md)
- **No semantic summarization**: dsh-dcp preserves facts that appeared; it does not "understand" code. For deep semantic checkpoints, keep the stock `compaction-basic`. `/compact` goes to the engine in the root scope (the official `compaction-basic` by default), and checkpoint cards and basic size-based tool-result truncation remain host-owned; dsh-dcp adds zero-LLM duplicate and stale-error surface pruning.

<div align="center">
  <h3>Found it useful? <a href="https://github.com/fan56/dsh-dcp/stargazers">Give it a Star on GitHub</a><br>Follow the author on <a href="https://xhslink.cn/o/Qf1iWPJZiM">Xiaohongshu</a></h3>
</div>

---

Licensed under the [Apache 2.0-NC License](./LICENSE) (identifier: LicenseRef-Apache-2.0-NC; NC = No Claude, not Non-Commercial). Source-available, not OSI-approved open source. The license text comes from [try-works/apachenc](https://github.com/try-works/apachenc) with its optional automated-agent notice removed. Copyright 2026 fan56.
