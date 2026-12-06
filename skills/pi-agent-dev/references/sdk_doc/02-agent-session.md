# 02 · AgentSession 速查

> 适用 1.8.0 ｜ 何时读：要调用会话对象的方法、确认返回值与触发时机，或排查"prompt 不返回 / 改工具没生效 / 停不下来" ｜ 核对来源：`dist/core/agent-session.d.ts`、`src/core/agent-session.ts`、`docs/sdk.md`、`validation/src/01-session.test.ts`、`validation/src/20-sdk-session.test.ts`

## 目标与常见误区

`AgentSession` 是一个会话的控制面：驱动运行、排队消息、切换模型与工具、压缩、导出。它**不是历史权威**，`SessionManager` 才是；给 `session.agent.state.messages` 赋值不会改变模型看到的持久上下文。

三个常见误解：`prompt()` 在 `agent_end` 时返回（实际是 `agent_settled` 之后）；模型出错会抛异常（实际是 `stopReason: "error"` 的消息）；`dispose()` 会通知扩展（实际不会派发 `session_shutdown`）。

## 依赖与状态

| 成员 | 类型 | 含义 |
|---|---|---|
| `agent` | `Agent` | 底层循环。`agent.state` 可读，但历史以 `sessionManager` 为准 |
| `sessionManager` | `SessionManager` | 持久或内存中的条目树与叶子；改历史用它 |
| `settingsManager` | `SettingsManager` | 会话读取的设置 |
| `modelRuntime` | `ModelRuntime` | 模型目录、凭据与 provider 注册 |
| `resourceLoader` | `ResourceLoader` | 提示词、扩展、skills 等资源 |
| `extensionRunner` | `ExtensionRunner` | 扩展运行器；手动派发 `session_shutdown` 时用它 |
| `state` | `AgentState` | 底层状态快照，含 `messages` / `model` / `thinkingLevel` / `tools` |
| `messages` | `AgentMessage[]` | 当前上下文里的全部消息，含 custom 与 bash 消息 |
| `model` | `Model<Api> \| undefined` | 当前模型；自动选模失败时是 `unknown/unknown` 占位 |
| `routedModel` | `{ model; thinkingLevel? } \| undefined` | 虚拟模型路由下，最近一次成功响应的物理模型 |
| `thinkingLevel` | `ThinkingLevel` | 已按模型能力截断的实际档位 |
| `systemPrompt` | `string`（只读） | 当前生效的系统提示词，含尚未发给模型的变更 |
| `isStreaming` / `isIdle` | `boolean` | `isStreaming`：正在处理运行或运行后的续跑；`isIdle`：没有运行、压缩、分支摘要、重试或排队续跑 |
| `isCompacting` / `isRetrying` | `boolean` | 压缩或分支摘要 / 自动重试进行中（测试 `session.isCompacting is true while a branch summary is being made, and session_before_compact is not dispatched for it`） |
| `retryAttempt` | `number` | 当前重试次数，0 表示未重试 |
| `autoCompactionEnabled` / `autoRetryEnabled` | `boolean` | 自动压缩 / 自动重试是否开启 |
| `sessionFile` / `sessionId` / `sessionName` | `string \| undefined` / `string` / `string \| undefined` | 当前会话文件、id、显示名 |
| `steeringMode` / `followUpMode` | `"all" \| "one-at-a-time"` | 队列投递模式，来自设置 |
| `scopedModels` / `setScopedModels(array)` | 只读数组 / `void` | `cycleModel()` 的轮换集合；用 setter 更新 |
| `promptTemplates` | 只读数组 | 已加载的文件模板 |
| `cacheWarmingStatus` / `setCacheWarmingMode(mode)` | `CacheWarmingStatus \| undefined` / `void` | 缓存预热状态；setter 持久化模式并立即调整预热行为 |
| `getContextUsage()` | `ContextUsage \| undefined` | 当前上下文的 token 用量 |
| `getSessionStats()` | `SessionStats` | 用户/助手/工具调用/结果计数与累计 token、成本；跨全部条目统计 |
| `getLastAssistantText()` | `string \| undefined` | 最后一条 assistant 的文本 |
| `refreshContext()` | `void` | 你在外部改了 `SessionManager` 后，用它刷新公开转录 |

## 运行控制

`prompt(text, options?: PromptOptions)` 的选项：`expandPromptTemplates`（默认 `true`，含扩展命令与 skill/模板展开）、`images`、`streamingBehavior`（`"steer" | "followUp"`，运行中必填）、`source`（默认 `"interactive"`）、`preflightResult`（RPC 内部钩子）。

| 成员 | 签名摘要 | 行为 |
|---|---|---|
| `prompt` | `(text, options?) => Promise<void>` | 启动或排队一轮运行。确实发起运行时，在这次运行结算、`agent_settled` 的处理器都返回之后 resolve，含自动重试（据 `docs/sdk.md` 与 `dist/core/agent-session.js`）；文本被接走时不发起运行就 resolve，但仍要等接走它的处理器返回；被推迟时立即 resolve；模型错误不抛异常。运行中的普通文本不传 `streamingBehavior` 会 reject，传了则按 `steer` / `followUp` 排队（测试 `prompt() during a run requires streamingBehavior; steer() and followUp() queue instead`、`prompt(text, { streamingBehavior }) queues during a run instead of rejecting`、`prompt(text, { streamingBehavior: 'followUp' }) queues the text as a follow-up message during a run`）。两个例外排在 streaming 检查之前：`prompt("/cmd")` 命中扩展命令时直接执行并 resolve，被 `input` 处理器 `handled` 的文本直接 resolve，都不需要 `streamingBehavior`，也不进队列（测试 `a prompt() sent during a run resolves without streamingBehavior when an extension command or an input handler takes it`）。非运行态先校验模型与凭据。被 `input` 处理器或扩展命令处理掉的输入不会启动运行，`prompt()` 照常 resolve（见 [服务端接入](../server-integration.md)）；订阅回调抛出的异常会让它 reject（见 [04](04-events.md)） |
| `steer` | `(text, images?, { source? }) => Promise<"queued" \| "handled">` | 当前 assistant 回合及其工具调用结束后、下一次 LLM 调用前投递。`input` 扩展处理器吞掉时返回 `"handled"`（测试 `steer() returns 'handled' when an input handler consumes the text`） |
| `followUp` | 同上 | 当前运行的所有待办（工具、steering）结束后才投递 |
| `abort` | `() => Promise<void>` | 停止运行、重试、压缩与分支摘要，并等待空闲。运行已经开始时 `agent_settled.aborted` 为真（测试 `a tool that observes its signal records an aborted result and the agent settles aborted`）；在 `agent_before_settle` 边界上中止时，最后一条回复的 `stopReason` 仍是 `"stop"`（测试 `runOnce rejects 'run was aborted' when an agent_before_settle handler aborts, although the reply's stopReason stays stop`）。它是协作式的：只取消**已经开始**的运行，且要等工具与扩展处理器返回；`prompt()` 预检阶段调用它立即返回，那次 prompt 照常发起运行（测试 `abort() during prompt preflight returns as idle while the prompt still starts a model run`），永不返回的处理器会让它一直等（见 [F04](../scenarios/F04-abort-session.md)） |
| `waitForIdle` | `() => Promise<void>` | 只等待，不取消。等待期间 `isStreaming` 保持 true（测试 `waitForIdle() waits for the run without aborting it`） |
| `setSteeringMode(mode)` / `setFollowUpMode(mode)` | `("all" \| "one-at-a-time") => void` | 写入设置，影响后续排队消息的投递方式 |
| `abortRetry()` | `void` | 取消进行中的自动重试 |
| `setAutoRetryEnabled(enabled)` | `void` | 切换自动重试 |
| `sendUserMessage` | `(content, { deliverAs?, expandPromptTemplates? }) => Promise<void>` | 发起或排队一轮运行（若被 `input` 处理器 `handled`，则不发起，见上）；内部转调 `prompt()`，`expandPromptTemplates` 默认 `false`（测试 `sendUserMessage without options starts a run without dispatching an extension command and resolves after the run`、`sendUserMessage starts a run; sendCustomMessage without triggerTurn only appends`） |
| `sendCustomMessage` | `(message, { triggerTurn?, deliverAs?: "steer" \| "followUp" \| "nextTurn" }) => Promise<void>` | `deliverAs` 为 `"steer"` / `"followUp"` 时写入 `custom_message` 条目：运行中不触发会推迟到回合结束，空闲且不触发时只追加、不请求模型（测试 `sendUserMessage starts a run; sendCustomMessage without triggerTurn only appends`、`sendCustomMessage without triggerTurn while idle appends one custom_message entry and makes no model request`、`sendCustomMessage during a run with triggerTurn: false defers its custom_message entry until the turn ends`、`sendCustomMessage with deliverAs 'steer' or 'followUp' during a run persists custom_message entries`）。`deliverAs: "nextTurn"` 时**调用当下只进待发队列**，下一次运行开始才写入条目（测试 `sendMessage(..., { deliverAs: 'nextTurn' }) queues the message: no custom_message entry exists until the next prompt starts`）、进入模型上下文（测试 `pi.sendMessage persists a custom_message entry that later requests carry`） |
| `clearQueue` | `() => { steering: string[]; followUp: string[] }` | 清空并返回排队消息 |
| `pendingMessageCount` | `number` | steering + followUp 的总数 |
| `getSteeringMessages()` / `getFollowUpMessages()` | `readonly string[]` | 只读快照 |
| `subscribe` | `(listener) => () => void` | 宿主观察通道。同步调用、不被等待；返回取消函数。会话被替换后旧订阅失效 |
| `dispose` | `() => void` | 中止当前工作、断开 agent、移除监听。**不派发 `session_shutdown`**（测试 `dispose() does not emit session_shutdown; emitting it before dispose does`）；长驻进程先手动 `extensionRunner.emit({ type: "session_shutdown", reason: "quit" })`。它是不可逆终点：运行中 `dispose()` 后 `waitForIdle()` 仍会返回，之后再 `prompt()` 会照常跑模型，但不派发事件、不写会话条目（测试 `a prompt() after dispose() runs the model but emits no events and writes no session entries`） |

```ts
import type { AgentSession } from "@earendil-works/pi-coding-agent";
import type { AssistantMessage } from "@earendil-works/pi-ai";

declare const session: AgentSession;

const unsubscribe = session.subscribe((event) => {
  if (event.type === "message_update" && event.message.role === "assistant" && event.assistantMessageEvent.type === "text_delta") {
    process.stdout.write(event.assistantMessageEvent.delta);
  }
});

await session.prompt("Explain this repository");

const last = session.messages.findLast((message) => message.role === "assistant") as AssistantMessage | undefined;
if (last?.stopReason === "error") throw new Error(last.errorMessage ?? "model error");
if (last?.stopReason === "aborted") throw new Error("run was aborted");
unsubscribe();
```

## 模型与推理

| 成员 | 签名摘要 | 行为 |
|---|---|---|
| `setModel` | `(model, { persist? }) => Promise<void>` | 先 `checkAuth`，没有凭据抛 `No API key for <provider>/<model>`；成功则写 `model_change` 条目、按新模型重算推理档位、派发扩展 `model_select`。`persist` 才写全局默认 |
| `cycleModel` | `(direction?: "forward" \| "backward", { persist? }) => Promise<ModelCycleResult \| undefined>` | 有 scoped models 时在其中循环，否则在所有可用模型里循环；只有一个可用时返回 `undefined` |
| `setThinkingLevel` | `(level, { persist? }) => void` | 按 `getAvailableThinkingLevels()` 截断（例如不支持推理的模型得到 `"off"`），只在值真正变化时写 `thinking_level_change` 并派发 `thinking_level_changed`（载荷只有 `level`）/ 扩展 `thinking_level_select`（带 `previousLevel`）；值没变时三者都不发生（测试 `setThinkingLevel dispatches thinking_level_changed and thinking_level_select only when the level changes`） |
| `cycleThinkingLevel` | `({ persist? }) => ThinkingLevel \| undefined` | 模型不支持推理时返回 `undefined` |
| `getAvailableThinkingLevels()` | `ThinkingLevel[]` | 当前模型可用的档位 |
| `supportsThinking()` | `boolean` | 当前模型是否支持推理 |

```ts
import type { AgentSession } from "@earendil-works/pi-coding-agent";
import type { Api, Model } from "@earendil-works/pi-ai";

declare const session: AgentSession;
declare const model: Model<Api>;

await session.setModel(model);
session.setThinkingLevel("high");
console.log(session.thinkingLevel, session.getAvailableThinkingLevels());

// 未知或隐藏的工具名会被静默忽略；改动从下一个回合开始生效。
session.setActiveToolsByName(["read", "my_tool"]);
console.log(session.getActiveToolNames(), session.getCallableToolNames());
```

## 工具

| 成员 | 签名摘要 | 行为 |
|---|---|---|
| `getActiveToolNames()` | `string[]` | 声明给模型的工具（`agent.state.tools`） |
| `getCallableToolNames()` | `string[]` | 可被 `ctx.executeTool()` 调用的工具：激活的 `direct` + 所有 `codemode` / `deferred`（后者不在 active 里，测试 `exposure decides what is declared, callable and reachable at all`） |
| `getAllTools()` | `ToolInfo[]` | 注册表里全部工具，含描述、参数 schema、exposure、来源 |
| `getToolDefinition(name)` | `ToolDefinition \| undefined` | 单个定义 |
| `setActiveToolsByName(names)` | `void` | 只接受注册表里的名字，未知/隐藏名忽略；重建系统提示词，下一回合生效（测试 `setActiveTools inside a tool call rebuilds the next request's system prompt tools section`；请求里的声明随之变化，测试 `setActiveToolsByName changes the next request; callable tools include codemode ones`；未知名被忽略，测试 `setActiveToolsByName() changes the active tools and ignores unknown names`、`setActiveToolsByName ignores hidden names and can activate a codemode tool`） |

注册与运行时增减的完整做法见 [D01](../scenarios/D01-custom-tool.md)、[D02](../scenarios/D02-dynamic-tools.md)。

## 压缩、Bash、导航与导出

| 成员 | 签名摘要 | 行为 |
|---|---|---|
| `compact(customInstructions?)` | `Promise<CompactionResult>` | 手动压缩。先中止当前运行；`session_before_compact` 可取消或给自定义结果；手动压缩不重试、不续跑被打断的回合 |
| `abortCompaction()` / `abortBranchSummary()` | `void` | 取消进行中的压缩 / 分支摘要 |
| `setAutoCompactionEnabled(enabled)` | `void` | 切换自动压缩；触发条件与自定义策略见 [G02](../scenarios/G02-custom-compaction.md) |
| `executeBash(command, onChunk?, { excludeFromContext?, id?, operations? })` | `Promise<BashResult>` | 执行命令并把结果加入上下文与会话；订阅侧收到 `bash_execution_update`；`excludeFromContext` 对应 CLI 的 `!!` |
| `recordBashResult(command, result, { excludeFromContext? })` | `void` | 扩展自己执行 bash 时，用它把结果写进历史 |
| `abortBash()` | `void` | 取消正在执行的 bash |
| `isBashRunning` / `hasPendingBashMessages` | `boolean` | bash 运行中 / 有待刷入历史的 bash 结果 |
| `setSessionName(name)` | `void` | 设置显示名，派发 `session_info_changed` |
| `navigateTree(targetId, { summarize?, customInstructions?, replaceInstructions?, label? })` | `Promise<{ editorText?; cancelled; aborted?; summaryEntry? }>` | 在**同一文件**里移动叶子；不同于 runtime 的 `fork()` |
| `getUserMessagesForForking()` | `Array<{ entryId; text }>` | 供分叉选择器使用的用户消息 |
| `exportToHtml(outputPath?, { themeName? })` | `Promise<string>` | 导出 HTML，返回路径 |
| `exportToJsonl(outputPath?)` | `string` | 写会话头 + 当前分支全部条目（测试 `exportToJsonl writes the header and the current branch entries`）；省略路径时在**宿主进程的** `process.cwd()` 生成 `session-<ISO 时间戳>.jsonl`，不是会话的 cwd，也不是 agentDir（测试 `exportToJsonl without a path writes a timestamped file into the host process cwd, not the session cwd`） |
| `summarizeForBugReport({ hint?, signal })` | `Promise<string>` | 让当前模型描述出错经过，用于 bug 报告 |
| `createReplacedSessionContext()` | `ReplacedSessionContext` | runtime 的 `withSession` 回调用它构造新上下文 |
| `hasExtensionHandlers(eventType)` | `boolean` | 某个扩展事件是否有处理器 |

## 扩展绑定与重载

| 成员 | 签名摘要 | 行为 |
|---|---|---|
| `bindExtensions(bindings)` | `Promise<void>` | `bindings`: `uiContext?`、`mode?`（默认 `"print"`）、`commandContextActions?`、`abortHandler?`、`shutdownHandler?`、`onError?`。派发 `session_start`（用创建时的 `sessionStartEvent`）与 `resources_discover`；不 reload loader。传 `undefined` 不会清除之前的值 |
| `reload({ beforeSessionStart? })` | `Promise<void>` | 运行中或压缩中调用会抛 `Wait for the current response to finish before reloading.`；否则派发 `session_shutdown("reload")`、作废旧扩展上下文、reload 设置与资源，并在已绑定时重新派发 `session_start("reload")` |

## 关键规则

- **唯一会启动运行的入口是 `prompt()`（以及转调它的 `sendUserMessage` / `sendCustomMessage({ triggerTurn: true })`）**。`steer` / `followUp` 只排队，不在空闲时启动新一轮。原因见各方法注释。
- **完成信号是 `agent_settled`**。`prompt()` resolve 只在它确实发起了运行时才算，而且更晚；`message_end` 只表示一条消息完成，`agent_end` 之后还可能重试或处理排队消息，见 [04](04-events.md)。
- **模型错误是一条消息，不是异常**。调用方必须检查最后一条 assistant 的 `stopReason` 与 `errorMessage`，否则会把失败当成功落库。
- **工具改动下一回合才生效**。`setActiveToolsByName()` 更新 `agent.state.tools` 并重建提示词，正在进行的请求不会变。
- **active 与 callable 是两个集合**。`codemode` / `deferred` 工具不声明给模型，但 `ctx.executeTool()` 能调用；按 active 判断“工具存不存在”会误判。
- **`dispose()` 不通知扩展**。它中止、断开、移除监听，不派发 `session_shutdown`；资源清理要么在 `dispose()` 前手动派发，要么交给 `AgentSessionRuntime.dispose()`（见 [03](03-agent-session-runtime.md)）。
- **会话历史以 `SessionManager` 为准**。直接改 `agent.state.messages` 只影响内存视图，下一次请求会按 manager 的投影重建。

## 踩坑

| 症状 | 根因 | 解法 |
|---|---|---|
| 运行中调用 `prompt()` 直接 reject | 没传 `streamingBehavior`，pi 不替你猜 | 传 `{ streamingBehavior: "steer" }` 或 `"followUp"`，或先 `abort()` |
| `reload()` 抛 `Wait for the current response to finish before reloading.`（或 `Wait for compaction to finish before reloading.`） | 运行或手动压缩尚未结束 | `await session.abort()` 或 `await waitForIdle()` 后再 reload；reload 期间让宿主入口暂停接收该会话的 prompt——它不是互斥锁（[A06](../scenarios/A06-load-extensions.md)） |
| `setModel()` 抛 "No API key for provider/model" | 模型在目录里不等于有凭据 | 先 `setRuntimeApiKey` / 配置凭据，或检查 `hasConfiguredAuth` |
| 设了 `xhigh`，读回来却是 `off` / `high` | `setThinkingLevel()` 按模型能力静默截断 | 用 `getAvailableThinkingLevels()` 先看可用档位，别拿请求值当结果 |
| `dispose()` 后进程不退出、扩展定时器还在 | `dispose()` 不派发 `session_shutdown` | dispose 前手动 `extensionRunner.emit({ ... reason: "quit" })`，或改用 runtime |
| `getActiveToolNames()` 里没有刚注册的 codemode 工具 | 它不是 active，只是 callable | 看 `getCallableToolNames()`；要声明给模型需设为 active |
| `setActiveToolsByName(["typo"])` 没有报错也没变化 | 未知名字被静默忽略 | 用 `getToolDefinition()` / `getAllTools()` 先核对名字 |
| `message_end` 里读叶子 id 总是上一条 | 事件先于 `appendMessage` 派发 | 在 `agent_settled` 后读，或用 `getEntries()` 增量 |
| 改了 `session.agent.state.messages`，下一轮模型没看到 | 持久上下文由 `SessionManager` 投影重建 | 用 `SessionManager` 的方法或新建会话 |
| `await prompt("/cmd")` 返回后运行还在继续 | 命令里 `sendMessage(..., { triggerTurn: true })` 发起的运行不被等待 | 用 `agent_settled` 作完成信号，见 [E02](../scenarios/E02-extension-basics.md) |

## 相关

- 组装与默认值：[01](01-create-agent-session.md) ｜ 会话替换与重绑定：[03](03-agent-session-runtime.md)
- 事件全集与时序：[04](04-events.md) ｜ 流式桥接：[E06](../scenarios/E06-streaming-events.md)
- 中止、插话、队列的完整做法：[F04](../scenarios/F04-abort-session.md)、[F05](../scenarios/F05-steer-session.md)
- 运行时工具增减：[D02](../scenarios/D02-dynamic-tools.md) ｜ 压缩策略：[G02](../scenarios/G02-custom-compaction.md)
- 会话持久化与恢复：[F01](../scenarios/F01-session-persistence.md)