// Migration claims from 0.x that can be checked by running the real packages.
import assert from "node:assert/strict";
import { test } from "node:test";
import { Type } from "typebox";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai";
import { Agent, type AgentMessage } from "@earendil-works/pi-agent-core";
import { type ExtensionAPI, type ExtensionFactory, ModelRegistry } from "@earendil-works/pi-coding-agent";
import { createHarness } from "./kit.ts";

function textOf(message: object): string {
  const content = "content" in message ? message.content : undefined;
  return typeof content === "string" ? content : JSON.stringify(content);
}

// Scripts one reply that records the text of every message in the request, then answers `reply`.
function recordNextRequest(harness: Awaited<ReturnType<typeof createHarness>>, reply: string): string[] {
  const seen: string[] = [];
  harness.faux.setResponses([
    (context) => {
      seen.push(...context.messages.map(textOf));
      return fauxAssistantMessage(reply);
    },
  ]);
  return seen;
}

test("pi-ai's main entry no longer exports Type or getModel; pi-agent-core no longer exports a harness", async () => {
  const piAi = await import("@earendil-works/pi-ai");
  assert.equal("Type" in piAi, false);
  assert.equal("getModel" in piAi, false);
  assert.equal(typeof piAi.createModels, "function");

  const piAgentCore = await import("@earendil-works/pi-agent-core");
  assert.equal("AgentHarness" in piAgentCore, false);
  assert.equal(typeof piAgentCore.Agent, "function");
});

test("ModelRegistry is constructed from a ModelRuntime; it has no static create()", () => {
  assert.equal("create" in ModelRegistry, false);
  assert.equal(typeof ModelRegistry, "function");
});

test("assigning session.agent.state.messages does not change what the next request contains", async () => {
  const h = await createHarness();
  h.faux.setResponses([fauxAssistantMessage("first reply")]);
  await h.session.prompt("first question");

  const hijacked: AgentMessage = { role: "user", content: "hijacked history", timestamp: Date.now() };
  h.session.agent.state.messages = [hijacked];

  const seen = recordNextRequest(h, "second reply");
  await h.session.prompt("second question");
  assert.ok(seen.some((text) => text.includes("first question")), "original history is still sent");
  assert.ok(!seen.some((text) => text.includes("hijacked history")), "the assigned history is ignored");
});

test("tool arguments are validated as JSON Schema with coercion, not by TypeBox's own validator", async () => {
  const received: unknown[] = [];
  const coercing: ExtensionFactory = (pi) => {
    pi.registerTool({
      name: "coerce",
      label: "Coerce",
      description: "Receives arguments whose JSON types do not match the schema.",
      parameters: Type.Object({
        count: Type.Number(),
        enabled: Type.Boolean(),
        tags: Type.Array(Type.String()),
      }),
      execute: async (_toolCallId, params) => {
        received.push(params);
        return { content: [{ type: "text", text: "ok" }], details: {} };
      },
    });
  };
  const h = await createHarness({ factories: [coercing], tools: ["coerce"] });
  h.faux.setResponses([fauxAssistantMessage([fauxToolCall("coerce", { count: "7", enabled: "true", tags: "solo" })]), fauxAssistantMessage("done")]);
  await h.session.prompt("go");
  assert.deepEqual(received, [{ count: 7, enabled: true, tags: ["solo"] }]);
});

test("before_agent_start distinguishes user prompts from custom messages that trigger a turn", async () => {
  let api: ExtensionAPI | undefined;
  const kinds: string[] = [];
  const recording: ExtensionFactory = (pi) => {
    api = pi;
    pi.on("before_agent_start", (event) => {
      kinds.push(event.messageType);
    });
  };
  const h = await createHarness({ factories: [recording] });
  h.faux.setResponses([fauxAssistantMessage("answer to the prompt"), fauxAssistantMessage("answer to the custom message")]);

  await h.session.prompt("hello");
  assert.ok(api, "factory received the extension API");
  api.sendMessage({ customType: "kick", content: "do it now", display: true, details: {} }, { triggerTurn: true });
  await h.session.waitForIdle();

  assert.deepEqual(kinds, ["user", "custom"]);
});

test("appendContextEdit(id, null) drops a message from later requests without rewriting the stored history", async () => {
  const h = await createHarness();
  h.faux.setResponses([fauxAssistantMessage("first reply")]);
  await h.session.prompt("SECRET-QUESTION");

  const target = h.sessionManager.getEntries().find((entry) => entry.type === "message" && entry.message.role === "user");
  assert.ok(target && target.type === "message", "expected a stored user message");
  h.sessionManager.appendContextEdit(target.id, null);

  const seen = recordNextRequest(h, "second reply");
  await h.session.prompt("follow-up");
  assert.ok(!seen.some((text) => text.includes("SECRET-QUESTION")), "omitted message is not sent");
  assert.ok(seen.some((text) => text.includes("first reply")), "later messages are still sent");
  assert.ok(
    h.sessionManager.getEntries().some((entry) => entry.type === "message" && textOf(entry.message).includes("SECRET-QUESTION")),
    "the original entry is still stored",
  );
});

test("pi-agent-core stops after a turn whose finishTurn returns end, instead of the removed shouldStopAfterTurn option", async () => {
  const noop = {
    name: "noop",
    label: "Noop",
    description: "Does nothing.",
    parameters: Type.Object({}),
    execute: async () => ({ content: [{ type: "text" as const, text: "noop" }], details: {} }),
  };
  const run = async (finishTurn?: ConstructorParameters<typeof Agent>[0]["finishTurn"]) => {
    const faux = fauxProvider();
    faux.setResponses([fauxAssistantMessage([fauxToolCall("noop", {})]), fauxAssistantMessage("never requested when the run ended")]);
    const agent = new Agent({
      initialState: { systemPrompt: "You are a test assistant.", model: faux.getModel(), tools: [noop] },
      streamFn: faux.provider.streamSimple.bind(faux.provider),
      ...(finishTurn ? { finishTurn } : {}),
    });
    await agent.prompt("go");
    return faux.state.callCount;
  };

  assert.equal(await run(), 2, "without finishTurn the loop requests again after the tool result");
  assert.equal(await run(() => ({ action: "end" })), 1, "finishTurn ending the turn prevents the second request");
});

test("pi-agent-core calls finishTurn after a turn that ended in a model error or was aborted too", async () => {
  const seen: string[] = [];
  const finishTurn = (name: string): ConstructorParameters<typeof Agent>[0]["finishTurn"] => async (turn) => {
    seen.push(`${name}:${turn.message.stopReason}`);
    return { action: "end" };
  };
  let entered = () => undefined as void;
  const hanging = {
    name: "hang",
    label: "Hang",
    description: "Waits for its abort signal.",
    parameters: Type.Object({}),
    execute: async (_id: unknown, _params: unknown, signal?: AbortSignal) => {
      entered();
      await new Promise<void>((resolve) => {
        if (!signal) resolve();
        else signal.addEventListener("abort", () => resolve(), { once: true });
      });
      return { content: [{ type: "text" as const, text: "released" }], details: {} };
    },
  };

  const failing = fauxProvider();
  failing.setResponses([fauxAssistantMessage("", { stopReason: "error", errorMessage: "model down" })]);
  await new Agent({
    initialState: { systemPrompt: "You are a test assistant.", model: failing.getModel(), tools: [hanging] },
    streamFn: failing.provider.streamSimple.bind(failing.provider),
    finishTurn: finishTurn("error"),
  }).prompt("go");

  const aborting = fauxProvider();
  aborting.setResponses([fauxAssistantMessage([fauxToolCall("hang", {})])]);
  const agent = new Agent({
    initialState: { systemPrompt: "You are a test assistant.", model: aborting.getModel(), tools: [hanging] },
    streamFn: aborting.provider.streamSimple.bind(aborting.provider),
    finishTurn: finishTurn("aborted"),
  });
  const running = agent.prompt("go");
  await new Promise<void>((resolve) => {
    entered = resolve;
  });
  agent.abort();
  await running;

  // The abort landed while the tool ran, so the turn's own assistant message is a normal one: only the run is aborted.
  assert.deepEqual(seen, ["error:error", "aborted:stop"], "finishTurn runs after the failed turn and after the aborted one");
});
