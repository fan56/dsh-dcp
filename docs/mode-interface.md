# dsh-dcp 对外模式接口（`dshDcp`）

给插件作者的接入说明：其它插件如何读取、切换 dsh-dcp 的 `mode`（`auto` / `manual`），以及如何把修改持久化到宿主配置文件。实现见 `lib/mode.js`、`lib/index.js`；类型声明见 `types/mode.d.ts`（包导出 `@aiwayds/dsh-dcp/mode`）；配套英文版见 [mode-interface.en.md](mode-interface.en.md)。

## 1. 获取服务

dsh-dcp 在**入口 ctx**（不是隔离的 `compaction` 作用域）用 `ctx.provide('dshDcp', …)` 暴露一个普通对象服务：

```js
const dsh = ctx.get('dshDcp')
if (!dsh) return // dsh-dcp 未加载或已卸载
const mode = dsh.getMode() // 'auto' | 'manual'
```

- 也可以在自己的插件 `inject` 里声明 `['dshDcp']`，然后直接访问 `ctx.dshDcp`。
- `ctx.get('dshDcp')` 在未提供时返回 `undefined`，不抛错；服务随 dsh-dcp 卸载注销。
- 事件与服务的名字、字段名、错误码都在 `@aiwayds/dsh-dcp/mode` 中导出为常量，消费方应引用常量而不是硬编码字符串。

服务形状：

```ts
interface DshDcpService {
  readonly version: string
  getMode(): 'auto' | 'manual'
  setMode(mode: 'auto' | 'manual', options?: DcpModeSetOptions): Promise<DcpModeSetResult>
}
```

- `version`：当前 dsh-dcp 包版本。
- `getMode()`：同步读取当前内存里的 `mode`（与 dsh-dcp 自己触发判定用的值一致）。
- `setMode(mode, options?)`：修改模式，默认同时持久化，详见下文。

## 2. 模式语义

| mode | 含义 |
|---|---|
| `auto`（默认） | 四条自动触发路径照常工作：压力触发、上下文溢出恢复、轮数间隔（`roundInterval`）、模型切换（`onModelSwitch: auto`）。 |
| `manual` | 四条自动触发路径全部关闭；手动命令（`/dcp compact`、`/dcp prune`、`/dcp set …`）仍然可用。`dsh-dcp` 自己不会发起任何自动压缩。 |

切换后 dsh-dcp 立即重算让位闸门并打出过渡日志（进入 `manual` 打一次 `dsh-dcp: automatic compaction is off (mode: manual); /dcp compact still works`，恢复 `auto` 打一次 `dsh-dcp: automatic compaction resumed`）。

## 3. `setMode` 的选项与返回值

```ts
interface DcpModeSetOptions {
  expectedRevision?: number          // 宿主 settings.describe() 给出的 revision；不匹配抛 conflict
  persist?: boolean | 'required'     // 默认 true：写配置；false：只改内存；'required'：写不成抛错并回滚
}

interface DcpModeSetResult {
  mode: 'auto' | 'manual'            // 生效后的模式
  previous: 'auto' | 'manual'        // 调用前的模式
  persisted: boolean                 // 是否已写入宿主配置
  reason?: string                    // persisted:false 的原因：'not-requested' | 'not-writable'
  revision?: number                  // persisted:true 时，写入后该配置命名空间的新 revision
}
```

`setMode` 按以下顺序执行，全部失败都在内存改动前（或回滚后）抛出，不会留下半改状态：

1. 校验 `mode`：非 `auto`/`manual` 抛 `DcpModeError('invalid-mode')`。
2. 引擎已卸载：抛 `DcpModeError('not-loaded')`。
3. 传了 `expectedRevision`：读取 `settings.describe()` 找到本条目命名空间（默认 `dsh-dcp`，实际取入口 entry id）。找不到命名空间按“写不进”处理；`revision` 不相等直接抛 `DcpModeError('conflict')`，**不改内存**。
4. 先改内存：`dcp.mode = mode`，并同步改写持有的原始配置对象上的 `mode`（避免之后别的键触发 `loader/volatile-update` 时把模式冲回旧值）。
5. 持久化（`persist !== false` 时通过宿主 `settings.mutate(命名空间, [{ op: 'set', path: ['mode'], value: mode }], expectedRevision)`）：
   - 成功：`persisted: true`，`revision` 为重新 `describe()` 得到的新版本号。
   - 宿主抛 `SETTINGS_CONFLICT`（`describe()` 与 `mutate()` 之间配置被改）：回滚内存到 `previous`，抛 `DcpModeError('conflict')`。
   - 其他失败（没有 `settings` 服务、条目不可写、宿主拒绝写入等）：`persist === 'required'` 时回滚内存并抛 `DcpModeError('not-writable')`（`detail` 携带宿主原始原因）；否则保留内存修改，返回 `persisted: false, reason: 'not-writable'`。
   - `persist === false`：不调用宿主，返回 `persisted: false, reason: 'not-requested'`。
6. 在入口 ctx 上发事件 `dsh-dcp/mode`，参数 `(mode, previous, { persisted, reason })`，然后立即重算让位闸门（过渡日志立刻可见）。

## 4. 错误码

`DcpModeError extends Error`，字段：`code`（稳定机器码）、`message`、`detail?`（底层宿主原因）。

| `code` | 何时抛出 | 内存状态 |
|---|---|---|
| `invalid-mode` | `mode` 不是 `'auto'` 或 `'manual'` | 未改动 |
| `not-loaded` | dsh-dcp 引擎已卸载 | 未改动 |
| `conflict` | `expectedRevision` 与当前 revision 不等；或 `settings.mutate` 抛 `SETTINGS_CONFLICT` | 前者未改动，后者已回滚到 `previous` |
| `not-writable` | 仅 `persist: 'required'` 且写入失败（无 `settings`、命名空间不可配置、宿主拒绝写入） | 已回滚到 `previous`；`detail` 为宿主原因 |

`persist` 为默认 `true` 时，普通写入失败**不抛错**，而是返回 `persisted: false, reason: 'not-writable'`，调用方可自行决定是否提示或重试。

## 5. 事件

```js
ctx.on('dsh-dcp/mode', (mode, previous, info) => {
  // mode: 新值；previous: 旧值
  // info: { persisted: boolean, reason?: string }
})
```

- 只在 `setMode` 正常返回（内存已改）时触发；抛错的调用（`invalid-mode`、`not-loaded`、`conflict`、`not-writable`）不发事件。
- `persisted: false` 时仍发事件，`info.reason` 为 `'not-requested'` 或 `'not-writable'`。
- 通过 `/dcp set mode …` 或配置热更新（`loader/volatile-update`）改模式**不会**发这个事件；需要监听所有来源时请同时订阅 `loader/volatile-update` 或直接轮询 `getMode()`。

## 6. 持久化与已知限制

- `setMode` 的持久化走宿主 `settings` 服务：成功写入 profile 的 `cordis.patch.yml`（命名空间为 dsh-dcp 的 entry id，insert 挂载默认是 `dsh-dcp`），不重挂载引擎，重启后仍生效。
- **已知限制（条目只在 home patch 或命令行 overlay 里）**：如果 dsh-dcp 条目只在 home patch（`~/.dsh/cordis.patch.yml`，`npx dsh-dcp-setup` 不带参数的默认目标）或命令行 overlay 里 insert，宿主 `settings.mutate` 会拒绝写入（典型原因 `Configuration for "dsh-dcp" is overridden by a home patch or command-line overlay`），`setMode` 默认返回 `persisted: false, reason: 'not-writable'`（内存修改只在本次会话有效）；`persist: 'required'` 会抛 `not-writable` 并把该原因放在 `detail`。要把模式持久化，请改用 bundle 方式安装（`dsh plugin add @aiwayds/dsh-dcp`），或用 `npx dsh-dcp-setup --profile <名字>` 装进指定 profile 的 patch（也可直接改 profile 的 `cordis.patch.yml`）。
- 宿主没有 `settings` 服务（如 `sdk-minimal`）走同一条“写不进”路径。
- `/dcp set mode manual|auto`（也接受 `手动` / `自动`）只改当前会话内存，**不写配置**；需要持久化请用 `setMode` 或直接改配置文件。
- 需要防并发覆盖时，把 `settings.describe()` 里该命名空间的 `revision` 作为 `expectedRevision` 传入；不匹配会得到 `conflict`。

## 7. 最小示例（live-compact 类插件）

```js
// 另一插件：短暂让 dsh-dcp 停止自动压缩，离开时恢复。
export const name = 'my-compact-plugin'

export function apply(ctx) {
  const dsh = ctx.get('dshDcp')
  if (!dsh) return // dsh-dcp 没装

  let previous
  ctx.effect(() => {
    let active = true
    const off = ctx.on('dsh-dcp/mode', (mode, prev, info) => {
      ctx.logger?.info?.(`dsh-dcp mode: ${prev} -> ${mode} (persisted=${info.persisted}${info.reason ? `, ${info.reason}` : ''})`)
    })
    previous = dsh.getMode()
    void (async () => {
      if (!active) return
      try {
        const result = await dsh.setMode('manual')
        if (!result.persisted) {
          ctx.logger?.warn?.(`dsh-dcp mode not persisted (${result.reason}); manual is session-only`)
        }
      } catch (error) {
        ctx.logger?.warn?.(`could not switch dsh-dcp to manual: ${error?.message ?? error}`)
      }
    })()
    return () => {
      active = false
      off?.()
      // 恢复模式；失败时至少把内存改回去
      void dsh.setMode(previous ?? 'auto').catch(() => {})
    }
  }, 'my-compact-plugin dsh-dcp mode coordination')
}
```

要点：`ctx.get('dshDcp')` 可能返回 `undefined`；写入可能只落内存（检查 `result.persisted` / `reason`）；退出时用 `ctx.effect` 的清理函数恢复；需要强一致时加 `persist: 'required'` 并捕获 `DcpModeError`。

## 8. TypeScript 用法

```ts
import type { DshDcpService, DcpModeSetResult } from '@aiwayds/dsh-dcp/mode'
import { DcpModeError } from '@aiwayds/dsh-dcp/mode'

function getDshDcp(ctx: { get(name: string): unknown }): DshDcpService | undefined {
  return ctx.get('dshDcp') as DshDcpService | undefined
}

async function pause(ctx: { get(name: string): unknown }): Promise<DcpModeSetResult | undefined> {
  const dsh = getDshDcp(ctx)
  if (!dsh) return undefined
  try {
    return await dsh.setMode('manual', { persist: 'required' })
  } catch (error) {
    if (error instanceof DcpModeError) {
      // error.code: 'invalid-mode' | 'conflict' | 'not-writable' | 'not-loaded'
      // error.detail: 宿主机原始原因（可能为 undefined）
      ctx.logger?.warn?.(`dsh-dcp setMode failed (${error.code}): ${error.detail ?? error.message}`)
    }
    throw error
  }
}
```

声明文件不依赖任何宿主类型包；`@aiwayds/dsh-dcp/mode` 同时导出运行时常量（`DCP_MODES`、`DCP_SERVICE_NAME`、`DCP_MODE_EVENT`、`DCP_MODE_FIELDS`、`DCP_MODE_REASONS`、`DCP_MODE_ERROR_CODES`、`DcpModeError`、`parseDcpMode`）与上述类型。
