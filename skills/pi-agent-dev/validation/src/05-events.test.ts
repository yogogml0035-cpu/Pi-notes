// The two event channels and their exact event sets, checked at the type level and by observation.
import assert from "node:assert/strict";
import { test } from "node:test";
import type { AgentSessionEvent, ExtensionEvent } from "@earendil-works/pi-coding-agent";
import { createHarness } from "./kit.ts";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import type { ExtensionFactory } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

type Equal<A, B> = (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false;
function expectType<_T extends true>(): void {}

type SessionTypes = AgentSessionEvent["type"];
type ExtensionTypes = ExtensionEvent["type"];

test("event sets: 12 shared, 11 subscribe-only, 29 extension-only", () => {
  expectType<
    Equal<
      Extract<ExtensionTypes, SessionTypes>,
      | "agent_start"
      | "agent_end"
      | "agent_settled"
      | "turn_start"
      | "turn_end"
      | "message_start"
      | "message_update"
      | "message_end"
      | "tool_execution_start"
      | "tool_execution_update"
      | "tool_execution_end"
      | "session_info_changed"
    >
  >();
  expectType<
    Equal<
      Exclude<SessionTypes, ExtensionTypes>,
      | "queue_update"
      | "compaction_start"
      | "compaction_end"
      | "entry_appended"
      | "thinking_level_changed"
      | "auto_retry_start"
      | "auto_retry_end"
      | "summarization_retry_scheduled"
      | "summarization_retry_attempt_start"
      | "summarization_retry_finished"
      | "bash_execution_update"
    >
  >();
  expectType<
    Equal<
      Exclude<ExtensionTypes, SessionTypes>,
      | "project_trust"
      | "resources_discover"
      | "mcp_servers_change"
      | "session_start"
      | "session_before_switch"
      | "session_before_fork"
      | "session_before_compact"
      | "session_compact"
      | "session_compact_failed"
      | "session_shutdown"
      | "session_before_tree"
      | "session_tree"
      | "context"
      | "context_with_system"
      | "cache_warming_decision"
      | "before_provider_request"
      | "before_provider_headers"
      | "after_provider_response"
      | "provider_stream_event"
      | "before_agent_start"
      | "agent_before_settle"
      | "ui_prompt_start"
      | "ui_prompt_end"
      | "model_select"
      | "thinking_level_select"
      | "user_bash"
      | "input"
      | "tool_call"
      | "tool_result"
    >
  >();
  assert.ok(true);
});

test("extension handlers run before subscribers for the same event", async () => {
  const order: string[] = [];
  const factory: ExtensionFactory = (pi) => {
    pi.on("message_end", () => {
      order.push(`extension:${pi.getSessionName() ?? ""}`.replace(/:$/, ""));
    });
  };
  const h = await createHarness({ factories: [factory] });
  h.session.subscribe((event) => {
    if (event.type === "message_end") order.push("subscribe");
  });
  h.faux.setResponses([fauxAssistantMessage("hello")]);
  await h.session.prompt("hi");
  assert.equal(order[0], "extension");
  assert.equal(order[1], "subscribe");
  assert.equal(order.at(-1), "subscribe");
  h.session.dispose();
});

test("extension handlers are awaited in registration order; subscribers are not awaited", async () => {
  const order: string[] = [];
  const slow: ExtensionFactory = (pi) => {
    pi.on("agent_start", async () => {
      await new Promise((resolve) => setTimeout(resolve, 15));
      order.push("slow-extension");
    });
  };
  const fast: ExtensionFactory = (pi) => {
    pi.on("agent_start", () => {
      order.push("fast-extension");
    });
  };
  const h = await createHarness({ factories: [slow, fast] });
  h.session.subscribe((event) => {
    if (event.type === "agent_start") order.push("subscribe");
  });
  h.faux.setResponses([fauxAssistantMessage("hello")]);
  await h.session.prompt("hi");
  assert.deepEqual(order, ["slow-extension", "fast-extension", "subscribe"]);
  h.session.dispose();
});

test("agent_end carries willRetry only on the subscribe channel", async () => {
  const extensionSawFlag: boolean[] = [];
  const factory: ExtensionFactory = (pi) => {
    pi.on("agent_end", (event) => {
      extensionSawFlag.push("willRetry" in event);
    });
  };
  const h = await createHarness({ factories: [factory] });
  const flags: boolean[] = [];
  h.session.subscribe((event) => {
    if (event.type === "agent_end") flags.push(event.willRetry);
  });
  h.faux.setResponses([fauxAssistantMessage("hello")]);
  await h.session.prompt("hi");
  assert.deepEqual(extensionSawFlag, [false]);
  assert.deepEqual(flags, [false]);
  h.session.dispose();
});

test("message_update carries deltas and message_end the authoritative message", async () => {
  const h = await createHarness({ faux: { tokensPerSecond: 5000 } });
  let deltas = "";
  let starts = 0;
  h.session.subscribe((event) => {
    if (event.type === "message_update" && event.assistantMessageEvent.type === "text_delta") deltas += event.assistantMessageEvent.delta;
    if (event.type === "message_start") starts += 1;
  });
  h.faux.setResponses([fauxAssistantMessage("streamed text")]);
  await h.session.prompt("hi");
  assert.equal(deltas, "streamed text");
  // Three messages are announced: the leading system message, the user message and the assistant reply.
  assert.equal(starts, 3);
  h.session.dispose();
});

test("nested tool calls report parentToolCallId on subscribe events", async () => {
  const factory: ExtensionFactory = (pi) => {
    pi.registerTool({
      name: "outer",
      label: "Outer",
      description: "calls helper",
      parameters: Type.Object({}),
      execute: async (_id, _params, _signal, _onUpdate, ctx) => {
        await ctx.executeTool("helper", {});
        return { content: [{ type: "text", text: "done" }], details: {} };
      },
    });
    pi.registerTool({
      name: "helper",
      label: "Helper",
      description: "nested target",
      exposure: "codemode",
      parameters: Type.Object({}),
      execute: async () => ({ content: [{ type: "text", text: "helper" }], details: {} }),
    });
  };
  const h = await createHarness({ factories: [factory], tools: ["outer"] });
  const parents: Array<string | undefined> = [];
  h.session.subscribe((event) => {
    if (event.type === "tool_execution_start") parents.push(event.parentToolCallId);
  });
  h.faux.setResponses([fauxAssistantMessage([fauxToolCall("outer", {})]), fauxAssistantMessage("done")]);
  await h.session.prompt("go");
  assert.equal(parents.length, 2);
  assert.equal(parents[0], undefined);
  assert.ok(parents[1]);
  h.session.dispose();
});
