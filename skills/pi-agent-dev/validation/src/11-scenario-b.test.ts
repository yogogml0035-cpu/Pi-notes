// Scenario B: credential sources, settings, model catalogs, project trust.
// Every test uses temporary directories or in-memory stores; nothing under ~/.pi is read or written.
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { InMemoryCredentialStore } from "@earendil-works/pi-ai";
import {
  DefaultResourceLoader,
  hasTrustRequiringProjectResources,
  loadProjectContextFiles,
  ModelRegistry,
  ModelRuntime,
  ProjectTrustStore,
  readStoredCredential,
  SettingsManager,
  type ExtensionFactory,
} from "@earendil-works/pi-coding-agent";
import { createHarness } from "./kit.ts";

function tempDir(): string {
  return mkdtempSync(join(tmpdir(), "pi-agent-dev-b-"));
}

function providerModels() {
  return [
    {
      id: "acme-chat",
      name: "Acme Chat",
      api: "openai-completions" as const,
      input: ["text"] as ("text" | "image")[],
      cost: { input: 1, output: 2, cacheRead: 0.1, cacheWrite: 1.25 },
      reasoning: false,
      contextWindow: 32000,
      maxTokens: 4096,
    },
  ];
}

// ---------------------------------------------------------------- B01 auth

test("an injected credential store replaces auth.json for ModelRuntime", async () => {
  const agentDir = tempDir();
  const store = new InMemoryCredentialStore();
  await store.modify("anthropic", async () => ({ type: "api_key", key: "from-store" }));
  const runtime = await ModelRuntime.create({
    credentials: store,
    authPath: join(agentDir, "auth.json"),
    modelsPath: null,
  });
  assert.equal(runtime.hasConfiguredAuth("anthropic"), true);
  const auth = await runtime.getAuth("anthropic");
  assert.equal(auth?.auth.apiKey, "from-store");
  // The injected store was used, so no auth file was created.
  assert.equal(existsSync(join(agentDir, "auth.json")), false);
});

test("setRuntimeApiKey() overrides the stored credential without writing auth.json", async () => {
  const agentDir = tempDir();
  const authPath = join(agentDir, "auth.json");
  writeFileSync(authPath, JSON.stringify({ anthropic: { type: "api_key", key: "stored-key" } }));
  const runtime = await ModelRuntime.create({ authPath, modelsPath: null });

  assert.equal((await runtime.getAuth("anthropic"))?.auth.apiKey, "stored-key");
  await runtime.setRuntimeApiKey("anthropic", "runtime-key");
  assert.equal((await runtime.getAuth("anthropic"))?.auth.apiKey, "runtime-key");
  assert.equal(runtime.getProviderAuthStatus("anthropic").source, "runtime");
  // The runtime key lives in memory only: the file still holds the stored key.
  assert.match(readFileSync(authPath, "utf8"), /stored-key/);

  await runtime.removeRuntimeApiKey("anthropic");
  assert.equal((await runtime.getAuth("anthropic"))?.auth.apiKey, "stored-key");
});

test("auth.json holds one tagged credential per provider and readStoredCredential() reads it", () => {
  const agentDir = tempDir();
  const authPath = join(agentDir, "auth.json");
  writeFileSync(
    authPath,
    JSON.stringify({
      anthropic: { type: "api_key", key: "sk-ant", env: { EXTRA: "1" } },
      openai: { type: "oauth", refresh: "refresh-token", access: "access-token", expires: 1893456000000 },
    }),
  );
  const apiKey = readStoredCredential("anthropic", authPath);
  assert.equal(apiKey?.type, "api_key");
  if (apiKey?.type === "api_key") {
    assert.equal(apiKey.key, "sk-ant");
    assert.equal(apiKey.env?.EXTRA, "1");
  }
  const oauth = readStoredCredential("openai", authPath);
  assert.equal(oauth?.type, "oauth");
  assert.equal(readStoredCredential("missing", authPath), undefined);
});

test("registerProvider() adds catalog models and reports its configured apiKey", async () => {
  const runtime = await ModelRuntime.create({ authPath: join(tempDir(), "auth.json"), modelsPath: null });
  runtime.registerProvider("acme", {
    name: "Acme",
    baseUrl: "https://acme.invalid/v1",
    api: "openai-completions",
    apiKey: "sk-literal",
    models: providerModels(),
  });
  const model = runtime.getModel("acme", "acme-chat");
  assert.equal(model?.provider, "acme");
  assert.equal(model?.contextWindow, 32000);
  assert.equal(runtime.getProviderAuthStatus("acme").configured, true);
  assert.equal((await runtime.getAuth("acme"))?.auth.apiKey, "sk-literal");
});

test("a provider key written as $ENV is resolved at request time and rejects while the variable is missing", async () => {
  const runtime = await ModelRuntime.create({ authPath: join(tempDir(), "auth.json"), modelsPath: null });
  runtime.registerProvider("acme-env", {
    name: "Acme Env",
    baseUrl: "https://acme.invalid/v1",
    api: "openai-completions",
    apiKey: "$ACME_TEST_API_KEY",
    models: providerModels(),
  });

  const previous = process.env.ACME_TEST_API_KEY;
  delete process.env.ACME_TEST_API_KEY;
  try {
    await assert.rejects(runtime.getAuth("acme-env"), /ACME_TEST_API_KEY/);
    process.env.ACME_TEST_API_KEY = "sk-from-env";
    assert.equal((await runtime.getAuth("acme-env"))?.auth.apiKey, "sk-from-env");
  } finally {
    if (previous === undefined) delete process.env.ACME_TEST_API_KEY;
    else process.env.ACME_TEST_API_KEY = previous;
  }
});

// ------------------------------------------------------------ B02 settings

test("SettingsManager.inMemory() reports the baseline defaults", () => {
  const settings = SettingsManager.inMemory();
  assert.deepEqual(settings.getCompactionSettings(), { enabled: true, reserveTokens: 16384, keepRecentTokens: 20000 });
  assert.deepEqual(settings.getRetrySettings(), { enabled: true, maxRetries: 3, baseDelayMs: 2000, maxAgentDelayMs: 60000 });
  assert.equal(settings.getProviderRetrySettings().maxRetryDelayMs, 60000);
  assert.equal(settings.getHttpIdleTimeoutMs(), 300000);
  assert.equal(settings.getCacheWarmingMode(), "idle");
  assert.equal(settings.getSteeringMode(), "one-at-a-time");
  assert.equal(settings.getFollowUpMode(), "one-at-a-time");
  assert.equal(settings.getDefaultProjectTrust(), "ask");
  assert.equal(settings.getDefaultTools(), undefined);
  assert.equal(settings.isProjectTrusted(), true);
});

test("inMemory settings take overrides and setters persist to the in-memory store only", async () => {
  const settings = SettingsManager.inMemory({ compaction: { enabled: false }, retry: { maxRetries: 7 }, defaultTools: ["read"] });
  assert.equal(settings.getCompactionEnabled(), false);
  assert.equal(settings.getRetrySettings().maxRetries, 7);
  assert.deepEqual(settings.getDefaultTools(), ["read"]);

  settings.setCompactionEnabled(true);
  settings.setSteeringMode("all");
  await settings.flush();
  assert.equal(settings.getCompactionSettings().enabled, true);
  assert.equal(settings.getSettings().steeringMode, "all");
});

test("SettingsManager.create() trusts the working directory by default and merges project settings over global", () => {
  const cwd = tempDir();
  const agentDir = tempDir();
  mkdirSync(join(cwd, ".pi"), { recursive: true });
  writeFileSync(join(cwd, ".pi", "settings.json"), JSON.stringify({ defaultTools: ["read"] }));
  writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ defaultTools: ["bash"], compaction: { keepRecentTokens: 1000 } }));

  const settings = SettingsManager.create(cwd, agentDir);
  assert.equal(settings.isProjectTrusted(), true);
  assert.deepEqual(settings.getDefaultTools(), ["read"]);
  assert.equal(settings.getCompactionSettings().keepRecentTokens, 1000);
});

test("projectTrusted: false ignores project settings and refuses project writes", () => {
  const cwd = tempDir();
  const agentDir = tempDir();
  mkdirSync(join(cwd, ".pi"), { recursive: true });
  writeFileSync(join(cwd, ".pi", "settings.json"), JSON.stringify({ defaultTools: ["read"] }));

  const settings = SettingsManager.create(cwd, agentDir, { projectTrusted: false });
  assert.equal(settings.isProjectTrusted(), false);
  assert.equal(settings.getDefaultTools(), undefined);
  assert.throws(() => settings.setProjectExtensionPaths([".pi/extensions/x.ts"]), /not trusted/);
});

test("cacheWarming is read from global settings only", () => {
  const cwd = tempDir();
  const agentDir = tempDir();
  mkdirSync(join(cwd, ".pi"), { recursive: true });
  writeFileSync(join(cwd, ".pi", "settings.json"), JSON.stringify({ cacheWarming: "off" }));
  writeFileSync(join(agentDir, "settings.json"), JSON.stringify({}));
  assert.equal(SettingsManager.create(cwd, agentDir).getCacheWarmingMode(), "idle");

  writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ cacheWarming: "off" }));
  assert.equal(SettingsManager.create(cwd, agentDir).getCacheWarmingMode(), "off");
});

// ------------------------------------------------------------- B03 models

test("getModels() lists the catalog while getAvailable() filters providers with unresolved auth", async () => {
  const runtime = await ModelRuntime.create({ authPath: join(tempDir(), "auth.json"), modelsPath: null });
  const previous = process.env.DG_B_TEST_KEY;
  delete process.env.DG_B_TEST_KEY;
  try {
    runtime.registerProvider("acme-pending", {
      name: "Acme Pending",
      baseUrl: "https://acme.invalid/v1",
      api: "openai-completions",
      apiKey: "$DG_B_TEST_KEY",
      models: providerModels(),
    });
    // The catalog is complete regardless of credentials.
    assert.equal(runtime.getModels("acme-pending").length, 1);
    assert.equal(runtime.getModel("acme-pending", "acme-chat")?.id, "acme-chat");
    // Availability is filtered by whether auth resolves.
    await runtime.getAvailable();
    assert.equal(runtime.hasConfiguredAuth("acme-pending"), false);
    assert.equal((await runtime.getAvailable()).some((model) => model.provider === "acme-pending"), false);
    assert.equal(runtime.getAvailableSnapshot().some((model) => model.provider === "acme-pending"), false);
  } finally {
    if (previous === undefined) delete process.env.DG_B_TEST_KEY;
    else process.env.DG_B_TEST_KEY = previous;
  }
});

test("an extension sees a synchronous ctx.modelRegistry backed by the same snapshot", async () => {
  let snapshot: string[] | undefined;
  let found: string | undefined;
  let configured: boolean | undefined;
  const factory: ExtensionFactory = (pi) => {
    pi.on("session_start", (_event, ctx) => {
      snapshot = ctx.modelRegistry.getAvailable().map((model) => `${model.provider}/${model.id}`);
      found = ctx.modelRegistry.find("faux", "faux-1")?.id;
      configured = ctx.modelRegistry.hasConfiguredAuth(ctx.modelRegistry.find("faux", "faux-1")!);
    });
  };
  const h = await createHarness({ factories: [factory] });
  assert.deepEqual(snapshot, []);
  assert.equal(found, "faux-1");
  assert.equal(configured, false);
  h.session.dispose();
});

test("the faux provider counts as configured because its auth resolves an empty object", async () => {
  const h = await createHarness();
  await h.modelRuntime.getAvailable();
  assert.equal(h.modelRuntime.hasConfiguredAuth("faux"), true);
  assert.deepEqual((await h.modelRuntime.getAvailable()).map((model) => `${model.provider}/${model.id}`), ["faux/faux-1"]);
  h.session.dispose();
});

test("models.json adds providers and models to the catalog", async () => {
  const agentDir = tempDir();
  const modelsPath = join(agentDir, "models.json");
  writeFileSync(
    modelsPath,
    JSON.stringify({
      providers: {
        acme: {
          name: "Acme",
          baseUrl: "https://acme.invalid/v1",
          api: "openai-completions",
          apiKey: "sk-literal",
          models: [
            {
              id: "acme-1",
              name: "Acme One",
              input: ["text"],
              reasoning: false,
              cost: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 },
              contextWindow: 200000,
              maxTokens: 8192,
            },
          ],
        },
      },
    }),
  );
  const runtime = await ModelRuntime.create({ authPath: join(agentDir, "auth.json"), modelsPath });
  const model = runtime.getModel("acme", "acme-1");
  assert.equal(model?.id, "acme-1");
  assert.equal(model?.contextWindow, 200000);
  assert.equal(model?.cost.input, 3);
  assert.equal(runtime.getProviderAuthStatus("acme").configured, true);
  assert.deepEqual((await runtime.getAvailable("acme")).map((entry) => entry.id), ["acme-1"]);
});

test("the availability snapshot stays empty until a refresh runs when refreshOnCreate is off", async () => {
  const agentDir = tempDir();
  const authPath = join(agentDir, "auth.json");
  writeFileSync(authPath, JSON.stringify({ anthropic: { type: "api_key", key: "sk-stored" } }));
  const runtime = await ModelRuntime.create({ authPath, modelsPath: null, refreshOnCreate: false });

  assert.equal(runtime.hasConfiguredAuth("anthropic"), false);
  assert.deepEqual(runtime.getAvailableSnapshot(), []);
  // A provider-scoped getAvailable() returns fresh results but leaves the snapshot alone.
  assert.ok((await runtime.getAvailable("anthropic")).length > 0);
  assert.equal(runtime.hasConfiguredAuth("anthropic"), false);
  assert.deepEqual(runtime.getAvailableSnapshot(), []);
  // A no-argument getAvailable() runs the availability pass that refreshes the snapshot.
  assert.ok((await runtime.getAvailable()).length > 0);
  assert.equal(runtime.hasConfiguredAuth("anthropic"), true);
});

test("ModelRegistry.getAvailable() is a synchronous view of the runtime snapshot", async () => {
  const h = await createHarness();
  const registry = new ModelRegistry(h.modelRuntime);
  assert.deepEqual(registry.getAvailable(), []);
  assert.equal(registry.find("faux", "faux-1")?.id, "faux-1");
  assert.equal(registry.hasConfiguredAuth(h.faux.getModel()), false);
  assert.equal(registry.getAll().length, h.modelRuntime.getModels().length);
  h.session.dispose();
});

// -------------------------------------------------------------- B04 trust

test("hasTrustRequiringProjectResources() recognizes the protected .pi layout", () => {
  const empty = tempDir();
  assert.equal(hasTrustRequiringProjectResources(empty), false);

  const bare = tempDir();
  mkdirSync(join(bare, ".pi"), { recursive: true });
  assert.equal(hasTrustRequiringProjectResources(bare), false, "a bare .pi directory does not require trust");

  const withSettings = tempDir();
  mkdirSync(join(withSettings, ".pi"), { recursive: true });
  writeFileSync(join(withSettings, ".pi", "settings.json"), "{}");
  assert.equal(hasTrustRequiringProjectResources(withSettings), true);

  const withSkills = tempDir();
  mkdirSync(join(withSkills, ".pi", "skills"), { recursive: true });
  assert.equal(hasTrustRequiringProjectResources(withSkills), true, "project skills require trust");
});

test("ProjectTrustStore persists per-directory decisions in trust.json under the agent directory", () => {
  const agentDir = tempDir();
  const cwd = tempDir();
  const store = new ProjectTrustStore(agentDir);
  assert.equal(store.get(cwd), null);
  store.set(cwd, false);
  assert.equal(store.get(cwd), false);
  const trustFile = join(agentDir, "trust.json");
  assert.equal(existsSync(trustFile), true);
  assert.match(readFileSync(trustFile, "utf8"), /false/);
});

test("project trust gates project skills and project settings but not context files", async () => {
  const cwd = tempDir();
  const agentDir = tempDir();
  mkdirSync(join(cwd, ".pi", "skills", "demo"), { recursive: true });
  writeFileSync(join(cwd, ".pi", "skills", "demo", "SKILL.md"), "---\nname: demo\ndescription: demo skill\n---\nBody");
  writeFileSync(join(cwd, "AGENTS.md"), "# Rules\n- Be brief");
  writeFileSync(join(agentDir, "AGENTS.md"), "# Global\n- Be terse");

  const loader = (trusted: boolean) =>
    new DefaultResourceLoader({
      cwd,
      agentDir,
      settingsManager: SettingsManager.inMemory({}, { projectTrusted: trusted }),
      noExtensions: true,
      noPromptTemplates: true,
      noThemes: true,
      systemPromptOverride: () => "test prompt",
    });

  // Point HOME at an empty directory so the user's own ~/.agents/skills are not discovered.
  const previousHome = process.env.HOME;
  process.env.HOME = tempDir();
  try {
    const untrusted = loader(false);
    await untrusted.reload({ resolveProjectTrust: async () => false });
    assert.deepEqual(untrusted.getSkills().skills.map((skill) => skill.name), []);
    // Context files are collected even though the project is not trusted.
    assert.deepEqual(
      untrusted.getAgentsFiles().agentsFiles.map((file) => file.path).sort(),
      [join(agentDir, "AGENTS.md"), join(cwd, "AGENTS.md")].sort(),
    );

    const trusted = loader(true);
    await trusted.reload({ resolveProjectTrust: async () => true });
    assert.deepEqual(trusted.getSkills().skills.map((skill) => skill.name), ["demo"]);
  } finally {
    if (previousHome === undefined) delete process.env.HOME;
    else process.env.HOME = previousHome;
  }

  // Context files are outside the trust gate.
  assert.deepEqual(
    loadProjectContextFiles({ cwd, agentDir }).map((file) => file.path).sort(),
    [join(agentDir, "AGENTS.md"), join(cwd, "AGENTS.md")].sort(),
  );
});

test("a project extension file runs only when the project is trusted", async () => {
  const cwd = tempDir();
  const agentDir = tempDir();
  mkdirSync(join(cwd, ".pi", "extensions"), { recursive: true });
  writeFileSync(
    join(cwd, ".pi", "extensions", "demo.ts"),
    'export default function (pi) {\n  pi.registerCommand("demo", { description: "demo", handler: async () => {} });\n}\n',
  );

  const make = () =>
    new DefaultResourceLoader({
      cwd,
      agentDir,
      settingsManager: SettingsManager.inMemory({}, { projectTrusted: false }),
      noSkills: true,
      noPromptTemplates: true,
      noThemes: true,
      noContextFiles: true,
      systemPromptOverride: () => "test prompt",
    });

  const untrusted = make();
  await untrusted.reload({ resolveProjectTrust: async () => false });
  assert.equal(untrusted.getExtensions().extensions.length, 0);

  const trusted = make();
  await trusted.reload({ resolveProjectTrust: async () => true });
  assert.equal(trusted.getExtensions().extensions.some((extension) => extension.commands.has("demo")), true);
});
test("reload({ resolveProjectTrust }) calls the callback but never emits project_trust to extensions", async () => {
  const cwd = tempDir();
  const agentDir = tempDir();
  const asked: string[] = [];
  const policy: ExtensionFactory = (pi) => {
    pi.on("project_trust", (event) => {
      asked.push(event.cwd);
      return { trusted: "no" as const, remember: false };
    });
  };
  const settingsManager = SettingsManager.inMemory({}, { projectTrusted: false });
  const loader = new DefaultResourceLoader({ cwd, agentDir, settingsManager, extensionFactories: [policy] });

  await loader.reload({ resolveProjectTrust: async () => false });
  assert.equal(settingsManager.isProjectTrusted(), false);
  await loader.reload({ resolveProjectTrust: async () => true });
  assert.equal(settingsManager.isProjectTrusted(), true, "the callback alone decides trust on this path");
  await loader.reload({ resolveProjectTrust: async () => false });
  assert.equal(settingsManager.isProjectTrusted(), false);
  // The extension registered for project_trust is never asked: that event is dispatched by the CLI's own
  // resolveProjectTrusted(), which the SDK does not export and reload() does not call.
  assert.deepEqual(asked, []);
});

test("hasTrustRequiringProjectResources() also recognizes the other project resources, including an ancestor's .agents/skills", () => {
  const layouts: Array<[string, (dir: string) => void]> = [
    [".pi/mcp.json", (dir) => { mkdirSync(join(dir, ".pi"), { recursive: true }); writeFileSync(join(dir, ".pi", "mcp.json"), "{}"); }],
    [".pi/extensions", (dir) => { mkdirSync(join(dir, ".pi", "extensions"), { recursive: true }); writeFileSync(join(dir, ".pi", "extensions", "ext.ts"), "export default () => {};"); }],
    [".pi/prompts", (dir) => { mkdirSync(join(dir, ".pi", "prompts"), { recursive: true }); }],
    [".pi/themes", (dir) => { mkdirSync(join(dir, ".pi", "themes"), { recursive: true }); }],
    [".pi/SYSTEM.md", (dir) => { mkdirSync(join(dir, ".pi"), { recursive: true }); writeFileSync(join(dir, ".pi", "SYSTEM.md"), "rules"); }],
    [".pi/APPEND_SYSTEM.md", (dir) => { mkdirSync(join(dir, ".pi"), { recursive: true }); writeFileSync(join(dir, ".pi", "APPEND_SYSTEM.md"), "more"); }],
    [".agents/skills", (dir) => { mkdirSync(join(dir, ".agents", "skills"), { recursive: true }); }],
  ];
  for (const [label, create] of layouts) {
    const dir = tempDir();
    create(dir);
    assert.equal(hasTrustRequiringProjectResources(dir), true, `${label} requires trust`);
  }
  const ancestor = tempDir();
  mkdirSync(join(ancestor, ".agents", "skills"), { recursive: true });
  const child = join(ancestor, "project");
  mkdirSync(child);
  assert.equal(hasTrustRequiringProjectResources(child), true, ".agents/skills in an ancestor directory requires trust");
});

test("skills under the user's own home directory are not project resources and do not require trust", () => {
  const previous = process.env.HOME;
  const home = tempDir();
  try {
    process.env.HOME = home;
    mkdirSync(join(home, ".agents", "skills"), { recursive: true });
    assert.equal(hasTrustRequiringProjectResources(home), false, "the user-level skills directory is excluded");
  } finally {
    if (previous === undefined) delete process.env.HOME;
    else process.env.HOME = previous;
  }
});
