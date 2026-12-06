// Storage backends: SessionManager entry tree persistence, SettingsManager layering and defaults.
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  CURRENT_SESSION_VERSION,
  getLatestCompactionEntry,
  parseSessionEntries,
  SessionManager,
  SettingsManager,
} from "@earendil-works/pi-coding-agent";

function tempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

function readJsonl(path: string): Array<Record<string, unknown>> {
  return readFileSync(path, "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

test("SessionManager.inMemory starts a fresh session with a header and no file", () => {
  const manager = SessionManager.inMemory();
  assert.equal(manager.isPersisted(), false);
  assert.equal(manager.getSessionFile(), undefined);
  assert.equal(manager.getSessionDir(), "");
  assert.equal(manager.getCwd(), process.cwd());
  assert.equal(manager.getEntryCount(), 0);
  assert.equal(manager.getLeafId(), null);
  const header = manager.getHeader();
  assert.equal(header?.type, "session");
  assert.equal(header?.version, CURRENT_SESSION_VERSION);
  assert.equal(header?.cwd, process.cwd());
});

test("a persistent session file is written only once a user or assistant message exists", () => {
  const cwd = tempDir("pi-agent-dev-session-");
  const sessionDir = join(cwd, "sessions");
  const manager = SessionManager.create(cwd, sessionDir, { id: "store-test-1" });
  assert.equal(manager.isPersisted(), true);
  const file = manager.getSessionFile();
  assert.ok(file?.endsWith("store-test-1.jsonl"));
  assert.equal(existsSync(file!), false);

  manager.appendModelChange("faux", "faux-model");
  manager.appendThinkingLevelChange("off");
  assert.equal(existsSync(file!), false);

  const userId = manager.appendMessage({ role: "user", content: "first turn", timestamp: Date.now() });
  assert.equal(existsSync(file!), true);
  const parsed = parseSessionEntries(readFileSync(file!, "utf8"));
  assert.equal(parsed[0]?.type, "session");
  assert.equal((parsed[0] as { version?: number }).version, CURRENT_SESSION_VERSION);
  assert.deepEqual(parsed.slice(1).map((entry) => entry.type), ["model_change", "thinking_level_change", "message"]);
  assert.equal(parsed.at(-1)?.id, userId);
  assert.equal((parsed.at(-1) as { parentId?: string }).parentId, parsed[2]?.id);
  // Appends are synchronous; there is no flush() on SessionManager.
  assert.equal(readJsonl(file!).length, 4);
});

test("appendMessage chains entries and branch() creates a sibling without deleting history", () => {
  const manager = SessionManager.inMemory(tempDir("pi-agent-dev-branch-"));
  const first = manager.appendMessage({ role: "user", content: "first", timestamp: Date.now() });
  const answer = manager.appendMessage({ role: "user", content: "answer", timestamp: Date.now() });
  assert.equal(manager.getEntry(answer)?.parentId, first);
  assert.deepEqual(manager.getBranch().map((entry) => entry.id), [first, answer]);

  manager.branch(first);
  assert.equal(manager.getLeafId(), first);
  assert.deepEqual(manager.getBranch().map((entry) => entry.id), [first]);
  const second = manager.appendMessage({ role: "user", content: "second", timestamp: Date.now() });
  assert.equal(manager.getEntry(second)?.parentId, first);
  assert.deepEqual(manager.getChildren(first).map((entry) => entry.id), [answer, second]);
  // The abandoned branch is still reachable by id.
  assert.deepEqual(manager.getBranch(answer).map((entry) => entry.id), [first, answer]);

  const tree = manager.getTree();
  assert.equal(tree.length, 1);
  assert.equal(tree[0]?.entry.id, first);
  assert.deepEqual(tree[0]?.children.map((node) => node.entry.id), [answer, second]);
});

test("resetLeaf() starts a new root that getTree() reports as a second tree root", () => {
  const manager = SessionManager.inMemory(tempDir("pi-agent-dev-roots-"));
  const first = manager.appendMessage({ role: "user", content: "first", timestamp: Date.now() });
  manager.resetLeaf();
  const root = manager.appendMessage({ role: "user", content: "another root", timestamp: Date.now() });
  assert.equal(manager.getEntry(root)?.parentId, null);
  const tree = manager.getTree();
  assert.deepEqual(tree.map((node) => node.entry.id), [first, root]);
});

test("labels and session_info are tree entries; labels resolve to the latest value", () => {
  const manager = SessionManager.inMemory(tempDir("pi-agent-dev-labels-"));
  const target = manager.appendMessage({ role: "user", content: "hi", timestamp: Date.now() });
  manager.appendLabelChange(target, "checkpoint");
  assert.equal(manager.getLabel(target), "checkpoint");
  manager.appendLabelChange(target, undefined);
  assert.equal(manager.getLabel(target), undefined);
  manager.appendSessionInfo("Support session");
  assert.equal(manager.getSessionName(), "Support session");
});

test("buildSessionContext applies context edits and replaces summarized entries with a compaction summary", () => {
  const manager = SessionManager.inMemory(tempDir("pi-agent-dev-context-"));
  const first = manager.appendMessage({ role: "user", content: "one", timestamp: Date.now() });
  const second = manager.appendMessage({ role: "user", content: "two", timestamp: Date.now() });
  assert.deepEqual(manager.buildSessionContext().messages.map((message) => message.role), ["user", "user"]);

  manager.appendContextEdit(first, null);
  assert.deepEqual(manager.buildSessionContext().messages.map((message) => message.role), ["user"]);

  manager.appendCompaction("summary of earlier turns", second, 123);
  const compacted = manager.buildSessionContext();
  assert.deepEqual(compacted.messages.map((message) => message.role), ["compactionSummary", "user"]);
  assert.equal(compacted.messages[0]?.role === "compactionSummary" ? compacted.messages[0].summary : "", "summary of earlier turns");
  const latest = getLatestCompactionEntry(manager.getEntries());
  assert.equal(latest?.summary, "summary of earlier turns");
  assert.equal(latest?.tokensBefore, 123);
});

test("buildSessionContext reports the latest model_change and thinking_level_change on the branch", () => {
  const manager = SessionManager.inMemory(tempDir("pi-agent-dev-settings-"));
  manager.appendModelChange("faux", "faux-model");
  manager.appendThinkingLevelChange("high");
  manager.appendMessage({ role: "user", content: "hi", timestamp: Date.now() });
  const context = manager.buildSessionContext();
  assert.deepEqual(context.model, { provider: "faux", modelId: "faux-model" });
  assert.equal(context.thinkingLevel, "high");
  assert.equal(manager.getSessionName(), undefined);
});

test("open(), forkFrom(), findById() and list() share the JSONL header contract", async () => {
  const sourceCwd = tempDir("pi-agent-dev-source-");
  const sourceDir = join(sourceCwd, "sessions");
  const manager = SessionManager.create(sourceCwd, sourceDir, { id: "source-session" });
  manager.appendMessage({ role: "user", content: "first", timestamp: Date.now() });
  manager.appendMessage({ role: "user", content: "second", timestamp: Date.now() });
  const sourceFile = manager.getSessionFile()!;

  const opened = SessionManager.open(sourceFile);
  assert.equal(opened.getSessionId(), "source-session");
  assert.equal(opened.getCwd(), sourceCwd);
  assert.equal(opened.getEntryCount(), 2);
  assert.equal(opened.getHeader()?.parentSession, undefined);

  const targetCwd = tempDir("pi-agent-dev-target-");
  const targetDir = join(targetCwd, "sessions");
  const forked = SessionManager.forkFrom(sourceFile, targetCwd, targetDir, { id: "forked-session" });
  assert.equal(forked.getSessionId(), "forked-session");
  assert.equal(forked.getCwd(), targetCwd);
  assert.equal(forked.getEntryCount(), 2);
  assert.equal(forked.getHeader()?.parentSession, sourceFile);
  assert.equal(readJsonl(forked.getSessionFile()!)[0]?.parentSession, sourceFile);

  assert.equal(SessionManager.findById(targetCwd, "forked-session", targetDir), forked.getSessionFile());
  const listed = await SessionManager.list(targetCwd, targetDir);
  assert.deepEqual(listed.map((info) => info.id), ["forked-session"]);
  assert.equal(listed[0]?.messageCount, 2);
});

test("createBranchedSession() rewrites the manager onto a file holding only the selected path", () => {
  const cwd = tempDir("pi-agent-dev-rebranch-");
  const sessionDir = join(cwd, "sessions");
  const manager = SessionManager.create(cwd, sessionDir, { id: "branched-source" });
  const first = manager.appendMessage({ role: "user", content: "first", timestamp: Date.now() });
  const main = manager.appendMessage({ role: "user", content: "main", timestamp: Date.now() });
  manager.branch(first);
  const side = manager.appendMessage({ role: "user", content: "side", timestamp: Date.now() });

  const branchedFile = manager.createBranchedSession(side);
  assert.ok(branchedFile && existsSync(branchedFile));
  assert.equal(manager.getSessionFile(), branchedFile);
  assert.deepEqual(manager.getBranch().map((entry) => entry.id), [first, side]);
  assert.equal(manager.getEntryCount(), 2);
  const rows = readJsonl(branchedFile!);
  assert.equal(rows.length, 3);
  assert.deepEqual(rows.slice(1).map((row) => row.id), [first, side]);
  // The manager itself now holds only the selected path; the abandoned sibling is gone.
  assert.equal(manager.getEntry(main), undefined);
});

test("SessionManager.inMemory(cwd, options, entries) restores the leaf and model context", () => {
  const cwd = tempDir("pi-agent-dev-restore-");
  const original = SessionManager.inMemory(cwd);
  original.appendMessage({ role: "user", content: "one", timestamp: Date.now() });
  original.appendMessage({ role: "user", content: "two", timestamp: Date.now() });
  const header = original.getHeader()!;
  const entries = original.getEntries();

  const restored = SessionManager.inMemory(cwd, { id: original.getSessionId() }, [header, ...entries]);
  assert.equal(restored.getSessionId(), original.getSessionId());
  assert.equal(restored.getLeafId(), original.getLeafId());
  assert.equal(restored.getEntryCount(), 2);
  assert.deepEqual(restored.buildSessionContext().messages.map((message) => message.role), ["user", "user"]);
  assert.equal(restored.getHeader()?.cwd, cwd);

  // Without a header the entries are kept but a fresh header is created from the options.
  const noHeader = SessionManager.inMemory(cwd, { id: "fresh-header" }, entries);
  assert.equal(noHeader.getSessionId(), "fresh-header");
  assert.equal(noHeader.getEntryCount(), 2);
});

test("SettingsManager.inMemory() resolves the documented defaults through getters", () => {
  const settings = SettingsManager.inMemory();
  assert.deepEqual(settings.getSettings(), {});
  assert.deepEqual(settings.getProjectSettings(), {});
  assert.equal(settings.isProjectTrusted(), true);
  assert.equal(settings.getCacheWarmingMode(), "idle");
  assert.deepEqual(settings.getCompactionSettings(), { enabled: true, reserveTokens: 16384, keepRecentTokens: 20000 });
  assert.deepEqual(settings.getRetrySettings(), { enabled: true, maxRetries: 3, baseDelayMs: 2000, maxAgentDelayMs: 60000 });
  assert.equal(settings.getProviderRetrySettings().maxRetryDelayMs, 60000);
  assert.equal(settings.getHttpIdleTimeoutMs(), 300000);
  assert.equal(settings.getSteeringMode(), "one-at-a-time");
  assert.equal(settings.getFollowUpMode(), "one-at-a-time");
  assert.equal(settings.getDefaultProjectTrust(), "ask");
  assert.equal(settings.getTransport(), "auto");
  assert.equal(settings.getSessionShareDestination(), "auto");
  assert.deepEqual(settings.getBranchSummarySettings(), { reserveTokens: 16384, skipPrompt: false });
  assert.equal(settings.getDefaultThinkingLevel(), undefined);
  assert.equal(settings.getDefaultModel(), undefined);
  assert.equal(settings.getDefaultTools(), undefined);
  assert.equal(settings.getEnabledModels(), undefined);
});

test("SettingsManager.inMemory() deep-merges partial overrides and leaves the rest at defaults", () => {
  const settings = SettingsManager.inMemory({
    compaction: { enabled: false },
    retry: { maxRetries: 5 },
    cacheWarming: "off",
  });
  assert.deepEqual(settings.getCompactionSettings(), { enabled: false, reserveTokens: 16384, keepRecentTokens: 20000 });
  assert.deepEqual(settings.getRetrySettings(), { enabled: true, maxRetries: 5, baseDelayMs: 2000, maxAgentDelayMs: 60000 });
  assert.equal(settings.getCacheWarmingMode(), "off");
  assert.deepEqual(settings.getGlobalSettings(), { compaction: { enabled: false }, retry: { maxRetries: 5 }, cacheWarming: "off" });
});

test("defaultTools resolves plain names as a replacement and +/- entries as modifiers", () => {
  assert.deepEqual(SettingsManager.inMemory({ defaultTools: ["read"] }).getDefaultTools(), ["read"]);
  assert.deepEqual(
    SettingsManager.inMemory({ defaultTools: ["-bash", "+grep"] }).getDefaultTools(),
    ["read", "edit", "write", "grep"],
  );
});

test("a project defaultTools list with only modifiers changes the inherited selection", () => {
  const cwd = tempDir("pi-agent-dev-tools-cwd-");
  const agentDir = tempDir("pi-agent-dev-tools-agent-");
  writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ defaultTools: ["read"] }));
  mkdirSync(join(cwd, ".pi"), { recursive: true });
  writeFileSync(join(cwd, ".pi", "settings.json"), JSON.stringify({ defaultTools: ["+grep"] }));
  assert.deepEqual(SettingsManager.create(cwd, agentDir).getDefaultTools(), ["read", "grep"]);

  writeFileSync(join(cwd, ".pi", "settings.json"), JSON.stringify({ defaultTools: ["write"] }));
  assert.deepEqual(SettingsManager.create(cwd, agentDir).getDefaultTools(), ["write"]);
});

test("create() merges global then project settings; project writes throw when untrusted", async () => {
  const cwd = tempDir("pi-agent-dev-settings-cwd-");
  const agentDir = tempDir("pi-agent-dev-settings-agent-");
  writeFileSync(
    join(agentDir, "settings.json"),
    JSON.stringify({ defaultModel: "global-model", compaction: { enabled: false }, cacheWarming: "streaming" }),
  );
  mkdirSync(join(cwd, ".pi"), { recursive: true });
  writeFileSync(join(cwd, ".pi", "settings.json"), JSON.stringify({ defaultModel: "project-model", compaction: { reserveTokens: 9999 } }));

  const trusted = SettingsManager.create(cwd, agentDir);
  assert.equal(trusted.isProjectTrusted(), true);
  assert.equal(trusted.getDefaultModel(), "project-model");
  assert.equal(trusted.getCompactionEnabled(), false);
  assert.equal(trusted.getCompactionReserveTokens(), 9999);
  assert.equal(trusted.getCacheWarmingMode(), "streaming");

  trusted.setProjectExtensionPaths(["./ext/audit.ts"]);
  await trusted.flush();
  assert.deepEqual(JSON.parse(readFileSync(join(cwd, ".pi", "settings.json"), "utf8")).extensions, ["./ext/audit.ts"]);

  const untrusted = SettingsManager.create(cwd, agentDir, { projectTrusted: false });
  assert.equal(untrusted.isProjectTrusted(), false);
  assert.equal(untrusted.getDefaultModel(), "global-model");
  assert.equal(untrusted.getCompactionReserveTokens(), 16384);
  assert.deepEqual(untrusted.getProjectSettings(), {});
  assert.throws(() => untrusted.setProjectPackages(["pkg"]), /not trusted/);
});

test("file-backed setters write only the changed fields to the global settings file", async () => {
  const cwd = tempDir("pi-agent-dev-write-cwd-");
  const agentDir = tempDir("pi-agent-dev-write-agent-");
  const settingsPath = join(agentDir, "settings.json");
  writeFileSync(settingsPath, JSON.stringify({ defaultModel: "keep", retry: { maxRetries: 7, baseDelayMs: 1234 }, theme: "dark" }));
  const settings = SettingsManager.create(cwd, agentDir);

  settings.setDefaultModel("changed");
  settings.setCompactionEnabled(false);
  await settings.flush();

  const saved = JSON.parse(readFileSync(settingsPath, "utf8")) as {
    defaultModel?: string;
    theme?: string;
    retry?: { maxRetries?: number; baseDelayMs?: number };
    compaction?: { enabled?: boolean };
  };
  assert.equal(saved.defaultModel, "changed");
  assert.equal(saved.theme, "dark");
  assert.equal(saved.retry?.maxRetries, 7);
  assert.equal(saved.retry?.baseDelayMs, 1234);
  assert.equal(saved.compaction?.enabled, false);
  assert.equal(existsSync(join(cwd, ".pi", "settings.json")), false);
});

test("cacheWarming and defaultProjectTrust read the global layer only", () => {
  const cwd = tempDir("pi-agent-dev-global-only-");
  const agentDir = tempDir("pi-agent-dev-global-only-agent-");
  writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ cacheWarming: "streaming", defaultProjectTrust: "never" }));
  mkdirSync(join(cwd, ".pi"), { recursive: true });
  writeFileSync(join(cwd, ".pi", "settings.json"), JSON.stringify({ cacheWarming: "off", defaultProjectTrust: "always" }));
  const settings = SettingsManager.create(cwd, agentDir);
  assert.equal(settings.getCacheWarmingMode(), "streaming");
  assert.equal(settings.getDefaultProjectTrust(), "never");
  // The merged view still contains the project values; these two getters bypass it on purpose.
  assert.equal(settings.getSettings().cacheWarming, "off");
  assert.equal(settings.getSettings().defaultProjectTrust, "always");
});

test("applyOverrides() changes the effective settings and is lost after the next save", () => {
  const settings = SettingsManager.inMemory();
  settings.applyOverrides({ retry: { maxRetries: 9 } });
  assert.equal(settings.getRetrySettings().maxRetries, 9);
  assert.equal(settings.getGlobalSettings().retry, undefined);
  settings.setDefaultModel("some-model");
  assert.equal(settings.getRetrySettings().maxRetries, 3);
});

test("reload() re-reads files and setProjectTrusted() loads or drops the project layer", async () => {
  const cwd = tempDir("pi-agent-dev-reload-");
  const agentDir = tempDir("pi-agent-dev-reload-agent-");
  const globalPath = join(agentDir, "settings.json");
  writeFileSync(globalPath, JSON.stringify({ defaultModel: "one" }));
  mkdirSync(join(cwd, ".pi"), { recursive: true });
  writeFileSync(join(cwd, ".pi", "settings.json"), JSON.stringify({ defaultModel: "project-one" }));

  const settings = SettingsManager.create(cwd, agentDir, { projectTrusted: false });
  assert.equal(settings.getDefaultModel(), "one");
  settings.setProjectTrusted(true);
  assert.equal(settings.getDefaultModel(), "project-one");
  settings.setProjectTrusted(false);
  assert.equal(settings.getDefaultModel(), "one");

  writeFileSync(globalPath, JSON.stringify({ defaultModel: "two" }));
  await settings.reload();
  assert.equal(settings.getGlobalSettings().defaultModel, "two");
  assert.equal(settings.getDefaultModel(), "two");
});

test("getSettings() returns a copy and mutating it does not change the effective settings", () => {
  const settings = SettingsManager.inMemory({ defaultModel: "original" });
  const copy = settings.getSettings();
  copy.defaultModel = "mutated";
  assert.equal(settings.getDefaultModel(), "original");
  assert.notEqual(settings.getSettings(), copy);
});

test("an invalid compaction token value throws when the getter resolves it", () => {
  const settings = SettingsManager.inMemory({ compaction: { reserveTokens: -1 } });
  assert.throws(() => settings.getCompactionReserveTokens(), /Expected a non-negative safe integer/);
});

test("a malformed project settings file is reported but still allows global writes", async () => {
  const cwd = tempDir("pi-agent-dev-bad-project-");
  const agentDir = tempDir("pi-agent-dev-bad-project-agent-");
  mkdirSync(join(cwd, ".pi"), { recursive: true });
  writeFileSync(join(cwd, ".pi", "settings.json"), "{ not json");
  const settings = SettingsManager.create(cwd, agentDir);
  const errors = settings.drainErrors();
  assert.equal(errors.length, 1);
  assert.equal(errors[0]?.scope, "project");
  settings.setDefaultModel("global-written");
  await settings.flush();
  assert.equal(JSON.parse(readFileSync(join(agentDir, "settings.json"), "utf8")).defaultModel, "global-written");
});

test("a malformed settings file is reported through drainErrors() and is not overwritten by setters", async () => {
  const cwd = tempDir("pi-agent-dev-bad-");
  const agentDir = tempDir("pi-agent-dev-bad-agent-");
  const settingsPath = join(agentDir, "settings.json");
  writeFileSync(settingsPath, "{ not json");
  const settings = SettingsManager.create(cwd, agentDir);
  const errors = settings.drainErrors();
  assert.equal(errors.length, 1);
  assert.equal(errors[0]?.scope, "global");
  assert.ok(errors[0]?.path?.endsWith("settings.json"));
  assert.deepEqual(settings.getGlobalSettings(), {});
  assert.equal(settings.getDefaultModel(), undefined);
  // In-memory values change, but save() refuses to clobber a file it could not parse.
  settings.setDefaultModel("would-be-written");
  await settings.flush();
  assert.equal(readFileSync(settingsPath, "utf8"), "{ not json");
});