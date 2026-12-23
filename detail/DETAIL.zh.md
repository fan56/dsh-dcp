### 觉得有用？[给 dsh-dcp 一个 Star](https://github.com/fan56/dsh-dcp/stargazers) · 在[小红书](https://xhslink.cn/o/Qf1iWPJZiM)关注作者

![功能预览](preview.zh.svg)

dsh（DeepSeek Harness）的确定性上下文压缩后端：压缩不调 LLM、输出可复现、中文逐字保留，开箱即用。

## 亮点

- **压缩零 LLM 调用。** dsh-dcp 自己完成确定性压缩，与官方 `compaction-basic` 并存（官方保留加载、只关自动压缩）：不请模型重写历史，压缩即时完成、不花额外 token。
- **输出可复现。** 相同对话永远得到相同检查点，可以 diff、可以回归测试。
- **中文友好。** 用户原话、路径、命令、报错逐字保留，不转写英文；token 按 CJK 真实密度（约 2 字符/token）计价，不沿用宿主的 4 字符/token。
- **继承官方全部安全机制。** 压力触发、保留尾巴、事务锁、tool-pairing 都是 dsh 官方实现；检查点格式与官方互相兼容。
- **五类触发。** 压力、溢出恢复、轮数（默认每 50 条 assistant message）、模型切换、手动——自动触发的每一类对 subagent 会话独立计数、独立触发。
- **一个 `/dcp` 命令。** 裸 `/dcp` 立即压缩；`/dcp status` 看配置、统计与省下的 token；`/dcp set` 会话内调十八个参数。
- **自动压缩模式。** `mode` = `auto` / `manual`（`volatile` 可热切换）：`manual` 关闭全部四类自动触发，只保留手动 `/dcp compact`；`/compact` 不受影响。
- **问 agent 就能调参。** 随包内置 `dsh-dcp-config` skill，让 agent"调一下压缩"时自动加载交互式调参向导。

## 检查点长什么样

真实会话压出的检查点（中文内容逐字保留）：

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

Section 名与官方 compaction-basic 检查点一致，后续官方压缩可以互相合并；官方引擎保留加载负责 `/compact`，dsh-dcp 注册在隔离的 `compaction` 作用域。

## 安装

要求 dsh >= 0.3.0-rc.1（peer 范围 `>=0.3.0-rc.1 <0.4.0`）。

Bundle 方式（推荐）——挂载自动完成：

```bash
dsh plugin add @aiwayds/dsh-dcp
```

独立挂载——直接写 patch 文件：

```bash
npm i @aiwayds/dsh-dcp
npx dsh-dcp-setup
```

装完重启 dsh。dsh-dcp 只对挂载了它的 profile 生效；没挂载的 profile（例如 web）继续用官方压缩，不受影响。

## 开启

装上即生效——压缩按五类触发自动发生：

| 触发 | 默认行为 |
|---|---|
| 压力 | token 达到上下文窗口 70% 时压缩（挂载默认 `thresholdRatio: 0.7`） |
| 溢出恢复 | 模型报 context 超限时自动压缩（继承官方） |
| 轮数 | 每累计 50 条 assistant message 压缩一次（`roundInterval`，0 关闭） |
| 模型切换 | 默认追加一行提醒"建议先 `/dcp compact`"（`onModelSwitch`：`notice` / `auto` / `off`） |
| 手动 | `/dcp`、`/dcp compact` 随时可用；`/compact` 归根作用域引擎（默认官方） |

配置全表、命令参考与卸载：[docs/configuration.md](https://github.com/fan56/dsh-dcp/blob/main/docs/configuration.md)。
