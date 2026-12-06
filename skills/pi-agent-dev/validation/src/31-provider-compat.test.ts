// H02/H07: what an OpenAI-compatible request actually carries, the compat switches that change it,
// provider-level vs agent-level retry, and the non-deprecated lazy API import.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type IncomingHttpHeaders, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  createProvider,
  envApiKeyAuth,
  fauxAssistantMessage,
  fauxProvider,
  fauxToolCall,
  type Api,
  type Context,
  type Message,
  type Model,
} from "@earendil-works/pi-ai";
import { openAICompletionsApi } from "@earendil-works/pi-ai/api/openai-completions.lazy";
import {
  createAgentSession,
  DefaultResourceLoader,
  ModelRuntime,
  SessionManager,
  SettingsManager,
  type AgentSession,
} from "@earendil-works/pi-coding-agent";

type InMemorySettings = Parameters<typeof SettingsManager.inMemory>[0];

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

function writeSse(response: ServerResponse, events: Array<Record<string, unknown> | "[DONE]">): void {
  response.writeHead(200, { "content-type": "text/event-stream", connection: "close" });
  for (const event of events) {
    if (event === "[DONE]") response.write("data: [DONE]\n\n");
    else response.write(`data: ${JSON.stringify(event)}\n\n`);
  }
  response.end();
}

function chatChunk(delta: Record<string, unknown>, finishReason: string | null, usage?: Record<string, number>): Record<string, unknown> {
  return {
    id: "chatcmpl-test",
    object: "chat.completion.chunk",
    created: 1,
    model: "test-model",
    choices: [{ index: 0, delta, finish_reason: finishReason }],
    ...(usage ? { usage } : {}),
  };
}

const cost = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
const baseModel = { reasoning: false, input: ["text"] as ("text" | "image")[], cost, contextWindow: 128000, maxTokens: 8192 };

async function createGatewaySession(options: {
  modelRuntime: ModelRuntime;
  model: Model<Api>;
  settings: InMemorySettings;
}): Promise<{ dir: string; session: AgentSession }> {
  const dir = mkdtempSync(join(tmpdir(), "dg31-session-"));
  const settingsManager = SettingsManager.inMemory(options.settings, { projectTrusted: false });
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
  });
  await resourceLoader.reload();
  const { session } = await createAgentSession({
    cwd: dir,
    agentDir: dir,
    modelRuntime: options.modelRuntime,
    model: options.model,
    resourceLoader,
    tools: [],
    sessionManager: SessionManager.inMemory(dir),
    settingsManager,
  });
  await session.bindExtensions({ mode: "print" });
  return { dir, session };
}

test("a default openai-completions request sends max_completion_tokens, store, stream_options and stream, and compat switches rename or drop them", async () => {
  const gateway = await startGateway((_request, response) => {
    writeSse(response, [
      chatChunk({ role: "assistant", content: "ok" }, null),
      chatChunk({}, "stop", { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 }),
    ]);
  });
  try {
    const dir = mkdtempSync(join(tmpdir(), "dg31-fields-"));
    const modelRuntime = await ModelRuntime.create({ authPath: join(dir, "auth.json"), modelsPath: null });
    modelRuntime.registerProvider("acme", {
      name: "Acme",
      baseUrl: gateway.baseUrl,
      apiKey: "k",
      api: "openai-completions",
      models: [
        { id: "default-chat", name: "Default", ...baseModel },
        { id: "legacy-chat", name: "Legacy", ...baseModel, compat: { maxTokensField: "max_tokens" } },
        { id: "no-store-chat", name: "NoStore", ...baseModel, compat: { supportsStore: false } },
        { id: "no-usage-chat", name: "NoUsage", ...baseModel, compat: { supportsUsageInStreaming: false } },
      ],
    });
    const context: Context = { messages: [{ role: "user", content: [{ type: "text", text: "hi" }], timestamp: Date.now() }] };
    const bodies: Record<string, Record<string, unknown>> = {};
    for (const id of ["default-chat", "legacy-chat", "no-store-chat", "no-usage-chat"]) {
      const model = modelRuntime.getModel("acme", id);
      assert.ok(model, `model ${id} must exist`);
      const result = await modelRuntime.completeSimple(model, context, { maxTokens: 64 });
      assert.equal(result.stopReason, "stop");
      // Without stream_options a gateway can still supply usage in its own trailing chunk.
      if (id === "no-usage-chat") assert.equal(result.usage.totalTokens, 5);
      const body = gateway.requests.at(-1)?.body;
      assert.ok(body);
      bodies[id] = body;
    }

    const defaultBody = bodies["default-chat"];
    assert.ok(defaultBody);
    assert.equal(defaultBody.stream, true);
    assert.equal(defaultBody.model, "default-chat");
    assert.equal(defaultBody.max_completion_tokens, 64);
    assert.equal("max_tokens" in defaultBody, false);
    assert.equal(defaultBody.store, false);
    assert.deepEqual(defaultBody.stream_options, { include_usage: true });

    const legacyBody = bodies["legacy-chat"];
    assert.ok(legacyBody);
    assert.equal(legacyBody.max_tokens, 64);
    assert.equal("max_completion_tokens" in legacyBody, false);

    const noStoreBody = bodies["no-store-chat"];
    assert.ok(noStoreBody);
    assert.equal("store" in noStoreBody, false);

    const noUsageBody = bodies["no-usage-chat"];
    assert.ok(noUsageBody);
    assert.equal("stream_options" in noUsageBody, false);
  } finally {
    await gateway.close();
  }
});

test("a gateway that returns HTTP 200 JSON instead of SSE yields Stream ended without finish_reason, including an error body", async () => {
  const gateway = await startGateway((request, response) => {
    const model = String(request.body.model);
    response.writeHead(200, { "content-type": "application/json", connection: "close" });
    if (model === "error-json-chat") {
      response.end(JSON.stringify({ error: { message: "quota exceeded" } }));
      return;
    }
    response.end(
      JSON.stringify({
        id: "chatcmpl-json",
        model,
        choices: [{ index: 0, message: { role: "assistant", content: "hello from json" }, finish_reason: "stop" }],
        usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
      }),
    );
  });
  try {
    const dir = mkdtempSync(join(tmpdir(), "dg31-json-"));
    const modelRuntime = await ModelRuntime.create({ authPath: join(dir, "auth.json"), modelsPath: null });
    modelRuntime.registerProvider("acme", {
      name: "Acme",
      baseUrl: gateway.baseUrl,
      apiKey: "k",
      api: "openai-completions",
      models: [
        { id: "json-chat", name: "Json", ...baseModel },
        { id: "error-json-chat", name: "ErrorJson", ...baseModel },
      ],
    });
    const context: Context = { messages: [{ role: "user", content: [{ type: "text", text: "hi" }], timestamp: Date.now() }] };
    for (const id of ["json-chat", "error-json-chat"]) {
      const model = modelRuntime.getModel("acme", id);
      assert.ok(model);
      const result = await modelRuntime.completeSimple(model, context, { maxTokens: 32 });
      assert.equal(result.stopReason, "error");
      assert.match(result.errorMessage ?? "", /Stream ended without finish_reason/);
    }
  } finally {
    await gateway.close();
  }
});

test("compat tool-history switches add the tool result name, non-null assistant content, an assistant bridge and empty tools", async () => {
  const gateway = await startGateway((_request, response) => {
    writeSse(response, [chatChunk({ role: "assistant", content: "next" }, "stop", { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 })]);
  });
  try {
    const dir = mkdtempSync(join(tmpdir(), "dg31-history-"));
    const modelRuntime = await ModelRuntime.create({ authPath: join(dir, "auth.json"), modelsPath: null });
    modelRuntime.registerProvider("acme", {
      name: "Acme",
      baseUrl: gateway.baseUrl,
      apiKey: "k",
      api: "openai-completions",
      models: [
        { id: "plain-chat", name: "Plain", ...baseModel },
        {
          id: "history-chat",
          name: "History",
          ...baseModel,
          compat: {
            requiresToolResultName: true,
            requiresAssistantAfterToolResult: true,
            requiresNonNullAssistantContent: true,
            requiresToolsWithToolHistory: true,
          },
        },
      ],
    });
    const messages: Message[] = [
      { role: "user", content: [{ type: "text", text: "use echo" }], timestamp: 1 },
      fauxAssistantMessage([fauxToolCall("echo", { text: "hi" }, { id: "call_1" })]),
      { role: "toolResult", toolCallId: "call_1", toolName: "echo", content: [{ type: "text", text: "echo:hi" }], isError: false, timestamp: 2 },
      { role: "user", content: [{ type: "text", text: "next" }], timestamp: 3 },
    ];

    const plain = modelRuntime.getModel("acme", "plain-chat");
    const history = modelRuntime.getModel("acme", "history-chat");
    assert.ok(plain && history);
    await modelRuntime.completeSimple(plain, { messages }, { maxTokens: 32 });
    const plainBody = gateway.requests.at(-1)?.body;
    assert.ok(plainBody);
    const plainMessages = plainBody.messages as Array<Record<string, unknown>>;
    assert.deepEqual(plainMessages.map((message) => message.role), ["user", "assistant", "tool", "user"]);
    assert.equal(plainMessages[1]?.content, null);
    assert.equal("name" in (plainMessages[2] ?? {}), false);
    assert.equal("tools" in plainBody, false);

    await modelRuntime.completeSimple(history, { messages }, { maxTokens: 32 });
    const historyBody = gateway.requests.at(-1)?.body;
    assert.ok(historyBody);
    const historyMessages = historyBody.messages as Array<Record<string, unknown>>;
    assert.deepEqual(historyMessages.map((message) => message.role), ["user", "assistant", "tool", "assistant", "user"]);
    assert.equal(historyMessages[1]?.content, "");
    assert.equal(historyMessages[2]?.name, "echo");
    assert.equal(historyMessages[3]?.content, "I have processed the tool results.");
    assert.deepEqual(historyBody.tools, []);
  } finally {
    await gateway.close();
  }
});

test("agent retry defaults to three attempts while provider retries are unset and default to zero", () => {
  const settings = SettingsManager.inMemory();
  const agentRetry = settings.getRetrySettings();
  assert.equal(agentRetry.enabled, true);
  assert.equal(agentRetry.maxRetries, 3);
  assert.equal(agentRetry.baseDelayMs, 2000);
  const providerRetry = settings.getProviderRetrySettings();
  assert.equal(providerRetry.maxRetries, undefined);
  assert.equal(providerRetry.maxRetryDelayMs, 60000);
});

test("agent-level auto retry emits auto_retry_start and auto_retry_end after a retryable error", async () => {
  const dir = mkdtempSync(join(tmpdir(), "dg31-agent-retry-"));
  const modelRuntime = await ModelRuntime.create({ authPath: join(dir, "auth.json"), modelsPath: null });
  const faux = fauxProvider();
  modelRuntime.registerNativeProvider(faux.provider);
  const settingsManager = SettingsManager.inMemory(
    { retry: { enabled: true, maxRetries: 1, baseDelayMs: 1, maxAgentDelayMs: 5 } },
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
    systemPromptOverride: () => "You are a retry test assistant.",
  });
  await resourceLoader.reload();
  const { session } = await createAgentSession({
    cwd: dir,
    agentDir: dir,
    modelRuntime,
    model: faux.getModel(),
    resourceLoader,
    tools: [],
    sessionManager: SessionManager.inMemory(dir),
    settingsManager,
  });
  try {
    const events: Array<Record<string, unknown>> = [];
    session.subscribe((event) => {
      if (event.type === "auto_retry_start" || event.type === "auto_retry_end") events.push(event as unknown as Record<string, unknown>);
    });
    faux.setResponses([
      fauxAssistantMessage("", { stopReason: "error", errorMessage: "429 rate limit exceeded" }),
      fauxAssistantMessage("recovered"),
    ]);
    await session.prompt("hi");
    assert.equal(session.getLastAssistantText(), "recovered");
    assert.equal(events.length, 2);
    assert.equal(events[0]?.type, "auto_retry_start");
    assert.equal(events[0]?.attempt, 1);
    assert.equal(events[0]?.maxAttempts, 1);
    assert.match(String(events[0]?.errorMessage), /rate limit/);
    assert.equal(events[1]?.type, "auto_retry_end");
    assert.equal(events[1]?.success, true);
    assert.equal(events[1]?.attempt, 1);
  } finally {
    session.dispose();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("provider-level retry resends the HTTP request without agent auto_retry events", async () => {
  const gateway = await startGateway((_request, response, index) => {
    if (index < 2) {
      response.writeHead(500, { "content-type": "application/json", "retry-after": "0", connection: "close" });
      response.end(JSON.stringify({ error: { message: "temporary upstream failure" } }));
      return;
    }
    writeSse(response, [chatChunk({ role: "assistant", content: "third time" }, "stop", { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 })]);
  });
  try {
    const dir = mkdtempSync(join(tmpdir(), "dg31-provider-retry-"));
    const modelRuntime = await ModelRuntime.create({ authPath: join(dir, "auth.json"), modelsPath: null });
    modelRuntime.registerProvider("acme", {
      name: "Acme",
      baseUrl: gateway.baseUrl,
      apiKey: "k",
      api: "openai-completions",
      models: [{ id: "retry-chat", name: "Retry", ...baseModel }],
    });
    const model = modelRuntime.getModel("acme", "retry-chat");
    assert.ok(model);
    const { session } = await createGatewaySession({
      modelRuntime,
      model,
      settings: { retry: { enabled: false, provider: { maxRetries: 2, maxRetryDelayMs: 100 } } },
    });
    try {
      const autoRetryEvents: string[] = [];
      session.subscribe((event) => {
        if (event.type === "auto_retry_start" || event.type === "auto_retry_end") autoRetryEvents.push(event.type);
      });
      await session.prompt("hi");
      assert.equal(session.getLastAssistantText(), "third time");
      assert.equal(gateway.requests.length, 3);
      assert.deepEqual(autoRetryEvents, []);
    } finally {
      session.dispose();
      rmSync(dir, { recursive: true, force: true });
    }
  } finally {
    await gateway.close();
  }
});

test("a native Provider built with the lazy openai-completions API factory streams from a local gateway", async () => {
  const gateway = await startGateway((_request, response) => {
    writeSse(response, [chatChunk({ role: "assistant", content: "lazy reply" }, "stop", { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 })]);
  });
  const previous = process.env.ACME_LAZY_KEY;
  process.env.ACME_LAZY_KEY = "lazy-key";
  try {
    const dir = mkdtempSync(join(tmpdir(), "dg31-lazy-"));
    const modelRuntime = await ModelRuntime.create({ authPath: join(dir, "auth.json"), modelsPath: null });
    const provider = createProvider({
      id: "acme-lazy",
      name: "Acme Lazy",
      baseUrl: gateway.baseUrl,
      auth: { apiKey: envApiKeyAuth("Acme lazy key", ["ACME_LAZY_KEY"]) },
      models: [
        {
          id: "lazy-chat",
          name: "Lazy Chat",
          api: "openai-completions",
          provider: "acme-lazy",
          baseUrl: gateway.baseUrl,
          ...baseModel,
        },
      ],
      api: openAICompletionsApi(),
    });
    modelRuntime.registerNativeProvider(provider);
    await modelRuntime.refresh({ allowNetwork: false });
    const model = modelRuntime.getModel("acme-lazy", "lazy-chat");
    assert.ok(model);
    const { session } = await createGatewaySession({ modelRuntime, model, settings: { retry: { enabled: false } } });
    try {
      await session.prompt("hi");
      assert.equal(session.getLastAssistantText(), "lazy reply");
      assert.equal(gateway.requests[0]?.path, "/v1/chat/completions");
      assert.equal(gateway.requests[0]?.headers.authorization, "Bearer lazy-key");
    } finally {
      session.dispose();
      rmSync(dir, { recursive: true, force: true });
    }
  } finally {
    if (previous === undefined) delete process.env.ACME_LAZY_KEY;
    else process.env.ACME_LAZY_KEY = previous;
    await gateway.close();
  }
});