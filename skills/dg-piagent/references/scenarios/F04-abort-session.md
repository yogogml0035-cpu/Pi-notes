# F04 · 中止运行

> 适用 1.8.0 ｜ 何时读：要支持"停止生成"、给一次运行加超时，或排查 abort 后工具还在跑、提示词照常返回的问题 ｜ 核对来源：`dist/core/agent-session.d.ts`、`src/core/agent-session.ts`、官方源码 `packages/agent/src/agent-loop.ts`、`docs/sdk.md`、`docs/how-pi-works.md`、`validation/src/01-session.test.ts`、`validation/src/15-scenario-f.test.ts`

## 目标与常见误区

`abort()` 停止当前运行，然后**等待会话变为 idle**。它不抛异常，也不会杀死正在执行的工具：工具只收到一个 `AbortSignal`，必须自己响应。它只覆盖**已经开始**的运行（以及自动重试、压缩、分支摘要）；`prompt()` 的预检与扩展处理器不在其中，见下文「abort 的覆盖范围」。三个容易带错的假设：

- **以为中止会 reject `prompt()`。** 实际 `prompt()` 照常 resolve；被中止的 assistant 消息带 `stopReason: "aborted"`，`agent_settled.aborted` 为 `true`。
- **以为 `abort()` 会强制结束工具进程。** 它只 abort 信号；工具若忽略信号，`abort()` 会一直等到它返回。
- **以为 `abort()` 清空了排队消息。** SDK 不清空；`steer()` / `followUp()` 排队的消息会留着，可能进入下一次运行。`docs/how-pi-works.md` 那句"returns queued messages to the editor"描述的是终端界面，不是 SDK（测试 `queued steering and follow-up messages survive abort until cleared`）。

## API 与语义

| 方法 | 行为 |
|---|---|
| `session.abort(): Promise<void>` | 中止重试、压缩、分支摘要与当前运行；然后 `waitForIdle()`。不取消 `prompt()` 的预检 |
| `session.waitForIdle(): Promise<void>` | 只等待，不中止 |
| `session.isIdle` / `session.isStreaming` | 是否无活动运行 / 是否正在跑（`isIdle = !_isAgentRunActive && !isCompacting`） |
| `session.dispose(): void` | 中止活动工作、失效扩展上下文、断开监听；**不派发** `session_shutdown`，也不等待 idle。run 结算前 `isIdle` 仍为 false；结算后再 `prompt()` 能跑模型，但不再派发事件、不写 `SessionManager`（见下文）；也不清空被 SDK 推迟的 prompt，它们之后照常运行 |
| `agent.abort(): void` | 底层 Agent 的 abort，不等待；宿主一般用 `session.abort()` |

`abort()` 在空闲时调用是安全的：`waitForIdle()` 立即返回。

## abort 的覆盖范围

`abort()` 只取消**已经开始**的 agent 运行、自动重试、压缩与分支摘要。据源码，`prompt()` 在进入 `_startRun()`（把运行标记为活动）之前要依次执行扩展命令、`input` 处理器与模型/凭据校验；`abort()` 只在运行已活动时设置中止标记。于是有两类它管不到的等待：

- **预检阶段**：在 `input` 处理器、扩展命令或模型/凭据校验进行中调用 `abort()`，它会立刻返回并报告 idle，但那个 `prompt()` 仍在等待；处理器释放后运行照常开始，模型请求照常发出（测试 `abort() during prompt preflight returns as idle while the prompt still starts a model run`）。
- **扩展处理器**：`before_agent_start`、`tool_call`、`session_before_compact` 处理器没有内置超时，签名里也没有 signal 形参；信号要处理器自己取、自己监听：`ctx.signal` 只在有活动运行时可用，`session_before_compact` 另在事件对象上带 `signal`。处理器不返回时，`prompt()`、`abort()` 以及 `compact()` 会一起挂住（测试 `abort() waits for a before_agent_start handler that never returns`、`abort() waits for a tool_call handler before the tool starts`、`abort() waits for a session_before_compact handler that never returns`）。
- **被推迟的 prompt**：某个 `agent_settled` 处理器或订阅回调还没返回时发送的文本，会被 SDK 记下，等派发结束再运行。这时 `isIdle` 已经是 `true`，`abort()` 立刻返回，却拦不住它；`waitForIdle()` 和 `dispose()` 同样拦不住，文本之后照常运行，工具的副作用照样发生（测试 `a deferred prompt that did not come from runOnce is not stopped by abort(), waitForIdle() or dispose()`）。例外是某个处理器启动了压缩或分支摘要：两者都让 `isCompacting` 为真，会话就不算空闲。派发结束时它还在进行，这条普通文本不会运行，`prompt()` 的预检以 `Cannot submit a prompt while compaction is in progress` 拒绝它，这个 reject 出在派发被扣住的那个 `prompt()` 上；已注册的扩展命令是例外，命令处理器先于这项检查执行，被推迟的命令照常运行（测试 `a registered extension command that was deferred behind that dispatch still runs: the command handlers run before the compaction check`）；`abort()` 则会取消那次压缩，等它结束才返回（测试 `abort() during a compaction that a settle handler started waits for it to end, and a text deferred behind that dispatch is refused instead of run`；分支摘要同理，据源码 `dist/core/agent-session.js`，未实测）。SDK 没有取消被推迟文本的入口。只有 `runOnce` 自己发出的文本有保护：超时之后它在启动时立刻被中止，模型收不到请求，会话销毁之后也一样（测试 `runOnce's timeout reports an unusable session while its prompt is still deferred, and the prompt is aborted the moment it starts`、`a timed-out prompt that was deferred, or is still held by an input handler, is not sent to the model even when the host disposes the session first`）。所以自动续跑的下一条要经 `runOnce` 发。

宿主若需要硬超时，必须在扩展代码里用 `ctx.signal` 或自己的 `AbortSignal.timeout` 限时，并在宿主队列上另设总超时；不要只依赖 `abort()`。

## 给一次运行加超时

`abort()` 是协作式的，所以期限必须由**调用方**强制：到点就 reject，不去等运行停下。实现只有一个，放在[服务端接入](../server-integration.md)的 `runOnce`；它不限于服务器，任何 `AgentSession` 都能用。自己写超时逻辑时，下面四点缺一不可：

- **到点就 reject，`abort()` 只启动、不等待。** 只 `await session.prompt()`、靠定时器调 `abort()` 的写法做不到：`prompt()` 要等运行结束，`abort()` 也要等工具返回（据源码 `abort()` 里的 `waitForIdle()`）；工具迟一会儿才响应信号的情形见测试 `runOnce still times out when a tool ignores the abort signal; the session stays busy until the tool returns`。
- **从本次运行的事件里判断结束**，不看 `prompt()` 什么时候 resolve：它可能在没有运行、或运行还没开始的时候就 resolve 了，正常情况下则比 `agent_settled` 晚（见那篇文档的"一次请求的生命周期"）。
- **超时之后说清会话还能不能用。** `RunTimedOutError.sessionUnusable` 是期限那一刻的快照。为 `true` 时，运行可能还在后台跑（工具不响应信号它就不会停），文本还没开始（被推迟，或被预检里的处理器扣住），或者一次压缩或分支摘要还在进行：`dispose()` 它，并且不要重发同一段文本——会话还活着时，`runOnce` 的文本超时后启动即被中止，但已经作为 user 消息留在会话里；先销毁的话什么都不留，模型也不会被请求（测试 `runOnce still times out when a tool ignores the abort signal; the session stays busy until the tool returns`、`runOnce's timeout reports an unusable session while its prompt is still deferred, and the prompt is aborted the moment it starts`、`a timed-out prompt that was deferred, or is still held by an input handler, is not sent to the model even when the host disposes the session first`）；为 `false` 时运行已经结算，只是 `agent_settled` 处理器还没返回，会话可以接着用（测试 `runOnce's timeout reports a reusable session when only the agent_settled handlers are still running, and the next call waits for them`）。
- **被中止的运行不返回文本。** 在 `agent_before_settle` 边界被中止的运行，回复的 `stopReason` 仍是 `"stop"`，只有 `agent_settled.aborted` 说明它被中止过（测试 `runOnce rejects 'run was aborted' when an agent_before_settle handler aborts, although the reply's stopReason stays stop`）。

用法：

```ts
import type { AgentSession } from "@earendil-works/pi-coding-agent";

declare const session: AgentSession;
declare function disposeSession(): void;
// runOnce and RunTimedOutError come from the module that holds the code printed in server-integration.md.
declare function runOnce(session: AgentSession, text: string, timeoutMs: number): Promise<string>;
declare class RunTimedOutError extends Error {
  readonly sessionUnusable: boolean;
}

try {
  const reply = await runOnce(session, "summarise the ticket", 30_000);
  console.log(reply);
} catch (error) {
  if (error instanceof RunTimedOutError && error.sessionUnusable) {
    // The run may still be going, or a deferred prompt may still start: drop the session, and do not resend the text.
    disposeSession();
  }
  throw error;
}
```

同一个项目里 `RunTimedOutError` 只保留一处，就是 `runOnce` 所在的那个模块，从那里 `import`：别处再声明一个同名类，`instanceof` 不会命中。

`abort()` 只对运行**已经开始**时有效；预检阶段（`input` 处理器、扩展命令、模型/凭据校验）调 `abort()` 会立刻返回，但拦不住那次模型请求（测试 `abort() during prompt preflight returns as idle while the prompt still starts a model run`）。这段的取消要靠扩展自己的超时，或宿主直接丢弃结果。

## 运行没有轮数上限

**SDK 不限制一次运行走多少个回合。** 三个包的类型声明里没有"最多几轮"这类选项，底层循环也只在模型不再调用工具时结束（据 `dist/core/agent-loop.js`）。模型每收到一次工具结果就再调一次工具，运行就一直走下去，一个回合一笔模型请求：排了 12 个这样的回答和一个不再调工具的回答，这次运行走了 13 个回合、13 次请求（测试 `a run has no cap on its turns: a model that keeps calling a tool goes on until the host aborts it, and a count of turn_end with abort() is such a cap`）。要上限只能宿主自己设，有三条路。其一，在 `turn_end` 上数回合，到第 N 个时 `abort()`：之后不再有模型请求，运行以一条 `stopReason: "aborted"` 的 assistant 消息结束，这条消息自己也算一个回合（同一测试）。按费用设上限是同一个办法，改成在 `message_end` 上累计用量。其二，在扩展的 `turn_end` 处理器里数，到第 N 个时调 `ctx.abort()`，效果相同（同一测试）；处理器的返回值只能要求继续，结束运行靠的是这次调用（返回值的形状据 `dist/core/extensions/types.d.ts`）。其三，让底层 `Agent` 的 `finishTurn` 返回 `{ action: "end" }`（测试 `pi-agent-core stops after a turn whose finishTurn returns end, instead of the removed shouldStopAfterTurn option`）；`createAgentSession` 没有把它做成选项，要用的只能自己接在 `session.agent` 上，未实测。

## 工具必须响应 signal

工具 `execute()` 的第三个参数是当前运行的 `AbortSignal | undefined`。把外部中止和工具自身的超时合并，传给所有可取消的 I/O：

```ts
import { Type } from "typebox";
import type { ExtensionFactory } from "@earendil-works/pi-coding-agent";

declare function doWork(signal: AbortSignal): Promise<string>;

const slowTool: ExtensionFactory = (pi) => {
  pi.registerTool({
    name: "slow_work",
    label: "Slow work",
    description: "Runs cancellable work with its own timeout.",
    parameters: Type.Object({}),
    execute: async (_id, _params, signal) => {
      const timeout = AbortSignal.timeout(10_000);
      const combined = signal ? AbortSignal.any([signal, timeout]) : timeout;
      const result = await doWork(combined);
      return { content: [{ type: "text" as const, text: result }], details: {} };
    },
  });
};
```

`AbortSignal.any()` 在信号已 abort 时立刻返回已 abort 的组合信号。工具里每处 `await` 都要把这个 signal 传下去；只检查一次 `signal.aborted` 不足以覆盖长时间操作。

扩展的 `tool_call` / `before_agent_start` 处理器同样会阻塞 `abort()`，但它们不接收 signal；需要在处理器内部自己限时（`AbortSignal.timeout`），否则一个不返回的处理器会让整个会话停不下来。

## 中止时留下什么

| 中止发生的时刻 | 会话里留下的内容 |
|---|---|
| 模型流式输出中 | 一条 `stopReason: "aborted"` 的 assistant 消息；该消息里的工具调用不会执行（`agent-loop` 在工具调用前就返回） |
| 工具执行中 | 工具继续跑到它响应 signal 为止；它 `throw` 或返回 `isError: true` 时，会留下一条错误 `toolResult` 消息（测试 `a tool that observes its signal records an aborted result and the agent settles aborted`、`a tool that returns isError instead of throwing after abort leaves an error tool result as well`） |
| 工具执行完、下一回合前 | 已产生的 assistant 与 toolResult 都在；运行在 `_handlePostAgentRun` 看到 abort 标记后停止 |
| 排队的 steering / followUp | **留在队列里**，`pendingMessageCount` 不清零（测试 `queued steering and follow-up messages survive abort until cleared`） |

判断结果不要只看文本：

```ts
import type { AssistantMessage } from "@earendil-works/pi-ai";
import type { AgentSession } from "@earendil-works/pi-coding-agent";

declare const session: AgentSession;

const last = session.messages.findLast((message) => message.role === "assistant") as AssistantMessage | undefined;
if (last?.stopReason === "aborted") {
  console.log("cancelled by abort()");
} else if (last?.stopReason === "error") {
  console.log("failed:", last.errorMessage);
}
```

## 中止与队列

`abort()` 不会调用 `clearQueue()`。`steer()` / `followUp()` 在中止后仍然留在队列中，并且**下一次 `prompt()` 开始新运行时会被读取**：steering 消息在 run 开始时投递，followUp 在该运行将结束时投递。要回到"用户中止后消息退回编辑器"的语义，自己取回并清空：

```ts
import type { AgentSession } from "@earendil-works/pi-coding-agent";

declare const session: AgentSession;

await session.abort();
const queued = session.clearQueue();
// queued.steering: string[]，queued.followUp: string[]
```

`clearQueue()` 会发 `queue_update` 事件，队列随之为空（测试 `queued steering and follow-up messages survive abort until cleared`）。

## 关键规则

- **中止是状态，不是异常。** `prompt()` resolve、消息记录、`agent_settled.aborted` 三者才是结果来源；只看文本会把中止误判为正常完成。
- **工具必须透明地传递 signal。** `abort()` 等工具返回；忽略 signal 的工具会让"停止"按钮卡住整个会话（`AbortSignal.any([signal, AbortSignal.timeout(ms)])` 是最省事的组合）。扩展的 `before_agent_start` / `tool_call` / `session_before_compact` 处理器也要自己限时，否则同样会拖住 `abort()`。
- **`abort()` 不取消预检。** 它只对已经开始的运行置中止标记；`input` 处理器、扩展命令与模型/凭据校验期间调用 `abort()` 会立刻返回，但那个 `prompt()` 可能照常发起模型请求（测试 `abort() during prompt preflight returns as idle while the prompt still starts a model run`、`abort() during an extension command preflight returns as idle while the command's run still starts`、`abort() during model/auth preflight returns as idle while the prompt still starts a model run`）。
- **abort 后队列还在。** `abort()` 不清队列（测试 `queued steering and follow-up messages survive abort until cleared`）。要丢弃或退回编辑器就 `clearQueue()`；否则下一次 prompt 会带上它们。
- **`dispose()` 不是 `abort()` 的替代。** 它立即拆掉监听与扩展上下文，不等待 idle；run 结算前 `isIdle` 仍为 false，此时再 `prompt()` 会像运行中一样被拒绝（测试 `a prompt() before the disposed run has settled is rejected like a prompt during a run`）。结算后再次 `prompt()` 又能跑模型，但不再派发事件、不再写 `SessionManager`（测试 `a prompt() after dispose() runs the model but emits no events and writes no session entries`）。要保留会话继续用就 `abort()`，要结束就新建下一个 `AgentSession`。
- **中止会同时取消重试、压缩和分支摘要。** 源码 `abort()` 里先 `abortRetry()` / `abortCompaction()` / `abortBranchSummary()`；这些后台动作的控制器会被一并中止。
- **`agent_settled.aborted` 区分用户中止与正常结束。** 订阅侧和扩展侧都收到该事件；扩展专属事件里没有单独的"aborted"事件。在 `agent_before_settle` 边界被中止时，回复的 `stopReason` 仍是 `"stop"`，只看 `stopReason` 会把中止当成正常完成（测试 `runOnce rejects 'run was aborted' when an agent_before_settle handler aborts, although the reply's stopReason stays stop`）。

## 踩坑

| 症状 | 根因 | 解法 |
|---|---|---|
| `abort()` 返回后调用方以为运行成功 | 中止不抛异常，`prompt()` 正常 resolve | 检查最后一条 assistant 的 `stopReason` 或 `agent_settled.aborted` |
| `abort()` 一直不返回 | 工具忽略 signal 仍在执行；或 `before_agent_start` / `tool_call` / `session_before_compact` 处理器不返回 | 工具把 signal 传到每个 await；扩展处理器自己限时（`AbortSignal.timeout`），宿主队列另设总超时 |
| 调了 `abort()`、`prompt()` 之后模型还是发起了请求 | abort 只对已开始的运行有效，`prompt()` 还在预检 | 在宿主侧校验并限时；扩展命令/`input` 处理器里自行检查取消状态 |
| 超时之后调了 `abort()`，那条请求后来还是跑了 | 文本是在 `agent_settled` 派发期间发的，被 SDK 推迟；`abort()` 取消不了被推迟的 prompt | 超时后按 `sessionUnusable` 处理：`dispose()` 会话，不要重发（见"给一次运行加超时"） |
| `dispose()` 后 run 还没结算时再 `prompt()` 被拒绝 | `dispose()` 只发 abort，不等底层 run 结算；`isIdle` 仍为 false | 等 run 结算；不要复用 disposed 会话 |
| `dispose()` 后再 `prompt()` 有模型输出，但没有新事件、没有落库 | 监听已断开，Agent state 与 `SessionManager` 分叉 | 需要继续用 `abort()`；结束就新建 `AgentSession` |
| 中止后工具日志还在输出、还写入了结果 | abort 不杀进程，只发信号 | 工具内响应 signal；不可信工具放子进程并强制终止 |
| 中止后下一次提问带着上次的插话 | SDK 不清队列，下个 run 会读取 | 中止后 `clearQueue()` |
| 扩展没收到 `session_shutdown` | 直接调了 `session.dispose()` | 先手动 `emit`，或用 `AgentSessionRuntime.dispose()` |
| `abort()` 后可能仍收到 `compaction_end` / `auto_retry_end` 事件 | abort 会取消这些后台动作，取消也会发结束事件 | 用 `aborted` / `success` 字段判断，不要只看事件类型 |
| 给工具传了 `signal` 但 `fetch` 不取消 | 没有把 signal 传进 `fetch` 的 options | `fetch(url, { signal })`，或与超时合并后再传 |
| 模型反复调用同一个工具，账单一直涨，直到上下文用完 | SDK 不限制回合数 | 在 `turn_end` 上数回合，到上限就 `abort()`（见"运行没有轮数上限"） |

## 相关

- 运行中插话与队列语义：[F05](F05-steer-session.md)
- 会话切换时中止旧运行：[F02](F02-session-runtime.md)
- 流式输出的完成信号：[E06](E06-streaming-events.md)
- 事件全集：[sdk_doc/04](../sdk_doc/04-events.md)
- 官方说明：`docs/sdk.md` 的 Prompting 一节、`docs/how-pi-works.md` 的 Agent loop 一节