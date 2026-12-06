// Sessions: persistence timing, entry round-trip, event timing, runtime replacement.
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import type { ExtensionFactory } from "@earendil-works/pi-coding-agent";
import {
  type AgentSession,
  type CreateAgentSessionRuntimeFactory,
  createAgentSession,
  createAgentSessionFromServices,
  createAgentSessionRuntime,
  createAgentSessionServices,
  SessionManager,
  SettingsManager,
} from "@earendil-works/pi-coding-agent";
import { createHarness } from "./kit.ts";

test("an in-memory session has no file and keeps its transcript in entries", async () => {
  const h = await createHarness();
  h.faux.setResponses([fauxAssistantMessage("hello")]);
  await h.session.prompt("hi");
  assert.equal(h.session.sessionFile, undefined);
  assert.equal(h.sessionManager.isPersisted(), false);
  const types = h.sessionManager.getEntries().map((entry) => entry.type);
  // The third message entry is the leading system message that carries the prompt sections and tool declarations.
  assert.deepEqual(types, ["model_change", "thinking_level_change", "message", "message", "message"]);
  const roles = h.sessionManager.getEntries().flatMap((entry) => (entry.type === "message" ? [entry.message.role] : []));
  assert.deepEqual(roles, ["system", "user", "assistant"]);
  h.session.dispose();
});

test("a persistent session writes its file at the first user message, even if the run is aborted", async () => {
  const h = await createHarness({ faux: { tokensPerSecond: 2000 } });
  const sessionDir = join(h.agentDir, "sessions");
  const sessionManager = SessionManager.create(h.agentDir, sessionDir);
  const { session } = await createAgentSession({
    cwd: h.agentDir,
    agentDir: h.agentDir,
    modelRuntime: h.modelRuntime,
    model: h.faux.getModel(),
    resourceLoader: h.resourceLoader,
    tools: [],
    sessionManager,
    settingsManager: SettingsManager.inMemory({}, { projectTrusted: false }),
  });
  assert.ok(session.sessionFile);
  assert.equal(existsSync(session.sessionFile), false);
  h.faux.setResponses([fauxAssistantMessage("x".repeat(400_000))]);
  const run = session.prompt("first turn");
  await new Promise((resolve) => setTimeout(resolve, 30));
  await session.abort();
  await run;
  assert.equal(existsSync(session.sessionFile), true);
  assert.match(readFileSync(session.sessionFile!, "utf8"), /"type":"session"/);
  session.dispose();
  h.session.dispose();
});

test("entries round-trip through SessionManager.inMemory(cwd, options, entries)", async () => {
  const h = await createHarness();
  h.faux.setResponses([fauxAssistantMessage("hello there")]);
  await h.session.prompt("hi");
  const header = h.sessionManager.getHeader();
  const entries = h.sessionManager.getEntries();
  const sessionId = h.sessionManager.getSessionId();
  h.session.dispose();

  const restored = SessionManager.inMemory(h.agentDir, { id: sessionId }, [header!, ...entries]);
  assert.equal(restored.getSessionId(), sessionId);
  const context = restored.buildSessionContext();
  assert.deepEqual(
    context.messages.map((message) => message.role),
    ["system", "user", "assistant"],
  );
  h.faux.setResponses([fauxAssistantMessage("still here")]);
  const { session } = await createAgentSession({
    cwd: h.agentDir,
    agentDir: h.agentDir,
    modelRuntime: h.modelRuntime,
    model: h.faux.getModel(),
    resourceLoader: h.resourceLoader,
    tools: [],
    sessionManager: restored,
    settingsManager: SettingsManager.inMemory({}, { projectTrusted: false }),
  });
  await session.prompt("and now?");
  assert.equal(session.messages.filter((message) => message.role === "user").length, 2);
  assert.equal(session.getLastAssistantText(), "still here");
  session.dispose();
});

test("inside an assistant message_end event the session leaf still points at the previous entry", async () => {
  const h = await createHarness();
  const leaves: Array<string | null> = [];
  h.session.subscribe((event) => {
    if (event.type === "message_end" && event.message.role === "assistant") leaves.push(h.sessionManager.getLeafId());
  });
  h.faux.setResponses([fauxAssistantMessage("hello")]);
  await h.session.prompt("hi");
  const assistantEntry = [...h.sessionManager.getBranch()].findLast((entry) => entry.type === "message" && entry.message.role === "assistant");
  assert.equal(leaves.length, 1);
  assert.notEqual(leaves[0], assistantEntry?.id);
  assert.equal(h.sessionManager.getLeafId(), assistantEntry?.id);
  h.session.dispose();
});

test("entry_appended announces extension-written entries but not ordinary messages", async () => {
  const stateful: ExtensionFactory = (pi) => {
    pi.on("agent_start", () => {
      pi.appendEntry("host.note", { reason: "run started" });
    });
  };
  const h = await createHarness({ factories: [stateful] });
  const appended: string[] = [];
  h.session.subscribe((event) => {
    if (event.type === "entry_appended") appended.push(event.entry.type);
  });
  h.faux.setResponses([fauxAssistantMessage("hello")]);
  await h.session.prompt("hi");
  // Only the custom entry is announced; the user and assistant message entries are not.
  assert.deepEqual(appended, ["custom"]);
  assert.deepEqual(
    h.sessionManager.getEntries().flatMap((entry) => (entry.type === "custom" ? [entry.customType] : [])),
    ["host.note"],
  );
  h.session.dispose();
});

test("AgentSessionRuntime replaces the session and requires rebinding subscriptions and extensions", async () => {
  const h = await createHarness();
  const lifecycle: string[] = [];
  const recorder: ExtensionFactory = (pi) => {
    pi.on("session_start", (event) => {
      lifecycle.push(`start:${event.reason}`);
    });
    pi.on("session_shutdown", (event) => {
      lifecycle.push(`shutdown:${event.reason}`);
    });
  };
  const createRuntime: CreateAgentSessionRuntimeFactory = async ({ cwd, sessionManager, sessionStartEvent }) => {
    // Without modelRuntime the services would build a default ModelRuntime, which writes auth.json and
    // models-store.json into the process-wide default agent directory.
    const services = await createAgentSessionServices({
      cwd,
      agentDir: h.agentDir,
      modelRuntime: h.modelRuntime,
      settingsManager: SettingsManager.inMemory({}, { projectTrusted: false }),
      resourceLoaderOptions: { noSkills: true, extensionFactories: [recorder] },
    });
    return {
      ...(await createAgentSessionFromServices({ services, sessionManager, sessionStartEvent, model: h.faux.getModel(), tools: [] })),
      services,
      diagnostics: services.diagnostics,
    };
  };
  const runtime = await createAgentSessionRuntime(createRuntime, {
    cwd: h.agentDir,
    agentDir: h.agentDir,
    sessionManager: SessionManager.inMemory(h.agentDir),
  });
  let session: AgentSession = runtime.session;
  const seen: string[] = [];
  const bind = async (): Promise<void> => {
    session.subscribe((event) => seen.push(event.type));
    await session.bindExtensions({ mode: "print" });
  };
  await bind();
  const firstId = session.sessionId;
  h.faux.setResponses([
    fauxAssistantMessage("on the new session, before rebinding"),
    fauxAssistantMessage("on the new session, after rebinding"),
  ]);
  await runtime.newSession();
  session = runtime.session;
  assert.notEqual(session.sessionId, firstId);
  // Until the host binds again, the new session has neither the extensions nor a subscriber.
  assert.deepEqual(lifecycle, ["start:startup", "shutdown:new"], "the new session has had no session_start yet");
  const seenBefore = seen.length;
  await session.prompt("unseen");
  assert.equal(seen.length, seenBefore, "a subscriber of the replaced session hears nothing from the new one");
  await bind();
  assert.deepEqual(lifecycle, ["start:startup", "shutdown:new", "start:new"], "binding again starts the extensions on the new session");
  await session.prompt("seen");
  assert.ok(seen.length > seenBefore, "a subscriber bound to the new session hears its run");
  await runtime.dispose();
  h.session.dispose();
});
