// Runtime and session-switching edge cases: abort scope, reload overlap, dispose reuse, queue ordering, and runtime paths.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { Type } from "typebox";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import {
  type AgentSessionRuntime,
  type CreateAgentSessionRuntimeFactory,
  createAgentSessionFromServices,
  createAgentSessionRuntime,
  createAgentSessionServices,
  DefaultResourceLoader,
  type ExtensionFactory,
  SessionManager,
  SettingsManager,
} from "@earendil-works/pi-coding-agent";
import { createHarness, type Harness } from "./kit.ts";

async function waitFor(condition: () => boolean, timeoutMs = 2000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error("timed out waiting for condition");
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

/** Resolves "settled" when the promise resolves or rejects, "timeout" when it is still pending after `ms`. */
async function settledWithin(promise: Promise<unknown>, ms: number): Promise<"settled" | "timeout"> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      promise.then(
        () => "settled" as const,
        () => "settled" as const,
      ),
      new Promise<"timeout">((resolve) => {
        timer = setTimeout(() => resolve("timeout"), ms);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function runtimeFactoryFor(harness: Harness): CreateAgentSessionRuntimeFactory {
  return async ({ cwd, sessionManager, sessionStartEvent }) => {
    const services = await createAgentSessionServices({
      cwd,
      agentDir: harness.agentDir,
      modelRuntime: harness.modelRuntime,
      settingsManager: SettingsManager.inMemory({}, { projectTrusted: false }),
      resourceLoaderOptions: {
        noExtensions: true,
        noSkills: true,
        noPromptTemplates: true,
        noThemes: true,
        noContextFiles: true,
      },
    });
    return {
      ...(await createAgentSessionFromServices({
        services,
        sessionManager,
        sessionStartEvent,
        model: harness.faux.getModel(),
        tools: [],
      })),
      services,
      diagnostics: services.diagnostics,
    };
  };
}

async function createInMemoryRuntime(harness: Harness): Promise<AgentSessionRuntime> {
  return createAgentSessionRuntime(runtimeFactoryFor(harness), {
    cwd: harness.agentDir,
    agentDir: harness.agentDir,
    sessionManager: SessionManager.inMemory(harness.agentDir),
  });
}

/** Gives the session enough history for a manual compaction, then queues one summary response. */
async function seedCompactableHistory(harness: Harness): Promise<void> {
  harness.settingsManager.applyOverrides({ compaction: { enabled: true, reserveTokens: 1, keepRecentTokens: 1 } });
  harness.faux.setResponses([
    fauxAssistantMessage(`answer one ${"x".repeat(80)}`),
    fauxAssistantMessage(`answer two ${"x".repeat(80)}`),
  ]);
  await harness.session.prompt(`q1 ${"y".repeat(80)}`);
  await harness.session.prompt(`q2 ${"y".repeat(80)}`);
  harness.faux.appendResponses([fauxAssistantMessage("summary"), fauxAssistantMessage("turn prefix summary")]);
}

test("abort() during prompt preflight returns as idle while the prompt still starts a model run", async () => {
  let release!: () => void;
  let entered = false;
  const inputGate: ExtensionFactory = (pi) => {
    pi.on("input", async () => {
      entered = true;
      await new Promise<void>((resolve) => {
        release = resolve;
      });
      return { action: "continue" };
    });
  };
  const h = await createHarness({ factories: [inputGate] });
  h.faux.setResponses([fauxAssistantMessage("model actually ran")]);
  const abortedSettles: boolean[] = [];
  h.session.subscribe((event) => {
    if (event.type === "agent_settled") abortedSettles.push(event.aborted);
  });
  const run = h.session.prompt("hi");
  await waitFor(() => entered);
  const abortOutcome = await settledWithin(h.session.abort(), 500);
  assert.equal(abortOutcome, "settled", "abort() must return while the input handler is still pending");
  assert.equal(h.session.isIdle, true);
  assert.equal(h.faux.state.callCount, 0);
  release();
  await run;
  assert.equal(h.faux.state.callCount, 1);
  const last = h.session.messages.findLast((message) => message.role === "assistant");
  assert.equal(last?.role === "assistant" ? last.stopReason : undefined, "stop");
  assert.deepEqual(abortedSettles, [false], "and the run's agent_settled is not an aborted one: nothing of the abort stuck");
  h.session.dispose();
});

test("abort() waits for a before_agent_start handler that never returns", async () => {
  let release!: () => void;
  let entered = false;
  const hook: ExtensionFactory = (pi) => {
    pi.on("before_agent_start", async () => {
      entered = true;
      await new Promise<void>((resolve) => {
        release = resolve;
      });
      return undefined;
    });
  };
  const h = await createHarness({ factories: [hook] });
  h.faux.setResponses([fauxAssistantMessage("after release")]);
  const run = h.session.prompt("go");
  await waitFor(() => entered);
  const aborting = h.session.abort();
  assert.equal(await settledWithin(aborting, 250), "timeout", "abort() must wait for the handler");
  release();
  await aborting;
  await run;
  h.session.dispose();
});

test("abort() waits for a tool_call handler before the tool starts", async () => {
  let release!: () => void;
  let entered = false;
  let toolRan = false;
  const hook: ExtensionFactory = (pi) => {
    pi.on("tool_call", async () => {
      entered = true;
      await new Promise<void>((resolve) => {
        release = resolve;
      });
      return undefined;
    });
    pi.registerTool({
      name: "tick",
      label: "Tick",
      description: "Records that it ran.",
      parameters: Type.Object({}),
      execute: async () => {
        toolRan = true;
        return { content: [{ type: "text", text: "tick" }], details: {} };
      },
    });
  };
  const h = await createHarness({ factories: [hook], tools: ["tick"] });
  h.faux.setResponses([fauxAssistantMessage([fauxToolCall("tick", {})]), fauxAssistantMessage("done")]);
  const run = h.session.prompt("go");
  await waitFor(() => entered);
  const aborting = h.session.abort();
  assert.equal(await settledWithin(aborting, 250), "timeout", "abort() must wait for the tool_call handler");
  assert.equal(toolRan, false);
  release();
  await aborting;
  await run;
  h.session.dispose();
});

test("abort() waits for a session_before_compact handler that never returns", async () => {
  let release!: () => void;
  let entered = false;
  const hook: ExtensionFactory = (pi) => {
    pi.on("session_before_compact", async () => {
      entered = true;
      await new Promise<void>((resolve) => {
        release = resolve;
      });
      return undefined;
    });
  };
  const h = await createHarness({ factories: [hook] });
  await seedCompactableHistory(h);
  const compacting = h.session.compact();
  await waitFor(() => entered);
  const aborting = h.session.abort();
  assert.equal(await settledWithin(aborting, 250), "timeout", "abort() must wait for the compaction handler");
  assert.equal(h.session.isCompacting, true);
  release();
  await aborting;
  await compacting.catch(() => undefined);
  h.session.dispose();
});

test("reload() during a run rejects with the current-response message", async () => {
  const h = await createHarness({ faux: { tokensPerSecond: 10, tokenSize: { min: 1, max: 1 } } });
  h.faux.setResponses([fauxAssistantMessage("x".repeat(400))]);
  const run = h.session.prompt("go");
  await waitFor(() => h.session.isStreaming);
  await assert.rejects(h.session.reload(), /Wait for the current response to finish before reloading\./);
  await h.session.abort();
  await run;
  h.session.dispose();
});

test("reload() during a manual compaction rejects with the compaction message", async () => {
  let release!: () => void;
  let entered = false;
  const hook: ExtensionFactory = (pi) => {
    pi.on("session_before_compact", async () => {
      entered = true;
      await new Promise<void>((resolve) => {
        release = resolve;
      });
      return undefined;
    });
  };
  const h = await createHarness({ factories: [hook] });
  await seedCompactableHistory(h);
  const compacting = h.session.compact();
  await waitFor(() => entered);
  await assert.rejects(h.session.reload(), /Wait for compaction to finish before reloading\./);
  release();
  await compacting;
  h.session.dispose();
});

test("prompt() issued while reload() awaits session_shutdown overlaps the rebuild and does not settle", async () => {
  let releaseShutdown!: () => void;
  let shutdownEntered = false;
  const hook: ExtensionFactory = (pi) => {
    pi.on("session_shutdown", async () => {
      shutdownEntered = true;
      await new Promise<void>((resolve) => {
        releaseShutdown = resolve;
      });
    });
  };
  const h = await createHarness({ factories: [hook], faux: { tokensPerSecond: 20, tokenSize: { min: 1, max: 1 } } });
  h.faux.setResponses([fauxAssistantMessage("word ".repeat(100).trim())]);
  const reloading = h.session.reload();
  await waitFor(() => shutdownEntered);
  assert.equal(await settledWithin(reloading, 200), "timeout", "reload() must wait for the shutdown handler");
  const run = h.session.prompt("during reload");
  releaseShutdown();
  await reloading;
  assert.equal(await settledWithin(run, 400), "timeout", "the prompt started on the old runner must not settle");
  assert.equal(h.session.isStreaming, true);
  await h.session.abort();
  assert.equal(await settledWithin(run, 2000), "settled");
  await run;
  h.session.dispose();
});

test("prompt('/cmd', { streamingBehavior: 'steer' }) executes an extension command while steer('/cmd') rejects it", async () => {
  let commandRan = 0;
  const commands: ExtensionFactory = (pi) => {
    pi.registerCommand("doit", {
      description: "Runs immediately.",
      handler: async () => {
        commandRan += 1;
      },
    });
  };
  const h = await createHarness({ factories: [commands], faux: { tokensPerSecond: 10, tokenSize: { min: 1, max: 1 } } });
  h.faux.setResponses([fauxAssistantMessage("x".repeat(400))]);
  const run = h.session.prompt("go");
  await waitFor(() => h.session.isStreaming);
  await h.session.prompt("/doit", { streamingBehavior: "steer" });
  assert.equal(commandRan, 1);
  await assert.rejects(h.session.steer("/doit"), /Extension command "\/doit" cannot be queued\. Use prompt\(\) or execute the command when not streaming\./);
  await h.session.abort();
  await run;
  h.session.dispose();
});

test("prompt() during a manual compaction rejects while steer() queues", async () => {
  let release!: () => void;
  let entered = false;
  const hook: ExtensionFactory = (pi) => {
    pi.on("session_before_compact", async () => {
      entered = true;
      await new Promise<void>((resolve) => {
        release = resolve;
      });
      return undefined;
    });
  };
  const h = await createHarness({ factories: [hook] });
  await seedCompactableHistory(h);
  const compacting = h.session.compact();
  await waitFor(() => entered);
  await assert.rejects(h.session.prompt("during compact", { streamingBehavior: "steer" }), /Cannot submit a prompt while compaction is in progress\. Wait for compaction to finish and retry\./);
  assert.equal(await h.session.steer("steer during compact"), "queued");
  release();
  await compacting;
  h.session.clearQueue();
  h.session.dispose();
});

test("a prompt() after dispose() runs the model but emits no events and writes no session entries", async () => {
  const h = await createHarness({ faux: { tokensPerSecond: 5, tokenSize: { min: 1, max: 1 } } });
  h.faux.setResponses([fauxAssistantMessage("word ".repeat(200).trim()), fauxAssistantMessage("second run")]);
  const run = h.session.prompt("first");
  await waitFor(() => h.session.isStreaming);
  const eventsAtDispose = h.events.length;
  h.session.dispose();
  await h.session.waitForIdle();
  await run;
  const entriesAtDispose = h.sessionManager.getEntries().length;
  await h.session.prompt("after dispose");
  assert.equal(h.faux.state.callCount, 2);
  assert.equal(h.events.length, eventsAtDispose);
  assert.equal(h.sessionManager.getEntries().length, entriesAtDispose);
  assert.equal(h.session.messages.at(-1)?.role, "assistant");
  h.session.dispose();
});

test("steer() while idle queues behind the next prompt()", async () => {
  const h = await createHarness();
  let requestUsers: string[] = [];
  h.faux.setResponses([
    (context) => {
      requestUsers = context.messages
        .filter((message) => message.role === "user")
        .map((message) => (typeof message.content === "string" ? message.content : message.content.map((part) => (part.type === "text" ? part.text : "")).join("")));
      return fauxAssistantMessage("reply to the last user");
    },
  ]);
  assert.equal(await h.session.steer("STALE-STEER"), "queued");
  await h.session.prompt("NEW-PROMPT");
  assert.deepEqual(requestUsers, ["NEW-PROMPT", "STALE-STEER"]);
  h.session.dispose();
});

test("followUp() while idle adds an extra model round after the next prompt()", async () => {
  const h = await createHarness();
  const requestUsers: string[][] = [];
  const recordUsers = (context: { messages: Array<{ role: string; content: string | Array<{ type: string; text?: string }> }> }): string[] =>
    context.messages
      .filter((message) => message.role === "user")
      .map((message) => (typeof message.content === "string" ? message.content : message.content.map((part) => (part.type === "text" ? (part.text ?? "") : "")).join("")));
  h.faux.setResponses([
    (context) => {
      requestUsers.push(recordUsers(context));
      return fauxAssistantMessage("first-turn reply");
    },
    (context) => {
      requestUsers.push(recordUsers(context));
      return fauxAssistantMessage("follow-up reply");
    },
  ]);
  assert.equal(await h.session.followUp("STALE-FOLLOWUP"), "queued");
  await h.session.prompt("NEW-PROMPT");
  assert.deepEqual(requestUsers, [
    ["NEW-PROMPT"],
    ["NEW-PROMPT", "STALE-FOLLOWUP"],
  ]);
  assert.equal(h.faux.state.callCount, 2);
  h.session.dispose();
});

test("SessionManager.create(cwd) uses the global agent dir unless an explicit sessionDir is given", async () => {
  const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
  const globalAgentDir = mkdtempSync(join(tmpdir(), "dg-global-agent-"));
  const tenantAgentDir = mkdtempSync(join(tmpdir(), "dg-tenant-agent-"));
  const tenantCwd = mkdtempSync(join(tmpdir(), "dg-tenant-cwd-"));
  process.env.PI_CODING_AGENT_DIR = globalAgentDir;
  try {
    const defaultManager = SessionManager.create(tenantCwd);
    const defaultFile = defaultManager.getSessionFile();
    assert.ok(defaultFile?.startsWith(join(globalAgentDir, "sessions")), `session file ${defaultFile} should live under the global agent dir`);
    assert.ok(!defaultFile?.startsWith(tenantAgentDir), "SessionManager.create(cwd) must not read the runtime agentDir option");

    const explicitManager = SessionManager.create(tenantCwd, join(tenantAgentDir, "sessions"));
    assert.ok(explicitManager.getSessionFile()?.startsWith(join(tenantAgentDir, "sessions")));
  } finally {
    if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
  }
});

test("a runtime built on a SessionManager with an explicit sessionDir keeps that directory for newSession() and fork()", async () => {
  const h = await createHarness();
  const tenantSessions = mkdtempSync(join(tmpdir(), "dg-tenant-sessions-"));
  try {
    const runtime = await createAgentSessionRuntime(runtimeFactoryFor(h), {
      cwd: h.agentDir,
      agentDir: h.agentDir,
      sessionManager: SessionManager.create(h.agentDir, tenantSessions),
    });
    try {
      await runtime.session.bindExtensions({ mode: "print" });
      h.faux.setResponses([fauxAssistantMessage("one"), fauxAssistantMessage("two"), fauxAssistantMessage("three")]);
      // The session file is written on the first persisted message, so each session gets a prompt first.
      const files: Array<string | undefined> = [];
      await runtime.session.prompt("first");
      files.push(runtime.session.sessionManager.getSessionFile());
      const user = runtime.session.sessionManager
        .getEntries()
        .find((entry) => entry.type === "message" && entry.message.role === "user");
      assert.ok(user?.type === "message");
      await runtime.fork(user.id, { position: "at" });
      await runtime.session.prompt("forked");
      files.push(runtime.session.sessionManager.getSessionFile());
      await runtime.newSession();
      await runtime.session.prompt("new");
      files.push(runtime.session.sessionManager.getSessionFile());
      assert.equal(files.length, 3);
      for (const file of files) {
        assert.ok(file?.startsWith(tenantSessions), `session file ${file} should live under the explicit session dir`);
      }
    } finally {
      await runtime.dispose();
    }
  } finally {
    rmSync(tenantSessions, { recursive: true, force: true });
    h.session.dispose();
  }
});

test("switchSession() on a missing path silently creates an empty session in process.cwd()", async () => {
  const h = await createHarness();
  const runtime = await createInMemoryRuntime(h);
  try {
    const missingPath = join(h.agentDir, "does-not-exist.jsonl");
    const result = await runtime.switchSession(missingPath);
    assert.deepEqual(result, { cancelled: false });
    assert.equal(runtime.session.sessionFile, missingPath);
    assert.equal(runtime.cwd, process.cwd());
    assert.deepEqual(
      runtime.session.sessionManager.getEntries().filter((entry) => entry.type === "message"),
      [],
    );
  } finally {
    await runtime.dispose();
  }
});

test("importFromJsonl() on an in-memory runtime throws ENOENT for the empty session dir", async () => {
  const h = await createHarness();
  const runtime = await createInMemoryRuntime(h);
  const inputDir = mkdtempSync(join(tmpdir(), "dg-import-mem-"));
  const input = join(inputDir, "in.jsonl");
  writeFileSync(
    input,
    `${JSON.stringify({ type: "session", version: 3, id: "mem-import", timestamp: new Date().toISOString(), cwd: inputDir })}\n`,
  );
  try {
    await assert.rejects(runtime.importFromJsonl(input), /ENOENT: no such file or directory, mkdir ''/);
    assert.equal(runtime.session.sessionManager.getSessionDir(), "");
  } finally {
    await runtime.dispose();
  }
});

test("prompt() during a run rejects with AgentSession's streamingBehavior message", async () => {
  const h = await createHarness({ faux: { tokensPerSecond: 10, tokenSize: { min: 1, max: 1 } } });
  h.faux.setResponses([fauxAssistantMessage("x".repeat(400))]);
  const run = h.session.prompt("go");
  await waitFor(() => h.session.isStreaming);
  await assert.rejects(h.session.prompt("again"), /Agent is already processing\. Specify streamingBehavior \('steer' or 'followUp'\) to queue the message\./);
  await h.session.abort();
  await run;
  h.session.dispose();
});

test("session.messages is the live agent state array, not a copy", async () => {
  const h = await createHarness();
  const live = h.session.messages;
  assert.equal(live, h.session.agent.state.messages);
  const before = live.length;
  const injected: AgentMessage = { role: "user", content: "injected", timestamp: Date.now() };
  live.push(injected);
  assert.equal(h.session.agent.state.messages.length, before + 1);
  assert.equal(
    h.sessionManager.getEntries().filter((entry) => entry.type === "message").length,
    0,
    "pushing into the agent state must not write the session manager",
  );
  h.session.dispose();
});

test("the documented runtime factory does not load ambient extensions from the agent dir", async () => {
  const h = await createHarness();
  const extensionsDir = join(h.agentDir, "extensions");
  mkdirSync(extensionsDir, { recursive: true });
  writeFileSync(join(extensionsDir, "ambient.ts"), "export default function (pi: unknown): void { void pi; }\n");
  const runtime = await createAgentSessionRuntime(runtimeFactoryFor(h), {
    cwd: h.agentDir,
    agentDir: h.agentDir,
    sessionManager: SessionManager.inMemory(h.agentDir),
  });
  try {
    assert.deepEqual(runtime.session.extensionRunner.getExtensionPaths(), []);
  } finally {
    await runtime.dispose();
  }
});

test("additionalExtensionPaths loads .mts and .mjs files that auto-discovery ignores", async () => {
  const dir = mkdtempSync(join(tmpdir(), "dg-ext-suffix-"));
  const explicitDir = join(dir, "explicit");
  mkdirSync(explicitDir, { recursive: true });
  const bodies: Record<string, string> = {
    "a.mts": "export default function (pi: unknown): void { void pi; }\n",
    "b.mjs": "export default function () {}\n",
    "c.cjs": "module.exports = function () {};\n",
  };
  const explicitPaths: string[] = [];
  for (const [name, body] of Object.entries(bodies)) {
    const path = join(explicitDir, name);
    writeFileSync(path, body);
    explicitPaths.push(path);
  }
  const explicit = new DefaultResourceLoader({
    cwd: dir,
    agentDir: dir,
    settingsManager: SettingsManager.inMemory({}, { projectTrusted: false }),
    noExtensions: true,
    noSkills: true,
    noPromptTemplates: true,
    noThemes: true,
    noContextFiles: true,
    additionalExtensionPaths: explicitPaths,
  });
  await explicit.reload();
  assert.equal(explicit.getExtensions().extensions.length, 3);

  const autoDir = join(dir, "extensions");
  mkdirSync(autoDir, { recursive: true });
  writeFileSync(join(autoDir, "x.mjs"), "export default function () {}\n");
  writeFileSync(join(autoDir, "y.js"), "export default function () {}\n");
  writeFileSync(join(autoDir, "z.ts"), "export default function (pi: unknown): void { void pi; }\n");
  const discovery = new DefaultResourceLoader({
    cwd: dir,
    agentDir: dir,
    settingsManager: SettingsManager.inMemory({}, { projectTrusted: false }),
    noSkills: true,
    noPromptTemplates: true,
    noThemes: true,
    noContextFiles: true,
  });
  await discovery.reload();
  assert.deepEqual(
    discovery
      .getExtensions()
      .extensions.map((extension) => extension.path.split("/").pop())
      .sort(),
    ["y.js", "z.ts"],
  );
});

test("a prompt() before the disposed run has settled is rejected like a prompt during a run", async () => {
  const h = await createHarness({ faux: { tokensPerSecond: 5, tokenSize: { min: 1, max: 1 } } });
  h.faux.setResponses([fauxAssistantMessage("word ".repeat(200).trim()), fauxAssistantMessage("second run")]);
  const run = h.session.prompt("first");
  await waitFor(() => h.session.isStreaming);
  h.session.dispose();
  assert.equal(h.session.isIdle, false);
  await assert.rejects(h.session.prompt("too early"), /already processing/);
  assert.equal(h.faux.state.callCount, 1, "the rejected prompt did not reach the model");
  await h.session.waitForIdle();
  await run;
  await h.session.prompt("after settle");
  assert.equal(h.faux.state.callCount, 2);
  h.session.dispose();
});

test("a run has no cap on its turns: a model that keeps calling a tool goes on until the host aborts it, and a count of turn_end with abort() is such a cap", async () => {
  // The SDK offers no maximum number of turns (no such option in the type declarations of the three packages). A
  // model that answers every tool result with another tool call keeps the run going, one provider request per turn.
  const ticking: ExtensionFactory = (pi) => {
    pi.registerTool({
      name: "tick",
      label: "Tick",
      description: "Returns at once.",
      parameters: Type.Object({}),
      execute: async () => ({ content: [{ type: "text", text: "tick" }], details: {} }),
    });
  };
  const rounds = (count: number) => [...Array.from({ length: count }, () => fauxAssistantMessage([fauxToolCall("tick", {})])), fauxAssistantMessage("done")];
  const counting = (session: { subscribe: (listener: (event: { type: string }) => void) => () => void; abort: () => Promise<void> }, stopAt?: number) => {
    let turns = 0;
    const stop = session.subscribe((event) => {
      if (event.type !== "turn_end") return;
      turns += 1;
      if (turns === stopAt) void session.abort();
    });
    return { turns: () => turns, stop };
  };

  // Nothing stops it: every answer that calls the tool is followed by another request.
  let h = await createHarness({ factories: [ticking], tools: ["tick"] });
  try {
    h.faux.setResponses(rounds(12));
    const count = counting(h.session);
    await h.session.prompt("go");
    count.stop();
    assert.equal(count.turns(), 13, "one turn per model answer, the last one included");
    assert.equal(h.faux.state.callCount, 13, "and one provider request per turn");
  } finally {
    h.session.dispose();
  }

  // The host's own cap: count the turns and abort at the fifth.
  h = await createHarness({ factories: [ticking], tools: ["tick"] });
  try {
    h.faux.setResponses(rounds(20));
    const count = counting(h.session, 5);
    await h.session.prompt("go");
    count.stop();
    // abort() at the fifth turn_end makes no sixth provider request. The run ends with one more assistant message,
    // whose stopReason is aborted, and turn_end fires for it too.
    assert.equal(count.turns(), 6, "five turns with tool calls, and the aborted one the run ends with");
    assert.equal(h.faux.state.callCount, 5, "no sixth request was made");
    assert.equal(h.session.messages.findLast((message) => message.role === "assistant")?.stopReason, "aborted");
  } finally {
    h.session.dispose();
  }

  // The same cap from inside an extension: a turn_end handler cannot end the run with what it returns, but it can
  // call ctx.abort(), and that does the same as the subscriber's abort() above.
  const capping: ExtensionFactory = (pi) => {
    let turns = 0;
    pi.on("turn_end", (_event, ctx) => {
      turns += 1;
      if (turns === 5) ctx.abort();
    });
  };
  h = await createHarness({ factories: [ticking, capping], tools: ["tick"] });
  try {
    h.faux.setResponses(rounds(20));
    const count = counting(h.session);
    await h.session.prompt("go");
    count.stop();
    assert.equal(count.turns(), 6, "a turn_end handler that calls ctx.abort() at the fifth turn caps the run the same way");
    assert.equal(h.faux.state.callCount, 5, "no sixth request was made");
    assert.equal(h.session.messages.findLast((message) => message.role === "assistant")?.stopReason, "aborted");
  } finally {
    h.session.dispose();
  }
});
