# Changelog

All notable changes to dsh-dcp are documented here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/).

## [Unreleased]

### Changed
- Switch license from Apache-2.0 to Apache 2.0-NC (source-available, No Claude exclusion; see LICENSE).

## [0.23.1] - 2026-12-29

### Fixed
- **False red `/compact` status under DSH 0.4 Web/Desktop presets (`lib/coexist.js`)** — `buildStatusSnapshot` now falls back to active preset-scoped official `compaction-basic` providers when the root compaction scope is empty (consistent with `buildCoexistFacts` and `officialAutoState`), so the Status card and `/dcp status` report `official` instead of red `none` (Refs #27). Root-scoped providers still take precedence, and non-active preset providers or scan errors continue to report `none`.

### Changed
- **Documented DSH 0.4 Web/Desktop preset limitation (`README.md`, `README.en.md`)** — noted that `dsh-web-app` disables root `compaction-basic`/`command-compact` and mounts isolated preset-local instances whose `auto` setting cannot be patched by a bundle without replacing entire preset definitions.

## [0.23.0] - 2026-12-29

### Added
- **Russian interface language (`client/index.js`, `locale/ru.json`, `detail/DETAIL.ru.md`)** — Russian copy for the sidebar panel, settings page and sidebar label (`client/index.js`), plus the plugin card copy (`locale/ru.json`) and detail page (`detail/DETAIL.ru.md`). Follows the dsh language automatically when it is set to Русский; `uiLanguage: ru` also forces it. Russian copy contributed by external contributor @VallCrouge in #25, with a few wording adjustments after review.
- **`uiLanguage` option (`auto` / `zh` / `en` / `ru`, default `auto`)** — a segmented interface-language control on the Settings tab (Compaction strategy page, right after the Language control) and the same key in the config file; it cannot be changed with `/dcp set`. `auto` follows the dsh language, an explicit value overrides this plugin's own panel only; it does not affect `language`, which stays the output language for summaries and notices.

## [0.20.1] - 2026-12-25

### Changed
- **Structured Runtime & Coexistence card on the Status tab (`client/index.js`)** — replaced the bare coexistence text hint with a structured definition-list card showing automatic compaction state with status badge and dot, `/compact` handler ownership, official engine auto-compaction state, and mount mode (isolated / replacement / root). Keeps `section[data-section]` unchanged and hides the card cleanly when `coexist` is absent.
- **Manual mode feedback and quick jump (`client/index.js`)** — added an inline warning notice beneath the `mode` control when `mode === 'manual'`, visually muted the five automatic trigger rows (`thresholdRatio`, `headroomTokens`, `roundInterval`, `onModelSwitch`, `modelSwitchMinTokens`) while keeping inputs editable and leaving retained-tail settings unmuted, and added an "Adjust in Strategy" button on the coexistence card (only when paused by manual mode) that jumps to the Compaction strategy tab and focuses the active `mode` button.
- **Semantic tokens and bilingual copy (`client/index.js`)** — added light/dark `--dcp-ok-bg`, `--dcp-warn`, and `--dcp-warn-bg` tokens and 23 synchronized zh/en dictionary entries (keeping all existing keys intact).
- **Regression tests (`test/client.test.js`)** — expanded coexistence card coverage (all `auto`/`pauseReason`/`compactEngine`/`officialAuto`/`mount` states and legacy fallbacks), added quick-jump focus test, manual-mode notice/muted test, and a CSS `:where()` descendant reset & token regression check (454/454 unit tests, 36/36 light/dark host-harness contrast checks ≥ 4.5:1, 4/4 isolated mutation checks).

### Fixed
- **Missing `/compact` ownership display for the official engine (`client/index.js`)** — handled `compactEngine === 'official'` explicitly (`官方引擎（compaction-basic）` / `Official engine (compaction-basic)`) instead of silently omitting it.
- **Status card wrapping alignment (`client/index.js`)** — widened the coexistence definition-list label column (`132px`, narrow `120px`) to prevent orphan character wrapping on Chinese labels, and top-aligned status dots (`align-items: flex-start`) so multi-line status values stay anchored to the first line.

## [0.20.0] - 2026-12-24

### Added
- **`mode` config key (`auto` default / `manual`)** — a volatile, hot-switchable master gate for dsh-dcp's four automatic triggers (pressure, context-overflow recovery, round interval, model switch). `manual` turns all four automatic triggers off and keeps only manual `/dcp compact` (`/dcp prune` and `/dcp set …` still work); `/compact` is unaffected (it belongs to the root-scope engine). Effect is close to the inherited base-class `auto: false`, except `auto: false` is not volatile and needs a remount. Entering `manual` logs `dsh-dcp: automatic compaction is off (mode: manual); /dcp compact still works`; returning to `auto` logs `dsh-dcp: automatic compaction resumed`.
- **`/dcp set mode manual|auto`** (also accepts `手动` / `自动`, case-insensitive) — changes the mode for the current run only (the run value survives saves of other keys); `/dcp status` now reports `自动压缩：关（mode: manual；/dcp compact 仍可用）` / `auto: off (mode: manual; /dcp compact still works)` in `manual` mode.
- **`dshDcp` service and `dsh-dcp/mode` event for plugin authors** — the entry ctx provides `ctx.get('dshDcp')` → `{ version, getMode(), setMode(mode, { expectedRevision?, persist? }) }`; `setMode` updates memory first, then persists via host `settings.mutate`, and returns `{ mode, previous, persisted, reason?, revision?, storage? }`; errors `invalid-mode` / `invalid-options` / `conflict` / `not-writable` / `not-loaded`. `setMode` calls are serialized per engine and never remount the engine; the `persist: false` and `/dcp set mode` run values survive saves of other config keys. Full contract: `docs/mode-interface.md` / `docs/mode-interface.en.md`.
- **`setMode` patch-file fallback and the `storage` field** — when the host `settings.mutate` is unavailable or refuses the write (anything other than a revision conflict), dsh-dcp adds or replaces the `mode:` line under its own entry's `config:` in the active patch file (current profile patch, then home patch), leaving one rolling backup `cordis.patch.yml.bak.dsh-dcp` (overwritten each time) and writing atomically. The result and the `dsh-dcp/mode` event gain an optional `storage`: `'settings'` for a successful host write (with `revision`), `'file'` for the file fallback (no `revision`; effective for this run immediately, from the file on the next start). A flow-style `config`, a duplicated entry or a missing entry reports `persisted: false, reason: 'not-writable'` (`persist: 'required'` throws and rolls back) without touching any file. Setup-written entries use an absolute entry path, which the host refuses to write, so `npx dsh-dcp-setup` installs (home patch or `--profile`) take the file fallback while bundle installs use the host path.
- **Automatic migration of mounts written by an older setup** — upgrading from 0.17.x and earlier needs no user action. On the first start, when `/compact` is unavailable because an old `npx dsh-dcp-setup` block (setup marker, official `compaction-basic` with `disabled: true`) is present in the current profile's `cordis.patch.yml` or `$DSH_HOME/cordis.patch.yml`, this run keeps the pre-upgrade layout (root registration, `/compact` works) and asynchronously rewrites that block in place to `config: { auto: false }` (dated backup, only the setup-written block touched, atomic write), logging one info line; the next start enters the coexist layout. Both files migrate when both carry an old block; an occupied root scope keeps dsh-dcp isolated but the file is still migrated. Hand-written `disabled: true` blocks (no setup marker) are not migrated and still produce the startup warning with manual steps; a failed migration (e.g. read-only file) also warns with the manual steps and the plugin keeps working. Re-running `npx dsh-dcp-setup` still works but is no longer required.
- **`./mode` package export and type declarations** — `@aiwayds/dsh-dcp/mode` exports the runtime constants (`DCP_MODES`, `DCP_SERVICE_NAME`, `DCP_MODE_EVENT`, `DCP_MODE_KEY`, `DCP_MODE_FIELDS`, `DCP_MODE_REASONS`, `DCP_MODE_ERROR_CODES`, `DcpModeError`, `parseDcpMode`) and `types/mode.d.ts` (`tsconfig.types.json` typecheck).

### Changed
- **Web / Desktop config panel** — new segmented `mode` field (auto / manual) at the top of the Compaction strategy tab; presets reset `mode` to `auto`; the Status tab renders a runtime line from `/api/dsh-dcp/stats` `coexist` (`auto: on` / `paused` with reason / `off`, plus who owns `/compact` when not the official engine) and hides it when `coexist` is absent. The sidebar field count grows from 21 to 22.
- **Documentation** — both READMEs, `docs/configuration.md` / `.en.md`, the bundled `dsh-dcp-config` skill, and the package detail docs (`detail/DETAIL.md` / `.zh.md`) describe the `mode` switch, the `dshDcp` service and the interface docs; the upgrade, configuration and interface docs also cover the automatic upgrade migration and the `setMode` patch-file fallback (`storage`).

### Known limitation
- **`setMode` file fallback cannot write every patch shape** — setup-written entries (`npx dsh-dcp-setup`, home patch or `--profile`) use an absolute entry path, so the host refuses `settings.mutate` (`Configuration for "dsh-dcp" is overridden by a home patch or command-line overlay`) and `setMode` uses the patch-file fallback (`storage: 'file'`, no `revision`). A flow-style `config` (`config: { ... }`), a duplicated entry or a missing entry cannot be rewritten and report `persisted: false, reason: 'not-writable'`. Bundle installs (`dsh plugin add @aiwayds/dsh-dcp`) use the host path (`storage: 'settings'`, with `revision`).

## [0.19.0] - 2026-12-24

> **Upgrade note (from 0.17.x and earlier).** Bundle installs need no action — upgrading the package ships the new patch. Standalone setup installs (`npx dsh-dcp-setup`) must re-run the same setup command once: it migrates the setup-written `compaction-basic` entry from `disabled: true` to `config: { auto: false }` in place (merges `auto: false` into an existing `config:` block when the official entry already has one; dated backup first; safe to repeat; blocks with an inline `config`, an empty `config:` or an existing `auto` are left untouched with manual instructions). Until you re-run it, the official engine stays disabled while dsh-dcp now lives in its isolated scope, so **`/compact` is unavailable** (startup logs a warning explaining what to do); dsh-dcp's automatic compaction and `/dcp compact` keep working. Hand-written `disabled: true` entries without the setup marker are not auto-migrated — setup only migrates blocks it wrote itself, and explicitly warns (with the entry's line) that the official entry is still disabled, that `/compact` is unavailable, and how to fix it by hand (replace `disabled: true` with `config: { auto: false }`).
>
> **Note (0.20.0 and later).** Re-running setup is no longer required: the first start after upgrading migrates an old setup-written block automatically (this run registers on the root scope, the block is rewritten in place after a dated backup, one info line is logged); only hand-written `disabled: true` entries or a failed migration still need the manual fix.

### Added
- **Coexistence with the official compaction engine** — the package `cordis.patch.yml` (bundle) and `npx dsh-dcp-setup` (standalone) now keep the official `compaction-basic` entry loaded with `config: { auto: false }` (only its automatic compaction switched off) and insert a separate `id: dsh-dcp` entry. dsh-dcp registers the `compaction` service in an isolated scope (`ctx.isolate('compaction')`) and no longer takes the root service name.
- **Yielding to other compaction engines** — the four automatic triggers (pressure, overflow recovery, round interval, model switch) check at fire time whether another non-official compaction engine is active; if so, dsh-dcp pauses its automatic compaction, unless that engine's own `config.auto` is explicitly `false`. The official engine is excluded from this check because it is meant to coexist. Manual `/dcp compact` keeps working while paused. One log line each when the pause state or the engine it yields to changes.
- **Coexistence with other compaction engines (e.g. `dsh-live-compact`)** — whichever engine occupies the root scope owns `/compact`; the other engine decides whether to replace or disable the official engine (if it disables the official engine, `/compact` lands on it). Engine registration and yielding do not depend on install order; a patch entry's `config` replaces the whole object (no merge with lower layers), so effective values depend on layer order: bundle → profile patch → home patch → `--patch`.
- **`/dcp status` coexistence lines and `/api/dsh-dcp/stats` `coexist` field** — status now reports the mount location (isolated / root / replacement), automatic compaction state (on / paused with reason / off), the official engine's automatic-compaction state, and which engine owns `/compact`. The Web/Desktop stats endpoint gains a `coexist` object holding only booleans and enums (no other plugin names or paths).
- **Bounded unload cleanup** — disabling or uninstalling the plugin aborts in-flight compactions, flushes the affected sessions once, and completes within about 2 seconds.

### Changed
- **Legacy replacement mounts are skipped by the patch layer on current hosts** — on the verified host (dsh 0.3.0-rc.1; rc.4 not verified), a patch entry with `id: compaction-basic` whose `name` points at dsh-dcp is skipped at the patch layer with `patch: name mismatch for "compaction-basic" ..., skipping`: the official engine stays enabled, dsh-dcp is not loaded, and `/dcp` does not exist. The documented fix is to restore the official `name` plus `config: { auto: false }` and add a separate `- insert:` item mounting `id: dsh-dcp` / `name: '@aiwayds/dsh-dcp'`. This is not a supported install shape; as a fallback, when the engine does encounter an already-materialized replacement entry it still registers in the root scope (when free) or falls back to the isolated scope and logs a migration warning.
- **Setup migration, removal and notes (`lib/setup.js`, `scripts/setup.mjs`)** — `npx dsh-dcp-setup` migrates an old setup-written block in place (merges `auto: false` into an existing block-form `config:` when the official entry has one; inline/empty/already-`auto` configs are skipped with manual instructions; atomic write via a same-directory temp file and rename; backup stamp has seconds and adds `-1`, `-2`… on collision; idempotent). When dsh-dcp is already mounted and a `compaction-basic` entry is still disabled outside the auto-migrated block (trailing comments, quoted/`yes` values, reworded marker, hand-written entry), setup now returns an explicit warning with its line and manual fix instead of a silent skip. `--remove` removes the whole setup block including the official auto-off entry, tolerates comments at column 0/baseline, CRLF blank lines and uniformly indented blocks, and distinguishes a missing insert item from unrecognized content; the leftover `compaction-basic` warning now describes the entry's actual shape (`disabled: true` → `/compact` unavailable; missing `auto: false` → official automatic compaction on) and says to remove it by hand if not meant for dsh-dcp.
- **Startup warnings** — one actionable warning when the official engine's automatic compaction is still on and both engines would auto-compact (suggest `config: { auto: false }`), and one when no compaction engine occupies the root scope so `/compact` is unavailable (suggest re-running setup or re-enabling the official engine).
- **Documentation** — both READMEs, `docs/configuration.md` / `.en.md`, the bundled `dsh-dcp-config` skill, and the package detail docs (`detail/DETAIL.md` / `.zh.md`) describe coexistence, yielding, startup warnings and upgrades.

### Fixed
- **Replacement-mount detection** — a patch entry keeping `id: compaction-basic` whose `name` no longer resolves to the official package is recognized as a replacement mount (quotes, aliases, version suffixes and paths normalized via `normalizeEntryName`; look-alikes such as `dsh-dcp-extra` no longer match).
- **Own-provider matching by instance** — provider scanning identifies dsh-dcp's own provider by service instance as well as by fiber, so derived receivers keep recognizing themselves.
- **Root scope held while loading counts as occupied** — isolation treats a root-scope provider that is still pending, loading or unloading as occupying the root scope, preventing a startup collision.

## [0.18.0] - 2026-12-23

### Added
- **`./summarizer` type declarations and contract docs** — `types/summarizer.d.ts` declares `summarizeDeterministically` and `estimateMessageTokens` plus the loose input/options/result shapes; `exports["./summarizer"]` now carries a `types` condition (`./types/summarizer.d.ts` before the `default` JS entry) and `files` ships exactly `types/summarizer.d.ts` (the dev-only fixture stays out of the tarball). `docs/summarizer-contract.md` / `docs/summarizer-contract.en.md` document inputs, validation errors, return shape, budget boundary, estimator convention, and the promised surface; both READMEs link to them.
- **Consumer type fixture (`types/consumer.fixture.ts`)** — imports `@aiwayds/dsh-dcp/summarizer` by package name and asserts valid calls plus `@ts-expect-error` rejections for `dcp: null`, non-array `messages`, non-number `maxSummaryTokens`, and `language: 'fr'`. `tsconfig.types.json` checks it with `skipLibCheck: false`; `npm run check` runs both the existing project check and the fixture check.

### Changed
- **Summarizer contract behavior (0.18.0)** — empty `messages` now returns `summary: [{ type: 'text', text: '' }]` instead of the first 40 characters of a generated summary; omitting `protectedTools` defaults to `['write', 'edit', 'apply_patch']` (previously a library call omitting it behaved like `[]`); invalid input/config throws a descriptive `TypeError` naming the field and received value (previously a `NaN` budget or a deep bare error); `./summarizer` no longer pulls Cordis into the runtime graph (now the `@deepseek-ai/dsh-compaction/checkpoint` leaf subpath). Package version is `0.18.0`.
- **`resolveDcpConfig` validation errors** — `@aiwayds/dsh-dcp/config`'s `resolveDcpConfig` now throws `TypeError` instead of `Error` on invalid fields; `maxItems`/`maxItemChars`/`maxSummaryTokens` changed from `DcpConfig: <field> (<value>) must be a positive integer` to `DcpConfig: <field> must be a positive integer (got <value>)`, while the other 12 fields keep their rule wording and only append `(got <value>)` (string values are JSON-quoted).
- **Summarizer runtime edge cases** — an `estimateMessageLike` returning a non-number or non-finite value (`NaN`, `Infinity`, a string, …) now throws `TypeError` (previously it silently produced a result); a partial `dcp` config fills omitted fields from `DEFAULTS` (previously missing fields surfaced deep bare errors); a message omitting `source` or passing `source: null` is treated as an ordinary message (previously the checkpoint predicate threw a bare `TypeError`); each `messages[i].content` element must be an object, otherwise an indexed `TypeError` names `messages[i].content[j]`.

### Fixed
- Missing `maxSummaryTokens` produced a `NaN` budget that skipped trimming entirely; omitted `dcp` now resolves defaults so trimming runs against `2048` (or the region-scaled target).
- Malformed `input`, `messages` elements or `content` elements, or `dcp` surfaced deep bare errors; they now throw a `TypeError` naming the offending field/index and received value.

## [0.17.2] - 2026-12-23

### Fixed
- Align `lib/ui-surface.js` with `@aiwayds/dsh-ui-protocol` v1 (`registerStatus`/`registerPanel`/`updatePanel`/`openPanel`, `type: 'tabs' | 'kv' | 'table' | 'text'`, `SurfaceTone`).

## [0.17.1] - 2026-12-23

### Added
- **Optional Tier-A `ctx.uiSurface` integration for `dsh-opentui`**: added zero-dependency `lib/ui-surface.js` registering status pill `status` and 2-tab panel `overview` (`Overview & Stats` / `Policy & Knobs`), `/dcp ui|panel|面板` with status-text fallback, `forPlugin('@aiwayds/dsh-dcp')` namespace isolation, and Cordis 4-safe property lookup.

## [0.17.0] - 2026-12-22

### Added
- **Panel regression coverage (`test/client.test.js`, `scripts/smoke-web-ui.mjs`)** — the client suite grows from 3 to 33 tests (total suite 147 → 177): save path with minimal-diff ops and `revision` passthrough, read-only state, presets / reset defaults / discard, switches, tag editor, field linkage, tab keyboard navigation, focus restoration, stats timeouts / late results / unmount cleanup, and verbatim zh/en copy checks. The Web UI smoke probe for the Plugins page now fails closed when the package detail cannot be opened and asserts that neither `[data-dcp-config-page]` nor the host's `[data-plugin-config]` is rendered.

### Changed
- **Sidebar-only configuration entry (`client/index.js`)** — the Web/Desktop configuration panel is reachable only from the left sidebar entry (**DCP 压缩** / **DCP**). The `plugins.bundle.config` and `plugins.row.config` slot registrations are removed, so **Plugins → dsh-dcp** now shows the host's package detail (documentation, version, source) with no configuration controls; a regression test keeps both plugin-page slots unregistered.
- **Redesigned configuration panel (`client/index.js`)** — the single long page is now three tabs (**Status / Compaction strategy / Protection & advanced**) with one shared sticky save bar. All 21 fields are unchanged and the write semantics are preserved (single save button, `form.mutate(ops, revision)` minimal diff, volatile hot-reload). The status tab distinguishes loading / ready / empty / first failure / stale-with-error / unavailable and hides the top refresh control while an in-context retry or reload is shown. Switches are native `role=switch` buttons with localized on/off text (`toggleOn` / `toggleOff`).
- Copy sync — `README.md`, `README.en.md`, `docs/configuration.md`, `docs/configuration.en.md`, `skills/dsh-dcp-config/SKILL.md`, `lib/skill.js`, and the `/dcp set` hint no longer describe the plugin page as a configuration entry.

### Fixed
- **Advanced retry fields** (`compactionRetries`, `maxOverflowRetries`) show validation errors inline with `aria-invalid`; a failed check no longer disables the save button silently.
- **Stats card** — removed the "saved LLM summary calls" metric, which rendered the compaction count (the backend has no such counter); loading and failure states are now shown instead of a single "unavailable" line.
- **Stats RPC robustness** — 10 s timeout, in-flight coalescing (the post-save refetch is queued instead of dropped), late results ignored after timeout or unmount, no duplicate request under StrictMode, timers cleared on unmount, and no refetch after unmount.
- **Form loading** falls back to "unavailable" after 3 s instead of spinning forever.
- **Keyboard and pointer details** — focus is restored after save / discard / retry instead of dropping to `<body>`; `scroll-padding-bottom` keeps a focused field clear of the sticky save bar; `range` inputs expose `aria-invalid`; loading cards announce via `role=status`.
- Hidden `purgeErrorTurns` no longer blocks saving while `purgeErrors` is off (the error returns when the switch is turned back on).

## [0.16.0] - 2026-12-22

### Added
- **Zero-LLM pre-compaction surface pruner (`lib/pruner.js`)** — reuses dsh's `compaction/prune` + `tool/result` replace protocol on pressure/overflow (and manual `/dcp prune`) to prune duplicate tool outputs and stale verbose error bodies (`purgeErrorTurns`, default `4`). Skips full lossy summarization whenever pruning alone brings pressure back below threshold.
- **Glob protection & canonical tool signatures (`lib/patterns.js`)** — `protectedTools` keeps substring semantics while adding `*`/`?` glob patterns (e.g. `mcp__*`); new `protectedFilePatterns` shields matched files from pruning and sorts them first in checkpoints; `getFilePathsFromParameters` extracts multi-file paths from `apply_patch`/`patch`, `multiedit`, and `filePath`; `createToolSignature` canonicalizes JSON argument key order and strips `null`/`undefined` for accurate deduplication.
- **New `/dcp` subcommands & Chinese support (`lib/command.js`)** — added `/dcp prune` and `/dcp context`, extended `/dcp set` to 17 keys (`pruneBeforeCompact`, `purgeErrorTurns`, `headroomTokens`, `retainRatio`, `retainTokens` added), added Chinese subcommand aliases (`压缩`/`剪枝`/`上下文`/`状态`/`帮助`/`设置`), Chinese boolean aliases (`开`/`关`/`开启`/`关闭`/`是`/`否`), and bilingual command output driven by `language: 'zh'` or Chinese subcommand invocation.
- **Web & Desktop configuration page (`client/index.js`)** — self-contained lazy-CJS browser bundle (`dsh.client.platform: "web"`) registered on `plugins.bundle.config` (`@aiwayds/dsh-dcp`), `plugins.row.config` (`@aiwayds/dsh-dcp#dsh-dcp`), `main` (`dsh-dcp`), and left sidebar navigation `sidebar.panellist` (**DCP 压缩** / **DCP**). Includes live stats card (`POST /api/dsh-dcp/stats` via `lib/stats-rpc.js`), 3 quick presets, triggers/pruning/density/advanced sections, tag editors for `protectedTools` and `protectedFilePatterns`, bilingual zh/en copy, `--dsw-*` theme tokens, and validation with atomic revision-fenced `form.mutate`.
- **Volatile HMR config (`lib/index.js`, `lib/config.js`)** — editable `DcpEngine.Config` fields are now `.volatile()`, hot-reloaded in place on `loader/volatile-update` without remounting, with cross-field `retainRatio < thresholdRatio` enforcement.
- **Tests & Web UI smoke (`scripts/smoke-web-ui.mjs`)** — added `test/patterns.test.js`, `test/pruner.test.js`, `test/stats-rpc.test.js`, `test/client.test.js`, and a headless-Chrome CDP Web smoke test (`npm run smoke:web`) verifying sidebar entry navigation, stats card load, and live `cordis.patch.yml` persistence.

### Changed
- **Deterministic summarizer upgrades (`lib/summarizer.js`)** — exported `extractErrorLine()` for multi-line `isError` extraction, added `pruneNoticeText()`, carried unfinished `Pending Jobs` across compactions with `[x]` completion filtering, prioritized protected and written files in `Files and Code`, surfaced up to 3 recent distinct commands in `Critical Context`, and replaced naive CJK hard-truncation with code-point-safe binary-search trimming within `targetTokens`.
- Updated `README.md`, `README.en.md`, `docs/configuration.md`, `docs/configuration.en.md`, `skills/dsh-dcp-config/SKILL.md`, and `lib/skill.js`.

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
