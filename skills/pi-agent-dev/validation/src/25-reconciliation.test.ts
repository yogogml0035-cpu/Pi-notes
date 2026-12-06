// Reconciles statements from different documents that looked contradictory: each test pins the timing or the condition.
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai";
import {
  createAgentSession,
  DefaultResourceLoader,
  type InlineExtension,
  ModelRuntime,
  SettingsManager,
} from "@earendil-works/pi-coding-agent";

async function runtimeWithFaux() {
  const agentDir = mkdtempSync(join(tmpdir(), "dg-reconcile-"));
  const runtime = await ModelRuntime.create({ authPath: join(agentDir, "auth.json"), modelsPath: null });
  const faux = fauxProvider();
  runtime.registerNativeProvider(faux.provider);
  return { agentDir, runtime, faux };
}

test("faux availability is asynchronous: not configured right after registration, configured once a refresh has run", async () => {
  const { runtime } = await runtimeWithFaux();
  // The registration starts an availability check; a synchronous read still sees the old snapshot.
  assert.equal(runtime.hasConfiguredAuth("faux"), false);
  assert.deepEqual(runtime.getAvailableSnapshot(), []);

  await runtime.refresh({ allowNetwork: false });

  assert.equal(runtime.hasConfiguredAuth("faux"), true);
  assert.deepEqual(runtime.getAvailableSnapshot().map((model) => `${model.provider}/${model.id}`), ["faux/faux-1"]);
  runtime.unregisterProvider("faux");
});

test("createAgentSession right after registering the faux provider cannot select it automatically", async () => {
  const { agentDir, runtime, faux } = await runtimeWithFaux();
  const { session, modelFallbackMessage } = await createAgentSession({ cwd: agentDir, agentDir, modelRuntime: runtime });
  assert.equal(typeof modelFallbackMessage, "string");
  assert.equal(`${session.model?.provider}/${session.model?.id}`, "unknown/unknown");

  // Passing the model explicitly works regardless of the availability snapshot.
  const explicit = await createAgentSession({ cwd: agentDir, agentDir, modelRuntime: runtime, model: faux.getModel() });
  assert.equal(explicit.modelFallbackMessage, undefined);
  assert.equal(explicit.session.model?.id, "faux-1");
  session.dispose();
  explicit.session.dispose();
});

test("once the availability refresh has completed, automatic selection finds the faux model", async () => {
  const { agentDir, runtime } = await runtimeWithFaux();
  await runtime.refresh({ allowNetwork: false });
  const { session, modelFallbackMessage } = await createAgentSession({ cwd: agentDir, agentDir, modelRuntime: runtime });
  assert.equal(modelFallbackMessage, undefined);
  assert.equal(session.model?.id, "faux-1");
  session.dispose();
});

async function loadExtensions(probes: InlineExtension[], options: { noExtensions?: boolean; additionalExtensionPaths?: string[] }) {
  const dir = mkdtempSync(join(tmpdir(), "dg-reconcile-ext-"));
  const loader = new DefaultResourceLoader({
    cwd: dir,
    agentDir: dir,
    settingsManager: SettingsManager.inMemory({}, { projectTrusted: false }),
    noSkills: true,
    noPromptTemplates: true,
    noThemes: true,
    noContextFiles: true,
    extensionFactories: probes,
    ...options,
  });
  await loader.reload();
  return loader.getExtensions().extensions.map((extension) => extension.path);
}

test("a builtin: true inline factory loads by default, is skipped by noExtensions, and returns through an explicit builtin: path", async () => {
  let builtinRuns = 0;
  let plainRuns = 0;
  const builtin: InlineExtension = {
    name: "probe",
    factory: () => {
      builtinRuns += 1;
    },
    builtin: true,
  };
  const plain: InlineExtension = {
    name: "plain",
    factory: () => {
      plainRuns += 1;
    },
  };
  const both = [builtin, plain];

  assert.deepEqual(await loadExtensions(both, {}), ["builtin:probe", "<inline:plain>"]);
  assert.equal(builtinRuns, 1);

  assert.deepEqual(await loadExtensions(both, { noExtensions: true }), ["<inline:plain>"]);
  assert.equal(builtinRuns, 1, "noExtensions skips the builtin factory");
  assert.equal(plainRuns, 2, "noExtensions does not affect a plain inline factory");

  assert.deepEqual(await loadExtensions(both, { noExtensions: true, additionalExtensionPaths: ["builtin:probe"] }), ["builtin:probe", "<inline:plain>"]);
  assert.equal(builtinRuns, 2, "the explicit builtin: path brings it back");
});

test("createAgentSession without a sessionManager stores the session under the agentDir it was given", async () => {
  const agentDir = mkdtempSync(join(tmpdir(), "dg-reconcile-dir-"));
  const runtime = await ModelRuntime.create({ authPath: join(agentDir, "auth.json"), modelsPath: null });
  const faux = fauxProvider();
  runtime.registerNativeProvider(faux.provider);
  faux.setResponses([fauxAssistantMessage("hello")]);
  const settingsManager = SettingsManager.inMemory({ cacheWarming: "off" }, { projectTrusted: false });
  const resourceLoader = new DefaultResourceLoader({
    cwd: agentDir,
    agentDir,
    settingsManager,
    noExtensions: true,
    noSkills: true,
    noPromptTemplates: true,
    noThemes: true,
    noContextFiles: true,
  });
  await resourceLoader.reload();

  // No sessionManager option: the SDK derives the default session directory from `agentDir`.
  const { session } = await createAgentSession({ cwd: agentDir, agentDir, modelRuntime: runtime, model: faux.getModel(), resourceLoader, settingsManager, tools: [] });
  await session.bindExtensions({ mode: "print" });
  await session.prompt("hi");

  const sessionFile = session.sessionFile;
  assert.ok(sessionFile, "a persistent session file exists once a user message was sent");
  assert.ok(sessionFile.startsWith(agentDir), `expected the session file under the given agentDir, got ${sessionFile}`);
  session.dispose();
});

test("SessionManager.inMemory takes cwd from its first argument (default: process.cwd()), never from the restored header; open() does take it from the header", async () => {
  const { SessionManager } = await import("@earendil-works/pi-coding-agent");
  const originalDir = mkdtempSync(join(tmpdir(), "dg-reconcile-cwd-a-"));
  const otherDir = mkdtempSync(join(tmpdir(), "dg-reconcile-cwd-b-"));
  const header = SessionManager.inMemory(originalDir).getHeader();
  assert.ok(header);
  assert.equal(header.cwd, originalDir);

  // The cwd argument is omitted: the header contributes its id only, and the working directory is the process's.
  const implicit = SessionManager.inMemory(undefined, undefined, [header]);
  assert.equal(implicit.getCwd(), process.cwd());
  assert.equal(implicit.getSessionId(), header.id);

  // An explicit cwd wins over the header as well.
  assert.equal(SessionManager.inMemory(otherDir, undefined, [header]).getCwd(), otherDir);

  // open() is the one that restores the directory from the header, unless told otherwise.
  const persisted = SessionManager.create(originalDir, originalDir);
  persisted.appendMessage({ role: "user", content: "hi", timestamp: Date.now() });
  const file = persisted.getSessionFile();
  assert.ok(file);
  assert.equal(SessionManager.open(file).getCwd(), originalDir);
  assert.equal(SessionManager.open(file, undefined, otherDir).getCwd(), otherDir);
});

test("getAgentDir() reads PI_CODING_AGENT_DIR on every call, so it can be changed within a process", async () => {
  const { getAgentDir } = await import("@earendil-works/pi-coding-agent");
  const previous = process.env.PI_CODING_AGENT_DIR;
  const first = mkdtempSync(join(tmpdir(), "dg-reconcile-env-a-"));
  const second = mkdtempSync(join(tmpdir(), "dg-reconcile-env-b-"));
  try {
    process.env.PI_CODING_AGENT_DIR = first;
    assert.equal(getAgentDir(), first);
    process.env.PI_CODING_AGENT_DIR = second;
    assert.equal(getAgentDir(), second);
  } finally {
    if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previous;
  }
});
