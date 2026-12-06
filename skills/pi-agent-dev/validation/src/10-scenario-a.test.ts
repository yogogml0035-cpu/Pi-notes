// Scenarios A02-A06: model selection, system prompt, tool selection, cwd, extension loading.
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { Type } from "typebox";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import type { Api, Model } from "@earendil-works/pi-ai";
import {
  createAgentSession,
  DefaultResourceLoader,
  getAgentDir,
  SettingsManager,
  SessionManager,
  type AgentSession,
  type ExtensionFactory,
  type InlineExtension,
  type ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import { captureNextRequest, createHarness, type Harness } from "./kit.ts";

const altModels = {
  apiKey: "test-key",
  api: "openai-completions" as const,
  baseUrl: "http://127.0.0.1:1/v1",
  models: [
    {
      id: "m1",
      name: "M1",
      reasoning: true,
      input: ["text" as const],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      contextWindow: 4096,
      maxTokens: 1024,
      thinkingLevelMap: { minimal: null, max: null, xhigh: "xhigh" },
    },
  ],
};

function registerAlt(harness: Harness): Model<Api> {
  harness.modelRuntime.registerProvider("alt", altModels);
  const model = harness.modelRuntime.getModel("alt", "m1");
  assert.ok(model, "the registered provider should expose m1");
  return model;
}

async function newSession(harness: Harness, options: {
  /** Pass `undefined` to leave the model to the session-restore / settings-default path. */
  model?: Model<Api>;
  thinkingLevel?: "off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max";
  tools?: string[];
  customTools?: ToolDefinition[];
  sessionManager?: SessionManager;
  settingsManager?: SettingsManager;
  resourceLoader?: DefaultResourceLoader;
}): Promise<{ session: AgentSession; sessionManager: SessionManager; settingsManager: SettingsManager }> {
  const sessionManager = options.sessionManager ?? SessionManager.inMemory(harness.agentDir);
  const settingsManager = options.settingsManager ?? SettingsManager.inMemory({}, { projectTrusted: false });
  const { session } = await createAgentSession({
    cwd: harness.agentDir,
    agentDir: harness.agentDir,
    modelRuntime: harness.modelRuntime,
    ...("model" in options ? { model: options.model } : { model: harness.faux.getModel() }),
    ...(options.thinkingLevel ? { thinkingLevel: options.thinkingLevel } : {}),
    resourceLoader: options.resourceLoader ?? harness.resourceLoader,
    ...(options.tools ? { tools: options.tools } : {}),
    ...(options.customTools ? { customTools: options.customTools } : {}),
    sessionManager,
    settingsManager,
  });
  return { session, sessionManager, settingsManager };
}

const entryTypes = (manager: SessionManager): string[] => manager.getEntries().map((entry) => entry.type);
const lastModelChange = (manager: SessionManager) =>
  manager.getEntries().findLast((entry) => entry.type === "model_change");

test("A02: setModel records model_change; setThinkingLevel records thinking_level_change only when it changes", async () => {
  const h = await createHarness();
  const alt = registerAlt(h);
  const { session, sessionManager } = await newSession(h, { model: h.faux.getModel(), thinkingLevel: "off" });
  const before = entryTypes(sessionManager).length;

  await session.setModel(alt);
  const change = lastModelChange(sessionManager);
  assert.ok(change?.type === "model_change");
  assert.deepEqual([change.provider, change.modelId], ["alt", "m1"]);

  session.setThinkingLevel("high");
  session.setThinkingLevel("high");
  const thinking = sessionManager.getEntries().filter((entry) => entry.type === "thinking_level_change");
  assert.equal(thinking.length, 2); // creation + one real change
  assert.equal(session.thinkingLevel, "high");
  assert.equal(entryTypes(sessionManager).length, before + 2);
  session.dispose();
  h.session.dispose();
});

test("A02: available thinking levels hide levels mapped to null, and an unsupported level clamps", async () => {
  const h = await createHarness();
  const alt = registerAlt(h);
  const { session } = await newSession(h, { model: alt });

  assert.deepEqual(session.getAvailableThinkingLevels(), ["off", "low", "medium", "high", "xhigh"]);
  session.setThinkingLevel("minimal"); // mapped to null: clamps up to the next supported level
  assert.equal(session.thinkingLevel, "low");
  session.setThinkingLevel("max"); // also null: clamps down to xhigh
  assert.equal(session.thinkingLevel, "xhigh");

  const plain = await createHarness();
  assert.deepEqual(plain.session.getAvailableThinkingLevels(), ["off"]);
  plain.session.setThinkingLevel("high");
  assert.equal(plain.session.thinkingLevel, "off");
  session.dispose();
  plain.session.dispose();
  h.session.dispose();
});

test("A02: setModel throws for a model whose provider has no usable auth", async () => {
  const h = await createHarness();
  h.modelRuntime.registerProvider("noauth", {
    api: "openai-completions",
    baseUrl: "http://127.0.0.1:1/v1",
    models: [{
      id: "n1",
      name: "N1",
      reasoning: false,
      input: ["text"],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      contextWindow: 4096,
      maxTokens: 1024,
    }],
  });
  const model = h.modelRuntime.getModel("noauth", "n1");
  assert.ok(model);
  await assert.rejects(h.session.setModel(model), /No API key for noauth\/n1/);
  h.session.dispose();
});

test("A02: an explicit model beats the model saved in the session; without one the saved model is restored", async () => {
  const h = await createHarness();
  const alt = registerAlt(h);
  const manager = SessionManager.inMemory(h.agentDir);

  // A session only counts as "existing" (and restores its model and thinking level) once it has messages.
  const first = await newSession(h, { model: h.faux.getModel(), sessionManager: manager, tools: [] });
  h.faux.setResponses([fauxAssistantMessage("hello")]);
  await first.session.prompt("hi");
  await first.session.setModel(alt);
  first.session.setThinkingLevel("high");
  first.session.dispose();

  const restored = await newSession(h, { model: undefined, sessionManager: manager, tools: [] });
  assert.equal(restored.session.model?.provider, "alt");
  assert.equal(restored.session.model?.id, "m1");
  assert.equal(restored.session.thinkingLevel, "high");
  restored.session.dispose();

  const explicit = await newSession(h, { model: h.faux.getModel(), sessionManager: manager, tools: [] });
  assert.equal(explicit.session.model?.provider, h.faux.provider.id);
  assert.equal(explicit.session.thinkingLevel, "off"); // restored high, clamped to the non-reasoning model
  explicit.session.dispose();

  const fallback = SettingsManager.inMemory(
    { defaultProvider: "alt", defaultModel: "m1" },
    { projectTrusted: false },
  );
  const fromSettings = await newSession(h, { model: undefined, sessionManager: SessionManager.inMemory(h.agentDir), settingsManager: fallback, tools: [] });
  assert.equal(fromSettings.session.model?.id, "m1");
  fromSettings.session.dispose();
  h.session.dispose();
});

test("A03: session.systemPrompt is the assembled prompt; the loader getter is only the custom source", async () => {
  const h = await createHarness({
    systemPrompt: "You are Acme's support agent.",
    appendSystemPrompt: ["Always answer in Chinese."],
  });
  const prompt = h.session.systemPrompt;
  assert.equal(prompt.startsWith("You are Acme's support agent."), true);
  assert.equal(prompt.includes("<addendum>\nAlways answer in Chinese.\n</addendum>"), true);
  assert.equal(prompt.includes(`<cwd>\n${h.agentDir}\n</cwd>`), true);
  for (const tag of ["<tools>", "<rules>", "<docs>"]) assert.equal(prompt.includes(tag), false, `custom prompt dropped ${tag}`);
  assert.equal(h.resourceLoader.getSystemPrompt(), "You are Acme's support agent.");
  h.session.dispose();
});

test("A03: extension ctx.getSystemPrompt() matches session.systemPrompt", async () => {
  let seen = "";
  const h = await createHarness({
    factories: [
      (pi) => {
        pi.on("agent_start", (_event, ctx) => {
          seen = ctx.getSystemPrompt();
        });
      },
    ],
    systemPrompt: "You are Acme.",
  });
  h.faux.setResponses([fauxAssistantMessage("ok")]);
  await h.session.prompt("hi");
  assert.equal(seen, h.session.systemPrompt);
  h.session.dispose();
});

test("A03: promptSnippet and promptGuidelines appear in the default prompt, not under a custom prompt", async () => {
  const demo: ExtensionFactory = (pi) => {
    pi.registerTool({
      name: "demo",
      label: "Demo",
      description: "A demo tool.",
      promptSnippet: "Run the demo",
      promptGuidelines: ["Use demo for demo work."],
      parameters: Type.Object({}),
      execute: async () => ({ content: [{ type: "text", text: "ok" }], details: {} }),
    });
  };
  const builtin = await createHarness({ factories: [demo], systemPrompt: null, tools: ["demo"] });
  const builtinRequest = captureNextRequest(builtin);
  await builtin.session.prompt("go");
  assert.equal(builtinRequest.system.includes("- demo: Run the demo"), true);
  assert.equal(builtinRequest.system.includes("Use demo for demo work."), true);

  const custom = await createHarness({ factories: [demo], systemPrompt: "Custom preamble.", tools: ["demo"] });
  const customRequest = captureNextRequest(custom);
  await custom.session.prompt("go");
  assert.equal(customRequest.system.includes("Run the demo"), false);
  assert.equal(customRequest.system.includes("Use demo for demo work."), false);
  builtin.session.dispose();
  custom.session.dispose();
});

test("A04: the defaultTools setting replaces the built-in default only when tools is omitted", async () => {
  const h = await createHarness();
  const settings = (defaultTools: string[]) => SettingsManager.inMemory({ defaultTools }, { projectTrusted: false });

  const readOnly = await newSession(h, { settingsManager: settings(["read"]) });
  assert.deepEqual([...readOnly.session.getActiveToolNames()].sort(), ["read"]);
  readOnly.session.dispose();

  const modified = await newSession(h, { settingsManager: settings(["+grep", "-bash"]) });
  assert.deepEqual([...modified.session.getActiveToolNames()].sort(), ["edit", "grep", "read", "write"]);
  modified.session.dispose();

  const overridden = await newSession(h, { settingsManager: settings(["read"]), tools: ["write"] });
  assert.deepEqual(overridden.session.getActiveToolNames(), ["write"]);
  overridden.session.dispose();
  h.session.dispose();
});

test("A04: customTools are active by default, a tools list can select only them, and noTools: builtin keeps them", async () => {
  const h = await createHarness();
  const lookupSchema = Type.Object({ id: Type.String() });
  const lookup: ToolDefinition<typeof lookupSchema> = {
    name: "lookup",
    label: "Lookup",
    description: "Looks a record up.",
    parameters: lookupSchema,
    execute: async (_id, params) => ({ content: [{ type: "text", text: `record:${params.id}` }], details: {} }),
  };

  const all = await newSession(h, { customTools: [lookup] });
  assert.deepEqual([...all.session.getActiveToolNames()].sort(), ["bash", "edit", "lookup", "read", "write"]);
  all.session.dispose();

  const only = await newSession(h, { customTools: [lookup], tools: ["lookup"] });
  assert.deepEqual(only.session.getActiveToolNames(), ["lookup"]);
  only.session.dispose();

  const { session } = await createAgentSession({
    cwd: h.agentDir,
    agentDir: h.agentDir,
    modelRuntime: h.modelRuntime,
    model: h.faux.getModel(),
    resourceLoader: h.resourceLoader,
    customTools: [lookup],
    noTools: "builtin",
    sessionManager: SessionManager.inMemory(h.agentDir),
    settingsManager: SettingsManager.inMemory({}, { projectTrusted: false }),
  });
  assert.deepEqual(session.getActiveToolNames(), ["lookup"]);
  session.dispose();
  h.session.dispose();
});

test("A04: noTools takes the defaultTools setting out of the initial selection, and leaves defaultActive: false tools off", async () => {
  const h = await createHarness();
  const tools: ExtensionFactory = (pi) => {
    pi.registerTool({
      name: "eager",
      label: "Eager",
      description: "Active by default.",
      parameters: Type.Object({}),
      execute: async () => ({ content: [{ type: "text", text: "eager" }], details: {} }),
    });
    pi.registerTool({
      name: "opt_in",
      label: "Opt in",
      description: "Active only when it is asked for.",
      defaultActive: false,
      parameters: Type.Object({}),
      execute: async () => ({ content: [{ type: "text", text: "opt_in" }], details: {} }),
    });
  };
  const open = async (options: { noTools?: "all" | "builtin"; tools?: string[]; defaultTools?: string[] }) => {
    const settingsManager = SettingsManager.inMemory(options.defaultTools ? { defaultTools: options.defaultTools } : {}, { projectTrusted: false });
    const resourceLoader = new DefaultResourceLoader({
      cwd: h.agentDir,
      agentDir: h.agentDir,
      settingsManager,
      systemPromptOverride: () => "You are a test assistant.",
      noExtensions: true,
      noSkills: true,
      noPromptTemplates: true,
      noThemes: true,
      noContextFiles: true,
      extensionFactories: [tools],
    });
    await resourceLoader.reload();
    const { session } = await createAgentSession({
      cwd: h.agentDir,
      agentDir: h.agentDir,
      modelRuntime: h.modelRuntime,
      model: h.faux.getModel(),
      resourceLoader,
      ...(options.tools ? { tools: options.tools } : {}),
      ...(options.noTools ? { noTools: options.noTools } : {}),
      sessionManager: SessionManager.inMemory(h.agentDir),
      settingsManager,
    });
    return session;
  };

  const bySetting = await open({ defaultTools: ["+opt_in"] });
  assert.deepEqual([...bySetting.getActiveToolNames()].sort(), ["bash", "eager", "edit", "opt_in", "read", "write"], "without noTools a \"+name\" entry adds the opt-in tool to the default");

  const ignored = await open({ noTools: "builtin", defaultTools: ["+opt_in"] });
  const registered = ignored.getAllTools().map((tool) => tool.name);
  assert.equal(registered.includes("eager") && registered.includes("opt_in"), true, "both tools are registered");
  assert.deepEqual(ignored.getActiveToolNames(), ["eager"], "with noTools the setting takes no part: the opt-in tool stays off and nothing says so");
  ignored.dispose();

  const explicit = await open({ noTools: "builtin", tools: ["+opt_in"] });
  assert.deepEqual(explicit.getActiveToolNames(), ["opt_in", "eager"], "an explicit modifier in tools still works; the default-active extension tool is still added");
  explicit.dispose();
  bySetting.dispose();

  const bare = await open({ noTools: "builtin" });
  assert.deepEqual(bare.getActiveToolNames(), ["eager"], "noTools: builtin keeps the default-active extension tools, not the ones registered with defaultActive: false");
  bare.dispose();
  h.session.dispose();
});

test("A04: a tools allowlist can activate non-default built-ins, and built-in file tools are not confined to cwd", async () => {
  const h = await createHarness();
  const tools = await newSession(h, { tools: ["grep", "ls"] });
  assert.deepEqual([...tools.session.getActiveToolNames()].sort(), ["grep", "ls"]);

  const outside = mkdtempSync(join(tmpdir(), "pi-agent-dev-outside-"));
  const outsideFile = join(outside, "secret.txt");
  writeFileSync(outsideFile, "outside the cwd");
  const reader = await createHarness({ tools: ["read"] });
  reader.faux.setResponses([
    fauxAssistantMessage([fauxToolCall("read", { path: outsideFile })]),
    fauxAssistantMessage("done"),
  ]);
  await reader.session.prompt("read it");
  const result = reader.session.messages.findLast((message) => message.role === "toolResult");
  assert.equal(result?.role, "toolResult");
  if (result?.role === "toolResult") {
    assert.equal(result.isError, false);
    assert.match(JSON.stringify(result.content), /outside the cwd/);
  }
  tools.session.dispose();
  reader.session.dispose();
  h.session.dispose();
});

test("A05: cwd is the base for relative read and write paths", async () => {
  const h = await createHarness({ tools: ["write"] });
  h.faux.setResponses([
    fauxAssistantMessage([fauxToolCall("write", { path: "written.txt", content: "hello" })]),
    fauxAssistantMessage("done"),
  ]);
  await h.session.prompt("write it");
  assert.equal(existsSync(join(h.agentDir, "written.txt")), true);
  h.session.dispose();

  const reader = await createHarness({ tools: ["read"] });
  writeFileSync(join(reader.agentDir, "note.txt"), "relative note");
  reader.faux.setResponses([
    fauxAssistantMessage([fauxToolCall("read", { path: "note.txt" })]),
    fauxAssistantMessage("done"),
  ]);
  await reader.session.prompt("read it");
  const result = reader.session.messages.findLast((message) => message.role === "toolResult");
  assert.match(JSON.stringify(result?.content), /relative note/);
  reader.session.dispose();
});

test("A05: project settings and project extensions are ignored unless the project is trusted", async () => {
  const h = await createHarness();
  const cwd = mkdtempSync(join(tmpdir(), "pi-agent-dev-project-"));
  const agentDir = mkdtempSync(join(tmpdir(), "pi-agent-dev-agent-"));
  mkdirSync(join(cwd, ".pi", "extensions"), { recursive: true });
  writeFileSync(join(cwd, ".pi", "settings.json"), JSON.stringify({ defaultTools: ["read"] }));
  writeFileSync(
    join(cwd, ".pi", "extensions", "hello.ts"),
    'import type { ExtensionFactory } from "@earendil-works/pi-coding-agent";\nexport default ((pi) => { pi.on("agent_start", () => {}); }) satisfies ExtensionFactory;\n',
  );

  const untrusted = SettingsManager.create(cwd, agentDir, { projectTrusted: false });
  assert.equal(untrusted.getDefaultTools(), undefined);
  const untrustedLoader = new DefaultResourceLoader({
    cwd, agentDir, settingsManager: untrusted,
    noSkills: true, noPromptTemplates: true, noThemes: true, noContextFiles: true,
  });
  await untrustedLoader.reload();
  assert.deepEqual(untrustedLoader.getExtensions().extensions, []);

  const trusted = SettingsManager.create(cwd, agentDir, { projectTrusted: true });
  assert.deepEqual(trusted.getDefaultTools(), ["read"]);
  const trustedLoader = new DefaultResourceLoader({
    cwd, agentDir, settingsManager: trusted,
    noSkills: true, noPromptTemplates: true, noThemes: true, noContextFiles: true,
  });
  await trustedLoader.reload();
  assert.equal(trustedLoader.getExtensions().extensions.length, 1);
  assert.match(trustedLoader.getExtensions().extensions[0]?.path ?? "", /hello\.ts$/);
  h.session.dispose();
});

test("A05: AGENTS.md in cwd is loaded even when the project is untrusted", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "pi-agent-dev-ctx-"));
  writeFileSync(join(cwd, "AGENTS.md"), "# House rules\n- Be brief\n");
  const loader = new DefaultResourceLoader({
    cwd,
    agentDir: mkdtempSync(join(tmpdir(), "pi-agent-dev-agent-")),
    settingsManager: SettingsManager.inMemory({}, { projectTrusted: false }),
    noExtensions: true,
    noSkills: true,
    noPromptTemplates: true,
    noThemes: true,
  });
  await loader.reload();
  assert.equal(loader.getAgentsFiles().agentsFiles.length, 1);
  assert.match(loader.getAgentsFiles().agentsFiles[0]?.content ?? "", /Be brief/);
});

test("A05: an in-memory SessionManager records cwd in the session header", () => {
  const cwd = mkdtempSync(join(tmpdir(), "pi-agent-dev-header-"));
  const manager = SessionManager.inMemory(cwd);
  assert.equal(manager.getHeader()?.cwd, cwd);
});

test("A05: PI_CODING_AGENT_DIR changes what getAgentDir() returns", () => {
  const previous = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = "/tmp/pi-agent-dev-env-agent";
  try {
    assert.equal(getAgentDir(), "/tmp/pi-agent-dev-env-agent");
  } finally {
    if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previous;
  }
});

test("A06: extension files load from additionalExtensionPaths even with noExtensions", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "pi-agent-dev-extfile-"));
  mkdirSync(join(cwd, "ext"), { recursive: true });
  const file = join(cwd, "ext", "hello.ts");
  writeFileSync(
    file,
    'import type { ExtensionFactory } from "@earendil-works/pi-coding-agent";\nexport default ((pi) => { pi.on("agent_start", () => {}); }) satisfies ExtensionFactory;\n',
  );
  const loader = new DefaultResourceLoader({
    cwd,
    agentDir: cwd,
    settingsManager: SettingsManager.inMemory({}, { projectTrusted: false }),
    noExtensions: true,
    additionalExtensionPaths: [file],
    noSkills: true,
    noPromptTemplates: true,
    noThemes: true,
    noContextFiles: true,
  });
  await loader.reload();
  assert.equal(loader.getExtensions().extensions.length, 1);
  assert.equal(loader.getExtensions().extensions[0]?.path, file);
});

test("A06: an extension file must default-export one factory function", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "pi-agent-dev-extbad-"));
  const file = join(cwd, "bad.ts");
  writeFileSync(file, "export default { not: 'a factory' };\n");
  const loader = new DefaultResourceLoader({
    cwd,
    agentDir: cwd,
    settingsManager: SettingsManager.inMemory({}, { projectTrusted: false }),
    noExtensions: true,
    additionalExtensionPaths: [file],
    noSkills: true,
    noPromptTemplates: true,
    noThemes: true,
    noContextFiles: true,
  });
  await loader.reload();
  assert.match(loader.getExtensions().errors[0]?.error ?? "", /does not export a valid factory function/);
});

test("A06: duplicate tool names keep the first extension and report a conflict; replaceable yields", async () => {
  const h = await createHarness();
  const dup = (description: string): ExtensionFactory => (pi) => {
    pi.registerTool({
      name: "dup",
      label: "Dup",
      description,
      parameters: Type.Object({}),
      execute: async () => ({ content: [{ type: "text", text: "ok" }], details: {} }),
    });
  };
  const firstWins = await newSession(h, { resourceLoader: await loaderWith([dup("first"), dup("second")], h) });
  assert.equal(firstWins.session.getToolDefinition("dup")?.description, "first");
  const conflictLoader = (firstWins.session.resourceLoader as DefaultResourceLoader).getExtensions();
  assert.match(conflictLoader.errors[0]?.error ?? "", /conflicts/);
  firstWins.session.dispose();

  const replaceable: InlineExtension = { name: "dup-owner", factory: dup("first"), replaceable: true };
  const yielded = await newSession(h, { resourceLoader: await loaderWith([replaceable, dup("second")], h) });
  assert.equal(yielded.session.getToolDefinition("dup")?.description, "second");
  const result = (yielded.session.resourceLoader as DefaultResourceLoader).getExtensions();
  assert.deepEqual(result.errors, []);
  assert.equal(result.extensions.length, 1);
  yielded.session.dispose();
  h.session.dispose();
});

async function loaderWith(factories: InlineExtension[], harness: Harness): Promise<DefaultResourceLoader> {
  const loader = new DefaultResourceLoader({
    cwd: harness.agentDir,
    agentDir: harness.agentDir,
    settingsManager: SettingsManager.inMemory({}, { projectTrusted: false }),
    noExtensions: true,
    extensionFactories: factories,
    noSkills: true,
    noPromptTemplates: true,
    noThemes: true,
    noContextFiles: true,
  });
  await loader.reload();
  return loader;
}

test("A06: a builtin-marked factory loads only via builtin:<name>, and disabledBuiltinExtensions removes it", async () => {
  const { createCodemodeExtension } = await import("@earendil-works/pi-coding-agent");
  const cwd = mkdtempSync(join(tmpdir(), "pi-agent-dev-builtin-"));
  const settingsManager = SettingsManager.inMemory({}, { projectTrusted: false });
  const load = async (additionalExtensionPaths: string[], disabledBuiltinExtensions?: string[]) => {
    const loader = new DefaultResourceLoader({
      cwd,
      agentDir: cwd,
      settingsManager,
      noExtensions: true,
      extensionFactories: [{ name: "codemode", factory: createCodemodeExtension({ mode: "on" }), builtin: true, replaceable: true }],
      ...(additionalExtensionPaths ? { additionalExtensionPaths } : {}),
      ...(disabledBuiltinExtensions ? { disabledBuiltinExtensions } : {}),
      noSkills: true,
      noPromptTemplates: true,
      noThemes: true,
      noContextFiles: true,
    });
    await loader.reload();
    return loader.getExtensions().extensions.map((extension) => extension.path);
  };

  assert.deepEqual(await load([]), []);
  assert.deepEqual(await load(["builtin:codemode"]), ["builtin:codemode"]);
  assert.deepEqual(await load(["builtin:codemode"], ["codemode"]), []);
});

test("A06: session.reload() re-runs extension factories and re-emits the session lifecycle", async () => {
  const reasons: string[] = [];
  let factories = 0;
  const h = await createHarness({
    factories: [
      (pi) => {
        factories += 1;
        pi.on("session_shutdown", (event) => {
          reasons.push(`shutdown:${event.reason}`);
        });
        pi.on("session_start", (event) => {
          reasons.push(`start:${event.reason}`);
        });
      },
    ],
  });
  assert.equal(factories, 1);
  assert.deepEqual(reasons, ["start:startup"]);
  await h.session.reload();
  assert.equal(factories, 2);
  assert.deepEqual(reasons, ["start:startup", "shutdown:reload", "start:reload"]);
  h.session.dispose();
});

test("A06: SDK sessions load no built-in codemode/tool_search until their factories and defaultTools are supplied", async () => {
  const h = await createHarness();
  assert.equal(h.session.getAllTools().some((tool) => tool.name === "codemode"), false);
  assert.equal(h.session.getAllTools().some((tool) => tool.name === "tool_search"), false);

  const { createCodemodeExtension, createToolSearchExtension } = await import("@earendil-works/pi-coding-agent");
  const loader = new DefaultResourceLoader({
    cwd: h.agentDir,
    agentDir: h.agentDir,
    settingsManager: SettingsManager.inMemory({ defaultTools: ["codemode", "tool_search"] }, { projectTrusted: false }),
    noExtensions: true,
    extensionFactories: [createCodemodeExtension({ mode: "on" }), createToolSearchExtension()],
    noSkills: true,
    noPromptTemplates: true,
    noThemes: true,
    noContextFiles: true,
  });
  await loader.reload();
  const { session } = await createAgentSession({
    cwd: h.agentDir,
    agentDir: h.agentDir,
    modelRuntime: h.modelRuntime,
    model: h.faux.getModel(),
    resourceLoader: loader,
    sessionManager: SessionManager.inMemory(h.agentDir),
    settingsManager: SettingsManager.inMemory({ defaultTools: ["codemode", "tool_search"] }, { projectTrusted: false }),
  });
  await session.bindExtensions({ mode: "print" });
  assert.deepEqual([...session.getActiveToolNames()].sort(), ["codemode", "tool_search"]);
  session.dispose();
  h.session.dispose();
});
test("A06: session.reload() activates tools newly added to the defaultTools setting file and keeps removed ones active", async () => {
  const h = await createHarness();
  h.session.dispose();
  const settingsFile = join(h.agentDir, "settings.json");
  const active = (session: AgentSession) => [...session.getActiveToolNames()].sort();
  writeFileSync(settingsFile, JSON.stringify({ defaultTools: ["read"] }));
  const settingsManager = SettingsManager.create(h.agentDir, h.agentDir);
  const { session } = await newSession(h, { model: h.faux.getModel(), settingsManager });
  try {
    assert.deepEqual(active(session), ["read"]);

    // SettingsManager has no setter for defaultTools. applyOverrides() changes the effective settings in memory
    // only, and reload() re-reads the storage layers, so the override does not survive it.
    settingsManager.applyOverrides({ defaultTools: ["read", "grep"] });
    assert.deepEqual(settingsManager.getDefaultTools(), ["read", "grep"]);
    await session.reload();
    assert.deepEqual(settingsManager.getDefaultTools(), ["read"]);
    assert.deepEqual(active(session), ["read"]);

    writeFileSync(settingsFile, JSON.stringify({ defaultTools: ["read", "ls"] }));
    await session.reload();
    assert.deepEqual(active(session), ["ls", "read"], "a tool newly added to the setting is activated");

    writeFileSync(settingsFile, JSON.stringify({ defaultTools: ["ls"] }));
    await session.reload();
    assert.deepEqual(active(session), ["ls", "read"], "a tool removed from the setting stays active");
  } finally {
    session.dispose();
  }
});
