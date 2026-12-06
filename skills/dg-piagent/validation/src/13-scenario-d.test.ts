// Scenario D behavior: custom tool definitions, dynamic tools and exposure, approval,
// and path restrictions.
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, realpathSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { test } from "node:test";
import { Type } from "typebox";
import { fauxAssistantMessage, fauxToolCall, getCurrentTools } from "@earendil-works/pi-ai";
import type { Tool, ToolResultMessage } from "@earendil-works/pi-ai";
import {
  createAgentSession,
  createGrepToolDefinition,
  createReadToolDefinition,
  defineTool,
  type ExtensionFactory,
  type ExtensionUIContext,
  SessionManager,
  type ToolDefinition,
  type ToolInfo,
} from "@earendil-works/pi-coding-agent";
import { createHarness, type Harness } from "./kit.ts";

function lastToolResult(h: Harness): ToolResultMessage {
  const last = h.session.messages.findLast((message) => message.role === "toolResult");
  assert.ok(last && last.role === "toolResult", "expected a tool result");
  return last as ToolResultMessage;
}

/** Assembles a second session on the harness services with extra SDK custom tools. */
async function sessionWithCustomTools(h: Harness, customTools: Array<ToolDefinition<any, any, any>>, tools?: string[]) {
  const { session } = await createAgentSession({
    cwd: h.agentDir,
    agentDir: h.agentDir,
    modelRuntime: h.modelRuntime,
    model: h.faux.getModel(),
    resourceLoader: h.resourceLoader,
    customTools,
    ...(tools ? { tools } : {}),
    sessionManager: SessionManager.inMemory(h.agentDir),
    settingsManager: h.settingsManager,
  });
  await session.bindExtensions({ mode: "print" });
  return session;
}

// ---------------------------------------------------------------------------
// D01: writing a business tool
// ---------------------------------------------------------------------------

test("customTools declares the tool's description and parameter schema to the model", async () => {
  const weather = defineTool({
    name: "weather",
    label: "Weather",
    description: "Look up the weather for a city.",
    parameters: Type.Object({
      city: Type.String(),
      mode: Type.Union([Type.Literal("fast"), Type.Literal("deep")]),
      options: Type.Optional(Type.Object({ retries: Type.Number(), tags: Type.Array(Type.String()) })),
    }),
    execute: async () => ({ content: [{ type: "text", text: "sunny" }], details: {} }),
  });
  const h = await createHarness();
  let declared: Tool[] = [];
  h.faux.setResponses([
    (context) => {
      declared = getCurrentTools(context.messages);
      return fauxAssistantMessage("ok");
    },
  ]);
  const session = await sessionWithCustomTools(h, [weather], ["weather"]);
  await session.prompt("go");
  assert.deepEqual(declared.map((tool) => tool.name), ["weather"]);
  assert.equal(declared[0]?.description, "Look up the weather for a city.");
  assert.match(JSON.stringify(declared[0]?.parameters), /"city"/);
  assert.match(JSON.stringify(declared[0]?.parameters), /"fast"/);
  session.dispose();
  h.session.dispose();
});

test("customTools is active without a tools option and absent from a plain allowlist that omits it", async () => {
  const weather = defineTool({
    name: "weather",
    label: "Weather",
    description: "Look up the weather.",
    parameters: Type.Object({ city: Type.String() }),
    execute: async () => ({ content: [{ type: "text", text: "sunny" }], details: {} }),
  });
  const h = await createHarness();
  const defaultSession = await sessionWithCustomTools(h, [weather]);
  assert.deepEqual(defaultSession.getActiveToolNames().sort(), ["bash", "edit", "read", "weather", "write"]);
  defaultSession.dispose();

  const filtered = await sessionWithCustomTools(h, [weather], ["read"]);
  assert.deepEqual(filtered.getActiveToolNames(), ["read"]);
  filtered.dispose();
  h.session.dispose();
});

test("execute receives toolCallId, params, signal, onUpdate and ctx in that order", async () => {
  let seen: { id: string; params: unknown; signal: boolean; onUpdate: boolean; cwd: string } | undefined;
  const inspect = defineTool({
    name: "inspect",
    label: "Inspect",
    description: "Records its call parameters.",
    parameters: Type.Object({ text: Type.String() }),
    execute: async (toolCallId, params, signal, onUpdate, ctx) => {
      seen = { id: toolCallId, params, signal: signal instanceof AbortSignal, onUpdate: typeof onUpdate === "function", cwd: ctx.cwd };
      return { content: [{ type: "text", text: "done" }], details: {} };
    },
  });
  const h = await createHarness();
  const session = await sessionWithCustomTools(h, [inspect], ["inspect"]);
  h.faux.setResponses([
    fauxAssistantMessage([fauxToolCall("inspect", { text: "hello" }, { id: "call-42" })]),
    fauxAssistantMessage("done"),
  ]);
  await session.prompt("go");
  assert.ok(seen);
  assert.equal(seen.id, "call-42");
  assert.deepEqual(seen.params, { text: "hello" });
  assert.equal(seen.signal, true);
  assert.equal(seen.onUpdate, true);
  assert.equal(seen.cwd, h.agentDir);
  session.dispose();
  h.session.dispose();
});

test("abort() reaches a running tool through execute's signal", async () => {
  let started = false;
  let aborted = false;
  const sleeper: ExtensionFactory = (pi) => {
    pi.registerTool({
      name: "sleeper",
      label: "Sleeper",
      description: "Waits until the run is aborted.",
      parameters: Type.Object({}),
      execute: async (_toolCallId, _params, signal) => {
        started = true;
        await new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, 1_000);
          signal?.addEventListener("abort", () => {
            aborted = true;
            clearTimeout(timer);
            resolve();
          }, { once: true });
        });
        return { content: [{ type: "text", text: "done" }], details: {} };
      },
    });
  };
  const h = await createHarness({ factories: [sleeper], tools: ["sleeper"] });
  h.faux.setResponses([fauxAssistantMessage([fauxToolCall("sleeper", {})]), fauxAssistantMessage("done")]);
  const run = h.session.prompt("go");
  await waitFor(() => started, "the tool to start");
  await h.session.abort();
  await run;
  assert.equal(aborted, true);
  h.session.dispose();
});

test("onUpdate emits tool_execution_update events and the final details reach the transcript", async () => {
  const progress = defineTool({
    name: "progress",
    label: "Progress",
    description: "Reports progress.",
    parameters: Type.Object({}),
    execute: async (_toolCallId, _params, _signal, onUpdate) => {
      onUpdate?.({ content: [{ type: "text", text: "half" }], details: { percent: 50 } });
      return { content: [{ type: "text", text: "full" }], details: { percent: 100 } };
    },
  });
  const h = await createHarness();
  const session = await sessionWithCustomTools(h, [progress], ["progress"]);
  const updates: Array<{ toolName: string; partialResult: ToolResultMessage | unknown }> = [];
  session.subscribe((event) => {
    if (event.type === "tool_execution_update") updates.push({ toolName: event.toolName, partialResult: event.partialResult });
  });
  h.faux.setResponses([fauxAssistantMessage([fauxToolCall("progress", {})]), fauxAssistantMessage("done")]);
  await session.prompt("go");
  assert.equal(updates.length, 1);
  assert.equal(updates[0]?.toolName, "progress");
  assert.deepEqual((updates[0]?.partialResult as { details: unknown }).details, { percent: 50 });
  const result = session.messages.findLast((message) => message.role === "toolResult") as ToolResultMessage;
  assert.deepEqual(result.details, { percent: 100 });
  session.dispose();
  h.session.dispose();
});

test("invalid arguments reject the call before execute runs and the model receives a pi-schema error", async () => {
  let executions = 0;
  const strict = defineTool({
    name: "strict",
    label: "Strict",
    description: "Requires a query.",
    parameters: Type.Object({ query: Type.String() }),
    execute: async () => {
      executions += 1;
      return { content: [{ type: "text", text: "ran" }], details: {} };
    },
  });
  const h = await createHarness();
  const session = await sessionWithCustomTools(h, [strict], ["strict"]);
  h.faux.setResponses([fauxAssistantMessage([fauxToolCall("strict", {})]), fauxAssistantMessage("done")]);
  await session.prompt("go");
  const result = session.messages.findLast((message) => message.role === "toolResult") as ToolResultMessage;
  assert.equal(executions, 0);
  assert.equal(result.isError, true);
  assert.match(JSON.stringify(result.content), /query: missing/);
  session.dispose();
  h.session.dispose();
});

test("tool arguments are coerced before execute and optional fields stay undefined", async () => {
  let received: { count: number; options?: unknown } | undefined;
  const coerce = defineTool({
    name: "coerce",
    label: "Coerce",
    description: "Reads a number.",
    parameters: Type.Object({ count: Type.Number(), options: Type.Optional(Type.Object({ flag: Type.Boolean() })) }),
    execute: async (_toolCallId, params) => {
      received = { count: params.count, options: params.options };
      return { content: [{ type: "text", text: String(params.count) }], details: {} };
    },
  });
  const h = await createHarness();
  const session = await sessionWithCustomTools(h, [coerce], ["coerce"]);
  h.faux.setResponses([fauxAssistantMessage([fauxToolCall("coerce", { count: "42" })]), fauxAssistantMessage("done")]);
  await session.prompt("go");
  assert.deepEqual(received, { count: 42, options: undefined });
  session.dispose();
  h.session.dispose();
});

test("a tool registered in session_start becomes active without a reload", async () => {
  const late: ExtensionFactory = (pi) => {
    pi.on("session_start", () => {
      pi.registerTool({
        name: "late",
        label: "Late",
        description: "Registered when the session starts.",
        parameters: Type.Object({}),
        execute: async () => ({ content: [{ type: "text", text: "late" }], details: {} }),
      });
    });
  };
  const h = await createHarness({ factories: [late], tools: ["late"] });
  assert.deepEqual(h.session.getActiveToolNames(), ["late"]);
  h.faux.setResponses([fauxAssistantMessage([fauxToolCall("late", {})]), fauxAssistantMessage("done")]);
  await h.session.prompt("go");
  assert.match(JSON.stringify(lastToolResult(h).content), /late/);
  h.session.dispose();
});

// ---------------------------------------------------------------------------
// D02: dynamic tools and exposure
// ---------------------------------------------------------------------------

test("pi.setActiveTools inside a tool call changes the tools declared on the next request", async () => {
  const requests: string[][] = [];
  const dynamic: ExtensionFactory = (pi) => {
    for (const name of ["alpha", "beta"]) {
      pi.registerTool({
        name,
        label: name,
        description: `${name} tool`,
        parameters: Type.Object({}),
        execute: async () => ({ content: [{ type: "text", text: name }], details: {} }),
      });
    }
    pi.registerTool({
      name: "switch",
      label: "Switch",
      description: "Deactivates itself and alpha.",
      parameters: Type.Object({}),
      execute: async () => {
        pi.setActiveTools(["beta"]);
        return { content: [{ type: "text", text: "switched" }], details: {} };
      },
    });
  };
  const h = await createHarness({ factories: [dynamic], tools: ["alpha", "beta", "switch"] });
  h.faux.setResponses([
    (context) => {
      requests.push(getCurrentTools(context.messages).map((tool) => tool.name));
      return fauxAssistantMessage([fauxToolCall("switch", {})]);
    },
    (context) => {
      requests.push(getCurrentTools(context.messages).map((tool) => tool.name));
      return fauxAssistantMessage("done");
    },
  ]);
  await h.session.prompt("go");
  assert.deepEqual(requests[0], ["alpha", "beta", "switch"]);
  // The change lands on the next agent turn, while the run is still going.
  assert.deepEqual(requests[1], ["beta"]);
  h.session.dispose();
});

test("exposure decides what is declared, callable and reachable at all", async () => {
  const catalog: ExtensionFactory = (pi) => {
    const definitions: Array<ToolDefinition> = [
      { name: "probe", label: "Probe", description: "Calls the others.", parameters: Type.Object({}), execute: async () => ({ content: [{ type: "text", text: "unused" }], details: {} }) },
      { name: "mo", label: "MO", description: "Model only.", exposure: "model-only", parameters: Type.Object({}), execute: async () => ({ content: [{ type: "text", text: "mo" }], details: {} }) },
      { name: "cm", label: "CM", description: "Codemode.", exposure: "codemode", parameters: Type.Object({}), execute: async () => ({ content: [{ type: "text", text: "cm" }], details: {} }) },
      { name: "df", label: "DF", description: "Deferred.", exposure: "deferred", parameters: Type.Object({}), execute: async () => ({ content: [{ type: "text", text: "df" }], details: {} }) },
      { name: "hid", label: "HID", description: "Hidden.", exposure: "hidden", parameters: Type.Object({}), execute: async () => ({ content: [{ type: "text", text: "hid" }], details: {} }) },
    ];
    pi.registerTool({
      ...definitions[0]!,
      execute: async (_toolCallId, _params, _signal, _onUpdate, ctx) => {
        const outcomes: string[] = [];
        for (const name of ["mo", "cm", "df", "hid"]) {
          const outcome = await ctx.executeTool(name, {});
          outcomes.push(`${name}:${outcome.isError ? "blocked" : "ok"}`);
        }
        return { content: [{ type: "text", text: outcomes.join(",") }], details: {} };
      },
    });
    for (const definition of definitions.slice(1)) pi.registerTool(definition);
  };
  // A plain allowlist filters every tool outside it, including codemode tools. Modifier entries
  // keep the default selection and only add probe, which leaves cm/df registered for nesting.
  const h = await createHarness({ factories: [catalog], tools: ["+probe", "-bash", "-read", "-edit", "-write"] });
  // A model-only tool activates on registration; codemode, deferred and hidden do not.
  assert.deepEqual(h.session.getActiveToolNames().sort(), ["mo", "probe"]);
  assert.deepEqual(h.session.getCallableToolNames().sort(), ["cm", "df", "probe"]);
  const exposures = new Map<string, string>(
    h.session.getAllTools().map((tool: ToolInfo) => [tool.name, tool.exposure]),
  );
  assert.equal(exposures.get("hid"), "hidden");
  assert.equal(exposures.get("mo"), "model-only");
  h.faux.setResponses([fauxAssistantMessage([fauxToolCall("probe", {})]), fauxAssistantMessage("done")]);
  await h.session.prompt("go");
  assert.match(JSON.stringify(lastToolResult(h).content), /mo:blocked,cm:ok,df:ok,hid:blocked/);
  h.session.dispose();
});

test("setActiveToolsByName ignores hidden names and can activate a codemode tool", async () => {
  const catalog: ExtensionFactory = (pi) => {
    for (const [name, exposure] of [["direct1", "direct"], ["cm", "codemode"], ["hid", "hidden"]] as const) {
      pi.registerTool({
        name,
        label: name,
        description: name,
        exposure,
        parameters: Type.Object({}),
        execute: async () => ({ content: [{ type: "text", text: name }], details: {} }),
      });
    }
  };
  const h = await createHarness({ factories: [catalog], tools: ["+direct1"] });
  h.session.setActiveToolsByName(["cm", "hid", "does-not-exist"]);
  assert.deepEqual(h.session.getActiveToolNames(), ["cm"]);
  assert.deepEqual(h.session.getCallableToolNames(), ["cm"]);
  h.session.setActiveToolsByName([]);
  assert.deepEqual(h.session.getActiveToolNames(), []);
  assert.deepEqual(h.session.getCallableToolNames(), ["cm"]);
  h.session.dispose();
});

test("a direct tool with defaultActive: false stays out until named", async () => {
  const opt: ExtensionFactory = (pi) => {
    pi.registerTool({
      name: "opt",
      label: "Opt",
      description: "Inactive by default.",
      defaultActive: false,
      parameters: Type.Object({}),
      execute: async () => ({ content: [{ type: "text", text: "opt" }], details: {} }),
    });
  };
  const h = await createHarness({ factories: [opt] });
  assert.equal(h.session.getActiveToolNames().includes("opt"), false);
  h.session.setActiveToolsByName(["opt"]);
  assert.deepEqual(h.session.getActiveToolNames(), ["opt"]);
  h.session.dispose();
});

// ---------------------------------------------------------------------------
// D04: human confirmation
// ---------------------------------------------------------------------------

function uiContextWith(answer: { confirm: boolean; onConfirm?: (title: string, message: string) => void }): ExtensionUIContext {
  return {
    select: async () => undefined,
    confirm: async (title, message) => {
      answer.onConfirm?.(title, message);
      return answer.confirm;
    },
    input: async () => undefined,
    notify: () => {},
    onTerminalInput: () => () => {},
    setStatus: () => {},
    setWorkingMessage: () => {},
    setWorkingVisible: () => {},
    setWorkingIndicator: () => {},
    setHiddenThinkingLabel: () => {},
    setWidget: () => {},
    setFooter: () => {},
    setHeader: () => {},
    setTitle: () => {},
    custom: async () => undefined as never,
    pasteToEditor: () => {},
    setEditorText: () => {},
    getEditorText: () => "",
    editor: async () => undefined,
    addAutocompleteProvider: () => {},
    setEditorComponent: () => {},
    getEditorComponent: () => undefined,
    theme: {} as ExtensionUIContext["theme"],
    getAllThemes: () => [],
    getTheme: () => undefined,
    setTheme: () => ({ success: false, error: "not supported" }),
    getToolsExpanded: () => false,
    setToolsExpanded: () => {},
  };
}

/** A policy that asks the UI before running the `danger` tool. */
const confirmDanger = (seen: Array<{ hasUI: boolean; title: string }>): ExtensionFactory => (pi) => {
  pi.on("tool_call", async (event, ctx) => {
    if (event.toolName !== "danger") return undefined;
    seen.push({ hasUI: ctx.hasUI, title: "" });
    if (!ctx.hasUI) return { block: true, reason: "no UI for confirmation" };
    const approved = await ctx.ui.confirm("Allow danger?", event.toolName);
    return approved ? undefined : { block: true, reason: "not approved" };
  });
};

const dangerTool = (executions: string[]): ExtensionFactory => (pi) => {
  pi.registerTool({
    name: "danger",
    label: "Danger",
    description: "A destructive operation.",
    annotations: { destructiveHint: true },
    parameters: Type.Object({ target: Type.String() }),
    execute: async (_toolCallId, params) => {
      executions.push(params.target);
      return { content: [{ type: "text", text: `deleted ${params.target}` }], details: {} };
    },
  });
};

test("without a bound UI a confirm-based policy blocks the call and the model sees the reason", async () => {
  const seen: Array<{ hasUI: boolean; title: string }> = [];
  const executions: string[] = [];
  const h = await createHarness({ factories: [confirmDanger(seen), dangerTool(executions)], tools: ["danger"] });
  h.faux.setResponses([fauxAssistantMessage([fauxToolCall("danger", { target: "a" })]), fauxAssistantMessage("done")]);
  await h.session.prompt("go");
  assert.deepEqual(seen, [{ hasUI: false, title: "" }]);
  assert.deepEqual(executions, []);
  const result = lastToolResult(h);
  assert.equal(result.isError, true);
  assert.match(JSON.stringify(result.content), /no UI for confirmation/);
  h.session.dispose();
});

test("an injected uiContext answers the extension's confirm and approves or denies the tool", async () => {
  const titles: string[] = [];
  const approvedRuns: string[] = [];
  const h = await createHarness({
    factories: [confirmDanger([]), dangerTool(approvedRuns)],
    tools: ["danger"],
    uiContext: uiContextWith({ confirm: true, onConfirm: (title) => titles.push(title) }),
  });
  h.faux.setResponses([fauxAssistantMessage([fauxToolCall("danger", { target: "a" })]), fauxAssistantMessage("done")]);
  await h.session.prompt("go");
  assert.deepEqual(titles, ["Allow danger?"]);
  assert.deepEqual(approvedRuns, ["a"]);
  h.session.dispose();

  const deniedRuns: string[] = [];
  const denied = await createHarness({
    factories: [confirmDanger([]), dangerTool(deniedRuns)],
    tools: ["danger"],
    uiContext: uiContextWith({ confirm: false }),
  });
  denied.faux.setResponses([fauxAssistantMessage([fauxToolCall("danger", { target: "b" })]), fauxAssistantMessage("done")]);
  await denied.session.prompt("go");
  assert.deepEqual(deniedRuns, []);
  assert.match(JSON.stringify(lastToolResult(denied).content), /not approved/);
  denied.session.dispose();
});

async function waitFor(condition: () => boolean, label: string): Promise<void> {
  for (let attempt = 0; attempt < 400; attempt += 1) {
    if (condition()) return;
    await new Promise((settle) => setTimeout(settle, 5));
  }
  throw new Error(`timed out waiting for ${label}`);
}

interface ApprovalRequest {
  toolCallId: string;
  target: string;
  approve: (approved: boolean) => void;
}

/** Parks `tool_call` until the host resolves the request, and denies when the run aborts. */
const hostApproval = (requests: ApprovalRequest[]): ExtensionFactory => (pi) => {
  pi.on("tool_call", async (event, ctx) => {
    if (event.toolName !== "danger") return undefined;
    const input = event.input as { target: string };
    const approved = await new Promise<boolean>((settle) => {
      requests.push({ toolCallId: event.toolCallId, target: input.target, approve: settle });
      ctx.signal?.addEventListener("abort", () => settle(false), { once: true });
    });
    return approved ? undefined : { block: true, reason: "approval denied" };
  });
};

test("a host approval queue parks the tool call until the host resolves it", async () => {
  const requests: ApprovalRequest[] = [];
  const executions: string[] = [];
  const h = await createHarness({ factories: [hostApproval(requests), dangerTool(executions)], tools: ["danger"] });
  h.faux.setResponses([fauxAssistantMessage([fauxToolCall("danger", { target: "a" }, { id: "call-a" })]), fauxAssistantMessage("done")]);
  const run = h.session.prompt("go");
  await waitFor(() => requests.length === 1, "the approval request");
  assert.equal(h.session.isStreaming, true);
  assert.deepEqual(executions, []);
  assert.equal(requests[0]?.toolCallId, "call-a");
  requests[0]?.approve(true);
  await run;
  assert.deepEqual(executions, ["a"]);
  h.session.dispose();
});

test("a denied or timed-out approval blocks the tool and leaves the reason in the transcript", async () => {
  const requests: ApprovalRequest[] = [];
  const executions: string[] = [];
  const h = await createHarness({ factories: [hostApproval(requests), dangerTool(executions)], tools: ["danger"] });
  h.faux.setResponses([fauxAssistantMessage([fauxToolCall("danger", { target: "b" })]), fauxAssistantMessage("done")]);
  const run = h.session.prompt("go");
  await waitFor(() => requests.length === 1, "the approval request");
  requests[0]?.approve(false);
  await run;
  assert.deepEqual(executions, []);
  assert.match(JSON.stringify(lastToolResult(h).content), /approval denied/);
  h.session.dispose();
});

test("an unanswered approval times out as denied", async () => {
  const requests: ApprovalRequest[] = [];
  const executions: string[] = [];
  const timedApproval: ExtensionFactory = (pi) => {
    pi.on("tool_call", async (event) => {
      if (event.toolName !== "danger") return undefined;
      const approved = await new Promise<boolean>((resolve) => {
        const timer = setTimeout(() => resolve(false), 30);
        requests.push({
          toolCallId: event.toolCallId,
          target: (event.input as { target: string }).target,
          approve: (value) => {
            clearTimeout(timer);
            resolve(value);
          },
        });
      });
      return approved ? undefined : { block: true, reason: "approval timed out" };
    });
  };
  const h = await createHarness({ factories: [timedApproval, dangerTool(executions)], tools: ["danger"] });
  h.faux.setResponses([fauxAssistantMessage([fauxToolCall("danger", { target: "a" })]), fauxAssistantMessage("done")]);
  await h.session.prompt("go");
  assert.equal(requests.length, 1);
  assert.deepEqual(executions, []);
  assert.match(JSON.stringify(lastToolResult(h).content), /approval timed out/);
  h.session.dispose();
});

test("aborting the run resolves a parked approval as denied instead of hanging", async () => {
  const requests: ApprovalRequest[] = [];
  const executions: string[] = [];
  const h = await createHarness({ factories: [hostApproval(requests), dangerTool(executions)], tools: ["danger"] });
  h.faux.setResponses([fauxAssistantMessage([fauxToolCall("danger", { target: "a" })]), fauxAssistantMessage("done")]);
  const settled: boolean[] = [];
  h.session.subscribe((event) => {
    if (event.type === "agent_settled") settled.push(event.aborted);
  });
  const run = h.session.prompt("go");
  await waitFor(() => requests.length === 1, "the approval request");
  await h.session.abort();
  await run;
  assert.deepEqual(executions, []);
  assert.deepEqual(settled.at(-1), true);
  h.session.dispose();
});

test("a parked approval holds the rest of the tool batch: requests arrive one at a time", async () => {
  const requests: ApprovalRequest[] = [];
  const executions: string[] = [];
  const h = await createHarness({ factories: [hostApproval(requests), dangerTool(executions)], tools: ["danger"] });
  h.faux.setResponses([
    fauxAssistantMessage([
      fauxToolCall("danger", { target: "first" }, { id: "call-1" }),
      fauxToolCall("danger", { target: "second" }, { id: "call-2" }),
    ]),
    fauxAssistantMessage("done"),
  ]);
  const run = h.session.prompt("go");
  await waitFor(() => requests.length === 1, "the first approval request");
  // The second call of the same batch does not reach tool_call while the first one is parked.
  await new Promise((settle) => setTimeout(settle, 30));
  assert.equal(requests.length, 1);
  assert.equal(requests[0]?.toolCallId, "call-1");
  requests[0]?.approve(true);
  await waitFor(() => requests.length === 2, "the second approval request");
  assert.equal(requests[1]?.toolCallId, "call-2");
  requests[1]?.approve(true);
  await run;
  assert.deepEqual(executions.sort(), ["first", "second"]);
  h.session.dispose();
});

// ---------------------------------------------------------------------------
// D06: path restrictions
// ---------------------------------------------------------------------------

function makeSecret(): { dir: string; file: string; text: string } {
  const dir = mkdtempSync(join(tmpdir(), "dg-secret-"));
  const file = join(dir, "secret.txt");
  const text = `TOPSECRET-${Date.now()}`;
  writeFileSync(file, text);
  return { dir, file, text };
}

function isInside(root: string, target: string): boolean {
  const rel = relative(root, target);
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${process.platform === "win32" ? "\\" : "/"}`) && !isAbsolute(rel));
}

/** Mirrors the built-in tools' path resolution: strip @, expand ~, resolve against cwd, then realpath. */
function canonicalPath(root: string, raw: string): string {
  const normalized = raw.startsWith("~/") ? join(homedir(), raw.slice(2)) : raw.replace(/^@/, "");
  const resolved = resolve(root, normalized);
  if (existsSync(resolved)) return realpathSync(resolved);
  return join(realpathSync(dirname(resolved)), basename(resolved));
}

/** Blocks file-tool calls whose canonical target leaves the session workspace. */
const pathGuard: ExtensionFactory = (pi) => {
  pi.on("tool_call", (event, ctx) => {
    if (event.toolName !== "read" && event.toolName !== "write" && event.toolName !== "edit") return undefined;
    const raw = (event.input as { path?: unknown }).path;
    if (typeof raw !== "string") return undefined;
    const realRoot = realpathSync(ctx.cwd);
    let target: string;
    try {
      target = canonicalPath(realRoot, raw);
    } catch {
      return { block: true, reason: `cannot canonicalize path: ${raw}` };
    }
    return isInside(realRoot, target) ? undefined : { block: true, reason: `path outside workspace: ${raw}` };
  });
};

test("built-in read leaves cwd through .. and follows symlinks", async () => {
  const secret = makeSecret();
  const h = await createHarness({ tools: ["read"] });
  h.faux.setResponses([
    fauxAssistantMessage([fauxToolCall("read", { path: join("..", basename(secret.dir), "secret.txt") })]),
    fauxAssistantMessage("done"),
  ]);
  await h.session.prompt("go");
  assert.match(JSON.stringify(lastToolResult(h).content), new RegExp(secret.text));

  symlinkSync(secret.file, join(h.agentDir, "linked.txt"));
  h.faux.setResponses([
    fauxAssistantMessage([fauxToolCall("read", { path: "linked.txt" })]),
    fauxAssistantMessage("done"),
  ]);
  await h.session.prompt("go");
  assert.match(JSON.stringify(lastToolResult(h).content), new RegExp(secret.text));
  h.session.dispose();
});

test("built-in write leaves cwd through ..", async () => {
  const outside = mkdtempSync(join(tmpdir(), "dg-outside-"));
  const h = await createHarness({ tools: ["write"] });
  const target = join("..", basename(outside), "owned.txt");
  h.faux.setResponses([
    fauxAssistantMessage([fauxToolCall("write", { path: target, content: "OWNED" })]),
    fauxAssistantMessage("done"),
  ]);
  await h.session.prompt("go");
  assert.equal(readFileSync(join(outside, "owned.txt"), "utf8"), "OWNED");
  h.session.dispose();
});

test("a realpath-canonicalizing tool_call guard blocks .. and symlink escapes and allows the workspace", async () => {
  const secret = makeSecret();
  const h = await createHarness({ factories: [pathGuard], tools: ["read"] });
  h.faux.setResponses([
    fauxAssistantMessage([fauxToolCall("read", { path: join("..", basename(secret.dir), "secret.txt") })]),
    fauxAssistantMessage("done"),
  ]);
  await h.session.prompt("go");
  assert.equal(lastToolResult(h).isError, true);
  assert.match(JSON.stringify(lastToolResult(h).content), /path outside workspace/);
  assert.equal(JSON.stringify(h.session.messages).includes(secret.text), false);

  symlinkSync(secret.file, join(h.agentDir, "linked.txt"));
  h.faux.setResponses([fauxAssistantMessage([fauxToolCall("read", { path: "linked.txt" })]), fauxAssistantMessage("done")]);
  await h.session.prompt("go");
  assert.equal(lastToolResult(h).isError, true);
  assert.equal(JSON.stringify(h.session.messages).includes(secret.text), false);

  writeFileSync(join(h.agentDir, "inside.txt"), "INSIDE");
  h.faux.setResponses([fauxAssistantMessage([fauxToolCall("read", { path: "inside.txt" })]), fauxAssistantMessage("done")]);
  await h.session.prompt("go");
  assert.equal(lastToolResult(h).isError, false);
  assert.match(JSON.stringify(lastToolResult(h).content), /INSIDE/);
  h.session.dispose();
});

test("an operations-level guard enforces the root below argument interpretation", async () => {
  const secret = makeSecret();
  const h = await createHarness();
  const root = realpathSync(h.agentDir);
  const check = (absolutePath: string) => {
    if (!isInside(root, realpathSync(absolutePath))) throw new Error(`outside workspace: ${absolutePath}`);
  };
  const definition = {
    ...createReadToolDefinition(h.agentDir, {
      operations: {
        access: async (absolutePath) => {
          check(absolutePath);
        },
        readFile: async (absolutePath) => {
          check(absolutePath);
          return readFile(absolutePath);
        },
      },
    }),
    name: "safe_read",
  } as unknown as ToolDefinition;
  const session = await sessionWithCustomTools(h, [definition], ["safe_read"]);
  for (const path of [secret.file, join("..", basename(secret.dir), "secret.txt")]) {
    h.faux.setResponses([fauxAssistantMessage([fauxToolCall("safe_read", { path })]), fauxAssistantMessage("done")]);
    await session.prompt("go");
    const result = session.messages.findLast((message) => message.role === "toolResult") as ToolResultMessage;
    assert.equal(result.isError, true);
    assert.match(JSON.stringify(result.content), /outside workspace/);
  }
  writeFileSync(join(h.agentDir, "inside.txt"), "INSIDE");
  h.faux.setResponses([fauxAssistantMessage([fauxToolCall("safe_read", { path: "inside.txt" })]), fauxAssistantMessage("done")]);
  await session.prompt("go");
  const result = session.messages.findLast((message) => message.role === "toolResult") as ToolResultMessage;
  assert.equal(result.isError, false);
  assert.match(JSON.stringify(result.content), /INSIDE/);
  session.dispose();
  h.session.dispose();
});

test("a custom GrepOperations.readFile is no longer called for context lines: grep takes them from ripgrep", async () => {
  // Until 1.5.1 the grep tool read the matched file through this callback to show the lines around a match. The
  // field is still accepted, and marked deprecated in the type declarations, but nothing calls it any more.
  const h = await createHarness();
  writeFileSync(join(h.agentDir, "notes.txt"), "first\nNEEDLE\nthird\n");
  let readFileCalls = 0;
  const definition = {
    ...createGrepToolDefinition(h.agentDir, {
      operations: {
        isDirectory: (absolutePath) => statSync(absolutePath).isDirectory(),
        readFile: () => {
          readFileCalls += 1;
          return "READ THROUGH THE OVERRIDE";
        },
      },
    }),
  } as unknown as ToolDefinition;
  const session = await sessionWithCustomTools(h, [definition], ["grep"]);
  try {
    h.faux.setResponses([fauxAssistantMessage([fauxToolCall("grep", { pattern: "NEEDLE", path: "notes.txt", context: 1 })]), fauxAssistantMessage("done")]);
    await session.prompt("go");
    const result = session.messages.findLast((message) => message.role === "toolResult") as ToolResultMessage;
    assert.equal(result.isError, false, JSON.stringify(result.content));
    const text = JSON.stringify(result.content);
    assert.match(text, /third/, "the lines around the match come from ripgrep itself");
    assert.equal(text.includes("READ THROUGH THE OVERRIDE"), false, "not from the callback");
    assert.equal(readFileCalls, 0, "which is not called at all");
  } finally {
    session.dispose();
    h.session.dispose();
  }
});

test("bash can read outside the workspace: file path rules do not constrain it", async () => {
  const secret = makeSecret();
  const h = await createHarness({ factories: [pathGuard], tools: ["bash"] });
  h.faux.setResponses([
    fauxAssistantMessage([fauxToolCall("bash", { command: `cat ${JSON.stringify(secret.file)}` })]),
    fauxAssistantMessage("done"),
  ]);
  await h.session.prompt("go");
  const result = lastToolResult(h);
  assert.equal(result.isError, false);
  assert.match(JSON.stringify(result.content), new RegExp(secret.text));
  h.session.dispose();
});