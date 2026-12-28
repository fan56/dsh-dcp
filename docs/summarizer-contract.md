# 摘要函数契约

`@aiwayds/dsh-dcp/summarizer` 的公开契约：入参、校验错误、返回形状、预算边界与 estimator 约定。事实对齐本仓源码（核对日期 2026-12-23；源码出处：`lib/summarizer.js`、`lib/config.js`，类型声明：`types/summarizer.d.ts`）。

## 用途与调用方式

```js
import { summarizeDeterministically } from '@aiwayds/dsh-dcp/summarizer'

const { summary, provider, model } = summarizeDeterministically(
  { messages },
  { language: 'zh', maxSummaryTokens: 1024 },
)
const text = summary[0].text
```

- 纯函数、同步、确定性：相同输入永远得到相同输出，不调用任何模型。
- 不需要 dsh-dcp 插件被激活，也不经过 Cordis；模块图在运行时只引用 `@deepseek-ai/dsh-compaction/checkpoint` 叶子入口与本地 `lib/config.js`、`lib/patterns.js`、`lib/show-value.js`。
- 同一子路径还导出 `estimateMessageTokens(message, mode?)`，供调用方复算默认启发式估算。

## 入参

`summarizeDeterministically(input, dcp?, estimateMessageLike?)`

- `input`：`{ messages }`，`messages` 必须是数组；每个元素是对象且 `content` 必须是数组，`content` 的每个元素也必须是对象（形状见 `types/summarizer.d.ts` 的 `DcpSummaryMessage`，它是宿主消息形状的宽松子集，额外字段被忽略；`messages`/`content` 声明为只读数组，宿主 `Message[]` 可直接赋值）。注意：在 TypeScript 下直接写对象字面量并带上宿主额外字段（如 `id`）会触发多余属性检查而报 `TS2353`；把消息放进变量、函数返回值或接口类型的值里传入即可（宿主 `Message[]` 可直接传）。消息的 `source` 可省略或为 `null`，按不带 producer 元数据的普通消息处理。
- `dcp`：可省略，或只传部分字段。缺省字段取 `lib/config.js` 的 `DEFAULTS`；摘要器实际读取的字段与默认值：

| 字段 | 默认值 | 说明 |
|---|---|---|
| `language` | `'en'` | `'en'` 或 `'zh'` |
| `tokenEstimate` | `'cjk'` | 默认 estimator 的模式：`'cjk'` 或 `'ascii'` |
| `maxSummaryTokens` | `2048` | 摘要 token 预算上限（正整数） |
| `maxItems` | `10` | 每个 section 最大条目数（正整数） |
| `maxItemChars` | `200` | 单条目最大字符数（正整数） |
| `dedup` | `true` | 折叠重复工具调用 |
| `purgeErrors` | `true` | 折叠较早报错 |
| `protectedTools` | `['write', 'edit', 'apply_patch']` | 受保护工具名单 |
| `protectedFilePatterns` | `[]` | 受保护文件 glob 名单 |

- 其他已知 dsh-dcp 配置键（`pruneBeforeCompact`、`purgeErrorTurns`、`roundInterval`、`notice`、`onModelSwitch`、`modelSwitchMinTokens`、`uiLanguage`）传入时仍会按与插件配置共用的校验规则校验，但摘要器不读取其值。
- 未知键被忽略：既不校验也不复制进解析后的配置。
- `estimateMessageLike`：可选的 token 估算函数，约定见下文。

## 校验与错误

所有校验失败都抛 `TypeError`，消息带字段名与收到的值（字符串以 JSON 引号展示，其他值按 `String`/JSON 展示）：

| 条件 | 错误消息 |
|---|---|
| `input` 非对象（`null`、数组、原始值） | `summarizeDeterministically: input must be an object with a messages array (got ...)` |
| 缺 `messages` 或 `messages` 非数组 | `summarizeDeterministically: input.messages must be an array (got ...)` |
| `dcp` 非对象（`null`、数组、原始值） | `summarizeDeterministically: dcp must be an object (got ...)` |
| `dcp.maxSummaryTokens` 等字段非法 | `DcpConfig: <字段> <要求> (got <值>)`，如 `DcpConfig: maxSummaryTokens must be a positive integer (got "2048")` |
| `language` 非法 | `DcpConfig: language must be "en" or "zh" (got "fr")` |
| `tokenEstimate` 非法 | `DcpConfig: tokenEstimate must be "cjk" or "ascii" (got ...)` |
| `estimateMessageLike` 非函数 | `summarizeDeterministically: estimateMessageLike must be a function (got ...)` |
| `estimateMessageLike` 返回非数字或非有限数 | `summarizeDeterministically: estimateMessageLike must return a finite number (got ...)` |
| `messages[i]` 非对象 | `summarizeDeterministically: messages[i] must be an object (got ...)` |
| `messages[i].content` 非数组 | `summarizeDeterministically: messages[i].content must be an array (got ...)` |
| `messages[i].content[j]` 非对象 | `summarizeDeterministically: messages[i].content[j] must be an object (got ...)` |

校验顺序：`input` 形状 → `dcp` 对象及字段 → `estimateMessageLike` 是否函数 → 空数组提前返回 → 逐条校验 `messages[i]`、`messages[i].content` 及其元素 `messages[i].content[j]`。因此空输入仍会校验 `dcp` 字段与 estimator 类型，但不会调用 estimator。

## 返回形状

```js
{
  summary: [{ type: 'text', text: '<摘要文本>' }],
  provider: 'dsh-dcp',
  model: 'deterministic-v1',
}
```

`summary` 恒为单个文本块；`provider` / `model` 当前取值分别为 `'dsh-dcp'` 与 `'deterministic-v1'`。

## 预算

- 区域估算 `regionTokens` = 对 `messages` 每条消息调用一次 estimator 求和。
- 实际目标预算 `targetTokens = min(maxSummaryTokens, floor(regionTokens × 0.45))`。
- 输出文本的估算不超过 `targetTokens`，**唯一例外**是裁剪下限文本（最多 40 个码点）本身超预算（例如 `maxSummaryTokens: 1`，或区域估算过小导致 `targetTokens` 很小）。此时仍返回该下限文本。
- 生成路径：完整摘要 → 逐级降级尝试（`sectionCap: 3 / itemChars: 80 / dropEmpty`、`sectionCap: 2 / itemChars: 60 / dropEmpty`、固定结构 terse 文本），仍超预算时按码点二分截断，不低于 `min(文本长度, 40)` 个码点。
- 估算口径是 CJK/ASCII 字符启发式（`cjk`：CJK 字符按约 2 字符/token、ASCII 按 4 字符/token；`ascii`：全部按 4 字符/token），**不是**宿主的 tokenMeter，调用方要自留余量。例如调用方若把摘要包进带前导文本的检查点消息再做帧大小复核，包装部分（前导文本、标记等）的 token 也要算进去。

## 空输入

`messages: []` 返回：

```js
{ summary: [{ type: 'text', text: '' }], provider: 'dsh-dcp', model: 'deterministic-v1' }
```

不抛错（前提是 `input`/`dcp`/estimator 类型合法）；不调用 estimator。

调用方不应以空区域调用：返回的空文本不是可提交的检查点（宿主要求至少一个非空文本块，且摘要必须小于被替换区间）；遇到空区域调用方应自行 no-op，不要为它构造检查点消息。

## 语言

- 由 `dcp.language` 决定（`'en'` / `'zh'`），不自动检测输入语言。
- section 标题恒为英文：`Primary Request and Intent`、`Key Technical Concepts`、`Files and Code`、`Errors and Fixes`、`Pending Jobs`、`Current Work`、`Next Step`、`Critical Context`。
- `language: 'zh'` 切换提示类文案（空 section 的 `（无）`、省略提示、去重说明、上下文说明、terse 头、近期命令标签）并额外启用中文报错关键词与「待办：」标记识别；terse 降级文本里的 `Request:` / `Files:` / `Errors:` / `Next:` / `Prior:` 标签仍为英文。

## estimator 约定

`estimateMessageLike(message)` 由调用方提供，摘要器对它加了一层校验（返回非有限数即抛 `TypeError`）：

- 对区域内每条消息调用一次，参数是调用方传入的消息对象本身（不克隆）。
- 对候选摘要文本调用时收到合成消息：`{ role: 'user', content: [{ type: 'text', text }], source: { kind: 'user' } }`。候选估算会在降级尝试选择与二分截断过程中被调用多次。
- 必须同步返回有限数字；不支持 Promise。
- 不传时使用内置 `estimateMessageTokens(message, dcp.tokenEstimate)`。

## 承诺范围

最小承诺，仅包含：

- 公开函数名与参数个数：`summarizeDeterministically(input, dcp?, estimateMessageLike?)`、`estimateMessageTokens(message, mode?)`。
- 入参形状（`input.messages`、可省略/部分的 `dcp`、可选 estimator）。
- 返回形状（`summary: [{ type: 'text', text }]`、`provider`、`model`）。
- 预算边界：输出估算不超过 `targetTokens`，除 40 个码点下限本身的例外。

**不承诺**摘要文字的段落划分、措辞、条目顺序与数量、降级路径细节。承诺项的变更会提前一个次版本在 CHANGELOG 预告。

## 0.18.0 的行为变化（相对 0.17.x）

- 空输入由返回「文本前 40 个字符」改为返回空文本 `''`。
- 省略 `protectedTools` 时取默认值 `['write', 'edit', 'apply_patch']`（旧版库调用省略时等同于 `[]`）。
- 入参或配置非法时抛带字段名与收到值的 `TypeError`（旧版会出现 `NaN` 预算或深层裸报错）。
- `./summarizer` 不再在运行时引入 Cordis（改为 `@deepseek-ai/dsh-compaction/checkpoint` 叶子入口）。
- `@aiwayds/dsh-dcp/config` 的 `resolveDcpConfig` 校验失败时抛 `TypeError`（旧版为 `Error`）；`maxItems`/`maxItemChars`/`maxSummaryTokens` 的文案由 `DcpConfig: <字段> (<值>) must be a positive integer` 改为 `DcpConfig: <字段> must be a positive integer (got <值>)`，其余 12 个字段的规则说明不变，仅在末尾附上 `(got <值>)`（字符串值以 JSON 引号展示）。
- `estimateMessageLike` 返回非数字或非有限数（`NaN`、`Infinity`、字符串等）时抛 `TypeError`（旧版静默产出结果）。
- 传入部分 `dcp` 时缺省字段取默认值（旧版对缺省字段出现深层裸报错）。
- 省略 `source` 或 `source: null` 的消息按普通消息处理（旧版在检查点判断处抛裸 `TypeError`）。
- `messages[i].content` 的元素必须是对象，否则抛带索引的 `TypeError`。
