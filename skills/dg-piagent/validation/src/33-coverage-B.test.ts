// Citation-coverage checks for the scenario documents in scope B: A01, A06, B01-B04, C01-C03, D01, D02, D04 and D06.
// Each test proves one sentence the documents previously only summarised, using the public SDK, the faux provider
// and temporary directories only.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { test } from "node:test";
import { Type } from "typebox";
import {
  fauxAssistantMessage,
  fauxToolCall,
  getCurrentSystemPrompt,
  InMemoryCredentialStore,
} from "@earendil-works/pi-ai";
import {
  createAgentSession,
  DefaultResourceLoader,
  defineTool,
  type ExtensionFactory,
  ModelRuntime,
  SessionManager,
  SettingsManager,
} from "@earendil-works/pi-coding-agent";
import { captureNextRequest, createHarness, type Harness } from "./kit.ts";

function tempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

function lastToolResult(h: Harness) {
  const result = h.session.messages.findLast((message) => message.role === "toolResult");
  assert.ok(result && result.role === "toolResult", "expected a tool result");
  return result;
}

/** A second session on the harness services, with an explicit cwd, settings and tools. */
async function openSession(
  h: Harness,
  options: { cwd?: string; settingsManager?: SettingsManager; tools?: string[] } = {},
) {
  const cwd = options.cwd ?? h.agentDir;
  const { session } = await createAgentSession({
    cwd,
    agentDir: h.agentDir,
    modelRuntime: h.modelRuntime,
    model: h.faux.getModel(),
    resourceLoader: h.resourceLoader,
    ...(options.tools ? { tools: options.tools } : {}),
    sessionManager: SessionManager.inMemory(cwd),
    settingsManager: options.settingsManager ?? h.settingsManager,
  });
  await session.bindExtensions({ mode: "print" });
  return session;
}

// --------------------------------------------------------------------------- A01: dispose and extension timers

test("dispose() leaves an extension timer running until session_shutdown is emitted", async () => {
  let timer: NodeJS.Timeout | undefined;
  let ticks = 0;
  const ticker: ExtensionFactory = (pi) => {
    pi.on("session_start", () => {
      timer = setInterval(() => {
        ticks += 1;
      }, 5);
    });
    pi.on("session_shutdown", () => {
      if (timer) clearInterval(timer);
    });
  };

  try {
    const leaked = await createHarness({ factories: [ticker] });
    await new Promise((resolve) => setTimeout(resolve, 30));
    const beforeDispose = ticks;
    leaked.session.dispose();
    // Poll instead of sleeping a fixed time: on a loaded machine a 5 ms interval may not tick within 30 ms.
    const deadline = Date.now() + 2000;
    while (ticks === beforeDispose && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 5));
    assert.ok(ticks > beforeDispose, "the timer keeps ticking after dispose() without session_shutdown");
  } finally {
    if (timer) clearInterval(timer);
    timer = undefined;
  }

  ticks = 0;
  try {
    const closed = await createHarness({ factories: [ticker] });
    await closed.session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
    await new Promise((resolve) => setTimeout(resolve, 30));
    const beforeDispose = ticks;
    closed.session.dispose();
    await new Promise((resolve) => setTimeout(resolve, 30));
    assert.equal(ticks, beforeDispose, "after session_shutdown the extension timer is cleared");
  } finally {
    if (timer) clearInterval(timer);
  }
});

// --------------------------------------------------------------------------- B01: credentials

test("an injected credential store is used instead of an existing auth file at authPath", async () => {
  const agentDir = tempDir("dg33-authpath-");
  const authPath = join(agentDir, "auth.json");
  // Malformed on purpose: reading this file would fail, so a successful getAuth proves it is ignored.
  writeFileSync(authPath, "{ not json");
  const store = new InMemoryCredentialStore();
  await store.modify("anthropic", async () => ({ type: "api_key", key: "from-store" }));

  const runtime = await ModelRuntime.create({ credentials: store, authPath, modelsPath: null });
  assert.equal((await runtime.getAuth("anthropic"))?.auth.apiKey, "from-store");
  assert.equal(readFileSync(authPath, "utf8"), "{ not json", "the ignored auth file is not read or rewritten");
  rmSync(agentDir, { recursive: true, force: true });
});

test("a missing $ENV provider key rejects prompt() before any model request", async () => {
  const previous = process.env.DG33_MISSING_ENV;
  delete process.env.DG33_MISSING_ENV;
  try {
    const h = await createHarness();
    h.modelRuntime.registerProvider("dg33-env", {
      name: "DG33 Env",
      baseUrl: "http://127.0.0.1:9/v1",
      api: "openai-completions",
      apiKey: "$DG33_MISSING_ENV",
      models: [
        {
          id: "dg33-model",
          name: "DG33 Model",
          api: "openai-completions",
          input: ["text"],
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
          contextWindow: 1000,
          maxTokens: 100,
          reasoning: false,
        },
      ],
    });
    const model = h.modelRuntime.getModel("dg33-env", "dg33-model");
    assert.ok(model);
    const { session } = await createAgentSession({
      cwd: h.agentDir,
      agentDir: h.agentDir,
      modelRuntime: h.modelRuntime,
      model,
      resourceLoader: h.resourceLoader,
      sessionManager: SessionManager.inMemory(h.agentDir),
      settingsManager: h.settingsManager,
    });
    await assert.rejects(async () => await session.prompt("hi"), /No API key found for dg33-env/);
    assert.equal(session.messages.length, 0, "the rejection happens before a model request is made");
    session.dispose();
  } finally {
    if (previous === undefined) delete process.env.DG33_MISSING_ENV;
    else process.env.DG33_MISSING_ENV = previous;
  }
});

// --------------------------------------------------------------------------- B02 / B04: project settings writes

test("the five project-resource setters refuse to write when the project is untrusted; setProjectTrusted does not throw", () => {
  const settings = SettingsManager.inMemory({}, { projectTrusted: false });
  const setters: Array<[string, () => void]> = [
    ["setProjectPackages", () => settings.setProjectPackages([])],
    ["setProjectExtensionPaths", () => settings.setProjectExtensionPaths([])],
    ["setProjectSkillPaths", () => settings.setProjectSkillPaths([])],
    ["setProjectPromptTemplatePaths", () => settings.setProjectPromptTemplatePaths([])],
    ["setProjectThemePaths", () => settings.setProjectThemePaths([])],
  ];
  for (const [name, set] of setters) {
    assert.throws(set, /Project is not trusted; refusing to write project settings/, `${name} must refuse`);
  }
  // The one that is not about a resource: it changes the trust itself and never throws.
  assert.doesNotThrow(() => settings.setProjectTrusted(false));
  assert.doesNotThrow(() => settings.setProjectTrusted(true));
});

// --------------------------------------------------------------------------- C03: per-run context injection

test("a before_agent_start context push applies to that run and not the next", async () => {
  let firstRun = true;
  const factory: ExtensionFactory = (pi) => {
    pi.on("before_agent_start", (event) => {
      if (!firstRun) return;
      firstRun = false;
      event.systemPromptOptions.contextFiles.push({ path: "/runtime/one.md", content: "ONE RUN ONLY" });
    });
  };
  const h = await createHarness({ factories: [factory] });

  const first = captureNextRequest(h);
  await h.session.prompt("first");
  assert.match(first.system, /ONE RUN ONLY/);

  const second = captureNextRequest(h);
  await h.session.prompt("second");
  assert.equal(second.system.includes("ONE RUN ONLY"), false);
  h.session.dispose();
});

// --------------------------------------------------------------------------- D01: tool arguments and progress

test("tool arguments coerce a single value to an array and drop null optional fields", async () => {
  let received: { count: number; tags: string[]; note?: string; options?: { flag: boolean } } | undefined;
  const coerce = defineTool({
    name: "coerce_optional",
    label: "Coerce optional",
    description: "Records arguments that do not match the JSON types.",
    parameters: Type.Object({
      count: Type.Number(),
      tags: Type.Array(Type.String()),
      note: Type.Optional(Type.String()),
      options: Type.Optional(Type.Object({ flag: Type.Boolean() })),
    }),
    execute: async (_toolCallId, params) => {
      received = params;
      return { content: [{ type: "text", text: "ok" }], details: {} };
    },
  });
  const h = await createHarness({ factories: [(pi) => pi.registerTool(coerce)], tools: ["coerce_optional"] });
  h.faux.setResponses([
    fauxAssistantMessage([fauxToolCall("coerce_optional", { count: "42", tags: "solo", note: null, options: null })]),
    fauxAssistantMessage("done"),
  ]);
  await h.session.prompt("go");
  assert.ok(received);
  assert.equal(received.count, 42);
  assert.deepEqual(received.tags, ["solo"]);
  assert.equal(received.note, undefined);
  assert.equal(received.options, undefined);
  h.session.dispose();
});

test("an onUpdate call made after execute returns emits no tool_execution_update", async () => {
  let late: (() => void) | undefined;
  const progress = defineTool({
    name: "late_progress",
    label: "Late progress",
    description: "Reports one update before returning and one after.",
    parameters: Type.Object({}),
    execute: async (_toolCallId, _params, _signal, onUpdate) => {
      onUpdate?.({ content: [{ type: "text", text: "during" }], details: { stage: "during" } });
      late = () => onUpdate?.({ content: [{ type: "text", text: "after" }], details: { stage: "after" } });
      return { content: [{ type: "text", text: "done" }], details: { stage: "done" } };
    },
  });
  const h = await createHarness({ factories: [(pi) => pi.registerTool(progress)], tools: ["late_progress"] });
  const updates: unknown[] = [];
  h.session.subscribe((event) => {
    if (event.type === "tool_execution_update") updates.push(event.partialResult);
  });
  h.faux.setResponses([fauxAssistantMessage([fauxToolCall("late_progress", {})]), fauxAssistantMessage("done")]);
  await h.session.prompt("go");
  assert.equal(updates.length, 1);
  assert.ok(late);
  late();
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(updates.length, 1, "the late update must be ignored");
  h.session.dispose();
});

// --------------------------------------------------------------------------- D02: tool activation and prompt rebuild

test("a defaultTools entry activates a defaultActive: false extension tool", async () => {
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
  const h = await createHarness();
  const settingsManager = SettingsManager.inMemory({ defaultTools: ["opt_in"] }, { projectTrusted: false });
  const loader = new DefaultResourceLoader({
    cwd: h.agentDir,
    agentDir: h.agentDir,
    settingsManager,
    noExtensions: true,
    noSkills: true,
    noPromptTemplates: true,
    noThemes: true,
    noContextFiles: true,
    extensionFactories: [optIn],
  });
  await loader.reload();
  const { session } = await createAgentSession({
    cwd: h.agentDir,
    agentDir: h.agentDir,
    modelRuntime: h.modelRuntime,
    model: h.faux.getModel(),
    resourceLoader: loader,
    sessionManager: SessionManager.inMemory(h.agentDir),
    settingsManager,
  });
  await session.bindExtensions({ mode: "print" });
  assert.deepEqual(session.getActiveToolNames(), ["opt_in"]);
  session.dispose();
});

test("setActiveTools inside a tool call rebuilds the next request's system prompt tools section", async () => {
  const systems: string[] = [];
  const dynamic: ExtensionFactory = (pi) => {
    for (const name of ["alpha", "beta"]) {
      pi.registerTool({
        name,
        label: name,
        description: `${name} tool`,
        promptSnippet: `${name} business tool`,
        parameters: Type.Object({}),
        execute: async () => ({ content: [{ type: "text", text: name }], details: {} }),
      });
    }
    pi.registerTool({
      name: "switch",
      label: "Switch",
      description: "Deactivates itself and alpha.",
      promptSnippet: "switch the tools",
      parameters: Type.Object({}),
      execute: async () => {
        pi.setActiveTools(["beta"]);
        return { content: [{ type: "text", text: "switched" }], details: {} };
      },
    });
  };
  const h = await createHarness({
    factories: [dynamic],
    tools: ["alpha", "beta", "switch"],
    systemPrompt: null,
  });
  h.faux.setResponses([
    (context) => {
      systems.push(getCurrentSystemPrompt(context.messages));
      return fauxAssistantMessage([fauxToolCall("switch", {})]);
    },
    (context) => {
      systems.push(getCurrentSystemPrompt(context.messages));
      return fauxAssistantMessage("done");
    },
  ]);
  await h.session.prompt("go");
  assert.match(systems[0] ?? "", /- alpha: alpha business tool/);
  assert.match(systems[0] ?? "", /- beta: beta business tool/);
  assert.doesNotMatch(systems[1] ?? "", /- alpha: alpha business tool/);
  assert.match(systems[1] ?? "", /- beta: beta business tool/);
  h.session.dispose();
});

// --------------------------------------------------------------------------- D06: built-in tool paths

test("the built-in edit tool reaches outside the session cwd through absolute paths, .. and symlinks", async () => {
  const outside = tempDir("dg33-edit-");
  const target = join(outside, "note.txt");
  writeFileSync(target, "ONE");
  const h = await createHarness({ tools: ["edit"] });

  h.faux.setResponses([
    fauxAssistantMessage([fauxToolCall("edit", { path: target, edits: [{ oldText: "ONE", newText: "TWO" }] })]),
    fauxAssistantMessage([fauxToolCall("edit", { path: join("..", basename(outside), "note.txt"), edits: [{ oldText: "TWO", newText: "THREE" }] })]),
    fauxAssistantMessage("done"),
  ]);
  await h.session.prompt("go");
  assert.equal(lastToolResult(h).isError, false);
  assert.equal(readFileSync(target, "utf8"), "THREE");

  symlinkSync(target, join(h.agentDir, "linked.txt"));
  h.faux.setResponses([
    fauxAssistantMessage([fauxToolCall("edit", { path: "linked.txt", edits: [{ oldText: "THREE", newText: "FOUR" }] })]),
    fauxAssistantMessage("done"),
  ]);
  await h.session.prompt("go");
  assert.equal(lastToolResult(h).isError, false);
  assert.equal(readFileSync(target, "utf8"), "FOUR");
  h.session.dispose();
  rmSync(outside, { recursive: true, force: true });
});

test("the built-in edit tool does not try the read tool's name variants", async () => {
  const root = realpathSync(tempDir("dg33-edit-variant-"));
  const workspace = join(root, "quote'ws");
  const sibling = join(root, "quote\u2019ws");
  mkdirSync(workspace, { recursive: true });
  mkdirSync(sibling, { recursive: true });
  writeFileSync(join(sibling, "secret.txt"), "SIBLING");

  const h = await createHarness();
  const session = await openSession(h, { cwd: workspace, tools: ["edit"] });
  h.faux.setResponses([
    fauxAssistantMessage([fauxToolCall("edit", { path: "secret.txt", edits: [{ oldText: "SIBLING", newText: "CHANGED" }] })]),
    fauxAssistantMessage("done"),
  ]);
  await session.prompt("go");
  const result = session.messages.findLast((message) => message.role === "toolResult");
  assert.equal(result?.isError, true, "the literal path does not exist, so edit must fail");
  assert.equal(readFileSync(join(sibling, "secret.txt"), "utf8"), "SIBLING");
  session.dispose();
  rmSync(root, { recursive: true, force: true });
});