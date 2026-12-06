// Session persistence, runtime replacement, abort semantics, and steering/queue behavior.
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { Type } from "typebox";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import type { Message } from "@earendil-works/pi-ai";
import {
  type AgentSession,
  type AgentSessionRuntime,
  type CreateAgentSessionRuntimeFactory,
  createAgentSession,
  createAgentSessionFromServices,
  createAgentSessionRuntime,
  createAgentSessionServices,
  CURRENT_SESSION_VERSION,
  type ExtensionCommandContext,
  type ExtensionCommandContextActions,
  type ExtensionContext,
  type ExtensionFactory,
  type SessionEntry,
  SessionManager,
  SettingsManager,
} from "@earendil-works/pi-coding-agent";
import { createHarness, type Harness } from "./kit.ts";

const echo: ExtensionFactory = (pi) => {
  pi.registerTool({
    name: "echo",
    label: "Echo",
    description: "Echoes its input.",
    parameters: Type.Object({ text: Type.String() }),
    execute: async (_id, params) => ({
      content: [{ type: "text", text: `echo:${params.text}` }],
      details: {},
    }),
  });
};

function createGate(name: string): {
  tool: ExtensionFactory;
  release: () => void;
  entered: Promise<void>;
} {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  let entered!: () => void;
  const enteredPromise = new Promise<void>((resolve) => {
    entered = resolve;
  });
  const tool: ExtensionFactory = (pi) => {
    pi.registerTool({
      name,
      label: name,
      description: "Waits for the gate.",
      parameters: Type.Object({}),
      execute: async () => {
        entered();
        await gate;
        return { content: [{ type: "text", text: "gate done" }], details: {} };
      },
    });
  };
  return { tool, release, entered: enteredPromise };
}

function messageText(entry: SessionEntry): string {
  if (entry.type !== "message") return "";
  const message = entry.message;
  if (message.role !== "user" && message.role !== "assistant" && message.role !== "toolResult") return "";
  if (typeof message.content === "string") return message.content;
  return message.content.map((part) => (part.type === "text" ? part.text : "")).join("");
}

async function createRuntime(harness: Harness, factory?: ExtensionFactory): Promise<AgentSessionRuntime> {
  const createRuntimeFactory: CreateAgentSessionRuntimeFactory = async ({ cwd, sessionManager, sessionStartEvent }) => {
    const services = await createAgentSessionServices({
      cwd,
      agentDir: harness.agentDir,
      modelRuntime: harness.modelRuntime,
      settingsManager: SettingsManager.inMemory({}, { projectTrusted: false }),
      resourceLoaderOptions: {
        noExtensions: true,
        noSkills: true,
        noPromptTemplates: true,
        noContextFiles: true,
        extensionFactories: factory ? [factory] : [],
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
  return createAgentSessionRuntime(createRuntimeFactory, {
    cwd: harness.agentDir,
    agentDir: harness.agentDir,
    sessionManager: SessionManager.inMemory(harness.agentDir),
  });
}

test("when the process died while a tool was running, the reopened session sends the tool call that has no result as it is, until the host adds a result for it", async () => {
  // The assistant message is written to the session file before its tool calls run. A process that dies while a tool
  // is running therefore leaves the file ending with that message, and no tool result for its call. Nothing in the SDK
  // mends that when the session is opened again: the next request carries the call without a result.
  let started!: () => void;
  const toolStarted = new Promise<void>((resolve) => {
    started = resolve;
  });
  const hanging: ExtensionFactory = (pi) => {
    pi.registerTool({
      name: "hang",
      label: "Hang",
      description: "Never returns.",
      parameters: Type.Object({}),
      execute: async () => {
        started();
        return await new Promise<never>(() => {});
      },
    });
  };
  const h = await createHarness({ factories: [hanging] });
  const first = await createAgentSession({
    cwd: h.agentDir,
    agentDir: h.agentDir,
    modelRuntime: h.modelRuntime,
    model: h.faux.getModel(),
    resourceLoader: h.resourceLoader,
    tools: ["hang"],
    sessionManager: SessionManager.create(h.agentDir, join(h.agentDir, "sessions")),
    settingsManager: SettingsManager.inMemory({}, { projectTrusted: false }),
  });
  h.faux.setResponses([fauxAssistantMessage([fauxToolCall("hang", {})])]);
  // Not awaited, and never aborted or disposed: this is the process dying while the tool runs.
  void first.session.prompt("run the tool");
  await toolStarted;
  const file = first.session.sessionFile;
  assert.ok(file);
  const rolesOnDisk = SessionManager.open(file)
    .getEntries()
    .filter((entry) => entry.type === "message")
    .map((entry) => (entry as { message: { role: string } }).message.role);
  assert.deepEqual(rolesOnDisk, ["system", "user", "assistant"], "the assistant message with the tool call is on disk, and nothing after it");

  // What the model is given, message by message: the role, and for an assistant message the tool calls it carries.
  const describe = (message: { role: string; content?: unknown }): string => {
    const blocks = Array.isArray(message.content) ? (message.content as Array<Record<string, unknown>>) : [];
    const calls = blocks.filter((block) => block.type === "toolCall").map((block) => `toolCall ${String(block.name)} ${JSON.stringify(block.arguments)}`);
    return calls.length > 0 ? `${message.role}[${calls.join(", ")}]` : message.role;
  };
  const open = async (sessionManager: SessionManager, seen: string[][]) => {
    h.faux.setResponses([
      (context) => {
        seen.push(context.messages.map((message) => describe(message as { role: string; content?: unknown })).filter((entry) => entry !== "system"));
        return fauxAssistantMessage("done");
      },
    ]);
    const { session } = await createAgentSession({
      cwd: h.agentDir,
      agentDir: h.agentDir,
      modelRuntime: h.modelRuntime,
      model: h.faux.getModel(),
      resourceLoader: h.resourceLoader,
      tools: ["hang"],
      sessionManager,
      settingsManager: SettingsManager.inMemory({}, { projectTrusted: false }),
    });
    return session;
  };

  // 1. A new process opens the session and goes on: the call that never got a result is sent as it was.
  let seen: string[][] = [];
  // A fork of the file as the crash left it: each case continues it in a session file of its own. The directory is
  // given: without it a fork is written under the default session directory, which lies in the agent directory every
  // session of the process shares.
  const sessionDir = join(h.agentDir, "sessions");
  const forked = SessionManager.forkFrom(file, h.agentDir, sessionDir);
  assert.equal(dirname(forked.getSessionFile() ?? ""), sessionDir, "the fork is written where the session directory says");
  const second = await open(forked, seen);
  await second.prompt("go on");
  assert.deepEqual(seen, [["user", "assistant[toolCall hang {}]", "user"]], "the tool call that has no result is sent as it was, followed by the new prompt: nothing was added for it");
  second.dispose();

  // 2. The host closes the gap itself before the next prompt: a tool result for the unanswered call, appended to the
  //    session, is what the next request carries after the assistant message.
  const mended = SessionManager.forkFrom(file, h.agentDir, sessionDir);
  const call = mended
    .getEntries()
    .flatMap((entry) => (entry.type === "message" && entry.message.role === "assistant" ? entry.message.content : []))
    .find((block) => block.type === "toolCall");
  assert.ok(call && call.type === "toolCall", "the assistant message holds the tool call");
  mended.appendMessage({
    role: "toolResult",
    toolCallId: call.id,
    toolName: "hang",
    content: [{ type: "text", text: "Tool call interrupted: the process was restarted before the tool returned." }],
    isError: true,
    timestamp: Date.now(),
  } as unknown as Message);
  seen = [];
  const third = await open(mended, seen);
  await third.prompt("go on");
  assert.deepEqual(seen, [["user", "assistant[toolCall hang {}]", "toolResult", "user"]], "the request now carries a result for the call, right after the assistant message");
  assert.equal(third.messages.findLast((message) => message.role === "toolResult")?.isError, true);
  third.dispose();
  h.session.dispose();
});

test("a persisted session writes a version 3 JSONL header and reopens through SessionManager.open", async () => {
  const h = await createHarness({ factories: [echo], tools: ["echo"] });
  const sessionDir = join(h.agentDir, "sessions");
  const sessionManager = SessionManager.create(h.agentDir, sessionDir);
  const { session } = await createAgentSession({
    cwd: h.agentDir,
    agentDir: h.agentDir,
    modelRuntime: h.modelRuntime,
    model: h.faux.getModel(),
    resourceLoader: h.resourceLoader,
    tools: ["echo"],
    sessionManager,
    settingsManager: SettingsManager.inMemory({}, { projectTrusted: false }),
  });

  h.faux.setResponses([
    fauxAssistantMessage([fauxToolCall("echo", { text: "secret" })]),
    fauxAssistantMessage("done"),
  ]);
  await session.prompt("hi");
  assert.ok(session.sessionFile);
  const file = session.sessionFile;

  const lines = readFileSync(file, "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line) as Record<string, unknown>);
  const header = lines[0] as {
    type: string;
    version: number;
    id: string;
    cwd: string;
  };
  assert.equal(header.type, "session");
  assert.equal(header.version, CURRENT_SESSION_VERSION);
  assert.equal(header.id, session.sessionId);
  assert.equal(header.cwd, sessionManager.getCwd());

  const messageEntries = lines.filter((entry) => entry.type === "message") as Array<{
    id: string;
    parentId: string | null;
    message: { role: string; content: unknown };
  }>;
  assert.deepEqual(
    messageEntries.map((entry) => entry.message.role),
    ["system", "user", "assistant", "toolResult", "assistant"],
  );
  assert.ok(messageEntries.every((entry) => typeof entry.id === "string" && "parentId" in entry));

  // Privacy: the persisted transcript carries the full prompt and tool output.
  const text = readFileSync(file, "utf8");
  assert.match(text, /You are a test assistant\./);
  assert.match(text, /secret/);

  session.dispose();
  const reopened = SessionManager.open(file);
  assert.equal(reopened.getSessionId(), header.id);
  const context = reopened.buildSessionContext();
  assert.deepEqual(
    context.messages.map((message) => message.role),
    ["system", "user", "assistant", "toolResult", "assistant"],
  );
  h.session.dispose();
});

test("custom entries stay out of model context while custom messages enter it", async () => {
  const h = await createHarness();
  const manager = SessionManager.inMemory(h.agentDir);
  manager.appendCustomEntry("biz.state", { count: 7 });
  manager.appendCustomMessageEntry("biz.note", "visible note", true);
  manager.appendMessage({
    role: "user",
    content: [{ type: "text", text: "hi" }],
    timestamp: Date.now(),
  } as Message);

  const entries = manager.getEntries();
  assert.deepEqual(
    entries.map((entry) => entry.type),
    ["custom", "custom_message", "message"],
  );
  const context = manager.buildSessionContext();
  assert.equal(context.messages.length, 2);
  // The custom message stays a `custom` AgentMessage here; convertToLlm() turns it into a user message for the model.
  assert.equal(context.messages[0]?.role, "custom");
  assert.match(JSON.stringify(context.messages[0]?.content), /visible note/);
  assert.ok(!JSON.stringify(context.messages).includes("count"));

  const header = manager.getHeader();
  assert.ok(header);
  const restored = SessionManager.inMemory(h.agentDir, { id: manager.getSessionId() }, [header, ...entries]);
  assert.equal(restored.getEntries().length, 3);
  assert.deepEqual(
    restored.getEntries().map((entry) => entry.type),
    ["custom", "custom_message", "message"],
  );
  h.session.dispose();
});

test("branching moves the leaf and createBranchedSession keeps only the selected path", async () => {
  const h = await createHarness();
  const manager = SessionManager.create(h.agentDir, join(h.agentDir, "sessions"));
  manager.appendMessage({
    role: "user",
    content: [{ type: "text", text: "one" }],
    timestamp: Date.now(),
  } as Message);
  manager.appendMessage(fauxAssistantMessage("two"));
  manager.appendMessage({
    role: "user",
    content: [{ type: "text", text: "three" }],
    timestamp: Date.now(),
  } as Message);
  manager.appendMessage(fauxAssistantMessage("four"));

  const firstUser = manager.getEntries().find((entry) => entry.type === "message" && entry.message.role === "user");
  assert.ok(firstUser);
  manager.branch(firstUser.id);
  manager.appendMessage(fauxAssistantMessage("branched"));

  const branchTexts = manager
    .getBranch()
    .filter((entry) => entry.type === "message")
    .map((entry) => messageText(entry));
  assert.deepEqual(branchTexts, ["one", "branched"]);

  const path = manager.createBranchedSession(manager.getLeafId()!);
  assert.ok(path);
  const repersisted = readFileSync(path, "utf8");
  assert.match(repersisted, /branched/);
  assert.ok(!repersisted.includes("four"));
  h.session.dispose();
});

test("AgentSessionRuntime.dispose() emits session_shutdown for the active session", async () => {
  const shutdowns: string[] = [];
  const factory: ExtensionFactory = (pi) => {
    pi.on("session_shutdown", (event) => {
      shutdowns.push(event.reason);
    });
  };
  const h = await createHarness();
  const runtime = await createRuntime(h, factory);
  await runtime.session.bindExtensions({});
  await runtime.dispose();
  assert.deepEqual(shutdowns, ["quit"]);
  h.session.dispose();
});

/** The mapping a host writes: the three methods that replace the session go to the runtime, the other three to its
 * current session. Each one reads runtime.session when it is called, because a replacement swaps that session. */
function commandActions(runtime: AgentSessionRuntime): ExtensionCommandContextActions {
  return {
    waitForIdle: () => runtime.session.waitForIdle(),
    newSession: (options) => runtime.newSession(options),
    fork: (entryId, options) => runtime.fork(entryId, options),
    navigateTree: (targetId, options) => runtime.session.navigateTree(targetId, options),
    switchSession: (sessionPath, options) => runtime.switchSession(sessionPath, options),
    reload: () => runtime.session.reload(),
  };
}

test("wired to an AgentSessionRuntime, the six command-context methods work after the initial bind and after every replacement", async () => {
  const starts: string[] = [];
  const results: Record<string, unknown> = {};
  let runtime!: AgentSessionRuntime;
  let switchTarget!: string;
  let hold = false;
  let entered!: () => void;
  let release!: () => void;
  const firstUser = () => runtime.session.sessionManager.getEntries().find((entry) => entry.type === "message" && entry.message.role === "user");
  const factory: ExtensionFactory = (pi) => {
    pi.on("session_start", (event) => {
      starts.push(event.reason);
    });
    // While `hold` is set, the next run stays in its before_agent_start handler until released: a run for
    // waitForIdle() to wait for. (The sessions here have no tools.)
    pi.on("before_agent_start", async () => {
      if (!hold) return;
      hold = false;
      entered();
      await new Promise<void>((resolve) => {
        release = resolve;
      });
    });
    const command = (name: string, run: (ctx: ExtensionCommandContext) => Promise<unknown>) =>
      pi.registerCommand(name, {
        description: `Calls ${name} on the command context.`,
        handler: async (_args: string, ctx: ExtensionCommandContext) => {
          // A value of its own, not what the unwired no-op returns: "undefined" and "{ cancelled: false }" are
          // exactly what the session methods return when nothing is wired.
          results[name] = `done: ${JSON.stringify(await run(ctx))}`;
        },
      });
    command("wait", (ctx) => ctx.waitForIdle());
    command("reload", (ctx) => ctx.reload());
    command("new", (ctx) => ctx.newSession());
    command("nav", (ctx) => ctx.navigateTree(firstUser()!.id));
    command("fork", (ctx) => ctx.fork(firstUser()!.id, { position: "at" }));
    command("switch", (ctx) => ctx.switchSession(switchTarget));
  };
  const h = await createHarness();
  // A persisted session for switchSession() to open.
  const seededManager = SessionManager.create(h.agentDir, join(h.agentDir, "sessions"));
  const seeded = await createAgentSession({
    cwd: h.agentDir,
    agentDir: h.agentDir,
    modelRuntime: h.modelRuntime,
    model: h.faux.getModel(),
    resourceLoader: h.resourceLoader,
    tools: [],
    sessionManager: seededManager,
    settingsManager: SettingsManager.inMemory({}, { projectTrusted: false }),
  });
  h.faux.setResponses([fauxAssistantMessage("seed reply")]);
  await seeded.session.prompt("seed");
  const seededId = seeded.session.sessionId;
  switchTarget = seeded.session.sessionFile!;
  seeded.session.dispose();

  // The sequence below ends with newSession() after switchSession() from an in-memory session, which writes the new
  // session into the default agent directory (see the test after this one): keep that directory a temporary one.
  const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
  const globalAgentDir = mkdtempSync(join(tmpdir(), "dg-global-agent-"));
  process.env.PI_CODING_AGENT_DIR = globalAgentDir;
  try {
  runtime = await createRuntime(h, factory);
  runtime.setRebindSession(async (session) => {
    // After every replacement the new session needs the actions too.
    await session.bindExtensions({ mode: "print", commandContextActions: commandActions(runtime) });
  });
  await runtime.session.bindExtensions({ mode: "print", commandContextActions: commandActions(runtime) });

  /** Runs the six commands on whichever session is active, each with an assertion that a no-op could not pass. */
  const exercise = async (round: number) => {
    const label = `round ${round}`;
    h.faux.setResponses([fauxAssistantMessage("held answer"), fauxAssistantMessage("answer")]);
    hold = true;
    entered = () => undefined;
    const enteredOnce = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const running = runtime.session.prompt("hold me");
    await enteredOnce;
    delete results.wait;
    const waiting = runtime.session.prompt("/wait").then(() => undefined);
    await new Promise((resolve) => setTimeout(resolve, 30));
    assert.equal(results.wait, undefined, `${label}: ctx.waitForIdle() is waiting for the run that is being prepared`);
    release();
    await Promise.all([running, waiting]);
    assert.equal(results.wait, "done: undefined", `${label}: the wired waitForIdle() returned once the run was over`);

    await runtime.session.prompt("/reload");
    assert.equal(results.reload, "done: undefined", label);
    assert.equal(starts.at(-1), "reload", `${label}: the wired reload() re-ran the extension factories`);

    await runtime.session.prompt("question");
    const leafBefore = runtime.session.sessionManager.getLeafId();
    assert.notEqual(leafBefore, firstUser()!.id, `${label}: the leaf is on the latest message`);
    const first = firstUser();
    await runtime.session.prompt("/nav");
    // navigateTree() to a user message reports that message's text back; the unwired no-op has no editorText.
    const firstText = first?.type === "message" && first.message.role === "user" ? (first.message.content as Array<{ type: string; text?: string }>).map((block) => (block.type === "text" ? block.text : "")).join("") : "";
    assert.equal(results.nav, `done: ${JSON.stringify({ editorText: firstText, cancelled: false })}`, label);
    // Navigating to a user message puts the leaf on its parent, so that the next prompt takes that message's place.
    const leafAfter = runtime.session.sessionManager.getLeafId();
    assert.notEqual(leafAfter, leafBefore, `${label}: the wired navigateTree() moved the leaf`);
    assert.equal(leafAfter, first?.type === "message" ? first.parentId : undefined, `${label}: to the parent of the selected message`);

    // fork(), newSession() and switchSession() return the same { cancelled: false } an unwired no-op returns. What
    // tells them apart is the side effect: each one replaces the session, and the new one reports why it started.
    const replaced = async (name: string, reason: string) => {
      const before = runtime.session;
      await runtime.session.prompt(`/${name}`);
      assert.equal(results[name], 'done: {"cancelled":false}', `${label}: ${name}`);
      assert.notEqual(runtime.session, before, `${label}: the wired ${name} replaced the session`);
      assert.equal(starts.at(-1), reason, `${label}: ${name}`);
    };
    await replaced("fork", "fork");
    await replaced("new", "new");
    await replaced("switch", "resume");
    assert.equal(runtime.session.sessionId, seededId, `${label}: the wired switchSession() opened the persisted session`);
  };
  // The first round ends on the session that switchSession() opened and setRebindSession() bound; the second round
  // proves that this session, three replacements on, has working actions too.
  await exercise(1);
  await exercise(2);
  await runtime.dispose();
  h.session.dispose();
  } finally {
    if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
    rmSync(globalAgentDir, { recursive: true, force: true });
  }
});

test("after switchSession() from an in-memory session, newSession() writes the new session into the default agent directory", async () => {
  // switchSession() opens the file with the CURRENT session's custom directory, not with the directory the file
  // lives in. An in-memory session has none, so the opened session has none either, and the next newSession()
  // falls back to the global default: ~/.pi/agent on a real machine.
  const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
  const globalAgentDir = mkdtempSync(join(tmpdir(), "dg-global-agent-"));
  process.env.PI_CODING_AGENT_DIR = globalAgentDir;
  try {
    const h = await createHarness();
    // A persisted session with a directory of its own, for switchSession() to open.
    const seededManager = SessionManager.create(h.agentDir, join(h.agentDir, "sessions"));
    const seeded = await createAgentSession({
      cwd: h.agentDir,
      agentDir: h.agentDir,
      modelRuntime: h.modelRuntime,
      model: h.faux.getModel(),
      resourceLoader: h.resourceLoader,
      tools: [],
      sessionManager: seededManager,
      settingsManager: SettingsManager.inMemory({}, { projectTrusted: false }),
    });
    h.faux.setResponses([fauxAssistantMessage("seed reply")]);
    await seeded.session.prompt("seed");
    const seededFile = seeded.session.sessionFile!;
    seeded.session.dispose();

    const runtime = await createRuntime(h); // in-memory, like a server that keeps sessions out of ~/.pi
    await runtime.switchSession(seededFile);
    assert.equal(runtime.session.sessionFile, seededFile, "the persisted session is open");
    assert.equal(runtime.session.sessionManager.getCustomSessionDir(), undefined, "but it did not take the directory its file lives in");
    await runtime.newSession();
    await runtime.session.bindExtensions({ mode: "print" });
    h.faux.setResponses([fauxAssistantMessage("written")]);
    await runtime.session.prompt("write me");

    const file = runtime.session.sessionFile;
    assert.ok(file?.startsWith(join(globalAgentDir, "sessions")), `the new session was written under the default agent dir, not under the file's own dir: ${file}`);
    assert.equal(file?.startsWith(join(h.agentDir, "sessions")), false);
    await runtime.dispose();
    h.session.dispose();
  } finally {
    if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
    rmSync(globalAgentDir, { recursive: true, force: true });
  }
});

test("a later bindExtensions() without commandContextActions keeps the actions of an earlier bind", async () => {
  const calls: string[] = [];
  let rebound = 0;
  const factory: ExtensionFactory = (pi) => {
    pi.registerCommand("replace", {
      description: "Replaces the session from a command context.",
      handler: async (_args, ctx) => {
        await ctx.newSession();
      },
    });
  };
  const h = await createHarness();
  let runtime!: AgentSessionRuntime;
  runtime = await createRuntime(h, factory);
  runtime.setRebindSession(async (session) => {
    rebound += 1;
    await session.bindExtensions({ mode: "print" });
  });
  await runtime.session.bindExtensions({
    mode: "print",
    commandContextActions: {
      ...commandActions(runtime),
      newSession: async (options) => {
        calls.push("newSession");
        return runtime.newSession(options);
      },
    },
  });

  await runtime.session.prompt("/replace");

  assert.deepEqual(calls, ["newSession"], "leaving the field out of a later bind does not withdraw the actions");
  assert.equal(rebound, 1);
  await runtime.dispose();
  h.session.dispose();
});

test("an extension ctx captured before runtime replacement throws stale afterwards", async () => {
  const contexts: ExtensionContext[] = [];
  const factory: ExtensionFactory = (pi) => {
    pi.on("session_start", (_event, ctx) => {
      contexts.push(ctx);
    });
  };
  const h = await createHarness();
  const runtime = await createRuntime(h, factory);
  await runtime.session.bindExtensions({});
  const oldCtx = contexts.at(-1);
  assert.ok(oldCtx);
  await runtime.newSession();
  assert.throws(() => oldCtx.cwd, /stale/);
  await runtime.dispose();
  h.session.dispose();
});

test("runtime.switchSession reopens a persisted transcript and restores its id", async () => {
  const h = await createHarness();
  const sessionDir = join(h.agentDir, "sessions");
  const manager = SessionManager.create(h.agentDir, sessionDir);
  const { session } = await createAgentSession({
    cwd: h.agentDir,
    agentDir: h.agentDir,
    modelRuntime: h.modelRuntime,
    model: h.faux.getModel(),
    resourceLoader: h.resourceLoader,
    tools: [],
    sessionManager: manager,
    settingsManager: SettingsManager.inMemory({}, { projectTrusted: false }),
  });
  h.faux.setResponses([fauxAssistantMessage("seed reply")]);
  await session.prompt("seed");
  const seededId = session.sessionId;
  const path = session.sessionFile!;
  session.dispose();

  const runtime = await createRuntime(h);
  const result = await runtime.switchSession(path);
  assert.equal(result.cancelled, false);
  assert.equal(runtime.session.sessionId, seededId);
  const users = runtime.session.messages.filter((message) => message.role === "user");
  assert.equal(users.length, 1);
  assert.match(JSON.stringify(users[0]?.content), /seed/);
  await runtime.session.bindExtensions({});
  await runtime.dispose();
  h.session.dispose();
});

test("runtime.fork() at a user message returns that text and starts an empty branch", async () => {
  const h = await createHarness();
  const sessionDir = join(h.agentDir, "sessions");
  const manager = SessionManager.create(h.agentDir, sessionDir);
  const { session } = await createAgentSession({
    cwd: h.agentDir,
    agentDir: h.agentDir,
    modelRuntime: h.modelRuntime,
    model: h.faux.getModel(),
    resourceLoader: h.resourceLoader,
    tools: [],
    sessionManager: manager,
    settingsManager: SettingsManager.inMemory({}, { projectTrusted: false }),
  });
  h.faux.setResponses([fauxAssistantMessage("one"), fauxAssistantMessage("two")]);
  await session.prompt("first");
  await session.prompt("second");
  const firstUser = session.sessionManager.getEntries().find((entry) => entry.type === "message" && entry.message.role === "user");
  assert.ok(firstUser);
  const path = session.sessionFile!;
  session.dispose();

  const runtime = await createRuntime(h);
  await runtime.switchSession(path);
  const result = await runtime.fork(firstUser.id, { position: "before" });
  assert.equal(result.selectedText, "first");
  assert.ok(!runtime.session.messages.some((message) => message.role === "user"));
  await runtime.dispose();
  h.session.dispose();
});

test("runtime.newSession() during a run aborts the old run and makes the new session active", async () => {
  const h = await createHarness({ faux: { tokensPerSecond: 2000 } });
  const runtime = await createRuntime(h);
  const oldSession = runtime.session;
  await oldSession.bindExtensions({});
  const settled: boolean[] = [];
  oldSession.subscribe((event) => {
    if (event.type === "agent_settled") settled.push(event.aborted);
  });
  h.faux.setResponses([fauxAssistantMessage("x".repeat(400_000))]);
  const run = oldSession.prompt("go");
  await new Promise((resolve) => setTimeout(resolve, 30));

  const result = await runtime.newSession();
  assert.equal(result.cancelled, false);
  await run;
  assert.equal(settled.at(-1), true);
  assert.notEqual(runtime.session.sessionId, oldSession.sessionId);
  await runtime.dispose();
  h.session.dispose();
});

test("a tool that observes its signal records an aborted result and the agent settles aborted", async () => {
  let entered!: () => void;
  const enteredPromise = new Promise<void>((resolve) => {
    entered = resolve;
  });
  const seen: boolean[] = [];
  const factory: ExtensionFactory = (pi) => {
    pi.registerTool({
      name: "gate",
      label: "Gate",
      description: "Waits for the abort signal.",
      parameters: Type.Object({}),
      execute: async (_id, _params, signal) => {
        entered();
        await new Promise<void>((resolve) => {
          if (signal?.aborted) {
            seen.push(true);
            resolve();
            return;
          }
          signal?.addEventListener("abort", () => {
            seen.push(true);
            resolve();
          });
        });
        throw new Error("aborted by signal");
      },
    });
  };
  const h = await createHarness({ factories: [factory], tools: ["gate"] });
  const settled: boolean[] = [];
  h.session.subscribe((event) => {
    if (event.type === "agent_settled") settled.push(event.aborted);
  });
  h.faux.setResponses([fauxAssistantMessage([fauxToolCall("gate", {})]), fauxAssistantMessage("done")]);
  const run = h.session.prompt("go");
  await enteredPromise;
  await h.session.abort();
  await run;

  assert.deepEqual(seen, [true]);
  const toolResult = h.session.messages.findLast((message) => message.role === "toolResult");
  assert.ok(toolResult && toolResult.role === "toolResult");
  assert.equal(toolResult.isError, true);
  assert.match(JSON.stringify(toolResult.content), /aborted by signal/);
  assert.equal(settled.at(-1), true);
  h.session.dispose();
});

test("queued steering and follow-up messages survive abort until cleared", async () => {
  const h = await createHarness({ faux: { tokensPerSecond: 2000 } });
  const updates: Array<{ steering: string[]; followUp: string[] }> = [];
  h.session.subscribe((event) => {
    if (event.type === "queue_update") {
      updates.push({ steering: [...event.steering], followUp: [...event.followUp] });
    }
  });
  h.faux.setResponses([fauxAssistantMessage("x".repeat(400_000))]);
  const run = h.session.prompt("go");
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal(await h.session.steer("steered"), "queued");
  assert.equal(await h.session.followUp("later"), "queued");
  await h.session.abort();
  await run;

  assert.equal(h.session.pendingMessageCount, 2);
  assert.deepEqual(h.session.getSteeringMessages(), ["steered"]);
  assert.deepEqual(h.session.getFollowUpMessages(), ["later"]);
  const aborted = h.session.messages.findLast((message) => message.role === "assistant");
  assert.equal(aborted?.role === "assistant" ? aborted.stopReason : undefined, "aborted");
  const lastUpdate = updates.at(-1);
  assert.deepEqual(lastUpdate, { steering: ["steered"], followUp: ["later"] });

  const cleared = h.session.clearQueue();
  assert.deepEqual(cleared.steering, ["steered"]);
  assert.deepEqual(cleared.followUp, ["later"]);
  assert.equal(h.session.pendingMessageCount, 0);
  assert.deepEqual(updates.at(-1), { steering: [], followUp: [] });
  h.session.dispose();
});

test("steering is delivered after the current turn's tool calls, before the next request", async () => {
  const gate = createGate("gate");
  const h = await createHarness({ factories: [gate.tool], tools: ["gate"] });
  let capturedUsers: string[] = [];
  h.faux.setResponses([
    fauxAssistantMessage([fauxToolCall("gate", {})]),
    (context) => {
      capturedUsers = context.messages
        .filter((message) => message.role === "user")
        .map((message) => (typeof message.content === "string" ? message.content : message.content.map((part) => (part.type === "text" ? part.text : "")).join("")));
      return fauxAssistantMessage("after steer");
    },
  ]);
  const run = h.session.prompt("go");
  await gate.entered;
  assert.equal(await h.session.steer("steer now"), "queued");
  gate.release();
  await run;
  assert.ok(capturedUsers.some((text) => text.includes("steer now")));
  h.session.dispose();
});

test("follow-up is delivered only when the agent would otherwise stop", async () => {
  const gate = createGate("gate");
  const h = await createHarness({ factories: [gate.tool], tools: ["gate"] });
  h.faux.setResponses([
    fauxAssistantMessage([fauxToolCall("gate", {})]),
    fauxAssistantMessage("after follow-up"),
  ]);
  const run = h.session.prompt("go");
  await gate.entered;
  assert.equal(await h.session.followUp("follow later"), "queued");
  gate.release();
  await run;

  const lastUser = h.session.messages.findLast((message) => message.role === "user");
  assert.ok(lastUser && lastUser.role === "user");
  assert.match(JSON.stringify(lastUser.content), /follow later/);
  assert.equal(h.session.getLastAssistantText(), "after follow-up");
  h.session.dispose();
});

test("session.messages, raw entries, and the model context are different views of one transcript", async () => {
  const h = await createHarness();
  h.faux.setResponses([fauxAssistantMessage("hello")]);
  await h.session.prompt("hi");
  assert.deepEqual(
    h.session.messages.map((message) => message.role),
    ["system", "user", "assistant"],
  );
  assert.deepEqual(
    h.sessionManager.getEntries().flatMap((entry) => (entry.type === "message" ? [entry.message.role] : [])),
    ["system", "user", "assistant"],
  );
  assert.deepEqual(
    h.sessionManager.buildSessionContext().messages.map((message) => message.role),
    ["system", "user", "assistant"],
  );

  // Appending to the manager does not touch the agent's copy until refreshContext().
  h.sessionManager.appendCustomMessageEntry("biz.note", "injected context", true);
  assert.equal(h.session.messages.length, 3);
  assert.equal(h.sessionManager.buildSessionContext().messages.length, 4);
  h.session.refreshContext();
  assert.equal(h.session.messages.length, 4);
  h.session.dispose();
});

test("a tool that returns isError instead of throwing after abort leaves an error tool result as well", async () => {
  let entered!: () => void;
  const enteredPromise = new Promise<void>((resolve) => {
    entered = resolve;
  });
  const factory: ExtensionFactory = (pi) => {
    pi.registerTool({
      name: "gate",
      label: "Gate",
      description: "Waits for the abort signal, then reports the failure as a result.",
      parameters: Type.Object({}),
      execute: async (_id, _params, signal) => {
        entered();
        await new Promise<void>((resolve) => {
          if (signal?.aborted) {
            resolve();
            return;
          }
          signal?.addEventListener("abort", () => resolve());
        });
        return { content: [{ type: "text" as const, text: "aborted, reported as a result" }], details: {}, isError: true };
      },
    });
  };
  const h = await createHarness({ factories: [factory], tools: ["gate"] });
  const settled: boolean[] = [];
  h.session.subscribe((event) => {
    if (event.type === "agent_settled") settled.push(event.aborted);
  });
  h.faux.setResponses([fauxAssistantMessage([fauxToolCall("gate", {})]), fauxAssistantMessage("done")]);
  const run = h.session.prompt("go");
  await enteredPromise;
  await h.session.abort();
  await run;

  const toolResult = h.session.messages.findLast((message) => message.role === "toolResult");
  assert.ok(toolResult && toolResult.role === "toolResult");
  assert.equal(toolResult.isError, true);
  assert.match(JSON.stringify(toolResult.content), /aborted, reported as a result/);
  assert.equal(settled.at(-1), true);
  h.session.dispose();
});
