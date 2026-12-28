# 配置与参考

dsh-dcp 的技术参考：配置键全表、`/dcp` 命令全表、触发机制、检查点结构、卸载与已知边界。事实对齐远端 `main` 分支（核对日期 2026-12-24；源码出处：`lib/config.js`、`lib/command.js`、`lib/index.js`、`lib/summarizer.js`、`lib/coexist.js`）。

## 配置入口（三条路）

1. **Web / Desktop 可视化配置**：点击左侧导航栏 **DCP 压缩**（配置只在左侧栏入口提供；Plugins → dsh-dcp 页面显示的是插件包详情——说明文档、版本、来源——没有配置项）即可查看实时统计、套用快捷预设（推荐默认 / 激进省流 / 保守保留）、编辑全部配置键（含 `protectedTools` 和 `protectedFilePatterns` 标签列表）。所有可编辑键在宿主侧均声明为 `.volatile()`，保存后通过 `loader/volatile-update` 立即生效，无需重启。
2. **会话内临时调参**：`/dcp set <键> <值>`，只影响当前会话，重启失效。
3. **持久化**：dsh-dcp 挂载块的 `config:` 段。两条挂载路径写的默认块相同：

```yaml
- id: compaction-basic
  name: '@deepseek-ai/dsh-compaction-basic'
  config:
    auto: false
- insert:
    - id: dsh-dcp
      name: <dsh-dcp 的挂载名>
      config:
        thresholdRatio: 0.7
        language: zh
```

- **Bundle 方式**（`dsh plugin add @aiwayds/dsh-dcp` 或列在 profile 的 `bundles`）自动应用包内 `cordis.patch.yml`：官方 `compaction-basic` 保留加载并设 `config: { auto: false }`（只关自动压缩），另插一段 `id: dsh-dcp` 在隔离的 `compaction` 作用域挂载 dsh-dcp。
- **setup 脚本方式**（`npx dsh-dcp-setup`）向 patch 文件追加同样的挂载块（官方 auto-off 条目 + `thresholdRatio: 0.7`、`language: zh`，见 `lib/setup.js` 的 `mountBlock()`），修改前带日期备份、幂等、只追加；旧版 setup 块中的 `disabled: true` 会在升级后首次启动时自动原地迁移（重跑同一个 setup 命令也可），官方条目已带 `config:` 时把 `auto: false` 并入其中；行内 `config`、空 `config:` 或已有 `auto` 的块不写盘，只给出手改说明（见「升级与迁移」）。
- **默认值口径**：`thresholdRatio: 0.7` 与 `language: zh` 是**挂载块写入的值**，不是包解析默认——不写 `config:` 时，`language` 的包默认是 `en`（`lib/config.js` 的 `DEFAULTS`），`thresholdRatio` 走上游 `compaction-basic` 默认（0.8）。手工挂载想要中文摘要必须写 `language: zh`。
- 配置里出现未知键会直接报错（`DcpConfig: unknown key "..."`），拼写错误不会被默认值掩盖。

## 配置键全表

### dsh-dcp 自己的键

| 键 | 默认 | 说明 |
|---|---|---|
| `dedup` | `true` | 重复工具调用（规范化 JSON 签名）去重剪枝，并在摘要中折叠标注；命中 `protectedTools` / `protectedFilePatterns` 的调用受保护 |
| `purgeErrors` | `true` | 旧报错保留最关键报错行、折叠冗长主体，并在摘要中折叠较早报错 |
| `pruneBeforeCompact` | `true` | 压力/溢出触发时先执行零 LLM 表面剪枝；若降回阈值以下直接跳过摘要 |
| `purgeErrorTurns` | `4` | 报错至少经过 N 个 assistant 轮次后才会被剪枝（`0` 表示不等待） |
| `maxItems` | `10` | 每个 section 的最大条目数 |
| `maxItemChars` | `200` | 单条目最大字符数（超长截断加省略号） |
| `maxSummaryTokens` | `2048` | 摘要 token 预算上限 |
| `language` | `en`（挂载写 `zh`） | 摘要语言；`zh` 额外启用中文报错关键词（失败/错误/报错/异常/找不到等）与「待办：」标记识别 |
| `uiLanguage` | `auto` | 本插件自己的界面文字（左栏面板、设置页、侧栏标签）使用的语言：`auto`（跟随 dsh，与之前行为一致）/ `zh` / `en` / `ru`。显式值只覆盖本插件，与摘要/通知/命令的输出语言 `language` 互不影响。在插件详情页 Settings 标签的「压缩策略」页设置（紧挨在 Language 控件后面），或直接写配置文件；**不能**通过 `/dcp set` 修改。不覆盖插件列表里的卡片标题与描述（由宿主按 dsh 语言渲染），TUI 的只读状态胶囊仍是英文。dsh 语言设为 Русский 时 `auto` 自动跟随；也可用 `uiLanguage: ru` 显式指定俄语界面（插件卡片文案与详情页也已有俄语版） |
| `tokenEstimate` | `cjk` | `cjk`：CJK 字符按 ~2 字符/token、ASCII 按 4 字符/token；`ascii`：全部 4 字符/token，与宿主口径一致 |
| `protectedTools` | `['write', 'edit', 'apply_patch']` | 工具保护名单：支持精确名、子串或 glob（如 `mcp__*`），命中后不参与 dedup/剪枝 |
| `protectedFilePatterns` | `[]` | 文件 glob 保护名单（如 `**/AGENTS.md`、`*.env`）：命中的文件跳过剪枝，并在检查点文件列表中置顶 |
| `roundInterval` | `50` | 每 N 条 assistant message 触发一次压缩；`0` 关闭。任何一次压缩（含压力触发）都会重置计数 |
| `notice` | `false` | 压缩后在会话追加一行通知（每次约 15–25 tokens 上下文开销，默认关闭）。`/dcp set notice on` 临时开启，配置 `notice: true` 持久开启 |
| `onModelSwitch` | `notice` | 模型切换后：`notice` 提醒执行 `/dcp compact`；`auto` 在下一个空闲点自动压缩（需上游压缩总开关 `auto` 开启，否则降级为 `notice`）；`off` 关闭 |
| `modelSwitchMinTokens` | `32768` | 模型切换触发/提醒的上下文下限（按宿主 tokenMeter 实测计价）；`0` 关闭该门 |
| `mode` | `auto` | 自动压缩总闸门，`volatile` 可热切换：`manual` 关闭全部四类自动触发（压力、溢出恢复、轮数、模型切换），只保留手动 `/dcp compact`；`/compact` 不受影响。与继承自基类的 `auto: false` 效果相近，但 `mode` 无需重挂载。`/dcp set mode` 只改本次运行（且活过别的键的保存）；`/dcp status` 配置行含 `mode=<当前值>` |

### 转发给上游 compaction-basic 的键

| 键 | 说明 |
|---|---|
| `thresholdRatio` | 压力触发阈值，占上下文窗口比例；上游默认 0.8，两条挂载路径均写入 0.7 |
| `headroomTokens` | 压力预算额外余量（非负整数，上游 0.1.7 引入）：压力上限 = 上下文窗口 − 路由请求预留输出（`maxTokens`）− 本余量；小窗口模型建议下调 |
| `retainRatio` / `retainTokens` | 保留尾巴（继承上游）；`thresholdRatio` 必须高于 `retainRatio` |
| `summarizationProvider` / `summarizationModel` | 上游 LLM 摘要路由——dsh-dcp 只做确定性压缩、不调用 LLM，这两个路由键不再使用 |
| `maxTokens` | 路由请求预留输出 |
| `compactionRetries` / `maxOverflowRetries` | 上游重试次数 |
| `modelPolicies` | 按 provider/model 覆盖以上策略键（继承上游形状） |
| `auto` | 上游压缩总开关。关掉后轮数触发不注册，模型切换的 `auto` 模式降级为 `notice` |

## /dcp 命令

| 命令 | 作用 |
|---|---|
| `/dcp` | 立即压缩（零 LLM）；等同于 `/dcp compact` / `/dcp 压缩` |
| `/dcp prune` / `/dcp 剪枝` | 就地剪枝重复工具结果与陈旧冗长报错（零 LLM） |
| `/dcp context` / `/dcp 上下文` | 查看当前会话 token 分布、轮数计数与可回收剪枝空间 |
| `/dcp status` / `/dcp 状态` | 状态块：挂载位置与共存状态（自动压缩开/暂停及原因/关、官方引擎自动压缩状态、`/compact` 归谁）、当前配置（配置行含 `mode=<当前值>`）、压缩/剪枝次数、省下的 token、per-session 概览。`mode: manual` 时自动压缩行显示 `自动压缩：关（mode: manual；/dcp compact 仍可用）` |
| `/dcp help` / `/dcp 帮助`、`--help`、`-h` | 打印命令用法 |
| `/dcp set <键> <值>` / `/dcp 设置 <键> <值>` | 会话内调参，并提示持久化写法；`mode` 接受 `auto` / `manual`（也接受 `自动` / `手动`，不区分大小写） |

> **0.11.0 起语义变更**：裸 `/dcp` 由「显示状态」改为「立即压缩」，状态输出移到 `/dcp status`。

**`/dcp set` 可调的十八个键**：`dedup`、`purgeErrors`、`pruneBeforeCompact`、`purgeErrorTurns`、`maxItems`、`maxItemChars`、`maxSummaryTokens`、`language`、`tokenEstimate`、`thresholdRatio`、`headroomTokens`、`retainRatio`、`retainTokens`、`roundInterval`、`notice`、`onModelSwitch`、`modelSwitchMinTokens`、`mode`（`auto` / `manual`，也接受 `自动` / `手动`，不区分大小写；只改当前会话内存，且这个本次运行值活过别的键的保存）。布尔键接受 `on/off/true/false` 与 `开/关/开启/关闭/是/否`；`thresholdRatio` 取 (0, 1] 且必须高于 `retainRatio`；其余数值键按非负/正整数校验。`language: zh` 或输入中文子命令时输出中文。未知键或非法值直接返回错误说明，不生效。

**典型输出**：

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

- `/dcp compact` 无可压历史时输出 `No compactable history yet.`；失败按原因返回 `busy` / `cancelled` / `changed` / `summary` / `commit` / `persistence` 六种文案，会话内容不变。
- `/dcp set` 的成功输出附带持久化提示：把同样的键值写进 `~/.dsh/cordis.patch.yml` 挂载块的 `config:` 段。
- `/dcp set mode manual|auto`（也接受 `手动` / `自动`，不区分大小写）只改当前会话内存、不写配置，且这个本次运行值**活过别的键的保存**（这与其他 `/dcp set` 键不同：其他键的会话内修改会被之后的配置保存重置）；`/dcp status` 的配置行含 `mode=<当前值>`，在 `manual` 时还显示 `自动压缩：关（mode: manual；/dcp compact 仍可用）`。持久化用 Web/Desktop 面板、插件接口 `dshDcp.setMode` 或挂载块 `config:` 里的 `mode`。
- `status` 的 per-session 概览列出每个发生过压缩的会话（含 subagent，独立计数），已销毁的会话自动消失；一行封顶，最多显示前 10 个，超出显示 `+N more`。
- `status` 还包含共存相关的几行：挂载位置（隔离 / 根 / 替换式）、dsh-dcp 自动压缩状态（开 / 暂停及原因 / 关）、官方引擎自动压缩状态、`/compact` 归谁（dsh-dcp / 官方 / 其他 / 无）。

## 触发机制

| 触发 | 时机 | 要点 |
|---|---|---|
| 压力 | 每步请求前 | token ≥ `thresholdRatio` × 上下文窗口（受 `headroomTokens` 余量约束）；继承官方，多次 region 提交各计一次统计 |
| 溢出恢复 | 模型报 context 超限 | 继承官方 |
| 轮数 | 累计 `roundInterval` 条 assistant message（一条 = 一次 LLM 往返，每轮工具迭代各算一条） | 到达条数后在第一个空闲点触发（阈值之下也压）；`busy`/`cancelled` 保留累计，下次空闲点重试；`0` 关闭；需上游总开关 `auto` 开启 |
| 模型切换 | 会话实际路由的 provider/model 变化 | 折叠每请求的 `request/context` 路由快照，覆盖所有切换入口（TUI `/model`、Web 客户端、默认模型设置变更）；首个请求只播种基线 |
| 手动 | `/dcp`、`/dcp compact`；`/compact` 归根作用域引擎 | `/dcp`、`/dcp compact` 随时可用（暂停期间也可用）；`/compact` 默认调官方引擎（LLM 摘要） |

- **`mode: manual`** 关闭上表四类自动触发（压力、溢出恢复、轮数、模型切换），只保留手动命令；`/compact` 不受影响（它归根作用域引擎）。见配置键 `mode`。

**模型切换的两道门控**（`notice` 与 `auto` 都要过）：

1. **新鲜度门**：距上次提交的压缩不足 10 条 assistant message 的切换被忽略——刚压完没有旧账可甩（常量，不是配置键）。
2. **体量门**：上下文实测计价不足 `modelSwitchMinTokens`（默认 32768）时忽略；测不到 tokenMeter 时 fail-open（只留新鲜度门）。`0` 关闭该门。

**subagent 同样生效**：进程内 subagent（含 continuable 与 one-shot 子代理）走同一套事件分发，压力/溢出/轮数/模型切换对子会话独立计数、独立触发；轮数按 assistant message 计数，所以全程只有一个 turn 的 one-shot 子代理（多次工具迭代）也能触发。

**压缩可见性**：每次触发事件后可选择追加一行通知（前端渲染为折叠行）。该行也会随请求发给模型（每次压缩约 15–25 tokens），默认关闭；`notice: true` 或 `/dcp set notice on` 开启。中英文案固定，例如 `dcp: 已压缩 12 条历史（约 444 tokens，round）` / `dcp: model switched provider/a → provider/b — run /dcp compact first ...`。

## 检查点结构

dsh-dcp 输出与官方 compaction-basic 相同的 section 名，下游消费者和后续官方压缩可以互相合并：`Primary Request and Intent`、`Key Technical Concepts`、`Files and Code`、`Errors and Fixes`、`Pending Jobs`、`Current Work`、`Next Step`、`Critical Context`。

- 摘要预算 = min(`maxSummaryTokens`，压缩区域的 45%)；超预算时逐级降密（条目 10→3→2、单条 200→80→60 字符），最后兜底为固定形状的极简摘要。
- 上一检查点中仍有效的 section（意图/概念/文件/报错/关键上下文）会被继承合并、按序去重；文件行按"新近优先"合并。
- 注入型上下文（skill 目录、AGENTS.md 指令、producer 快照）与压缩通知行不计入检查点——宿主每轮重发它们，复制进检查点是浪费。

## 卸载

**Bundle 方式**：

```bash
dsh plugin --profile <name> remove @aiwayds/dsh-dcp
```

宿主自动收敛：bundles 条目移除、patch 层随包消失，官方 `compaction-basic` 恢复默认（自动压缩重新开启）。停用/卸载时在途的压缩会被中止，相关会话补一次存盘，整个过程限时约 2 秒。

**setup 脚本方式**：

```bash
npx dsh-dcp-setup --remove                        # 默认 home patch
npx dsh-dcp-setup --remove --profile tui          # 指定 profile
npx dsh-dcp-setup --remove /path/to/cordis.patch.yml
```

`--remove` 删除 setup 写入的整块（含你调过的 config 和 setup 加的官方 `config: { auto: false }` 条目），官方引擎恢复默认；修改前同样带日期备份（精确到秒；同一秒内重复操作追加 `-1`、`-2`… 不覆盖旧备份）；手工写的挂载块（无 setup 标记注释）不受影响；块内列 0 / 基准缩进的注释、CRLF 空行和整体缩进的块都能删除；删完文件为空时自动删除文件。两条 WARN：文件里若还留有 `compaction-basic` 条目，按该条目的实际形态提示——带 `disabled: true` 时提示 `/compact` 会不可用，没有 `auto: false` 时提示官方自动压缩开着，否则说明官方自动压缩保持关闭；不是给 dsh-dcp 用的请手动删掉；同一文件里另一处 dsh-dcp 挂载不会被碰。

不执行反向步骤直接卸包，patch 里的绝对路径会指向已消失的安装目录，profile 启动将以 module-not-found 失败。

## 内置 skill

随包注册 `dsh-dcp-config` skill（`skills/dsh-dcp-config/SKILL.md`，经 `ctx.skills.registerProvider`）：会话里涉及压缩、`/dcp`、调参时指南自动加载，含 `ask_user_question` 交互式调参向导与 `config:` 段持久化写法。

## 给插件作者的接口

其它插件通过入口 ctx 的服务 `dshDcp` 读取/切换 `mode`。不要在加载函数里同步 `ctx.get('dshDcp')` 一次就长期持有（此时 dsh-dcp 可能还没加载，拿到 `undefined`）：用依赖注入，或使用时延迟取：

```js
ctx.inject(['dshDcp'], (ctx) => {
  const dsh = ctx.dshDcp
  const mode = dsh.getMode() // 'auto' | 'manual'
  // await dsh.setMode('manual') // { mode, previous, persisted, reason?, revision? }
})
```

- 服务形状：`{ version, getMode(), setMode(mode, { expectedRevision?, persist? }) }`；`setMode` 先改内存再写配置，返回 `persisted` / `reason` / `storage` / `revision`；同一引擎上的调用串行化（后调用生效）、不重挂载引擎；`setMode` 只接受小写 `'auto'` / `'manual'`，`options` 不合法抛 `invalid-options`；保存途中引擎被卸载时，写入成功照常返回结果（含 `storage` 与 `revision`）且不发事件，写入失败按原有失败规则处理（不回滚），只有调用开始时引擎已卸载（含排队中尚未开始执行的调用）才抛 `not-loaded`（不要吞错）。
- 保存成功时结果里的 `storage` 为 `'settings'`（宿主 `settings` 写入，带 `revision`）或 `'file'`（宿主不可用或拒绝写入时改写补丁文件里自己条目的 `mode:` 行，无 `revision`，写前留滚动备份 `cordis.patch.yml.bak.dsh-dcp`；`npx dsh-dcp-setup` 写入的条目是绝对路径，宿主会拒绝，所以 setup 方式安装无论 home 还是 `--profile` 都走文件兜底；文件兜底后，宿主的设置面板在下一次启动前仍显示旧值，而 `getMode()`、`/dcp status` 显示的是新值）。条目 `config` 是流式写法、条目重复或找不到条目时返回 `persisted: false, reason: 'not-writable'`，不动文件。
- 事件 `dsh-dcp/mode`（`(mode, previous, { persisted, reason?, storage? })`，`reason` 只在未持久化时出现，`storage` 只在已持久化时出现）；错误码 `invalid-mode` / `invalid-options` / `conflict` / `not-writable` / `not-loaded`；常量与类型从 `@aiwayds/dsh-dcp/mode` 导入。
- 完整契约、选项、错误码、示例与限制说明：[mode-interface.md](mode-interface.md)。

## 开发

```bash
pnpm install && pnpm test
```

Node 版本要求：`^24.22.3 || >=26.13.1`（`package.json` 的 `engines`）。

## 已知边界

- **不做语义归纳**：保留"出现过的事实"，不"理解"代码；需要深度语义摘要用官方 `compaction-basic`。
- **不重复 dsh 已有能力**：工具结果剪枝（`compaction-tool-result-pruner`）、`/compact` 命令、UI 检查点卡片都是宿主自带。
- **只影响挂载它的 profile**：web profile 没挂 tui、没写挂载，继续用官方压缩。

## 共存与让位

- **安装默认**：官方 `compaction-basic` 保留加载、只设 `config: { auto: false }`；dsh-dcp 注册在隔离的 `compaction` 作用域，不占根上的服务名。根作用域上的服务（默认官方引擎）负责 `/compact`（调 LLM 做摘要）；`/dcp`、`/dcp compact` 是 dsh-dcp 自己的确定性压缩。
- **让位规则**：dsh-dcp 的四类自动触发（压力、溢出恢复、轮数、模型切换）在触发时检查是否有别的非官方压缩引擎处于运行状态；有，就暂停 dsh-dcp 的自动压缩（除非那个引擎自己的 `config.auto` 明确为 `false`）。引擎配置读不到时保守地暂停并记 WARN 日志。官方引擎不参与这个判断。手动 `/dcp compact` 在暂停期间照常可用。在暂停状态或让位给的引擎变化时各记一行日志（不刷屏）。
- **与其他压缩引擎（如 dsh-live-compact）并存**：对方占根作用域；对方要不要替换或禁用官方引擎由对方自己负责——对方禁用了官方引擎，`/compact` 就落到对方身上。引擎注册与让位与安装顺序无关；`config` 的最终生效值取决于补丁层序。
- **补丁 `config` 是整体替换，生效值看层序**：补丁里条目写的 `config` 会整个替换下层同名条目的 `config`（不与下层合并）。层序为：bundle 层（按 profile `bundles` 顺序）→ profile 的 `cordis.patch.yml` → home patch（`$DSH_HOME/cordis.patch.yml`）→ `--patch` 参数。你自己给 `compaction-basic` 写 `config` 时，必须把 `auto: false` 一起写进去，否则官方自动压缩会重新打开（启动会有告警）。用 `dsh --profile <name> --dump-config` 可以核对最终生效的配置。用 `npx dsh-dcp-setup` 独立挂载时，它写入的是 home patch（最后一层），会整体替换你在更低层（bundle 层 / profile patch）给官方引擎写的 `config`——请把你需要的官方配置键一并写进 setup 块里的 `compaction-basic` 条目。
- **替换式挂载（老装法）在当前宿主上会被补丁层跳过**：补丁条目 `id: compaction-basic` 但 `name` 指向 dsh-dcp 时，当前宿主（已验证 dsh 0.3.0-rc.1；rc.4 未验证）会直接跳过该行并打日志 `patch: name mismatch for "compaction-basic" (expected "@deepseek-ai/dsh-compaction-basic", got "..."), skipping`——结果是官方引擎保持启用、dsh-dcp 没有加载、`/dcp` 命令不存在。处理办法：把该条目的 `name` 改回 `@deepseek-ai/dsh-compaction-basic` 并加 `config: { auto: false }`，另加一段 `- insert:` 挂载 `id: dsh-dcp` / `name: '@aiwayds/dsh-dcp'`，然后重启 dsh。这不是受支持的安装方式；引擎在遇到已经物化的替换式条目时仍会注册在根作用域并打一条迁移告警（兜底说明）。
- **状态可见性**：`/dcp status` 显示挂载位置（隔离 / 根 / 替换式）、自动压缩状态（开 / 暂停及原因 / 关）、官方引擎自动压缩状态、`/compact` 归谁。Web/Desktop 的统计接口 `/api/dsh-dcp/stats` 多一个 `coexist` 字段，只含布尔值与枚举，不含其他插件的名字或路径。

| 命令 / 触发 | 归谁 |
|---|---|
| `/compact` | 根作用域引擎——默认官方 `compaction-basic`（LLM 摘要）；被其他引擎替换时归对方 |
| `/dcp`、`/dcp compact` | dsh-dcp 确定性压缩（暂停期间也可用） |
| 压力 / 溢出恢复 / 轮数 / 模型切换 | dsh-dcp；检测到其他非官方压缩引擎运行时暂停自动压缩 |

## 启动告警与处理

启动日志里可能出现以下告警，各给一条可照做的步骤：

- **官方引擎的自动压缩还开着**（两个引擎都会自动压缩）→ 在 `compaction-basic` 条目上加 `config: { auto: false }`，只保留它的手动 `/compact`。
- **根作用域没有任何压缩引擎，`/compact` 不可用**（只在手写块或自动迁移失败时出现；旧版 setup 块会在升级后首次启动时自动迁移）→ 手动把该 `compaction-basic` 条目改成 `config: { auto: false }`（删掉 `disabled: true`），或删掉手写行后重跑一次 `npx dsh-dcp-setup`。
- **检测到替换式挂载（引擎兜底，仅当该条目已物化进树）** → 按告警里的步骤把 `compaction-basic` 条目的 `name` 改回 `'@deepseek-ai/dsh-compaction-basic'` 并加 `config: { auto: false }`，再另加一段 `- insert:` 挂载 `id: dsh-dcp` / `name: '@aiwayds/dsh-dcp'`，重启 dsh。注意当前宿主在补丁层就会跳过这种行（日志 `patch: name mismatch for "compaction-basic" ... skipping`），此时 dsh-dcp 不会加载、`/dcp` 不存在，也不会见到这条引擎告警——按上面手改即可。
- **让位暂停** → 日志 `dsh-dcp: automatic compaction paused — another compaction engine is active (...); /dcp compact still works` 表示有别的非官方压缩引擎在跑，dsh-dcp 暂停自动压缩；恢复时记 `dsh-dcp: automatic compaction resumed`。

## 升级与迁移

从 0.17.x 及更早版本升级，**不需要做任何操作**：

- **首次启动自动迁移**：如果 `/compact` 不可用是旧版 `npx dsh-dcp-setup` 写入的安装块造成的（带 setup 标记的块里官方 `compaction-basic` 是 `disabled: true`），升级后第一次启动时 dsh-dcp 按升级前的布局工作（注册在根作用域，`/compact` 仍可用），同时在后台把 setup 写入的 `compaction-basic` 条目的 `disabled: true` 原地迁移成 `config: { auto: false }`，并打一行 info 说明迁移了哪个文件；下次启动自动进入并存布局。官方条目已带块形式 `config:` 时把 `auto: false` 并入其中（作为第一个子键，用户原有的键保留）；行内 `config: { ... }`、空 `config:` 或已有 `auto` 的块不自动改（启动告警仍给出手动步骤：删除 `disabled: true` 并在 `config` 下加 `auto: false`，或把已有的 `auto` 设为 `false`）。迁移前做带日期的备份（精确到秒，同名追加 `-1`、`-2`…），只改 setup 自己写入的那一块，文件其余内容不动，写入用同目录临时文件再 rename 原子替换。迁移成功但文件里别处还留着一条手写的 `disabled: true` 时，打一行 info 说明 setup 块已迁移、那条手写条目仍需手动改成 `config: { auto: false }`；真正的写后校验失败（重读失败、解析不了、setup 块仍是旧形态）会先从备份恢复原文件，再告警并给出手动步骤。
- **只检查两个文件**：当前 profile 的 `cordis.patch.yml` 与 home patch（`$DSH_HOME/cordis.patch.yml`）；两处都有老块就都迁移，其它 profile 的 patch 不碰。根作用域已被别的压缩引擎占用时保持隔离，但文件照样迁移；一个文件迁移失败（文件只读等）不影响另一个文件，失败的那个给出告警和手动步骤，插件照常工作。
- **重跑 `npx dsh-dcp-setup` 仍然可用**（命令行为不变：幂等、带日期备份、只追加），但不再是升级必需的步骤。
- **用户手写的 `disabled: true`**（不带 setup 标记）不会被自动改：启动仍有一条告警，指明 `/compact` 不可用以及手改方法（把该条目改成 `config: { auto: false }`，删掉 `disabled: true`；或删掉手写行后重跑 `npx dsh-dcp-setup`）。迁移失败时也是告警加同样的手动步骤。
- **替换式挂载**在当前宿主上不会被补丁层接受：补丁条目 `id: compaction-basic` 但 `name` 指向 dsh-dcp 时，当前宿主（已验证 0.3.0-rc.1；rc.4 未验证）会跳过该行并打日志 `patch: name mismatch for "compaction-basic" (expected "@deepseek-ai/dsh-compaction-basic", got "..."), skipping`——官方引擎保持启用、dsh-dcp 没有加载、`/dcp` 不存在。按手改步骤改回官方 `name` + `config: { auto: false }` 另加 `- insert:` 挂载 `id: dsh-dcp` / `name: '@aiwayds/dsh-dcp'` 后重启。已物化的替换式条目由引擎兜底（根作用域注册 + 迁移告警），不是受支持的安装方式。
