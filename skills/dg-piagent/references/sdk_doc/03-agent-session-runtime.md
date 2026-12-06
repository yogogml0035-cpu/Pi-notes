# 03 · AgentSessionRuntime 速查

> 适用 1.8.0 ｜ 何时读：宿主需要新建 / 切换 / 分叉 / 导入会话，或替换会话后订阅与扩展"失灵" ｜ 核对来源：`dist/core/agent-session-runtime.d.ts`、`src/core/agent-session-runtime.ts`、`dist/core/agent-session-services.d.ts`、`docs/sdk.md`、`examples/sdk/13-session-runtime.ts`、`validation/src/04-sessions.test.ts`、`validation/src/20-sdk-session.test.ts`

## 目标与常见误区

`AgentSessionRuntime` 不是"多会话管理器"。它持有**一个**活动 `AgentSession`，并按需把它换成另一个：换之前拆掉旧运行时（中止运行、派发 `session_shutdown`、`dispose()`），换之后重建与目标 cwd 绑定的服务。

三个最容易踩的假设：旧 `AgentSession` 的订阅会跟着新会话走（不会）；旧扩展上下文还能用（访问属性抛含 `stale` 的错误）；工厂创建失败会保留旧会话（不会，旧会话已拆——注意打开目标文件失败发生在拆之前，旧会话仍在）。

## 创建与组成

`createAgentSessionRuntime(createRuntime, options)` 接受一个**可重复调用**的工厂。每次替换都用同一个工厂为目标 cwd 重建服务和会话。

| 参数 | 类型 | 含义 |
|---|---|---|
| `createRuntime` | `CreateAgentSessionRuntimeFactory` | `({ cwd, agentDir, sessionManager, sessionStartEvent?, projectTrustContext? }) => Promise<CreateAgentSessionRuntimeResult>`；结果 = `{ session, extensionsResult, modelFallbackMessage? }` + `{ services, diagnostics }` |
| `options.cwd` | `string` | 初始会话的 cwd |
| `options.agentDir` | `string` | 全局配置目录，传给工厂 |
| `options.sessionManager` | `SessionManager` | 初始会话的存储 |
| `options.sessionStartEvent` | `SessionStartEvent?` | 初始 `session_start` 的元数据 |

`AgentSessionRuntime` 的公开成员（声明顺序）：

| 成员 | 签名摘要 | 含义 |
|---|---|---|
| `constructor` | `(session, services, createRuntime, diagnostics?, modelFallbackMessage?)` | 通常不直接调用，用 `createAgentSessionRuntime()` |
| `services` | `AgentSessionServices` | 当前 cwd 绑定的 `{ cwd, agentDir, modelRuntime, settingsManager, resourceLoader, diagnostics }`，每次替换重建 |
| `session` | `AgentSession` | 当前活动会话；**替换后是新对象**，首次使用仍需你 `bindExtensions()` |
| `cwd` | `string` | `services.cwd` |
| `diagnostics` | `readonly AgentSessionRuntimeDiagnostic[]` | 当前运行时收集的非致命问题 |
| `modelFallbackMessage` | `string \| undefined` | 最近一次运行时创建的选模回退说明 |
| `takeUnreportedDiagnostics()` | `AgentSessionRuntimeDiagnostic[]` | 返回尚未上报的诊断并标记已读；同 `type` + `message` 只返回一次（测试 `diagnostics are reported once through takeUnreportedDiagnostics()`） |
| `setRebindSession(cb?)` | `void` | 每次替换应用新会话后、`withSession` 之前调用；放"重新订阅 + 重新 bind"的宿主逻辑（测试 `setRebindSession runs before withSession and receives the replacement session`） |
| `setBeforeSessionInvalidate(cb?)` | `void` | `session_shutdown` 处理器结束后、旧上下文失效前的同步回调；用于拆宿主 UI |
| `switchSession(path, { cwdOverride?, withSession?, projectTrustContextFactory? })` | `Promise<{ cancelled: boolean }>` | 打开已有 JSONL 并替换；`session_before_switch` 返回 `{ cancel: true }` 时不动当前会话（测试 `switchSession() can be cancelled by a session_before_switch handler`）。**不校验文件存在**：路径不存在时 `SessionManager.open()` 生成空会话、cwd 回退 `process.cwd()`，仍返回 `{ cancelled: false }`（测试 `switchSession() on a missing path silently creates an empty session in process.cwd()`）。`projectTrustContextFactory` 为目标 cwd 生成信任上下文，随工厂参数传入 |
| `newSession({ parentSession?, setup?, withSession? })` | `Promise<{ cancelled: boolean }>` | 新建空会话。当前是持久会话就新建文件版，否则沿用内存版；`setup` 在工厂创建后、重绑定与 `withSession` 之前执行并 `refreshContext()` |
| `fork(entryId, { position?: "before" \| "at", withSession? })` | `Promise<{ cancelled: boolean; selectedText? }>` | 从条目分叉。`"before"`（默认）只接受用户消息条目，返回其文本并停在其父节点；`"at"` 停在条目本身。条目无效抛 `Invalid entry ID for forking`（测试 `fork() before a user message returns its text and starts a clean session`；测试 `runtime.fork() with position at stops on the entry and before rejects a non-user entry`） |
| `importFromJsonl(inputPath, cwdOverride?)` | `Promise<{ cancelled: boolean }>` | 把文件复制进会话目录（同名时依次试 `-1`、`-2` 后缀，测试 `importFromJsonl() gives a second import of the same file a -1 suffix`）再打开并替换；文件不存在抛名为 `SessionImportFileNotFoundError` 的错误（测试 `importFromJsonl() reports a missing file with a named SessionImportFileNotFoundError`）；cwd 无法解析抛 `MissingSessionCwdError`、删掉刚复制的那份，传 `cwdOverride` 后同一文件可以导入（测试 `importFromJsonl() throws MissingSessionCwdError for a deleted cwd, removes the copy, and succeeds with an override`）。两个错误类都不从包主入口导出，按 `error.name` 判断（`dist/core/session-cwd.d.ts`）。**要求持久化会话管理器**：in-memory runtime 的 `getSessionDir()` 是空串，调用会抛 `ENOENT: no such file or directory, mkdir ''`（测试 `importFromJsonl() on an in-memory runtime throws ENOENT for the empty session dir`） |
| `dispose()` | `Promise<void>` | 中止运行、派发 `session_shutdown("quit")`、作废旧上下文、`session.dispose()`，最后等待凭据写入完成 |

配套的两个函数（也从包根导出）：

- `createAgentSessionServices(options)`：建 cwd 绑定的服务并 `reload()` 资源；`resourceLoaderOptions` 可传内联扩展等。它还会把扩展加载期登记的 provider 注册到 `modelRuntime`。
- `createAgentSessionFromServices(options)`：用已有服务 + `sessionManager` / `model` / `tools` 等创建一个 `AgentSession`，等价于那次 `createAgentSession()` 的组装部分。

## 一次替换发生了什么

按 `src/core/agent-session-runtime.ts` 的顺序：

1. 派发 `session_before_switch`（`new` / `resume`）或 `session_before_fork`。返回 `{ cancel: true }` 就直接返回 `{ cancelled: true }`，当前会话与文件都不动。
2. 准备目标 `SessionManager`：`switchSession` 用 `SessionManager.open()`；`newSession` 按当前是否持久选择 `create` / `inMemory`；`fork` 用 `createBranchedSession()`；`importFromJsonl` 先复制文件再 `open()`。
3. `teardownCurrent()`：`await session.abort()` → 派发 `session_shutdown`（reason 为 `new` / `resume` / `fork`，带目标文件，若有）→ `beforeSessionInvalidate()` → `session.dispose()`。
4. 调用工厂，参数是目标 cwd、`agentDir`、目标 session manager，以及对应的 `sessionStartEvent`（含 `previousSessionFile`）。
5. 应用新会话、服务与诊断；若设置了 `setRebindSession` 先调用它，再调用 `withSession(createReplacedSessionContext())`。
6. 工厂抛错时错误原样抛给调用方——此时旧会话已经被拆掉，没有回滚。

```ts
import {
  type AgentSession,
  type CreateAgentSessionRuntimeFactory,
  createAgentSessionFromServices,
  createAgentSessionRuntime,
  createAgentSessionServices,
  SessionManager,
  SettingsManager,
} from "@earendil-works/pi-coding-agent";
import type { Api, Model } from "@earendil-works/pi-ai";

declare const agentDir: string;
declare const model: Model<Api>;

const createRuntime: CreateAgentSessionRuntimeFactory = async ({ cwd, sessionManager, sessionStartEvent }) => {
  // 工厂会被每次替换复用；与 cwd 绑定的服务必须在这里重建，不能闭包到第一次的 cwd。
  // 服务端隔离：显式内存设置（不信任 cwd）与五个 no* 开关；否则默认资源加载器会读
  // ~/.pi/agent、发现 cwd 下的扩展 / skills / 模板 / AGENTS.md。
  const services = await createAgentSessionServices({
    cwd,
    agentDir,
    settingsManager: SettingsManager.inMemory({}, { projectTrusted: false }),
    resourceLoaderOptions: {
      noExtensions: true,
      noSkills: true,
      noPromptTemplates: true,
      noThemes: true,
      noContextFiles: true,
    },
  });
  return {
    ...(await createAgentSessionFromServices({ services, sessionManager, sessionStartEvent, model, tools: [] })),
    services,
    diagnostics: services.diagnostics,
  };
};

const runtime = await createAgentSessionRuntime(createRuntime, {
  cwd: process.cwd(),
  agentDir,
  sessionManager: SessionManager.inMemory(process.cwd()),
});

let unsubscribe: (() => void) | undefined;
async function rebind(session: AgentSession): Promise<void> {
  unsubscribe?.();
  await session.bindExtensions({ mode: "print" });
  unsubscribe = session.subscribe((event) => {
    if (event.type === "agent_settled") console.log("settled", event.aborted);
  });
}

runtime.setRebindSession(rebind);
await rebind(runtime.session);
await runtime.newSession({
  withSession: async (ctx) => {
    console.log("now running in", ctx.cwd);
  },
});

unsubscribe?.();
await runtime.dispose();
```

上例的工厂显式传了内存 `SettingsManager`（`projectTrusted: false`）与五个 `no*` 开关；不这么写时 `createAgentSessionServices` 会用默认设置并发现 `<agentDir>/extensions` 等资源（测试 `the documented runtime factory does not load ambient extensions from the agent dir`）。

```ts
import type { AgentSessionRuntime } from "@earendil-works/pi-coding-agent";

declare const runtime: AgentSessionRuntime;
declare const sessionFile: string;
declare const userMessageEntryId: string;

const switched = await runtime.switchSession(sessionFile);
if (switched.cancelled) console.log("switch cancelled by an extension");

const forked = await runtime.fork(userMessageEntryId, { position: "before" });
console.log(forked.selectedText);

// 文件会被复制进会话目录；cwd 缺失时需传第二个参数覆盖。
await runtime.importFromJsonl(sessionFile);
```

## 何时用 runtime，何时建多个 AgentSession

| 需求 | 选择 |
|---|---|
| 一个活动会话，用户在"新建 / 恢复 / 分叉 / 导入"之间切换 | `AgentSessionRuntime` |
| 同一进程里多个租户或对话并行 | 多个 `AgentSession`，各自 `SessionManager`、扩展运行器和订阅；`ModelRuntime` 可共享 |
| 工具或扩展里派生一个子 agent | 独立的 `AgentSession`（父会话在工具执行期间不空闲），见 [H06](../scenarios/H06-multi-agent.md) |
| 把不可信会话放进可随时杀掉的进程 | RPC 子进程，见 [I04](../scenarios/I04-sandbox.md) |

做法细节与"替换后必须重绑定"的完整场景见 [F02](../scenarios/F02-session-runtime.md)。

## 关键规则

- **替换后必须重新订阅并重新 `bindExtensions()`**。原因：订阅与扩展绑定属于旧 `AgentSession` 实例；新实例没有监听器，也不会自动发 `session_start`。测试 `AgentSessionRuntime replaces the session and requires rebinding subscriptions and extensions` 确认新会话只有在再 bind 后才收到 `session_start`。
- **旧上下文一律作废**。`session_shutdown` 后 `beforeSessionInvalidate()`、随后 `dispose()`；再访问旧 `pi` / `ctx` 的属性会抛含 `stale` 的错误。跨替换只传普通数据。
- **替换会先中止正在进行的运行**。`teardownCurrent()` 里是 `await session.abort()`（据 `dist/core/agent-session-runtime.js`）；`newSession()` 在工具执行期间调用会等待该运行结算，`agent_settled.aborted` 为真（测试 `newSession() aborts the active run before replacing the session`；测试 `runtime.newSession() during tool execution waits for the run to settle aborted`）。
- **`setRebindSession` 在 `withSession` 之前**。顺序由 `finishSessionReplacement()` 固定；把"重新订阅"放前者，"切换完成后的业务动作"放后者（测试 `setRebindSession runs before withSession and receives the replacement session`）。
- **`withSession` 的异常会向外传播，但会话已经替换完成**。不要把它当回滚点；需要回滚就自己 catch 后切回旧文件。
- **`dispose()` 与 `AgentSession.dispose()` 不同**。前者派发 `session_shutdown("quit")` 并等待凭据写入；后者不派发。测试 `AgentSessionRuntime.dispose() emits session_shutdown for the active session` 确认 runtime dispose 会通知扩展。
- **`createAgentSessionRuntime` 只对持久会话校验 cwd**。session 文件存在而其中记录的 cwd 已删除时抛 `MissingSessionCwdError`；内存会话没有文件，不做该校验（测试 `createAgentSessionRuntime does not validate the cwd of an in-memory session`；持久会话见测试 `createAgentSessionRuntime rejects a persisted session whose stored cwd is gone`；依据 `src/core/session-cwd.ts`）。
- **`switchSession()` 不校验目标文件存在。** 路径不存在时 `SessionManager.open()` 生成空会话，cwd 回退为 `process.cwd()`，调用仍返回 `{ cancelled: false }`（测试 `switchSession() on a missing path silently creates an empty session in process.cwd()`）。调用前用 `existsSync(path)` 检查，或改用 `resume` 的发现结果。
- **`importFromJsonl()` 要求持久化会话管理器。** in-memory runtime 的 `getSessionDir()` 是空串，`mkdirSync("")` 直接抛 `ENOENT: no such file or directory, mkdir ''`（测试 `importFromJsonl() on an in-memory runtime throws ENOENT for the empty session dir`）；要导入先用持久 `SessionManager` 创建 runtime，或 `switchSession` 到文件。
- **两个错误类不在包根导出**。`SessionImportFileNotFoundError`、`MissingSessionCwdError` 只声明在 `dist/core/agent-session-runtime.d.ts` / `src/core/session-cwd.ts`；包根只导出 `createAgentSessionRuntime` 等。捕获时用 `error.name` 判断（测试 `importFromJsonl() reports a missing file with a named SessionImportFileNotFoundError`）。
- **工厂必须只依赖入参**。它会被重复调用，闭包第一次的 `cwd` / `sessionManager` 会让后续替换仍用旧值；服务必须按参数重建。

## 踩坑

| 症状 | 根因 | 解法 |
|---|---|---|
| `newSession()` 后前端收不到任何事件 | 订阅还挂在旧 `AgentSession` 上 | `setRebindSession` 里取消旧订阅、订阅 `runtime.session` |
| 替换后扩展的工具 / 命令消失 | 新会话没有 `bindExtensions()` | 在 `setRebindSession` 里 `await session.bindExtensions()` |
| 扩展里保存的旧 `ctx` 抛含 `stale` 的错误 | 旧上下文已失效 | 不缓存 `pi` / `ctx`；每次在事件处理器里取 |
| `newSession()` 迟迟不返回 | 旧运行正在结束；teardown 在 `await session.abort()` | 这是预期：先等运行结算；工具不响应中止时替换会被拖住 |
| `switchSession(path)` 抛 `MissingSessionCwdError` | 会话记录的 cwd 已不存在 | 传 `{ cwdOverride }` 继续，或改用 `fork()` 在新 cwd 建分支 |
| `switchSession(path)` 后会话是空的、cwd 变成进程 cwd，调用却返回 `{ cancelled: false }` | 路径不存在，`SessionManager.open()` 生成空会话 | 调用前 `existsSync(path)`；不要只根据 `cancelled` 判断成功 |
| in-memory runtime 调 `importFromJsonl()` 抛 `ENOENT: ... mkdir ''` | 内存会话没有 sessionDir | 用持久 `SessionManager` 创建 runtime |
| `fork(assistantEntryId)` 抛 `Invalid entry ID for forking` | 默认 `position: "before"` 只接受用户消息条目 | 用用户消息 id，或显式 `{ position: "at" }` |
| 捕获 `SessionImportFileNotFoundError` 时 `instanceof` 编译失败 | 该类未从包根导出 | 判断 `error instanceof Error && error.name === "SessionImportFileNotFoundError"` |
| 导入同一个文件两次后目录里出现 `name-1.jsonl` | 复制时检测同名并加后缀 | 预期行为；需要固定路径时自己管理会话目录 |
| 替换时工厂抛错，返回后 `runtime.session` 状态不明 | 旧会话已拆、新会话未建 | 在调用处 catch；失败后重新 `createAgentSessionRuntime()` |
| `takeUnreportedDiagnostics()` 第二次返回空 | 已上报的诊断按 `type` + `message` 去重 | 启动和每次替换后各取一次；不要缓存返回值当完整列表 |
| 用了临时 `agentDir`，`~/.pi/agent` 下却多出 `auth.json` / `models-store.json` | 工厂参数里没有 `agentDir`；工厂里 `createAgentSessionServices()` 没传 `modelRuntime` 和 `agentDir`，默认 `ModelRuntime` 落到进程级默认目录 | 在工厂闭包里捕获 `agentDir` 并连同 `modelRuntime` 一起传入（测试 `createAgentSessionServices() without modelRuntime builds a default ModelRuntime, which writes both files into the default agent directory`） |

## 相关

- 当前会话对象的方法：[02](02-agent-session.md) ｜ 组装选项：[01](01-create-agent-session.md)
- 替换后的绑定与事件时序：[04](04-events.md)
- 新建 / 切换 / 分叉的完整场景：[F02](../scenarios/F02-session-runtime.md)
- 会话存储与恢复：[F01](../scenarios/F01-session-persistence.md)
- 多会话与子 agent：[H06](../scenarios/H06-multi-agent.md) ｜ 进程隔离：[I04](../scenarios/I04-sandbox.md)