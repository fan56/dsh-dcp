### Found it useful? [Give it a Star on GitHub](https://github.com/fan56/dsh-dcp/stargazers) · Follow the author on [Xiaohongshu](https://xhslink.cn/o/Qf1iWPJZiM)

![Example feature preview](preview.svg)

Deterministic context-compaction backend for dsh (DeepSeek Harness): compaction without an LLM call, reproducible output, verbatim Chinese — works out of the box.

## Highlights

- **Zero LLM calls.** dsh-dcp compacts deterministically on its own, alongside the stock `compaction-basic` (which stays loaded with automatic compaction off): no model rewrite of old history — compaction is instant and costs no extra tokens.
- **Reproducible.** The same conversation always yields the same checkpoint — diffable and regression-testable.
- **CJK-friendly.** User text, paths, commands and errors are kept verbatim; tokens are priced at real CJK density (~2 chars/token) instead of the host's flat 4.
- **Inherits all official safety.** Pressure triggers, retained tail, transaction locks, tool-pairing — dsh's own machinery; the checkpoint format stays compatible with the stock backend.
- **Five triggers.** Pressure, overflow recovery, round interval (every 50 assistant messages by default), model switch, manual — all automatic ones also count and fire per subagent session.
- **One `/dcp` command.** Bare `/dcp` compacts now; `/dcp status` shows config, stats and tokens saved; `/dcp set` tunes eighteen knobs for the session.
- **Automatic compaction mode.** `mode` = `auto` / `manual` (volatile, hot-switchable): `manual` turns off all four automatic triggers while manual `/dcp compact` still works; `/compact` is unaffected.
- **Ask the agent.** The bundled `dsh-dcp-config` skill loads an interactive tuning wizard when you ask the agent to tune compaction.

## What a checkpoint looks like

Compacted from a real session (Chinese content kept verbatim):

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

Sections match the stock compaction-basic checkpoint format, so later stock compactions can merge across both; the stock engine stays loaded for `/compact` while dsh-dcp registers in an isolated compaction scope.

## Install

Requires dsh >= 0.3.0-rc.1 (peer range `>=0.3.0-rc.1 <0.4.0`).

Bundle path (recommended) — the mount happens automatically:

```bash
dsh plugin add @aiwayds/dsh-dcp
```

Standalone — write the patch file directly:

```bash
npm i @aiwayds/dsh-dcp
npx dsh-dcp-setup
```

Restart dsh after installing. dsh-dcp only affects profiles that mount it; unmounted profiles (such as web) keep the official backend.

## Turn it on

Works right after install — compaction happens automatically on five triggers:

| Trigger | Default behavior |
|---|---|
| Pressure | compacts at 70% of the context window (mount default `thresholdRatio: 0.7`) |
| Overflow recovery | compacts on a provider context-window error (inherited) |
| Round interval | every 50 assistant messages (`roundInterval`, 0 disables) |
| Model switch | appends one row suggesting `/dcp compact` first (`onModelSwitch`: `notice` / `auto` / `off`) |
| Manual | `/dcp`, `/dcp compact` anytime; `/compact` goes to the root-scope engine (the official one by default) |

Full config table, command reference and uninstall: [docs/configuration.en.md](https://github.com/fan56/dsh-dcp/blob/main/docs/configuration.en.md).
