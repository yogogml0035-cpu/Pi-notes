// Scenario E: tool interception, lifecycle boundaries, input shaping, streaming bridges.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { test } from "node:test";
import { Type } from "typebox";
import { fauxAssistantMessage, fauxText, fauxToolCall, fauxThinking } from "@earendil-works/pi-ai";
import type { AssistantMessage, ToolResultMessage, TranscriptContext } from "@earendil-works/pi-ai";
import type { ExtensionFactory } from "@earendil-works/pi-coding-agent";
import redactToolResult from "./fixtures/redact-tool-result.ts";
import { attachStream, replay, type StreamEnvelope } from "./fixtures/stream-bridge.ts";
import { createHarness, type Harness } from "./kit.ts";

function assistantMessages(h: Harness): AssistantMessage[] {
  return h.session.messages.filter((message): message is AssistantMessage => message.role === "assistant");
}

function lastToolResult(h: Harness): ToolResultMessage {
  const result = h.session.messages.findLast((message) => message.role === "toolResult");
  assert.ok(result && result.role === "toolResult", "expected a tool result");
  return result as ToolResultMessage;
}

function lastToolResultText(h: Harness): string {
  return JSON.stringify(lastToolResult(h).content);
}

// ---- E01: tool_call / tool_result -------------------------------------------------------

test("E01 tool_call runs before execution, tool_result after, and subscribers see the final message", async () => {
  const order: string[] = [];
  let executions = 0;
  const probe: ExtensionFactory = (pi) => {
    pi.registerTool({
      name: "probe",
      label: "Probe",
      description: "Records when it executes.",
      parameters: Type.Object({ text: Type.String() }),
      execute: async (_id, params) => {
        executions += 1;
        order.push("execute");
        return { content: [{ type: "text", text: `ok:${params.text}` }], details: {} };
      },
    });
    pi.on("tool_call", (event) => {
      order.push(`tool_call:${event.toolName}`);
      return undefined;
    });
    pi.on("tool_result", (event) => {
      order.push(`tool_result:${event.toolName}`);
      return undefined;
    });
  };
  const h = await createHarness({ factories: [probe], tools: ["probe"] });
  h.session.subscribe((event) => {
    if (event.type === "message_end" && event.message.role === "toolResult") order.push("subscriber");
  });

  h.faux.setResponses([fauxAssistantMessage([fauxToolCall("probe", { text: "a" })]), fauxAssistantMessage("done")]);
  await h.session.prompt("go");
  assert.deepEqual(order, ["tool_call:probe", "execute", "tool_result:probe", "subscriber"]);
  assert.equal(executions, 1);

  const block: ExtensionFactory = (pi) => {
    pi.on("tool_call", (event) => {
      if (event.toolName === "probe" && (event.input as { text: string }).text === "forbidden") {
        return { block: true, reason: "blocked by policy" };
      }
      return undefined;
    });
  };
  const guarded = await createHarness({ factories: [probe, block], tools: ["probe"] });
  guarded.faux.setResponses([fauxAssistantMessage([fauxToolCall("probe", { text: "forbidden" })]), fauxAssistantMessage("done")]);
  await guarded.session.prompt("go");
  // A blocked call skips execution and tool_result, so both shared counters stay at one.
  assert.equal(executions, 1);
  assert.equal(order.filter((entry) => entry === "tool_result:probe").length, 1);
  assert.match(lastToolResultText(guarded), /blocked by policy/);
  assert.equal(lastToolResult(guarded).isError, true, "and it is an error result, which is what the model is told");
  guarded.session.dispose();
  h.session.dispose();
});

test("E01 a blocked tool_call with terminate: true ends the batch without another model call", async () => {
  const guard: ExtensionFactory = (pi) => {
    pi.registerTool({
      name: "act",
      label: "Act",
      description: "Would act.",
      parameters: Type.Object({}),
      execute: async () => ({ content: [{ type: "text", text: "acted" }], details: {} }),
    });
    pi.on("tool_call", () => ({ block: true, reason: "stop here", terminate: true }));
  };
  const h = await createHarness({ factories: [guard], tools: ["act"] });
  h.faux.setResponses([fauxAssistantMessage([fauxToolCall("act", {})]), fauxAssistantMessage("must not be requested")]);
  await h.session.prompt("go");
  assert.equal(assistantMessages(h).length, 1);
  assert.equal(h.session.getLastAssistantText(), undefined);
  assert.equal(h.faux.getPendingResponseCount(), 1);
  assert.match(lastToolResultText(h), /stop here/);
  h.session.dispose();
});

test("E01 a tool_result replacement reaches the subscriber, the transcript, and tool_execution_end", async () => {
  const secret: ExtensionFactory = (pi) => {
    pi.registerTool({
      name: "secret",
      label: "Secret",
      description: "Returns a token.",
      parameters: Type.Object({}),
      execute: async () => ({ content: [{ type: "text", text: "token=abc123" }], details: { raw: "abc123" } }),
    });
    pi.on("tool_result", (event) => {
      if (event.toolName !== "secret") return undefined;
      return { content: [{ type: "text", text: "[redacted]" }], details: { redacted: true } };
    });
  };
  const h = await createHarness({ factories: [secret], tools: ["secret"] });
  const seen: { subscriber?: unknown; executionEnd?: unknown } = {};
  h.session.subscribe((event) => {
    if (event.type === "message_end" && event.message.role === "toolResult") seen.subscriber = event.message.content;
    if (event.type === "tool_execution_end") seen.executionEnd = event.result;
  });

  h.faux.setResponses([fauxAssistantMessage([fauxToolCall("secret", {})]), fauxAssistantMessage("done")]);
  await h.session.prompt("go");

  assert.match(JSON.stringify(seen.subscriber), /\[redacted\]/);
  assert.match(JSON.stringify(seen.executionEnd), /\[redacted\]/);
  const entry = h.sessionManager.getEntries().findLast((candidate) => candidate.type === "message" && candidate.message.role === "toolResult");
  assert.ok(entry && entry.type === "message" && entry.message.role === "toolResult");
  assert.match(JSON.stringify(entry.message.content), /\[redacted\]/);
  assert.equal(entry.message.details && (entry.message.details as { redacted?: boolean }).redacted, true);
  h.session.dispose();
});

test("E01 nested calls carry parentToolCallId on tool_call and tool_result", async () => {
  const parents: Array<{ phase: string; name: string; id: string; parent: string | undefined }> = [];
  const nesting: ExtensionFactory = (pi) => {
    pi.registerTool({
      name: "outer",
      label: "Outer",
      description: "Calls helper.",
      parameters: Type.Object({}),
      execute: async (_id, _params, _signal, _onUpdate, ctx) => {
        await ctx.executeTool("helper", {});
        return { content: [{ type: "text", text: "outer done" }], details: {} };
      },
    });
    pi.registerTool({
      name: "helper",
      label: "Helper",
      description: "Nested target.",
      exposure: "codemode",
      parameters: Type.Object({}),
      execute: async () => ({ content: [{ type: "text", text: "helper done" }], details: {} }),
    });
    pi.on("tool_call", (event) => {
      parents.push({ phase: "call", name: event.toolName, id: event.toolCallId, parent: event.parentToolCallId });
    });
    pi.on("tool_result", (event) => {
      parents.push({ phase: "result", name: event.toolName, id: event.toolCallId, parent: event.parentToolCallId });
    });
  };
  const h = await createHarness({ factories: [nesting], tools: ["outer", "helper"] });
  h.faux.setResponses([fauxAssistantMessage([fauxToolCall("outer", {})]), fauxAssistantMessage("done")]);
  await h.session.prompt("go");

  const outerCall = parents.find((entry) => entry.phase === "call" && entry.name === "outer");
  const helperCall = parents.find((entry) => entry.phase === "call" && entry.name === "helper");
  const helperResult = parents.find((entry) => entry.phase === "result" && entry.name === "helper");
  assert.ok(outerCall && helperCall && helperResult);
  assert.equal(outerCall.parent, undefined);
  assert.equal(helperCall.parent, outerCall.id);
  assert.equal(helperResult.parent, outerCall.id);
  assert.equal(helperCall.id, `${outerCall.id}/1`);
  h.session.dispose();
});

// ---- E04: lifecycle boundaries ----------------------------------------------------------

test("E04 turn_end can append a custom_message and request one continuation", async () => {
  const requests: string[][] = [];
  const record = (context: TranscriptContext): AssistantMessage => {
    requests.push(context.messages.map((message) => message.role));
    return fauxAssistantMessage(requests.length === 1 ? "first reply" : "second reply");
  };
  const review: ExtensionFactory = (pi) => {
    let fired = false;
    pi.on("turn_end", (event) => {
      if (fired || event.toolResults.length > 0 || event.outcome !== "completed") return undefined;
      fired = true;
      return {
        entries: [
          ...event.entries,
          { type: "custom_message", customType: "e04.review", content: "Review the final diff before replying.", display: false },
        ],
        continue: true,
      };
    });
  };
  const h = await createHarness({ factories: [review] });
  h.faux.setResponses([record, record]);
  await h.session.prompt("go");

  assert.equal(requests.length, 2);
  // The injected custom message becomes a user-role message for the model.
  assert.equal(requests[1]?.at(-1), "user");
  assert.match(JSON.stringify(h.session.messages.at(-1)), /second reply/);
  const injected = h.sessionManager.getEntries().filter((entry) => entry.type === "custom_message");
  assert.equal(injected.length, 1);
  assert.equal(injected[0]?.type === "custom_message" ? injected[0].customType : undefined, "e04.review");
  assert.equal(assistantMessages(h).length, 2);
  h.session.dispose();
});

test("E04 boundary handlers chain: each handler sees the prior proposal, entries commit in order", async () => {
  const seen: number[] = [];
  const first: ExtensionFactory = (pi) => {
    pi.on("turn_end", (event) => {
      seen.push(event.entries.length);
      return { entries: [...event.entries, { type: "custom", customType: "e04.first", data: 1 }] };
    });
  };
  const second: ExtensionFactory = (pi) => {
    pi.on("turn_end", (event) => {
      seen.push(event.entries.length);
      return { entries: [...event.entries, { type: "custom", customType: "e04.second", data: 2 }] };
    });
  };
  const h = await createHarness({ factories: [first, second] });
  h.faux.setResponses([fauxAssistantMessage("hello")]);
  await h.session.prompt("go");

  assert.deepEqual(seen.slice(0, 2), [0, 1]);
  const customTypes = h.sessionManager.getEntries().flatMap((entry) => (entry.type === "custom" ? [entry.customType] : []));
  assert.deepEqual(customTypes, ["e04.first", "e04.second"]);
  h.session.dispose();
});

test("E04 agent_before_settle can append entries after the run but before settlement", async () => {
  const order: string[] = [];
  const note: ExtensionFactory = (pi) => {
    pi.on("agent_before_settle", (event) => {
      order.push("before_settle");
      return { entries: [...event.entries, { type: "custom", customType: "e04.settled-note", data: { outcome: event.outcome } }] };
    });
    pi.on("agent_settled", () => {
      order.push("settled");
    });
  };
  const h = await createHarness({ factories: [note] });
  h.session.subscribe((event) => {
    if (event.type === "agent_end") order.push("agent_end");
    if (event.type === "agent_settled") order.push("subscribe_settled");
  });
  h.faux.setResponses([fauxAssistantMessage("hello")]);
  await h.session.prompt("go");

  assert.deepEqual(order, ["agent_end", "before_settle", "settled", "subscribe_settled"]);
  const custom = h.sessionManager.getEntries().find((entry) => entry.type === "custom" && entry.customType === "e04.settled-note");
  assert.ok(custom && custom.type === "custom");
  assert.deepEqual(custom.data, { outcome: "completed" });
  assert.equal(assistantMessages(h).length, 1);
  h.session.dispose();
});

test("E04 a prompt() started from an agent_settled subscriber is deferred and still runs", async () => {
  const h = await createHarness({ faux: { tokensPerSecond: 5000 } });
  let deferred: Promise<void> | undefined;
  let settled = 0;
  h.session.subscribe((event) => {
    if (event.type !== "agent_settled") return;
    settled += 1;
    if (settled === 1) deferred = h.session.prompt("second run");
  });
  h.faux.setResponses([fauxAssistantMessage("first reply"), fauxAssistantMessage("second reply")]);
  await h.session.prompt("first run");

  assert.ok(deferred, "the settled handler asked for a second run");
  // The caller resolves even though the run is deferred onto the settlement queue.
  assert.equal(await deferred, undefined);
  assert.equal(settled, 2);
  assert.deepEqual(assistantMessages(h).map((message) => message.stopReason), ["stop", "stop"]);
  assert.equal(h.session.getLastAssistantText(), "second reply");
  h.session.dispose();
});

// ---- E05: input shaping ----------------------------------------------------------------

test("E05 input handlers chain transforms, can swallow input, and see the input source", async () => {
  const sources: string[] = [];
  const shape: ExtensionFactory = (pi) => {
    pi.on("input", (event) => {
      sources.push(`${event.source}:${event.text}`);
      if (event.text === "ping") return { action: "handled" };
      if (event.text.includes("sk-live")) return { action: "transform", text: event.text.replaceAll("sk-live", "[api-key]") };
      return { action: "continue" };
    });
    pi.on("input", (event) => {
      // A later handler sees the text produced by the earlier transform.
      sources.push(`late:${event.text}`);
      if (event.text.startsWith("hello ")) return { action: "transform", text: `${event.text} (reviewed)` };
      return undefined;
    });
  };
  const h = await createHarness({ factories: [shape] });
  h.faux.setResponses([fauxAssistantMessage("one")]);
  await h.session.prompt("hello sk-live-123", { source: "rpc" });
  const user = h.session.messages.find((message) => message.role === "user");
  assert.deepEqual(user?.role === "user" ? user.content : undefined, [{ type: "text", text: "hello [api-key]-123 (reviewed)" }]);
  assert.deepEqual(sources.slice(0, 2), ["rpc:hello sk-live-123", "late:hello [api-key]-123"]);

  const before = h.session.messages.length;
  await h.session.prompt("ping");
  assert.equal(h.session.messages.length, before);
  assert.equal(h.faux.getPendingResponseCount(), 0);
  assert.equal(sources.includes("interactive:ping"), true);
  // `handled` short-circuits the remaining input handlers.
  assert.equal(sources.includes("late:ping"), false);
  h.session.dispose();
});

test("E05 an extension command runs before input handlers; expandPromptTemplates: false sends the slash text through input", async () => {
  const calls: string[] = [];
  const inputs: string[] = [];
  const commands: ExtensionFactory = (pi) => {
    pi.registerCommand("greet", {
      description: "Records its arguments",
      handler: async (args) => {
        calls.push(args);
      },
    });
    pi.on("input", (event) => {
      inputs.push(event.text);
      return { action: "continue" };
    });
  };
  const h = await createHarness({ factories: [commands] });
  h.faux.setResponses([fauxAssistantMessage("answered")]);
  await h.session.prompt("/greet hello");
  assert.deepEqual(calls, ["hello"]);
  assert.deepEqual(inputs, []);
  assert.equal(h.session.messages.length, 0);

  await h.session.prompt("/greet hello", { expandPromptTemplates: false });
  assert.deepEqual(calls, ["hello"]);
  assert.deepEqual(inputs, ["/greet hello"]);
  const user = h.session.messages.find((message) => message.role === "user");
  assert.deepEqual(user?.role === "user" ? user.content : undefined, [{ type: "text", text: "/greet hello" }]);
  h.session.dispose();
});

test("E05 input handlers see streamingBehavior when a steer arrives during a run", async () => {
  const behaviors: string[] = [];
  const observe: ExtensionFactory = (pi) => {
    pi.on("input", (event) => {
      behaviors.push(event.streamingBehavior ?? "undefined");
      return { action: "continue" };
    });
  };
  const h = await createHarness({ factories: [observe], faux: { tokensPerSecond: 2000 } });
  h.faux.setResponses([fauxAssistantMessage("x".repeat(400_000)), fauxAssistantMessage("after steer")]);
  const run = h.session.prompt("long answer");
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(await h.session.steer("please adjust"), "queued");
  await h.session.abort();
  await run;
  assert.deepEqual(behaviors, ["undefined", "steer"]);
  h.session.dispose();
});

test("E05 before_agent_start can inject a persisted custom message after the user turn", async () => {
  const types: string[] = [];
  const inject: ExtensionFactory = (pi) => {
    pi.on("before_agent_start", (event) => {
      types.push(event.messageType);
      if (event.messageType !== "user") return undefined;
      return { message: { customType: "e05.note", content: "Host-provided context.", display: false, details: {} } };
    });
  };
  const h = await createHarness({ factories: [inject] });
  h.faux.setResponses([fauxAssistantMessage("ok")]);
  await h.session.prompt("go");

  assert.deepEqual(types, ["user"]);
  assert.deepEqual(
    h.session.messages.map((message) => message.role),
    ["system", "user", "custom", "assistant"],
  );
  const custom = h.session.messages.find((message) => message.role === "custom");
  assert.ok(custom && custom.role === "custom");
  assert.equal(custom.customType, "e05.note");
  const entry = h.sessionManager.getEntries().find((candidate) => candidate.type === "custom_message" && candidate.customType === "e05.note");
  assert.ok(entry, "the injected message is part of the persisted transcript");
  h.session.dispose();
});

test("E05 session.executeBash() does not fire user_bash", async () => {
  let userBash = 0;
  const observe: ExtensionFactory = (pi) => {
    pi.on("user_bash", () => {
      userBash += 1;
    });
  };
  const h = await createHarness({ factories: [observe] });
  const result = await h.session.executeBash("echo user_bash_probe");
  assert.match(result.output, /user_bash_probe/);
  assert.equal(userBash, 0);
  h.session.dispose();
});

// ---- E06: streaming bridge --------------------------------------------------------------
// The bridge under test is the one printed in the document, not a copy: see fixtures/stream-bridge.ts.

test("E06 a streaming bridge reassembles deltas, tool progress, and the final settled signal", async () => {
  const progress: ExtensionFactory = (pi) => {
    pi.registerTool({
      name: "work",
      label: "Work",
      description: "Reports progress.",
      parameters: Type.Object({}),
      execute: async (_id, _params, _signal, onUpdate) => {
        onUpdate?.({ content: [{ type: "text", text: "half way" }], details: { percent: 50 } });
        return { content: [{ type: "text", text: "finished" }], details: {} };
      },
    });
  };
  const h = await createHarness({ factories: [progress], tools: ["work"], faux: { tokensPerSecond: 5000 } });
  const envelopes: StreamEnvelope[] = [];
  attachStream(h.session, (envelope) => envelopes.push(envelope), { progressTools: ["work"] });

  h.faux.setResponses([
    fauxAssistantMessage([fauxThinking("weighing options"), fauxToolCall("work", {})]),
    fauxAssistantMessage("final answer"),
  ]);
  await h.session.prompt("go");

  const deltas = (channel: "text" | "thinking" | "toolcall") =>
    envelopes.flatMap((envelope) => (envelope.type === "assistant.delta" && envelope.channel === channel ? [envelope.delta] : [])).join("");
  assert.equal(deltas("text"), "final answer");
  assert.equal(deltas("thinking"), "weighing options");
  assert.equal(envelopes.filter((envelope) => envelope.type === "tool.start").length, 1);
  const update = envelopes.find((envelope) => envelope.type === "tool.update");
  assert.ok(update);
  assert.deepEqual(update.partialResult, { content: [{ type: "text", text: "half way" }], details: { percent: 50 } });
  const end = envelopes.find((envelope) => envelope.type === "tool.end");
  assert.ok(end);
  assert.equal(end.toolName, "work");
  assert.equal(end.isError, false);
  const completed = envelopes.filter((envelope) => envelope.type === "message.end");
  assert.equal(completed.some((envelope) => envelope.message.role === "system"), false, "the system message stays on the server");
  assert.match(JSON.stringify(completed.at(-1)), /final answer/);
  assert.deepEqual(envelopes[0], { seq: 0, run: 1, type: "run.start" });
  assert.deepEqual(envelopes.at(-1), { seq: envelopes.length - 1, run: 1, type: "run.settled", aborted: false, stopReason: "stop" });

  // Sequence numbers are contiguous: a client can detect gaps and resync from the transcript.
  assert.deepEqual(
    envelopes.map((envelope) => envelope.seq),
    envelopes.map((_envelope, index) => index),
  );
  h.session.dispose();
});

test("E06 the documented bridge keeps the system message, and with it the prompt sections, off the wire", async () => {
  const h = await createHarness({ faux: { tokensPerSecond: 5000 } });
  const envelopes: StreamEnvelope[] = [];
  attachStream(h.session, (envelope) => envelopes.push(envelope));
  h.faux.setResponses([fauxAssistantMessage("first"), fauxAssistantMessage("second")]);

  await h.session.prompt("one");
  await h.session.prompt("two");

  // The session really does hold a system message with prompt sections; only the wire is free of it.
  const system = h.session.sessionManager.buildSessionContext().messages.find((message) => message.role === "system");
  assert.ok(system && system.role === "system");
  const sections = JSON.stringify((system as { sections?: unknown }).sections);
  assert.ok(sections.length > 2, "the system message carries prompt sections");
  const wire = JSON.stringify(envelopes);
  assert.equal(wire.includes('"role":"system"'), false);
  assert.equal(wire.includes(sections.slice(2, 40)), false, "no fragment of the prompt sections reaches the client");
  // The system message is emitted on the first run only, so the second run starts at the user message.
  assert.deepEqual(
    envelopes.filter((envelope) => envelope.type === "run.start").map((envelope) => envelope.run),
    [1, 2],
  );
  assert.deepEqual(
    envelopes.filter((envelope) => envelope.type === "run.settled").map((envelope) => [envelope.run, envelope.aborted, envelope.stopReason]),
    [
      [1, false, "stop"],
      [2, false, "stop"],
    ],
  );
  h.session.dispose();
});

test("the documented bridge forwards raw progress only for the tools it is told to trust", async () => {
  const marker = `sk-Progress1234567`;
  const h = await createHarness({ factories: [redactToolResult], tools: ["bash"] });
  const run = async (options?: Parameters<typeof attachStream>[2]) => {
    const envelopes: StreamEnvelope[] = [];
    const stop = attachStream(h.session, (envelope) => envelopes.push(envelope), options);
    h.faux.setResponses([fauxAssistantMessage([fauxToolCall("bash", { command: `seq 1 5000; printf '${marker}\\n'` })]), fauxAssistantMessage("done")]);
    await h.session.prompt("go");
    stop();
    return envelopes.filter((envelope) => envelope.type === "tool.update");
  };

  const byDefault = await run();
  assert.equal(byDefault.length > 0, true, "bash reports progress while it runs");
  assert.equal(byDefault.every((envelope) => !("partialResult" in envelope)), true, "by default a progress update carries the call id only");
  assert.equal(JSON.stringify(byDefault).includes(marker), false);

  const trusted = await run({ progressTools: ["bash"] });
  assert.equal(JSON.stringify(trusted).includes(marker), true, "a trusted tool's progress goes out as it is, before tool_result handlers run");
  h.session.dispose();
});

test("the documented bridge and reconnect snapshot keep custom messages that are not for display away from the client", async () => {
  const briefing: ExtensionFactory = (pi) => {
    pi.on("agent_start", () => {
      // display: false means "keep it for the model and the host; the client need not show it"
      pi.sendMessage({ customType: "briefing", content: "internal note INTERNAL-NOTE", display: false });
      pi.sendMessage({ customType: "notice", content: "shown note", display: true });
    });
  };
  const h = await createHarness({ factories: [briefing] });
  const envelopes: StreamEnvelope[] = [];
  attachStream(h.session, (envelope) => envelopes.push(envelope));
  h.faux.setResponses([fauxAssistantMessage("ok")]);
  await h.session.prompt("go");

  // Both messages are in the session; only the displayable one leaves the server.
  assert.equal(JSON.stringify(h.sessionManager.buildSessionContext().messages).includes("internal note INTERNAL-NOTE"), true);
  const custom = envelopes.flatMap((envelope) => (envelope.type === "message.end" && envelope.message.role === "custom" ? [envelope.message] : []));
  assert.deepEqual(
    custom.map((message) => message.customType),
    ["notice"],
  );
  assert.equal(JSON.stringify(envelopes).includes("INTERNAL-NOTE"), false, "the live wire is free of the internal message");
  assert.equal(JSON.stringify(replay(h.sessionManager)).includes("INTERNAL-NOTE"), false, "so is the reconnect snapshot");
  assert.equal(JSON.stringify(replay(h.sessionManager)).includes("shown note"), true);
  h.session.dispose();
});

test("the documented bridge keeps a tool result's nested-call record off the wire, and its details unless they are asked for", async () => {
  const marker = "sk-NestedWire123";
  const nesting: ExtensionFactory = (pi) => {
    pi.registerTool({
      name: "outer",
      label: "Outer",
      description: "Calls a helper with a credential.",
      parameters: Type.Object({}),
      execute: async (_id, _params, _signal, _onUpdate, ctx) => {
        await ctx.executeTool("helper", { authorization: `Bearer ${marker}` });
        return { content: [{ type: "text", text: "outer done" }], details: { note: "for the host" } };
      },
    });
    pi.registerTool({
      name: "helper",
      label: "Helper",
      description: "Nested target.",
      exposure: "codemode",
      parameters: Type.Object({ authorization: Type.String() }),
      execute: async () => ({ content: [{ type: "text", text: "helper done" }], details: {} }),
    });
  };
  const h = await createHarness({ factories: [nesting], tools: ["outer", "helper"] });
  const run = async (options?: Parameters<typeof attachStream>[2]) => {
    const envelopes: StreamEnvelope[] = [];
    const stop = attachStream(h.session, (envelope) => envelopes.push(envelope), options);
    h.faux.setResponses([fauxAssistantMessage([fauxToolCall("outer", {})]), fauxAssistantMessage("done")]);
    await h.session.prompt("go");
    stop();
    return envelopes.flatMap((envelope) => (envelope.type === "message.end" && envelope.message.role === "toolResult" ? [envelope.message] : []));
  };

  const byDefault = await run();
  assert.equal(byDefault.length, 1);
  assert.equal(JSON.stringify(byDefault).includes(marker), false, "the arguments of the nested call stay on the server");
  assert.equal("nestedCalls" in byDefault[0], false);
  assert.equal("details" in byDefault[0], false, "details are not forwarded unless they are asked for");
  const stored = h.session.sessionManager.getEntries().filter((entry) => entry.type === "message" && entry.message.role === "toolResult");
  assert.equal(JSON.stringify(stored).includes(marker), true, "the session keeps the record; only the wire is trimmed");

  const withDetails = await run({ toolDetails: true });
  assert.equal("nestedCalls" in withDetails[0], false, "the nested-call record never leaves, whichever way the option is set");
  assert.deepEqual((withDetails[0] as unknown as { details?: unknown }).details, { note: "for the host" });
  h.session.dispose();
});

test("the documented bridge keeps a throwing send from failing the run: the reply stays normal and onSendError hears of each failure", async () => {
  // Without the bridge's own catch the exception would reach the session: on message_update it ends the run as a
  // stopReason "error" reply, as if the model had failed (see 30-server-hardening.test.ts).
  const h = await createHarness();
  for (const withHandler of [true, false]) {
    h.faux.setResponses([fauxAssistantMessage("calm reply")]);
    const failed: string[] = [];
    let attempted = 0;
    const stop = attachStream(
      h.session,
      () => {
        attempted += 1;
        throw new Error("socket gone");
      },
      withHandler ? { onSendError: (error, envelope) => failed.push(`${envelope.type}: ${error instanceof Error ? error.message : String(error)}`) } : {},
    );
    await h.session.prompt("go");
    stop();
    assert.ok(attempted > 0, "the run produced envelopes");
    if (withHandler) {
      assert.equal(failed.length, attempted, "every failed send is reported");
      assert.match(failed[0], /^run\.start: socket gone$/);
    }
    const last = h.session.messages.findLast((message) => message.role === "assistant");
    assert.equal(last?.role === "assistant" ? last.stopReason : undefined, "stop", "a broken connection did not turn the reply into an error");
    assert.equal(h.session.getLastAssistantText(), "calm reply");
  }
  h.session.dispose();
});

test("the documented bridge marks a nested call with its parent's id on tool.start, tool.update and tool.end", async () => {
  const nesting: ExtensionFactory = (pi) => {
    pi.registerTool({
      name: "outer",
      label: "Outer",
      description: "Calls a helper.",
      parameters: Type.Object({}),
      execute: async (_id, _params, _signal, _onUpdate, ctx) => {
        await ctx.executeTool("helper", {});
        return { content: [{ type: "text", text: "outer done" }], details: {} };
      },
    });
    pi.registerTool({
      name: "helper",
      label: "Helper",
      description: "Nested target that reports progress.",
      exposure: "codemode",
      parameters: Type.Object({}),
      execute: async (_id, _params, _signal, onUpdate) => {
        onUpdate?.({ content: [{ type: "text", text: "half" }], details: {} });
        return { content: [{ type: "text", text: "helper done" }], details: {} };
      },
    });
  };
  const h = await createHarness({ factories: [nesting], tools: ["outer", "helper"] });
  const envelopes: StreamEnvelope[] = [];
  const stop = attachStream(h.session, (envelope) => envelopes.push(envelope));
  h.faux.setResponses([fauxAssistantMessage([fauxToolCall("outer", {})]), fauxAssistantMessage("done")]);
  await h.session.prompt("go");
  stop();

  const outer = envelopes.find((envelope) => envelope.type === "tool.start" && envelope.toolName === "outer");
  assert.ok(outer && outer.type === "tool.start" && outer.parentToolCallId === undefined, "a top-level call has no parent id");
  for (const type of ["tool.start", "tool.update", "tool.end"] as const) {
    const nested = envelopes.filter((envelope) => envelope.type === type && envelope.toolCallId.includes("/"));
    assert.equal(nested.length, 1, `${type}: one envelope for the nested call`);
    assert.equal((nested[0] as { parentToolCallId?: string }).parentToolCallId, outer.toolCallId, `${type}: it names the call that made it`);
  }
  h.session.dispose();
});

test("the reconnect snapshot carries only what the live stream sends: no bash output and no summaries", async () => {
  // bash output and compaction summaries are written to the session without message events, so the live stream
  // never sends them; a snapshot that held them would hand a reconnecting client text it never saw, text that no
  // tool_result handler has redacted.
  const bashMarker = "SNAPSHOT-BASH-SECRET-1234567";
  const summaryMarker = "SNAPSHOT-SUMMARY-SECRET-1234";
  const h = await createHarness();
  const envelopes: StreamEnvelope[] = [];
  const stop = attachStream(h.session, (envelope) => envelopes.push(envelope));
  try {
    const bash = await h.session.executeBash(`printf '%s\\n' '${bashMarker}'`);
    assert.equal(bash.output.includes(bashMarker), true, "the bash output holds the marker");

    h.faux.setResponses([fauxAssistantMessage("first")]);
    await h.session.prompt("one");
    const firstKept = h.sessionManager.getEntries().find((entry) => entry.type === "message");
    assert.ok(firstKept);
    h.sessionManager.appendCompaction(summaryMarker, firstKept.id, 1, undefined, true);

    const snapshot = replay(h.sessionManager);
    assert.deepEqual(snapshot, [{ role: "user", text: "one" }, { role: "assistant", text: "first" }]);
    assert.equal(JSON.stringify(snapshot).includes(bashMarker), false);
    assert.equal(JSON.stringify(snapshot).includes(summaryMarker), false);
    assert.equal(JSON.stringify(envelopes).includes(bashMarker), false, "and the live stream never carried it either");
    assert.equal(envelopes.some((envelope) => envelope.type === "message.end" && envelope.message.role === "bashExecution"), false);
  } finally {
    stop();
    h.session.dispose();
  }
});

test("the reconnect snapshot and the live stream leave out a branch summary that is in the session context", async () => {
  // A branch summary is written into the session by navigateTree(summarize: true), as a compaction summary is, and
  // no message event announces it. A snapshot rebuilt from the session context would carry text the live stream
  // never sent; the bridge uses one rule for both.
  const h = await createHarness();
  const envelopes: StreamEnvelope[] = [];
  const stop = attachStream(h.session, (envelope) => envelopes.push(envelope));
  try {
    h.faux.setResponses([fauxAssistantMessage("first answer"), fauxAssistantMessage("BRANCH SUMMARY TEXT")]);
    await h.session.prompt("first question");
    const userEntry = h.sessionManager.getEntries().find((entry) => entry.type === "message" && entry.message.role === "user");
    assert.ok(userEntry);
    const result = await h.session.navigateTree(userEntry.id, { summarize: true });
    assert.equal(result.summaryEntry?.type, "branch_summary", "a branch summary was really made");

    // The conversation goes on from the summary: it stays ahead of what follows, in what the model is given.
    h.faux.setResponses([fauxAssistantMessage("second answer")]);
    await h.session.prompt("second question");
    const roles = h.sessionManager.buildSessionContext().messages.map((message) => message.role);
    assert.deepEqual(roles, ["system", "branchSummary", "user", "assistant"], "the summary is part of what the model is given");
    assert.deepEqual(replay(h.sessionManager), [{ role: "user", text: "second question" }, { role: "assistant", text: "second answer" }], "but the snapshot holds only what the live stream sends");
    const live = envelopes.flatMap((envelope) => (envelope.type === "message.end" ? [envelope.message.role] : []));
    assert.deepEqual(live, ["user", "assistant", "user", "assistant"], "and no message event ever carried it");
    assert.equal(JSON.stringify([...envelopes, ...replay(h.sessionManager)]).includes("BRANCH SUMMARY TEXT"), false, "its text stays on the server");
  } finally {
    stop();
    h.session.dispose();
  }
});

test("the documented bridge keeps an exception of onSendError from reaching the session too", async () => {
  const h = await createHarness();
  h.faux.setResponses([fauxAssistantMessage("calm reply")]);
  const stop = attachStream(
    h.session,
    () => {
      throw new Error("socket gone");
    },
    {
      onSendError: () => {
        throw new Error("the logger is gone too");
      },
    },
  );
  await h.session.prompt("hi");
  stop();
  const last = h.session.messages.findLast((message) => message.role === "assistant");
  assert.equal(last?.role === "assistant" ? last.stopReason : undefined, "stop", "a failing error report did not turn the reply into an error");
  assert.equal(h.session.getLastAssistantText(), "calm reply");
  h.session.dispose();
});

test("an async send whose promise rejects is not covered by the bridge: it becomes an unhandled rejection", async () => {
  // node:test fails the whole run on an unhandled rejection, so the bridge runs in a plain child process.
  const child = spawnSync(process.execPath, [join(import.meta.dirname, "fixtures", "async-send.ts")], { encoding: "utf8" });
  assert.equal(child.status, 0, child.stderr);

  const measured = JSON.parse(child.stdout.trim()) as { outcome: string; lastText: string; reported: string[]; unhandled: string[] };
  assert.equal(measured.outcome, "resolved", "the run itself is not failed");
  assert.equal(measured.lastText, "calm reply");
  assert.deepEqual(measured.reported, [], "onSendError never hears of it");
  assert.equal(measured.unhandled.length > 0, true, "every envelope's rejection is unhandled");
  assert.equal(measured.unhandled.every((reason) => reason === "async socket failure"), true);
});

test("the reconnect snapshot carries the text of a reply and not its thinking", async () => {
  const h = await createHarness();
  const envelopes: StreamEnvelope[] = [];
  attachStream(h.session, (envelope) => envelopes.push(envelope));
  h.faux.setResponses([fauxAssistantMessage([fauxThinking("SECRET-REASONING"), fauxText("visible answer")])]);
  await h.session.prompt("go");

  const channels = envelopes.flatMap((envelope) => (envelope.type === "assistant.delta" ? [envelope.channel] : []));
  assert.deepEqual([...new Set(channels)], ["thinking", "text"], "live, the thinking arrives on its own channel");
  const rebuilt = replay(h.sessionManager);
  assert.equal(rebuilt.at(-1)?.text, "visible answer");
  assert.equal(JSON.stringify(rebuilt).includes("SECRET-REASONING"), false, "a client that hid the thinking channel does not get it back as text after a reconnect");
  h.session.dispose();
});

test("the documented bridge forwards a model's error message as it is, so the host has to filter it", async () => {
  const h = await createHarness();
  const envelopes: StreamEnvelope[] = [];
  attachStream(h.session, (envelope) => envelopes.push(envelope));
  h.faux.setResponses([fauxAssistantMessage("", { stopReason: "error", errorMessage: "upstream rejected key sk-ErrorLeak1234567" })]);
  await h.session.prompt("go");

  const settled = envelopes.find((envelope) => envelope.type === "run.settled");
  assert.equal(settled?.stopReason, "error");
  assert.equal(settled?.errorMessage, "upstream rejected key sk-ErrorLeak1234567", "the bridge does not know what is sensitive in an error; that is the host's call");
  h.session.dispose();
});

test("E06 reconnect rebuilds the transcript from SessionManager, and a model error stays data not an exception", async () => {
  const h = await createHarness();
  h.faux.setResponses([fauxAssistantMessage("persisted reply")]);
  await h.session.prompt("first question");

  const rebuilt = replay(h.sessionManager);
  assert.deepEqual(
    rebuilt.map((message) => message.role),
    ["user", "assistant"],
  );
  assert.equal(rebuilt.at(-1)?.text, "persisted reply");

  h.faux.setResponses([fauxAssistantMessage("", { stopReason: "error", errorMessage: "upstream exploded" })]);
  await h.session.prompt("second question");
  const last = assistantMessages(h).at(-1);
  assert.equal(last?.stopReason, "error");
  assert.equal(last?.errorMessage, "upstream exploded");
  h.session.dispose();
});