// Session lifecycle and prompting: creation defaults, extension binding, run events, errors, queueing.
import assert from "node:assert/strict";
import { test } from "node:test";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { createAgentSession, type ExtensionFactory, SessionManager } from "@earendil-works/pi-coding-agent";
import type { ExtensionError } from "@earendil-works/pi-coding-agent";
import { createHarness } from "./kit.ts";

const echo: ExtensionFactory = (pi) => {
  pi.registerTool({
    name: "echo",
    label: "Echo",
    description: "Echoes its input.",
    parameters: { type: "object", properties: { text: { type: "string" } }, required: ["text"] } as never,
    execute: async (_id, params) => ({ content: [{ type: "text", text: (params as { text: string }).text }], details: {} }),
  });
};

test("default tools are read/bash/edit/write when no tools option is given", async () => {
  const h = await createHarness();
  assert.deepEqual([...h.session.getActiveToolNames()].sort(), ["bash", "edit", "read", "write"]);
  h.session.dispose();
});

test("an empty tools list exposes no tools, not even ones an extension registers", async () => {
  const h = await createHarness({ factories: [echo], tools: [] });
  assert.deepEqual(h.session.getActiveToolNames(), []);
  h.faux.setResponses([fauxAssistantMessage([fauxToolCall("echo", { text: "hi" })]), fauxAssistantMessage("done")]);
  await h.session.prompt("go");
  const results = h.session.messages.filter((message) => message.role === "toolResult");
  assert.match(JSON.stringify(results.at(-1)?.content), /not found/);
  h.session.dispose();
});

test("the requested thinking level defaults to medium and is clamped to what the model supports", async () => {
  // The default faux model has reasoning: false, so "medium" is clamped to "off".
  const plain = await createHarness();
  assert.equal(plain.session.thinkingLevel, "off");
  plain.session.dispose();

  const reasoning = await createHarness({ faux: { models: [{ id: "faux-reasoning", reasoning: true }] } });
  assert.equal(reasoning.session.thinkingLevel, "medium");
  reasoning.session.dispose();

  const { session } = await createAgentSession({
    cwd: reasoning.agentDir,
    agentDir: reasoning.agentDir,
    modelRuntime: reasoning.modelRuntime,
    model: reasoning.faux.getModel(),
    thinkingLevel: "high",
    resourceLoader: reasoning.resourceLoader,
    tools: [],
    sessionManager: SessionManager.inMemory(reasoning.agentDir),
    settingsManager: reasoning.settingsManager,
  });
  assert.equal(session.thinkingLevel, "high");
  session.dispose();
});

test("without any usable model the session still starts on an 'unknown' placeholder and prompt() rejects", async () => {
  const h = await createHarness();
  const { session, modelFallbackMessage } = await createAgentSession({
    cwd: h.agentDir,
    agentDir: h.agentDir,
    modelRuntime: h.modelRuntime,
    resourceLoader: h.resourceLoader,
    tools: [],
    sessionManager: SessionManager.inMemory(h.agentDir),
    settingsManager: h.settingsManager,
  });
  // The faux provider reports no configured auth, so it is never picked automatically.
  // The message is written for CLI users (it suggests /login); hosts surface their own guidance.
  assert.match(modelFallbackMessage ?? "", /No models available/);
  assert.equal(session.model?.provider, "unknown");
  assert.equal(session.model?.id, "unknown");
  await assert.rejects(session.prompt("hi"));
  session.dispose();
  h.session.dispose();
});

test("session_start only fires after bindExtensions()", async () => {
  const started: string[] = [];
  const factory: ExtensionFactory = (pi) => {
    pi.on("session_start", (event) => {
      started.push(event.reason);
    });
  };
  const unbound = await createHarness({ factories: [factory], bind: false });
  assert.deepEqual(started, []);
  await unbound.session.bindExtensions({ mode: "print" });
  assert.deepEqual(started, ["startup"]);
  unbound.session.dispose();

  const bound = await createHarness({ factories: [factory] });
  assert.deepEqual(started, ["startup", "startup"]);
  bound.session.dispose();
});

test("dispose() does not emit session_shutdown; emitting it before dispose does", async () => {
  const shutdowns: string[] = [];
  const factory: ExtensionFactory = (pi) => {
    pi.on("session_shutdown", (event) => {
      shutdowns.push(event.reason);
    });
  };
  const h = await createHarness({ factories: [factory] });
  h.session.dispose();
  await new Promise((resolve) => setTimeout(resolve, 5));
  assert.deepEqual(shutdowns, []);

  const h2 = await createHarness({ factories: [factory] });
  await h2.session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
  h2.session.dispose();
  assert.deepEqual(shutdowns, ["quit"]);
});

test("a run with one tool call emits the documented event sequence and ends with agent_settled", async () => {
  const h = await createHarness({ factories: [echo] });
  h.faux.setResponses([fauxAssistantMessage([fauxToolCall("echo", { text: "hi" })]), fauxAssistantMessage("done")]);
  await h.session.prompt("go");
  assert.equal(h.session.isIdle, true);
  assert.equal(h.session.getLastAssistantText(), "done");
  assert.equal(h.events.at(-1), "agent_settled");
  const order = [
    "agent_start",
    "turn_start",
    // assistant message with the tool call
    "message_end",
    "tool_execution_start",
    "tool_execution_end",
    // the tool result is a message of its own
    "message_end",
    "turn_end",
    "turn_start",
    // final assistant message
    "message_end",
    "turn_end",
    "agent_end",
    "agent_settled",
  ];
  const compact: string[] = [];
  for (const type of h.events) if (compact.at(-1) !== type && type !== "message_update" && type !== "message_start") compact.push(type);
  assert.deepEqual(compact, order);
  h.session.dispose();
});

test("a model error resolves prompt() normally and is reported on the last assistant message", async () => {
  const h = await createHarness();
  h.faux.setResponses([fauxAssistantMessage("", { stopReason: "error", errorMessage: "boom" })]);
  await h.session.prompt("go");
  const last = h.session.messages.findLast((message) => message.role === "assistant");
  assert.equal(last?.role, "assistant");
  if (last?.role === "assistant") {
    assert.equal(last.stopReason, "error");
    assert.equal(last.errorMessage, "boom");
  }
  h.session.dispose();
});

test("prompt() during a run requires streamingBehavior; steer() and followUp() queue instead", async () => {
  const h = await createHarness({ faux: { tokensPerSecond: 2000 } });
  const settled: boolean[] = [];
  h.session.subscribe((event) => {
    if (event.type === "agent_settled") settled.push(event.aborted);
  });
  h.faux.setResponses([fauxAssistantMessage("x".repeat(400_000)), fauxAssistantMessage("second")]);
  const run = h.session.prompt("go");
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(h.session.isStreaming, true);
  await assert.rejects(h.session.prompt("again"), /streaming|steer|followUp/i);
  assert.equal(await h.session.steer("steer this"), "queued");
  assert.equal(await h.session.followUp("later"), "queued");
  assert.equal(h.session.pendingMessageCount, 2);
  await h.session.abort();
  await run;
  assert.equal(settled.at(-1), true);
  h.session.dispose();
});

test("a tool_call handler that throws blocks the call and its message reaches the model", async () => {
  const factory: ExtensionFactory = (pi) => {
    pi.on("tool_call", () => {
      throw new Error("policy check exploded");
    });
  };
  const h = await createHarness({ factories: [echo, factory], tools: ["echo"] });
  h.faux.setResponses([fauxAssistantMessage([fauxToolCall("echo", { text: "hi" })]), fauxAssistantMessage("done")]);
  await h.session.prompt("go");
  const results = h.session.messages.filter((message) => message.role === "toolResult");
  assert.equal(results.length, 1);
  if (results[0]?.role === "toolResult") {
    assert.equal(results[0].isError, true);
    assert.match(JSON.stringify(results[0].content), /policy check exploded/);
  }
  h.session.dispose();
});

test("extension errors are dropped without an onError listener and delivered with one", async () => {
  const factory: ExtensionFactory = (pi) => {
    pi.on("agent_start", () => {
      throw new Error("handler failed");
    });
  };
  const errors: ExtensionError[] = [];
  const h = await createHarness({ factories: [factory], errors });
  h.faux.setResponses([fauxAssistantMessage("done")]);
  await h.session.prompt("go");
  assert.equal(errors.length, 1);
  h.session.dispose();
});
