# Configuration and reference

Technical reference for dsh-dcp: every config key, the full `/dcp` command grammar, trigger mechanics, checkpoint structure, uninstall, and known boundaries. Facts match the remote `main` branch (verified 2026-12-22; sources: `lib/config.js`, `lib/command.js`, `lib/index.js`, `lib/summarizer.js`).

## Configuration entry points (three paths)

1. **Web / Desktop visual settings**: click **DCP** / **DCP 压缩** in the left sidebar (configuration is offered only from the sidebar entry; the Plugins → dsh-dcp page shows the plugin's package detail — documentation, version, source — with no configuration controls) to inspect live compaction/pruning stats, apply presets (Recommended / Aggressive savings / Conservative), and edit every key including `protectedTools` and `protectedFilePatterns` tag lists. Editable fields are `.volatile()` on the host, so saving applies immediately via `loader/volatile-update` without restarting.
2. **Session-only tuning**: `/dcp set <key> <value>` — affects the current session only, gone on restart.
3. **Persistent**: the `config:` section of the dsh-dcp mount block. Both mount paths write the same default block:

```yaml
- insert:
    - id: dsh-dcp
      name: <dsh-dcp mount specifier>
      config:
        thresholdRatio: 0.7
        language: zh
```

- **Bundle path** (`dsh plugin add @aiwayds/dsh-dcp`, or listing it under the profile's `bundles`) applies the package's `cordis.patch.yml` automatically — the stock `compaction-basic` is disabled and dsh-dcp inserted.
- **Setup-script path** (`npx dsh-dcp-setup`) appends the same mount block (`thresholdRatio: 0.7`, `language: zh`, see `mountBlock()` in `lib/setup.js`) with a date-stamped backup, append-only and idempotent.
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
| `tokenEstimate` | `cjk` | `cjk`: CJK characters at ~2 chars/token, ASCII at 4; `ascii`: flat 4 chars/token, byte-identical to the host meter |
| `protectedTools` | `['write', 'edit', 'apply_patch']` | Tool protection list: exact names, substrings, or globs (e.g. `mcp__*`); matched calls skip dedup/pruning |
| `protectedFilePatterns` | `[]` | File glob protection list (e.g. `**/AGENTS.md`, `*.env`): matched files skip pruning and sort first in checkpoints |
| `roundInterval` | `50` | Compact every N assistant messages; `0` disables. Any compaction (pressure included) restarts the clock |
| `notice` | `false` | Append a one-line compaction notice to the session (~15–25 tokens of context per row, off by default). `/dcp set notice on` for the session, `notice: true` for persistent |
| `onModelSwitch` | `notice` | After a model switch: `notice` suggests `/dcp compact`; `auto` compacts at the next idle boundary (requires the upstream master switch `auto` on, otherwise degrades to `notice`); `off` disables |
| `modelSwitchMinTokens` | `32768` | Minimum priced context size (measured by the host tokenMeter) for a model switch to fire; `0` disables the gate |

### Keys forwarded to the upstream compaction-basic engine

| Key | Meaning |
|---|---|
| `thresholdRatio` | Pressure trigger as a fraction of the context window; upstream default 0.8, both mount paths write 0.7 |
| `headroomTokens` | Extra pressure-budget margin (non-negative integer, upstream 0.1.7): pressure ceiling = context window − routed output reservation (`maxTokens`) − this margin; lower it for small-window models |
| `retainRatio` / `retainTokens` | Retained tail (inherited); `thresholdRatio` must stay above `retainRatio` |
| `summarizationProvider` / `summarizationModel` | Upstream LLM summarizer routing — unused once dsh-dcp replaces the seam |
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
| `/dcp status` / `/dcp 状态` | Status block: current config, compaction/prune counts, tokens saved, per-session overview |
| `/dcp help` / `/dcp 帮助`, `--help`, `-h` | Print the command grammar |
| `/dcp set <key> <value>` / `/dcp 设置 <key> <value>` | Tune a knob for this session, with a persist hint |

> **Behavior change in 0.11.0**: the bare `/dcp` now compacts instead of showing status; the status output moved to `/dcp status`.

**The seventeen keys `/dcp set` accepts**: `dedup`, `purgeErrors`, `pruneBeforeCompact`, `purgeErrorTurns`, `maxItems`, `maxItemChars`, `maxSummaryTokens`, `language`, `tokenEstimate`, `thresholdRatio`, `headroomTokens`, `retainRatio`, `retainTokens`, `roundInterval`, `notice`, `onModelSwitch`, `modelSwitchMinTokens`. Booleans take `on/off/true/false` (and `开/关/开启/关闭/是/否`); `thresholdRatio` must be in (0, 1] and above `retainRatio`; numeric keys are validated as positive/non-negative integers. Output switches to Chinese when `language: zh` or a Chinese subcommand is invoked. Unknown keys and invalid values return an explanatory error and change nothing.

**Typical output**:

```
> /dcp compact
Compacted 42 history items (~613 tokens) deterministically — no LLM call used.

> /dcp status
dsh-dcp 0.17.0 — deterministic compaction backend (zero LLM summarization calls)
config: dedup=true purgeErrors=true maxItems=10 maxItemChars=200 maxSummaryTokens=2048 language=zh tokenEstimate=cjk protectedTools=[write, edit, apply_patch] thresholdRatio=0.7 roundInterval=50 notice=false onModelSwitch=notice minTokens=32768
stats: 2 compactions, ~666 tokens shadowed, 2 LLM summary calls avoided
per-session: session-1 (2 compactions, ~666 tokens)
last compaction: 2026/12/22 10:00:00
```

- `/dcp compact` prints `No compactable history yet.` when there is nothing to shadow; failures return one of six fixed texts (`busy` / `cancelled` / `changed` / `summary` / `commit` / `persistence`) and leave the conversation unchanged.
- A successful `/dcp set` prints a persist hint: write the same key/value into the `config:` section of the dsh-dcp mount in `~/.dsh/cordis.patch.yml`.
- The `status` per-session overview lists every session that has compacted (subagents included, counted independently); disposed sessions drop out automatically, the line is capped at the first 10 sessions with `+N more` for the rest.

## Trigger mechanics

| Trigger | When | Notes |
|---|---|---|
| Pressure | before every request step | tokens ≥ `thresholdRatio` × context window (bounded by the `headroomTokens` margin); inherited; every committed region counts toward stats |
| Overflow recovery | provider reports a context-window error | inherited |
| Round interval | every `roundInterval` accumulated assistant messages (one = one LLM roundtrip; each tool-iteration response counts) | fires at the first idle boundary after the count is reached (below the pressure threshold too); `busy`/`cancelled` keep the accumulation for the next boundary; `0` disables; requires the upstream master switch `auto` on |
| Model switch | the session's effective provider/model route changes | folds the per-request `request/context` routing snapshot, covering every entry point — TUI `/model`, web clients, changed default-model settings; the first observed request only seeds the baseline |
| Manual | `/dcp`, `/dcp compact`, `/compact` | anytime |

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

The host reconciles automatically: the bundles entry is spliced, the patch layer drops with the package, and the stock `compaction-basic` re-enables.

**Setup-script path**:

```bash
npx dsh-dcp-setup --remove                        # default home patch
npx dsh-dcp-setup --remove --profile tui          # a named profile
npx dsh-dcp-setup --remove /path/to/cordis.patch.yml
```

`--remove` strips only the setup-written mount block (including any config you tuned), with the same date-stamped backup; hand-written mounts (no setup marker comment) are left alone; the file is deleted when nothing else remains. Two WARN lines: a leftover `compaction-basic` disable entry keeps the stock summarizer off — remove it by hand if it was only for dsh-dcp; another dsh-dcp mount in the same file is untouched.

Removing the package without the reverse step leaves the mount pointing at the vanished absolute install path, and the profile boot fails with module-not-found.

## Bundled skill

The package registers the `dsh-dcp-config` skill (`skills/dsh-dcp-config/SKILL.md`, served via `ctx.skills.registerProvider`): compaction, `/dcp` and tuning questions load the guide automatically, with an `ask_user_question` tuning wizard and the persistent `config:` recipe.

## Development

```bash
pnpm install && pnpm test
```

Node requirement: `^24.22.3 || >=26.13.1` (the `engines` field in `package.json`).

## Known boundaries

- **No semantic summarization**: facts that appeared are preserved; code is not "understood". For deep semantic checkpoints keep the stock `compaction-basic`.
- **No re-implementation of what dsh already ships**: tool-result pruning (`compaction-tool-result-pruner`), the `/compact` command and UI checkpoint cards are the host's own.
- **Mounted profiles only**: the web profile mounts neither the TUI nor dsh-dcp and keeps the official backend.
