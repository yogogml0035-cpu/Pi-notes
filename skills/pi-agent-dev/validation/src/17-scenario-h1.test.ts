// H01/H02/H07: manual assembly, OpenAI-compatible providers, and what an enterprise gateway must provide.
import assert from "node:assert/strict";
import { createServer, type IncomingHttpHeaders, type ServerResponse } from "node:http";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { Agent } from "@earendil-works/pi-agent-core";
import {
  createProvider,
  envApiKeyAuth,
  fauxAssistantMessage,
  fauxProvider,
  getCurrentSystemPrompt,
  getCurrentTools,
  isContextOverflow,
  type FauxProviderHandle,
  type Model,
  type Api,
} from "@earendil-works/pi-ai";
import { openAICompletionsApi } from "@earendil-works/pi-ai/compat";
import {
  AgentSession,
  createAgentSession,
  createExtensionRuntime,
  DefaultResourceLoader,
  ModelRuntime,
  type ExtensionError,
  type ExtensionFactory,
  type ResourceLoader,
  SessionManager,
  SettingsManager,
} from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

type InMemorySettings = Parameters<typeof SettingsManager.inMemory>[0];

interface ManualSession {
  dir: string;
  modelRuntime: ModelRuntime;
  faux: FauxProviderHandle;
  settingsManager: SettingsManager;
  sessionManager: SessionManager;
  loader: ResourceLoader;
  session: AgentSession;
  errors: ExtensionError[];
}

/**
 * Assembles AgentSession the way `examples/sdk/12-full-control.ts` does, but without createAgentSession:
 * every component is constructed here and the resource loader is a plain object.
 */
async function createManualSession(options: { activeTools?: string[] } = {}): Promise<ManualSession> {
  const dir = mkdtempSync(join(tmpdir(), "pi-agent-dev-h1-"));
  const modelRuntime = await ModelRuntime.create({ authPath: join(dir, "auth.json"), modelsPath: null });
  const faux = fauxProvider();
  modelRuntime.registerNativeProvider(faux.provider);
  const settingsManager = SettingsManager.inMemory({}, { projectTrusted: false });
  const sessionManager = SessionManager.inMemory(dir);
  // The runner assigns properties on this object, so it must come from createExtensionRuntime().
  const runtime = createExtensionRuntime();
  const loader: ResourceLoader = {
    getExtensions: () => ({ extensions: [], errors: [], runtime }),
    getSkills: () => ({ skills: [], diagnostics: [] }),
    getPrompts: () => ({ prompts: [], diagnostics: [] }),
    getThemes: () => ({ themes: [], diagnostics: [] }),
    getAgentsFiles: () => ({ agentsFiles: [] }),
    getSystemPrompt: () => "You are a minimal assistant.",
    getSystemPromptSource: () => undefined,
    getAppendSystemPrompt: () => [],
    getAppendSystemPromptSources: () => [],
    extendResources: () => {},
    reload: async () => {},
  };
  const agent = new Agent({
    initialState: { systemPrompt: "", model: faux.getModel(), thinkingLevel: "off", tools: [], messages: [] },
    streamFn: (requestModel, context, streamOptions) => modelRuntime.streamSimple(requestModel, context, streamOptions),
  });
  const session = new AgentSession({
    agent,
    sessionManager,
    settingsManager,
    cwd: dir,
    resourceLoader: loader,
    modelRuntime,
    initialActiveToolNames: options.activeTools ?? [],
  });
  const errors: ExtensionError[] = [];
  await session.bindExtensions({ mode: "print", onError: (error) => errors.push(error) });
  return { dir, modelRuntime, faux, settingsManager, sessionManager, loader, session, errors };
}

interface GatewayRequest {
  path: string;
  headers: IncomingHttpHeaders;
  body: Record<string, unknown>;
}

interface Gateway {
  baseUrl: string;
  requests: GatewayRequest[];
  close: () => Promise<void>;
}

type GatewayHandler = (request: GatewayRequest, response: ServerResponse, requestIndex: number) => void;

async function startGateway(handler: GatewayHandler): Promise<Gateway> {
  const requests: GatewayRequest[] = [];
  const server = createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8");
      const captured: GatewayRequest = {
        path: request.url ?? "",
        headers: request.headers,
        body: raw ? (JSON.parse(raw) as Record<string, unknown>) : {},
      };
      requests.push(captured);
      handler(captured, response, requests.length - 1);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  assert.ok(address && typeof address === "object");
  return {
    baseUrl: `http://127.0.0.1:${address.port}/v1`,
    requests,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}

type SseEvent = Record<string, unknown> | "[DONE]";

function writeSse(response: ServerResponse, events: SseEvent[]): void {
  response.writeHead(200, { "content-type": "text/event-stream", connection: "close" });
  for (const event of events) {
    if (event === "[DONE]") response.write("data: [DONE]\n\n");
    else response.write(`data: ${JSON.stringify(event)}\n\n`);
  }
  response.end();
}

function chatChunk(
  delta: Record<string, unknown>,
  finishReason: string | null,
  usage?: Record<string, number>,
): Record<string, unknown> {
  return {
    id: "chatcmpl-test",
    object: "chat.completion.chunk",
    created: 1,
    model: "test-model",
    choices: [{ index: 0, delta, finish_reason: finishReason }],
    ...(usage ? { usage } : {}),
  };
}

interface ChatRequestBody {
  model: string;
  stream: boolean;
  messages: Array<{ role: string; content: unknown }>;
  tools?: Array<{ type: string; function: { name: string; parameters: unknown } }>;
  stream_options?: { include_usage?: boolean };
}

const cost = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };

async function createGatewaySession(options: {
  modelRuntime: ModelRuntime;
  model: Model<Api>;
  factories?: ExtensionFactory[];
  tools?: string[];
  settings?: InMemorySettings;
}): Promise<{ dir: string; modelRuntime: ModelRuntime; session: AgentSession; settingsManager: SettingsManager }> {
  const dir = mkdtempSync(join(tmpdir(), "pi-agent-dev-gateway-"));
  const modelRuntime = options.modelRuntime;
  const settingsManager = SettingsManager.inMemory(
    { retry: { enabled: false, provider: { maxRetries: 0, maxRetryDelayMs: 0 } }, ...options.settings },
    { projectTrusted: false },
  );
  const resourceLoader = new DefaultResourceLoader({
    cwd: dir,
    agentDir: dir,
    settingsManager,
    noExtensions: true,
    noSkills: true,
    noPromptTemplates: true,
    noThemes: true,
    noContextFiles: true,
    systemPromptOverride: () => "You are a gateway test assistant.",
    extensionFactories: options.factories ?? [],
  });
  await resourceLoader.reload();
  const { session } = await createAgentSession({
    cwd: dir,
    agentDir: dir,
    modelRuntime,
    model: options.model,
    resourceLoader,
    ...(options.tools ? { tools: options.tools } : { tools: [] }),
    sessionManager: SessionManager.inMemory(dir),
    settingsManager,
  });
  await session.bindExtensions({ mode: "print", onError: (error) => console.error(error.event, error.error) });
  return { dir, modelRuntime, session, settingsManager };
}

// ---------------------------------------------------------------------------
// H01: manual assembly
// ---------------------------------------------------------------------------

test("manual assembly runs on exactly the components passed and writes no model/thinking entries", async () => {
  const manual = await createManualSession();
  try {
    assert.deepEqual(manual.sessionManager.getEntries(), []);
    assert.deepEqual(manual.session.getActiveToolNames(), []);

    const seen: { system: string; toolNames: string[] } = { system: "", toolNames: [] };
    let streamCalls = 0;
    const streamFn = manual.session.agent.streamFunction;
    manual.session.agent.streamFunction = (requestModel, context, streamOptions) => {
      streamCalls += 1;
      return streamFn(requestModel, context, streamOptions);
    };
    manual.faux.setResponses([
      (context) => {
        seen.system = getCurrentSystemPrompt(context.messages);
        seen.toolNames = getCurrentTools(context.messages).map((tool) => tool.name);
        return fauxAssistantMessage("manual reply");
      },
    ]);
    await manual.session.prompt("hello");

    assert.equal(manual.session.getLastAssistantText(), "manual reply");
    assert.equal(streamCalls, 1);
    assert.equal(seen.system.startsWith("You are a minimal assistant."), true);
    assert.match(seen.system, /<cwd>/);
    assert.deepEqual(seen.toolNames, []);
    assert.deepEqual(
      manual.sessionManager.getEntries().map((entry) => entry.type),
      ["message", "message", "message"],
    );
  } finally {
    manual.session.dispose();
  }
});

test("a manual AgentSession still defaults to the four built-in tools when initialActiveToolNames is omitted", async () => {
  const manual = await createManualSession();
  try {
    // Build a second session on the same components with the default tool list.
    const { session } = await createAgentSession({
      cwd: manual.dir,
      agentDir: manual.dir,
      modelRuntime: manual.modelRuntime,
      model: manual.faux.getModel(),
      resourceLoader: manual.loader,
      sessionManager: SessionManager.inMemory(manual.dir),
      settingsManager: manual.settingsManager,
    });
    assert.deepEqual([...session.getActiveToolNames()].sort(), ["bash", "edit", "read", "write"]);
    session.dispose();
  } finally {
    manual.session.dispose();
  }
});

// ---------------------------------------------------------------------------
// H02: compatible endpoints and native providers
// ---------------------------------------------------------------------------

test("a provider registered with api openai-completions streams from a local gateway", async () => {
  const gateway = await startGateway((_request, response) => {
    writeSse(response, [
      chatChunk({ role: "assistant", content: "gateway reply" }, null),
      chatChunk({}, "stop", { prompt_tokens: 7, completion_tokens: 3, total_tokens: 10 }),
    ]);
  });
  try {
    const dir = mkdtempSync(join(tmpdir(), "pi-agent-dev-h2-"));
    const modelRuntime = await ModelRuntime.create({ authPath: join(dir, "auth.json"), modelsPath: null });
    modelRuntime.registerProvider("acme", {
      name: "Acme",
      baseUrl: gateway.baseUrl,
      apiKey: "test-key",
      api: "openai-completions",
      headers: { "x-gateway-tenant": "tenant-1" },
      models: [
        {
          id: "acme-chat",
          name: "Acme Chat",
          reasoning: false,
          input: ["text"],
          cost,
          contextWindow: 128000,
          maxTokens: 8192,
        },
      ],
    });
    const model = modelRuntime.getModel("acme", "acme-chat");
    assert.ok(model, "registered model must be in the catalog");

    const { session } = await createGatewaySession({ modelRuntime, model });
    try {
      await session.prompt("say hi");
      assert.equal(session.getLastAssistantText(), "gateway reply");

      assert.equal(gateway.requests.length, 1);
      const request = gateway.requests[0];
      assert.equal(request?.path, "/v1/chat/completions");
      assert.equal(request?.headers.authorization, "Bearer test-key");
      assert.equal(request?.headers["x-gateway-tenant"], "tenant-1");
      const body = request?.body as unknown as ChatRequestBody;
      assert.equal(body.stream, true);
      assert.equal(body.model, "acme-chat");
      assert.deepEqual(
        body.messages.map((message) => message.role),
        ["system", "user"],
      );
      assert.deepEqual(body.stream_options, { include_usage: true });

      const last = session.messages.findLast((message) => message.role === "assistant");
      assert.equal(last?.role === "assistant" ? last.usage.totalTokens : undefined, 10);
      assert.equal(last?.role === "assistant" ? last.usage.output : undefined, 3);
    } finally {
      session.dispose();
    }
  } finally {
    await gateway.close();
  }
});

test("a native Provider built with createProvider and the built-in completions adapter works", async () => {
  const gateway = await startGateway((_request, response) => {
    writeSse(response, [chatChunk({ role: "assistant", content: "native reply" }, "stop", { prompt_tokens: 2, completion_tokens: 2, total_tokens: 4 })]);
  });
  const previous = process.env.ACME_GATEWAY_KEY;
  process.env.ACME_GATEWAY_KEY = "native-key";
  try {
    const dir = mkdtempSync(join(tmpdir(), "pi-agent-dev-h2n-"));
    const modelRuntime = await ModelRuntime.create({ authPath: join(dir, "auth.json"), modelsPath: null });
    // A native Provider needs complete Model records: provider, api and baseUrl are not filled in for you.
    const provider = createProvider({
      id: "acme-native",
      name: "Acme Native",
      baseUrl: gateway.baseUrl,
      auth: { apiKey: envApiKeyAuth("Acme API key", ["ACME_GATEWAY_KEY"]) },
      models: [
        {
          id: "native-chat",
          name: "Native Chat",
          api: "openai-completions",
          provider: "acme-native",
          baseUrl: gateway.baseUrl,
          input: ["text"],
          cost,
          reasoning: false,
          contextWindow: 128000,
          maxTokens: 8192,
        },
      ],
      api: openAICompletionsApi(),
    });
    modelRuntime.registerNativeProvider(provider);
    // Registration refreshes availability asynchronously; await it before inspecting auth.
    await modelRuntime.refresh({ allowNetwork: false });
    assert.equal(modelRuntime.hasConfiguredAuth("acme-native"), true);

    const model = modelRuntime.getModel("acme-native", "native-chat");
    assert.ok(model);
    const { session } = await createGatewaySession({ modelRuntime, model });
    try {
      await session.prompt("say hi");
      assert.equal(session.getLastAssistantText(), "native reply");
      assert.equal((gateway.requests[0]?.body as unknown as ChatRequestBody).stream, true);
    } finally {
      session.dispose();
    }
  } finally {
    if (previous === undefined) delete process.env.ACME_GATEWAY_KEY;
    else process.env.ACME_GATEWAY_KEY = previous;
    await gateway.close();
  }
});

test("registering custom models without a baseUrl throws at registration", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-agent-dev-h2b-"));
  const modelRuntime = await ModelRuntime.create({ authPath: join(dir, "auth.json"), modelsPath: null });
  assert.throws(
    () =>
      modelRuntime.registerProvider("acme", {
        apiKey: "k",
        api: "openai-completions",
        models: [{ id: "x", name: "X", reasoning: false, input: ["text"], cost, contextWindow: 1000, maxTokens: 100 }],
      }),
    /"baseUrl" is required when defining custom models/,
  );
});

test("an unreachable gateway produces an error assistant message instead of throwing", async () => {
  const gateway = await startGateway((_request, response) => writeSse(response, []));
  const baseUrl = gateway.baseUrl;
  await gateway.close();
  const dir = mkdtempSync(join(tmpdir(), "pi-agent-dev-h2e-"));
  const modelRuntime = await ModelRuntime.create({ authPath: join(dir, "auth.json"), modelsPath: null });
  modelRuntime.registerProvider("acme", {
    baseUrl,
    apiKey: "k",
    api: "openai-completions",
    models: [{ id: "down-chat", name: "Down Chat", reasoning: false, input: ["text"], cost, contextWindow: 1000, maxTokens: 100 }],
  });
  const model = modelRuntime.getModel("acme", "down-chat");
  assert.ok(model);
  const { session } = await createGatewaySession({ modelRuntime, model });
  try {
    await session.prompt("hi");
    const last = session.messages.findLast((message) => message.role === "assistant");
    assert.equal(last?.role === "assistant" ? last.stopReason : undefined, "error");
    assert.match(last?.role === "assistant" ? (last.errorMessage ?? "") : "", /ECONNREFUSED|Connection error/);
  } finally {
    session.dispose();
  }
});

// ---------------------------------------------------------------------------
// H07: what an enterprise gateway must implement
// ---------------------------------------------------------------------------

test("a gateway that omits finish_reason errors unless compat.supportsFinishReason is false", async () => {
  const gateway = await startGateway((_request, response) => {
    writeSse(response, [chatChunk({ role: "assistant", content: "partial" }, null), "[DONE]"]);
  });
  try {
    const dir = mkdtempSync(join(tmpdir(), "pi-agent-dev-h7f-"));
    const modelRuntime = await ModelRuntime.create({ authPath: join(dir, "auth.json"), modelsPath: null });
    modelRuntime.registerProvider("acme", {
      baseUrl: gateway.baseUrl,
      apiKey: "k",
      api: "openai-completions",
      models: [
        { id: "strict-chat", name: "Strict", reasoning: false, input: ["text"], cost, contextWindow: 128000, maxTokens: 100 },
        { id: "lenient-chat", name: "Lenient", reasoning: false, input: ["text"], cost, contextWindow: 128000, maxTokens: 100, compat: { supportsFinishReason: false } },
      ],
    });
    const strictModel = modelRuntime.getModel("acme", "strict-chat");
    const lenientModel = modelRuntime.getModel("acme", "lenient-chat");
    assert.ok(strictModel && lenientModel);

    for (const [model, expectedStop, expectedError] of [
      [strictModel, "error", "Stream ended without finish_reason"],
      [lenientModel, "stop", undefined],
    ] as const) {
      const { session } = await createGatewaySession({ modelRuntime, model });
      try {
        await session.prompt("hi");
        const last = session.messages.findLast((message) => message.role === "assistant");
        assert.equal(last?.role === "assistant" ? last.stopReason : undefined, expectedStop);
        if (expectedError) assert.match(last?.role === "assistant" ? (last.errorMessage ?? "") : "", new RegExp(expectedError));
      } finally {
        session.dispose();
      }
    }
  } finally {
    await gateway.close();
  }
});

test("tool calls streamed as chat-completions deltas execute over a compatible gateway", async () => {
  const echo: ExtensionFactory = (pi) => {
    pi.registerTool({
      name: "echo",
      label: "Echo",
      description: "Echoes text.",
      parameters: Type.Object({ text: Type.String() }),
      execute: async (_toolCallId, params) => ({ content: [{ type: "text", text: `echo:${params.text}` }], details: {} }),
    });
  };
  const gateway = await startGateway((_request, response, index) => {
    if (index === 0) {
      writeSse(response, [
        chatChunk(
          { role: "assistant", tool_calls: [{ index: 0, id: "call_1", type: "function", function: { name: "echo", arguments: "" } }] },
          null,
        ),
        chatChunk({ tool_calls: [{ index: 0, function: { arguments: JSON.stringify({ text: "hi" }) } }] }, null),
        chatChunk({}, "tool_calls"),
      ]);
    } else {
      writeSse(response, [chatChunk({ role: "assistant", content: "tool done" }, "stop")]);
    }
  });
  try {
    const dir = mkdtempSync(join(tmpdir(), "pi-agent-dev-h7t-"));
    const modelRuntime = await ModelRuntime.create({ authPath: join(dir, "auth.json"), modelsPath: null });
    modelRuntime.registerProvider("acme", {
      baseUrl: gateway.baseUrl,
      apiKey: "k",
      api: "openai-completions",
      models: [{ id: "tool-chat", name: "Tool Chat", reasoning: false, input: ["text"], cost, contextWindow: 128000, maxTokens: 100 }],
    });
    const model = modelRuntime.getModel("acme", "tool-chat");
    assert.ok(model);
    const { session } = await createGatewaySession({ modelRuntime, model, factories: [echo], tools: ["echo"] });
    try {
      await session.prompt("use echo");
      assert.equal(session.getLastAssistantText(), "tool done");
      const toolResult = session.messages.findLast((message) => message.role === "toolResult");
      assert.match(JSON.stringify(toolResult?.content), /echo:hi/);
      assert.equal(gateway.requests.length, 2);
      assert.equal((gateway.requests[0]?.body as unknown as ChatRequestBody).tools?.[0]?.function.name, "echo");
      assert.equal(
        (gateway.requests[1]?.body as unknown as ChatRequestBody).messages.some((message) => message.role === "tool"),
        true,
        "the second request carries the tool result as a role: tool message",
      );
    } finally {
      session.dispose();
    }
  } finally {
    await gateway.close();
  }
});

test("error bodies become stopReason error, and only recognized overflow wording is detected", async () => {
  const messages: Record<string, string> = {
    "known-overflow": "Your input exceeds the context window of this model",
    "unknown-overflow": "request rejected: input too big",
  };
  const gateway = await startGateway((request, response) => {
    const model = String((request.body as { model?: unknown }).model);
    response.writeHead(400, { "content-type": "application/json", connection: "close" });
    response.end(JSON.stringify({ error: { message: messages[model] ?? "bad request" } }));
  });
  try {
    const dir = mkdtempSync(join(tmpdir(), "pi-agent-dev-h7o-"));
    const modelRuntime = await ModelRuntime.create({ authPath: join(dir, "auth.json"), modelsPath: null });
    modelRuntime.registerProvider("acme", {
      baseUrl: gateway.baseUrl,
      apiKey: "k",
      api: "openai-completions",
      models: [
        { id: "known-overflow", name: "Known", reasoning: false, input: ["text"], cost, contextWindow: 128000, maxTokens: 100 },
        { id: "unknown-overflow", name: "Unknown", reasoning: false, input: ["text"], cost, contextWindow: 128000, maxTokens: 100 },
      ],
    });
    const results: Record<string, { stopReason: string; overflow: boolean }> = {};
    for (const id of Object.keys(messages)) {
      const model = modelRuntime.getModel("acme", id);
      assert.ok(model);
      const { session } = await createGatewaySession({ modelRuntime, model });
      try {
        await session.prompt("hi");
        // An overflow error starts recovery, which can remove the failed message from the projected context.
        // The raw transcript in SessionManager still holds the assistant message.
        const stored = session.sessionManager.getEntries().filter((entry) => entry.type === "message").at(-1);
        assert.ok(stored && stored.type === "message");
        const last = stored.message;
        assert.equal(last.role, "assistant");
        if (last.role === "assistant") {
          assert.equal(last.stopReason, "error");
          assert.match(last.errorMessage ?? "", /400/);
          results[id] = { stopReason: last.stopReason, overflow: isContextOverflow(last) };
        }
      } finally {
        session.dispose();
      }
    }
    assert.deepEqual(results["known-overflow"], { stopReason: "error", overflow: true });
    assert.deepEqual(results["unknown-overflow"], { stopReason: "error", overflow: false });
  } finally {
    await gateway.close();
  }
});

test("summarization's completeSimple still calls the streaming endpoint", async () => {
  const gateway = await startGateway((_request, response) => {
    writeSse(response, [chatChunk({ role: "assistant", content: "summary text" }, "stop", { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 })]);
  });
  try {
    const dir = mkdtempSync(join(tmpdir(), "pi-agent-dev-h7s-"));
    const modelRuntime = await ModelRuntime.create({ authPath: join(dir, "auth.json"), modelsPath: null });
    modelRuntime.registerProvider("acme", {
      baseUrl: gateway.baseUrl,
      apiKey: "k",
      api: "openai-completions",
      models: [{ id: "summary-chat", name: "Summary Chat", reasoning: false, input: ["text"], cost, contextWindow: 128000, maxTokens: 100 }],
    });
    const model = modelRuntime.getModel("acme", "summary-chat");
    assert.ok(model);
    const result = await modelRuntime.completeSimple(model, {
      systemPrompt: "Summarize the conversation.",
      messages: [{ role: "user", content: [{ type: "text", text: "long history" }], timestamp: Date.now() }],
    });
    assert.equal(result.stopReason, "stop");
    assert.equal(result.content.some((block) => block.type === "text" && block.text === "summary text"), true);
    assert.equal((gateway.requests[0]?.body as unknown as ChatRequestBody).stream, true);
  } finally {
    await gateway.close();
  }
});