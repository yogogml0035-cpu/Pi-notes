// Session storage edge cases: malformed JSONL, write failures, id/directory rules, and the faux queue
// that compaction and branch summaries share with normal conversation replies.
import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import {
  type AgentSession,
  createAgentSession,
  type ExtensionFactory,
  type FileEntry,
  SessionManager,
} from "@earendil-works/pi-coding-agent";
import { createHarness, type Harness } from "./kit.ts";

function tempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

function cleanupHarnessAgentDir(harness: Harness): void {
  rmSync(harness.agentDir, { recursive: true, force: true });
}

/** A harness whose session writes JSONL into an explicit directory under its temporary agentDir. */
async function createFileHarness(): Promise<{ harness: Harness; session: AgentSession; manager: SessionManager }> {
  const harness = await createHarness();
  harness.session.dispose();
  const manager = SessionManager.create(harness.agentDir, join(harness.agentDir, "sessions"));
  const { session } = await createAgentSession({
    cwd: harness.agentDir,
    agentDir: harness.agentDir,
    modelRuntime: harness.modelRuntime,
    model: harness.faux.getModel(),
    resourceLoader: harness.resourceLoader,
    tools: [],
    sessionManager: manager,
    settingsManager: harness.settingsManager,
  });
  await session.bindExtensions({ mode: "print" });
  return { harness, session, manager };
}

function writeJsonl(path: string, entries: FileEntry[]): void {
  writeFileSync(path, `${entries.map((entry) => JSON.stringify(entry)).join("\n")}\n`);
}

function threeUserMessages(cwd: string): FileEntry[] {
  const manager = SessionManager.inMemory(cwd);
  manager.appendMessage({ role: "user", content: [{ type: "text", text: "one" }], timestamp: Date.now() });
  manager.appendMessage({ role: "user", content: [{ type: "text", text: "two" }], timestamp: Date.now() });
  manager.appendMessage({ role: "user", content: [{ type: "text", text: "three" }], timestamp: Date.now() });
  return [manager.getHeader()!, ...manager.getEntries()];
}

test("SessionManager.appendMessage stores a caller-supplied string content unchanged", () => {
  const manager = SessionManager.inMemory();
  const id = manager.appendMessage({ role: "user", content: "bare string", timestamp: Date.now() });
  const entry = manager.getEntry(id);
  assert.ok(entry?.type === "message");
  assert.ok(entry.message.role === "user");
  assert.equal(entry.message.content, "bare string");
});

test("a prompt stores its user text as a text block array", async () => {
  const harness = await createHarness();
  try {
    harness.faux.setResponses([fauxAssistantMessage("ok")]);
    await harness.session.prompt("hello");
    const userEntry = harness.sessionManager
      .getEntries()
      .find((entry) => entry.type === "message" && entry.message.role === "user");
    assert.ok(userEntry?.type === "message");
    assert.ok(userEntry.message.role === "user");
    const content = userEntry.message.content;
    assert.ok(Array.isArray(content));
    assert.deepEqual(content[0], { type: "text", text: "hello" });
  } finally {
    harness.session.dispose();
    cleanupHarnessAgentDir(harness);
  }
});

test("opening a session whose final JSONL line is truncated drops that entry without an error", () => {
  const dir = tempDir("pi-agent-dev-truncated-");
  try {
    const entries = threeUserMessages(dir);
    const path = join(dir, "truncated.jsonl");
    const complete = `${entries.map((entry) => JSON.stringify(entry)).join("\n")}\n`;
    writeFileSync(path, complete.slice(0, complete.length - 12));
    const opened = SessionManager.open(path);
    const ids = opened.getEntries().map((entry) => entry.id);
    assert.deepEqual(ids, [entries[1]?.id, entries[2]?.id]);
    assert.equal(opened.getLeafId(), entries[2]?.id);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a corrupt middle line in a session file orphans later entries in the projection", () => {
  const dir = tempDir("pi-agent-dev-corrupt-");
  try {
    const entries = threeUserMessages(dir);
    const lines = entries.map((entry) => JSON.stringify(entry));
    lines[2] = "{ not-json-at-all";
    const path = join(dir, "corrupt-middle.jsonl");
    writeFileSync(path, `${lines.join("\n")}\n`);
    const opened = SessionManager.open(path);
    assert.deepEqual(
      opened.getEntries().map((entry) => entry.id),
      [entries[1]?.id, entries[3]?.id],
    );
    // The third user entry's parent (the corrupt second entry) is missing, so the branch stops there.
    assert.deepEqual(opened.getBranch().map((entry) => entry.id), [entries[3]?.id]);
    assert.equal(opened.buildSessionContext().messages.length, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a session file with an invalid header throws instead of opening partially", () => {
  const dir = tempDir("pi-agent-dev-bad-header-");
  try {
    const entries = threeUserMessages(dir);
    const header = entries[0]!;
    const path = join(dir, "bad-header.jsonl");
    writeFileSync(path, JSON.stringify(header).slice(0, 20));
    assert.throws(() => SessionManager.open(path), /Session file is not a valid pi session/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("SessionManager.inMemory accepts entries with a dangling parentId and projects only the reachable suffix", () => {
  const dir = tempDir("pi-agent-dev-dangling-");
  try {
    const entries = threeUserMessages(dir);
    const withoutMiddle = [entries[0]!, entries[1]!, entries[3]!];
    const restored = SessionManager.inMemory(dir, undefined, withoutMiddle);
    assert.equal(restored.getEntryCount(), 2);
    assert.equal(restored.getLeafId(), entries[3]?.id);
    const messages = restored.buildSessionContext().messages;
    assert.equal(messages.length, 1);
    assert.equal(JSON.stringify(messages[0]).includes("three"), true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a session-file write failure rejects prompt() while the SessionManager keeps its old entries", async () => {
  const { harness, session, manager } = await createFileHarness();
  const file = manager.getSessionFile()!;
  const directory = dirname(file);
  try {
    harness.faux.setResponses([fauxAssistantMessage("first reply")]);
    await session.prompt("first");
    const entryCount = manager.getEntryCount();
    const leaf = manager.getLeafId();

    chmodSync(file, 0o444);
    chmodSync(directory, 0o555);
    harness.faux.setResponses([fauxAssistantMessage("second reply")]);
    await assert.rejects(session.prompt("second"), /EACCES|permission denied/);

    assert.equal(manager.getEntryCount(), entryCount);
    assert.equal(manager.getLeafId(), leaf);
    assert.equal(session.messages.filter((message) => message.role === "user").length, 2);
    assert.equal(session.messages.filter((message) => message.role === "assistant").length, 2);
    const failed = session.messages.filter((message) => message.role === "assistant").at(-1);
    assert.equal(failed?.stopReason, "error");
    assert.equal(session.getLastAssistantText(), "first reply");
    assert.equal(session.messages.filter((message) => message.role === "assistant").length, 2);
    assert.equal(
      manager.getEntries().filter((entry) => entry.type === "message" && entry.message.role === "assistant").length,
      1,
    );
  } finally {
    chmodSync(directory, 0o755);
    chmodSync(file, 0o644);
    session.dispose();
    cleanupHarnessAgentDir(harness);
  }
});

test("a custom compaction with a nonexistent firstKeptEntryId resolves and projects only the summary", async () => {
  const failures: string[] = [];
  const badCompaction: ExtensionFactory = (pi) => {
    pi.on("session_before_compact", () => ({
      compaction: { summary: "BAD SUMMARY", firstKeptEntryId: "does-not-exist", tokensBefore: 42 },
    }));
    pi.on("session_compact_failed", (event) => {
      failures.push(event.reason);
    });
  };
  const harness = await createHarness({ factories: [badCompaction] });
  try {
    harness.settingsManager.applyOverrides({ compaction: { keepRecentTokens: 1 } });
    const ends: Array<{ aborted: boolean; errorMessage?: string }> = [];
    harness.session.subscribe((event) => {
      if (event.type === "compaction_end") ends.push({ aborted: event.aborted, errorMessage: event.errorMessage });
    });
    harness.faux.setResponses([fauxAssistantMessage("first"), fauxAssistantMessage("second")]);
    await harness.session.prompt("question one");
    await harness.session.prompt("question two");

    const result = await harness.session.compact();
    assert.equal(result.firstKeptEntryId, "does-not-exist");
    assert.deepEqual(ends, [{ aborted: false, errorMessage: undefined }]);
    assert.deepEqual(failures, []);
    const entry = harness.sessionManager.getEntries().find((candidate) => candidate.type === "compaction");
    assert.ok(entry?.type === "compaction");
    assert.equal(entry.firstKeptEntryId, "does-not-exist");
    const roles = harness.sessionManager.buildSessionContext().messages.map((message) => message.role);
    assert.equal(roles.includes("user"), false);
    assert.equal(roles.includes("assistant"), false);
    assert.deepEqual(roles.filter((role) => role === "compactionSummary"), ["compactionSummary"]);
  } finally {
    harness.session.dispose();
    cleanupHarnessAgentDir(harness);
  }
});

test("an auto-compaction summary consumes a response from the same faux queue as the conversation", async () => {
  const harness = await createHarness({ faux: { models: [{ id: "faux-1", contextWindow: 500, maxTokens: 256 }] } });
  try {
    harness.settingsManager.applyOverrides({ compaction: { reserveTokens: 50, keepRecentTokens: 1 } });
    harness.faux.setResponses([
      fauxAssistantMessage("first reply"),
      fauxAssistantMessage("AUTO SUMMARY"),
      fauxAssistantMessage("after compaction"),
    ]);
    await harness.session.prompt("x".repeat(3000));
    const entry = harness.sessionManager.getEntries().find((candidate) => candidate.type === "compaction");
    assert.ok(entry?.type === "compaction");
    assert.equal(entry.summary.includes("AUTO SUMMARY"), true);
    assert.equal(harness.faux.getPendingResponseCount(), 1);

    harness.session.setAutoCompactionEnabled(false);
    await harness.session.prompt("next question");
    assert.equal(harness.session.getLastAssistantText(), "after compaction");
    assert.equal(harness.faux.getPendingResponseCount(), 0);
  } finally {
    harness.session.dispose();
    cleanupHarnessAgentDir(harness);
  }
});

test("a branch summary consumes a response from the same faux queue as the conversation", async () => {
  const harness = await createHarness();
  try {
    harness.faux.setResponses([fauxAssistantMessage("first answer")]);
    await harness.session.prompt("first question");
    const calls = harness.faux.state.callCount;
    harness.faux.setResponses([fauxAssistantMessage("QUEUED BRANCH SUMMARY")]);
    const userEntry = harness.sessionManager
      .getEntries()
      .find((entry) => entry.type === "message" && entry.message.role === "user");
    assert.ok(userEntry?.type === "message");
    const result = await harness.session.navigateTree(userEntry.id, { summarize: true });
    assert.ok(result.summaryEntry);
    assert.equal(result.summaryEntry.summary.includes("QUEUED BRANCH SUMMARY"), true);
    assert.equal(harness.faux.state.callCount, calls + 1);
    assert.equal(harness.faux.getPendingResponseCount(), 0);
  } finally {
    harness.session.dispose();
    cleanupHarnessAgentDir(harness);
  }
});

test("session.isCompacting is true while a branch summary is being made, and session_before_compact is not dispatched for it", async () => {
  // The summary streams one character at a time, so that the window in which it is in progress can be observed.
  let beforeCompact = 0;
  const hook: ExtensionFactory = (pi) => {
    pi.on("session_before_compact", async () => {
      beforeCompact += 1;
      return undefined;
    });
  };
  const harness = await createHarness({ factories: [hook], faux: { tokensPerSecond: 40, tokenSize: { min: 1, max: 1 } } });
  try {
    harness.faux.setResponses([fauxAssistantMessage("first answer")]);
    await harness.session.prompt("first question");
    assert.equal(harness.session.isCompacting, false);
    const userEntry = harness.sessionManager.getEntries().find((entry) => entry.type === "message" && entry.message.role === "user");
    assert.ok(userEntry?.type === "message");

    harness.faux.setResponses([fauxAssistantMessage("HELD BRANCH SUMMARY THAT STREAMS SLOWLY WHILE THE HOST LOOKS ON")]);
    const navigating = harness.session.navigateTree(userEntry.id, { summarize: true });
    const until = Date.now() + 5000;
    while (!harness.session.isCompacting && Date.now() < until) await new Promise((resolve) => setTimeout(resolve, 5));

    assert.equal(harness.session.isCompacting, true, "a branch summary in progress counts as compacting");
    const result = await navigating;
    assert.equal(result.summaryEntry?.summary.includes("HELD BRANCH SUMMARY"), true);
    assert.equal(harness.session.isCompacting, false);
    assert.equal(beforeCompact, 0, "a branch summary is made without session_before_compact: no handler holds or inspects it");
  } finally {
    harness.session.dispose();
    cleanupHarnessAgentDir(harness);
  }
});

test("session ids must start and end with an alphanumeric character", () => {
  assert.throws(() => SessionManager.inMemory(process.cwd(), { id: "-leading" }), /start and end/);
  assert.throws(() => SessionManager.inMemory(process.cwd(), { id: "trailing-" }), /start and end/);
  assert.doesNotThrow(() => SessionManager.inMemory(process.cwd(), { id: "a.b-c_d" }));
});

test("SessionManager.create without sessionDir derives the default directory from PI_CODING_AGENT_DIR", () => {
  const previous = process.env.PI_CODING_AGENT_DIR;
  const agentDir = tempDir("pi-agent-dev-env-agent-");
  const cwd = tempDir("pi-agent-dev-env-cwd-");
  process.env.PI_CODING_AGENT_DIR = agentDir;
  try {
    const manager = SessionManager.create(cwd);
    assert.equal(manager.getSessionDir().startsWith(join(agentDir, "sessions")), true);
    assert.equal(manager.getSessionFile()!.startsWith(join(agentDir, "sessions")), true);
  } finally {
    if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previous;
    rmSync(agentDir, { recursive: true, force: true });
    rmSync(cwd, { recursive: true, force: true });
  }
});

test("a fresh persistent session writes model_change and thinking_level_change before the system message", async () => {
  const { harness, session, manager } = await createFileHarness();
  try {
    harness.faux.setResponses([fauxAssistantMessage("hi")]);
    await session.prompt("hello");
    const rows = readFileSync(manager.getSessionFile()!, "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as { type: string; message?: { role?: string } });
    assert.deepEqual(
      rows.map((row) => row.type),
      ["session", "model_change", "thinking_level_change", "message", "message", "message"],
    );
    assert.deepEqual(
      rows.slice(3).map((row) => row.message?.role),
      ["system", "user", "assistant"],
    );
  } finally {
    session.dispose();
    cleanupHarnessAgentDir(harness);
  }
});

test("a tool-less persistent session's system entry carries no toolsAdded field", async () => {
  const { harness, session, manager } = await createFileHarness();
  try {
    harness.faux.setResponses([fauxAssistantMessage("hi")]);
    await session.prompt("hello");
    const rows = readFileSync(manager.getSessionFile()!, "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as { type: string; message?: Record<string, unknown> });
    const system = rows.find((row) => row.type === "message" && row.message?.role === "system");
    assert.ok(system?.message);
    assert.equal("toolsAdded" in system.message, false);
  } finally {
    session.dispose();
    cleanupHarnessAgentDir(harness);
  }
});
test("a simulated ENOSPC or EDQUOT from the session file write follows the same path as a read-only file", async () => {
  for (const code of ["ENOSPC", "EDQUOT"]) {
    const { harness, session, manager } = await createFileHarness();
    try {
      harness.faux.setResponses([fauxAssistantMessage("first reply")]);
      await session.prompt("first");
      const entryCount = manager.getEntryCount();
      const leaf = manager.getLeafId();
      // Fault injection at the storage boundary: a full disk or an exhausted quota cannot be produced portably, so
      // the write is made to fail the way Node reports it. The file itself stays writable.
      manager.appendMessage = (() => {
        throw Object.assign(new Error(`${code}: simulated by the test`), { code });
      }) as typeof manager.appendMessage;
      harness.faux.setResponses([fauxAssistantMessage("second reply")]);
      await assert.rejects(
        session.prompt("second"),
        (error: unknown) => (error as NodeJS.ErrnoException).code === code,
        `${code} must surface from prompt()`,
      );

      assert.equal(manager.getEntryCount(), entryCount, `${code}: entries are rolled back`);
      assert.equal(manager.getLeafId(), leaf);
      assert.equal(session.messages.filter((message) => message.role === "user").length, 2);
      assert.equal(session.messages.filter((message) => message.role === "assistant").length, 2);
      assert.equal(session.messages.filter((message) => message.role === "assistant").at(-1)?.stopReason, "error");
      assert.equal(session.getLastAssistantText(), "first reply");
      assert.equal(
        manager.getEntries().filter((entry) => entry.type === "message" && entry.message.role === "assistant").length,
        1,
      );
    } finally {
      session.dispose();
      cleanupHarnessAgentDir(harness);
    }
  }
});
