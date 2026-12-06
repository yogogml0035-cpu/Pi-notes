// Coverage for the A2 citation pass: runtime fork positions, teardown while a tool runs, in-memory cwd
// validation, stale pi/ctx after replacement, handler ordering, noExtensions discovery, and the settings
// write queue.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import {
  type AgentSession,
  type AgentSessionRuntime,
  type CreateAgentSessionRuntimeFactory,
  createAgentSessionFromServices,
  createAgentSessionRuntime,
  createAgentSessionServices,
  DefaultResourceLoader,
  type ExtensionAPI,
  type ExtensionContext,
  type ExtensionFactory,
  SessionManager,
  SettingsManager,
} from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { createHarness, type Harness } from "./kit.ts";

function runtimeFactoryFor(h: Harness, factory?: ExtensionFactory, tools: string[] = []): CreateAgentSessionRuntimeFactory {
  return async ({ cwd, sessionManager, sessionStartEvent }) => {
    const services = await createAgentSessionServices({
      cwd,
      agentDir: h.agentDir,
      modelRuntime: h.modelRuntime,
      settingsManager: SettingsManager.inMemory({}, { projectTrusted: false }),
      resourceLoaderOptions: {
        noExtensions: true,
        noSkills: true,
        noPromptTemplates: true,
        noThemes: true,
        noContextFiles: true,
        systemPromptOverride: () => "You are a test assistant.",
        appendSystemPromptOverride: () => [],
        agentsFilesOverride: () => ({ agentsFiles: [] }),
        ...(factory ? { extensionFactories: [factory] } : {}),
      },
    });
    return {
      ...(await createAgentSessionFromServices({ services, sessionManager, sessionStartEvent, model: h.faux.getModel(), tools })),
      services,
      diagnostics: services.diagnostics,
    };
  };
}

async function createRuntime(h: Harness, factory?: ExtensionFactory, tools: string[] = []): Promise<AgentSessionRuntime> {
  return createAgentSessionRuntime(runtimeFactoryFor(h, factory, tools), {
    cwd: h.agentDir,
    agentDir: h.agentDir,
    sessionManager: SessionManager.inMemory(h.agentDir),
  });
}

test("runtime.fork() with position at stops on the entry and before rejects a non-user entry", async () => {
  const h = await createHarness();
  const runtime = await createRuntime(h);
  await runtime.session.bindExtensions({ mode: "print" });
  h.faux.setResponses([fauxAssistantMessage("answer")]);
  await runtime.session.prompt("question");
  const entries = runtime.session.sessionManager.getEntries();
  const user = entries.find((entry) => entry.type === "message" && entry.message.role === "user");
  const assistant = entries.find((entry) => entry.type === "message" && entry.message.role === "assistant");
  assert.ok(user && assistant);

  await assert.rejects(runtime.fork(assistant.id), /Invalid entry ID for forking/);
  const result = await runtime.fork(user.id, { position: "at" });
  assert.equal(result.cancelled, false);
  assert.equal(result.selectedText, undefined);
  assert.equal(runtime.session.sessionManager.getLeafEntry()?.id, user.id);
  assert.ok(runtime.session.messages.some((message) => message.role === "user"));

  await runtime.dispose();
  h.session.dispose();
});

test("runtime.newSession() during tool execution waits for the run to settle aborted", async () => {
  const h = await createHarness();
  let entered!: () => void;
  const enteredPromise = new Promise<void>((resolve) => {
    entered = resolve;
  });
  const order: string[] = [];
  const gate: ExtensionFactory = (pi) => {
    pi.registerTool({
      name: "gate",
      label: "Gate",
      description: "Waits briefly for the abort signal.",
      parameters: Type.Object({}),
      execute: async (_toolCallId, _params, signal) => {
        entered();
        await new Promise<void>((resolve) => {
          const finish = (): void => {
            setTimeout(() => {
              order.push("tool-finished");
              resolve();
            }, 30);
          };
          if (!signal || signal.aborted) finish();
          else signal.addEventListener("abort", finish);
        });
        throw new Error("aborted by signal");
      },
    });
  };
  const runtime = await createRuntime(h, gate, ["gate"]);
  await runtime.session.bindExtensions({ mode: "print" });
  const old = runtime.session;
  const settled: boolean[] = [];
  old.subscribe((event) => {
    if (event.type === "agent_settled") settled.push(event.aborted);
  });
  h.faux.setResponses([fauxAssistantMessage([fauxToolCall("gate", {})]), fauxAssistantMessage("done")]);

  const run = old.prompt("go");
  await enteredPromise;
  await runtime.newSession({
    withSession: async () => {
      order.push("withSession");
    },
  });
  await run;

  assert.deepEqual(order, ["tool-finished", "withSession"]);
  assert.deepEqual(settled, [true]);
  await runtime.dispose();
  h.session.dispose();
});

test("createAgentSessionRuntime does not validate the cwd of an in-memory session", async () => {
  const h = await createHarness();
  const root = mkdtempSync(join(tmpdir(), "dg-runtime-memory-cwd-"));
  const gone = join(root, "deleted-workspace");
  const runtime = await createAgentSessionRuntime(runtimeFactoryFor(h), {
    cwd: gone,
    agentDir: h.agentDir,
    sessionManager: SessionManager.inMemory(gone),
  });
  try {
    assert.equal(runtime.session.sessionManager.getCwd(), gone);
  } finally {
    await runtime.dispose();
    rmSync(root, { recursive: true, force: true });
    h.session.dispose();
  }
});

test("a captured pi and ctx throw stale after session.reload()", async () => {
  let capturedPi: ExtensionAPI | undefined;
  let capturedCtx: ExtensionContext | undefined;
  const factory: ExtensionFactory = (pi) => {
    pi.on("session_start", (_event, ctx) => {
      capturedPi ??= pi;
      capturedCtx ??= ctx;
    });
  };
  const h = await createHarness({ factories: [factory] });
  assert.ok(capturedPi && capturedCtx);

  await h.session.reload();

  assert.throws(() => capturedPi!.getActiveTools(), /stale/);
  assert.throws(() => capturedCtx!.cwd, /stale/);
  h.session.dispose();
});

test("a captured pi and ctx throw stale after a runtime replacement", async () => {
  let capturedPi: ExtensionAPI | undefined;
  let capturedCtx: ExtensionContext | undefined;
  const factory: ExtensionFactory = (pi) => {
    pi.on("session_start", (_event, ctx) => {
      capturedPi = pi;
      capturedCtx = ctx;
    });
  };
  const h = await createHarness();
  const runtime = await createRuntime(h, factory);
  await runtime.session.bindExtensions({ mode: "print" });
  assert.ok(capturedPi && capturedCtx);

  await runtime.newSession();

  assert.throws(() => capturedPi!.getActiveTools(), /stale/);
  assert.throws(() => capturedCtx!.cwd, /stale/);
  await runtime.dispose();
  h.session.dispose();
});

test("ctx.newSession() is a no-op when the host binds no commandContextActions", async () => {
  let result: { cancelled: boolean } | undefined;
  const factory: ExtensionFactory = (pi) => {
    pi.registerCommand("replace", {
      description: "Try to replace the session without wired command actions.",
      handler: async (_args, ctx) => {
        result = await ctx.newSession();
      },
    });
  };
  const h = await createHarness({ factories: [factory] });
  const before = h.session;

  await h.session.prompt("/replace");

  assert.deepEqual(result, { cancelled: false });
  assert.equal(h.session, before);
  h.session.dispose();
});

test("a captured pi and ctx throw stale after ctx.newSession()", async () => {
  const errors: string[] = [];
  const steps: string[] = [];
  const factory: ExtensionFactory = (pi) => {
    pi.registerCommand("replace", {
      description: "Replace the session from a command context.",
      handler: async (_args, ctx) => {
        steps.push("started");
        const oldPi = pi;
        const oldCtx = ctx;
        await ctx.newSession();
        steps.push("after");
        for (const read of [() => oldPi.getActiveTools(), () => oldCtx.cwd]) {
          try {
            read();
          } catch (error) {
            errors.push(error instanceof Error ? error.message : String(error));
          }
        }
      },
    });
  };
  const h = await createHarness();
  const runtime = await createAgentSessionRuntime(runtimeFactoryFor(h, factory), {
    cwd: h.agentDir,
    agentDir: h.agentDir,
    sessionManager: SessionManager.inMemory(h.agentDir),
  });
  const bind = async (session: AgentSession): Promise<void> => {
    await session.bindExtensions({
      mode: "print",
      commandContextActions: {
        waitForIdle: async () => {},
        newSession: (options) => runtime.newSession(options),
        fork: (entryId, options) => runtime.fork(entryId, options),
        navigateTree: async () => ({ cancelled: false }),
        switchSession: (sessionPath, options) => runtime.switchSession(sessionPath, options),
        reload: () => runtime.session.reload(),
      },
    });
  };
  runtime.setRebindSession(bind);
  await bind(runtime.session);

  await runtime.session.prompt("/replace");

  assert.deepEqual(steps, ["started", "after"]);
  assert.equal(errors.length, 2);
  for (const message of errors) assert.match(message, /stale/);
  await runtime.dispose();
  h.session.dispose();
});

test("a captured pi and ctx throw stale after ctx.fork()", async () => {
  const errors: string[] = [];
  const factory: ExtensionFactory = (pi) => {
    pi.registerCommand("forknow", {
      description: "Fork from a command context.",
      handler: async (args, ctx) => {
        const oldPi = pi;
        const oldCtx = ctx;
        await ctx.fork(args.trim());
        for (const read of [() => oldPi.getActiveTools(), () => oldCtx.cwd]) {
          try {
            read();
          } catch (error) {
            errors.push(error instanceof Error ? error.message : String(error));
          }
        }
      },
    });
  };
  const h = await createHarness();
  const runtime = await createAgentSessionRuntime(runtimeFactoryFor(h, factory), {
    cwd: h.agentDir,
    agentDir: h.agentDir,
    sessionManager: SessionManager.inMemory(h.agentDir),
  });
  const bind = async (session: AgentSession): Promise<void> => {
    await session.bindExtensions({
      mode: "print",
      commandContextActions: {
        waitForIdle: async () => {},
        newSession: (options) => runtime.newSession(options),
        fork: (entryId, options) => runtime.fork(entryId, options),
        navigateTree: async () => ({ cancelled: false }),
        switchSession: (sessionPath, options) => runtime.switchSession(sessionPath, options),
        reload: () => runtime.session.reload(),
      },
    });
  };
  runtime.setRebindSession(bind);
  await bind(runtime.session);
  h.faux.setResponses([fauxAssistantMessage("answer")]);
  await runtime.session.prompt("question");
  const user = runtime.session.sessionManager
    .getEntries()
    .find((entry) => entry.type === "message" && entry.message.role === "user");
  assert.ok(user);

  await runtime.session.prompt(`/forknow ${user.id}`);

  assert.equal(errors.length, 2);
  for (const message of errors) assert.match(message, /stale/);
  await runtime.dispose();
  h.session.dispose();
});

test("a captured pi and ctx throw stale after ctx.switchSession()", async () => {
  const errors: string[] = [];
  const factory: ExtensionFactory = (pi) => {
    pi.registerCommand("switchnow", {
      description: "Switch to another session from a command context.",
      handler: async (args, ctx) => {
        const oldPi = pi;
        const oldCtx = ctx;
        await ctx.switchSession(args.trim());
        for (const read of [() => oldPi.getActiveTools(), () => oldCtx.cwd]) {
          try {
            read();
          } catch (error) {
            errors.push(error instanceof Error ? error.message : String(error));
          }
        }
      },
    });
  };
  const h = await createHarness();
  const runtime = await createAgentSessionRuntime(runtimeFactoryFor(h, factory), {
    cwd: h.agentDir,
    agentDir: h.agentDir,
    sessionManager: SessionManager.inMemory(h.agentDir),
  });
  const bind = async (session: AgentSession): Promise<void> => {
    await session.bindExtensions({
      mode: "print",
      commandContextActions: {
        waitForIdle: async () => {},
        newSession: (options) => runtime.newSession(options),
        fork: (entryId, options) => runtime.fork(entryId, options),
        navigateTree: async () => ({ cancelled: false }),
        switchSession: (sessionPath, options) => runtime.switchSession(sessionPath, options),
        reload: () => runtime.session.reload(),
      },
    });
  };
  runtime.setRebindSession(bind);
  await bind(runtime.session);
  const dir = mkdtempSync(join(tmpdir(), "dg-ctx-switch-"));
  const target = join(dir, "target.jsonl");
  writeFileSync(
    target,
    `${JSON.stringify({ type: "session", version: 3, id: "target", timestamp: new Date().toISOString(), cwd: h.agentDir })}\n`,
  );
  try {
    await runtime.session.prompt(`/switchnow ${target}`);

    assert.equal(errors.length, 2);
    for (const message of errors) assert.match(message, /stale/);
  } finally {
    await runtime.dispose();
    h.session.dispose();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("handlers run in extension load order and in registration order within one extension", async () => {
  const order: string[] = [];
  const first: ExtensionFactory = (pi) => {
    pi.on("agent_start", async () => {
      await new Promise((resolve) => setTimeout(resolve, 15));
      order.push("first");
    });
    pi.on("agent_start", () => {
      order.push("second");
    });
  };
  const second: ExtensionFactory = (pi) => {
    pi.on("agent_start", () => {
      order.push("third");
    });
  };
  const h = await createHarness({ factories: [first, second] });
  h.faux.setResponses([fauxAssistantMessage("ok")]);

  await h.session.prompt("hi");

  assert.deepEqual(order, ["first", "second", "third"]);
  h.session.dispose();
});

test("noExtensions turns off agent-dir and project extension discovery but keeps explicit paths and factories", async () => {
  const root = mkdtempSync(join(tmpdir(), "dg-noextensions-"));
  const cwd = join(root, "project");
  const agentDir = join(root, "agent");
  mkdirSync(join(agentDir, "extensions"), { recursive: true });
  mkdirSync(join(cwd, ".pi", "extensions"), { recursive: true });
  const extensionSource = (name: string): string =>
    `export default function (pi) { pi.registerCommand("${name}", { description: "${name}", handler: async () => {} }); }\n`;
  writeFileSync(join(agentDir, "extensions", "auto.ts"), extensionSource("auto"));
  writeFileSync(join(cwd, ".pi", "extensions", "project.ts"), extensionSource("project"));
  const explicitPath = join(cwd, "explicit.ts");
  writeFileSync(explicitPath, extensionSource("explicit"));
  let inlineRuns = 0;
  const inline: ExtensionFactory = (pi) => {
    inlineRuns += 1;
    pi.registerCommand("inline", { description: "inline", handler: async () => {} });
  };
  const make = (noExtensions: boolean): DefaultResourceLoader => {
    const loader = new DefaultResourceLoader({
      cwd,
      agentDir,
      settingsManager: SettingsManager.inMemory({}, { projectTrusted: true }),
      noExtensions,
      additionalExtensionPaths: [explicitPath],
      extensionFactories: [inline],
      noSkills: true,
      noPromptTemplates: true,
      noThemes: true,
      noContextFiles: true,
    });
    return loader;
  };
  try {
    const baseline = make(false);
    await baseline.reload();
    const baselineCommands = baseline.getExtensions().extensions.flatMap((extension) => [...extension.commands.keys()]);
    assert.deepEqual(baselineCommands.sort(), ["auto", "explicit", "inline", "project"]);

    const off = make(true);
    await off.reload();
    const offCommands = off.getExtensions().extensions.flatMap((extension) => [...extension.commands.keys()]);
    assert.deepEqual(offCommands.sort(), ["explicit", "inline"]);
    assert.equal(inlineRuns, 2);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a file-backed setter changes the in-memory view before the queued write reaches disk", async () => {
  const root = mkdtempSync(join(tmpdir(), "dg-settings-queue-"));
  const cwd = join(root, "project");
  const agentDir = join(root, "agent");
  mkdirSync(cwd, { recursive: true });
  mkdirSync(agentDir, { recursive: true });
  const settingsPath = join(agentDir, "settings.json");
  writeFileSync(settingsPath, JSON.stringify({ defaultModel: "keep", theme: "dark" }));
  try {
    const settings = SettingsManager.create(cwd, agentDir);

    settings.setDefaultModel("changed");
    assert.equal(settings.getDefaultModel(), "changed");
    const before = JSON.parse(readFileSync(settingsPath, "utf8")) as { defaultModel?: string };
    assert.equal(before.defaultModel, "keep");

    await settings.flush();
    const saved = JSON.parse(readFileSync(settingsPath, "utf8")) as { defaultModel?: string; theme?: string };
    assert.equal(saved.defaultModel, "changed");
    assert.equal(saved.theme, "dark");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});