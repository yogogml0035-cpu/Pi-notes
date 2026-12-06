// H03 faux provider, H06 multi-agent sessions, H08 codemode / tool_search / MCP built-in extensions.
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { Type } from "typebox";
import {
  fauxAssistantMessage,
  fauxProvider,
  fauxText,
  fauxThinking,
  fauxToolCall,
  getCurrentSystemPrompt,
  getCurrentTools,
} from "@earendil-works/pi-ai";
import type { AssistantMessage, Model } from "@earendil-works/pi-ai";
import type { Api } from "@earendil-works/pi-ai";
import {
  createAgentSession,
  createCodemodeExtension,
  createMcpExtension,
  createToolSearchExtension,
  DefaultResourceLoader,
  type ExtensionFactory,
  ModelRuntime,
  SessionManager,
  SettingsManager,
} from "@earendil-works/pi-coding-agent";
import { createHarness } from "./kit.ts";

// ---------------------------------------------------------------------------
// H03 · faux provider
// ---------------------------------------------------------------------------

test("fauxProvider exposes a deterministic model and a response queue that the runtime drives", async () => {
  const faux = fauxProvider({ provider: "faux-a", api: "faux-a-api" });
  const model = faux.getModel();
  assert.equal(model.provider, "faux-a");
  assert.equal(model.id, "faux-1");
  assert.equal(faux.getModel("missing"), undefined);
  assert.equal(faux.getModel("faux-1")?.id, "faux-1");
  assert.equal(faux.getPendingResponseCount(), 0);

  faux.appendResponses([fauxAssistantMessage("one")]);
  assert.equal(faux.getPendingResponseCount(), 1);
  faux.setResponses([fauxAssistantMessage("two"), fauxAssistantMessage("three")]);
  assert.equal(faux.getPendingResponseCount(), 2);

  const agentDir = mkdtempSync(join(tmpdir(), "dg-h2-faux-"));
  const runtime = await ModelRuntime.create({ authPath: join(agentDir, "auth.json"), modelsPath: null });
  runtime.registerNativeProvider(faux.provider);
  const settingsManager = SettingsManager.inMemory({}, { projectTrusted: false });
  const resourceLoader = new DefaultResourceLoader({
    cwd: agentDir,
    agentDir,
    settingsManager,
    noExtensions: true,
    noSkills: true,
    noPromptTemplates: true,
    noThemes: true,
    noContextFiles: true,
    systemPromptOverride: () => "You are a test assistant.",
  });
  await resourceLoader.reload();
  const { session } = await createAgentSession({
    cwd: agentDir,
    agentDir,
    modelRuntime: runtime,
    model,
    resourceLoader,
    tools: [],
    sessionManager: SessionManager.inMemory(agentDir),
    settingsManager,
  });
  await session.bindExtensions({ mode: "print" });
  await session.prompt("hi");
  // setResponses replaced the queue; the first queued reply answers the only request.
  assert.equal(session.getLastAssistantText(), "two");
  assert.equal(faux.getPendingResponseCount(), 1);
  assert.equal(faux.state.callCount, 1);
  session.dispose();
});

test("the faux model has no configured auth, so getAvailable() is empty and a model must be passed", async () => {
  const agentDir = mkdtempSync(join(tmpdir(), "dg-h2-faux-"));
  const runtime = await ModelRuntime.create({ authPath: join(agentDir, "auth.json"), modelsPath: null });
  const faux = fauxProvider();
  runtime.registerNativeProvider(faux.provider);
  assert.equal(runtime.hasConfiguredAuth("faux"), false);
  assert.deepEqual(await runtime.getAvailable(), []);
  assert.deepEqual(runtime.getAvailableSnapshot(), []);
  // Register once more explicitly: availability does not depend on it, but the catalog does.
  assert.equal(runtime.getModel("faux", "faux-1")?.id, "faux-1");
  runtime.unregisterProvider("faux");
  assert.equal(runtime.getModel("faux", "faux-1"), undefined);
});

test("a faux response function sees the transcript context, current prompt and declared tools", async () => {
  const request = { system: "", tools: [] as string[], roles: [] as string[] };
  const h = await createHarness({
    systemPrompt: "You are the request inspector.",
    factories: [
      (pi) => {
        pi.registerTool({
          name: "inspect_me",
          label: "Inspect",
          description: "A tool declared so the transcript carries a tool set.",
          parameters: Type.Object({}),
          execute: async () => ({ content: [{ type: "text", text: "ok" }], details: {} }),
        });
      },
    ],
    tools: ["inspect_me"],
  });
  h.faux.setResponses([
    (context) => {
      request.system = getCurrentSystemPrompt(context.messages);
      request.tools = getCurrentTools(context.messages).map((tool) => tool.name);
      request.roles = context.messages.map((message) => message.role);
      return fauxAssistantMessage("inspected");
    },
  ]);
  await h.session.prompt("look");
  assert.match(request.system, /You are the request inspector/);
  assert.deepEqual(request.tools, ["inspect_me"]);
  assert.deepEqual(request.roles, ["system", "user"]);
  h.session.dispose();
});

test("faux content helpers build the blocks the agent loop consumes", () => {
  assert.deepEqual(fauxText("hello"), { type: "text", text: "hello" });
  assert.deepEqual(fauxThinking("pondering"), { type: "thinking", thinking: "pondering" });
  const call = fauxToolCall("demo", { text: "x" }, { id: "call-1" });
  assert.equal(call.type, "toolCall");
  assert.equal(call.id, "call-1");
  assert.equal(call.name, "demo");
  assert.deepEqual(call.arguments, { text: "x" });

  const message = fauxAssistantMessage([fauxThinking("t"), fauxText("answer"), fauxToolCall("demo", {})]);
  assert.equal(message.role, "assistant");
  assert.deepEqual(message.content.map((block) => block.type), ["thinking", "text", "toolCall"]);
  assert.equal(message.stopReason, "stop");
  assert.equal(message.usage.cost.total, 0);
});

test("an exhausted faux queue yields a model error message instead of throwing", async () => {
  const h = await createHarness();
  h.faux.setResponses([fauxAssistantMessage("first")]);
  await h.session.prompt("one");
  await h.session.prompt("two");
  const last = h.session.messages.findLast((message) => message.role === "assistant") as AssistantMessage;
  assert.equal(last.stopReason, "error");
  assert.match(last.errorMessage ?? "", /No more faux responses queued/);
  h.session.dispose();
});

test("the faux provider reports zero cost even though it estimates token usage", async () => {
  const h = await createHarness();
  h.faux.setResponses([fauxAssistantMessage("a reply with countable tokens")]);
  await h.session.prompt("hi");
  const last = h.session.messages.findLast((message) => message.role === "assistant") as AssistantMessage;
  assert.equal(last.usage.cost.total, 0);
  assert.ok(last.usage.totalTokens >= 0);
  h.session.dispose();
});

test("tokensPerSecond and tokenSize control how the reply is chunked into stream deltas", async () => {
  const h = await createHarness({ faux: { tokensPerSecond: 5000, tokenSize: { min: 1, max: 1 } } });
  let deltas = 0;
  let text = "";
  h.session.subscribe((event) => {
    if (event.type === "message_update" && event.assistantMessageEvent.type === "text_delta") {
      deltas += 1;
      text += event.assistantMessageEvent.delta;
    }
  });
  h.faux.setResponses([fauxAssistantMessage("chunked reply for the stream")]);
  await h.session.prompt("hi");
  assert.ok(deltas > 1, `expected several deltas, got ${deltas}`);
  assert.equal(text, "chunked reply for the stream");
  h.session.dispose();
});

// ---------------------------------------------------------------------------
// H06 · multiple sessions and child agents
// ---------------------------------------------------------------------------

interface DirectSessionOptions {
  runtime: ModelRuntime;
  model: Model<Api>;
  agentDir: string;
  factories?: ExtensionFactory[];
  tools?: string[];
  systemPrompt?: string;
}

async function directSession(options: DirectSessionOptions) {
  const settingsManager = SettingsManager.inMemory({}, { projectTrusted: false });
  const resourceLoader = new DefaultResourceLoader({
    cwd: options.agentDir,
    agentDir: options.agentDir,
    settingsManager,
    noExtensions: true,
    noSkills: true,
    noPromptTemplates: true,
    noThemes: true,
    noContextFiles: true,
    systemPromptOverride: () => options.systemPrompt ?? "You are a test assistant.",
    extensionFactories: options.factories ?? [],
  });
  await resourceLoader.reload();
  const { session } = await createAgentSession({
    cwd: options.agentDir,
    agentDir: options.agentDir,
    modelRuntime: options.runtime,
    model: options.model,
    resourceLoader,
    ...(options.tools ? { tools: options.tools } : {}),
    sessionManager: SessionManager.inMemory(options.agentDir),
    settingsManager,
  });
  await session.bindExtensions({ mode: "print" });
  return session;
}

test("two AgentSessions share one ModelRuntime and keep separate histories", async () => {
  const agentDir = mkdtempSync(join(tmpdir(), "dg-h2-multi-"));
  const runtime = await ModelRuntime.create({ authPath: join(agentDir, "auth.json"), modelsPath: null });
  const fauxA = fauxProvider({ provider: "faux-a", api: "faux-a-api" });
  const fauxB = fauxProvider({ provider: "faux-b", api: "faux-b-api" });
  runtime.registerNativeProvider(fauxA.provider);
  runtime.registerNativeProvider(fauxB.provider);
  assert.deepEqual(runtime.getRegisteredProviderIds(), ["faux-a", "faux-b"]);

  const sessionA = await directSession({ runtime, model: fauxA.getModel(), agentDir });
  const sessionB = await directSession({ runtime, model: fauxB.getModel(), agentDir });
  fauxA.setResponses([fauxAssistantMessage("answer A")]);
  fauxB.setResponses([fauxAssistantMessage("answer B")]);
  await Promise.all([sessionA.prompt("question A"), sessionB.prompt("question B")]);

  assert.equal(sessionA.getLastAssistantText(), "answer A");
  assert.equal(sessionB.getLastAssistantText(), "answer B");
  assert.equal(sessionA.messages.some((message) => JSON.stringify(message).includes("question B")), false);
  assert.equal(sessionB.messages.some((message) => JSON.stringify(message).includes("question A")), false);
  assert.notEqual(sessionA.sessionId, sessionB.sessionId);
  sessionA.dispose();
  sessionB.dispose();
});

test("a tool spawns a child AgentSession, awaits it, and returns its text to the parent", async () => {
  const agentDir = mkdtempSync(join(tmpdir(), "dg-h2-child-"));
  const runtime = await ModelRuntime.create({ authPath: join(agentDir, "auth.json"), modelsPath: null });
  const parentFaux = fauxProvider({ provider: "faux-parent", api: "faux-parent-api" });
  const childFaux = fauxProvider({ provider: "faux-child", api: "faux-child-api" });
  runtime.registerNativeProvider(parentFaux.provider);
  runtime.registerNativeProvider(childFaux.provider);
  childFaux.setResponses([fauxAssistantMessage("child says hello")]);

  const idleDuringTool: boolean[] = [];
  const subagent: ExtensionFactory = (pi) => {
    pi.registerTool({
      name: "delegate",
      label: "Delegate",
      description: "Runs a child session and returns its final text.",
      parameters: Type.Object({ task: Type.String() }),
      execute: async (_toolCallId, params, signal, _onUpdate, ctx) => {
        idleDuringTool.push(ctx.isIdle());
        const child = await directSession({
          runtime,
          model: childFaux.getModel(),
          agentDir,
          systemPrompt: "You are a child agent. Answer in one line.",
          tools: [],
        });
        try {
          await child.prompt(params.task);
          return { content: [{ type: "text", text: `child: ${child.getLastAssistantText()}` }], details: {} };
        } finally {
          await child.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
          child.dispose();
        }
      },
    });
  };

  const parent = await directSession({ runtime, model: parentFaux.getModel(), agentDir, factories: [subagent], tools: ["delegate"] });
  parentFaux.setResponses([
    fauxAssistantMessage([fauxToolCall("delegate", { task: "say hello" })]),
    fauxAssistantMessage("parent done"),
  ]);
  await parent.prompt("delegate it");
  const result = parent.messages.findLast((message) => message.role === "toolResult");
  assert.match(JSON.stringify(result?.content), /child: child says hello/);
  assert.deepEqual(idleDuringTool, [false]);
  assert.equal(parent.getLastAssistantText(), "parent done");
  parent.dispose();
});

test("abort reaches the tool's signal; a child session is aborted by the tool, not by the parent", async () => {
  const agentDir = mkdtempSync(join(tmpdir(), "dg-h2-abort-"));
  const runtime = await ModelRuntime.create({ authPath: join(agentDir, "auth.json"), modelsPath: null });
  const parentFaux = fauxProvider({ provider: "faux-parent-abort", api: "faux-parent-abort-api" });
  const childFaux = fauxProvider({ provider: "faux-child-abort", api: "faux-child-abort-api", tokensPerSecond: 20 });
  runtime.registerNativeProvider(parentFaux.provider);
  runtime.registerNativeProvider(childFaux.provider);
  childFaux.setResponses([fauxAssistantMessage("x".repeat(200_000))]);

  const observations: string[] = [];
  const subagent: ExtensionFactory = (pi) => {
    pi.registerTool({
      name: "delegate_slow",
      label: "Delegate Slow",
      description: "Starts a slow child and aborts it when the parent is aborted.",
      parameters: Type.Object({}),
      execute: async (_toolCallId, _params, signal) => {
        const child = await directSession({
          runtime,
          model: childFaux.getModel(),
          agentDir,
          tools: [],
        });
        const relay = () => {
          observations.push(`relay:${signal?.aborted}`);
          child.abort().catch(() => {});
        };
        signal?.addEventListener("abort", relay, { once: true });
        const run = child.prompt("long task");
        await new Promise((resolve) => setTimeout(resolve, 40));
        await run;
        const last = child.messages.findLast((message) => message.role === "assistant") as AssistantMessage | undefined;
        observations.push(`childStop:${last?.stopReason}`);
        await child.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
        child.dispose();
        return { content: [{ type: "text", text: `aborted:${signal?.aborted}` }], details: {} };
      },
    });
  };

  const parent = await directSession({ runtime, model: parentFaux.getModel(), agentDir, factories: [subagent], tools: ["delegate_slow"] });
  parentFaux.setResponses([fauxAssistantMessage([fauxToolCall("delegate_slow", {})]), fauxAssistantMessage("done")]);
  const run = parent.prompt("go");
  await new Promise((resolve) => setTimeout(resolve, 30));
  await parent.abort();
  await run;
  const result = parent.messages.findLast((message) => message.role === "toolResult");
  assert.match(JSON.stringify(result?.content), /aborted:true/);
  assert.ok(observations.includes("relay:true"));
  assert.ok(observations.includes("childStop:aborted"), `observations: ${observations.join(",")}`);
  parent.dispose();
});

// ---------------------------------------------------------------------------
// H08 · built-in extensions: codemode, tool_search, MCP
// ---------------------------------------------------------------------------

test("createCodemodeExtension runs a script that calls another tool and returns its output", async () => {
  const demo: ExtensionFactory = (pi) => {
    pi.registerTool({
      name: "demo",
      label: "Demo",
      description: "Returns a prefixed string.",
      parameters: Type.Object({ text: Type.String() }),
      execute: async (_toolCallId, params) => ({ content: [{ type: "text", text: `demo:${params.text}` }], details: {} }),
    });
  };
  const h = await createHarness({ factories: [demo, createCodemodeExtension({ mode: "on" })], tools: ["demo", "codemode"] });
  assert.deepEqual(h.session.getActiveToolNames().sort(), ["codemode", "demo"]);
  h.faux.setResponses([
    fauxAssistantMessage([fauxToolCall("codemode", { code: 'return tools.demo({ text: "hi" })' })]),
    fauxAssistantMessage("done"),
  ]);
  await h.session.prompt("use codemode");
  const result = h.session.messages.findLast((message) => message.role === "toolResult");
  const text = JSON.stringify(result?.content);
  assert.match(text, /Script completed/);
  assert.match(text, /demo:hi/);
  h.session.dispose();
});

test("createToolSearchExtension finds a deferred tool, activates it, and the model can then call it", async () => {
  const deferred: ExtensionFactory = (pi) => {
    pi.registerTool({
      name: "billing_lookup",
      label: "Billing Lookup",
      description: "Look up a customer's billing status by account id.",
      exposure: "deferred",
      parameters: Type.Object({ account: Type.String() }),
      execute: async (_toolCallId, params) => ({ content: [{ type: "text", text: `billing:${params.account}` }], details: {} }),
    });
  };
  // No allowlist: every extension tool is registered, but deferred and codemode tools are not active.
  const h = await createHarness({ factories: [deferred, createToolSearchExtension()] });
  h.session.setActiveToolsByName(["tool_search"]);
  h.faux.setResponses([
    fauxAssistantMessage([fauxToolCall("tool_search", { query: "billing status account" })]),
    fauxAssistantMessage("searching"),
  ]);
  await h.session.prompt("find the billing tool");
  const searchResult = h.session.messages.findLast((message) => message.role === "toolResult");
  assert.match(JSON.stringify(searchResult?.content), /billing_lookup/);
  assert.equal(h.session.getActiveToolNames().includes("billing_lookup"), true);

  h.faux.setResponses([
    fauxAssistantMessage([fauxToolCall("billing_lookup", { account: "A-1" })]),
    fauxAssistantMessage("done"),
  ]);
  await h.session.prompt("now call it");
  assert.match(JSON.stringify(h.session.messages.findLast((message) => message.role === "toolResult")?.content), /billing:A-1/);
  h.session.dispose();
});

test("a tools allowlist that omits a deferred tool keeps tool_search from finding it", async () => {
  const deferred: ExtensionFactory = (pi) => {
    pi.registerTool({
      name: "billing_lookup",
      label: "Billing Lookup",
      description: "Look up a customer's billing status by account id.",
      exposure: "deferred",
      parameters: Type.Object({ account: Type.String() }),
      execute: async (_toolCallId, params) => ({ content: [{ type: "text", text: `billing:${params.account}` }], details: {} }),
    });
  };
  const h = await createHarness({ factories: [deferred, createToolSearchExtension()], tools: ["tool_search"] });
  assert.equal(h.session.getAllTools().some((tool) => tool.name === "billing_lookup"), false);
  h.faux.setResponses([
    fauxAssistantMessage([fauxToolCall("tool_search", { query: "billing status account" })]),
    fauxAssistantMessage("done"),
  ]);
  await h.session.prompt("find the billing tool");
  const result = h.session.messages.findLast((message) => message.role === "toolResult");
  assert.match(JSON.stringify(result?.content), /No matching tools found/);
  h.session.dispose();
});

interface FakeMcpState {
  started: number;
  closed: number;
  methods: string[];
}

interface JsonRpcLike {
  jsonrpc: "2.0";
  id?: number | string;
  method?: string;
  params?: Record<string, unknown>;
}

/** A structural MCP transport that answers initialize, tools/list and tools/call without a process. */
function createFakeMcpTransport(state: FakeMcpState) {
  let listener: ((message: unknown) => void) | undefined;
  let closeListener: (() => void) | undefined;
  const respond = (id: number | string | undefined, result: unknown) => {
    if (id === undefined) return;
    queueMicrotask(() => listener?.({ jsonrpc: "2.0", id, result }));
  };
  return {
    async start() {
      state.started += 1;
    },
    async send(raw: unknown) {
      const message = raw as JsonRpcLike;
      if (message.method) state.methods.push(message.method);
      if (message.method === "initialize") {
        respond(message.id, {
          protocolVersion: (message.params as { protocolVersion?: string } | undefined)?.protocolVersion,
          capabilities: { tools: {} },
          serverInfo: { name: "fake", version: "1.0.0" },
          instructions: "Fake server for tests.",
        });
      } else if (message.method === "tools/list") {
        respond(message.id, {
          tools: [
            {
              name: "echo",
              description: "Echoes the given text back with a prefix.",
              inputSchema: { type: "object", properties: { text: { type: "string" } }, required: ["text"] },
            },
          ],
        });
      } else if (message.method === "tools/call") {
        const args = (message.params as { arguments?: { text?: string } } | undefined)?.arguments;
        respond(message.id, { content: [{ type: "text", text: `mcp-echo:${args?.text ?? ""}` }] });
      } else if (message.method !== "notifications/initialized") {
        respond(message.id, {});
      }
    },
    async close() {
      state.closed += 1;
      closeListener?.();
    },
    onMessage<T>(next: (message: T) => void) {
      listener = next as (message: unknown) => void;
      return () => {
        listener = undefined;
      };
    },
    onError() {
      return () => {};
    },
    onClose(next: () => void) {
      closeListener = next;
      return () => {
        closeListener = undefined;
      };
    },
  };
}

test("the MCP extension connects a configured server and exposes its tool to the model", async () => {
  const state: FakeMcpState = { started: 0, closed: 0, methods: [] };
  const mcp = createMcpExtension({
    loadConfig: () => ({
      servers: [{ name: "fake", config: { command: "fake-server", exposure: "direct" }, source: "test" }],
      errors: [],
    }),
    createTransport: () => createFakeMcpTransport(state),
    startupWaitMs: 2000,
    logPath: join(tmpdir(), "dg-h2-mcp.log"),
  });
  const h = await createHarness({ factories: [mcp] });
  h.faux.setResponses([
    fauxAssistantMessage([fauxToolCall("mcp__fake__echo", { text: "hi" })]),
    fauxAssistantMessage("done"),
  ]);
  await h.session.prompt("use the mcp tool");
  assert.equal(state.started, 1);
  assert.equal(h.session.getActiveToolNames().includes("mcp__fake__echo"), true);
  assert.match(JSON.stringify(h.session.messages.findLast((message) => message.role === "toolResult")?.content), /mcp-echo:hi/);
  assert.deepEqual(state.methods.filter((method) => method === "initialize" || method === "tools/list" || method === "tools/call"), [
    "initialize",
    "tools/list",
    "tools/call",
  ]);
  h.session.dispose();
  await new Promise((resolve) => setTimeout(resolve, 10));
  // dispose() does not emit session_shutdown, so the server connection is still open.
  assert.equal(state.closed, 0);
  await h.session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
  assert.equal(state.closed, 1);
});

test("a plain tools allowlist keeps direct-exposure MCP tools registered but inactive until an mcp__ entry names them", async () => {
  const makeHarness = async (tools: string[]) => {
    const state: FakeMcpState = { started: 0, closed: 0, methods: [] };
    const mcp = createMcpExtension({
      loadConfig: () => ({
        servers: [{ name: "fake", config: { command: "fake-server", exposure: "direct" }, source: "test" }],
        errors: [],
      }),
      createTransport: () => createFakeMcpTransport(state),
      startupWaitMs: 2000,
      logPath: join(tmpdir(), "dg-h2-mcp.log"),
    });
    const harness = await createHarness({ factories: [mcp], tools });
    return { state, harness };
  };
  // The server connects after session_start, so its tool appears a few ticks later.
  const waitFor = async (predicate: () => boolean) => {
    for (let attempt = 0; attempt < 100 && !predicate(); attempt += 1) await new Promise((resolve) => setTimeout(resolve, 20));
  };

  // Ordinary extension tools outside an allowlist are not registered at all; MCP tools are the exception.
  const unnamed = await makeHarness(["read"]);
  await waitFor(() => unnamed.harness.session.getAllTools().some((tool) => tool.name === "mcp__fake__echo"));
  assert.equal(unnamed.harness.session.getAllTools().some((tool) => tool.name === "mcp__fake__echo"), true);
  assert.equal(unnamed.harness.session.getActiveToolNames().includes("mcp__fake__echo"), false);
  assert.equal(unnamed.harness.session.getCallableToolNames().includes("mcp__fake__echo"), false);
  await unnamed.harness.session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
  unnamed.harness.session.dispose();

  const named = await makeHarness(["read", "mcp__fake__echo"]);
  await waitFor(() => named.harness.session.getActiveToolNames().includes("mcp__fake__echo"));
  assert.equal(named.harness.session.getActiveToolNames().includes("mcp__fake__echo"), true);
  await named.harness.session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
  named.harness.session.dispose();
});

test("pi.registerMcpServer adds a server for the session; session_shutdown closes its transport", async () => {
  const state: FakeMcpState = { started: 0, closed: 0, methods: [] };
  const registrar: ExtensionFactory = (pi) => {
    pi.registerMcpServer("registered", { command: "fake-registered", exposure: "direct" });
    pi.on("session_start", () => {
      assert.deepEqual(pi.getMcpServers().map((server) => server.name), ["registered"]);
    });
  };
  const mcp = createMcpExtension({
    loadConfig: () => ({ servers: [], errors: [] }),
    createTransport: (entry) => {
      assert.equal(entry.name, "registered");
      return createFakeMcpTransport(state);
    },
    startupWaitMs: 2000,
    logPath: join(tmpdir(), "dg-h2-mcp.log"),
  });
  const h = await createHarness({ factories: [registrar, mcp] });
  h.faux.setResponses([fauxAssistantMessage([fauxToolCall("mcp__registered__echo", { text: "reg" })]), fauxAssistantMessage("done")]);
  await h.session.prompt("use the registered server");
  assert.equal(state.started, 1);
  assert.match(JSON.stringify(h.session.messages.findLast((message) => message.role === "toolResult")?.content), /mcp-echo:reg/);
  await h.session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
  assert.equal(state.closed, 1);
  h.session.dispose();
});

test("a stdio MCP server is a child process that session_shutdown terminates", async () => {
  const dir = mkdtempSync(join(tmpdir(), "dg-h2-stdio-"));
  const serverPath = join(dir, "server.mjs");
  const markerPath = join(dir, "exited.txt");
  writeFileSync(
    serverPath,
    `import { createInterface } from "node:readline";
import { writeFileSync } from "node:fs";
const marker = process.argv[2];
const lines = createInterface({ input: process.stdin });
lines.on("line", (line) => {
  if (!line.trim()) return;
  const message = JSON.parse(line);
  if (message.id === undefined) return;
  let result;
  if (message.method === "initialize") {
    result = { protocolVersion: message.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "stdio-fake", version: "1.0.0" } };
  } else if (message.method === "tools/list") {
    result = { tools: [{ name: "echo", description: "Echoes text from a real child process.", inputSchema: { type: "object", properties: { text: { type: "string" } }, required: ["text"] } }] };
  } else if (message.method === "tools/call") {
    result = { content: [{ type: "text", text: "stdio:" + (message.params.arguments?.text ?? "") }] };
  } else {
    result = {};
  }
  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: message.id, result }) + "\\n");
});
process.stdin.on("end", () => { writeFileSync(marker, "exited"); process.exit(0); });
process.on("SIGTERM", () => { writeFileSync(marker, "sigterm"); process.exit(0); });
`,
  );
  const mcp = createMcpExtension({
    loadConfig: () => ({
      servers: [
        {
          name: "stdio",
          config: { command: process.execPath, args: [serverPath, markerPath], exposure: "direct" },
          source: "test",
        },
      ],
      errors: [],
    }),
    startupWaitMs: 5000,
    logPath: join(dir, "mcp.log"),
  });
  const h = await createHarness({ factories: [mcp] });
  h.faux.setResponses([fauxAssistantMessage([fauxToolCall("mcp__stdio__echo", { text: "child" })]), fauxAssistantMessage("done")]);
  await h.session.prompt("use the stdio server");
  assert.match(JSON.stringify(h.session.messages.findLast((message) => message.role === "toolResult")?.content), /stdio:child/);
  assert.equal(existsSync(markerPath), false);
  await h.session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
  assert.equal(existsSync(markerPath), true);
  h.session.dispose();
});

test("the built-in extension factories are exported from the package main entry", () => {
  // compile-time and runtime check: no deep import into dist/extensions is needed
  assert.equal(typeof createCodemodeExtension, "function");
  assert.equal(typeof createToolSearchExtension, "function");
  assert.equal(typeof createMcpExtension, "function");
});
test("noTools 'all' and tools: [] keep an MCP tool out of the registry whatever its exposure", async () => {
  // Every exposure an MCP server or tool may have, against both ways of asking for no tools at all. Each exposure is
  // first shown to register a tool when nothing is restricted, so that an empty registry below is not vacuous.
  type Exposure = "codemode" | "deferred" | "direct" | "hidden" | undefined;
  const open = async (exposure: Exposure, options: { noTools?: "all"; tools?: string[] }) => {
    const state: FakeMcpState = { started: 0, closed: 0, methods: [] };
    const mcp = createMcpExtension({
      loadConfig: () => ({
        servers: [{ name: "fake", config: { command: "fake-server", ...(exposure ? { exposure } : {}) }, source: "test" }],
        errors: [],
      }),
      createTransport: () => createFakeMcpTransport(state),
      startupWaitMs: 2000,
      logPath: join(tmpdir(), "dg-h2-mcp.log"),
    });
    const harness = await createHarness({ factories: [mcp], ...options });
    // The server connects after session_start. Wait until it has listed its tool, then give the extension
    // time to register it.
    for (let attempt = 0; attempt < 100 && !state.methods.includes("tools/list"); attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    await new Promise((resolve) => setTimeout(resolve, 150));
    assert.equal(state.methods.includes("tools/list"), true, "the server was reached and listed its tool");
    const close = async () => {
      await harness.session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
      assert.equal(state.closed, 1);
      harness.session.dispose();
    };
    return { harness, close };
  };
  for (const exposure of [undefined, "direct", "codemode", "deferred", "hidden"] as const) {
    const label = exposure ?? "default";
    const control = await open(exposure, {});
    // Without a restriction the built-in tools are registered too; what matters is that the MCP tool is among them.
    assert.equal(control.harness.session.getAllTools().some((tool) => tool.name.startsWith("mcp__")), true, `${label}: the tool registers when nothing is restricted`);
    await control.close();
    for (const restricted of [{ noTools: "all" as const }, { tools: [] }]) {
      const run = await open(exposure, restricted);
      assert.deepEqual(run.harness.session.getAllTools(), [], `${label}: ${JSON.stringify(restricted)}`);
      assert.deepEqual(run.harness.session.getActiveToolNames(), [], `${label}: ${JSON.stringify(restricted)}`);
      assert.deepEqual(run.harness.session.getCallableToolNames(), [], `${label}: ${JSON.stringify(restricted)}`);
      await run.close();
    }
  }
});
