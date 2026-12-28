---
name: dsh-dcp-config
description: "dsh 压缩引擎插件（@aiwayds/dsh-dcp）使用与配置指南。凡涉及上下文压缩、/dcp 命令、压缩调参（阈值/剪枝/保护规则/密度/语言/轮数触发/模型切换），或要配置 dcp 时先读本指南：裸 /dcp 即压缩、支持中文子命令（压缩/剪枝/上下文/状态/帮助/设置）与 /dcp set 十八个可调键（含 mode 自动/手动模式）、Web/Desktop 左侧栏 DCP 压缩入口的可视化配置（三 tab，volatile 热更新；插件页仅包详情不含配置）、持久化到 cordis.patch.yml 挂载块 config: 段（dsh-dcp-setup 管理）、ask_user_question 调参向导、五类触发（压力/溢出/轮数/模型切换/手动）、subagent 会话独立计数生效。触发词：dcp、压缩、剪枝、compaction、上下文超限、摘要、thresholdRatio、roundInterval、onModelSwitch、pruneBeforeCompact、protectedFilePatterns。"
---

# dsh-dcp 使用指南（确定性上下文压缩）

> dsh 插件：与官方 `compaction-basic` 并存的确定性压缩引擎——**零 LLM 调用**
> （去重 / 折错 / 密度控制），中文场景优先（CJK 计价、中文报错与"待办："识别），
> 附轮数触发。dsh-dcp 注册在隔离的 `compaction` 作用域；官方引擎保留在根作用域负责 `/compact`（LLM 摘要），压力触发、保留尾巴、溢出恢复、tool-pairing 安全机制全部继承官方。

## 配置入口（三条路）

1. **Web / Desktop 可视化配置**：点击左侧栏 **DCP 压缩**（配置只在左侧栏入口提供；Plugins → dsh-dcp 页面显示的是插件包详情——说明文档、版本、来源——没有配置项），可实时查看压缩/剪枝统计、一键应用预设（推荐默认 / 激进省流 / 保守保留）、编辑全部配置键（含 `protectedTools` 与 `protectedFilePatterns` 标签列表）。三个分页：状态 / 压缩策略 / 保护与高级。所有可编辑键均为 `volatile`，保存后**立即热生效，无需重启**。
2. **会话内临时调参**：`/dcp set <键> <值>`（或 `/dcp 设置 <键> <值>`，支持中文子命令 `压缩/剪枝/上下文/状态/帮助/设置` 及中文布尔值 `开/关/开启/关闭/是/否`），只影响当前会话，重启失效。十八个可调键：
   `dedup` `purgeErrors` `pruneBeforeCompact` `purgeErrorTurns` `maxItems`
   `maxItemChars` `maxSummaryTokens` `language` `tokenEstimate` `thresholdRatio`
   `headroomTokens` `retainRatio` `retainTokens` `roundInterval` `notice`
   `onModelSwitch` `modelSwitchMinTokens` `mode`。
3. **持久化**：cordis.patch.yml 里 dsh-dcp 挂载块的 `config:` 段。用
   `npx dsh-dcp-setup` 写入并维护（带 marker 注释、改动前日期备份、幂等）；
   `--remove` 只删 setup 写的块，手工写的块不受影响。bundle 方式
   （`dsh plugin add @aiwayds/dsh-dcp` 或列在 profile `bundles`）自动挂载，无需手写 patch。

挂载块形状（`~/.dsh/cordis.patch.yml` 或某个 profile 的 cordis.patch.yml）：

```yaml
- id: compaction-basic
  name: '@deepseek-ai/dsh-compaction-basic'
  config:
    auto: false
- insert:
    - id: dsh-dcp
      name: '@aiwayds/dsh-dcp'
      config:
        thresholdRatio: 0.7   # 每个键都可选
        language: zh
```

## 配置键

dsh-dcp 自有键（除 `thresholdRatio` 与 `uiLanguage` 外全部可用 `/dcp set` 调）：

| 键 | 默认 | 说明 |
|---|---|---|
| `dedup` | `true` | 重复工具调用（规范化 JSON 签名）去重剪枝或折叠成标注 |
| `purgeErrors` | `true` | 旧报错保留关键行、折叠冗长主体 |
| `pruneBeforeCompact` | `true` | 压力/溢出时先执行零 LLM 表面剪枝；降回阈值以下即跳过摘要 |
| `purgeErrorTurns` | `4` | 报错至少经过 N 个 assistant 轮次后才允许剪枝（`0` 立即允许） |
| `maxItems` / `maxItemChars` | 10 / 200 | 摘要密度（条数 / 单条字符上限） |
| `maxSummaryTokens` | 2048 | 摘要 token 预算 |
| `language` | `en`（代码默认；bundle 挂载默认 `zh`） | 摘要语言；`zh` 额外识别中文报错和"待办：" |
| `uiLanguage` | `auto` | 本插件界面文字（左栏面板、设置页、侧栏标签）的语言：`auto`（跟随 dsh，与之前行为一致）/ `zh` / `en` / `ru`，显式值只覆盖本插件，不影响摘要/通知/命令的输出语言 `language`；在插件详情页 Settings 标签的「压缩策略」页（紧挨在 Language 控件后面）或配置文件里设置，**不能**用 `/dcp set` 改；不覆盖插件列表卡片的标题与描述（宿主按 dsh 语言渲染）与 TUI 只读状态胶囊（仍为英文）；dsh 语言设为 Русский 时 `auto` 自动跟随（`uiLanguage: ru` 可显式指定俄语界面） |
| `tokenEstimate` | `cjk` | CJK（中/日/韩/全角）按 ~2 字符/token 计价；`ascii` 与宿主一致 |
| `protectedTools` | `['write', 'edit', 'apply_patch']` | 写侧工具（子串或 glob 如 `mcp__*`）跳过 dedup/剪枝 |
| `protectedFilePatterns` | `[]` | 文件 glob 保护名单（如 `**/AGENTS.md`、`*.env`），跳过剪枝且检查点置顶 |
| `roundInterval` | 50 | 每 N 条 assistant message（一次 LLM 往返）触发一次压缩；`0` 关闭 |
| `notice` | `false` | 压缩后在会话追加一行通知（默认关闭；`/dcp set notice on` 或配置 `notice: true` 开启） |
| `onModelSwitch` | `notice` | 模型切换后：`notice` 提醒执行 `/dcp compact`；`auto` 下一个空闲点自动压缩；`off` 关闭 |
| `modelSwitchMinTokens` | 32768 | 模型切换提醒/自动压缩的上下文下限（宿主 tokenMeter 实测）：不足则忽略该次切换；`0` 关闭此门 |
| `mode` | `auto` | 自动压缩总闸门，`volatile` 可热切换：`manual` 关闭四类自动触发（压力/溢出/轮数/模型切换），只保留手动 `/dcp compact`；`/compact` 不受影响。`/dcp set mode manual\|auto`（也接受 `手动`/`自动`，不区分大小写）只改本次运行，且这个本次运行值活过别的键的保存；持久化写 `config: { mode: manual }` 或用 Web/Desktop 面板 |

- 别的插件想切换 `mode` 时用 `dshDcp` 服务（在加载函数里不要同步 `ctx.get('dshDcp')` 一次后长期持有，用 `ctx.inject(['dshDcp'], …)` 或使用时延迟取 → `getMode()` / `setMode(mode, { expectedRevision?, persist? })`，同一引擎串行化、不重挂载引擎，错误码 `invalid-mode` / `invalid-options` / `conflict` / `not-writable` / `not-loaded`，事件 `dsh-dcp/mode`（`(mode, previous, { persisted, reason?, storage? })`），类型导出 `@aiwayds/dsh-dcp/mode`，见 `docs/mode-interface.md`）。保存结果与事件带 `storage`：`'settings'`（宿主写入，带 `revision`）或 `'file'`（宿主不可用或拒绝写入时，改写补丁文件里自己条目 `config:` 下的 `mode:` 行兜底，无 `revision`，写前留滚动备份 `cordis.patch.yml.bak.dsh-dcp`；本次运行立即生效，下次启动由文件生效）。`npx dsh-dcp-setup` 写入的条目是绝对路径、宿主会拒绝写配置，所以 setup 方式安装（无论 home 还是 `--profile`）都走文件兜底，bundle 安装走宿主路径；条目 `config` 是流式写法、条目重复或找不到条目时写不了，返回 `persisted: false, reason: 'not-writable'`，不动文件。

转发上游 compaction-basic 的策略键：`thresholdRatio`（上游默认 0.8；**本插件 bundle 挂载默认 0.7**，中文场景建议 0.7）、`retainRatio`、`retainTokens`、`maxTokens`、`summarizationProvider`、`summarizationModel`、`compactionRetries`、`maxOverflowRetries`、`modelPolicies`、`auto`。

## 交互式调参向导（ask_user_question）

用户抱怨压缩行为时，不要甩配置表让对方自己读——先用 `ask_user_question`
问清期望，再映射到键：

1. **触发时机**：更晚触发 → `thresholdRatio` 调高，或 `roundInterval` 调大
   （完全不想要轮数触发 → `roundInterval: 0`）；更早/更频繁 → 反向。
2. **摘要密度**：更细 → `maxItems` / `maxItemChars` 调大（预算不够再加
   `maxSummaryTokens`）；更省 → 调小。
3. **摘要语言** → `language: en|zh`。
4. **token 计价** → `tokenEstimate: cjk|ascii`。
5. **通知行** → `notice: on|off`。
6. **模型切换行为**：问用户切模型后想怎样——只提醒（默认 `notice`）/
   自动压缩（`auto`，省心但切换频繁时会多次重写历史）/ 不管（`off`）。

流程：先用 `/dcp set <键> <值>` 在会话内试效果，满意后再代写持久 config——
直接改 cordis.patch.yml 里 dsh-dcp 挂载块的 `config:` 段（setup 写的块可原位改，marker 保留）。

## 触发条件（五类）

| 触发 | 时机 | 说明 |
|---|---|---|
| 压力 | 每步请求前 | token ≥ `thresholdRatio` × 上下文窗口 |
| 溢出 | 模型报 context 超限 | 继承官方恢复流程 |
| 轮数 | 每累计 `roundInterval` 条 assistant message | 任何一次压缩（含压力/手动）都重置时钟；`0` 关闭；需保持 `auto: true`（默认开） |
| 模型切换 | 会话实际路由的 provider/model 变化 | `onModelSwitch` 控制（默认 `notice` 提醒）；`auto` 在下一个空闲点自动压缩；两道门：距上次压缩 <10 条消息、上下文 <`modelSwitchMinTokens` |
| 手动 | `/dcp`（无参数）、`/dcp compact`；`/compact` 归根作用域引擎 | `/dcp`、`/dcp compact` 随时可用（暂停期间也可用）；`/compact` 默认调官方引擎做 LLM 摘要。`mode: manual` 时上面四类自动触发全部关闭，只剩手动命令 |

- **subagent 同样生效**：进程内子代理（含 continuable 与 one-shot）走同一套事件分发，
  压力/溢出/轮数/模型切换对每个会话独立计数、独立触发。
- **两类通知行相互独立**：压缩通知行受 `notice` 管，模型切换提醒行受 `onModelSwitch` 管。
- `notice` 通知行本身也是上下文（每次压缩约 15–25 tokens），默认关闭；`/dcp set notice on` 或配置 `notice: true` 可开。

## 排障

1. `/dcp status` 看状态：当前配置、压缩次数、省下的 LLM 调用，以及
   per-session 概览（含子代理；已销毁的会话自动消失，列表最多前 10 个，超出显示 `+N more`）。
   手动压缩打裸 `/dcp`（或 `/dcp compact`）；命令用法打 `/dcp help`。
2. 会话压不动 → 先确认 `auto` 是否为 `true`（自动触发总开关，默认开），再看
   `thresholdRatio` 是否设得过高、`roundInterval` 是否为 `0`。
3. `npx dsh-dcp-setup --remove` 后出现 `WARN: a compaction-basic entry remains...` →
   patch 文件里还留着 `compaction-basic` 条目，按该条目实际形态提示：
   带 `disabled: true` 说明 `/compact` 会不可用；没有 `auto: false` 说明官方自动压缩开着；
   不是给 dsh-dcp 用的就手动删掉。

## 与其他压缩引擎并存（排障）

- 看到 `dsh-dcp: automatic compaction paused — another compaction engine is active (...)`：
  有别的非官方压缩引擎在运行，dsh-dcp 的自动压缩已让位暂停；手动 `/dcp compact` 仍可用。
  日志在暂停状态或让位给的引擎变化时各记一行（恢复时记 `dsh-dcp: automatic compaction resumed`）。
  若想让 dsh-dcp 接管自动压缩，建议让用户把对方引擎的 `config.auto` 设为 `false`。
- 启动告警「官方引擎自动压缩还开着」：两个引擎都会自动压缩——在 `compaction-basic`
  条目加 `config: { auto: false }`（只留它的手动 `/compact`）。
- 启动告警「根作用域没有压缩引擎、`/compact` 不可用」：现在只在手写块或自动迁移失败时出现
  （旧版 `dsh-dcp-setup` 块会在升级后首次启动时自动迁移，无需操作）；处置是手动把该
  `compaction-basic` 条目改成 `config: { auto: false }`（删掉 `disabled: true`），或删掉手写行后
  重跑 `npx dsh-dcp-setup`。
- 启动告警「replacement mount detected」（替换式挂载）：当前宿主在补丁层会直接跳过
  `id: compaction-basic` 但 `name` 指向 dsh-dcp 的行（日志 `patch: name mismatch for
  "compaction-basic" ... skipping`；已验证 0.3.0-rc.1，rc.4 未验证），表现为 dsh-dcp
  没加载、`/dcp` 不存在。处理：把该条目 `name` 改回 `'@deepseek-ai/dsh-compaction-basic'`
  并加 `config: { auto: false }`，再另加 `- insert:` 挂载 `id: dsh-dcp` /
  `name: '@aiwayds/dsh-dcp'`，重启 dsh。引擎遇到已物化的替换式条目仍会注册在根作用域并打迁移告警（兜底，不是受支持的安装方式）。
- 补丁条目的 `config` 是整体替换、不与下层合并；层序 bundle → profile patch → home patch
  → `--patch`。自己给 `compaction-basic` 写 `config` 时必须带 `auto: false`；
  `dsh-dcp-setup` 独立挂载写 home patch（最后一层），会替换更低层给官方引擎写的 `config`。
  可用 `dsh --profile <name> --dump-config` 核对生效值。
- `/dcp status` 的挂载位置 / 自动压缩状态 / 官方自动压缩状态 / `/compact` 归谁可确认现状。
