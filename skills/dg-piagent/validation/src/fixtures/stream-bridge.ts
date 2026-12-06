// The streaming bridge and the reconnect snapshot printed in references/scenarios/E06-streaming-events.md (信封与
// 桥接函数, 重连). Keep this file identical to the document: the tests import the same code the reader copies, and
// verify-docs.mjs compares the two.

import type { AssistantMessage } from "@earendil-works/pi-ai";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { AgentSession, SessionManager } from "@earendil-works/pi-coding-agent";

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
