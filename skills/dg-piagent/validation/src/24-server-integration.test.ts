// Server integration patterns from server-kit.ts: isolated sessions that share one ModelRuntime, and runOnce around prompt().
import assert from "node:assert/strict";
import { existsSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fauxAssistantMessage, type FauxResponseFactory, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai";
import { type ExtensionFactory, ModelRuntime } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { createIsolatedSession, runOnce } from "./server-kit.ts";

// User content reaches the provider as an array of text blocks, never as a bare string.
function userText(context: { messages: ReadonlyArray<{ role: string; content: unknown }> }): string {
  const last = context.messages.findLast((message) => message.role === "user");
  const blocks = last?.content;
  if (!Array.isArray(blocks)) return "";
  return blocks
    .filter((block): block is { type: "text"; text: string } => typeof block === "object" && block !== null && block.type === "text")
    .map((block) => block.text)
    .join("");
}

const echo: FauxResponseFactory = (context) => fauxAssistantMessage(`reply to: ${userText(context)}`);

/** Rejects with `message` when `promise` has not settled after `ms`. The timer is cleared once the race is over. */
async function within<T>(promise: Promise<T>, ms: number, message: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([promise, new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => reject(new Error(message)), ms);
    })]);
  } finally {
    clearTimeout(timer);
  }
}

test("two isolated sessions can run concurrently on one shared ModelRuntime without seeing each other", async () => {
  const modelRuntime = await ModelRuntime.create({ authPath: join(mkdtempSync(join(tmpdir(), "pi-runtime-")), "auth.json"), modelsPath: null });
  const faux = fauxProvider();
  modelRuntime.registerNativeProvider(faux.provider);
  faux.setResponses([() => fauxAssistantMessage([fauxToolCall("wait", {})]), () => fauxAssistantMessage([fauxToolCall("wait", {})]), echo, echo]);
  // Both sessions park inside this tool until the second one has arrived, which proves the two runs overlap.
  const arrived: string[] = [];
  let bothArrived!: () => void;
  const gate = new Promise<void>((resolve) => {
    bothArrived = resolve;
  });
  const waiting = (name: string): ExtensionFactory => (pi) => {
    pi.registerTool({
      name: "wait",
      label: "Wait",
      description: "Returns once both sessions have called it.",
      parameters: Type.Object({}),
      execute: async () => {
        arrived.push(name);
        if (arrived.length === 2) bothArrived();
        await gate;
        return { content: [{ type: "text", text: `${name} was here` }], details: {} };
      },
    });
  };

  const first = await createIsolatedSession(modelRuntime, faux.getModel(), [waiting("alpha")], ["wait"]);
  const second = await createIsolatedSession(modelRuntime, faux.getModel(), [waiting("beta")], ["wait"]);
  assert.notEqual(first.agentDir, second.agentDir);

  const runs = [first.session.prompt("alpha"), second.session.prompt("beta")];
  await within(gate, 5_000, "the two runs never overlapped");

  assert.deepEqual([...arrived].sort(), ["alpha", "beta"]);
  await Promise.all(runs);
  assert.equal(first.session.getLastAssistantText(), "reply to: alpha");
  assert.equal(second.session.getLastAssistantText(), "reply to: beta");
  assert.ok(!JSON.stringify(first.session.messages).includes("beta"), "the first session never saw the second session's prompt");
  assert.ok(!JSON.stringify(second.session.messages).includes("alpha"), "the second session never saw the first session's prompt");
  assert.ok(!JSON.stringify(second.session.messages).includes("alpha was here"), "the tool result of the first session did not leak into the second");
  assert.ok(!JSON.stringify(first.session.messages).includes("beta was here"), "the tool result of the second session did not leak into the first");

  await first.dispose();
  await second.dispose();
  assert.equal(existsSync(first.agentDir), false);
  assert.equal(existsSync(second.agentDir), false);
});

test("dispose() tells extensions the session is over before tearing the session down", async () => {
  const modelRuntime = await ModelRuntime.create({ authPath: join(mkdtempSync(join(tmpdir(), "pi-runtime-")), "auth.json"), modelsPath: null });
  const faux = fauxProvider();
  modelRuntime.registerNativeProvider(faux.provider);

  const reasons: string[] = [];
  let seenFromHandler: string[] = [];
  const lifecycle: ExtensionFactory = (pi) => {
    pi.on("session_start", () => {
      reasons.push("start");
    });
    pi.on("session_shutdown", (event, ctx) => {
      reasons.push(`shutdown:${event.reason}`);
      // Both only work while the session is alive and its directory still exists: a shutdown emitted after
      // dispose() would throw on ctx and find no directory.
      seenFromHandler.push(`cwd:${ctx.cwd}`, `dir:${existsSync(ctx.cwd)}`, `hasUI:${ctx.hasUI}`);
    });
  };
  const isolated = await createIsolatedSession(modelRuntime, faux.getModel(), [lifecycle]);
  assert.deepEqual(reasons, ["start"]);

  await isolated.dispose();
  assert.deepEqual(reasons, ["start", "shutdown:quit"]);
  assert.deepEqual(
    seenFromHandler,
    [`cwd:${isolated.agentDir}`, "dir:true", "hasUI:false"],
    "the handler ran on a live context whose directory still existed, before the session was torn down",
  );
  assert.equal(existsSync(isolated.agentDir), false);
});

test("runOnce returns the final text; a timeout rejects at the deadline, and a run that honors the abort signal settles as aborted right after", async () => {
  const runtime = await ModelRuntime.create({ authPath: join(mkdtempSync(join(tmpdir(), "pi-runtime-")), "auth.json"), modelsPath: null });
  const quick = fauxProvider();
  runtime.registerNativeProvider(quick.provider);
  quick.setResponses([fauxAssistantMessage("all good")]);
  const quickSession = await createIsolatedSession(runtime, quick.getModel(), []);
  assert.equal(await runOnce(quickSession.session, "hi", 5_000), "all good");
  await quickSession.dispose();

  const slowRuntime = await ModelRuntime.create({ authPath: join(mkdtempSync(join(tmpdir(), "pi-runtime-")), "auth.json"), modelsPath: null });
  const slow = fauxProvider({ tokensPerSecond: 5 });
  slowRuntime.registerNativeProvider(slow.provider);
  slow.setResponses([fauxAssistantMessage("x".repeat(400))]);
  const slowSession = await createIsolatedSession(slowRuntime, slow.getModel(), []);

  const began = Date.now();
  await assert.rejects(runOnce(slowSession.session, "hi", 50), /timed out/);
  const elapsed = Date.now() - began;
  assert.ok(elapsed >= 45, `the rejection must wait for the deadline; it came after ${elapsed} ms`);
  assert.ok(elapsed < 1_500, `the rejection must come at the deadline, not when the run ends; it came after ${elapsed} ms`);
  // The rejection arrives at the deadline, before the run has finished stopping: the session settles a moment later.
  for (let attempt = 0; attempt < 400 && !slowSession.session.isIdle; attempt += 1) {
    await new Promise((settle) => setTimeout(settle, 5));
  }
  assert.equal(slowSession.session.isIdle, true);
  assert.equal(slowSession.session.messages.findLast((message) => message.role === "assistant")?.stopReason, "aborted");
  await slowSession.dispose();
});
