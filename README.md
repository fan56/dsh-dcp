<div align="center">
  <img src="icon.svg" width="72" height="72" alt="dsh-dcp icon">

  # dsh-dcp

  **dsh（DeepSeek Harness）的确定性上下文压缩后端：压缩不调 LLM、输出可复现、中文逐字保留，开箱即用。**

  [![npm](https://img.shields.io/npm/v/@aiwayds/dsh-dcp.svg?label=npm)](https://www.npmjs.com/package/@aiwayds/dsh-dcp)
  [![requires dsh](https://img.shields.io/badge/dsh-%3E%3D0.4.0--rc.1-2A7BFF.svg)](https://github.com/deepseek-ai/deepseek-harness)

  **简体中文** · [English](README.en.md)
</div>

<div align="center">
  <h3>觉得有用？<a href="https://github.com/fan56/dsh-dcp/stargazers">给 dsh-dcp 一个 Star</a><br>在<a href="https://xhslink.cn/o/Qf1iWPJZiM">小红书</a>关注作者</h3>
</div>

## 亮点

- **压缩零 LLM 调用。** dsh-dcp 自己完成确定性压缩：不请模型重写历史，压缩即时完成、不花额外 token。
- **与官方和其他压缩引擎并存。** 官方 `compaction-basic` 保留加载（只关它的自动压缩），dsh-dcp 在隔离作用域里注册；遇到别的压缩引擎会主动让位，引擎注册与让位与安装顺序无关（`config` 的最终生效值取决于补丁层序，见下文）。
- **输出可复现。** 相同对话永远得到相同检查点，可以 diff、可以回归测试。
- **中文友好。** 用户原话、路径、命令、报错逐字保留，不转写英文；token 按 CJK 真实密度计价，中文会话不会被预算饿死。
- **继承官方全部安全机制。** 压力触发、保留尾巴、事务锁、tool-pairing 边界都是 dsh 官方实现，检查点格式与官方互相兼容。
- **五种触发全自动。** 压力、溢出恢复、轮数、模型切换、手动——压力/溢出继承官方，轮数与模型切换是本插件新增，subagent 会话独立计数、独立触发。
- **一个 `/dcp` 命令（中英双语）。** 裸 `/dcp` 立即压缩，支持 `compact|压缩`、`prune|剪枝`、`context|上下文`、`status|状态`、`help|帮助`、`set|设置 <键> <值>`（十八个可调键，含 `mode`；布尔值支持 `开/关/开启/关闭/是/否`），`language: zh` 或输入中文子命令时输出中文。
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

要求 **dsh >= 0.4.0-rc.1**（peer 范围 `>=0.4.0-rc.1 <0.5.0`）。挑一条路径：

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

两种方式写入的补丁一致：官方 `compaction-basic` 保留加载并设 `config: { auto: false }`（只关自动压缩，`/compact` 仍归官方 LLM 摘要），另起一段 `id: dsh-dcp` 在隔离的 `compaction` 作用域挂载 dsh-dcp，不占用根上的服务名。

**升级说明**：从 0.17.x 及更早版本升级，**不需要做任何操作**。升级后第一次启动时，如果 `/compact` 不可用是旧版 `npx dsh-dcp-setup` 写入的安装块造成的（带 setup 标记的块里官方 `compaction-basic` 是 `disabled: true`），dsh-dcp 本次启动按升级前的布局工作（注册在根作用域，`/compact` 仍可用），同时在后台把该安装块原地迁移成 `config: { auto: false }`（先做带日期的备份，只改 setup 自己写的那一块，原子写入），并打一行 info 说明迁移了哪个文件；下次启动自动进入并存布局。只检查当前 profile 的 `cordis.patch.yml` 与 home patch（`$DSH_HOME/cordis.patch.yml`），两处都有老块就都迁移；根作用域已被别的压缩引擎占用时保持隔离，但文件照样迁移。手写的 `disabled: true`（没有 setup 标记）不会迁移，启动仍有一条告警说明手动步骤（把该条目改成 `config: { auto: false }`）；迁移失败（文件只读等）也是告警加手动步骤（把该条目改成 `config: { auto: false }`：直接编辑文件，或让文件可写后重跑 `npx dsh-dcp-setup`）；迁移成功但文件里另有一条手写的 `disabled: true` 时打一行 info 提示 setup 块已迁移、手写条目仍需手动改；真正的写后校验失败会先从备份恢复原文件再告警；插件照常工作。重跑 `npx dsh-dcp-setup` 仍然可用，但不再是必需的。

## 与其他压缩引擎并存

- **两个手动命令各归各的**：`/compact` 归根作用域上的引擎——默认是官方引擎（调 LLM 做摘要）；`/dcp`、`/dcp compact` 是 dsh-dcp 自己的确定性压缩。
- **让位规则**：dsh-dcp 的四类自动触发（压力、溢出恢复、轮数、模型切换）在触发时会检查是否有别的非官方压缩引擎处于运行状态；有，就暂停 dsh-dcp 的自动压缩（除非那个引擎自己的 `config.auto` 明确为 `false`）。官方引擎不参与这个判断（它本来就该并存）。手动 `/dcp compact` 在暂停期间照常可用。在暂停状态或让位给的引擎变化时各记一行日志。
- **与其他压缩引擎（如 dsh-live-compact）并存**：对方占根作用域；对方要不要替换或禁用官方引擎由对方自己负责——对方禁用了官方引擎，`/compact` 就落到对方身上。引擎注册与让位与安装顺序无关；`config` 的最终生效值取决于补丁层序。
- **补丁 `config` 是整体替换，生效值看层序**：补丁里条目写的 `config` 会整个替换下层同名条目的 `config`（不与下层合并）。层序为：bundle 层（按 profile `bundles` 顺序）→ profile 的 `cordis.patch.yml` → home patch（`$DSH_HOME/cordis.patch.yml`）→ `--patch` 参数。你自己给 `compaction-basic` 写 `config` 时，必须把 `auto: false` 一起写进去，否则官方自动压缩会重新打开（启动会有告警）。用 `dsh --profile <name> --dump-config` 可以核对最终生效的配置。用 `npx dsh-dcp-setup` 独立挂载时，它写入的是 home patch（最后一层），会整体替换你在更低层（bundle 层 / profile patch）给官方引擎写的 `config`——请把你需要的官方配置键一并写进 setup 块里的 `compaction-basic` 条目。
- **DSH 0.4 Web/Desktop 预设限制**：`dsh-web-app` 会禁用根作用域的 `compaction-basic` / `command-compact`，改为在每个预设（`standard` / `ptc` / `chat` / `minimal` 等）的隔离 `compaction` 组内挂载各自一份 `compaction-basic`（默认 `auto: true`、`thresholdRatio: 0.9`）。由于 Cordis 补丁不会递归进 `@deepseek-ai/dsh-agent-preset` 的 `config.plugins`，bundle 补丁无法在不替换整份预设定义的前提下自动关闭预设内的 `auto`。`/compact` 在预设内照常可用，状态页与 `/dcp status` 会将其识别为官方引擎；常规压力下 dsh-dcp 默认的 `thresholdRatio: 0.7` 会先于官方 `0.9` 触发，但在模型切换、上下文溢出、调高阈值或切到 `manual` 模式时预设内的官方引擎仍可能触发（除非自行覆写对应预设定义）。
- **替换式挂载（老装法）在当前宿主上会被补丁层跳过**：补丁条目 `id: compaction-basic` 但 `name` 指向 dsh-dcp 时，当前宿主（已验证 dsh 0.3.0-rc.1；rc.4 未验证）会直接跳过该行并打日志 `patch: name mismatch for "compaction-basic" (expected "@deepseek-ai/dsh-compaction-basic", got "..."), skipping`——结果是官方引擎保持启用、dsh-dcp 没有加载、`/dcp` 命令不存在。处理办法：把该条目的 `name` 改回 `@deepseek-ai/dsh-compaction-basic` 并加 `config: { auto: false }`，另加一段 `- insert:` 挂载 `id: dsh-dcp` / `name: '@aiwayds/dsh-dcp'`，然后重启 dsh。这不是受支持的安装方式；引擎在遇到已经物化的替换式条目时仍会注册在根作用域并打一条迁移告警（兜底说明）。
- **`/dcp status` 新增几行**：挂载位置（隔离 / 根 / 替换式）、自动压缩状态（开 / 暂停及原因 / 关）、官方引擎自动压缩状态、`/compact` 归谁。Web/Desktop 的统计接口 `/api/dsh-dcp/stats` 多一个 `coexist` 字段，只含布尔值与枚举，不含其他插件的名字或路径。
- **卸载/停用插件时**：在途的压缩会被中止，相关的会话补一次存盘，整个过程限时约 2 秒。

| 命令 / 触发 | 归谁 |
|---|---|
| `/compact` | 根作用域引擎——默认官方 `compaction-basic`（LLM 摘要）；被其他引擎替换时归对方 |
| `/dcp`、`/dcp compact` | dsh-dcp 确定性压缩（暂停期间也可用） |
| 压力 / 溢出恢复 / 轮数 / 模型切换 | dsh-dcp；检测到其他非官方压缩引擎运行时暂停自动压缩 |

## 自动压缩模式：auto / manual

`mode` 配置键（默认 `auto`）是四类自动触发（压力、溢出恢复、轮数、模型切换）的总闸门，`volatile`，可热切换：

- **`auto`**：四类自动触发照常工作。
- **`manual`**：四类自动触发全部关闭，只保留手动 `/dcp compact`（`/dcp prune`、`/dcp set` 照常）；`/compact` 不受影响（它归官方引擎）。进入 `manual`（含启动时配置已是 `manual`）日志打一行 `dsh-dcp: automatic compaction is off (mode: manual); /dcp compact still works`；之后切回 `auto` 打一行 `automatic compaction resumed`。让位状态 `coexist.pauseReason` 在 `manual` 与别的引擎同时成立时报 `manual`（manual 优先）。
- **会话内切换**：`/dcp set mode manual` / `/dcp set mode auto`（也接受 `/dcp set mode 手动`、`/dcp set mode 自动`，不区分大小写），只改本次运行，不改配置，且这个本次运行值**活过别的配置键的保存**（其它 `/dcp set` 键会被之后的配置保存重置，是既有行为）；`/dcp status` 的配置行含 `mode=<当前值>`，在 `manual` 时显示 `自动压缩：关（mode: manual；/dcp compact 仍可用）`（英文 `auto: off (mode: manual; /dcp compact still works)`）。`setMode()` 只接受小写 `'auto'` / `'manual'`。
- 与继承自基类的 `auto: false` 效果相近，区别是 `mode` 为 `volatile`：面板保存或 `setMode` 即可热切换，不重挂载引擎。
- **`setMode` 的持久化**：默认走宿主 `settings` 路径（bundle 方式安装），成功后结果和事件里带 `storage: 'settings'` 与 `revision`。宿主的 `settings.mutate` 不可用或拒绝写入（非并发冲突）时，dsh-dcp 直接在我们条目所在补丁文件的 `config:` 下新增或替换 `mode:` 行（写之前留一个滚动备份 `cordis.patch.yml.bak.dsh-dcp`，每次覆盖），结果和事件里带 `storage: 'file'`，没有 `revision`；本次运行立即生效，下次启动由文件生效。文件兜底后，宿主的设置面板在下一次启动前仍显示旧值（`getMode()`、`/dcp status` 显示新值）。`npx dsh-dcp-setup` 写入的条目是绝对路径，宿主会拒绝写配置，所以 setup 方式安装（无论 home 还是 `--profile`）都走这条文件兜底。条目 `config` 是流式写法、条目重复或找不到条目时写不了，返回 `persisted: false, reason: 'not-writable'`（`persist: 'required'` 抛错），不动文件。详见 [docs/mode-interface.md](docs/mode-interface.md)。

## 给插件作者：`dshDcp` 服务

dsh-dcp 在入口 ctx 暴露切换接口，其它插件可读取并切换 `mode`：

```js
// 加载函数里不要同步 ctx.get('dshDcp') 一次就长期持有（此时 dsh-dcp 可能还没加载）；
// 用依赖注入，或每次使用时再延迟 ctx.get('dshDcp')。
ctx.inject(['dshDcp'], (ctx) => {
  const dsh = ctx.dshDcp
  const mode = dsh.getMode() // 'auto' | 'manual'
  // await dsh.setMode('manual') // { mode, previous, persisted, reason?, revision?, storage? }
})
```

- 服务形状：`{ version, getMode(), setMode(mode, { expectedRevision?, persist? }) }`；同一引擎上的 `setMode` 调用串行化（后调用生效）、不重挂载引擎，选项/模式不合法抛 `invalid-options` / `invalid-mode`，只有调用开始时引擎已卸载（含排队中尚未开始执行的调用）才抛 `not-loaded`（不要吞错；保存途中卸载且写入成功时照常返回结果，含 `storage` 与 `revision`，不发事件）；切换后按返回的 `persisted` / `storage` 记录结果，退出时用 `ctx.effect` 恢复。
- 事件 `dsh-dcp/mode`（`(mode, previous, { persisted, reason?, storage? })`，`reason` 只在未持久化时出现，`storage` 只在已持久化时出现）；错误码 `invalid-mode` / `invalid-options` / `conflict` / `not-writable` / `not-loaded`；常量与类型从 `@aiwayds/dsh-dcp/mode` 导入。
- 完整契约、选项、错误码、示例与已知限制：[docs/mode-interface.md](docs/mode-interface.md)。

## 开启

装上即生效（默认值可用），压缩按五类触发自动发生：

| 触发 | 默认行为 |
|---|---|
| 压力 | token 达到上下文窗口 70%（挂载默认 `thresholdRatio: 0.7`）时压缩 |
| 溢出恢复 | 模型报 context 超限时自动压缩（继承官方） |
| 轮数 | 每累计 50 条 assistant message 压缩一次（`roundInterval`，0 关闭） |
| 模型切换 | 默认追加一行提醒"建议先 `/dcp compact`"（`onModelSwitch`，可设 `auto`/`off`） |
| 手动 | `/dcp`、`/dcp compact` 随时可用；`/compact` 归根作用域引擎（默认官方） |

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
- **给插件作者的 `dshDcp` 服务与 `@aiwayds/dsh-dcp/mode` 导出** — [中文](docs/mode-interface.md) · [English](docs/mode-interface.en.md)
- **不做语义归纳**：dsh-dcp 保留"出现过的事实"，不"理解"代码；需要深度语义摘要请继续用官方 `compaction-basic`。`/compact` 归根作用域上的引擎（默认官方 `compaction-basic`），检查点卡片与基础超长工具结果截断仍由 dsh 宿主负责；dsh-dcp 额外提供重复调用与陈旧报错的零 LLM 表面剪枝。

<div align="center">
  <h3>觉得有用？<a href="https://github.com/fan56/dsh-dcp/stargazers">给 dsh-dcp 一个 Star</a><br>在<a href="https://xhslink.cn/o/Qf1iWPJZiM">小红书</a>关注作者</h3>
</div>

---

本项目基于 [Apache 2.0-NC 许可证](./LICENSE) 发布（标识：LicenseRef-Apache-2.0-NC；NC 指 No Claude，不是 Non-Commercial）。该许可证为 source-available 许可，不是 OSI 认可的开源许可证。许可证文本取自 [try-works/apachenc](https://github.com/try-works/apachenc)，仅删去了其中可选的自动化代理提示段。Copyright 2026 fan56。
