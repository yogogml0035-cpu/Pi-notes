# F02 · 新建 / 切换 / 分叉会话的运行容器

> 适用 1.8.0 ｜ 何时读：要替换当前会话（/new、/resume、/fork、import），又不想让扩展、订阅和资源生命周期错乱 ｜ 核对来源：`dist/core/agent-session-runtime.d.ts`、`src/core/agent-session-runtime.ts`、`examples/sdk/13-session-runtime.ts`、`docs/sdk.md`、`validation/src/04-sessions.test.ts`、`validation/src/15-scenario-f.test.ts`

## 目标与常见误区

`AgentSessionRuntime` 不是"多会话管理器"。它只持有一个活动 `AgentSession`，替换时先拆掉旧的，再按新的 cwd 重建 cwd 绑定的服务（资源加载器、模型运行时、设置、会话管理器），最后把新会话交给 `withSession` 回调。

三个最常见的误解：

- **以为 runtime 可以同时跑多个会话。** 它是单活动会话容器；并发租户要各自建 `AgentSession`（各自的 `SessionManager` 和 services），不是在一个 runtime 里塞多个会话。
- **以为 `newSession()` 只是换 `SessionManager`。** 它还会重建服务并重新加载扩展；旧 `pi` 与旧 `ctx` 全部失效。
- **以为替换后旧订阅还工作。** 订阅绑定在旧 `AgentSession` 上；替换后必须在 `setRebindSession` 里重新订阅并重新 `bindExtensions()`。

## 它持有什么

| 成员 | 类型 | 说明 |
|---|---|---|
| `session` | `AgentSession` | 当前活动会话；替换后指向新对象 |
| `services` | `AgentSessionServices` | 当前 cwd 绑定的模型运行时、设置、资源加载器 |
| `cwd` | `string` | 当前工作目录（来自 services） |
| `diagnostics` | `readonly AgentSessionRuntimeDiagnostic[]` | 替换期间收集的诊断 |
| `modelFallbackMessage` | `string \| undefined` | 选模失败提示，来自最近一次创建 |
| `takeUnreportedDiagnostics()` | `AgentSessionRuntimeDiagnostic[]` | 取出尚未上报的诊断并标记已报 |
| `setRebindSession(fn)` | `void` | 注册"每次替换后"回调；应在创建后立刻设置 |
| `setBeforeSessionInvalidate(fn)` | `void` | 在 `session_shutdown` 之后、旧会话失效之前同步执行 |
| `newSession(options?)` | `Promise<{ cancelled }>` | 新建空会话或带 `parentSession` 的会话 |
| `switchSession(path, options?)` | `Promise<{ cancelled }>` | 打开磁盘上的会话文件并替换 |
| `fork(entryId, options?)` | `Promise<{ cancelled, selectedText? }>` | 从条目分叉；默认 `position: "before"` |
| `importFromJsonl(inputPath, cwdOverride?)` | `Promise<{ cancelled }>` | 导入 JSONL 文件并替换 |
| `dispose()` | `Promise<void>` | 中止运行、派发 `session_shutdown`、失效旧上下文并释放服务 |

完整签名与行为见 [sdk_doc/03](../sdk_doc/03-agent-session-runtime.md)。这里只讲"怎么用、什么时候用"。

## 什么时候用它

| 场景 | 选择 |
|---|---|
| 只跑一轮，或固定一个会话 | `createAgentSession()`，不需要 runtime |
| 需要 `/new`、`/resume`、`/fork`、import，且扩展生命周期要正确 | `AgentSessionRuntime` |
| 多个并发租户，每个租户一个固定会话 | 每个租户一个 `AgentSession` + 各自 `SessionManager`；不要共用一个 runtime |
| 多个并发租户，每个都可能随时替换会话 | 每个租户一个 runtime，各自持有 services |

## 最小骨架

```ts
import { join } from "node:path";
import {
  type CreateAgentSessionRuntimeFactory,
  createAgentSessionFromServices,
  createAgentSessionRuntime,
  createAgentSessionServices,
  type ExtensionCommandContextActions,
  SessionManager,
  SettingsManager,
} from "@earendil-works/pi-coding-agent";

declare const agentDir: string;
declare const cwd: string;

const createRuntime: CreateAgentSessionRuntimeFactory = async ({ cwd: sessionCwd, sessionManager, sessionStartEvent }) => {
  const services = await createAgentSessionServices({
    cwd: sessionCwd,
    agentDir,
    settingsManager: SettingsManager.inMemory({ cacheWarming: "off" }, { projectTrusted: false }),
    resourceLoaderOptions: {
      noExtensions: true,
      noSkills: true,
      noPromptTemplates: true,
      noThemes: true,
      noContextFiles: true,
    },
  });
  return {
    ...(await createAgentSessionFromServices({ services, sessionManager, sessionStartEvent })),
    services,
    diagnostics: services.diagnostics,
  };
};

const runtime = await createAgentSessionRuntime(createRuntime, {
  cwd,
  agentDir,
  // SessionManager.create(cwd) 不读取上面的 agentDir：不传第二个参数时会落到全局默认
  // agent 目录（~/.pi/agent/sessions），租户会话就混进了全局目录。
  sessionManager: SessionManager.create(cwd, join(agentDir, "sessions")),
});

/** 扩展命令里的会话方法接到这个运行时：替换会话的三个走 runtime，其余三个走它当前的 session。
 *  每个方法都在调用时才读 runtime.session，因为替换会换掉它。先声明，再绑定。 */
const commandContextActions: ExtensionCommandContextActions = {
  waitForIdle: () => runtime.session.waitForIdle(),
  newSession: (options) => runtime.newSession(options),
  fork: (entryId, options) => runtime.fork(entryId, options),
  navigateTree: (targetId, options) => runtime.session.navigateTree(targetId, options),
  switchSession: (sessionPath, options) => runtime.switchSession(sessionPath, options),
  reload: () => runtime.session.reload(),
};

runtime.setRebindSession(async (session) => {
  session.subscribe((event) => {
    if (event.type === "agent_settled") console.log("settled", event.aborted);
  });
  await session.bindExtensions({ mode: "print", commandContextActions, onError: (error) => console.error(error.event, error.error) });
});
await runtime.session.bindExtensions({ mode: "print", commandContextActions });
```

`setRebindSession` 只在**替换后**被调用；初始会话要像 `runtime.session.bindExtensions(...)` 那行一样自己绑定一次。两处都要传 `commandContextActions`：`createAgentSessionRuntime` 与 `createAgentSession` 一样不会自己接入，不传时扩展里的 `/new`、`/fork`、`/resume`、`/reload` 是不报错的空操作（见 [07](../sdk_doc/07-extensions-api.md)）。上面的映射——`newSession` / `fork` / `switchSession` 指向 runtime，`waitForIdle` / `navigateTree` / `reload` 指向 `runtime.session`——在初始绑定和每次替换后都生效（测试 `wired to an AgentSessionRuntime, the six command-context methods work after the initial bind and after every replacement`）。`createAgentSessionServices` 的默认设置会信任 cwd、发现项目资源；服务端应像上例一样显式传内存设置与 `no*` 开关（见 [B02](B02-settings.md)、[B04](B04-project-trust.md)）。

`SessionManager.create(cwd)` 只用**全局默认 agent 目录**（环境变量 `PI_CODING_AGENT_DIR` 或 `~/.pi/agent`）推导会话目录，不读取 runtime 或 `createAgentSessionServices` 的 `agentDir` 选项。服务端要把租户会话留在自己的目录，必须像上例一样显式传 `join(agentDir, "sessions")`（测试 `SessionManager.create(cwd) uses the global agent dir unless an explicit sessionDir is given`）；这也让后续 `newSession()` / `fork()` 沿用同一个自定义目录（测试 `a runtime built on a SessionManager with an explicit sessionDir keeps that directory for newSession() and fork()`）。

反过来，**从内存会话 `switchSession()` 到一个落盘的会话之后，不要接着 `newSession()`**。`switchSession()` 打开文件时沿用的是**当前**会话的自定义目录，不是那个文件所在的目录（据 `dist/core/agent-session-runtime.js` 的 `switchSession`）；内存会话没有自定义目录，于是接着 `newSession()` 新建的会话落进全局默认目录，真实机器上是 `~/.pi/agent/sessions`（测试 `after switchSession() from an in-memory session, newSession() writes the new session into the default agent directory`）。要在同一个运行时里既切换又新建，就像上例那样从带显式目录的落盘会话起步：那样 `switchSession()` 把目录带给打开的会话，之后的 `newSession()` 留在同一个目录里（据同一处源码）。

## 替换期间发生了什么

四个替换方法共用一条流水线：

1. 先派发 `session_before_switch` / `session_before_fork`（可 `cancel`）。
2. `teardownCurrent()`：`await session.abort()` → 派发 `session_shutdown`（reason 为 `new` / `resume` / `fork`）→ `beforeSessionInvalidate` → `session.dispose()`。
3. 用目标 cwd 重新 `createRuntime()`；创建失败会向调用方传播，旧会话已经拆掉，不会回滚。
4. `finishSessionReplacement()`：调用 `setRebindSession` 的回调，再调用本次的 `withSession(ctx)`。

`withSession` 拿到的是**新会话的** `ReplacedSessionContext`：可以读新 `sessionManager`、发消息、执行 `newSession` / `fork` / `switchSession`。旧 `pi` / `ctx` 在这里已经 stale，访问会抛含 `stale` 的错误（测试 `an extension ctx captured before runtime replacement throws stale afterwards`、`a captured pi and ctx throw stale after ctx.switchSession()`）。

```ts
import type { AgentSessionRuntime } from "@earendil-works/pi-coding-agent";

declare const runtime: AgentSessionRuntime;

const result = await runtime.newSession({
  withSession: async (ctx) => {
    // 旧 ctx 已失效；这里用的是新会话的上下文。
    ctx.sessionManager.getEntries();
    await ctx.sendMessage({ customType: "biz.marker", content: "new session", display: true });
  },
});
if (result.cancelled) console.log("cancelled by session_before_switch");
```

## 方法行为表

| 方法 | 取消点 | 旧会话事件 | 新会话 `session_start.reason` | 备注 |
|---|---|---|---|---|
| `newSession({ parentSession?, setup?, withSession? })` | `session_before_switch` | `session_shutdown: new` | `new` | 文件版新建文件，内存版仍是内存版；`setup` 可在绑定前写入条目 |
| `switchSession(path, { cwdOverride?, withSession? })` | `session_before_switch` | `session_shutdown: resume` | `resume` | **不校验文件存在**：路径打错会静默换成空会话，cwd 变成 `process.cwd()`；cwd 记录不存在时抛 `MissingSessionCwdError`，`cwdOverride` 用于改工作目录 |
| `fork(entryId, { position?, withSession? })` | `session_before_fork` | `session_shutdown: fork` | `fork` | 默认 `before`：entry 必须是 user 消息；`at` 可停在任何条目 |
| `importFromJsonl(path, cwdOverride?)` | `session_before_switch` | `session_shutdown: resume` | `resume` | 文件不存在抛 `SessionImportFileNotFoundError`；cwd 解析失败抛 `MissingSessionCwdError`；**要求持久化会话管理器**，in-memory runtime 会抛 `ENOENT: mkdir ''` |
| `dispose()` | 无 | `session_shutdown: quit` | — | 与 `AgentSession.dispose()` 不同：它派发 shutdown 并等待凭据落盘 |

## 关键规则

- **`SessionManager.create(cwd)` 不继承 runtime 的 `agentDir`。** 不传第二个参数时它会用全局默认 agent 目录（`PI_CODING_AGENT_DIR` 或 `~/.pi/agent`）；服务端必须显式传 `join(agentDir, "sessions")`（测试 `SessionManager.create(cwd) uses the global agent dir unless an explicit sessionDir is given`）。
- **`switchSession()` 不校验目标路径存在，`importFromJsonl()` 会校验。** `switchSession()` 对不存在的文件会生成一个空会话，并把 cwd 回退为 `process.cwd()`，调用仍返回 `{ cancelled: false }`（测试 `switchSession() on a missing path silently creates an empty session in process.cwd()`）；调用前自己 `existsSync`。`importFromJsonl()` 对不存在的文件抛 `SessionImportFileNotFoundError`（见 [03](../sdk_doc/03-agent-session-runtime.md)）；它要求持久化会话管理器，in-memory runtime 会抛 `ENOENT`（测试 `importFromJsonl() on an in-memory runtime throws ENOENT for the empty session dir`）。
- **替换后必须重新订阅并重新绑定扩展。** 旧 `AgentSession` 被 `dispose()` 断开；新会话没有旧订阅，`session_start` 也不会自动重放给旧 `pi`（`setRebindSession` 是官方钩子）。
- **替换是破坏性的。** `teardownCurrent()` 先 `await session.abort()`；运行中调用 `newSession()` 会中止当前运行。不要在希望当前回答跑完时替换（测试 `runtime.newSession() during a run aborts the old run and makes the new session active`）。
- **创建失败没有回滚。** 旧会话已拆掉；先验证路径、cwd 与凭据，再调用替换方法（源码注释明说错误向调用方传播）。
- **`withSession` 与 `setRebindSession` 的顺序固定：** 先 rebind（订阅与扩展），后 `withSession`。两个回调里都不要再使用旧 `pi` / `ctx`。
- **`dispose()` 会派发 `session_shutdown: quit`。** 直接 `session.dispose()` 不会；长驻进程退出前应调用 `runtime.dispose()` 或手动派发（测试 `AgentSessionRuntime.dispose() emits session_shutdown for the active session`）。
- **runtime 不负责多租户并发。** 它持有单活动会话；并发会话请建多个 `AgentSession` 或每个租户一个 runtime。

## 踩坑

| 症状 | 根因 | 解法 |
|---|---|---|
| 替换会话后收不到任何事件 | 订阅还挂在旧会话上 | 在 `setRebindSession` 里重新 `subscribe` |
| 替换后扩展报 `stale` | 旧 `pi` / `ctx` 已失效 | 逻辑搬进 `withSession` / `setRebindSession` 的新上下文 |
| `newSession()` 卡住不返回 | 当前运行中的工具不响应 abort signal | 工具必须响应 `signal`；否则 `teardownCurrent` 的 `await session.abort()` 一直等 |
| `switchSession()` 报 cwd 不存在 | 会话 header 的工作目录被删除或改名 | 传 `cwdOverride`，或先 `fork` 到现有目录 |
| `switchSession("typo.jsonl")` 后会话变空、cwd 也变成进程 cwd | 路径不存在时 `SessionManager.open()` 生成新会话并用 `process.cwd()` | 调用前 `existsSync(path)`，或用 `resume` 的发现结果 |
| in-memory runtime 调 `importFromJsonl()` 抛 `ENOENT: no such file or directory, mkdir ''` | 内存会话的 `getSessionDir()` 是空串 | 用持久 `SessionManager` 创建 runtime，或先 `switchSession` 到文件 |
| `fork(entryId)` 抛 `Invalid entry ID for forking` | 默认 `position: "before"` 要求 entry 是 user 消息 | 用 `position: "at"`，或改用 user 消息的 id |
| 导入后会话的 cwd 不存在，`importFromJsonl()` 抛 `MissingSessionCwdError` | 被导入文件的 header cwd 在本地已不存在 | 传 `cwdOverride` 指向现有目录 |
| 服务重启后会话文件不见了 | 内存版 `newSession` 仍然是内存版 | 需要持久化就用 `SessionManager.create(cwd, sessionDir)` 创建 runtime，并让 `sessionDir` 落在该租户的 `agentDir` 下；不传 sessionDir 会落到全局默认 agent 目录（`~/.pi/agent/sessions`） |

## 相关

- `AgentSessionRuntime` 的逐成员 API 表：[sdk_doc/03](../sdk_doc/03-agent-session-runtime.md)
- 持久化与恢复的实现细节：[F01](F01-session-persistence.md)
- 中止运行与队列：[F04](F04-abort-session.md)、[F05](F05-steer-session.md)
- 服务端的资源与信任边界：[A05](A05-custom-cwd.md)、[B04](B04-project-trust.md)
- 官方运行示例：`examples/sdk/13-session-runtime.ts`