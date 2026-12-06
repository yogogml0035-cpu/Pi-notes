# 04 · 事件系统速查

> 适用 1.8.0 ｜ 何时读：要订阅运行进度、把事件转发给前端、写依赖生命周期钩子的扩展，或排查"某个事件收不到" ｜ 核对来源：`dist/core/agent-session.d.ts`（`AgentSessionEvent`）、`dist/core/extensions/types.d.ts`（`ExtensionEvent`、各 `*Event` 接口）、`dist/core/extensions/runner.js`（`emit`）、`validation/src/05-events.test.ts`

## 目标与常见误区

事件是二开里最容易"静默出错"的部分。TypeScript 项目里，在 `subscribe` 的监听器里比较扩展专属事件的 `type` 会在编译期报 TS2367；没有类型检查（纯 JS，或类型被断言绕开）时运行时也不报错，只会让你等的那个事件永远不来。拼错事件名之外的逻辑错误，两种项目都拦不住。三个最常见的错误假设：

- **以为 `session.subscribe` 能收到所有事件。** `tool_call`、`tool_result`、`context`、`input` 等只在扩展通道（`pi.on`）派发。
- **以为 `agent_end` 就是"本次完成"。** 之后可能还有自动重试、溢出压缩和排队消息；完成信号是 `agent_settled`，`prompt()` resolve 只在这次调用确实发起了运行时才算（见下文"结束信号"）。
- **以为模型出错会抛异常。** 它是一条 `stopReason: "error"` 的 assistant 消息，`prompt()` 照常 resolve。

## 两条通道

pi 有**两条事件通道**，事件集合不同、时序不同、用途不同。二开里最常见的一类 bug 就是在错误的通道上等一个永远不会来的事件，而没有类型检查时运行时不会报错。

| | `session.subscribe(listener)` | `pi.on(event, handler)` |
|---|---|---|
| 属于谁 | 宿主程序，每个 `AgentSession` 一份 | 扩展，随扩展加载注册 |
| 能做什么 | 只能观察 | 观察、改写、拦截（通过返回值） |
| 是否被等待 | 否，监听器同步调用后立即继续 | 是，逐个扩展按注册顺序 `await` |
| 适合 | 流式输出、落库、转发给前端 | 权限、审计、改提示词、改工具参数 |
| 失效时机 | 会话被替换后必须重新订阅 | 会话被替换或 `reload()` 后旧 `pi`/`ctx` 抛错 |

## 派发顺序

对同一条 agent 事件：先派发给扩展（逐个 `await`），再通知订阅者（不等待），最后才把消息写入 `SessionManager`。所以：

- 扩展能改写订阅者看到的内容（例如 `tool_result` 里脱敏后的结果）。
- 在 `message_end` 里（两条通道都是）同步读 `sessionManager.getLeafId()` 拿到的是**上一条**叶子，因为 `appendMessage` 还没执行。订阅者把读取推迟一个微任务就能读到新叶子；扩展处理器里即使 `await` 一个微任务，读到的仍是上一条（测试 `after message_end a subscriber sees the new leaf one microtask later, an extension handler still sees the previous leaf`）。稳妥的做法是在 `agent_settled` 后统一读取。
- 订阅者不会被等待，但它抛出的异常没有人接：会从 `prompt()` 冒出来，同一事件的后续监听器被跳过，刚完成的那条消息也不会写进会话条目（见 [服务端接入](../server-integration.md)）。监听器里只入队并自己 `try/catch`；慢 I/O 会阻塞事件循环并拖慢整个运行，落库要走自己的队列。

## 一次运行的事件序列

`await session.prompt("hi")` 期间，订阅者依次收到：

```text
agent_start
turn_start
message_start(system) message_end(system)        ← 提示词分节与工具声明所在的首条系统消息；只在首次运行出现
message_start(user)   message_end(user)
message_start(assistant) message_update… message_end(assistant)
  [若有工具调用] tool_execution_start tool_execution_end message_start(toolResult) message_end(toolResult)
turn_end
  [若模型还要继续] turn_start …
agent_end                                           ← 一次底层循环结束，后面可能还有重试、压缩、排队消息
agent_settled                                       ← 不会再有自动动作，aborted 标明是否被中止
```

`prompt()` 确实发起运行时，在这次运行结算、`agent_settled` 的处理器都返回之后才 resolve；文本被接走时不发起运行就 resolve，但仍要等接走它的处理器返回：`input` 处理器与扩展命令各由一个测试固定（测试 `prompt() resolves without a run when an input handler takes the text, but only after that handler returned`、`prompt() resolves without a run when an extension command handler takes the text, but only after that handler returned`）；被推迟时立即 resolve（四种时机见[服务端接入](../server-integration.md)的"一次请求的生命周期"）。系统消息的那两个事件只在该会话的首次运行出现；提示词没变时，后续运行直接从 `message_start(user)` 开始（测试 `system message events are emitted on the first run only; later runs with an unchanged prompt start at the user message`）。按事件回放对话时不要假设每次运行都有 system 消息。

## 事件集合

以下三张表由测试 `event sets: 12 shared, 11 subscribe-only, 29 extension-only` 在类型层面逐一核对，数量为 12 / 11 / 29。

### 两条通道都有（12）

| 事件 | 触发时机 | 通道间的差异 |
|---|---|---|
| `agent_start` / `agent_end` | 一次底层 agent 循环的开始 / 结束 | 订阅侧 `agent_end` 多出 `willRetry`；扩展侧只有 `messages` |
| `agent_settled` | 重试、压缩、排队续跑全部结束 | 相同：`{ aborted: boolean }` |
| `turn_start` / `turn_end` | 每个 assistant 回合 | 扩展侧 `turn_start` 带 `turnIndex`、`timestamp`；扩展侧 `turn_end` 是可操作边界，带 `entries / continue / context / outcome` |
| `message_start` / `message_update` / `message_end` | 每条消息：system、user、assistant、toolResult | 相同。扩展侧 `message_end` 可返回 `{ message }` 替换消息；直接返回消息对象会被忽略 |
| `tool_execution_start` / `tool_execution_update` / `tool_execution_end` | 工具执行 | 嵌套调用（`ctx.executeTool`）带 `parentToolCallId`；`_end` 带 `isError`、`durationMs` |
| `session_info_changed` | 会话名变化 | `{ name }`；它的处理器不被等待 |

### 只有 `session.subscribe` 能收到（11）

| 事件 | 含义 |
|---|---|
| `queue_update` | `{ steering, followUp }` 排队消息变化 |
| `compaction_start` / `compaction_end` | 自动或手动压缩；`reason` 为 `manual` / `threshold` / `overflow`；结束带 `result`、`aborted`、`errorMessage` |
| `entry_appended` | `SessionManager` 新增了**扩展写入的**条目（自定义条目、边界草稿等）。普通消息不触发此事件 |
| `thinking_level_changed` | `{ level }` |
| `auto_retry_start` / `auto_retry_end` | 自动重试。扩展层看不到重试 |
| `summarization_retry_scheduled` / `summarization_retry_attempt_start` / `summarization_retry_finished` | 压缩或分支摘要生成失败后的重试 |
| `bash_execution_update` | `session.executeBash()` 的输出增量 |

### 只有扩展 `pi.on` 能收到（29）

| 分组 | 事件 | 处理器返回值的作用 |
|---|---|---|
| 信任与资源 | `project_trust`、`resources_discover` | `{ trusted, remember }` / `{ skillPaths, promptPaths, themePaths }` |
| 会话生命周期 | `session_start`、`session_shutdown`、`session_before_switch`、`session_before_fork`、`session_before_tree`、`session_tree`、`session_compact`、`session_before_compact`、`session_compact_failed`、`mcp_servers_change` | `*_before_*` 可返回 `{ cancel: true }`；`session_before_compact` 可返回自定义 `compaction` |
| 请求 | `before_agent_start`、`context`、`context_with_system`、`before_provider_request`、`before_provider_headers`、`after_provider_response`、`provider_stream_event`、`cache_warming_decision` | `before_agent_start` 可返回 `{ systemPrompt, message }`；`context` 可返回替换后的 `messages` |
| 运行边界 | `agent_before_settle`、`ui_prompt_start` / `ui_prompt_end` | `agent_before_settle` 可追加条目或要求再发一次请求 |
| 输入与工具 | `input`、`tool_call`、`tool_result`、`user_bash` | `input` 返回 `continue` / `transform` / `handled`；`tool_call` 返回 `{ block, reason, terminate }`；`tool_result` 返回替换后的内容 |
| 选择变化 | `model_select`、`thinking_level_select` | 仅通知；`thinking_level_select` 的处理器不被等待 |

在 `session.subscribe` 的监听器里判断 `event.type === "tool_call"`（或上表任意一项）：类型检查会报 TS2367（两个类型没有交集）；绕过类型检查之后，则是分支永远不命中、没有任何日志。

## 结束信号

| 信号 | 含义 |
|---|---|
| `message_end`（role 为 `assistant`） | 一条 assistant 消息完成。一次运行里会有多条（每次工具调用前各一条），它不是"本次回答完成" |
| `agent_end` | 一次底层循环结束。之后可能自动重试、溢出压缩后重跑、或处理排队消息 |
| `agent_settled` | 不会再有自动动作。`aborted` 为真表示被 `abort()` 中止 |
| `await session.prompt()` resolve | 只在这次调用确实发起了运行时才是完成信号，而且在 `agent_settled` 及其处理器之后；文本被接走时它不发起运行就 resolve，但仍要等接走它的处理器返回，被推迟时它立即 resolve，不代表任何运行完成（测试 `a prompt() started from an agent_settled subscriber resolves before the second run finishes`、`a prompt() sent during a run resolves without streamingBehavior when an extension command or an input handler takes it`；等处理器返回见测试 `prompt() resolves without a run when an input handler takes the text, but only after that handler returned`、`prompt() resolves without a run when an extension command handler takes the text, but only after that handler returned`）。等一次运行的答案用 `runOnce`，见[服务端接入](../server-integration.md) |

**失败不会抛异常。** 模型或网络错误会变成一条 `stopReason: "error"` 且带 `errorMessage` 的 assistant 消息，`prompt()` 照常 resolve。判断成败要看最后一条 assistant 消息：

```ts
import type { AssistantMessage } from "@earendil-works/pi-ai";

declare const session: import("@earendil-works/pi-coding-agent").AgentSession;

const last = session.messages.findLast((message) => message.role === "assistant") as AssistantMessage | undefined;
if (!last) throw new Error("run produced no assistant message");
if (last.stopReason === "error") throw new Error(last.errorMessage ?? "model error");
if (last.stopReason === "aborted") throw new Error("run was aborted");
if (last.stopReason === "length") console.warn("reply cut off at the model output limit");
```

## 流式输出

`message_update.assistantMessageEvent` 是增量（`text_delta`、`thinking_delta`、工具调用参数片段等），不是累计快照。预览用增量拼，落库用 `message_end.message`。

```ts
import type { AgentSession } from "@earendil-works/pi-coding-agent";

declare const session: AgentSession;

const unsubscribe = session.subscribe((event) => {
  if (event.type === "message_update" && event.message.role === "assistant" && event.assistantMessageEvent.type === "text_delta") {
    process.stdout.write(event.assistantMessageEvent.delta);
  }
});
```

订阅要在 `prompt()` 之前装好。订阅者不被等待，前端消费慢时要自己排队或丢弃，不要在监听器里 `await`。

## 关键规则

- **观察用 `subscribe`，改写用扩展。** 订阅者不被等待，也不能改变任何东西；要拦截或改写就写成内联扩展，见 [E02](../scenarios/E02-extension-basics.md)。
- **完成信号只认 `agent_settled`。** `prompt()` resolve 只在调用确实发起了运行时才算，而且更晚；`message_end`（assistant）每条消息发一次，`agent_end` 之后还可能有自动动作。
- **先订阅，再 `prompt()`。** 事件不重放。
- **扩展处理器里只做内存操作。** 它被逐个 `await`，慢 I/O 会拖慢整轮运行。例外是 `thinking_level_select` 与 `session_info_changed`：这两个事件的处理器不被等待，在其中做的异步工作不会赶上下一次请求（测试 `thinking_level_select and session_info_changed handlers are not awaited`）。
- **扩展错误要有出口。** 绑定 `onError`，否则处理器的异常被静默丢弃。
- **落库用 `message_end` 的定稿消息，进度用 `message_update` 的增量。** 增量不是累计快照。

## 踩坑

| 症状 | 根因 | 解法 |
|---|---|---|
| 日志里完全没有 `tool_call` / `context` / `input`，控制台无报错 | 这些事件只在扩展通道派发，`subscribe` 的分支永不命中 | 写成内联扩展工厂走 `pi.on`，见 [E02](../scenarios/E02-extension-basics.md)。TypeScript 项目里 `event.type === "tool_call"` 这种写法先过不了类型检查（TS2367）；能编译过，说明类型被断言绕开了 |
| 扩展里写了慢 I/O 后，整轮对话变慢 | 扩展处理器被逐个 `await` | 扩展里只做内存操作并入队，落库放订阅侧或后台任务 |
| 扩展抛了异常，什么都没发生 | runner 捕获异常后经 `onError` 上报；没绑定时静默丢弃 | `bindExtensions({ onError })`，并把错误接进日志 |
| `tool_call` 处理器抛异常后工具被拦截 | 抛异常等同于 `{ block: true }`，异常消息作为工具的错误结果进入模型上下文；不经 `onError` | 自己 `try/catch`，决定失败时放行还是拦截；只靠 `onError` 告警的宿主看不到这类失败 |
| 订阅回调一抛异常，`prompt()` 就 reject，后面的监听器也没收到这个事件 | 监听器同步调用，异常无人接 | 监听器里只入队并自己 `try/catch`，见 [服务端接入](../server-integration.md) |
| `message_end` 处理器返回了替换消息，会话里还是原文 | 只有返回 `{ message }` 才生效，直接返回消息对象被忽略 | 返回 `{ message: replacement }`（测试 `a message_end handler replaces a message only when it returns { message }; a bare message is ignored`） |
| 按事件回放对话时，第二次运行没有 system 消息 | 系统消息事件只在首次运行出现 | 回放时从会话条目读，不要假设每次运行都带 system 消息 |
| 在 `thinking_level_select` 处理器里 `await`，后续步骤没有等它 | 这个事件的处理器不被等待 | 需要等待的逻辑放到被等待的事件里，例如 `before_agent_start` |
| 把 `agent_end` 当完成信号，结果后续又出现消息 | 之后还有自动重试 / 排队消息 | 用 `agent_settled`；等答案用 `runOnce`，不要只等 `prompt()` resolve |
| `message_end` 里取到的条目 id 是上一条的 | 事件先于 `appendMessage` 派发 | 订阅侧推迟一个微任务再读；扩展侧在 `agent_settled` 后读 |
| 监听 `entry_appended` 做增量落库，用户和助手消息一直没存进去 | 普通消息不触发该事件 | 在 `agent_settled` 后读取 `getEntries()` 增量，见 [F01](../scenarios/F01-session-persistence.md) |
| 在 `agent_settled` 处理器里调用 `prompt()`，拿到的 Promise 立刻 resolve，但没有等到第二轮 | 该调用被推迟到全部 settled 处理器结束之后才真正开始，返回的 Promise 不代表第二轮完成（社区 issue #10388 所说的"没有新一轮"未复现，测试 `E04 a prompt() started from an agent_settled subscriber is deferred and still runs`、`a prompt() started from an agent_settled subscriber resolves before the second run finishes`、`a prompt() called inside an agent_settled subscriber starts only after the settlement handler returns`、`runOnce returns this run's answer even when a settled hook starts another run`） | 不要用这个 Promise 等第二轮；下一条经 `runOnce` 发（它超时的文本一启动就被中止），并以之后那次运行的 `agent_settled` 为完成信号 |
| 箭头函数处理器 `(e) => log.push(e)` 类型报错 | `push` 的返回值（数字）成了处理器返回值 | 用块体函数 |
| 新建 / 切换会话后收不到事件 | 订阅绑定在被替换的旧会话上 | 每次替换后重新订阅并重新 `bindExtensions`，见 [03](03-agent-session-runtime.md) |
| 用 `ctx.ui.confirm()` 做审批，所有工具都被静默拦截 | 无 UI 时 `confirm()` 恒为 `false` | 通过 `bindExtensions({ uiContext })` 注入宿主实现，见 [D04](../scenarios/D04-confirm-destructive.md) |

## 相关

- 事件怎么转成 SSE / WebSocket：[E06](../scenarios/E06-streaming-events.md)
- 可操作边界（`turn_end`、`agent_before_settle`）：[E04](../scenarios/E04-lifecycle-hooks.md)
- 会话方法与队列语义：[02](02-agent-session.md)
- 扩展 API 全表：[07](07-extensions-api.md)
