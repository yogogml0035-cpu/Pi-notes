// C2 coverage gaps: manual AgentSession defaults and resume fallback (H01), provider HTTP errors and
// model-level baseUrl (H02), faux usage and manual-compaction queue consumption (H03), child-session
// isolation and abort independence (H06), and the read-only pi-agent-core prompt (architecture).
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { Agent } from "@earendil-works/pi-agent-core";
import {
  fauxAssistantMessage,
  fauxProvider,
  fauxToolCall,
  getCurrentSystemPrompt,
  type Api,
  type AssistantMessage,
  type Model,
} from "@earendil-works/pi-ai";
import {
  AgentSession,
  createAgentSession,
  createExtensionRuntime,
  DefaultResourceLoader,
  type ExtensionFactory,
  ModelRuntime,
  type ResourceLoader,
  SessionManager,
  SettingsManager,
} from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { createHarness } from "./kit.ts";

const zeroCost = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };

function makeTempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

function removeDirs(...dirs: string[]): void {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
}

async function newOfflineSession(
  modelRuntime: ModelRuntime,
  model: Model<Api>,
  dir: string,
  options: { factories?: ExtensionFactory[]; tools?: string[]; systemPrompt?: string; settings?: Parameters<typeof SettingsManager.inMemory>[0] } = {},
) {
  const settingsManager = SettingsManager.inMemory(options.settings ?? {}, { projectTrusted: false });
  const resourceLoader = new DefaultResourceLoader({
    cwd: dir,
    agentDir: dir,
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
    cwd: dir,
    agentDir: dir,
    modelRuntime,
    model,
    resourceLoader,
    tools: options.tools ?? [],
    sessionManager: SessionManager.inMemory(dir),
    settingsManager,
  });
  await session.bindExtensions({ mode: "print" });
  return session;
}

test("a manual AgentSession with initialActiveToolNames omitted activates the four built-in tools and writes no model/thinking entries", async () => {
  const dir = makeTempDir("dg-c2-manual-");
  try {
    const modelRuntime = await ModelRuntime.create({ authPath: join(dir, "auth.json"), modelsPath: null });
    const settingsManager = SettingsManager.inMemory({}, { projectTrusted: false });
    const sessionManager = SessionManager.inMemory(dir);
    const runtime = createExtensionRuntime();
    const resourceLoader: ResourceLoader = {
      getExtensions: () => ({ extensions: [], errors: [], runtime }),
      getSkills: () => ({ skills: [], diagnostics: [] }),
      getPrompts: () => ({ prompts: [], diagnostics: [] }),
      getThemes: () => ({ themes: [], diagnostics: [] }),
      getAgentsFiles: () => ({ agentsFiles: [] }),
      getSystemPrompt: () => "You are a manual-assembly test assistant.",
      getSystemPromptSource: () => undefined,
      getAppendSystemPrompt: () => [],
      getAppendSystemPromptSources: () => [],
      extendResources: () => {},
      reload: async () => {},
    };
    // No model and no thinkingLevel in the initial state: the constructor must not supply either.
    const agent = new Agent({
      initialState: { systemPrompt: "", tools: [], messages: [] },
      streamFn: (requestModel, context, options) => modelRuntime.streamSimple(requestModel, context, options),
    });
    const session = new AgentSession({
      agent,
      sessionManager,
      settingsManager,
      cwd: dir,
      resourceLoader,
      modelRuntime,
    });
    try {
      assert.deepEqual([...session.getActiveToolNames()].sort(), ["bash", "edit", "read", "write"]);
      assert.deepEqual(sessionManager.getEntries(), []);
      assert.equal(session.model?.provider, "unknown");
      assert.equal(session.model?.id, "unknown");
      assert.equal(session.thinkingLevel, "off");
    } finally {
      session.dispose();
    }
  } finally {
    removeDirs(dir);
  }
});

test("a resumed session without model/thinking entries falls back to the settings defaults", async () => {
  const dir = makeTempDir("dg-c2-resume-");
  try {
    const modelRuntime = await ModelRuntime.create({ authPath: join(dir, "auth.json"), modelsPath: null });
    modelRuntime.registerProvider("c2-fallback", {
      name: "C2 Fallback",
      baseUrl: "http://127.0.0.1:1/v1",
      apiKey: "k",
      api: "openai-completions",
      models: [
        {
          id: "fallback-model",
          name: "Fallback Model",
          reasoning: true,
          input: ["text"],
          cost: zeroCost,
          contextWindow: 128000,
          maxTokens: 8192,
        },
      ],
    });
    const settingsManager = SettingsManager.inMemory(
      { defaultProvider: "c2-fallback", defaultModel: "fallback-model", defaultThinkingLevel: "low" },
      { projectTrusted: false },
    );
    // A transcript without model_change / thinking_level_change, as manual assembly leaves it.
    const sessionManager = SessionManager.inMemory(dir);
    sessionManager.appendMessage({ role: "user", content: [{ type: "text", text: "earlier question" }], timestamp: Date.now() });
    sessionManager.appendMessage(fauxAssistantMessage("earlier answer"));
    assert.deepEqual(sessionManager.getEntries().map((entry) => entry.type), ["message", "message"]);

    const resourceLoader = new DefaultResourceLoader({
      cwd: dir,
      agentDir: dir,
      settingsManager,
      noExtensions: true,
      noSkills: true,
      noPromptTemplates: true,
      noThemes: true,
      noContextFiles: true,
    });
    await resourceLoader.reload();
    const { session } = await createAgentSession({
      cwd: dir,
      agentDir: dir,
      modelRuntime,
      resourceLoader,
      sessionManager,
      settingsManager,
      tools: [],
    });
    try {
      assert.equal(session.model?.provider, "c2-fallback");
      assert.equal(session.model?.id, "fallback-model");
      assert.equal(session.thinkingLevel, "low");
    } finally {
      session.dispose();
    }
  } finally {
    removeDirs(dir);
  }
});

test("a child session sees only the task text, not the parent transcript, and survives the parent abort when the signal is not forwarded", async () => {
  const dir = makeTempDir("dg-c2-child-");
  try {
    const modelRuntime = await ModelRuntime.create({ authPath: join(dir, "auth.json"), modelsPath: null });
    const parentFaux = fauxProvider({ provider: "c2-parent", api: "c2-parent-api" });
    const childFaux = fauxProvider({ provider: "c2-child", api: "c2-child-api" });
    modelRuntime.registerNativeProvider(parentFaux.provider);
    modelRuntime.registerNativeProvider(childFaux.provider);

    let childStarted = false;
    let releaseChild!: () => void;
    const childGate = new Promise<void>((resolve) => {
      releaseChild = resolve;
    });
    const childRequests: string[] = [];
    let childSystem = "";
    childFaux.setResponses([
      async (context) => {
        childStarted = true;
        childSystem = getCurrentSystemPrompt(context.messages);
        childRequests.push(...context.messages.map((message) => JSON.stringify(message)));
        await childGate;
        return fauxAssistantMessage("child answer");
      },
    ]);

    const idleDuringTool: boolean[] = [];
    const subagent: ExtensionFactory = (pi) => {
      pi.registerTool({
        name: "delegate_without_relay",
        label: "Delegate without relay",
        description: "Runs a child session and deliberately ignores the abort signal.",
        parameters: Type.Object({ task: Type.String() }),
        execute: async (_toolCallId, params, _signal, _onUpdate, ctx) => {
          idleDuringTool.push(ctx.isIdle());
          const child = await newOfflineSession(modelRuntime, childFaux.getModel(), dir, {
            tools: [],
            systemPrompt: "You are a child agent.",
          });
          try {
            await child.prompt(params.task);
            const last = child.messages.findLast((message) => message.role === "assistant") as AssistantMessage | undefined;
            return { content: [{ type: "text", text: `child:${child.getLastAssistantText()}:${last?.stopReason}` }], details: {} };
          } finally {
            await child.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
            child.dispose();
          }
        },
      });
    };

    const parent = await newOfflineSession(modelRuntime, parentFaux.getModel(), dir, {
      factories: [subagent],
      tools: ["delegate_without_relay"],
      systemPrompt: "You are the parent.",
    });
    try {
      parentFaux.setResponses([
        fauxAssistantMessage([fauxToolCall("delegate_without_relay", { task: "say hello" })]),
        fauxAssistantMessage("parent done"),
      ]);
      const run = parent.prompt("parent only secret question");
      for (let attempt = 0; attempt < 200 && !childStarted; attempt += 1) await new Promise((resolve) => setTimeout(resolve, 10));
      assert.equal(childStarted, true, "the child request never started");

      const aborting = parent.abort();
      await new Promise((resolve) => setTimeout(resolve, 20));
      assert.equal(parent.isStreaming, true, "the parent should still be waiting for the tool");
      releaseChild();
      await aborting;
      await run;

      assert.deepEqual(idleDuringTool, [false]);
      const result = parent.messages.findLast((message) => message.role === "toolResult");
      assert.match(JSON.stringify(result?.content), /child:child answer:stop/);
      const parentLast = parent.messages.findLast((message) => message.role === "assistant");
      assert.equal(parentLast?.role === "assistant" ? parentLast.stopReason : undefined, "aborted");
      assert.equal(childSystem.includes("You are a child agent."), true);
      assert.equal(childSystem.includes("parent only secret question"), false);
      assert.equal(childRequests.some((message) => message.includes("parent only secret question")), false);
      assert.equal(childRequests.some((message) => message.includes("say hello")), true);
      assert.equal(parentFaux.getPendingResponseCount(), 1);
      assert.equal(parentFaux.state.callCount, 1);
    } finally {
      // Releasing here too: if an assertion above failed, the parent would otherwise wait on the gated child until
      // the provider's own timeout, a minute later.
      releaseChild();
      parent.dispose();
    }
  } finally {
    removeDirs(dir);
  }
});

test("a manual compact() consumes responses from the same faux queue as the conversation", async () => {
  const h = await createHarness();
  try {
    h.settingsManager.applyOverrides({ compaction: { enabled: true, reserveTokens: 1, keepRecentTokens: 1 } });
    h.faux.setResponses([
      fauxAssistantMessage(`answer one ${"x".repeat(80)}`),
      fauxAssistantMessage(`answer two ${"x".repeat(80)}`),
    ]);
    await h.session.prompt(`q1 ${"y".repeat(80)}`);
    await h.session.prompt(`q2 ${"y".repeat(80)}`);
    assert.equal(h.faux.getPendingResponseCount(), 0);

    const callsBefore = h.faux.state.callCount;
    h.faux.appendResponses([fauxAssistantMessage("MANUAL SUMMARY"), fauxAssistantMessage("TURN PREFIX SUMMARY")]);
    await h.session.compact();
    assert.equal(h.faux.state.callCount, callsBefore + 2);
    assert.equal(h.faux.getPendingResponseCount(), 0);
    const entry = h.sessionManager.getEntries().find((candidate) => candidate.type === "compaction");
    assert.ok(entry?.type === "compaction");
    assert.equal(entry.summary.includes("MANUAL SUMMARY") || entry.summary.includes("TURN PREFIX SUMMARY"), true);
  } finally {
    h.session.dispose();
    removeDirs(h.agentDir);
  }
});

test("faux derives output tokens from the character count and reports zero cost", async () => {
  const h = await createHarness();
  try {
    const reply = "123456789"; // 9 characters, estimated as ceil(9 / 4) = 3 tokens
    h.faux.setResponses([fauxAssistantMessage(reply)]);
    await h.session.prompt("hi");
    const last = h.session.messages.findLast((message) => message.role === "assistant") as AssistantMessage;
    assert.equal(last.usage.output, Math.ceil(reply.length / 4));
    assert.equal(last.usage.cost.total, 0);
  } finally {
    h.session.dispose();
    removeDirs(h.agentDir);
  }
});

test("pi-agent-core appends a system message to change the prompt because state.systemPrompt is read-only", async () => {
  const faux = fauxProvider();
  let seenSystem = "";
  const agent = new Agent({
    initialState: { systemPrompt: "BASE PROMPT", model: faux.getModel() },
    streamFn: faux.provider.streamSimple.bind(faux.provider),
  });
  faux.setResponses([
    (context) => {
      seenSystem = getCurrentSystemPrompt(context.messages);
      return fauxAssistantMessage("ok");
    },
  ]);
  assert.equal(agent.state.systemPrompt, "BASE PROMPT");
  assert.throws(() => {
    (agent.state as unknown as { systemPrompt: string }).systemPrompt = "CHANGED";
  }, TypeError);
  agent.state.messages.push({ role: "system", content: "EXTRA RULE", timestamp: Date.now() });
  await agent.prompt("hi");
  assert.equal(seenSystem.includes("BASE PROMPT"), true);
  assert.equal(seenSystem.includes("EXTRA RULE"), true);
});

test("a custom model's own baseUrl sends its requests to that gateway when the provider has none", async () => {
  const dir = makeTempDir("dg-c2-baseurl-");
  const paths: string[] = [];
  const server = createServer((request, response) => {
    paths.push(request.url ?? "");
    const chunk = (delta: Record<string, unknown>, finishReason: string | null) => ({
      id: "chatcmpl-c2",
      object: "chat.completion.chunk",
      created: 1,
      model: "model-url",
      choices: [{ index: 0, delta, finish_reason: finishReason }],
    });
    const events = [chunk({ role: "assistant", content: "from the model url" }, null), chunk({}, "stop")];
    response.writeHead(200, { "content-type": "text/event-stream", connection: "close" });
    for (const event of events) response.write(`data: ${JSON.stringify(event)}\n\n`);
    response.end("data: [DONE]\n\n");
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  assert.ok(address && typeof address === "object");
  try {
    const modelRuntime = await ModelRuntime.create({ authPath: join(dir, "auth.json"), modelsPath: null });
    modelRuntime.registerProvider("c2-model-url", {
      name: "C2 Model URL",
      apiKey: "k",
      api: "openai-completions",
      models: [
        {
          id: "model-url",
          name: "Model URL",
          baseUrl: `http://127.0.0.1:${address.port}/v1`,
          reasoning: false,
          input: ["text"],
          cost: zeroCost,
          contextWindow: 128000,
          maxTokens: 8192,
        },
      ],
    });
    const model = modelRuntime.getModel("c2-model-url", "model-url");
    assert.equal(model?.baseUrl, `http://127.0.0.1:${address.port}/v1`);
    const session = await newOfflineSession(modelRuntime, model, dir);
    try {
      await session.prompt("hi");
      assert.equal(session.getLastAssistantText(), "from the model url");
    } finally {
      session.dispose();
    }
    assert.deepEqual(paths, ["/v1/chat/completions"], "the request went to the model's own baseUrl, not to any provider default");
    modelRuntime.unregisterProvider("c2-model-url");
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    removeDirs(dir);
  }
});

test("HTTP 401 and 500 responses become error assistant messages without rejecting prompt()", async () => {
  const dir = makeTempDir("dg-c2-http-");
  const statuses = [401, 500];
  const server = createServer((_request, response) => {
    const status = statuses.shift() ?? 500;
    response.writeHead(status, { "content-type": "application/json", connection: "close" });
    response.end(JSON.stringify({ error: { message: `c2 status ${status}` } }));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  assert.ok(address && typeof address === "object");
  try {
    const modelRuntime = await ModelRuntime.create({ authPath: join(dir, "auth.json"), modelsPath: null });
    modelRuntime.registerProvider("c2-http", {
      name: "C2 HTTP",
      baseUrl: `http://127.0.0.1:${address.port}/v1`,
      apiKey: "k",
      api: "openai-completions",
      models: [
        {
          id: "http-model",
          name: "HTTP Model",
          reasoning: false,
          input: ["text"],
          cost: zeroCost,
          contextWindow: 128000,
          maxTokens: 8192,
        },
      ],
    });
    const model = modelRuntime.getModel("c2-http", "http-model");
    assert.ok(model);

    for (const status of [401, 500]) {
      const session = await newOfflineSession(modelRuntime, model, dir, {
        settings: { retry: { enabled: false, provider: { maxRetries: 0, maxRetryDelayMs: 0 } } },
      });
      try {
        await session.prompt("hi");
        const last = session.messages.findLast((message) => message.role === "assistant");
        assert.equal(last?.role === "assistant" ? last.stopReason : undefined, "error");
        assert.match(last?.role === "assistant" ? (last.errorMessage ?? "") : "", new RegExp(String(status)));
      } finally {
        session.dispose();
      }
    }
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    removeDirs(dir);
  }
});