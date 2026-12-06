// createAgentSession defaults, the AgentSession surface, and AgentSessionRuntime replacements.
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { test } from "node:test";
import { fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai";
import {
  type CreateAgentSessionRuntimeFactory,
  createAgentSession,
  createAgentSessionFromServices,
  createAgentSessionRuntime,
  createAgentSessionServices,
  DefaultResourceLoader,
  type ExtensionFactory,
  ModelRuntime,
  SessionManager,
  SettingsManager,
} from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { captureNextRequest, createHarness, type Harness } from "./kit.ts";

function runtimeFactoryFor(h: Harness, factory: ExtensionFactory | undefined): CreateAgentSessionRuntimeFactory {
  return async ({ cwd, sessionManager, sessionStartEvent }) => {
    const services = await createAgentSessionServices({
      cwd,
      agentDir: h.agentDir,
      modelRuntime: h.modelRuntime,
      settingsManager: SettingsManager.inMemory({}, { projectTrusted: false }),
      resourceLoaderOptions: {
        noExtensions: true,
        noSkills: true,
        noPromptTemplates: true,
        noThemes: true,
        noContextFiles: true,
        systemPromptOverride: () => "You are a test assistant.",
        appendSystemPromptOverride: () => [],
        agentsFilesOverride: () => ({ agentsFiles: [] }),
        ...(factory ? { extensionFactories: [factory] } : {}),
      },
    });
    return {
      ...(await createAgentSessionFromServices({ services, sessionManager, sessionStartEvent, model: h.faux.getModel(), tools: [] })),
      services,
      diagnostics: services.diagnostics,
    };
  };
}

// ---- createAgentSession ---------------------------------------------------------------

test("createAgentSession reports no fallback message for an explicit model, and the no-models message when nothing can be selected", async () => {
  const h = await createHarness();
  const explicit = await createAgentSession({
    cwd: h.agentDir,
    agentDir: h.agentDir,
    modelRuntime: h.modelRuntime,
    model: h.faux.getModel(),
    resourceLoader: h.resourceLoader,
    tools: [],
    sessionManager: SessionManager.inMemory(h.agentDir),
    settingsManager: h.settingsManager,
  });
  assert.equal(explicit.modelFallbackMessage, undefined);
  assert.deepEqual(explicit.extensionsResult.extensions, []);
  assert.deepEqual(explicit.extensionsResult.errors, []);
  explicit.session.dispose();

  const automatic = await createAgentSession({
    cwd: h.agentDir,
    agentDir: h.agentDir,
    modelRuntime: h.modelRuntime,
    resourceLoader: h.resourceLoader,
    tools: [],
    sessionManager: SessionManager.inMemory(h.agentDir),
    settingsManager: h.settingsManager,
  });
  // The faux provider has no configured credential, so nothing is selected automatically.
  assert.match(automatic.modelFallbackMessage ?? "", /No models available/);
  assert.equal(automatic.session.model?.provider, "unknown");
  await assert.rejects(automatic.session.prompt("hi"), /No API key found for the selected model/);
  automatic.session.dispose();
  h.session.dispose();
});

test("createAgentSession reports no fallback message when it selects a model on its own", async () => {
  const agentDir = mkdtempSync(join(tmpdir(), "pi-agent-dev-automatic-"));
  try {
    const runtime = await ModelRuntime.create({ authPath: join(agentDir, "auth.json"), modelsPath: null });
    const faux = fauxProvider({ provider: "faux-automatic", api: "faux-api" });
    runtime.registerNativeProvider(faux.provider);
    await runtime.refresh({ allowNetwork: false });
    const settingsManager = SettingsManager.inMemory({}, { projectTrusted: false });
    const loader = new DefaultResourceLoader({
      cwd: agentDir,
      agentDir,
      settingsManager,
      noExtensions: true,
      noSkills: true,
      noPromptTemplates: true,
      noThemes: true,
      noContextFiles: true,
    });
    await loader.reload();

    const created = await createAgentSession({
      cwd: agentDir,
      agentDir,
      modelRuntime: runtime,
      resourceLoader: loader,
      tools: [],
      sessionManager: SessionManager.inMemory(agentDir),
      settingsManager,
    });

    assert.equal(created.modelFallbackMessage, undefined, "nothing to report when a model was found");
    assert.equal(created.session.model?.provider, "faux-automatic");
    created.session.dispose();
  } finally {
    rmSync(agentDir, { recursive: true, force: true });
  }
});

test("a resumed session whose recorded model is gone reports 'Could not restore model'; with no usable model that message is replaced by the no-models one", async () => {
  const agentDir = mkdtempSync(join(tmpdir(), "pi-agent-dev-restore-"));
  const earlier = () => {
    const manager = SessionManager.inMemory(agentDir);
    // A session counts as existing once it holds a message; the model is recorded in a model_change entry.
    manager.appendMessage({ role: "user", content: "earlier question", timestamp: Date.now() });
    manager.appendModelChange("gone-provider", "gone-model");
    return manager;
  };
  try {
    const runtime = await ModelRuntime.create({ authPath: join(agentDir, "auth.json"), modelsPath: null });
    const faux = fauxProvider({ provider: "faux-restore", api: "faux-api" });
    runtime.registerNativeProvider(faux.provider);
    await runtime.refresh({ allowNetwork: false });
    const settingsManager = SettingsManager.inMemory({}, { projectTrusted: false });
    const loader = new DefaultResourceLoader({
      cwd: agentDir,
      agentDir,
      settingsManager,
      noExtensions: true,
      noSkills: true,
      noPromptTemplates: true,
      noThemes: true,
      noContextFiles: true,
    });
    await loader.reload();
    const resumed = await createAgentSession({
      cwd: agentDir,
      agentDir,
      modelRuntime: runtime,
      resourceLoader: loader,
      tools: [],
      sessionManager: earlier(),
      settingsManager,
    });
    assert.equal(
      resumed.modelFallbackMessage,
      `Could not restore model gone-provider/gone-model. Using faux-restore/${faux.getModel().id}`,
    );
    assert.equal(resumed.session.model?.provider, "faux-restore");
    resumed.session.dispose();
  } finally {
    rmSync(agentDir, { recursive: true, force: true });
  }

  // The harness runtime has no credential for its provider, so nothing can take the recorded model's place.
  const h = await createHarness();
  const nowhere = await createAgentSession({
    cwd: h.agentDir,
    agentDir: h.agentDir,
    modelRuntime: h.modelRuntime,
    resourceLoader: h.resourceLoader,
    tools: [],
    sessionManager: earlier(),
    settingsManager: h.settingsManager,
  });
  assert.match(nowhere.modelFallbackMessage ?? "", /No models available/);
  assert.doesNotMatch(nowhere.modelFallbackMessage ?? "", /Could not restore/);
  nowhere.session.dispose();
  h.session.dispose();
});

test("createAgentSession does not reload a supplied resourceLoader; bindExtensions needs the loaded result", async () => {
  const agentDir = mkdtempSync(join(tmpdir(), "pi-agent-dev-loader-"));
  const modelRuntime = await ModelRuntime.create({ authPath: join(agentDir, "auth.json"), modelsPath: null });
  const faux = fauxProvider();
  modelRuntime.registerNativeProvider(faux.provider);
  const settingsManager = SettingsManager.inMemory({}, { projectTrusted: false });
  const factories: string[] = [];
  const resourceLoader = new DefaultResourceLoader({
    cwd: agentDir,
    agentDir,
    settingsManager,
    noExtensions: true,
    noSkills: true,
    noPromptTemplates: true,
    noThemes: true,
    noContextFiles: true,
    extensionFactories: [
      () => {
        factories.push("ran");
      },
    ],
  });

  const { session, extensionsResult } = await createAgentSession({
    cwd: agentDir,
    agentDir,
    modelRuntime,
    model: faux.getModel(),
    resourceLoader,
    tools: [],
    sessionManager: SessionManager.inMemory(agentDir),
    settingsManager,
  });
  assert.deepEqual(factories, []);
  assert.deepEqual(extensionsResult.extensions, []);
  await session.bindExtensions({ mode: "print" });
  assert.deepEqual(factories, []);
  await resourceLoader.reload();
  assert.deepEqual(factories, ["ran"]);
  session.dispose();
});

test("sessionStartEvent is metadata for bindExtensions, not something createAgentSession emits", async () => {
  const seen: string[] = [];
  const factory: ExtensionFactory = (pi) => {
    pi.on("session_start", (event) => {
      seen.push(`${event.reason}:${event.previousSessionFile ?? ""}`);
    });
  };
  const h = await createHarness({ factories: [factory], bind: false });
  const { session } = await createAgentSession({
    cwd: h.agentDir,
    agentDir: h.agentDir,
    modelRuntime: h.modelRuntime,
    model: h.faux.getModel(),
    resourceLoader: h.resourceLoader,
    tools: [],
    sessionManager: SessionManager.inMemory(h.agentDir),
    settingsManager: h.settingsManager,
    sessionStartEvent: { type: "session_start", reason: "resume", previousSessionFile: "/tmp/previous-session.jsonl" },
  });
  assert.deepEqual(seen, []);
  await session.bindExtensions({ mode: "print" });
  assert.deepEqual(seen, ["resume:/tmp/previous-session.jsonl"]);
  session.dispose();
  h.session.dispose();
});

test("cwd defaults to the session manager's cwd when the option is omitted", async () => {
  const h = await createHarness();
  const virtualCwd = join(h.agentDir, "workspace");
  let seen = "";
  const factory: ExtensionFactory = (pi) => {
    pi.on("session_start", (_event, ctx) => {
      seen = ctx.cwd;
    });
  };
  const resourceLoader = new DefaultResourceLoader({
    cwd: virtualCwd,
    agentDir: h.agentDir,
    settingsManager: h.settingsManager,
    noExtensions: true,
    noSkills: true,
    noPromptTemplates: true,
    noThemes: true,
    noContextFiles: true,
    extensionFactories: [factory],
  });
  await resourceLoader.reload();
  const sessionManager = SessionManager.inMemory(virtualCwd);
  const { session } = await createAgentSession({
    agentDir: h.agentDir,
    modelRuntime: h.modelRuntime,
    model: h.faux.getModel(),
    resourceLoader,
    tools: [],
    sessionManager,
    settingsManager: h.settingsManager,
  });
  await session.bindExtensions({ mode: "print" });
  assert.equal(seen, sessionManager.getCwd());
  session.dispose();
  h.session.dispose();
});

// ---- AgentSession surface -------------------------------------------------------------

test("prompt(text, { streamingBehavior }) queues during a run instead of rejecting", async () => {
  const h = await createHarness({ faux: { tokensPerSecond: 2000 } });
  h.faux.setResponses([fauxAssistantMessage("x".repeat(400_000)), fauxAssistantMessage("done")]);
  const run = h.session.prompt("go");
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(h.session.isStreaming, true);
  await h.session.prompt("steer me", { streamingBehavior: "steer" });
  assert.deepEqual([...h.session.getSteeringMessages()], ["steer me"]);
  assert.equal(h.session.pendingMessageCount, 1);
  assert.deepEqual(h.session.clearQueue(), { steering: ["steer me"], followUp: [] });
  assert.equal(h.session.pendingMessageCount, 0);
  await h.session.abort();
  await run;
  h.session.dispose();
});

test("steer() returns 'handled' when an input handler consumes the text", async () => {
  const consumer: ExtensionFactory = (pi) => {
    pi.on("input", (event) => (event.text === "drop" ? { action: "handled" } : undefined));
  };
  const h = await createHarness({ factories: [consumer], faux: { tokensPerSecond: 2000 } });
  h.faux.setResponses([fauxAssistantMessage("x".repeat(400_000))]);
  const run = h.session.prompt("go");
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(await h.session.steer("drop"), "handled");
  assert.equal(h.session.pendingMessageCount, 0);
  await h.session.abort();
  await run;
  h.session.dispose();
});

test("setModel records model_change; setThinkingLevel clamps to the model", async () => {
  const h = await createHarness({ faux: { models: [{ id: "faux-plain" }, { id: "faux-reasoning", reasoning: true }] } });
  const reasoning = h.faux.getModel("faux-reasoning");
  const plain = h.faux.getModel("faux-plain");
  assert.ok(reasoning);
  assert.ok(plain);
  await h.session.setModel(reasoning);
  assert.equal(h.session.model?.id, "faux-reasoning");
  const modelChanges = h.sessionManager.getBranch().filter((entry) => entry.type === "model_change");
  assert.equal(modelChanges.at(-1)?.modelId, "faux-reasoning");

  h.session.setThinkingLevel("high");
  assert.equal(h.session.thinkingLevel, "high");
  const thinkingChanges = h.sessionManager.getBranch().filter((entry) => entry.type === "thinking_level_change");
  assert.equal(thinkingChanges.at(-1)?.thinkingLevel, "high");

  await h.session.setModel(plain);
  assert.equal(h.session.thinkingLevel, "off");
  h.session.dispose();
});

test("setActiveToolsByName changes the next request; callable tools include codemode ones", async () => {
  const tools: ExtensionFactory = (pi) => {
    pi.registerTool({
      name: "marker",
      label: "Marker",
      description: "Active direct tool.",
      parameters: Type.Object({}),
      execute: async () => ({ content: [{ type: "text", text: "marker" }], details: {} }),
    });
    pi.registerTool({
      name: "hidden_exec",
      label: "Hidden",
      description: "Codemode-only tool.",
      exposure: "codemode",
      parameters: Type.Object({}),
      execute: async () => ({ content: [{ type: "text", text: "hidden" }], details: {} }),
    });
  };
  const h = await createHarness({ factories: [tools] });
  h.session.setActiveToolsByName(["marker", "read"]);
  const request = captureNextRequest(h);
  await h.session.prompt("go");
  assert.deepEqual([...request.toolNames].sort(), ["marker", "read"]);
  assert.deepEqual([...h.session.getCallableToolNames()].sort(), ["hidden_exec", "marker", "read"]);
  h.session.dispose();
});

test("waitForIdle() waits for the run without aborting it", async () => {
  const h = await createHarness({ faux: { tokensPerSecond: 2000 } });
  h.faux.setResponses([fauxAssistantMessage("x".repeat(400_000))]);
  const run = h.session.prompt("go");
  await new Promise((resolve) => setTimeout(resolve, 20));
  const waited = h.session.waitForIdle();
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal(h.session.isStreaming, true);
  await h.session.abort();
  await run;
  await waited;
  assert.equal(h.session.isIdle, true);
  h.session.dispose();
});

test("sendUserMessage starts a run; sendCustomMessage without triggerTurn only appends", async () => {
  const h = await createHarness();
  h.faux.setResponses([fauxAssistantMessage("answer")]);
  await h.session.sendUserMessage("question");
  assert.equal(h.session.getLastAssistantText(), "answer");
  const before = h.session.messages.length;
  await h.session.sendCustomMessage({ customType: "host.note", content: "note", display: false, details: {} });
  assert.equal(h.session.messages.length, before + 1);
  // sendCustomMessage writes a custom_message entry, not the plain custom entry that pi.appendEntry uses.
  const custom = h.sessionManager.getEntries().findLast((entry) => entry.type === "custom_message");
  assert.equal(custom?.customType, "host.note");
  const stats = h.session.getSessionStats();
  assert.equal(stats.userMessages, 1);
  assert.equal(stats.assistantMessages, 1);
  assert.equal(stats.sessionId, h.sessionManager.getSessionId());
  h.session.dispose();
});

test("exportToJsonl writes the header and the current branch entries", async () => {
  const h = await createHarness();
  h.faux.setResponses([fauxAssistantMessage("hello")]);
  await h.session.prompt("hi");
  const path = join(h.agentDir, "export.jsonl");
  const written = h.session.exportToJsonl(path);
  assert.equal(written, path);
  const lines = readFileSync(written, "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line) as { type: string; id?: string });
  assert.equal(lines[0]?.type, "session");
  assert.equal(lines[0]?.id, h.sessionManager.getSessionId());
  assert.deepEqual(
    lines.slice(1).map((entry) => entry.type),
    ["model_change", "thinking_level_change", "message", "message", "message"],
  );
  h.session.dispose();
});

// ---- AgentSessionRuntime --------------------------------------------------------------

test("runtime replacements emit session_shutdown then session_start, and need rebinding", async () => {
  const h = await createHarness();
  const log: string[] = [];
  const factory: ExtensionFactory = (pi) => {
    pi.on("session_start", (event) => {
      log.push(`start:${event.reason}`);
    });
    pi.on("session_shutdown", (event) => {
      log.push(`shutdown:${event.reason}`);
    });
  };
  const runtime = await createAgentSessionRuntime(runtimeFactoryFor(h, factory), {
    cwd: h.agentDir,
    agentDir: h.agentDir,
    sessionManager: SessionManager.inMemory(h.agentDir),
  });
  await runtime.session.bindExtensions({ mode: "print" });
  assert.deepEqual(log, ["start:startup"]);
  const first = runtime.session;
  await runtime.newSession();
  assert.notEqual(runtime.session, first);
  assert.deepEqual(log, ["start:startup", "shutdown:new"]);
  await runtime.session.bindExtensions({ mode: "print" });
  assert.deepEqual(log, ["start:startup", "shutdown:new", "start:new"]);
  await runtime.dispose();
  assert.equal(log.at(-1), "shutdown:quit");
  h.session.dispose();
});

test("newSession() aborts the active run before replacing the session", async () => {
  const h = await createHarness({ faux: { tokensPerSecond: 2000 } });
  const runtime = await createAgentSessionRuntime(runtimeFactoryFor(h, undefined), {
    cwd: h.agentDir,
    agentDir: h.agentDir,
    sessionManager: SessionManager.inMemory(h.agentDir),
  });
  await runtime.session.bindExtensions({ mode: "print" });
  h.faux.setResponses([fauxAssistantMessage("x".repeat(400_000))]);
  const old = runtime.session;
  const settled: boolean[] = [];
  old.subscribe((event) => {
    if (event.type === "agent_settled") settled.push(event.aborted);
  });
  const run = old.prompt("go");
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(old.isStreaming, true);
  await runtime.newSession();
  assert.notEqual(runtime.session, old);
  await run;
  assert.deepEqual(settled, [true]);
  assert.equal(old.isIdle, true);
  await runtime.dispose();
  h.session.dispose();
});

test("setRebindSession runs before withSession and receives the replacement session", async () => {
  const h = await createHarness();
  const runtime = await createAgentSessionRuntime(runtimeFactoryFor(h, undefined), {
    cwd: h.agentDir,
    agentDir: h.agentDir,
    sessionManager: SessionManager.inMemory(h.agentDir),
  });
  await runtime.session.bindExtensions({ mode: "print" });
  const order: string[] = [];
  runtime.setRebindSession(async (session) => {
    order.push(`rebind:${session === runtime.session}`);
  });
  await runtime.newSession({
    withSession: async (ctx) => {
      order.push(`with:${ctx.cwd.length > 0}`);
    },
  });
  assert.deepEqual(order, ["rebind:true", "with:true"]);
  await runtime.dispose();
  h.session.dispose();
});

test("fork() before a user message returns its text and starts a clean session", async () => {
  const h = await createHarness();
  const runtime = await createAgentSessionRuntime(runtimeFactoryFor(h, undefined), {
    cwd: h.agentDir,
    agentDir: h.agentDir,
    sessionManager: SessionManager.inMemory(h.agentDir),
  });
  await runtime.session.bindExtensions({ mode: "print" });
  h.faux.setResponses([fauxAssistantMessage("answer")]);
  await runtime.session.prompt("first question");
  const userEntry = runtime.session.sessionManager
    .getBranch()
    .find((entry) => entry.type === "message" && entry.message.role === "user");
  assert.ok(userEntry);
  const old = runtime.session;
  const result = await runtime.fork(userEntry.id);
  assert.equal(result.cancelled, false);
  assert.equal(result.selectedText, "first question");
  assert.notEqual(runtime.session, old);
  // The branch stops before the user message: only the system prompt projection remains.
  assert.deepEqual(runtime.session.messages.map((message) => message.role), ["system"]);
  await assert.rejects(runtime.fork("missing-entry"), /Invalid entry ID for forking/);
  await runtime.dispose();
  h.session.dispose();
});

test("switchSession() can be cancelled by a session_before_switch handler", async () => {
  const h = await createHarness();
  const factory: ExtensionFactory = (pi) => {
    pi.on("session_before_switch", () => ({ cancel: true }));
  };
  const runtime = await createAgentSessionRuntime(runtimeFactoryFor(h, factory), {
    cwd: h.agentDir,
    agentDir: h.agentDir,
    sessionManager: SessionManager.inMemory(h.agentDir),
  });
  await runtime.session.bindExtensions({ mode: "print" });
  const before = runtime.session;
  const result = await runtime.switchSession(join(h.agentDir, "does-not-exist.jsonl"));
  assert.deepEqual(result, { cancelled: true });
  assert.equal(runtime.session, before);
  await runtime.dispose();
  h.session.dispose();
});

test("importFromJsonl() reports a missing file with a named SessionImportFileNotFoundError", async () => {
  const h = await createHarness();
  const runtime = await createAgentSessionRuntime(runtimeFactoryFor(h, undefined), {
    cwd: h.agentDir,
    agentDir: h.agentDir,
    sessionManager: SessionManager.inMemory(h.agentDir),
  });
  // The class is declared in dist/core/agent-session-runtime.d.ts but not re-exported by the package root.
  await assert.rejects(
    runtime.importFromJsonl(join(h.agentDir, "absent.jsonl")),
    (error: unknown) => error instanceof Error && error.name === "SessionImportFileNotFoundError",
  );
  await runtime.dispose();
  h.session.dispose();
});

test("importFromJsonl() copies the file into the session dir and switches to it", async () => {
  const h = await createHarness();
  const sessionDir = join(h.agentDir, "sessions");
  const runtime = await createAgentSessionRuntime(runtimeFactoryFor(h, undefined), {
    cwd: h.agentDir,
    agentDir: h.agentDir,
    sessionManager: SessionManager.create(h.agentDir, sessionDir),
  });
  await runtime.session.bindExtensions({ mode: "print" });
  h.faux.setResponses([fauxAssistantMessage("stored answer")]);
  await runtime.session.prompt("stored question");
  const exported = runtime.session.exportToJsonl(join(h.agentDir, "incoming.jsonl"));
  const importedId = (JSON.parse(readFileSync(exported, "utf8").split("\n")[0] ?? "{}") as { id?: string }).id;
  const result = await runtime.importFromJsonl(exported);
  assert.deepEqual(result, { cancelled: false });
  assert.equal(existsSync(join(sessionDir, "incoming.jsonl")), true);
  assert.equal(runtime.session.sessionId, importedId);
  const hasQuestion = runtime.session.messages.some(
    (message) => message.role === "user" && JSON.stringify(message.content).includes("stored question"),
  );
  assert.equal(hasQuestion, true);
  await runtime.dispose();
  h.session.dispose();
});

test("diagnostics are reported once through takeUnreportedDiagnostics()", async () => {
  const h = await createHarness();
  const createRuntime: CreateAgentSessionRuntimeFactory = async ({ cwd, sessionManager, sessionStartEvent }) => {
    const services = await createAgentSessionServices({
      cwd,
      agentDir: h.agentDir,
      modelRuntime: h.modelRuntime,
      settingsManager: SettingsManager.inMemory({}, { projectTrusted: false }),
      resourceLoaderOptions: { noExtensions: true, noSkills: true, noPromptTemplates: true, noThemes: true, noContextFiles: true },
    });
    return {
      ...(await createAgentSessionFromServices({ services, sessionManager, sessionStartEvent, model: h.faux.getModel(), tools: [] })),
      services,
      diagnostics: [{ type: "warning", message: "synthetic warning" }],
    };
  };
  const runtime = await createAgentSessionRuntime(createRuntime, {
    cwd: h.agentDir,
    agentDir: h.agentDir,
    sessionManager: SessionManager.inMemory(h.agentDir),
  });
  assert.deepEqual(runtime.diagnostics, [{ type: "warning", message: "synthetic warning" }]);
  assert.deepEqual(runtime.takeUnreportedDiagnostics(), [{ type: "warning", message: "synthetic warning" }]);
  assert.deepEqual(runtime.takeUnreportedDiagnostics(), []);
  await runtime.dispose();
  h.session.dispose();
});

test("createAgentSessionRuntime rejects a persisted session whose stored cwd is gone", async () => {
  const h = await createHarness();
  const dir = mkdtempSync(join(tmpdir(), "pi-agent-dev-missing-cwd-"));
  const file = join(dir, "session.jsonl");
  writeFileSync(
    file,
    `${JSON.stringify({ type: "session", version: 3, id: "gone", timestamp: new Date().toISOString(), cwd: join(dir, "deleted-workspace") })}\n`,
  );
  const sessionManager = SessionManager.open(file);
  await assert.rejects(
    createAgentSessionRuntime(async () => {
      throw new Error("the factory must not run");
    }, { cwd: h.agentDir, agentDir: h.agentDir, sessionManager }),
    (error: unknown) => error instanceof Error && error.name === "MissingSessionCwdError",
  );
  h.session.dispose();
});

test("setThinkingLevel dispatches thinking_level_changed and thinking_level_select only when the level changes", async () => {
  const selectEvents: unknown[] = [];
  const observer: ExtensionFactory = (pi) => {
    pi.on("thinking_level_select", (event) => {
      selectEvents.push({ ...event });
    });
  };
  const h = await createHarness({ factories: [observer] });
  // The default faux model does not reason and clamps every level to "off"; switch to a model that accepts "high".
  h.modelRuntime.registerProvider("alt", {
    apiKey: "test-key",
    api: "openai-completions",
    baseUrl: "http://127.0.0.1:1/v1",
    models: [
      {
        id: "m1",
        name: "M1",
        reasoning: true,
        input: ["text"],
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        contextWindow: 4096,
        maxTokens: 1024,
      },
    ],
  });
  const reasoning = h.modelRuntime.getModel("alt", "m1");
  assert.ok(reasoning);
  await h.session.setModel(reasoning);
  const previousLevel = h.session.thinkingLevel;
  assert.notEqual(previousLevel, "high", "the level must actually change for the events to fire");
  const entriesBefore = h.sessionManager.getEntries().filter((entry) => entry.type === "thinking_level_change").length;

  const changed: unknown[] = [];
  h.session.subscribe((event) => {
    if (event.type === "thinking_level_changed") changed.push({ ...event });
  });
  h.session.setThinkingLevel("high");
  h.session.setThinkingLevel("high");
  assert.equal(h.session.thinkingLevel, "high");
  // The subscription event carries the new level only; the extension event also names the previous one.
  assert.deepEqual(changed, [{ type: "thinking_level_changed", level: "high" }]);
  assert.deepEqual(selectEvents, [{ type: "thinking_level_select", level: "high", previousLevel }]);
  assert.equal(
    h.sessionManager.getEntries().filter((entry) => entry.type === "thinking_level_change").length,
    entriesBefore + 1,
    "one real change writes one entry; the repeated value writes none",
  );
  h.session.dispose();
});

test("exportToJsonl without a path writes a timestamped file into the host process cwd, not the session cwd", async () => {
  const h = await createHarness();
  const processDir = realpathSync(mkdtempSync(join(tmpdir(), "dg20-process-cwd-")));
  const previous = process.cwd();
  process.chdir(processDir);
  try {
    h.faux.setResponses([fauxAssistantMessage("hello")]);
    await h.session.prompt("hi");
    const written = h.session.exportToJsonl();
    assert.equal(dirname(written), process.cwd());
    assert.equal(process.cwd(), processDir);
    assert.notEqual(process.cwd(), h.agentDir);
    assert.match(basename(written), /^session-\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z\.jsonl$/);
    const lines = readFileSync(written, "utf8").trim().split("\n").map((line) => JSON.parse(line) as { type: string });
    assert.equal(lines[0]?.type, "session");
    // The same three message entries the explicit-path export above writes.
    assert.equal(lines.filter((entry) => entry.type === "message").length, 3);
  } finally {
    process.chdir(previous);
    h.session.dispose();
    rmSync(processDir, { recursive: true, force: true });
  }
});

test("importFromJsonl() gives a second import of the same file a -1 suffix", async () => {
  const h = await createHarness();
  const sessionDir = join(h.agentDir, "sessions");
  const runtime = await createAgentSessionRuntime(runtimeFactoryFor(h, undefined), {
    cwd: h.agentDir,
    agentDir: h.agentDir,
    sessionManager: SessionManager.create(h.agentDir, sessionDir),
  });
  await runtime.session.bindExtensions({ mode: "print" });
  h.faux.setResponses([fauxAssistantMessage("stored answer")]);
  await runtime.session.prompt("stored question");
  const exported = runtime.session.exportToJsonl(join(h.agentDir, "incoming.jsonl"));
  assert.deepEqual(await runtime.importFromJsonl(exported), { cancelled: false });
  assert.deepEqual(await runtime.importFromJsonl(exported), { cancelled: false });
  assert.equal(existsSync(join(sessionDir, "incoming.jsonl")), true);
  assert.equal(existsSync(join(sessionDir, "incoming-1.jsonl")), true);
  assert.equal(existsSync(join(sessionDir, "incoming-2.jsonl")), false);
  await runtime.dispose();
  h.session.dispose();
});

test("importFromJsonl() throws MissingSessionCwdError for a deleted cwd, removes the copy, and succeeds with an override", async () => {
  const h = await createHarness();
  const project = mkdtempSync(join(tmpdir(), "dg20-deleted-cwd-"));
  const sessionDir = join(h.agentDir, "sessions");
  const runtime = await createAgentSessionRuntime(runtimeFactoryFor(h, undefined), {
    cwd: project,
    agentDir: h.agentDir,
    sessionManager: SessionManager.create(project, sessionDir),
  });
  await runtime.session.bindExtensions({ mode: "print" });
  h.faux.setResponses([fauxAssistantMessage("stored answer")]);
  await runtime.session.prompt("stored question");
  const exported = runtime.session.exportToJsonl(join(h.agentDir, "gone.jsonl"));
  rmSync(project, { recursive: true, force: true });
  const sessionBefore = runtime.session;
  await assert.rejects(
    runtime.importFromJsonl(exported),
    (error: unknown) => error instanceof Error && error.name === "MissingSessionCwdError",
  );
  assert.equal(existsSync(join(sessionDir, "gone.jsonl")), false, "the copy made before the failure is removed");
  assert.equal(runtime.session, sessionBefore, "a failed import leaves the current session in place");
  // cwdOverride is the documented way out: the same file imports once the working directory is supplied.
  assert.deepEqual(await runtime.importFromJsonl(exported, h.agentDir), { cancelled: false });
  assert.equal(existsSync(join(sessionDir, "gone.jsonl")), true);
  await runtime.dispose();
  h.session.dispose();
});

test("without commandContextActions the six session methods of the command context are no-ops", async () => {
  const results: unknown[] = [];
  let factoryRuns = 0;
  const factory: ExtensionFactory = (pi) => {
    factoryRuns += 1;
    pi.registerCommand("try", {
      description: "Calls the session methods of the command context.",
      handler: async (_args, ctx) => {
        results.push(await ctx.waitForIdle());
        results.push(await ctx.newSession());
        results.push(await ctx.fork("entry-that-does-not-exist"));
        results.push(await ctx.navigateTree("entry-that-does-not-exist"));
        results.push(await ctx.switchSession(join(h.agentDir, "does-not-exist.jsonl")));
        results.push(await ctx.reload());
      },
    });
  };
  const h = await createHarness({ factories: [factory] });
  const before = h.session;
  const entriesBefore = h.sessionManager.getEntries().length;
  await h.session.prompt("/try");
  // Four of them report { cancelled: false }; waitForIdle() and reload() resolve undefined. None touches the session:
  // a wired reload() would run the factory a second time, a wired newSession() or switchSession() would replace it.
  assert.deepEqual(results, [undefined, { cancelled: false }, { cancelled: false }, { cancelled: false }, { cancelled: false }, undefined]);
  assert.equal(factoryRuns, 1);
  assert.equal(h.session, before);
  assert.equal(h.sessionManager.getEntries().length, entriesBefore);
  h.session.dispose();
});


test("getSystemPromptOptions() needs no commandContextActions: it reads the bound system prompt", async () => {
  let seen: unknown;
  const factory: ExtensionFactory = (pi) => {
    pi.registerCommand("ask", {
      description: "Reads the system prompt options.",
      handler: async (_args, ctx) => {
        seen = ctx.getSystemPromptOptions();
      },
    });
  };
  const h = await createHarness({ factories: [factory] });
  await h.session.prompt("/ask");
  assert.equal(typeof seen, "object");
  assert.ok(seen, "an object, not undefined");
  h.session.dispose();
});
