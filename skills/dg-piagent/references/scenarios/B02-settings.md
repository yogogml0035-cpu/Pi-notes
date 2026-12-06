# B02 · 管理设置项（压缩、重试、缓存预热等）

> 适用 1.8.0 ｜ 何时读：要决定嵌入会话用哪些设置、默认值各意味着什么、运行时怎么改，以及为什么服务端应该用内存设置 ｜ 核对来源：`dist/core/settings-manager.d.ts`、`dist/core/settings-defaults.d.ts`、`dist/core/settings-schema.d.ts`、`dist/core/sdk.js`（读取点）、`dist/core/agent-session.js`（读取点）、`docs/settings.md`、`examples/sdk/10-settings.ts`、`validation/src/11-scenario-b.test.ts`

## 目标与常见误区

`SettingsManager` 没有通用的 `get(key)` / `set(key, value)`。它是**类型化 getter/setter**：读用 `getCompactionSettings()`、`getRetrySettings()` 等，写用 `setCompactionEnabled()`、`setSteeringMode()` 等。想一次读全部用 `getSettings()`（返回合并后的副本）。

三个最容易带错的假设：

- **以为 `inMemory()` 与 `create()` 只是存储位置不同**：`create()` 默认信任 `cwd`，会读 `<cwd>/.pi/settings.json`；`inMemory()` 不碰磁盘，但默认同样 `projectTrusted: true`（只看传入对象，没有项目文件可读）。
- **以为改设置会通知已运行的会话**：没有设置变更事件。压缩、重试、`httpIdleTimeoutMs` 等在每次请求 / 使用时重新读取；只有队列模式（`steeringMode` / `followUpMode`）在创建会话时复制，要 `session.reload()` 或 setter 才重新同步。
- **以为设置只影响内存**：文件版 setter 会排队写回 `settings.json`，写到 `agentDir` 或 `<cwd>/.pi`。

## 构造方式

| 构造 | 读什么 | 写什么 | 用途 |
|---|---|---|---|
| `SettingsManager.create(cwd, agentDir?, options?)` | `<agentDir>/settings.json` + `<cwd>/.pi/settings.json` | 全局 setter → `agentDir`；写项目资源的 `setProject*` → `<cwd>/.pi` | CLI / 本机 |
| `SettingsManager.fromStorage(storage, options?)` | 任意 `SettingsStorage` | 同左 | 自己的存储后端 |
| `SettingsManager.inMemory(settings?, options?)` | 只读传入对象 | 只写内存 | 服务端首选 |

`options.projectTrusted` 缺省为 `true`。传 `false` 会忽略项目设置，并让写项目资源的五个 setter（`setProjectPackages` / `setProjectExtensionPaths` / `setProjectSkillPaths` / `setProjectPromptTemplatePaths` / `setProjectThemePaths`）抛 `Project is not trusted; refusing to write project settings`；`setProjectTrusted()` 不在其中，它改的就是信任本身，不抛（测试 `projectTrusted: false ignores project settings and refuses project writes`、`the five project-resource setters refuse to write when the project is untrusted; setProjectTrusted does not throw`、`SettingsManager.create() trusts the working directory by default and merges project settings over global`、`SettingsManager.inMemory() reports the baseline defaults`）。`inMemory()` 的默认信任也是 `true`。

## 服务端写法

```ts
import { SettingsManager } from "@earendil-works/pi-coding-agent";

const settingsManager = SettingsManager.inMemory(
  {
    cacheWarming: "off",
    compaction: { enabled: true, reserveTokens: 16384, keepRecentTokens: 20000 },
    retry: { enabled: true, maxRetries: 2, baseDelayMs: 1000, maxAgentDelayMs: 30000 },
    httpIdleTimeoutMs: 60000,
    defaultTools: ["read"],
  },
  { projectTrusted: false },
);
```

## 读写 API

| 操作 | 方法 | 语义 |
|---|---|---|
| 读全部 | `getSettings()` | 全局 + 项目合并后的深层副本 |
| 分层读 | `getGlobalSettings()` / `getProjectSettings()` | 各自一层，不会合并 |
| 类型化读 | `getCompactionSettings(model?)`、`getRetrySettings()`、`getProviderRetrySettings()`、`getHttpIdleTimeoutMs()`… | 带默认值填充；压缩参数可按 `provider/modelId` 覆盖 |
| 全局写 | `setCompactionEnabled()`、`setRetryEnabled()`、`setSteeringMode()`… | 更新内存并排队写回全局设置 |
| 项目写 | `setProjectPackages()`、`setProjectExtensionPaths()`、`setProjectSkillPaths()`… | 只存在于这几个方法；不受信任时抛错 |
| 运行时覆盖 | `applyOverrides(partial)` | 只改当前实例的内存视图，不写盘 |
| 重载 / 落盘 | `reload()` / `flush()` / `drainErrors()` | `flush()` 是持久化屏障；错误通过 `drainErrors()` 取出 |

文件版写入是**合并式**的：只把本次修改过的字段写回文件，不会用内存快照覆盖别人的改动（`dist/core/settings-manager.js` 的 `persistScopedSettings`）。服务端仍应使用 `inMemory()`：文件版意味着多实例互相覆盖、容器重启丢设置、以及把租户配置写进共享目录。

```ts
import { SettingsManager } from "@earendil-works/pi-coding-agent";

declare const cwd: string;
declare const agentDir: string;

const settings = SettingsManager.create(cwd, agentDir);
settings.setCompactionEnabled(false);
settings.setDefaultThinkingLevel("high");
await settings.flush(); // durability boundary
const errors = settings.drainErrors(); // surface storage failures at the app layer
```

## 嵌入者需要关心的默认值

以下默认值由测试 `SettingsManager.inMemory() reports the baseline defaults` 与 `SettingsManager.inMemory() resolves the documented defaults through getters` 从 `SettingsManager.inMemory()` 读出；作用与建议值来自 `docs/settings.md` 与源码读取点。

| 设置 | 默认值 | 作用 | 服务端建议 + 原因 |
|---|---|---|---|
| `cacheWarming` | `"idle"` | 运行中及运行后最多 30 分钟维持 prompt 缓存 | `"off"`：预热会发真实计费请求，且只在模型声明缓存寿命、预计省下 ≥$0.05 时才发 |
| `compaction.enabled` | `true` | 上下文接近窗口时自动压缩 | 保持开启；关掉后溢出路径更糟，见 [G02](G02-custom-compaction.md) |
| `compaction.reserveTokens` | `16384` | 距窗口还剩多少 token 时开始压缩 | 按模型窗口调；太小会频繁压缩 |
| `compaction.keepRecentTokens` | `20000` | 压缩时保留的近期原文 | 太小丢细节，太大压缩无效 |
| `retry.enabled` | `true` | agent 层自动重试 | 保持开启；流式请求的瞬时失败很常见 |
| `retry.maxRetries` / `baseDelayMs` / `maxAgentDelayMs` | `3` / `2000` / `60000` | 指数退避 | 面向交互的产品可降到 2 次、1 秒起 |
| `retry.provider.maxRetryDelayMs` | `60000` | 遵守服务端 `Retry-After` 的上限 | 保持；`retry.provider.maxRetries` 未设置，provider 层按 0 次重试处理，不要随意打开 |
| `httpIdleTimeoutMs` | `300000` | HTTP 头/体空闲超时 | 网关或负载均衡更短时调小；**下一次 provider 请求生效**，可热改（`setHttpIdleTimeoutMs()`） |
| `steeringMode` / `followUpMode` | `one-at-a-time` | 排队消息如何投递 | 交互产品保持；批量编排可设 `"all"` 后 `session.reload()` |
| `defaultTools` | `undefined` | 未设置时用四个内置工具 | 显式给数组，避免默认值随版本变化 |
| `transport` | `"auto"` | 支持多传输的 provider 用 SSE 还是 WebSocket | 保持 `auto`；企业代理下可钉死 |
| `defaultProjectTrust` | `"ask"` | CLI 的信任回退策略 | SDK **不读**它，见 [B04](B04-project-trust.md) |

终端与界面专属项（`theme`、`tuiMode`、`markdown.*`、`terminal.*`、`fullscreen*`、`editorPaddingX` 等）在无界面会话里没有作用，不必设置。

`getDefaultTools()` 返回 `undefined` 不等于"没有工具"：它表示没有任何设置层显式给出 `defaultTools`，此时 `createAgentSession` 用四个内置工具。

## 关键规则

- **服务端用 `inMemory(..., { projectTrusted: false })`**。它同时消除磁盘读写、项目设置注入和跨实例互相覆盖。
- **改压缩/重试不用重建会话**。这些 getter 在压缩检查、每次重试前被重新调用（`dist/core/agent-session.js`）。
- **改队列模式要 `session.reload()`**。`steeringMode` / `followUpMode` 在创建时复制到 agent 上，`reload()` 才重新同步（`dist/core/agent-session.js`）。
- **`cacheWarming` 只读全局层**。项目设置里的值被忽略，因为预热要花钱；用 `SettingsManager.inMemory({ cacheWarming: "off" })` 或全局文件设置。
- **`flush()` 后再退出**。setter 是排队写盘，进程直接退出会丢写入；写入错误也只出现在 `drainErrors()`。

## 踩坑

| 症状 | 根因 | 解法 |
|---|---|---|
| `settings.get("compaction")` 不存在 | 1.x 没有通用 getter | 用 `getCompactionSettings()` / `getSettings()` |
| 改了设置，已运行的会话没变化 | 该项在创建时复制（队列模式）；HTTP 超时、压缩、重试等是每次请求 / 使用时读取 | 队列模式 `await session.reload()` 或 `session.setSteeringMode()`；其它项下一次请求即生效 |
| 项目设置里的 `cacheWarming: "off"` 不生效 | 该设置只读全局层 | 写进 `inMemory()` 初始对象或全局 `settings.json` |
| `Project is not trusted; refusing to write project settings` | `projectTrusted: false` 下调用了写项目资源的 `setProject*`（`setProjectTrusted()` 除外） | 服务端不要写项目设置；所有配置走 `inMemory()` |
| 多实例下设置互相覆盖 | 都用文件版 `create()` 写同一个 `agentDir` | 每实例 `inMemory()`，配置由你自己的配置中心下发 |
| 设置写入失败但程序没报错 | 写盘错误被记录，不抛出 | `await flush()` 后检查 `drainErrors()` |
| 修改 `defaultTools` 后旧会话工具没变 | 工具选择在创建时解析 | 用 `session.setActiveToolsByName()` 或重建会话 |

## 相关

- 每个设置项的完整表格：[sdk_doc/13](../sdk_doc/13-settings-manager.md)
- 项目信任（`projectTrusted` 与 `defaultProjectTrust` 的关系）：[B04](B04-project-trust.md)
- 工具选择规则：[A04](A04-tool-whitelist.md)
- 压缩策略：[G02](G02-custom-compaction.md)