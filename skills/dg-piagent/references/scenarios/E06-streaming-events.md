# E06 · 把流式输出接到 SSE / WebSocket

> 适用 1.8.0 ｜ 何时读：要把一次运行的增量、工具进度、完成与错误实时推给前端，或要处理断线重连和客户端取消 ｜ 核对来源：`dist/core/agent-session.d.ts`（`AgentSessionEvent`）、`pi-ai/dist/types.d.ts`（`AssistantMessageEvent`、`AssistantMessage`、`StopReason`）、`dist/core/session-manager.d.ts`（`buildSessionContext`）、`docs/sdk.md`、`docs/json.md`（wire 层的 delta-only 约定）、`docs/extensions.md`、`validation/src/05-events.test.ts`、`validation/src/14-scenario-e.test.ts`

## 目标与常见误区

前端要的不是 `AgentSessionEvent` 原样：它包含累计快照与重复载荷。宿主应该只转发**增量**、**定稿消息**、**工具状态**和**终态**四类信封，其余在服务端消化。

最常见的四个错误：

- 把 `message_update.message` 当成增量发。它是当时的累计快照；真正增量是 `assistantMessageEvent.delta`。只发后者，字节量与输出长度成正比。
- 用 `agent_end` 当"本轮完成"。之后还可能有自动重试、溢出压缩、排队消息；完成信号是 `agent_settled`。`prompt()` resolve 不是同一个时刻：确实发起运行的那次调用要等 `agent_settled` 的处理器都返回，期间又有 prompt 被推迟时还要等那些运行结束；文本被接走时它不发起运行就 resolve，但仍要等扩展命令或 `input` 处理器返回，被推迟时则立即 resolve（见[服务端接入](../server-integration.md)的"一次请求的生命周期"）。
- 把第一个 `message_end` 当最终回答。一次运行里每条 assistant 消息（工具调用前、工具结果后、最终答案）都会触发 `message_end`。
- 断线后从内存里的增量拼接恢复。订阅不重放，重连必须从 `SessionManager` 的快照重建。

## 事件到信封

| 事件 | 转发什么 | 注意 |
|---|---|---|
| `message_start`（assistant） | 一条新 assistant 消息开始 | 用它分配 `messageIndex`；一次运行会有多条 |
| `message_update` | `assistantMessageEvent.type` 为 `text_delta` / `thinking_delta` / `toolcall_delta` 时转发 `delta` | 不是累计快照；`toolcall_delta` 是 JSON 片段 |
| `message_update` 的 `toolcall_end` | `toolCall`（完整参数） | 需要完整参数时用它，别自己猜片段边界 |
| `message_end` | 定稿的 `message`（role 含 user / assistant / toolResult / custom） | system 消息带 `sections`（提示词分节）；`display: false` 的 custom 消息是给模型和宿主看的。两者都留在服务端。工具结果消息里的 `nestedCalls`（嵌套调用的参数）一律不转发，`details` 默认不转发（见下）；其余消息用于落库与前端定稿 |
| `tool_execution_start` / `_update` / `_end` | 工具名、调用 id、`partialResult`、`isError`、`durationMs` | `_update` 的 `partialResult` 是没经过 `tool_result` 处理器的原始进度，默认不转发（见下）；`_end` 对未执行的调用也会发（据 `docs/extensions.md`）；嵌套调用带 `parentToolCallId` |
| `agent_settled` | `{ aborted }` + 最后一条 assistant 的 `stopReason` / `errorMessage` | 事件层面的唯一完成信号。`errorMessage` 是模型或 provider 的原话，桥接原样转发（见下） |
| `queue_update` | `steering` / `followUp` 队列 | 只订阅侧能收到（测试 `event sets: 12 shared, 11 subscribe-only, 29 extension-only`），适合显示"待发送" |

`AgentSessionEvent` 的完整联合在 `dist/core/agent-session.d.ts`；事件全集与两条通道见 [sdk_doc/04](../sdk_doc/04-events.md)。

## 信封与桥接函数

```ts
import type { AssistantMessage } from "@earendil-works/pi-ai";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { AgentSession } from "@earendil-works/pi-coding-agent";

export type StreamEnvelope =
  | { seq: number; run: number; type: "run.start" }
  | { seq: number; run: number; type: "assistant.start"; messageIndex: number }
  | { seq: number; run: number; type: "assistant.delta"; messageIndex: number; channel: "text" | "thinking" | "toolcall"; delta: string }
  | { seq: number; run: number; type: "message.end"; assistantIndex?: number; message: AgentMessage }
  | { seq: number; run: number; type: "tool.start"; toolCallId: string; toolName: string; parentToolCallId?: string }
  | { seq: number; run: number; type: "tool.update"; toolCallId: string; parentToolCallId?: string; partialResult?: unknown }
  | { seq: number; run: number; type: "tool.end"; toolCallId: string; toolName: string; parentToolCallId?: string; isError: boolean; durationMs?: number }
  | { seq: number; run: number; type: "run.settled"; aborted: boolean; stopReason?: string; errorMessage?: string };

export interface StreamOptions {
  /** Tools whose raw progress may be forwarded. Progress goes out before any tool_result handler runs, so for every
   *  other tool an update carries the call id only. The names are matched as written: an extension that took a
   *  built-in tool's name is treated like the built-in. */
  progressTools?: readonly string[];
  /** Whether the `details` of a tool result go out with its message. They hold whatever the tool put there, for the
   *  UI and the host. The nested-call record of a tool result never leaves, whichever way this is set. */
  toolDetails?: boolean;
  /** Called when `send` throws. A subscriber's exception reaches the session: thrown on message_update or a
   *  tool event, it ends the run as a stopReason "error" reply, as if the model had failed; thrown on an assistant
   *  message_start / message_end, it rejects prompt(). The bridge never lets it get that far, and it swallows an
   *  exception of this callback too. Only a synchronous `send` is covered: a promise `send` returns that later
   *  rejects is an unhandled rejection, which node:test reports and a host process may crash on. */
  onSendError?: (error: unknown, envelope: StreamEnvelope) => void;
}

/** 这些角色的消息不经 `message.end` 发出去，重连快照也不带它们：system 消息带着提示词分节；bash 的执行记录与分支、
 *  压缩的摘要是直接写进会话的，不产生 message 事件，实时流里从来没有它们，也不经过 tool_result 的脱敏。display 为
 *  false 的 custom 消息是给模型和宿主看的，同样不发。 */
const NOT_FORWARDED = new Set(["system", "bashExecution", "branchSummary", "compactionSummary"]);

function forDisplay(message: AgentMessage): boolean {
  return !NOT_FORWARDED.has(message.role) && !(message.role === "custom" && message.display === false);
}

/** 嵌套调用（工具经 ctx.executeTool() 发出的）带父调用的 id；顶层调用没有这个字段。 */
function parent(parentToolCallId: string | undefined): { parentToolCallId?: string } {
  return parentToolCallId === undefined ? {} : { parentToolCallId };
}

/** 发给客户端的消息。工具结果里的 `nestedCalls` 是嵌套调用的参数记录，只留给会话；`details` 默认也不发。 */
function forWire(message: AgentMessage, toolDetails: boolean): AgentMessage {
  if (message.role !== "toolResult") return message;
  const { nestedCalls: _nestedCalls, details, ...rest } = message;
  return toolDetails ? { ...rest, ...(details === undefined ? {} : { details }) } : rest;
}

/**
 * 订阅一个会话并转成扁平信封。send 由宿主实现（SSE write、WebSocket send、消息队列 publish），
 * 必须是同步入队，不能在里面等网络。
 */
export function attachStream(session: AgentSession, send: (envelope: StreamEnvelope) => void, options: StreamOptions = {}): () => void {
  const progressTools = new Set(options.progressTools ?? []);
  let seq = 0;
  let run = 0;
  let messageIndex = 0;
  // A connection that throws on write must not fail the model's turn; see StreamOptions.onSendError.
  const emit = (envelope: StreamEnvelope): void => {
    try {
      send(envelope);
    } catch (error) {
      // 上报自己出错也不能把异常带回会话。
      try {
        options.onSendError?.(error, envelope);
      } catch {
        // 上报失败没有别的出口；这次信封就丢了。
      }
    }
  };

  return session.subscribe((event) => {
    switch (event.type) {
      case "agent_start":
        run += 1;
        messageIndex = 0;
        emit({ seq: seq++, run, type: "run.start" });
        break;
      case "message_start":
        if (event.message.role === "assistant") {
          messageIndex += 1;
          emit({ seq: seq++, run, type: "assistant.start", messageIndex });
        }
        break;
      case "message_update": {
        const update = event.assistantMessageEvent;
        if (update.type === "text_delta") {
          emit({ seq: seq++, run, type: "assistant.delta", messageIndex, channel: "text", delta: update.delta });
        } else if (update.type === "thinking_delta") {
          emit({ seq: seq++, run, type: "assistant.delta", messageIndex, channel: "thinking", delta: update.delta });
        } else if (update.type === "toolcall_delta") {
          emit({ seq: seq++, run, type: "assistant.delta", messageIndex, channel: "toolcall", delta: update.delta });
        }
        break;
      }
      case "message_end":
        if (!forDisplay(event.message)) break;
        emit({
          seq: seq++,
          run,
          type: "message.end",
          ...(event.message.role === "assistant" ? { assistantIndex: messageIndex } : {}),
          message: forWire(event.message, options.toolDetails === true),
        });
        break;
      case "tool_execution_start":
        emit({ seq: seq++, run, type: "tool.start", toolCallId: event.toolCallId, toolName: event.toolName, ...parent(event.parentToolCallId) });
        break;
      case "tool_execution_update":
        // Progress is raw: no tool_result handler has seen it yet.
        emit({
          seq: seq++,
          run,
          type: "tool.update",
          toolCallId: event.toolCallId,
          ...parent(event.parentToolCallId),
          ...(progressTools.has(event.toolName) ? { partialResult: event.partialResult } : {}),
        });
        break;
      case "tool_execution_end":
        emit({ seq: seq++, run, type: "tool.end", toolCallId: event.toolCallId, toolName: event.toolName, ...parent(event.parentToolCallId), isError: event.isError, ...(event.durationMs === undefined ? {} : { durationMs: event.durationMs }) });
        break;
      case "agent_settled": {
        const last = session.messages.findLast((message): message is AssistantMessage => message.role === "assistant");
        emit({
          seq: seq++,
          run,
          type: "run.settled",
          aborted: event.aborted,
          ...(last ? { stopReason: last.stopReason } : {}),
          ...(last?.errorMessage ? { errorMessage: last.errorMessage } : {}),
        });
        break;
      }
      default:
        break;
    }
  });
}
```

要点：

- 这两段代码原样放在 `validation/src/fixtures/stream-bridge.ts`，测试导入的就是它们（`verify-docs.mjs` 比对文档与夹具）。
- 只要观察、不要转发时，可运行的示例是 `validation/src/examples/02-observe-events.ts`：订阅先于 `prompt()`、拼增量、按 `agent_settled` 区分结束与失败（离线跑 faux provider；本 skill 只编译它，不运行）。
- `run` 在 `agent_start` 递增；`messageIndex` 每进入一条 assistant 消息递增。前端按 `(run, messageIndex)` 把增量拼成消息，收到 `message.end` 后用定稿整体替换（测试 `E06 a streaming bridge reassembles deltas, tool progress, and the final settled signal` 验证了 text 与 thinking 增量分通道拼回、`tool.update` 的进度（该测试把 `work` 列进了 `progressTools`）、`run.start` 与带 `stopReason` 的 `run.settled`）。
- **`message_end` 的 system 消息必须过滤**。一次运行的第一条系统消息携带 `sections`（preamble、cwd、业务规则等；`pi-ai/dist/types.d.ts:377-387`），原样发给浏览器端等于泄露系统提示词与业务规则。系统消息在第一轮出现（测试 `system message events are emitted on the first run only; later runs with an unchanged prompt start at the user message`），过滤点是代码里的 `NOT_FORWARDED` 这张表和读它的 `forDisplay`：每条 `message_end` 先过这一问，不上屏的角色不发；把 `system` 从表里拿掉，测试 `E06 the documented bridge keeps the system message, and with it the prompt sections, off the wire` 会失败。若前端确实要显示"本轮用了哪些规则"，发脱敏摘要，不要发原始 `sections`。
- **`message.end` 发的是定稿消息，但工具结果要裁剪。** 一条 `toolResult` 消息不只是给模型看的 `content`：`details` 是工具想给 UI 和宿主看的任何东西（请求头、截断前的全文），`nestedCalls` 是嵌套调用的参数记录（"只留给会话记录，不发给模型"，据 `pi-ai/dist/types.d.ts`）。桥接对工具结果一律去掉 `nestedCalls`，`details` 只有传 `toolDetails: true` 才发；会话里的记录不变，裁剪只发生在发出之前（测试 `the documented bridge keeps a tool result's nested-call record off the wire, and its details unless they are asked for`）。装了 [E01](E01-tool-intercept.md) 的脱敏也不能省这一步：`tool_execution_start.args` 这类事件里的参数原文不经它处理。
- **`display: false` 的 custom 消息同样不发给客户端。** 扩展用 `pi.sendMessage({ display: false })` 发的是"给模型和宿主、不显示"的内部消息；桥接和 `replay` 按同一条规则过滤（测试 `the documented bridge and reconnect snapshot keep custom messages that are not for display away from the client`）。
- **进度更新是原始数据，默认只转发调用 id。** `tool_execution_update` 在工具运行期间发出，`tool_result` 处理器要到工具结束才运行，所以 [E01](E01-tool-intercept.md) 的脱敏拦不到它：`bash` 的进度里就带着未脱敏的输出快照和全文临时文件路径。上面的桥只对 `progressTools` 里点名的工具转发 `partialResult`（测试 `the documented bridge forwards raw progress only for the tools it is told to trust`）；点名之前先确认这个工具的进度里没有敏感内容。
- `thinking_delta` 与 `text_delta` 走不同 channel；不要把思考内容混进正文。重连快照同理：`replay()` 只取 text 块，实时界面里没显示 thinking 的客户端，重连后也不会把推理当成正文拿到（测试 `the reconnect snapshot carries the text of a reply and not its thinking`）。
- **`run.settled.errorMessage` 是原话。** 模型或 provider 的错误文本可能带着请求地址、请求头里的值；桥接不知道哪一段敏感，会原样转发（测试 `the documented bridge forwards a model's error message as it is, so the host has to filter it`）。发给客户端之前按你自己的规则过滤，或者只发一个固定的错误码。
- `toolcall_delta` 是参数 JSON 的片段，不能单独解析；需要完整参数时用 `toolcall_end` 的 `toolCall`，或等 `message.end`。
- `seq` 是宿主侧的单调序号；客户端发现缺口就知道漏了事件，用快照补齐。

## 背压

订阅者**不被等待**，异常也不会被吞掉，后果取决于它在哪个事件上抛出。`session.subscribe` 的监听器同步执行。在 assistant 消息的 `message_start` / `message_end` 上抛出：该事件后面的订阅者被跳过，`prompt()` 以该错误 reject，这条 assistant 消息不写进 `SessionManager` 条目（测试 `a subscriber that throws makes prompt() reject, skips the later subscribers for that event, and leaves the message out of the session entries`）。在 `message_update` 或 `tool_execution_*` 上抛出：`prompt()` 照常 resolve，回复却变成一条 `stopReason: "error"`、`errorMessage` 是监听器错误文本的 assistant 消息，看上去像模型出了错。在 `agent_start` / `turn_start` 上抛出：同样是一条错误回复，而且 system 与 user 消息没有落盘。在 `agent_end` 上抛出：两样一起发生，`prompt()` 以该错误 reject，会话里还多落一条错误回复，正常的回复和它都在。在 `agent_settled` 上抛出：回复照常，`prompt()` reject（以上五行见测试 `what a throwing subscriber does depends on the event: message_start and message_end reject prompt(), agent_end does both, most other events end the run as an error reply, agent_settled is absorbed`）。异步监听器返回 rejected promise 不会让运行失败，但会产生 unhandled rejection（测试 `a subscriber that returns a rejecting promise does not fail the run; the rejection is unhandled`）。所以 `send` 只能入队并自己处理错误，不能从订阅回调抛出，也不能在回调里等网络。上面的桥接把每一次 `send` 包在自己的 `try / catch` 里，异常交给 `onSendError`，一次写失败的回复照常是 `"stop"`（测试 `the documented bridge keeps a throwing send from failing the run: the reply stays normal and onSendError hears of each failure`）；`onSendError` 自己抛出的异常也被接住（测试 `the documented bridge keeps an exception of onSendError from reaching the session too`）。这只覆盖同步抛出的 `send`：宿主把 `send` 写成 `async` 函数时，它返回的 Promise 被拒绝不会进 `onSendError`，而是一次 unhandled rejection（测试 `an async send whose promise rejects is not covered by the bridge: it becomes an unhandled rejection`）。队列由独立的发送循环处理。队列要有上限，并按事件类型决定丢弃策略：

- 可丢：`assistant.delta`、`tool.update`。它们只是预览；丢了会让前端缺一段增量，下一次 `message.end` 用定稿校正。
- 不可丢：`message.end`、`tool.end`、`run.settled`、`run.start`。它们承载落库与状态；丢了状态就不一致。
- 队列满且只能丢控制事件时，断开该客户端并让它走重连快照，而不是静默丢终态。

不要在每个 `message_update` 里做磁盘写或 `await` 网络调用：订阅回调在 pi 的事件循环里同步执行，回调慢下来，同进程里所有会话的模型流会一起变慢（事件循环机制使然，未单独测试）。

## 重连：从 `SessionManager` 补状态

`buildSessionContext()` 给出应用压缩后的模型对话（含 system 与用户/助手/工具结果/自定义消息），适合重建聊天记录；`getEntries()` / `getBranch()` 给出原始条目树，适合渲染分支与自定义条目。两者都在 `dist/core/session-manager.d.ts`。

```ts
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { SessionManager } from "@earendil-works/pi-coding-agent";

export type ReplayMessage = { role: string; text: string };

/** 消息的 text 块；思考内容不进快照，实时流里它走独立的 thinking 频道。 */
type WithContent = { content: string | Array<{ type: string; text?: string }> };
function textOf(message: WithContent): string {
  if (typeof message.content === "string") return message.content;
  return message.content
    .flatMap((block) => (block.type === "text" ? [block.text] : []))
    .join("\n");
}

/** 重连快照：与实时转发用同一套过滤规则，只带实时流会经 `message.end` 发出的消息。 */
export function replay(sessionManager: SessionManager): ReplayMessage[] {
  return sessionManager
    .buildSessionContext()
    .messages.filter(forDisplay)
    .map((message) => ({ role: message.role, text: textOf(message as WithContent) }));
}
```

测试 `E06 reconnect rebuilds the transcript from SessionManager, and a model error stays data not an exception` 用上面的 `replay` 确认一次普通运行后重建出的角色序列是 `user / assistant`（system 消息按上面的规则留在服务端），且助手文本完整。快照不带 thinking（测试 `the reconnect snapshot carries the text of a reply and not its thinking`）。它带的是每条会经 `message.end` 发出的消息的 text 块。bash 的执行记录与分支、压缩的摘要是直接写进会话的，不产生 `message_end` 事件，实时流里从来没有它们，快照也不带：否则重连的客户端会拿到它没见过的文本，而且是不经过 `tool_result` 脱敏的 bash 输出（测试 `the reconnect snapshot carries only what the live stream sends: no bash output and no summaries`；分支摘要由 `navigateTree` 的 `summarize` 写进会话，同样留在服务端，测试 `the reconnect snapshot and the live stream leave out a branch summary that is in the session context`）。重连流程：

1. 服务端保持一份进程级的桥：一个会话一个 `attachStream`，向多个连接扇出，并保留最近若干信封（按 `seq`）。
2. 新连接先拿快照（`replay` 或 `getEntries`）和当前 `seq`，再开始接收实时信封；快照与订阅之间的空隙用环形缓冲补。
3. 如果重连时该会话仍在运行，客户端会从当前 `seq` 开始收到后续事件；断线期间缺失的部分靠快照补齐，并在收到下一条 `message.end` 时整体替换预览。

每个连接单独 `subscribe` 的做法会在断线期间丢事件，也容易重复注册；不推荐。

## 取消与完成

客户端点"停止"时调用 `await session.abort()`。它是正常路径，不抛异常。

运行已经开始时调用 `abort()`，`agent_settled.aborted === true`，最后一条 assistant 消息通常是 `stopReason: "aborted"`；预检阶段调用它不取消那次 prompt，也不会有被中止的 `agent_settled`（测试 `abort() during prompt preflight returns as idle while the prompt still starts a model run`）。这要当作"用户取消"处理，不能当模型错误。反过来，模型或网络错误不会抛异常：最后一条 assistant 是 `stopReason: "error"` 且带 `errorMessage`，`prompt()` 照常 resolve（测试 `E06 reconnect rebuilds the transcript from SessionManager, and a model error stays data not an exception`）。

对确实发起了运行的那次调用，完成信号有两条等价路径（文本被接走或被推迟时 `prompt()` 的 resolve 不是其中之一）：

- `agent_settled`：覆盖所有自动动作之后的最终状态；适合转发给所有连接。
- `await session.prompt(...)` resolve：在 `agent_settled` 的处理器都返回之后，比事件晚；派发期间又有 prompt 被推迟时，要等那些运行结束。它适合请求所在的宿主协程做后续处理，不适合当"这一轮结束"的信号（见[服务端接入](../server-integration.md)的 `runOnce`）。

`agent_end` 不适合：之后可能重试、压缩后重跑、或处理排队消息。

## 关键规则

- **只发增量，不发累计快照**。`message_update.assistantMessageEvent` 是增量；`event.message` 是当时的累计值。发后者会让带宽随生成长度平方增长（`docs/json.md` 的 wire 层也采用 delta-only）。
- **定稿以 `message_end` 为准**。增量可能丢、可能重复、可能因重连中断；`message_end.message` 是写入会话的那一份。发给客户端之前，工具结果要去掉 `nestedCalls`，`details` 按需。
- **完成以 `agent_settled` 为准**。`agent_end` 之后还有自动工作；提前发 "done" 会让前端漏掉后续消息。`prompt()` resolve 比它晚，文本被接走时不发起运行就 resolve（但仍要等接走它的那个处理器返回）、被推迟时立即 resolve，不能反过来当事件流的完成信号。
- **`tool_execution_update` 只用于进度，而且是原始数据**。它的 `partialResult` 形状由工具决定，不要假设与最终 `result` 同构；它没有经过 `tool_result` 处理器，只对你已经确认不含敏感内容的工具转发。`progressTools` 按工具名匹配，而扩展可以占用内置工具名：只把来源已经确认的工具列进去。
- **订阅者同步执行**。慢 `send` 会拖慢模型流；队列满时丢预览、保终态。`send` 抛出的异常会冒到会话里，变成模型的错误回复，桥接自己接住它。
- **重连靠快照 + 序号**。订阅不重放历史；`SessionManager` 才是会话状态的权威。
- **取消不是错误**。`aborted` 与 `error` 分开建模；两者都不抛异常。

## 踩坑

| 症状 | 根因 | 解法 |
|---|---|---|
| 前端只显示第一段回答，后面的工具结果和最终回答没出现 | 一次运行有多条 assistant 消息，只监听了一个 `message_end` | 按 `messageIndex` 区分，完成等 `agent_settled` |
| 前端文本重复或越来越长 | 把 `message_update.message`（累计快照）当增量发 | 只转发 `assistantMessageEvent.delta` |
| 工具参数 JSON 解析失败 | `toolcall_delta` 是片段 | 拼接完再解析，或等 `toolcall_end.toolCall` |
| 收到的"最终回答"是工具调用前的那条 | 把第一个 assistant `message_end` 当最终 | `agent_settled` 后取最后一条 assistant |
| 前端显示完成后又冒出消息 | 用 `agent_end` 当完成 | 改用 `agent_settled` |
| 断线重连后聊天记录缺一段 | 订阅不重放，断线期间事件丢了 | 用 `buildSessionContext()` 快照 + 环形缓冲按 `seq` 补 |
| 一个慢客户端拖慢所有会话 | 在订阅回调里同步写 socket / 磁盘 | 回调里只入有界队列；发送循环独立 |
| 前端在提示词分节里看到业务规则 | `message_end` 的 system 消息被原样转发 | 桥接与 `replay` 都过滤 `role === "system"`；要展示就发脱敏摘要 |
| 前端或日志里出现了 `bash` 的明文输出和全文临时文件路径 | `tool_execution_update` 的 `partialResult` 在 `tool_result` 脱敏之前就发出，被原样转发 | 默认不转发 `partialResult`；只把确认不含敏感内容的工具列进 `progressTools` |
| 前端看到了扩展发给模型的内部说明 | `display: false` 的 custom 消息被当成普通消息转发 | 桥接与 `replay` 都过滤 `role === "custom" && display === false` |
| 前端拿到了嵌套调用的参数，或工具放在 `details` 里的请求头 | `message.end` 的 `toolResult` 消息整条转发，`nestedCalls` / `details` 都在里面 | 桥接去掉 `nestedCalls`，`details` 仅在 `toolDetails: true` 时发 |
| 重连后聊天记录里出现了模型的推理内容 | 快照把 thinking 块拼进了正文 | `replay()` 只取 text 块；要不要保存、重放思考由宿主另行决定 |
| 前端弹出的错误里带着内部请求地址或密钥 | `run.settled.errorMessage` 是 provider 原话，被原样转发 | 转发前按自己的规则过滤，或只发固定的错误码 |
| 取消后前端弹"模型错误" | 把 `aborted` 当 `error` | 分别处理 `stopReason: "aborted"` 与 `"error"` |
| 收到 `tool.end` 但没有对应 `tool.start` | 客户端从运行中间接入，或按 id 过滤掉了带 `parentToolCallId` 的嵌套调用 | 按 `toolCallId` 对齐；接入时先拉快照，不要过滤嵌套事件。嵌套调用的 `tool.*` 信封带 `parentToolCallId`，值是发出它的那次调用的 id，顶层调用没有这个字段（测试 `the documented bridge marks a nested call with its parent's id on tool.start, tool.update and tool.end`） |
| 这一轮的回复无缘无故是"模型错误"，或者 `prompt()` 以一个 socket 错误 reject | 转发事件的订阅者把 `send` 的异常抛回了会话 | 订阅者里自己 `try / catch`；用上面的桥接，把失败交给 `onSendError` |
| 前端拿到了模型写进工具参数的凭据 | assistant 消息的 `toolCall.arguments` 是模型写的参数原文，`tool_result` 的脱敏在它之后才运行、也管不到它，而 `message.end` 把整条 assistant 消息发出 | 转发前按自己的规则过滤 assistant 消息，或者只发 `assistant.delta` 与最终文本 |

## 相关

- 事件全集、两条通道、结束信号：[sdk_doc/04](../sdk_doc/04-events.md)
- `AgentSession` 的订阅、`prompt`、`abort` 语义：[sdk_doc/02](../sdk_doc/02-agent-session.md)
- 生命周期边界与 `agent_settled` 的注意事项：[E04](E04-lifecycle-hooks.md)
- 中止的完整行为：[F04](F04-abort-session.md) ｜ 会话持久化与恢复：[F01](F01-session-persistence.md)
- 服务端的并发、事件桥与优雅退出：[server-integration.md](../server-integration.md)