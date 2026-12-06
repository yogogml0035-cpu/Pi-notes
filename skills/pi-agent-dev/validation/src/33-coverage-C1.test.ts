// C1 coverage: extension lifecycle and input handling (E02, E05), session runtime and abort (F02, F04),
// context injection and compaction (G01, G02, G03). Each test proves a clause the scenario documents mark
// as confirmed by validation tests but that no earlier test observed end to end.
import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import { test } from "node:test";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionFactory } from "@earendil-works/pi-coding-agent";
import { createHarness } from "./kit.ts";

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

test("the extension pi captured before reload() rejects use afterwards", async () => {
  let oldPi: ExtensionAPI | undefined;
  const h = await createHarness({
    factories: [
      (pi: ExtensionAPI) => {
        oldPi ??= pi;
      },
    ],
  });
  try {
    assert.ok(oldPi);
    await h.session.reload();
    assert.throws(() => oldPi!.on("agent_start", () => {}), /stale/);
  } finally {
    h.session.dispose();
    rmSync(h.agentDir, { recursive: true, force: true });
  }
});

test('E05 input handlers see streamingBehavior "followUp" when a followUp arrives during a run', async () => {
  const behaviors: string[] = [];
  const observe: ExtensionFactory = (pi) => {
    pi.on("input", (event) => {
      behaviors.push(`${event.streamingBehavior ?? "undefined"}:${event.text}`);
      return { action: "continue" };
    });
  };
  const h = await createHarness({ factories: [observe], faux: { tokensPerSecond: 2000 } });
  try {
    h.faux.setResponses([fauxAssistantMessage("x".repeat(400_000)), fauxAssistantMessage("after followUp")]);
    const run = h.session.prompt("long answer");
    await waitFor(() => h.session.isStreaming);
    assert.equal(await h.session.followUp("please continue"), "queued");
    await h.session.abort();
    await run;
    assert.deepEqual(behaviors, ["undefined:long answer", "followUp:please continue"]);
  } finally {
    h.session.dispose();
    rmSync(h.agentDir, { recursive: true, force: true });
  }
});

test("abort() during an extension command preflight returns as idle while the command's run still starts", async () => {
  let release!: () => void;
  let entered = false;
  const commands: ExtensionFactory = (pi) => {
    pi.registerCommand("wait", {
      description: "Waits before starting a run.",
      handler: async () => {
        entered = true;
        await new Promise<void>((resolve) => {
          release = resolve;
        });
        pi.sendMessage({ customType: "kick", content: "the real question", display: false, details: {} }, { triggerTurn: true });
      },
    });
  };
  const h = await createHarness({ factories: [commands], faux: { tokensPerSecond: 2000 } });
  try {
    h.faux.setResponses([fauxAssistantMessage("x".repeat(400_000))]);
    const run = h.session.prompt("/wait");
    await waitFor(() => entered);
    assert.equal(await settledWithin(h.session.abort(), 500), "settled", "abort() must return while the command handler is pending");
    assert.equal(h.session.isIdle, true);
    assert.equal(h.faux.state.callCount, 0);
    release();
    await run;
    await waitFor(() => h.faux.state.callCount === 1);
    await h.session.abort();
    await h.session.waitForIdle();
  } finally {
    h.session.dispose();
    rmSync(h.agentDir, { recursive: true, force: true });
  }
});

test("abort() during model/auth preflight returns as idle while the prompt still starts a model run", async () => {
  const h = await createHarness();
  try {
    let release!: () => void;
    let authEntered = false;
    h.modelRuntime.hasConfiguredAuth = () => false;
    h.modelRuntime.checkAuth = (async () => {
      authEntered = true;
      await new Promise<void>((resolve) => {
        release = resolve;
      });
      return {};
    }) as unknown as typeof h.modelRuntime.checkAuth;
    h.faux.setResponses([fauxAssistantMessage("model actually ran")]);
    const run = h.session.prompt("hi");
    await waitFor(() => authEntered);
    assert.equal(await settledWithin(h.session.abort(), 500), "settled", "abort() must return while auth is still pending");
    assert.equal(h.session.isIdle, true);
    assert.equal(h.faux.state.callCount, 0);
    release();
    await run;
    assert.equal(h.faux.state.callCount, 1);
    assert.equal(h.session.getLastAssistantText(), "model actually ran");
  } finally {
    h.session.dispose();
    rmSync(h.agentDir, { recursive: true, force: true });
  }
});

test("a context handler does not run for a branch-summary request", async () => {
  let contextCalls = 0;
  const watch: ExtensionFactory = (pi) => {
    pi.on("context", () => {
      contextCalls += 1;
    });
  };
  const h = await createHarness({ factories: [watch] });
  try {
    h.faux.setResponses([fauxAssistantMessage("first answer"), fauxAssistantMessage("BRANCH SUMMARY")]);
    await h.session.prompt("first question");
    assert.equal(contextCalls, 1);
    const userEntry = h.sessionManager.getEntries().find((entry) => entry.type === "message" && entry.message.role === "user");
    assert.ok(userEntry);
    const result = await h.session.navigateTree(userEntry.id, { summarize: true });
    assert.ok(result.summaryEntry);
    assert.equal(contextCalls, 1, "the branch-summary request skipped the context handler");
    assert.equal(h.faux.state.callCount, 2);
  } finally {
    h.session.dispose();
    rmSync(h.agentDir, { recursive: true, force: true });
  }
});

test("a cancelled compaction emits compaction_end with aborted: true and reports session_compact_failed", async () => {
  const failures: Array<{ aborted: boolean; fromExtension: boolean }> = [];
  const cancel: ExtensionFactory = (pi) => {
    pi.on("session_before_compact", () => ({ cancel: true }));
    pi.on("session_compact_failed", (event) => {
      failures.push({ aborted: event.aborted, fromExtension: event.fromExtension });
    });
  };
  const h = await createHarness({ factories: [cancel] });
  try {
    h.settingsManager.applyOverrides({ compaction: { keepRecentTokens: 1 } });
    h.faux.setResponses([fauxAssistantMessage("first"), fauxAssistantMessage("second")]);
    await h.session.prompt("question one");
    await h.session.prompt("question two");
    const ends: Array<{ aborted: boolean; errorMessage?: string }> = [];
    h.session.subscribe((event) => {
      if (event.type === "compaction_end") ends.push({ aborted: event.aborted, errorMessage: event.errorMessage });
    });
    await assert.rejects(h.session.compact(), /Compaction cancelled/);
    assert.deepEqual(ends, [{ aborted: true, errorMessage: undefined }]);
    assert.deepEqual(failures, [{ aborted: true, fromExtension: false }]);
  } finally {
    h.session.dispose();
    rmSync(h.agentDir, { recursive: true, force: true });
  }
});

test("getContextUsage().tokens becomes a number after the first assistant reply following compaction", async () => {
  const h = await createHarness();
  try {
    h.settingsManager.applyOverrides({ compaction: { keepRecentTokens: 1 } });
    h.faux.setResponses([
      fauxAssistantMessage("first"),
      fauxAssistantMessage("second"),
      fauxAssistantMessage("HISTORY SUMMARY"),
      fauxAssistantMessage("PREFIX SUMMARY"),
      fauxAssistantMessage("fresh reply"),
    ]);
    await h.session.prompt("question one");
    await h.session.prompt("question two");
    await h.session.compact();
    assert.equal(h.session.getContextUsage()?.tokens, null);
    await h.session.prompt("after compaction");
    assert.equal(typeof h.session.getContextUsage()?.tokens, "number");
  } finally {
    h.session.dispose();
    rmSync(h.agentDir, { recursive: true, force: true });
  }
});

test("a session_before_tree summary is ignored when navigateTree did not request a summary", async () => {
  let fired = 0;
  const summarize: ExtensionFactory = (pi) => {
    pi.on("session_before_tree", () => {
      fired += 1;
      return { summary: { summary: "IGNORED SUMMARY" } };
    });
  };
  const h = await createHarness({ factories: [summarize] });
  try {
    h.faux.setResponses([fauxAssistantMessage("first answer")]);
    await h.session.prompt("first question");
    const userEntry = h.sessionManager.getEntries().find((entry) => entry.type === "message" && entry.message.role === "user");
    assert.ok(userEntry);
    const result = await h.session.navigateTree(userEntry.id);
    assert.equal(fired, 1);
    assert.equal(result.cancelled, false);
    assert.equal(result.summaryEntry, undefined);
    assert.equal(h.sessionManager.getEntries().some((entry) => entry.type === "branch_summary"), false);
  } finally {
    h.session.dispose();
    rmSync(h.agentDir, { recursive: true, force: true });
  }
});