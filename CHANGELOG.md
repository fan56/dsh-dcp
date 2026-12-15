# Changelog

All notable changes to dsh-dcp are documented here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/).

## 0.15.2 (2026-12-15)

### Changed
- **0.3.0-rc.2 wave**: devDependencies exact pins `0.3.0-rc.1` -> `0.3.0-rc.2`; peer ranges unchanged; CI/release host pins and canary PIN moved to `0.3.0-rc.2`; lockfile regenerated from origin/main for the rc.2 closure. Zero runtime/code changes.


## [0.15.0] - 2026-11-30

### Changed

- **Compaction notices are now off by default** (behavior change) — the `dcp: compacted N history items (~X tokens, trigger)` row is no longer appended after every trigger, saving roughly 15–25 tokens of context per compaction. The default was `true` since 0.4.0; after upgrading, opt back in explicitly with `/dcp set notice on` (this session) or `notice: true` in the mount block's `config:` section (persistent). Model-switch suggestion rows are unaffected — they answer only to `onModelSwitch`. `NOTICE_DEFAULT` in `lib/config.js` is now the single source of truth: the resolver default, the plugin schema default (`z.boolean().default(NOTICE_DEFAULT)`), both READMEs and the bundled `dsh-dcp-config` skill all derive from it, closing the same declared-but-default-less schema gap that #1 closed for `protectedTools`.

## [0.14.2] - 2026-11-17

### Added
- npm packaged upgrade regression test (pnpm 11 strictDepBuilds, see dsh-subagent-registry#10).

### Changed
- **0.2.2-rc.2 wave**: every exact `0.2.2-rc.1` dev pin and override rides the host closure to `0.2.2-rc.2` (devDependencies, npm `overrides`, and `pnpm.overrides` — 34 pins). `@deepseek-ai/dsh-invariants` stays at `0.2.0-rc.2`: the rc.2 wave does not republish it (no `0.2.2-rc.2` on the registry), so the old pin remains. Peer floors (`>=0.2.0-rc.2`, cordis `^4.0.2`, schemastery `^3.18.2`) are unchanged — the pre-flight `includePrerelease` semantics already match the new rc. ci.yml / release.yml need no edits: ci.yml already resolves the host closure as newest-of(latest,next) with a prerelease-aware node compare (it adopts `dsh@0.2.2-rc.2` from `next` on its next run) and release.yml carries no host-closure step. `package-lock.json` and `pnpm-lock.yaml` regenerated against registry.npmjs.org (CI installs `pnpm install --frozen-lockfile`, so both locks must move in the same commit — the dsh-tui-pi v1.0.5 lesson). Typecheck clean, 111/0 tests, boot smoke pass (mount → remove lifecycle restores the stock tree).

### Fixed
- **`DcpEngine` inject now explicitly declares `sessionProjections` (#3)** — Cordis array `inject` replaces rather than merges the parent's, so every inherited entry has to be spelled out or parent additions are silently dropped. Added a drift-guard test (`test/inject.test.js`) that turns CI red when compaction-basic grows a new inject entry the child has not copied.

## [0.14.0] - 2026-11-06

### Fixed
- **Write-side tool protection actually engages by default (#1)** — `protectedTools` was declared on the plugin schema without a `.default()`, while the resolver carried the real default `['write', 'edit', 'apply_patch']`. The host materializes a declared-but-default-less schema field as `[]`, which sailed through the resolver's `!== undefined` check and silently overrode the module default — so repeated `write`/`edit`/`apply_patch` calls were folded into the dedup note instead of being protected. The schema and the resolver now share one exported `PROTECTED_TOOLS` constant; the schema default makes the materialized value the documented default, and an explicit `protectedTools: []` still resolves to "protect nothing". Regression-tested: constant identity, explicit-empty semantics, and schema materialization (`test/config.test.js`).
- **Compaction and model-switch notices land in the session again (#2)** — both notice paths called `session.append('user/message', msg)` without the third-argument surface metadata that dsh 0.2.0-rc.2 requires for surface-eligible event types, so the host rejected every append with "requires a surfaceOp marker" and `notice: true` silently degraded to off (the compaction itself was never affected — the calls are wrapped in try/catch and the checkpoint rides the engine's own path). Both call sites now pass `{ surfaceOp: 'append' }`, matching the official `dsh-compaction-basic` checkpoint shape (which uses `replace` for replacement; a notice is an addition). The model-switch, trigger, and compaction-notice session stubs now assert the marker.


### Changed

- Switch license from MIT to Apache-2.0
- **0.2.2-rc.1 wave verification** — devDeps exact pins and both override blocks (`overrides` / `pnpm.overrides`) moved `0.2.1-rc.5` → `0.2.2-rc.1` (`dsh-invariants` stays at `0.2.0-rc.2` — the highest version upstream has ever published, no 0.2.2 release exists, and the src has zero references to it — pure dev-tool pin); the dev-only `@deepseek-ai/cordis`/`@deepseek-ai/schemastery` exact pins moved `4.0.4`/`3.18.2` → `4.1.0`/`3.19.0` (the versions the 0.2.2-rc.1 host closure ships and peer-demands `~4.1.0`/`~3.19.0`). Peer floors untouched. CI dsh install already resolves newest-of(latest/next) with a prerelease-aware compare (it adopts 0.2.2-rc.1 on its next run). `pnpm-lock.yaml` regenerated against registry.npmjs.org. No code changes: the `compaction/*` surface is unchanged in 0.2.2-rc.1 (111 tests + `tsc --noEmit` green against the 0.2.2-rc.1 closure, real-host smoke boot PASS).
- **0.2.1 wave verification** — devDeps exact pins and both override blocks (`overrides` / `pnpm.overrides`) moved `0.2.0-rc.2` → `0.2.1-rc.2` (`dsh-invariants` stays at `0.2.0-rc.2` — no 0.2.1 release exists upstream and the rc.2 host closure no longer depends on it); peer floors untouched. CI dsh install restored to newest-of(latest/next) runtime resolution (reverting the 2026-10-17 pin). No code changes: the `compaction/*` surface is unchanged in 0.2.1 (111 tests + `tsc --noEmit` green against the 0.2.1-rc.2 closure, real-host smoke boot PASS).
- **raise dsh host floor to 0.2.0-rc.2** — devDeps exact pins and both override blocks (`overrides` / `pnpm.overrides`) moved `0.1.7-rc.1` → `0.2.0-rc.2`; peer floors raised to `>=0.2.0-rc.2`; README requirement lines follow. No code changes: the `BasicCompactionEngine` / `isCompactCheckpointSource` / `recover()` surface is unchanged in 0.2.0 (109 tests + `tsc --noEmit` green against the 0.2.0-rc.2 closure).
- **dsh 0.1.7-rc.1 adaptation** — dependency floor raised to `@deepseek-ai/dsh-* >= 0.1.7-rc.1` (devDeps/overrides pinned exact; README requirement lines updated). The engine inherits `BasicCompactionEngine`'s new required `RegionDependencies.recover()` (synchronous `compaction/summary-error` waterfall, default `false` → summarize failure rethrows) and the new three-argument `resolveCompactSpec(policy, contextWindow, reservedCompletionTokens)` unchanged; the reservation reads the routed envelope's `maxTokens`, falling back to the adapter `defaultMaxTokens`, then zero.
- **Message model (0.1.7) touch points** — compaction/model-switch notice rows now carry the producer-owned source `kind: 'dsh-dcp'` (`form: 'notice'`, declared via module augmentation in `lib/sources.d.ts`); the retired `kind: 'plugin'` wrapper is refused by session-log V4 admission. The deterministic summarizer reads tool results from first-class role-`'tool'` messages (required `toolCallId`, message-level `isError`) instead of user-role `'tool-result'` blocks, recognizes prior checkpoints through the official `isCompactCheckpointSource` guard (`kind: 'compact-checkpoint'`), skips both new and V3→V4-migrated (`plugin:dsh-dcp`) notice rows, and drops any producer's `snapshot`-form injected context generically.
- **`headroomTokens` policy key forwarded** — compaction-basic 0.1.7's new pressure key (non-negative integer, default 65536; caps the trigger at context window minus the routed output reservation minus headroom) is accepted by the plugin config, `modelPolicies` entries, and `DcpEngine.Config`, and forwarded verbatim to the parent engine.
- **Plugin Manager metadata.** Added `icon.svg` and `locale/{en,zh}.json` (`meta.title`/`meta.description` per the official `readPluginMeta` contract); `package.json` now declares the `icon` and ships both in the tarball.

### Fixed

- `scripts/compare.mjs` simulation prices role-`'tool'` result messages and emits `compact-checkpoint`-kind synthetic checkpoints, matching the 0.1.7 session shapes.

## [0.11.0] - 2026-09-11

### Changed

- **The bare `/dcp` now compacts** (behavior change) — no-argument invocation runs the same manual deterministic compaction as `/dcp compact` (zero LLM), so the common action takes no subcommand. The previous bare-status behavior moves to `/dcp status`; `help` / `--help` / `-h` print the usage. The registry entry now advertises the verbs through an input hint (`[compact|status|help|set <k> <v>]`) and its description says what the bare command does. `/dcp set` is unchanged. Both READMEs gained an upgrade note; the bundled `dsh-dcp-config` skill and the `dsh-dcp-setup` post-install hint (`/dcp status` to verify — the bare command would compact) follow the new grammar.

## [0.10.0] - 2026-09-10

### Added

- **Model-switch compaction prompt** — the engine now folds the per-request `request/context` routing snapshot per session (provider or model change alone counts, first request only seeds the baseline), covering every switch entry point: TUI `/model`, web clients, changed default-model settings. New config key `onModelSwitch: 'notice' | 'auto' | 'off'` (default `notice`): `notice` appends one collapsed row suggesting `/dcp compact` first (deterministic, zero LLM) to shadow the old model's history and save tokens; `auto` compacts at the session's next idle boundary through the same seam as the round trigger (label `model-switch`, shared single-flight, `busy`/`cancelled` retry at the next boundary, other failures warn and drop — the pressure trigger remains the safety net); `off` is silent. Two gates guard every mode: switches within 10 assistant messages of the session's last committed compaction are ignored (a guard-rail constant, not a config key — nothing stale has accumulated to shadow), and the new `modelSwitchMinTokens` (default `32768`, `0` disables) requires the host-metered priced surface (`tokenMeter.measure().surfaceTokens`) to reach a floor before a switch is worth announcing — measurement failure fails open. `auto: false` downgrades `auto` to `notice`. Subagent sessions fold independently, mirroring the round trigger's stance. Switch rows answer only to `onModelSwitch`, compaction rows only to `notice`. `/dcp set onModelSwitch <off|notice|auto>` and `/dcp set modelSwitchMinTokens <n>` adjust them in-session; both keys are documented in both READMEs and the bundled `dsh-dcp-config` skill wizard.

### Changed

- The per-session assistant-message counter is now registered unconditionally instead of only under `auto: true`: the model-switch recency gate reads it, and `/dcp set roundInterval N` can arm the round trigger mid-session even when counting started disabled. `auto: false` still registers no automatic compaction paths. No observable trigger behavior change for existing configs.

## [0.9.1] - 2026-09-09

### Changed
- The bundled skill is renamed `dsh-dcp` → `dsh-dcp-config` (ecosystem-wide convention: config/usage-guide skills end with `-config`). Bundled skills are registered in-process with zero on-disk footprint — updating the package and restarting dsh migrates the name automatically; the old `/dsh-dcp` slash invocation stops resolving. README skill mentions updated.

## [0.9.0] - 2026-09-08

### Added

- **Bundled usage/config skill** — the plugin now registers a `dsh-dcp` skill (`skills/dsh-dcp/SKILL.md`, served through `ctx.skills.registerProvider`, same mechanism as dsh-llm-proxy/dsh-vault). When a session touches compaction tuning, `/dcp`, or persistent dcp configuration, the agent loads the guide automatically: the ten `/dcp set` keys, the `config:` section of the cordis.patch.yml mount block (managed by `dsh-dcp-setup`), an interactive `ask_user_question` tuning wizard (expectation first, then map to keys), the four trigger kinds (pressure/overflow/round/manual), and the per-session subagent counting. The hardcoded routing description is asserted verbatim against the packaged frontmatter by the new anti-drift test (`test/skill.test.mjs`).

## [0.8.0] - 2026-09-05

### Added
- **`dsh-dcp-setup --remove`** — the reverse of the mount operation (same target forms: default home patch, `--profile <name>`, or an explicit file path). It strips only the setup-written mount block (marker-identified, user-tuned config included), backs the file up date-stamped first, and deletes the file when nothing else remains. Uninstalling the package without this step left the mount pointing at the vanished absolute entry path, failing the profile boot with module-not-found.

### Changed
- The `compaction-basic` disable row now carries a `name` guard (`@deepseek-ai/dsh-compaction-basic`) — a future host rename skips the row with a loader warning instead of silently disabling an unrelated component (the same pattern dsh-tui-pi's patch uses).
- The boot smoke drives the full setup mount → compose → remove lifecycle against a real host and asserts the recomposed tree returns to stock; uninstall sections added to both READMEs.
