// Hooks that shape requests: UI context, extension errors, prompt assembly, context rewriting.
import assert from "node:assert/strict";
import { test } from "node:test";
import { Type } from "typebox";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { ExtensionFactory, ExtensionUIContext } from "@earendil-works/pi-coding-agent";
import { captureNextRequest, createHarness } from "./kit.ts";

const ask: ExtensionFactory = (pi) => {
  pi.registerTool({
    name: "ask",
    label: "Ask",
    description: "Asks the UI for confirmation.",
    parameters: Type.Object({}),
    execute: async (_toolCallId, _params, _signal, _onUpdate, ctx) => ({
      content: [{ type: "text", text: `confirm=${await ctx.ui.confirm("Allow?", "Run ask?")} hasUI=${ctx.hasUI} mode=${ctx.mode}` }],
      details: {},
    }),
  });
};

test("without a bound UI, ctx.ui.confirm() resolves false and ctx.hasUI is false", async () => {
  const h = await createHarness({ factories: [ask], tools: ["ask"] });
  h.faux.setResponses([fauxAssistantMessage([fauxToolCall("ask", {})]), fauxAssistantMessage("done")]);
  await h.session.prompt("go");
  const result = h.session.messages.findLast((message) => message.role === "toolResult");
  assert.match(JSON.stringify(result?.content), /confirm=false hasUI=false mode=print/);
  h.session.dispose();
});

test("a host UI context passed to bindExtensions() receives the prompts", async () => {
  const titles: string[] = [];
  const uiContext: ExtensionUIContext = {
    select: async () => undefined,
    confirm: async (title) => {
      titles.push(title);
      return true;
    },
    input: async () => undefined,
    notify: () => {},
    onTerminalInput: () => () => {},
    setStatus: () => {},
    setWorkingMessage: () => {},
    setWorkingVisible: () => {},
    setWorkingIndicator: () => {},
    setHiddenThinkingLabel: () => {},
    setWidget: () => {},
    setFooter: () => {},
    setHeader: () => {},
    setTitle: () => {},
    custom: async () => undefined as never,
    pasteToEditor: () => {},
    setEditorText: () => {},
    getEditorText: () => "",
    editor: async () => undefined,
    addAutocompleteProvider: () => {},
    setEditorComponent: () => {},
    getEditorComponent: () => undefined,
    theme: {} as ExtensionUIContext["theme"],
    getAllThemes: () => [],
    getTheme: () => undefined,
    setTheme: () => ({ success: false, error: "not supported" }),
    getToolsExpanded: () => false,
    setToolsExpanded: () => {},
  };
  const h = await createHarness({ factories: [ask], tools: ["ask"], uiContext });
  h.faux.setResponses([fauxAssistantMessage([fauxToolCall("ask", {})]), fauxAssistantMessage("done")]);
  await h.session.prompt("go");
  const result = h.session.messages.findLast((message) => message.role === "toolResult");
  assert.deepEqual(titles, ["Allow?"]);
  assert.match(JSON.stringify(result?.content), /confirm=true hasUI=true/);
  h.session.dispose();
});

test("a custom prompt replaces the preamble and drops the default tools, rules and docs sections", async () => {
  const custom = createHarness({ systemPrompt: "You are Acme's support agent." });
  const builtin = createHarness({ systemPrompt: null });
  const [customRun, builtinRun] = await Promise.all([custom, builtin]);
  const customRequest = captureNextRequest(customRun);
  await customRun.session.prompt("go");
  const builtinRequest = captureNextRequest(builtinRun);
  await builtinRun.session.prompt("go");

  assert.equal(builtinRequest.system.includes("You are a coding assistant running inside pi"), true);
  for (const tag of ["<tools>", "<rules>", "<docs>", "<cwd>"]) assert.equal(builtinRequest.system.includes(tag), true, `builtin prompt should have ${tag}`);
  assert.equal(builtinRequest.system.includes("Pi documentation"), true);

  assert.equal(customRequest.system.startsWith("You are Acme's support agent."), true);
  for (const tag of ["<tools>", "<rules>", "<docs>"]) assert.equal(customRequest.system.includes(tag), false, `custom prompt should drop ${tag}`);
  assert.equal(customRequest.system.includes("<cwd>"), true, "cwd is still appended");
  customRun.session.dispose();
  builtinRun.session.dispose();
});

test("appendSystemPrompt lands in an addendum section and context files in project_context", async () => {
  const h = await createHarness({
    systemPrompt: "You are Acme's support agent.",
    appendSystemPrompt: ["Always answer in Chinese."],
    contextFiles: [{ path: "/virtual/AGENTS.md", content: "# Rules\n- Be brief" }],
  });
  const request = captureNextRequest(h);
  await h.session.prompt("go");
  assert.equal(request.system.includes("<addendum>\nAlways answer in Chinese.\n</addendum>"), true);
  assert.equal(request.system.includes('<project_instructions path="/virtual/AGENTS.md">'), true);
  assert.equal(request.system.includes("# Rules\n- Be brief"), true);
  h.session.dispose();
});

test("ctx.isIdle() is false while a run is being prepared, before agent_start", async () => {
  const seen: Array<{ at: string; idle: boolean }> = [];
  const watching: ExtensionFactory = (pi) => {
    pi.on("before_agent_start", (_event, ctx) => {
      seen.push({ at: "before_agent_start", idle: ctx.isIdle() });
    });
    pi.on("agent_start", (_event, ctx) => {
      seen.push({ at: "agent_start", idle: ctx.isIdle() });
    });
    pi.on("session_start", (_event, ctx) => {
      seen.push({ at: "session_start", idle: ctx.isIdle() });
    });
  };
  const h = await createHarness({ factories: [watching] });
  await h.session.prompt("go");
  assert.deepEqual(seen, [
    { at: "session_start", idle: true },
    { at: "before_agent_start", idle: false },
    { at: "agent_start", idle: false },
  ]);
  h.session.dispose();
});

test("a before_agent_start handler returning systemPrompt replaces the whole prompt for that run", async () => {
  const idleAtStart: boolean[] = [];
  const force: ExtensionFactory = (pi) => {
    pi.on("before_agent_start", (event, ctx) => {
      // The session already counts as busy while the run is being prepared.
      idleAtStart.push(ctx.isIdle());
      if (event.messageType !== "user") return undefined;
      return { systemPrompt: `FORCED for: ${event.prompt}` };
    });
  };
  const h = await createHarness({ factories: [force] });
  const request = captureNextRequest(h);
  await h.session.prompt("go");
  assert.equal(request.system, "FORCED for: go");
  assert.deepEqual(idleAtStart, [false]);
  h.session.dispose();
});

test("a context handler can rewrite the messages sent to the model without touching the transcript", async () => {
  const rewrite: ExtensionFactory = (pi) => {
    pi.on("context", (event) => {
      const hidden: AgentMessage = { role: "user", content: "injected by the host", timestamp: Date.now() };
      return { messages: [...event.messages, hidden] };
    });
  };
  const h = await createHarness({ factories: [rewrite] });
  const request = captureNextRequest(h);
  await h.session.prompt("go");
  assert.deepEqual(request.roles.slice(-2), ["user", "user"]);
  assert.equal(h.session.messages.some((message) => message.role === "user" && JSON.stringify(message.content).includes("injected by the host")), false);
  h.session.dispose();
});

test("an input handler can transform or swallow a prompt before the agent sees it", async () => {
  const transform: ExtensionFactory = (pi) => {
    pi.on("input", (event) => {
      if (event.text === "drop me") return { action: "handled" };
      return { action: "transform", text: event.text.toUpperCase() };
    });
  };
  const h = await createHarness({ factories: [transform] });
  const request = captureNextRequest(h);
  await h.session.prompt("go");
  assert.equal(request.roles.includes("user"), true);
  // Prompts are stored as text content blocks, not as a bare string.
  assert.deepEqual(h.session.messages.find((message) => message.role === "user")?.content, [{ type: "text", text: "GO" }]);

  const before = h.session.messages.length;
  await h.session.prompt("drop me");
  assert.equal(h.session.messages.length, before);
  h.session.dispose();
});
