import assert from "node:assert/strict";
import test from "node:test";
import { fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai";
import { Agent } from "@earendil-works/pi-agent-core";

function createAgent() {
  const faux = fauxProvider();
  faux.setResponses([fauxAssistantMessage("hello")]);
  const agent = new Agent({
    initialState: { systemPrompt: "You are a test assistant.", model: faux.getModel() },
    streamFn: faux.provider.streamSimple.bind(faux.provider),
  });
  const events: string[] = [];
  agent.subscribe((event) => {
    events.push(event.type);
  });
  return { agent, events };
}

// Collapses runs of the same event type, so streaming does not make the count of updates significant.
function skeleton(events: string[]): string[] {
  return events.filter((type, index) => index === 0 || events[index - 1] !== type);
}

test("pi-agent-core Agent runs on the faux provider with no session, settings or resource loader", async () => {
  const { agent, events } = createAgent();
  await agent.prompt("hi");
  assert.deepEqual(skeleton(events), [
    "agent_start",
    "turn_start",
    "message_start",
    "message_end",
    "message_start",
    "message_update",
    "message_end",
    "turn_end",
    "agent_end",
  ]);
});

test("pi-agent-core Agent never emits agent_settled; that event belongs to AgentSession", async () => {
  const { agent, events } = createAgent();
  await agent.prompt("hi");
  assert.ok(!events.includes("agent_settled"));
});

test("pi-agent-core awaits listener promises, unlike AgentSession.subscribe", async () => {
  const { agent } = createAgent();
  let release = () => {};
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const order: string[] = [];
  agent.subscribe(async (event) => {
    if (event.type !== "agent_end") return;
    order.push("listener started");
    await gate;
    order.push("listener finished");
  });
  const run = agent.prompt("hi").then(() => {
    order.push("prompt resolved");
  });
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.deepEqual(order, ["listener started"]);
  release();
  await run;
  assert.deepEqual(order, ["listener started", "listener finished", "prompt resolved"]);
});

test("pi-agent-core keeps the transcript in agent.state.messages; there is no separate session store", async () => {
  const { agent } = createAgent();
  await agent.prompt("hi");
  assert.deepEqual(agent.state.messages.map((message) => message.role), ["system", "user", "assistant"]);
  assert.equal(agent.state.systemPrompt, "You are a test assistant.");
});
