// Coverage for references/sdk_doc/01-create-agent-session.md, 02-agent-session.md and 04-events.md:
// prompt()'s follow-up queueing, sendUserMessage's defaults, and sendCustomMessage's timing and entry types.
import assert from "node:assert/strict";
import { test } from "node:test";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import type { ExtensionFactory } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { createHarness } from "./kit.ts";

/** A tool that signals when it starts and stays in-flight until the test releases it. */
function gateTool(): { factory: ExtensionFactory; entered: Promise<void>; release: () => void } {
  let release!: () => void;
  let entered!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const enteredPromise = new Promise<void>((resolve) => {
    entered = resolve;
  });
  const factory: ExtensionFactory = (pi) => {
    pi.registerTool({
      name: "hold",
      label: "Hold",
      description: "Waits until the test releases it.",
      parameters: Type.Object({}),
      execute: async () => {
        entered();
        await gate;
        return { content: [{ type: "text", text: "released" }], details: {} };
      },
    });
  };
  return { factory, entered: enteredPromise, release };
}

function userTexts(context: {
  messages: Array<{ role: string; content: string | Array<{ type: string; text?: string }> }>;
}): string[] {
  return context.messages
    .filter((message) => message.role === "user")
    .map((message) =>
      typeof message.content === "string"
        ? message.content
        : message.content.map((part) => (part.type === "text" ? (part.text ?? "") : "")).join(""),
    );
}

test("prompt(text, { streamingBehavior: 'followUp' }) queues the text as a follow-up message during a run", async () => {
  const gate = gateTool();
  const h = await createHarness({ factories: [gate.factory], tools: ["hold"] });
  let users: string[] = [];
  h.faux.setResponses([
    fauxAssistantMessage([fauxToolCall("hold", {})]),
    fauxAssistantMessage("first answer"),
    (context) => {
      users = userTexts(context);
      return fauxAssistantMessage("after follow-up");
    },
  ]);
  const run = h.session.prompt("go");
  await gate.entered;
  await h.session.prompt("later", { streamingBehavior: "followUp" });
  assert.deepEqual([...h.session.getFollowUpMessages()], ["later"]);
  gate.release();
  await run;
  assert.ok(users.some((text) => text.includes("later")));
  h.session.dispose();
});

test("sendUserMessage without options starts a run without dispatching an extension command and resolves after the run", async () => {
  let commands = 0;
  const commandsFactory: ExtensionFactory = (pi) => {
    pi.registerCommand("doit", {
      description: "Runs only when prompt templates are expanded.",
      handler: async () => {
        commands += 1;
      },
    });
  };
  const h = await createHarness({ factories: [commandsFactory] });
  h.faux.setResponses([fauxAssistantMessage("plain answer")]);
  await h.session.sendUserMessage("/doit");
  assert.equal(commands, 0);
  assert.equal(h.faux.state.callCount, 1);
  assert.equal(h.session.getLastAssistantText(), "plain answer");
  h.session.dispose();
});

test("sendCustomMessage without triggerTurn while idle appends one custom_message entry and makes no model request", async () => {
  const h = await createHarness();
  await h.session.sendCustomMessage({ customType: "host.note", content: "note", display: false, details: {} });
  assert.equal(h.faux.state.callCount, 0);
  const entries = h.sessionManager.getEntries().filter((entry) => entry.type === "custom_message");
  assert.equal(entries.length, 1);
  assert.equal(entries[0]?.type === "custom_message" ? entries[0].customType : undefined, "host.note");
  h.session.dispose();
});

test("sendCustomMessage during a run with triggerTurn: false defers its custom_message entry until the turn ends", async () => {
  const gate = gateTool();
  const h = await createHarness({ factories: [gate.factory], tools: ["hold"] });
  h.faux.setResponses([fauxAssistantMessage([fauxToolCall("hold", {})]), fauxAssistantMessage("done")]);
  const run = h.session.prompt("go");
  await gate.entered;
  await h.session.sendCustomMessage(
    { customType: "host.mid", content: "mid-turn note", display: false, details: {} },
    { triggerTurn: false },
  );
  const during = h.sessionManager.getEntries().filter((entry) => entry.type === "custom_message" && entry.customType === "host.mid");
  assert.deepEqual(during, []);
  gate.release();
  await run;
  const after = h.sessionManager.getEntries().filter((entry) => entry.type === "custom_message" && entry.customType === "host.mid");
  assert.equal(after.length, 1);
  assert.equal(after[0]?.type, "custom_message");
  h.session.dispose();
});

test("sendCustomMessage with deliverAs 'steer' or 'followUp' during a run persists custom_message entries", async () => {
  const gate = gateTool();
  const h = await createHarness({ factories: [gate.factory], tools: ["hold"] });
  let seen = "";
  h.faux.setResponses([
    fauxAssistantMessage([fauxToolCall("hold", {})]),
    fauxAssistantMessage("after steer"),
    (context) => {
      seen = JSON.stringify(context.messages);
      return fauxAssistantMessage("after follow-up");
    },
  ]);
  const run = h.session.prompt("go");
  await gate.entered;
  await h.session.sendCustomMessage(
    { customType: "host.steer", content: "STEER NOTE", display: false, details: {} },
    { deliverAs: "steer" },
  );
  await h.session.sendCustomMessage(
    { customType: "host.follow", content: "FOLLOW NOTE", display: false, details: {} },
    { deliverAs: "followUp" },
  );
  gate.release();
  await run;
  const types = h.sessionManager.getEntries().flatMap((entry) => (entry.type === "custom_message" ? [entry.customType] : []));
  assert.ok(types.includes("host.steer"));
  assert.ok(types.includes("host.follow"));
  assert.equal(seen.includes("STEER NOTE"), true);
  assert.equal(seen.includes("FOLLOW NOTE"), true);
  h.session.dispose();
});

test("a prompt() called inside an agent_settled subscriber starts only after the settlement handler returns", async () => {
  const h = await createHarness();
  let callsDuringHandler = -1;
  let calls = 0;
  h.session.subscribe((event) => {
    if (event.type !== "agent_settled" || calls > 0) return;
    calls += 1;
    void h.session.prompt("second run");
    callsDuringHandler = h.faux.state.callCount;
  });
  h.faux.setResponses([fauxAssistantMessage("first reply"), fauxAssistantMessage("second reply")]);
  await h.session.prompt("first run");
  assert.equal(callsDuringHandler, 1);
  assert.equal(h.faux.state.callCount, 2);
  assert.equal(h.session.getLastAssistantText(), "second reply");
  h.session.dispose();
});

test("a prompt() started from an agent_settled subscriber resolves before the second run finishes", async () => {
  const gate = gateTool();
  const h = await createHarness({ factories: [gate.factory], tools: ["hold"] });
  let deferredResolved = false;
  let settledCount = 0;
  h.session.subscribe((event) => {
    if (event.type !== "agent_settled") return;
    settledCount += 1;
    if (settledCount > 1) return;
    const deferred = h.session.prompt("second run");
    void deferred.then(() => {
      deferredResolved = true;
    });
  });
  h.faux.setResponses([
    fauxAssistantMessage("first reply"),
    fauxAssistantMessage([fauxToolCall("hold", {})]),
    fauxAssistantMessage("second reply"),
  ]);
  const first = h.session.prompt("first run");
  await gate.entered;
  assert.equal(deferredResolved, true);
  assert.equal(settledCount, 1);
  gate.release();
  await first;
  assert.equal(settledCount, 2);
  assert.equal(h.session.getLastAssistantText(), "second reply");
  h.session.dispose();
});