<div align="center">
  <img src="icon.svg" width="72" height="72" alt="dsh-dcp icon">

  # dsh-dcp

  **dsh（DeepSeek Harness）的确定性上下文压缩后端：压缩不调 LLM、输出可复现、中文逐字保留，开箱即用。**

  [![npm](https://img.shields.io/npm/v/@aiwayds/dsh-dcp.svg?label=npm)](https://www.npmjs.com/package/@aiwayds/dsh-dcp)
  [![license](https://img.shields.io/badge/license-Apache--2.0-blue.svg)](https://github.com/fan56/dsh-dcp/blob/main/LICENSE)
  [![requires dsh](https://img.shields.io/badge/dsh-%3E%3D0.3.0--rc.1-2A7BFF.svg)](https://github.com/deepseek-ai/deepseek-harness)

  **简体中文** · [English](README.en.md)
</div>

<div align="center">
  <h3>觉得有用？<a href="https://github.com/fan56/dsh-dcp/stargazers">给 dsh-dcp 一个 Star</a><br>在<a href="https://xhslink.cn/o/Qf1iWPJZiM">小红书</a>关注作者</h3>
</div>

## 亮点

- **压缩零 LLM 调用。** 只替换官方 `compaction-basic` 的"摘要"这一环：不请模型重写历史，压缩即时完成、不花额外 token。
- **输出可复现。** 相同对话永远得到相同检查点，可以 diff、可以回归测试。
- **中文友好。** 用户原话、路径、命令、报错逐字保留，不转写英文；token 按 CJK 真实密度计价，中文会话不会被预算饿死。
- **继承官方全部安全机制。** 压力触发、保留尾巴、事务锁、tool-pairing 边界都是 dsh 官方实现，检查点格式与官方互相兼容。
- **五种触发全自动。** 压力、溢出恢复、轮数、模型切换、手动——压力/溢出继承官方，轮数与模型切换是本插件新增，subagent 会话独立计数、独立触发。
- **一个 `/dcp` 命令（中英双语）。** 裸 `/dcp` 立即压缩，支持 `compact|压缩`、`prune|剪枝`、`context|上下文`、`status|状态`、`help|帮助`、`set|设置 <键> <值>`（十七个可调键，布尔值支持 `开/关/开启/关闭/是/否`），`language: zh` 或输入中文子命令时输出中文。
- **Web / Desktop 可视化配置页（左侧栏直达）。** 配置只在左侧导航栏 **DCP 压缩** 入口提供（三个分页：状态 / 压缩策略 / 保护与高级）；Plugins → dsh-dcp 页面显示的是插件的包详情（说明文档、版本、来源），没有配置项。可实时查看压缩/剪枝统计、套用快捷预设、编辑触发/剪枝/密度/保护规则，所有可调键均为 `volatile`，保存即热生效，无需重启。
- **零 LLM 表面剪枝优先。** 压力或溢出触发时先就地剪掉重复输出和陈旧长报错（遵循 `protectedTools` 与 `protectedFilePatterns` 保护），若压力回到阈值以下直接跳过摘要。
- **问 agent 就能调参。** 随包内置 `dsh-dcp-config` skill，让 agent"调一下压缩"时配置指南自动加载，含交互式调参向导。

## 效果

| | 官方 compaction-basic | dsh-dcp |
|---|---|---|
| 摘要方式 | 每次调 LLM 重写 | 确定性代码抽取 |
| 每次压缩的模型调用 | 1 次 | **0 次** |
| 输出稳定性 | 同对话多次可能不同 | 相同输入永远相同 |
| 摘要内容 | 语义归纳 | 逐字保留硬信息（路径/命令/报错/待办/用户原话） |
| 中文 | 依赖模型转写 | 原样保留 + CJK 计价 |
| 触发/保留/溢出/安全 | 官方 | 继承官方 |
| 检查点格式 | 官方 | 兼容（可互相合并） |

真实会话压出的检查点长这样（中文内容逐字保留）：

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

设计参考 [opencode-dcp](https://github.com/Opencode-DCP/opencode-dynamic-context-pruning)（去重、清错、`/dcp` 命令、技术摘要），按 dsh 的压缩接口重新实现。

## 安装

要求 **dsh >= 0.3.0-rc.1**（peer 范围 `>=0.3.0-rc.1 <0.4.0`）。挑一条路径：

**Bundle 方式（推荐）**——挂载随 `dsh plugin add` 自动完成：

```bash
dsh plugin add @aiwayds/dsh-dcp
```

配合 [dsh-tui-pi](https://www.npmjs.com/package/@aiwayds/dsh-tui-pi) 时 dsh-dcp 已作为依赖自动挂载，无需单独安装。

**独立挂载**——不经过 bundle，直接写 patch 文件：

```bash
npm i @aiwayds/dsh-dcp
npx dsh-dcp-setup                   # 安全脚本：带日期备份 → 只追加 → 幂等，不碰已有配置
```

装完重启 dsh。dsh-dcp 只对挂载了它的 profile 生效；没挂载的 profile（例如 web）继续用官方压缩，不受影响。

## 开启

装上即生效（默认值可用），压缩按五类触发自动发生：

| 触发 | 默认行为 |
|---|---|
| 压力 | token 达到上下文窗口 70%（挂载默认 `thresholdRatio: 0.7`）时压缩 |
| 溢出恢复 | 模型报 context 超限时自动压缩（继承官方） |
| 轮数 | 每累计 50 条 assistant message 压缩一次（`roundInterval`，0 关闭） |
| 模型切换 | 默认追加一行提醒"建议先 `/dcp compact`"（`onModelSwitch`，可设 `auto`/`off`） |
| 手动 | `/dcp`、`/dcp compact`、`/compact` 随时可用 |

## 摘要函数可独立使用

压缩核心 `summarizeDeterministically` 以纯函数形式从 `@aiwayds/dsh-dcp/summarizer` 导出：相同输入永远得到相同摘要，零 LLM 调用，不需要激活 dsh-dcp 插件，也不在运行时引入 Cordis。`dcp` 参数可省略或只传部分字段（缺省取包默认值），第三个参数可传入自定义 token 估算函数。入参、返回形状、预算边界与错误约定见 [摘要函数契约](docs/summarizer-contract.md)。

```js
import { summarizeDeterministically } from '@aiwayds/dsh-dcp/summarizer'

const { summary } = summarizeDeterministically(
  { messages },
  { language: 'zh', maxSummaryTokens: 1024 },
)
const text = summary[0].text
```

## 更多细节

- **配置全表、`/dcp` 命令全表、触发机制、卸载与已知边界** — [中文](docs/configuration.md) · [English](docs/configuration.en.md)
- **不做语义归纳**：dsh-dcp 保留"出现过的事实"，不"理解"代码；需要深度语义摘要请继续用官方 `compaction-basic`。`/compact`、检查点卡片与基础超长工具结果截断仍由 dsh 宿主负责；dsh-dcp 额外提供重复调用与陈旧报错的零 LLM 表面剪枝。

<div align="center">
  <h3>觉得有用？<a href="https://github.com/fan56/dsh-dcp/stargazers">给 dsh-dcp 一个 Star</a><br>在<a href="https://xhslink.cn/o/Qf1iWPJZiM">小红书</a>关注作者</h3>
</div>

---

*License: Apache-2.0. Author fan56.*
