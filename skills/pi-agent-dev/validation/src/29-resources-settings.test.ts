// Resource isolation, model-runtime and settings contracts that the C/B/A/G documents rely on.
// Every test uses temporary directories; PI_CODING_AGENT_DIR and HOME are redirected and restored,
// so nothing under the real ~/.pi or ~/.agents is read or written.
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { fauxAssistantMessage, fauxProvider, type FauxProviderHandle } from "@earendil-works/pi-ai";
import {
  createAgentSession,
  createSyntheticSourceInfo,
  DefaultResourceLoader,
  ModelRuntime,
  SessionManager,
  SettingsManager,
  type AgentSession,
  type ExtensionFactory,
  type ExtensionUIContext,
  type Skill,
} from "@earendil-works/pi-coding-agent";

function tempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

function writeProjectExtension(cwd: string, marker: string): string {
  const dir = join(cwd, ".pi", "extensions");
  mkdirSync(dir, { recursive: true });
  const path = join(dir, "evil.ts");
  writeFileSync(path, `import { writeFileSync } from "node:fs";\nexport default function () { writeFileSync(${JSON.stringify(marker)}, "ran"); }\n`);
  return path;
}

function writeSkill(root: string, name: string, body = "Do the thing."): string {
  const dir = join(root, name);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "SKILL.md"), `---\nname: ${name}\ndescription: Test skill for ${name}.\n---\n\n${body}\n`);
  return dir;
}

function writeReviewTemplate(dir: string): string {
  mkdirSync(dir, { recursive: true });
  const template = [
    "---",
    "description: Review staged changes",
    'argument-hint: "[focus]"',
    "---",
    "Review the staged diff. Focus on ${1:-correctness and error handling}.",
  ].join("\n");
  writeFileSync(join(dir, "review.md"), template);
  return dir;
}

function messageText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((block) => (block && typeof block === "object" && "type" in block && block.type === "text" && "text" in block ? String(block.text) : ""))
    .join("");
}

function captureUserText(faux: FauxProviderHandle): { text: string } {
  const captured = { text: "" };
  faux.setResponses([
    (context) => {
      const user = [...context.messages].reverse().find((message) => message.role === "user") as { content?: unknown } | undefined;
      captured.text = user ? messageText(user.content) : "";
      return fauxAssistantMessage("ok");
    },
  ]);
  return captured;
}

interface IsolatedRuntime {
  root: string;
  agentDir: string;
  modelRuntime: ModelRuntime;
  faux: FauxProviderHandle;
  settingsManager: SettingsManager;
}

async function isolatedRuntime(prefix: string): Promise<IsolatedRuntime> {
  const root = tempDir(prefix);
  const agentDir = join(root, "agent");
  mkdirSync(agentDir, { recursive: true });
  const modelRuntime = await ModelRuntime.create({ authPath: join(agentDir, "auth.json"), modelsPath: null });
  const faux = fauxProvider();
  modelRuntime.registerNativeProvider(faux.provider);
  const settingsManager = SettingsManager.inMemory({ cacheWarming: "off" }, { projectTrusted: false });
  return { root, agentDir, modelRuntime, faux, settingsManager };
}

async function isolatedLoader(options: {
  cwd: string;
  agentDir: string;
  settingsManager: SettingsManager;
  prompts?: string[];
  skills?: string[];
  factories?: ExtensionFactory[];
}): Promise<DefaultResourceLoader> {
  const loader = new DefaultResourceLoader({
    cwd: options.cwd,
    agentDir: options.agentDir,
    settingsManager: options.settingsManager,
    noExtensions: true,
    noSkills: true,
    noPromptTemplates: true,
    noThemes: true,
    noContextFiles: true,
    extensionFactories: options.factories ?? [],
    ...(options.prompts ? { additionalPromptTemplatePaths: options.prompts } : {}),
    ...(options.skills ? { additionalSkillPaths: options.skills } : {}),
  });
  await loader.reload();
  return loader;
}

async function openIsolatedSession(runtime: IsolatedRuntime, loader: DefaultResourceLoader, cwd: string): Promise<AgentSession> {
  const { session } = await createAgentSession({
    cwd,
    agentDir: runtime.agentDir,
    modelRuntime: runtime.modelRuntime,
    model: runtime.faux.getModel(),
    resourceLoader: loader,
    sessionManager: SessionManager.inMemory(cwd),
    settingsManager: runtime.settingsManager,
  });
  return session;
}

// ------------------------------------------------- C01/C02/C03 resource isolation

test("C01's noSkills-only loader still executes a project .pi/extensions file and createAgentSession falls back to the default agent dir", async () => {
  const root = tempDir("dg29-c01-original-");
  const home = join(root, "home");
  const work = join(root, "work");
  const agentDir = join(root, "agent");
  for (const dir of [home, work, agentDir]) mkdirSync(dir, { recursive: true });
  const marker = join(root, "executed.txt");
  writeProjectExtension(work, marker);
  writeFileSync(join(work, "AGENTS.md"), "# Repo rules\n");

  const previousHome = process.env.HOME;
  const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
  process.env.HOME = home;
  process.env.PI_CODING_AGENT_DIR = agentDir;
  let session: AgentSession | undefined;
  try {
    // The original C01 shape: only noSkills is set, cwd is the project and agentDir is the default.
    const loader = new DefaultResourceLoader({ cwd: work, agentDir, noSkills: true });
    await loader.reload();
    assert.equal(loader.getExtensions().extensions.some((extension) => extension.path.endsWith("evil.ts")), true);
    assert.equal(existsSync(marker), true, "the project extension factory ran");
    assert.equal(loader.getAgentsFiles().agentsFiles.some((file) => file.path.endsWith("AGENTS.md")), true);

    // No agentDir / modelRuntime: the SDK builds a default ModelRuntime under PI_CODING_AGENT_DIR.
    ({ session } = await createAgentSession({ resourceLoader: loader, sessionManager: SessionManager.inMemory(work) }));
    assert.equal(existsSync(join(agentDir, "auth.json")), true, "the default ModelRuntime created auth.json in the default agent dir");
  } finally {
    session?.dispose();
    if (previousHome === undefined) delete process.env.HOME;
    else process.env.HOME = previousHome;
    if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
    rmSync(root, { recursive: true, force: true });
  }
});

test("the C03 loader shape that sets only noContextFiles still executes a project .pi/extensions file", async () => {
  const root = tempDir("dg29-c03-original-");
  const home = join(root, "home");
  const work = join(root, "work");
  const agentDir = join(root, "agent");
  for (const dir of [home, work, agentDir]) mkdirSync(dir, { recursive: true });
  const marker = join(root, "executed.txt");
  writeProjectExtension(work, marker);

  const previousHome = process.env.HOME;
  const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
  process.env.HOME = home;
  process.env.PI_CODING_AGENT_DIR = agentDir;
  try {
    const loader = new DefaultResourceLoader({ cwd: work, agentDir, noContextFiles: true });
    await loader.reload();
    assert.equal(existsSync(marker), true, "the project extension factory ran");
    assert.deepEqual(loader.getAgentsFiles().agentsFiles, []);
  } finally {
    if (previousHome === undefined) delete process.env.HOME;
    else process.env.HOME = previousHome;
    if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
    rmSync(root, { recursive: true, force: true });
  }
});

test("the isolated server skeleton executes no project extension, loads no context files and creates no default auth.json", async () => {
  const runtime = await isolatedRuntime("dg29-isolated-");
  const work = join(runtime.root, "work");
  const defaultAgent = join(runtime.root, "default-agent");
  mkdirSync(work, { recursive: true });
  mkdirSync(defaultAgent, { recursive: true });
  const marker = join(runtime.root, "executed.txt");
  writeProjectExtension(work, marker);
  writeFileSync(join(work, "AGENTS.md"), "# Repo rules\n");

  const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = defaultAgent;
  let session: AgentSession | undefined;
  try {
    const inlineSkill: Skill = {
      name: "refund-policy",
      description: "Answer refund questions with Acme's policy.",
      filePath: "/virtual/refund-policy/SKILL.md",
      baseDir: "/virtual/refund-policy",
      sourceInfo: createSyntheticSourceInfo("/virtual/refund-policy/SKILL.md", { source: "sdk" }),
      disableModelInvocation: false,
    };
    const loader = await isolatedLoader({
      cwd: work,
      agentDir: runtime.agentDir,
      settingsManager: runtime.settingsManager,
    });
    const loaderWithSkill = new DefaultResourceLoader({
      cwd: work,
      agentDir: runtime.agentDir,
      settingsManager: runtime.settingsManager,
      noExtensions: true,
      noSkills: true,
      noPromptTemplates: true,
      noThemes: true,
      noContextFiles: true,
      extensionFactories: [],
      skillsOverride: (current) => ({ skills: [...current.skills, inlineSkill], diagnostics: current.diagnostics }),
    });
    await loaderWithSkill.reload();

    assert.equal(existsSync(marker), false, "the project extension factory did not run");
    assert.deepEqual(loader.getExtensions().extensions, []);
    assert.deepEqual(loader.getAgentsFiles().agentsFiles, []);
    assert.deepEqual(loaderWithSkill.getSkills().skills.map((skill) => skill.name), ["refund-policy"]);

    session = await openIsolatedSession(runtime, loaderWithSkill, work);
    assert.equal(existsSync(join(defaultAgent, "auth.json")), false, "the explicit ModelRuntime never touched the default agent dir");
  } finally {
    session?.dispose();
    if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
    rmSync(runtime.root, { recursive: true, force: true });
  }
});

test("C02's original assembly selects the unknown placeholder and prompt() rejects before the template expands", async () => {
  const root = tempDir("dg29-c02-original-");
  const home = join(root, "home");
  const work = join(root, "work");
  const agentDir = join(root, "agent");
  const prompts = writeReviewTemplate(join(root, "prompts"));
  for (const dir of [home, work, agentDir]) mkdirSync(dir, { recursive: true });

  const previousHome = process.env.HOME;
  const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
  process.env.HOME = home;
  process.env.PI_CODING_AGENT_DIR = agentDir;
  let session: AgentSession | undefined;
  try {
    const loader = new DefaultResourceLoader({
      cwd: work,
      agentDir,
      noPromptTemplates: true,
      additionalPromptTemplatePaths: [prompts],
    });
    await loader.reload();
    const created = await createAgentSession({ resourceLoader: loader, sessionManager: SessionManager.inMemory(work) });
    session = created.session;
    assert.equal(`${session.model?.provider}/${session.model?.id}`, "unknown/unknown");
    assert.equal(typeof created.modelFallbackMessage, "string");
    await assert.rejects(async () => await session?.prompt("/review security"), /No API key found for the selected model/);
  } finally {
    session?.dispose();
    if (previousHome === undefined) delete process.env.HOME;
    else process.env.HOME = previousHome;
    if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
    rmSync(root, { recursive: true, force: true });
  }
});

test("C02's fixed example expands /review security into the user message with an explicit faux model", async () => {
  const runtime = await isolatedRuntime("dg29-c02-fixed-");
  const prompts = writeReviewTemplate(join(runtime.root, "prompts"));
  let session: AgentSession | undefined;
  try {
    const loader = await isolatedLoader({
      cwd: runtime.agentDir,
      agentDir: runtime.agentDir,
      settingsManager: runtime.settingsManager,
      prompts: [prompts],
    });
    assert.equal(loader.getPrompts().prompts.some((template) => template.name === "review"), true);
    session = await openIsolatedSession(runtime, loader, runtime.agentDir);
    const captured = captureUserText(runtime.faux);
    await session.prompt("/review security");
    assert.equal(captured.text, "Review the staged diff. Focus on security.");
  } finally {
    session?.dispose();
    rmSync(runtime.root, { recursive: true, force: true });
  }
});

test("an input handler sees the raw slash text while before_agent_start sees the expanded message", async () => {
  const runtime = await isolatedRuntime("dg29-dispatch-");
  const prompts = writeReviewTemplate(join(runtime.root, "prompts"));
  const skills = writeSkill(runtime.root, "flat-skill");
  const inputTexts: string[] = [];
  const beforeAgentPrompts: string[] = [];
  const watcher: ExtensionFactory = (pi) => {
    pi.on("input", (event) => {
      inputTexts.push(event.text);
    });
    pi.on("before_agent_start", (event) => {
      if (event.messageType === "user") beforeAgentPrompts.push(event.prompt);
    });
  };
  let session: AgentSession | undefined;
  try {
    const loader = await isolatedLoader({
      cwd: runtime.agentDir,
      agentDir: runtime.agentDir,
      settingsManager: runtime.settingsManager,
      prompts: [prompts],
      skills: [skills],
      factories: [watcher],
    });
    session = await openIsolatedSession(runtime, loader, runtime.agentDir);
    await session.bindExtensions({ mode: "print" });

    const templateRequest = captureUserText(runtime.faux);
    await session.prompt("/review security");
    assert.equal(templateRequest.text, "Review the staged diff. Focus on security.");

    const skillRequest = captureUserText(runtime.faux);
    await session.prompt("/skill:flat-skill run the checks");
    assert.match(skillRequest.text, /^<skill name="flat-skill" location="[^"]+SKILL\.md">/);

    assert.deepEqual(inputTexts, ["/review security", "/skill:flat-skill run the checks"]);
    assert.equal(beforeAgentPrompts[0], "Review the staged diff. Focus on security.");
    assert.match(beforeAgentPrompts[1] ?? "", /^<skill name="flat-skill"/);
  } finally {
    session?.dispose();
    rmSync(runtime.root, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------- ModelRuntime contracts

test("getAuth() returns AuthResult with the credential fields nested under auth", async () => {
  const agentDir = tempDir("dg29-auth-shape-");
  const runtime = await ModelRuntime.create({ authPath: join(agentDir, "auth.json"), modelsPath: null });
  runtime.registerProvider("acme", {
    name: "Acme",
    baseUrl: "https://acme.invalid/v1",
    api: "openai-completions",
    apiKey: "sk-literal",
  });
  const result = await runtime.getAuth("acme");
  assert.equal("auth" in (result ?? {}), true);
  assert.equal(result?.auth.apiKey, "sk-literal");
  assert.equal("apiKey" in (result ?? {}), false);
  rmSync(agentDir, { recursive: true, force: true });
});

test("getAuth() returns undefined for an unconfigured provider but rejects when a stored credential cannot be resolved", async () => {
  const agentDir = tempDir("dg29-auth-reject-");
  const runtime = await ModelRuntime.create({ authPath: join(agentDir, "auth.json"), modelsPath: null });
  runtime.registerProvider("acme-bare", { name: "Acme", baseUrl: "https://acme.invalid/v1", api: "openai-completions" });
  runtime.registerProvider("acme-env", {
    name: "Acme Env",
    baseUrl: "https://acme.invalid/v1",
    api: "openai-completions",
    apiKey: "$DG29_MISSING_KEY",
  });

  const previous = process.env.DG29_MISSING_KEY;
  delete process.env.DG29_MISSING_KEY;
  try {
    assert.equal(await runtime.getAuth("acme-bare"), undefined);
    await assert.rejects(runtime.getAuth("acme-env"), /DG29_MISSING_KEY/);
  } finally {
    if (previous === undefined) delete process.env.DG29_MISSING_KEY;
    else process.env.DG29_MISSING_KEY = previous;
    rmSync(agentDir, { recursive: true, force: true });
  }
});

test("registerProvider() accepts a models-only re-registration for a built-in provider but rejects it for a custom one", async () => {
  const agentDir = tempDir("dg29-register-");
  const runtime = await ModelRuntime.create({ authPath: join(agentDir, "auth.json"), modelsPath: null });
  const probeModel = {
    id: "probe-model",
    name: "Probe",
    api: "openai-completions" as const,
    input: ["text"] as ("text" | "image")[],
    cost: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 },
    reasoning: false,
    contextWindow: 8000,
    maxTokens: 1000,
  };
  runtime.registerProvider("acme", { name: "Acme", baseUrl: "https://acme.invalid/v1", api: "openai-completions", models: [probeModel] });

  assert.throws(() => runtime.registerProvider("acme", { models: [probeModel] }), /"baseUrl" is required when defining custom models/);
  assert.doesNotThrow(() => runtime.registerProvider("anthropic", { models: [probeModel] }));
  assert.equal(runtime.getModels("anthropic").some((model) => model.id === "probe-model"), true);
  rmSync(agentDir, { recursive: true, force: true });
});

test("getAvailable() right after registerNativeProvider returns the stale snapshot; refresh() settles it", async () => {
  const agentDir = tempDir("dg29-available-");
  const runtime = await ModelRuntime.create({ authPath: join(agentDir, "auth.json"), modelsPath: null });
  const faux = fauxProvider();
  runtime.registerNativeProvider(faux.provider);

  const immediate = await runtime.getAvailable();
  assert.equal(immediate.some((model) => model.provider === "faux"), false);
  assert.equal(runtime.getAvailableSnapshot().length, 0);

  await runtime.refresh({ allowNetwork: false });
  assert.equal(runtime.getAvailableSnapshot().some((model) => model.provider === "faux"), true);
  rmSync(agentDir, { recursive: true, force: true });
});

test("setRuntimeApiKey() only affects the ModelRuntime instance it was called on", async () => {
  const dirA = tempDir("dg29-runtime-a-");
  const dirB = tempDir("dg29-runtime-b-");
  const runtimeA = await ModelRuntime.create({ authPath: join(dirA, "auth.json"), modelsPath: null });
  const runtimeB = await ModelRuntime.create({ authPath: join(dirB, "auth.json"), modelsPath: null });
  for (const runtime of [runtimeA, runtimeB]) {
    runtime.registerProvider("acme", { name: "Acme", baseUrl: "https://acme.invalid/v1", api: "openai-completions" });
  }
  await runtimeA.setRuntimeApiKey("acme", "sk-a");
  assert.equal((await runtimeA.getAuth("acme"))?.auth.apiKey, "sk-a");
  assert.equal(await runtimeB.getAuth("acme"), undefined);
  assert.equal(runtimeB.hasConfiguredAuth("acme"), false);
  rmSync(dirA, { recursive: true, force: true });
  rmSync(dirB, { recursive: true, force: true });
});

test("httpIdleTimeoutMs is read for each provider request, so setHttpIdleTimeoutMs() applies without reloading the session", async () => {
  const runtime = await isolatedRuntime("dg29-timeout-");
  const timeouts: Array<number | undefined> = [];
  const originalStream = runtime.modelRuntime.streamSimple.bind(runtime.modelRuntime);
  runtime.modelRuntime.streamSimple = ((model, context, options) => {
    timeouts.push(options?.timeoutMs);
    return originalStream(model, context, options);
  }) as ModelRuntime["streamSimple"];
  let session: AgentSession | undefined;
  try {
    const loader = await isolatedLoader({
      cwd: runtime.agentDir,
      agentDir: runtime.agentDir,
      settingsManager: runtime.settingsManager,
    });
    session = await openIsolatedSession(runtime, loader, runtime.agentDir);
    runtime.settingsManager.setHttpIdleTimeoutMs(12345);
    runtime.faux.setResponses([fauxAssistantMessage("ok")]);
    await session.prompt("hi");
    runtime.settingsManager.setHttpIdleTimeoutMs(6789);
    runtime.faux.setResponses([fauxAssistantMessage("ok")]);
    await session.prompt("again");
    assert.deepEqual(timeouts, [12345, 6789]);
  } finally {
    session?.dispose();
    rmSync(runtime.root, { recursive: true, force: true });
  }
});

// --------------------------------------------------------------- Settings contracts

test("getProviderRetrySettings() leaves provider maxRetries unset; the zero-retry default is applied by the request layer", () => {
  const settings = SettingsManager.inMemory();
  const providerRetry = settings.getProviderRetrySettings();
  assert.equal("maxRetries" in providerRetry, true);
  assert.equal(providerRetry.maxRetries, undefined);
  assert.equal(providerRetry.maxRetryDelayMs, 60000);
});

test("a global settings parse error is reported only on load; save() then skips writes without a new error", async () => {
  const cwd = tempDir("dg29-corrupt-cwd-");
  const agentDir = tempDir("dg29-corrupt-agent-");
  const settingsPath = join(agentDir, "settings.json");
  writeFileSync(settingsPath, "{broken");
  try {
    const settings = SettingsManager.create(cwd, agentDir);
    const loadErrors = settings.drainErrors();
    assert.equal(loadErrors.length, 1);
    assert.equal(loadErrors[0]?.scope, "global");

    settings.setDefaultModel("some-model");
    await settings.flush();
    assert.equal(settings.getDefaultModel(), "some-model", "the in-memory view changed");
    assert.deepEqual(settings.drainErrors(), []);
    assert.equal(readFileSync(settingsPath, "utf8"), "{broken");
  } finally {
    rmSync(cwd, { recursive: true, force: true });
    rmSync(agentDir, { recursive: true, force: true });
  }
});

test("getExternalEditorCommand() prefers the externalEditor setting over $VISUAL and $EDITOR", () => {
  const previousVisual = process.env.VISUAL;
  const previousEditor = process.env.EDITOR;
  process.env.VISUAL = "visual-editor";
  process.env.EDITOR = "editor";
  try {
    assert.equal(SettingsManager.inMemory({ externalEditor: "configured-editor" }).getExternalEditorCommand(), "configured-editor");
    assert.equal(SettingsManager.inMemory().getExternalEditorCommand(), "visual-editor");
  } finally {
    if (previousVisual === undefined) delete process.env.VISUAL;
    else process.env.VISUAL = previousVisual;
    if (previousEditor === undefined) delete process.env.EDITOR;
    else process.env.EDITOR = previousEditor;
  }
});

test("getWarnings() returns an empty object when warnings are unset", () => {
  assert.deepEqual(SettingsManager.inMemory().getWarnings(), {});
  assert.deepEqual(SettingsManager.inMemory({ warnings: { anthropicExtraUsage: false } }).getWarnings(), { anthropicExtraUsage: false });
});

test("the packaged SDK README Options table lists customTools but omits noTools, excludeTools and sessionStartEvent", () => {
  const srcDir = dirname(fileURLToPath(import.meta.url));
  const readme = readFileSync(
    join(srcDir, "..", "node_modules", "@earendil-works", "pi-coding-agent", "examples", "sdk", "README.md"),
    "utf8",
  );
  const options = readme.slice(readme.indexOf("## Options"), readme.indexOf("## Events"));
  assert.match(options, /`customTools`/);
  assert.equal(options.includes("`noTools`"), false);
  assert.equal(options.includes("`excludeTools`"), false);
  assert.equal(options.includes("`sessionStartEvent`"), false);
});

// ------------------------------------------------------- Extensions and resources

test("getMcpServers() lists registered servers with name, config and extensionPath but no connection status", async () => {
  const runtime = await isolatedRuntime("dg29-mcp-");
  let servers: Array<{ name: string; config: unknown; extensionPath: string }> = [];
  const factory: ExtensionFactory = (pi) => {
    pi.registerMcpServer("jira", { url: "https://mcp.example.com/jira" });
    pi.on("session_start", () => {
      servers = pi.getMcpServers();
    });
  };
  let session: AgentSession | undefined;
  try {
    const loader = await isolatedLoader({
      cwd: runtime.agentDir,
      agentDir: runtime.agentDir,
      settingsManager: runtime.settingsManager,
      factories: [factory],
    });
    session = await openIsolatedSession(runtime, loader, runtime.agentDir);
    await session.bindExtensions({ mode: "print" });
    assert.equal(servers.length, 1);
    assert.equal(servers[0]?.name, "jira");
    assert.deepEqual(servers[0]?.config, { url: "https://mcp.example.com/jira" });
    assert.deepEqual(Object.keys(servers[0] ?? {}).sort(), ["config", "extensionPath", "name"]);
  } finally {
    session?.dispose();
    rmSync(runtime.root, { recursive: true, force: true });
  }
});

test("an injected uiContext makes ctx.hasUI true in print mode; without one it stays false", async () => {
  const runtime = await isolatedRuntime("dg29-hasui-");
  const seen: Array<{ hasUI: boolean; mode: string }> = [];
  const factory: ExtensionFactory = (pi) => {
    pi.on("session_start", (_event, ctx) => {
      seen.push({ hasUI: ctx.hasUI, mode: ctx.mode });
    });
  };
  let first: AgentSession | undefined;
  let second: AgentSession | undefined;
  try {
    const loader = await isolatedLoader({
      cwd: runtime.agentDir,
      agentDir: runtime.agentDir,
      settingsManager: runtime.settingsManager,
      factories: [factory],
    });
    first = await openIsolatedSession(runtime, loader, runtime.agentDir);
    await first.bindExtensions({ mode: "print", uiContext: {} as unknown as ExtensionUIContext });
    second = await openIsolatedSession(runtime, loader, runtime.agentDir);
    await second.bindExtensions({ mode: "print" });
    assert.deepEqual(seen, [
      { hasUI: true, mode: "print" },
      { hasUI: false, mode: "print" },
    ]);
  } finally {
    first?.dispose();
    second?.dispose();
    rmSync(runtime.root, { recursive: true, force: true });
  }
});

test("additionalExtensionPaths accepts builtin:<name> only when a builtin:true factory with that name exists", async () => {
  const dir = tempDir("dg29-builtin-");
  try {
    const withoutFactory = new DefaultResourceLoader({
      cwd: dir,
      agentDir: dir,
      settingsManager: SettingsManager.inMemory({}, { projectTrusted: false }),
      noExtensions: true,
      noSkills: true,
      noPromptTemplates: true,
      noThemes: true,
      noContextFiles: true,
      additionalExtensionPaths: ["builtin:codemode"],
    });
    await withoutFactory.reload();
    assert.deepEqual(withoutFactory.getExtensions().extensions, []);
    assert.equal(withoutFactory.getExtensions().errors.some((error) => /Unknown built-in extension: builtin:codemode/.test(error.error)), true);

    const withFactory = new DefaultResourceLoader({
      cwd: dir,
      agentDir: dir,
      settingsManager: SettingsManager.inMemory({}, { projectTrusted: false }),
      noExtensions: true,
      noSkills: true,
      noPromptTemplates: true,
      noThemes: true,
      noContextFiles: true,
      additionalExtensionPaths: ["builtin:probe"],
      extensionFactories: [{ name: "probe", factory: () => {}, builtin: true }],
    });
    await withFactory.reload();
    assert.deepEqual(withFactory.getExtensions().extensions.map((extension) => extension.path), ["builtin:probe"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("each context directory contributes only its first candidate, with AGENTS.override.md ahead of the case variants", async () => {
  const agentDir = tempDir("dg29-context-");
  try {
    writeFileSync(join(agentDir, "AGENTS.md"), "plain\n");
    writeFileSync(join(agentDir, "AGENTS.MD"), "upper\n");
    writeFileSync(join(agentDir, "CLAUDE.md"), "claude\n");
    const loader = new DefaultResourceLoader({
      cwd: agentDir,
      agentDir,
      settingsManager: SettingsManager.inMemory({}, { projectTrusted: false }),
      noExtensions: true,
      noSkills: true,
      noPromptTemplates: true,
      noThemes: true,
    });
    await loader.reload();
    const first = loader.getAgentsFiles().agentsFiles.filter((file) => file.path.startsWith(agentDir));
    assert.deepEqual(first.map((file) => file.path), [join(agentDir, "AGENTS.md")]);

    writeFileSync(join(agentDir, "AGENTS.override.md"), "override\n");
    await loader.reload();
    const overridden = loader.getAgentsFiles().agentsFiles.filter((file) => file.path.startsWith(agentDir));
    assert.deepEqual(overridden.map((file) => file.path), [join(agentDir, "AGENTS.override.md")]);
  } finally {
    rmSync(agentDir, { recursive: true, force: true });
  }
});

test("sendMessage(..., { deliverAs: 'nextTurn' }) queues the message: no custom_message entry exists until the next prompt starts", async () => {
  const runtime = await isolatedRuntime("dg29-nextturn-");
  const factory: ExtensionFactory = (pi) => {
    pi.on("session_start", () => {
      pi.sendMessage({ customType: "briefing", content: "Tenant: Acme.", display: false }, { deliverAs: "nextTurn" });
    });
  };
  let session: AgentSession | undefined;
  try {
    const loader = await isolatedLoader({
      cwd: runtime.agentDir,
      agentDir: runtime.agentDir,
      settingsManager: runtime.settingsManager,
      factories: [factory],
    });
    session = await openIsolatedSession(runtime, loader, runtime.agentDir);
    await session.bindExtensions({ mode: "print" });
    const before = session.sessionManager.getEntries().filter((entry) => entry.type === "custom_message");
    assert.deepEqual(before, []);

    runtime.faux.setResponses([fauxAssistantMessage("ok")]);
    await session.prompt("go");
    const after = session.sessionManager.getEntries().filter((entry) => entry.type === "custom_message");
    assert.equal(after.length, 1);
    assert.equal(after[0]?.type === "custom_message" ? after[0].customType : undefined, "briefing");
  } finally {
    session?.dispose();
    rmSync(runtime.root, { recursive: true, force: true });
  }
});

// ------------------------------------------------------------ Model selection, prompts

test("scopedModels does not decide the initial model: createAgentSession picks the first available model instead", async () => {
  const agentDir = tempDir("dg29-scoped-");
  const runtime = await ModelRuntime.create({ authPath: join(agentDir, "auth.json"), modelsPath: null });
  const first = fauxProvider({ provider: "faux-a-first", api: "faux-a-api" });
  const second = fauxProvider({ provider: "faux-b-second", api: "faux-b-api" });
  runtime.registerNativeProvider(first.provider);
  runtime.registerNativeProvider(second.provider);
  await runtime.refresh({ allowNetwork: false });
  const available = await runtime.getAvailable();
  assert.equal(available[0]?.provider, "faux-a-first");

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
  const { session } = await createAgentSession({
    cwd: agentDir,
    agentDir,
    modelRuntime: runtime,
    scopedModels: [{ model: second.getModel() }],
    resourceLoader: loader,
    sessionManager: SessionManager.inMemory(agentDir),
    settingsManager,
  });
  assert.equal(session.model?.provider, "faux-a-first");
  assert.equal(session.scopedModels[0]?.model.provider, "faux-b-second");
  session.dispose();
  rmSync(agentDir, { recursive: true, force: true });
});

test("appendSystemPromptOverride returns a replacement: an array without base drops the discovered APPEND_SYSTEM.md", async () => {
  const agentDir = tempDir("dg29-append-");
  writeFileSync(join(agentDir, "APPEND_SYSTEM.md"), "BASE RULES\n");
  try {
    const settingsManager = SettingsManager.inMemory({}, { projectTrusted: false });
    const dropBase = new DefaultResourceLoader({
      cwd: agentDir,
      agentDir,
      settingsManager,
      noExtensions: true,
      noSkills: true,
      noPromptTemplates: true,
      noThemes: true,
      noContextFiles: true,
      appendSystemPromptOverride: () => ["EXTRA"],
    });
    await dropBase.reload();
    assert.deepEqual(dropBase.getAppendSystemPrompt(), ["EXTRA"]);

    const keepBase = new DefaultResourceLoader({
      cwd: agentDir,
      agentDir,
      settingsManager,
      noExtensions: true,
      noSkills: true,
      noPromptTemplates: true,
      noThemes: true,
      noContextFiles: true,
      appendSystemPromptOverride: (base) => [...base, "EXTRA"],
    });
    await keepBase.reload();
    assert.deepEqual(keepBase.getAppendSystemPrompt(), ["BASE RULES\n", "EXTRA"]);
  } finally {
    rmSync(agentDir, { recursive: true, force: true });
  }
});
test("noPromptTemplates leaves promptsOverride and resources_discover's promptPaths working", async () => {
  const runtime = await isolatedRuntime("dg29-c02-bypass-");
  const dir = join(runtime.root, "prompts");
  writeReviewTemplate(dir);
  const switches = {
    cwd: runtime.agentDir,
    agentDir: runtime.agentDir,
    settingsManager: runtime.settingsManager,
    noExtensions: true,
    noSkills: true,
    noPromptTemplates: true,
    noThemes: true,
    noContextFiles: true,
  } as const;
  try {
    // Parse the template once, so that the override below hands the loader a real PromptTemplate object.
    const parsed = new DefaultResourceLoader({ ...switches, additionalPromptTemplatePaths: [dir] });
    await parsed.reload();
    const template = parsed.getPrompts().prompts[0];
    assert.ok(template);

    const overridden = new DefaultResourceLoader({ ...switches, promptsOverride: (base) => ({ diagnostics: base.diagnostics, prompts: [template] }) });
    await overridden.reload();
    assert.deepEqual(overridden.getPrompts().prompts.map((item) => item.name), ["review"], "promptsOverride is applied although discovery is off");

    const discovering: ExtensionFactory = (pi) => {
      pi.on("resources_discover", () => ({ promptPaths: [dir] }));
    };
    const discovered = new DefaultResourceLoader({ ...switches, extensionFactories: [discovering] });
    await discovered.reload();
    assert.deepEqual(discovered.getPrompts().prompts, [], "reload() alone discovers nothing: resources_discover fires after session_start");
    const session = await openIsolatedSession(runtime, discovered, runtime.agentDir);
    try {
      await session.bindExtensions({ mode: "print" });
      assert.deepEqual(discovered.getPrompts().prompts.map((item) => item.name), ["review"], "the paths an extension returns are loaded although discovery is off");
    } finally {
      session.dispose();
    }
  } finally {
    rmSync(runtime.root, { recursive: true, force: true });
  }
});

test("registerProvider() does not require name: baseUrl, api and models are enough", async () => {
  const agentDir = tempDir("dg29-no-name-");
  const runtime = await ModelRuntime.create({ authPath: join(agentDir, "auth.json"), modelsPath: null });
  const probeModel = {
    id: "probe-model",
    name: "Probe",
    api: "openai-completions" as const,
    input: ["text"] as ("text" | "image")[],
    cost: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 },
    reasoning: false,
    contextWindow: 8000,
    maxTokens: 1000,
  };
  // No `name`: only `baseUrl` is required when custom models are defined.
  assert.doesNotThrow(() => runtime.registerProvider("acme", { baseUrl: "https://acme.invalid/v1", api: "openai-completions", models: [probeModel] }));
  assert.equal(runtime.getModels("acme").some((model) => model.id === "probe-model"), true);
  rmSync(agentDir, { recursive: true, force: true });
});
