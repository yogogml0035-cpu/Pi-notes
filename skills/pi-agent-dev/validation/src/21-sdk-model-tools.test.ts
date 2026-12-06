// ModelRuntime catalog/auth behavior and tool-definition semantics: exposure, activation, factories, execute args.
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { Type } from "typebox";
import { fauxAssistantMessage, fauxProvider, fauxToolCall, getCurrentTools, InMemoryCredentialStore, InMemoryModelsStore } from "@earendil-works/pi-ai";
import type { ToolResultMessage } from "@earendil-works/pi-ai";
import {
  createAgentSession,
  createBashTool,
  createBashToolDefinition,
  createCodingTools,
  createEditTool,
  createReadOnlyTools,
  createReadTool,
  createReadToolDefinition,
  createWriteTool,
  ModelRegistry,
  ModelRuntime,
  SessionManager,
  type CreateModelRuntimeOptions,
  type ExtensionFactory,
  type ProviderModelConfig,
  type ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import { createHarness, type Harness } from "./kit.ts";

function tempDir(prefix = "pi-agent-dev-runtime-"): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

async function isolatedRuntime(extra: CreateModelRuntimeOptions = {}): Promise<{ runtime: ModelRuntime; dir: string }> {
  const dir = tempDir();
  const runtime = await ModelRuntime.create({
    authPath: join(dir, "auth.json"),
    modelsPath: null,
    refreshOnCreate: false,
    ...extra,
  });
  return { runtime, dir };
}

function chatModel(id: string): ProviderModelConfig {
  return {
    type: "chat",
    id,
    name: id,
    reasoning: false,
    input: ["text"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 128000,
    maxTokens: 8192,
  };
}

function lastToolResult(h: Harness): ToolResultMessage {
  const last = h.session.messages.findLast((message) => message.role === "toolResult");
  assert.ok(last && last.role === "toolResult", "expected a tool result");
  return last as ToolResultMessage;
}

test("ModelRuntime.create reads models.json from modelsPath and modelsPath: null omits it", async () => {
  const dir = tempDir();
  const modelsPath = join(dir, "models.json");
  writeFileSync(
    modelsPath,
    JSON.stringify({
      providers: {
        acme: { baseUrl: "http://127.0.0.1:9/v1", api: "openai-completions", apiKey: "dummy", models: [{ id: "acme-chat" }] },
      },
    }),
  );
  const withFile = await ModelRuntime.create({
    authPath: join(dir, "auth.json"),
    modelsPath,
    modelsStore: new InMemoryModelsStore(),
    refreshOnCreate: false,
  });
  const model = withFile.getModel("acme", "acme-chat");
  assert.ok(model);
  assert.equal(model.api, "openai-completions");
  assert.equal(model.maxTokens, 16384); // filled from the model defaults
  assert.ok(withFile.getModels().length > 1000); // the bundled catalog is still there

  const withoutFile = await ModelRuntime.create({ authPath: join(dir, "auth-2.json"), modelsPath: null, refreshOnCreate: false });
  assert.equal(withoutFile.getModel("acme", "acme-chat"), undefined);
});

test("create() materializes the auth file at authPath", async () => {
  const dir = tempDir();
  const authPath = join(dir, "auth.json");
  await ModelRuntime.create({ authPath, modelsPath: null, refreshOnCreate: false });
  assert.equal(existsSync(authPath), true);
});

test("registerProvider adds models and auth; unregisterProvider removes both", async () => {
  const { runtime } = await isolatedRuntime();
  runtime.registerProvider("acme", {
    name: "Acme",
    baseUrl: "http://127.0.0.1:9/v1",
    apiKey: "sk-acme",
    api: "openai-completions",
    models: [chatModel("acme-chat")],
  });
  assert.equal(runtime.getRegisteredProviderConfig("acme")?.apiKey, "sk-acme");
  assert.deepEqual(runtime.getRegisteredProviderIds(), ["acme"]);

  const model = runtime.getModel("acme", "acme-chat");
  assert.ok(model);
  assert.equal(model.provider, "acme");
  assert.equal(model.api, "openai-completions");

  await runtime.refresh({ allowNetwork: false });
  assert.equal(runtime.hasConfiguredAuth("acme"), true);
  const auth = await runtime.getAuth("acme");
  assert.equal(auth?.auth.apiKey, "sk-acme");
  assert.ok((await runtime.getAvailable()).some((candidate) => candidate.provider === "acme" && candidate.id === "acme-chat"));

  runtime.unregisterProvider("acme");
  assert.equal(runtime.getModel("acme", "acme-chat"), undefined);
  assert.deepEqual(runtime.getRegisteredProviderIds(), []);
});

test("a runtime API key configures a provider without persisting it, and removal reverts it", async () => {
  const { runtime, dir } = await isolatedRuntime();
  runtime.registerProvider("runtime-key", {
    baseUrl: "http://127.0.0.1:9/v1",
    api: "openai-completions",
    models: [chatModel("runtime-chat")],
  });
  await runtime.refresh({ allowNetwork: false });
  assert.equal(runtime.hasConfiguredAuth("runtime-key"), false);

  await runtime.setRuntimeApiKey("runtime-key", "sk-runtime");
  assert.equal(runtime.hasConfiguredAuth("runtime-key"), true);
  assert.equal((await runtime.getAuth("runtime-key"))?.auth.apiKey, "sk-runtime");
  assert.deepEqual(await runtime.listCredentials(), [{ providerId: "runtime-key", type: "api_key" }]);
  // The override is in memory only: the auth file is untouched.
  assert.equal(existsSync(join(dir, "auth.json")) && readFileSync(join(dir, "auth.json"), "utf8"), "{}");

  await runtime.removeRuntimeApiKey("runtime-key");
  assert.equal(runtime.hasConfiguredAuth("runtime-key"), false);
  assert.deepEqual(await runtime.listCredentials(), []);
});

test("an InMemoryCredentialStore supplies stored credentials and listCredentials reports metadata", async () => {
  const store = new InMemoryCredentialStore();
  await store.modify("acme", async () => ({ type: "api_key", key: "stored-key" }));
  const { runtime } = await isolatedRuntime({ credentials: store });
  runtime.registerProvider("acme", {
    baseUrl: "http://127.0.0.1:9/v1",
    api: "openai-completions",
    models: [chatModel("acme-chat")],
  });
  await runtime.refresh({ allowNetwork: false });
  assert.equal(runtime.hasConfiguredAuth("acme"), true);
  assert.equal((await runtime.getAuth("acme"))?.auth.apiKey, "stored-key");
  assert.deepEqual(await runtime.listCredentials(), [{ providerId: "acme", type: "api_key" }]);
});

test("registerNativeProvider exposes models synchronously; availability settles after refresh", async () => {
  const { runtime } = await isolatedRuntime();
  const faux = fauxProvider();
  runtime.registerNativeProvider(faux.provider);
  const model = faux.getModel();

  assert.ok(runtime.getModel(model.provider, model.id));
  assert.equal(runtime.getRegisteredNativeProvider(model.provider), faux.provider);
  assert.ok(runtime.getModels(model.provider).length > 0);

  await runtime.refresh({ allowNetwork: false });
  assert.equal(runtime.hasConfiguredAuth(model.provider), true);
  assert.ok((await runtime.getAvailable()).some((candidate) => candidate.provider === model.provider && candidate.id === model.id));
  assert.ok(runtime.getAvailableSnapshot().some((candidate) => candidate.provider === model.provider && candidate.id === model.id));
});

test("ModelRegistry is a synchronous facade with no create(); the main entry hides AuthStorage and tool-selection helpers", async () => {
  const { runtime } = await isolatedRuntime();
  const registry = new ModelRegistry(runtime);
  await registry.refresh({ allowNetwork: false });

  assert.equal((ModelRegistry as unknown as { create?: unknown }).create, undefined);
  assert.equal(registry.find("anthropic", "claude-opus-4-5")?.id, "claude-opus-4-5");
  assert.ok(registry.getModelsOfType("chat").length > 0);
  assert.equal(registry.getProvider("anthropic")?.id, "anthropic");
  assert.equal(registry.hasConfiguredAuth(runtime.getModel("anthropic", "claude-opus-4-5")!), false);

  const pi = await import("@earendil-works/pi-coding-agent");
  for (const name of [
    "ModelRuntime",
    "ModelRegistry",
    "readStoredCredential",
    "createReadTool",
    "createBashTool",
    "createReadToolDefinition",
    "createBashToolDefinition",
    "createCodingTools",
    "createReadOnlyTools",
    "defineTool",
    "wrapRegisteredTool",
    "wrapRegisteredTools",
    "isReadToolResult",
  ]) {
    assert.equal(name in pi, true, name);
  }
  for (const name of [
    "AuthStorage",
    "DEFAULT_TOOL_NAMES",
    "getToolListError",
    "applyToolModifiers",
    "allToolNames",
    "createToolDefinition",
    "createTool",
    "createAllTools",
    "createAllToolDefinitions",
    "createCodingToolDefinitions",
    "createReadOnlyToolDefinitions",
  ]) {
    assert.equal(name in pi, false, name);
  }
  const ai = await import("@earendil-works/pi-ai");
  assert.equal("getModel" in ai, false);
  assert.equal("InMemoryCredentialStore" in ai, true);
});

const exposureFactory: ExtensionFactory = (pi) => {
  pi.registerTool({
    name: "caller",
    label: "Caller",
    description: "Calls the other tools through ctx.executeTool().",
    parameters: Type.Object({}),
    execute: async (_toolCallId, _params, _signal, _onUpdate, ctx) => {
      const worker = await ctx.executeTool("worker", {});
      const deferred = await ctx.executeTool("worker_deferred", {});
      const modelOnly = await ctx.executeTool("model_only", {});
      return {
        content: [
          {
            type: "text",
            text: `worker:${worker.isError ? "ERR" : "OK"} deferred:${deferred.isError ? "ERR" : "OK"} modelOnly:${modelOnly.isError ? "ERR" : "OK"}`,
          },
        ],
        details: {},
      };
    },
  });
  pi.registerTool({
    name: "worker",
    label: "Worker",
    description: "Reachable through codemode only.",
    exposure: "codemode",
    parameters: Type.Object({}),
    execute: async () => ({ content: [{ type: "text", text: "worker-ok" }], details: {} }),
  });
  pi.registerTool({
    name: "worker_deferred",
    label: "Worker deferred",
    description: "Reachable through codemode and tool search.",
    exposure: "deferred",
    parameters: Type.Object({}),
    execute: async () => ({ content: [{ type: "text", text: "deferred-ok" }], details: {} }),
  });
  pi.registerTool({
    name: "model_only",
    label: "Model only",
    description: "Declared to the model but never callable from other tools.",
    exposure: "model-only",
    parameters: Type.Object({}),
    execute: async () => ({ content: [{ type: "text", text: "model-only-ok" }], details: {} }),
  });
  pi.registerTool({
    name: "hidden_tool",
    label: "Hidden",
    description: "Registered but unreachable.",
    exposure: "hidden",
    parameters: Type.Object({}),
    execute: async () => ({ content: [{ type: "text", text: "hidden-ok" }], details: {} }),
  });
};

test("exposure decides declaration and ctx.executeTool reachability; hidden cannot be activated", async () => {
  const h = await createHarness({ factories: [exposureFactory] });
  assert.deepEqual(h.session.getActiveToolNames().sort(), ["bash", "caller", "edit", "model_only", "read", "write"]);
  const callable = h.session.getCallableToolNames();
  assert.equal(callable.includes("worker"), true);
  assert.equal(callable.includes("worker_deferred"), true);
  assert.equal(callable.includes("caller"), true);
  assert.equal(callable.includes("model_only"), false);
  assert.equal(callable.includes("hidden_tool"), false);

  const declared: string[] = [];
  h.faux.setResponses([
    (context) => {
      declared.push(...getCurrentTools(context.messages).map((tool) => tool.name));
      return fauxAssistantMessage([fauxToolCall("caller", {})]);
    },
    fauxAssistantMessage("done"),
  ]);
  await h.session.prompt("go");
  assert.equal(declared.includes("worker"), false);
  assert.equal(declared.includes("worker_deferred"), false);
  assert.equal(declared.includes("model_only"), true);
  assert.match(JSON.stringify(lastToolResult(h).content), /worker:OK deferred:OK modelOnly:ERR/);

  h.session.setActiveToolsByName(["hidden_tool"]);
  assert.deepEqual(h.session.getActiveToolNames(), []); // it replaces the active set; the hidden name itself is ignored
  assert.equal(h.session.getCallableToolNames().includes("hidden_tool"), false);
  assert.equal(h.session.getAllTools().some((tool) => tool.name === "hidden_tool"), true);
  h.session.dispose();
});

test("defaultActive: false keeps a tool registered but undeclared until named", async () => {
  const optIn: ExtensionFactory = (pi) => {
    pi.registerTool({
      name: "opt_in",
      label: "Opt in",
      description: "Only active when named.",
      defaultActive: false,
      parameters: Type.Object({}),
      execute: async () => ({ content: [{ type: "text", text: "ok" }], details: {} }),
    });
  };
  const byDefault = await createHarness({ factories: [optIn] });
  assert.equal(byDefault.session.getActiveToolNames().includes("opt_in"), false);
  assert.equal(byDefault.session.getAllTools().some((tool) => tool.name === "opt_in"), true);
  byDefault.session.dispose();

  const named = await createHarness({ factories: [optIn], tools: ["opt_in"] });
  assert.deepEqual(named.session.getActiveToolNames(), ["opt_in"]);
  named.session.dispose();
});

test("a tools entry ending in * is a wildcard over registered tool names", async () => {
  const many: ExtensionFactory = (pi) => {
    for (const name of ["biz_one", "biz_two", "other_tool"]) {
      pi.registerTool({
        name,
        label: name,
        description: name,
        parameters: Type.Object({}),
        execute: async () => ({ content: [{ type: "text", text: "ok" }], details: {} }),
      });
    }
  };
  const h = await createHarness({ factories: [many], tools: ["biz_*"] });
  assert.deepEqual(h.session.getActiveToolNames().sort(), ["biz_one", "biz_two"]);
  h.session.dispose();
});

async function registeredToolNames(tools: string[] | undefined, customTools: ToolDefinition[]): Promise<string[]> {
  const h = await createHarness({ bind: false });
  const { session } = await createAgentSession({
    cwd: h.agentDir,
    agentDir: h.agentDir,
    modelRuntime: h.modelRuntime,
    model: h.faux.getModel(),
    resourceLoader: h.resourceLoader,
    settingsManager: h.settingsManager,
    sessionManager: SessionManager.inMemory(h.agentDir),
    ...(tools ? { tools } : {}),
    customTools,
  });
  const names = session.getAllTools().map((tool) => tool.name).sort();
  session.dispose();
  h.session.dispose();
  return names;
}

const customTool: ToolDefinition = {
  name: "custom_one",
  label: "Custom one",
  description: "Registered through customTools.",
  parameters: Type.Object({}),
  execute: async () => ({ content: [{ type: "text", text: "ok" }], details: {} }),
};

test("customTools are added alongside built-ins and are filtered by the tools allowlist", async () => {
  assert.deepEqual(await registeredToolNames(undefined, [customTool]), [
    "bash",
    "custom_one",
    "edit",
    "find",
    "grep",
    "ls",
    "powershell",
    "read",
    "write",
  ]);
  assert.deepEqual(await registeredToolNames(["read", "custom_one"], [customTool]), ["custom_one", "read"]);
  assert.deepEqual(await registeredToolNames(["read"], [customTool]), ["read"]);
});

test("built-in factories and definition factories expose the documented tool names", () => {
  const cwd = tempDir();
  assert.deepEqual(createCodingTools(cwd).map((tool) => tool.name), ["read", "bash", "edit", "write"]);
  assert.deepEqual(createReadOnlyTools(cwd).map((tool) => tool.name), ["read", "grep", "find", "ls"]);
  assert.equal(createReadTool(cwd).name, "read");
  assert.equal(createBashTool(cwd).name, "bash");
  assert.equal(createEditTool(cwd).name, "edit");
  assert.equal(createWriteTool(cwd).name, "write");
  assert.equal(createReadToolDefinition(cwd).name, "read");
  assert.equal(createBashToolDefinition(cwd).name, "bash");
  assert.equal(createReadToolDefinition(cwd).exposure ?? "direct", "direct");
});

test("the built-in read tool resolves relative paths against the session cwd", async () => {
  const h = await createHarness({ tools: ["read"] });
  writeFileSync(join(h.agentDir, "note.txt"), "hello from cwd");
  h.faux.setResponses([fauxAssistantMessage([fauxToolCall("read", { path: "note.txt" })]), fauxAssistantMessage("done")]);
  await h.session.prompt("read it");
  const result = lastToolResult(h);
  assert.equal(result.toolName, "read");
  assert.equal(result.isError, false);
  assert.match(JSON.stringify(result.content), /hello from cwd/);
  h.session.dispose();
});

test("built-in read and write accept absolute paths outside the session cwd", async () => {
  const outside = tempDir("pi-agent-dev-outside-");
  const readable = join(outside, "secret.txt");
  const writable = join(outside, "nested", "written.txt");
  writeFileSync(readable, "outside the cwd");
  const h = await createHarness({ tools: ["read", "write"] });

  h.faux.setResponses([fauxAssistantMessage([fauxToolCall("read", { path: readable })]), fauxAssistantMessage("done")]);
  await h.session.prompt("read it");
  assert.match(JSON.stringify(lastToolResult(h).content), /outside the cwd/);

  h.faux.setResponses([
    fauxAssistantMessage([fauxToolCall("write", { path: writable, content: "written outside" })]),
    fauxAssistantMessage("done"),
  ]);
  await h.session.prompt("write it");
  assert.equal(lastToolResult(h).isError, false);
  assert.equal(readFileSync(writable, "utf8"), "written outside");
  h.session.dispose();
});

const probeFactory: ExtensionFactory = (pi) => {
  pi.registerTool({
    name: "args_probe",
    label: "Args probe",
    description: "Reports the execute() arguments and the result split.",
    parameters: Type.Object({ text: Type.String() }),
    execute: async (toolCallId, params, signal, onUpdate, ctx) => {
      onUpdate?.({ content: [{ type: "text", text: "partial" }], details: { partial: true } });
      return {
        content: [
          {
            type: "text",
            text: JSON.stringify({
              toolCallId: typeof toolCallId === "string" && toolCallId.length > 0,
              params: params.text,
              signal: signal instanceof AbortSignal,
              onUpdate: typeof onUpdate === "function",
              executeTool: typeof ctx.executeTool === "function",
              cwd: ctx.cwd,
            }),
          },
        ],
        details: { hostOnly: "not sent to the model" },
      };
    },
  });
};

test("execute() receives toolCallId, typed params, an AbortSignal, onUpdate, and the extension tool context", async () => {
  const h = await createHarness({ factories: [probeFactory], tools: ["args_probe"] });
  h.faux.setResponses([fauxAssistantMessage([fauxToolCall("args_probe", { text: "hello" })]), fauxAssistantMessage("done")]);
  await h.session.prompt("go");
  const result = lastToolResult(h);
  const payload = JSON.parse((result.content[0] as { type: "text"; text: string }).text) as Record<string, unknown>;
  assert.deepEqual(payload, {
    toolCallId: true,
    params: "hello",
    signal: true,
    onUpdate: true,
    executeTool: true,
    cwd: h.agentDir,
  });
  assert.deepEqual(result.details, { hostOnly: "not sent to the model" });
  assert.equal(JSON.stringify(result.content).includes("not sent to the model"), false);
  h.session.dispose();
});