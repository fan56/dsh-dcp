# dsh-dcp 对外模式接口（`dshDcp`）

给插件作者的接入说明：其它插件如何读取、切换 dsh-dcp 的 `mode`（`auto` / `manual`），以及如何把修改持久化到宿主配置或补丁文件。实现见 `lib/mode.js`、`lib/index.js`；类型声明见 `types/mode.d.ts`（包导出 `@aiwayds/dsh-dcp/mode`）；配套英文版见 [mode-interface.en.md](mode-interface.en.md)。

## 1. 获取服务

dsh-dcp 在**入口 ctx**（不是隔离的 `compaction` 作用域）用 `ctx.provide('dshDcp', …)` 暴露一个普通对象服务。引擎实例与这个服务对象在 dsh-dcp 加载期间保持不变：`setMode` 不会重挂载引擎，也不会替换服务对象。

**不要在自己的插件 `apply()`（加载函数）里同步取一次就长期持有。** 插件的加载顺序由宿主决定，你的 `apply()` 运行时 dsh-dcp 可能还没加载，`ctx.get('dshDcp')` 此时返回 `undefined`，之后也不会自动补上；dsh-dcp 卸载后旧对象同样失效（`setMode` 抛 `not-loaded`）。用依赖注入，或在真正用到时再取：

```js
// 推荐：依赖注入——dshDcp 服务就绪时回调才执行，dsh-dcp 卸载/重载时这个作用域跟着销毁重建
ctx.inject(['dshDcp'], (ctx) => {
  const dsh = ctx.dshDcp // 这里一定不是 undefined
  const mode = dsh.getMode() // 'auto' | 'manual'
})

// 或者：每次使用时延迟取（不要在加载时取一次长期持有）
function currentMode(ctx) {
  const dsh = ctx.get('dshDcp')
  if (!dsh) return undefined // dsh-dcp 还没加载或已卸载
  return dsh.getMode()
}
```

- `ctx.inject(['dshDcp'], cb)` 在 `dshDcp` 服务就绪后运行回调，回调收到带 `dshDcp` 的作用域；服务卸载时该作用域随之销毁。等价地，可以在自己的插件里静态声明 `inject: ['dshDcp']` 后访问 `ctx.dshDcp`；没声明时直接读 `ctx.dshDcp` 会触发宿主的注入守卫错误。
- `ctx.get('dshDcp')` 在未提供时返回 `undefined`，不抛错；服务随 dsh-dcp 卸载注销，缓存旧引用没有意义。
- dsh-dcp 可能在保存途中卸载：写入在卸载前已成功时 `setMode` 照常返回结果（含 `storage`，宿主写入时还含 `revision`）且不发事件，写入失败按原有失败规则处理（不回滚）；只有调用开始时引擎已卸载（含排队中尚未开始执行的调用）才抛 `DcpModeError('not-loaded')`，调用方要处理（见第 7 节），不要用 `.catch(() => {})` 吞掉。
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
- `setMode(mode, options?)`：修改模式，默认同时持久化，详见下文。只接受小写的 `'auto'` / `'manual'`（大小写敏感，其它入口见第 6 节）。

## 2. 模式语义

| mode | 含义 |
|---|---|
| `auto`（默认） | 四条自动触发路径照常工作：压力触发、上下文溢出恢复、轮数间隔（`roundInterval`）、模型切换（`onModelSwitch: auto`）。 |
| `manual` | 四条自动触发路径全部关闭；手动命令（`/dcp compact`、`/dcp prune`、`/dcp set …`）仍然可用。`dsh-dcp` 自己不会发起任何自动压缩。 |

- 切换后 dsh-dcp 立即重算让位闸门并打出过渡日志：进入 `manual` 打一次 `dsh-dcp: automatic compaction is off (mode: manual); /dcp compact still works`；恢复 `auto` 打一次 `dsh-dcp: automatic compaction resumed`。
- 启动时配置已经是 `manual`：启动打一行 info（同上 `automatic compaction is off`）；之后从 `manual` 切回 `auto` 再打一行 `resumed`。
- 让位状态 `coexist.pauseReason`：`manual` 模式与「别的引擎在运行」同时成立时报 `'manual'`（manual 优先）。
- `/dcp status` 的配置行含 `mode=<当前值>`（如 `mode=auto` / `mode=manual`）。

## 3. `setMode` 的选项与返回值

```ts
interface DcpModeSetOptions {
  expectedRevision?: number          // 宿主 settings.describe() 给出的 revision（非负整数）；不匹配抛 conflict；persist: false 时忽略
  persist?: boolean | 'required'     // 默认 true：写配置；false：只改本次运行；'required'：写不成抛错并回滚
}

interface DcpModeSetResult {
  mode: 'auto' | 'manual'            // 生效后的模式
  previous: 'auto' | 'manual'        // 调用前的模式（串行队列内读到的真实值）
  persisted: boolean                 // 是否已写入（宿主配置或补丁文件）
  reason?: 'not-requested' | 'not-writable' // 只在 persisted: false 时出现
  revision?: number                  // 只在 storage: 'settings' 时出现：写入后该配置命名空间的新 revision
  storage?: 'settings' | 'file'      // 只在 persisted: true 时出现：写入位置
}

interface DcpModeEventInfo {
  persisted: boolean
  reason?: 'not-requested' | 'not-writable' // 只在 persisted: false 时出现
  storage?: 'settings' | 'file'      // 只在 persisted: true 时出现：写入位置
}
```

选项校验（在执行任何改动前）：

- `options` 可以省略；给了就必须是普通对象（非 `null`、非数组）。
- `persist` 省略时为 `true`；只接受 `true`、`false`、`'required'`。
- `expectedRevision` 省略，或为非负整数（`0` 可以，负数、小数、字符串都不行）。
- 不满足任一条 → 抛 `DcpModeError`，`code === 'invalid-options'`，不改内存、不发事件。
- `persist: false` 时**忽略** `expectedRevision`：不读 `describe()`、不比对 revision、不会因此抛 `conflict`。

执行顺序与并发：

1. 校验 `mode`：不是小写 `'auto'` / `'manual'` 抛 `DcpModeError('invalid-mode')`。
2. 校验 `options`（见上）：不合法抛 `DcpModeError('invalid-options')`。
3. **串行化**：同一引擎上的 `setMode` 调用按到达顺序逐个执行，后调用的在前一个完成后生效，最终状态是最后一次调用的结果。每次调用执行时读取当时的 `mode` 作为 `previous`（队列内的真实值，不是发起调用时的值）。引擎已卸载则抛 `DcpModeError('not-loaded')`。
4. 传了 `expectedRevision` 且 `persist !== false`：读取 `settings.describe()` 找到本条目命名空间（默认 `dsh-dcp`，实际取入口 entry id）。找不到命名空间按「宿主写不进」处理（转入第 6 步，尝试文件兜底）；`revision` 不相等直接抛 `DcpModeError('conflict')`，**不改内存**。
5. **先改内存**：更新内存里的 `mode`（`getMode()` 在此后立即可见新值），并记下本次运行的覆盖值（见第 6 节），使这次修改不会被之后其它配置键的保存冲掉。
6. 持久化（`persist !== false`）：先通过宿主 `settings.mutate(命名空间, [{ op: 'set', path: ['mode'], value: mode }], expectedRevision)` 写配置：**不改写宿主持有的生效配置对象、不重挂载引擎**；写入成功后由宿主的热更新机制（`loader/volatile-update`）同步进引擎。引擎实例与 `dshDcp` 服务对象保持不变，所以连续调用不会报 `not-loaded`。
   - 宿主写入成功：清除本次运行的覆盖值（宿主值接管），返回 `persisted: true, storage: 'settings'`，`revision` 为重新 `describe()` 得到的新版本号。
   - 宿主抛 `SETTINGS_CONFLICT`（预检之后、写入之前配置被别处改了）：若内存仍是本次设置的值，回滚内存到 `previous`；抛 `DcpModeError('conflict')`。此时不走文件兜底，也不动文件。
   - 其他失败（没有 `settings` 服务、命名空间不可配置、宿主拒绝写入等）：尝试**补丁文件兜底**——在当前 profile 的 `cordis.patch.yml` 或 home patch（`$DSH_HOME/cordis.patch.yml`）里找到自己条目（`- insert:` 下 `id` 为入口 id 的项），在它 `config:` 下新增或替换 `mode:` 行；写之前留一个滚动备份 `<文件>.bak.dsh-dcp`（每次覆盖），用同目录临时文件再 rename 原子替换；文件里已经是目标值时不重写也不备份。成功时返回 `persisted: true, storage: 'file'`，**没有 `revision`**；本次运行立即生效（内存里的值与本次运行覆盖值保留，宿主文件里的 `mode` 下次启动才生效）。
   - 文件兜底也写不了（条目 `config` 是流式写法 `config: { ... }`、条目重复、找不到自己条目、文件读写失败等）：`persist === 'required'` 时若内存仍是本次设置的值则回滚到 `previous`，并抛 `DcpModeError('not-writable')`（`detail` 携带宿主原始原因）；否则保留内存修改与本次运行覆盖值，返回 `persisted: false, reason: 'not-writable'`。不动文件。
   - `persist === false`：不调用宿主、也不写文件；保留内存修改与本次运行覆盖值，返回 `persisted: false, reason: 'not-requested'`。
   - **回滚条件**：任何回滚（`SETTINGS_CONFLICT`、`'required'` 的写入失败）只在内存仍是本次设置的值时执行；若后来的调用已经改了它，就不动内存。
   - **保存途中被卸载**：不再改内存、不再发事件；若写入在卸载前已成功，照常返回结果（含 `storage`，宿主写入时还含 `revision`），否则按对应的失败规则返回或抛错（不回滚）；只有调用一开始引擎就已卸载（含排队中尚未开始执行的调用）才抛 `not-loaded`。
   - 请求的 `mode` 与当前相同：照常执行（幂等写入，不跳过；事件里 `previous === mode`）。
7. 在入口 ctx 上发事件 `dsh-dcp/mode`，参数 `(mode, previous, info)`，`info` 为 `{ persisted, reason?, storage? }`（`reason` 只在未持久化时出现，`storage` 只在已持久化时出现）；然后立即重算让位闸门并打过渡日志（若状态变化）。

失败与内存状态小结：校验失败与预检的 `conflict`/`not-loaded` 都在改内存前抛错；宿主写入失败（非并发冲突）先尝试补丁文件兜底，成功即 `persisted: true, storage: 'file'`；只有 `SETTINGS_CONFLICT` 与「宿主和文件都写不成且 `persist: 'required'`」会回滚内存。默认 `persist: true` 的普通写入失败（含文件兜底也失败）不抛错，保留内存修改并返回 `persisted: false, reason: 'not-writable'`。

## 4. 错误码

`DcpModeError extends Error`，字段：`code`（稳定机器码）、`message`、`detail?`（底层宿主原因）。

| `code` | 何时抛出 | 内存状态 |
|---|---|---|
| `invalid-mode` | `mode` 不是小写 `'auto'` 或 `'manual'` | 未改动 |
| `invalid-options` | `options` 不是对象（也不是省略）、`persist` 不是 `true`/`false`/`'required'`、`expectedRevision` 不是非负整数 | 未改动 |
| `not-loaded` | 调用开始时 dsh-dcp 引擎已卸载（含排队中尚未开始执行的调用） | 未改动 |
| `conflict` | `expectedRevision` 与当前 revision 不等；或 `settings.mutate` 抛 `SETTINGS_CONFLICT` | 前者未改动；后者若内存仍是本次设置的值则回滚到 `previous` |
| `not-writable` | 仅 `persist: 'required'` 且宿主与补丁文件兜底都写不成（无 `settings`、命名空间不可配置、宿主拒绝写入且文件兜底也写不了：流式 `config`、条目重复、找不到条目等） | 写入失败时若内存仍是本次设置的值则回滚到 `previous`；`detail` 为宿主原因 |

`persist` 为默认 `true` 时，普通写入失败（含文件兜底也写不了）**不抛错**，而是返回 `persisted: false, reason: 'not-writable'`，调用方可自行决定是否提示或重试。

## 5. 事件

```js
ctx.on('dsh-dcp/mode', (mode, previous, info) => {
  // mode: 新值；previous: 旧值（串行队列内读到的真实值，与当前相同也照发）
  // info: DcpModeEventInfo —— { persisted: boolean, reason?: 'not-requested' | 'not-writable', storage?: 'settings' | 'file' }
})
```

- `info.reason` 只在未持久化（`info.persisted === false`）时出现，取值为 `'not-requested'` 或 `'not-writable'`；持久化成功时 `reason` 为 `undefined`。
- `info.storage` 只在已持久化（`info.persisted === true`）时出现：`'settings'`（宿主写入，结果里带 `revision`）或 `'file'`（补丁文件兜底，结果里没有 `revision`）；未持久化时 `storage` 为 `undefined`。
- 只在 `setMode` 正常返回（内存已改）时触发；抛错的调用（`invalid-mode`、`invalid-options`、`not-loaded`、`conflict`、`not-writable`）以及保存途中被卸载的调用不发事件。
- `persisted: false` 时仍发事件。
- 通过 `/dcp set mode …` 或配置热更新（`loader/volatile-update`）改模式**不会**发这个事件；需要监听所有来源时请同时订阅 `loader/volatile-update` 或直接轮询 `getMode()`。

## 6. 持久化、本次运行覆盖值与写入边界

- **写入位置（`storage`）**：`setMode` 默认先走宿主 `settings` 服务：bundle 方式安装时成功写入 profile 的 `cordis.patch.yml`（命名空间为 dsh-dcp 的 entry id，insert 挂载默认是 `dsh-dcp`），结果和事件带 `storage: 'settings'` 与 `revision`，不重挂载引擎，由宿主热更新机制同步，重启后仍生效。宿主 `settings.mutate` 不可用或拒绝写入（非并发冲突）时走**补丁文件兜底**：在补丁文件里自己条目的 `config:` 下新增或替换 `mode:` 行，结果和事件带 `storage: 'file'`，**没有 `revision`**；本次运行立即生效，下次启动由文件里的 `mode` 生效。文件兜底后，宿主的设置面板在下一次启动前仍显示旧值（`getMode()`、`/dcp status` 显示的是新值）。
- **谁走宿主路径、谁走文件兜底**：bundle 方式安装（条目 `name` 是包名 `@aiwayds/dsh-dcp`）宿主写入成功时是 `storage: 'settings'`（带 `revision`）；`npx dsh-dcp-setup` 写入的条目是绝对路径（`scripts/setup.mjs` 用安装目录拼出的 `lib/index.js` 路径），真实宿主上实测这种条目 `settings.mutate` 会被拒（典型原因 `Configuration for "dsh-dcp" is overridden by a home patch or command-line overlay`），所以 setup 方式安装——无论写在 home patch 还是 `--profile` 指定的 profile patch——都走文件兜底（`storage: 'file'`）。宿主没有 `settings` 服务（如 `sdk-minimal`）也走文件兜底。
- **文件兜底的行为**：按「当前 profile 的 `cordis.patch.yml` → home patch（`$DSH_HOME/cordis.patch.yml`）」的顺序，在第一个含自己条目的文件里改写；profile patch 里有自己的条目就只改它，不动 home patch。只改自己条目（`- insert:` 下 `id` 为入口 id 的项）`config:` 下的 `mode:` 行，文件其它内容（注释、引号、行尾风格等）保持不变；写之前留一个滚动备份 `<文件>.bak.dsh-dcp`（每次覆盖，只保留最近一份），用同目录临时文件再 rename 原子替换；文件已经是目标值时不重写也不备份。`persist: false` 和并发冲突（`conflict`）不走文件兜底。
- **文件兜底写不了的情况**：条目 `config` 是流式写法（`config: { ... }`）、条目 `id` 出现不止一次、找不到自己条目，或文件读写失败——如实返回 `persisted: false, reason: 'not-writable'`，不动文件；`persist: 'required'` 抛 `not-writable` 并回滚内存。profile patch 里有自己的条目但写不了时，不会回退去改 home patch。
- **什么时候没有 `revision`**：`storage: 'file'` 的结果没有 `revision`；`persisted: false` 也没有。传了 `expectedRevision` 时只在宿主路径预检（不匹配抛 `conflict`，此时不动文件也不走文件兜底）与宿主写入时使用；文件兜底不校验也不返回 `revision`。
- **本次运行覆盖值**：`persist: false`、文件兜底写入成功（`storage: 'file'`）或写不进时的回退（默认 `persist: true` 的 `persisted: false, reason: 'not-writable'`），以及 `/dcp set mode`，都会设置一个「本次运行」的覆盖值。它**活过别的配置键的保存**：之后再保存其它键（配置面板保存、宿主热更新等）不会把这次会话的模式改动冲回文件里的旧值。这一点与其它 `/dcp set` 键不同——其它键的会话内修改会被之后的配置保存重置，是既有行为。覆盖值只在两种情况下清除：一次宿主路径的 `setMode` 成功（`storage: 'settings'`）；或文件里的 `mode` 被别处改了（例如在配置面板里改了 `mode`）。
- **`/dcp set mode` 与 `setMode` 的入口规则不同**：`/dcp set mode` 接受 `auto` / `manual` / `自动` / `手动`，并且不区分大小写；`setMode()` 严格只接受小写 `'auto'` / `'manual'`。
- `/dcp set mode manual|auto`（也接受 `手动` / `自动`，不区分大小写）只改当前会话内存，**不写配置**；需要持久化请用 `setMode` 或直接改配置文件。
- 需要防并发覆盖时，把 `settings.describe()` 里该命名空间的 `revision` 作为 `expectedRevision` 传入；不匹配会得到 `conflict`。`persist: false` 时 `expectedRevision` 被忽略。

## 7. 最小示例（live-compact 类插件）

```js
// 另一插件：短暂让 dsh-dcp 停止自动压缩，离开时恢复。
import { DcpModeError, DCP_MODE_EVENT } from '@aiwayds/dsh-dcp/mode'

export const name = 'my-compact-plugin'

export function apply(ctx) {
  // 依赖注入：dshDcp 就绪时才跑；dsh-dcp 卸载/重载时这个作用域跟着销毁重建。
  // 不要在 apply() 里同步 ctx.get('dshDcp') 一次就长期持有——此时 dsh-dcp 可能还没加载。
  ctx.inject(['dshDcp'], (ctx) => {
    const dsh = ctx.dshDcp

    ctx.effect(() => {
      let active = true
      let previous
      const off = ctx.on(DCP_MODE_EVENT, (mode, prev, info) => {
        ctx.logger?.info?.(`dsh-dcp mode: ${prev} -> ${mode} (persisted=${info.persisted}${info.reason ? `, ${info.reason}` : ''}${info.storage ? `, ${info.storage}` : ''})`)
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
          if (error instanceof DcpModeError && error.code === 'not-loaded') return // dsh-dcp 已卸载，无需切换
          ctx.logger?.warn?.(`could not switch dsh-dcp to manual: ${error?.message ?? error}`)
        }
      })()
      return () => {
        active = false
        off?.()
        // 恢复模式；失败时记日志或显式处理 not-loaded，不要吞错。
        void (async () => {
          try {
            await dsh.setMode(previous ?? 'auto')
          } catch (error) {
            if (error instanceof DcpModeError && error.code === 'not-loaded') return // 引擎已卸载，无需恢复
            ctx.logger?.warn?.(`could not restore dsh-dcp mode: ${error?.message ?? error}`)
          }
        })()
      }
    }, 'my-compact-plugin dsh-dcp mode coordination')
  })
}
```

要点：`apply()` 里不要同步 `ctx.get('dshDcp')` 一次后长期持有，用 `ctx.inject(['dshDcp'], …)` 或使用时延迟 `ctx.get('dshDcp')`；写入可能只落内存（检查 `result.persisted` / `reason`），持久化时按 `result.storage` 区分宿主写入（带 `revision`）与补丁文件兜底（无 `revision`）；退出时用 `ctx.effect` 的清理函数恢复；`not-loaded` 要显式处理，不要 `.catch(() => {})`；需要强一致时加 `persist: 'required'` 并捕获 `DcpModeError`。

## 8. TypeScript 用法

```ts
import type { DshDcpService, DcpModeSetResult, DcpModeEventInfo } from '@aiwayds/dsh-dcp/mode'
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
      // error.code: 'invalid-mode' | 'invalid-options' | 'conflict' | 'not-writable' | 'not-loaded'
      // error.detail: 宿主机原始原因（可能为 undefined）
      ctx.logger?.warn?.(`dsh-dcp setMode failed (${error.code}): ${error.detail ?? error.message}`)
    }
    throw error
  }
}

function onMode(info: DcpModeEventInfo): void {
  // info.reason: 'not-requested' | 'not-writable' | undefined（仅 persisted: false 时存在）
  // info.storage: 'settings' | 'file' | undefined（仅 persisted: true 时存在）
  void info
}
```

声明文件不依赖任何宿主类型包；`@aiwayds/dsh-dcp/mode` 同时导出运行时常量（`DCP_MODES`、`DCP_SERVICE_NAME`、`DCP_MODE_EVENT`、`DCP_MODE_KEY`、`DCP_MODE_FIELDS`、`DCP_MODE_REASONS`、`DCP_MODE_ERROR_CODES`、`DcpModeError`、`parseDcpMode`）与上述类型（`DcpMode`、`DcpModeErrorCode`、`DcpModeSetOptions`、`DcpModeSetResult`、`DcpModeEventInfo`、`DshDcpService`）。
