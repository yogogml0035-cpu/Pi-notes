// Packaging and isolation: local pi packages, extension dependencies, install-on-reload,
// bash environment inheritance, spawn hooks, isolated session factories, RPC subprocess entry.
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import {
  fauxAssistantMessage,
  fauxProvider,
  fauxToolCall,
  type FauxProviderHandle,
  type ToolResultMessage,
} from "@earendil-works/pi-ai";
import {
  createAgentSession,
  createBashToolDefinition,
  DefaultPackageManager,
  DefaultResourceLoader,
  getPackageDir,
  ModelRuntime,
  RpcClient,
  runRpcMode,
  SessionManager,
  SettingsManager,
  type AgentSession,
  type ExtensionFactory,
} from "@earendil-works/pi-coding-agent";
import { createHarness, type Harness } from "./kit.ts";

function writeFile(filePath: string, content: string): void {
  mkdirSync(dirname(filePath), { recursive: true });
  writeFileSync(filePath, content, "utf-8");
}

function lastToolResult(harness: Harness): ToolResultMessage {
  const last = harness.session.messages.findLast((message) => message.role === "toolResult");
  assert.ok(last && last.role === "toolResult", "expected a tool result");
  return last as ToolResultMessage;
}

/** Builds a package directory whose layout mirrors what `pi install` would fetch. */
function makeConventionalPackage(root: string): void {
  writeFile(join(root, "package.json"), JSON.stringify({ name: "pkg-a", version: "1.0.0" }));
  writeFile(
    join(root, "extensions", "tool.ts"),
    `import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
export default function (pi: ExtensionAPI): void {
  pi.registerTool({
    name: "pkg_a_tool",
    label: "Package A tool",
    description: "A tool shipped by a local package.",
    parameters: { type: "object", properties: {} },
    execute: async () => ({ content: [{ type: "text", text: "from-pkg-a" }], details: {} }),
  });
}
`,
  );
  writeFile(
    join(root, "skills", "greeter", "SKILL.md"),
    `---
name: greeter
description: Greets people.
---

Say hello.
`,
  );
  writeFile(join(root, "prompts", "review.md"), "# Review\n\nReview the change.\n");
}

/** Builds a package that declares resources in a `pi` manifest and carries a dependency. */
function makeManifestPackage(root: string): void {
  writeFile(
    join(root, "package.json"),
    JSON.stringify({ name: "pkg-b", version: "1.0.0", pi: { extensions: ["./src/entry.ts"] } }),
  );
  writeFile(
    join(root, "src", "entry.ts"),
    `import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import fixture from "fixture-dep";

export default function (pi: ExtensionAPI): void {
  pi.registerTool({
    name: "pkg_b_tool",
    label: "Package B tool",
    description: "Uses the package's own dependency.",
    parameters: { type: "object", properties: {} },
    execute: async () => ({ content: [{ type: "text", text: fixture.label }], details: {} }),
  });
}
`,
  );
  writeFile(
    join(root, "node_modules", "fixture-dep", "package.json"),
    JSON.stringify({ name: "fixture-dep", version: "1.0.0", main: "index.js" }),
  );
  writeFile(join(root, "node_modules", "fixture-dep", "index.js"), `module.exports = { label: "from-fixture-dep" };\n`);
}

test("a local package declared in settings loads its extension, skill, and prompt on reload()", async () => {
  const agentDir = mkdtempSync(join(tmpdir(), "pi-agent-dev-pkg-"));
  const cwd = mkdtempSync(join(tmpdir(), "pi-agent-dev-pkg-cwd-"));
  const packageRoot = join(agentDir, "local-pkg");
  makeConventionalPackage(packageRoot);

  const settingsManager = SettingsManager.inMemory({ packages: [packageRoot] }, { projectTrusted: false });
  const resourceLoader = new DefaultResourceLoader({ cwd, agentDir, settingsManager });
  await resourceLoader.reload();

  const extensions = resourceLoader.getExtensions().extensions;
  assert.equal(extensions.some((extension) => extension.path.endsWith(join("extensions", "tool.ts"))), true);
  assert.equal(resourceLoader.getSkills().skills.some((skill) => skill.name === "greeter"), true);
  assert.equal(resourceLoader.getPrompts().prompts.some((prompt) => prompt.name === "review"), true);

  const modelRuntime = await ModelRuntime.create({ authPath: join(agentDir, "auth.json"), modelsPath: null });
  const faux = fauxProvider();
  modelRuntime.registerNativeProvider(faux.provider);
  const { session } = await createAgentSession({
    cwd,
    agentDir,
    modelRuntime,
    model: faux.getModel(),
    resourceLoader,
    settingsManager,
    sessionManager: SessionManager.inMemory(cwd),
  });
  assert.equal(session.getActiveToolNames().includes("pkg_a_tool"), true);
  session.dispose();
});

test("an extension inside a package resolves its own node_modules dependencies", async () => {
  const agentDir = mkdtempSync(join(tmpdir(), "pi-agent-dev-dep-"));
  const cwd = mkdtempSync(join(tmpdir(), "pi-agent-dev-dep-cwd-"));
  const packageRoot = join(agentDir, "manifest-pkg");
  makeManifestPackage(packageRoot);

  const settingsManager = SettingsManager.inMemory({ packages: [packageRoot] }, { projectTrusted: false });
  const resourceLoader = new DefaultResourceLoader({ cwd, agentDir, settingsManager });
  await resourceLoader.reload();
  assert.equal(resourceLoader.getExtensions().errors.length, 0, JSON.stringify(resourceLoader.getExtensions().errors));

  const modelRuntime = await ModelRuntime.create({ authPath: join(agentDir, "auth.json"), modelsPath: null });
  const faux = fauxProvider();
  modelRuntime.registerNativeProvider(faux.provider);
  const { session } = await createAgentSession({
    cwd,
    agentDir,
    modelRuntime,
    model: faux.getModel(),
    resourceLoader,
    settingsManager,
    tools: ["pkg_b_tool"],
    sessionManager: SessionManager.inMemory(cwd),
  });
  faux.setResponses([fauxAssistantMessage([fauxToolCall("pkg_b_tool", {})]), fauxAssistantMessage("done")]);
  await session.prompt("go");
  const result = session.messages.findLast((message) => message.role === "toolResult");
  assert.match(JSON.stringify(result?.content), /from-fixture-dep/);
  session.dispose();
});

test("a pi manifest that declares only extensions suppresses conventional skill discovery", async () => {
  const agentDir = mkdtempSync(join(tmpdir(), "pi-agent-dev-manifest-"));
  const cwd = mkdtempSync(join(tmpdir(), "pi-agent-dev-manifest-cwd-"));
  const packageRoot = join(agentDir, "manifest-only-pkg");
  makeManifestPackage(packageRoot);
  writeFile(
    join(packageRoot, "skills", "greeter", "SKILL.md"),
    `---
name: greeter
description: Greets people.
---

Say hello.
`,
  );

  const settingsManager = SettingsManager.inMemory({ packages: [packageRoot] }, { projectTrusted: false });
  const resourceLoader = new DefaultResourceLoader({ cwd, agentDir, settingsManager });
  await resourceLoader.reload();
  assert.equal(resourceLoader.getSkills().skills.some((skill) => skill.name === "greeter"), false);
});

test("a missing local package source is skipped without an install warning", async () => {
  const agentDir = mkdtempSync(join(tmpdir(), "pi-agent-dev-missing-"));
  const cwd = mkdtempSync(join(tmpdir(), "pi-agent-dev-missing-cwd-"));
  const settingsManager = SettingsManager.inMemory(
    { packages: [join(agentDir, "does-not-exist")] },
    { projectTrusted: false },
  );
  const resourceLoader = new DefaultResourceLoader({ cwd, agentDir, settingsManager });
  await resourceLoader.reload();
  assert.equal(resourceLoader.getExtensions().extensions.length, 0);
  assert.equal((resourceLoader.getExtensions().warnings ?? []).length, 0);
});

test("reload() attempts to install a missing npm package declared in settings", async () => {
  // PI_OFFLINE skips installs, so the test controls it instead of inheriting it from the environment.
  const previousOffline = process.env.PI_OFFLINE;
  delete process.env.PI_OFFLINE;
  try {
    const agentDir = mkdtempSync(join(tmpdir(), "pi-agent-dev-install-"));
    const cwd = mkdtempSync(join(tmpdir(), "pi-agent-dev-install-cwd-"));
    const logPath = join(agentDir, "fake-npm.log");
    const fakeNpm = join(agentDir, "fake-npm.cjs");
    writeFile(
      fakeNpm,
      `const { appendFileSync } = require("node:fs");
appendFileSync(process.argv[2], process.argv.slice(3).join(" ") + "\\n");
process.exit(1);
`,
    );
    const settingsManager = SettingsManager.inMemory(
      { packages: ["npm:fixture-missing-package@1.0.0"], npmCommand: [process.execPath, fakeNpm, logPath] },
      { projectTrusted: false },
    );
    const resourceLoader = new DefaultResourceLoader({ cwd, agentDir, settingsManager });
    await resourceLoader.reload();

    assert.equal(existsSync(logPath), true, "the package manager should have spawned the npm command");
    const invocation = readFileSync(logPath, "utf-8");
    assert.match(invocation, /install/);
    assert.match(invocation, /install fixture-missing-package@1\.0\.0/);
    const warnings = resourceLoader.getExtensions().warnings ?? [];
    assert.equal(warnings.some((entry) => entry.warning.includes("failed to install")), true);
  } finally {
    if (previousOffline === undefined) delete process.env.PI_OFFLINE;
    else process.env.PI_OFFLINE = previousOffline;
  }
});

test("DefaultPackageManager is exported for programmatic installs and updates", () => {
  const agentDir = mkdtempSync(join(tmpdir(), "pi-agent-dev-manager-"));
  const settingsManager = SettingsManager.inMemory({}, { projectTrusted: false });
  const manager = new DefaultPackageManager({ cwd: agentDir, agentDir, settingsManager });
  assert.deepEqual(manager.listConfiguredPackages(), []);
  assert.equal(typeof manager.install, "function");
  assert.equal(typeof manager.installAndPersist, "function");
  assert.equal(typeof manager.resolve, "function");
});

test("bash inherits the host environment and exposes PI_* session variables", async () => {
  process.env.PI_AGENT_DEV_SANDBOX_SECRET = "leaked-into-tool";
  try {
    const h = await createHarness({ tools: ["bash"] });
    h.faux.setResponses([
      fauxAssistantMessage([
        fauxToolCall("bash", { command: `printf 'secret=%s model=%s session=%s\\n' "$PI_AGENT_DEV_SANDBOX_SECRET" "$PI_MODEL" "$PI_SESSION_ID"` }),
      ]),
      fauxAssistantMessage("done"),
    ]);
    await h.session.prompt("go");
    const result = lastToolResult(h);
    assert.match(JSON.stringify(result.content), /secret=leaked-into-tool/);
    assert.match(JSON.stringify(result.content), new RegExp(`model=${h.session.model?.id ?? "unknown"}`));
    assert.match(JSON.stringify(result.content), /session=[0-9a-f-]+/);
    h.session.dispose();
  } finally {
    delete process.env.PI_AGENT_DEV_SANDBOX_SECRET;
  }
});

test("a spawn hook can strip environment variables and session metadata from bash", async () => {
  process.env.PI_AGENT_DEV_SANDBOX_SECRET = "must-not-leak";
  try {
    const sandboxedBash: ExtensionFactory = (pi) => {
      pi.registerTool(
        createBashToolDefinition(process.cwd(), {
          exposeSessionEnvironment: false,
          spawnHook: (context) => ({ ...context, env: { PATH: context.env.PATH ?? "" } }),
        }),
      );
    };
    const h = await createHarness({ factories: [sandboxedBash], tools: ["bash"] });
    h.faux.setResponses([
      fauxAssistantMessage([
        fauxToolCall("bash", { command: `printf 'secret=%s model=%s\\n' "\${PI_AGENT_DEV_SANDBOX_SECRET-<unset>}" "\${PI_MODEL-<unset>}"` }),
      ]),
      fauxAssistantMessage("done"),
    ]);
    await h.session.prompt("go");
    const result = lastToolResult(h);
    assert.match(JSON.stringify(result.content), /secret=<unset>/);
    assert.match(JSON.stringify(result.content), /model=<unset>/);
    h.session.dispose();
  } finally {
    delete process.env.PI_AGENT_DEV_SANDBOX_SECRET;
  }
});

test("an isolated session factory runs in its own temporary directory with only allowed tools", async () => {
  async function createIsolatedSession(): Promise<{ session: AgentSession; agentDir: string; loader: DefaultResourceLoader; faux: FauxProviderHandle }> {
    const agentDir = mkdtempSync(join(tmpdir(), "pi-agent-dev-isolated-"));
    const modelRuntime = await ModelRuntime.create({ authPath: join(agentDir, "auth.json"), modelsPath: null });
    const faux = fauxProvider();
    modelRuntime.registerNativeProvider(faux.provider);
    const settingsManager = SettingsManager.inMemory({ cacheWarming: "off" }, { projectTrusted: false });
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
      modelRuntime,
      model: faux.getModel(),
      resourceLoader: loader,
      settingsManager,
      tools: ["bash"],
      sessionManager: SessionManager.inMemory(agentDir),
    });
    await session.bindExtensions({ mode: "print", onError: () => {} });
    return { session, agentDir, loader, faux };
  }

  const { session, agentDir, loader, faux } = await createIsolatedSession();
  assert.equal(realpathSync(agentDir).startsWith(realpathSync(tmpdir())), true);
  assert.deepEqual(session.getActiveToolNames(), ["bash"]);
  assert.equal(loader.getExtensions().extensions.length, 0);
  assert.equal(loader.getSkills().skills.length, 0);
  assert.equal(loader.getPrompts().prompts.length, 0);

  // The bash tool runs in the session cwd, not in the host process cwd.
  faux.setResponses([fauxAssistantMessage([fauxToolCall("bash", { command: "realpath ." })]), fauxAssistantMessage("done")]);
  await session.prompt("go");
  const result = session.messages.findLast((message) => message.role === "toolResult");
  assert.ok(result?.role === "toolResult");
  const output = result.content[0]?.type === "text" ? result.content[0].text.trim() : "";
  assert.equal(output, realpathSync(agentDir));
  session.dispose();
});

test("RPC client and mode are exported for subprocess isolation", () => {
  const packageDir = getPackageDir();
  const cliPath = join(packageDir, "dist", "cli.js");
  assert.equal(existsSync(cliPath), true);
  assert.equal(typeof runRpcMode, "function");
  const client = new RpcClient({ cliPath, cwd: tmpdir() });
  assert.equal(typeof client.start, "function");
  assert.equal(typeof client.stop, "function");
});