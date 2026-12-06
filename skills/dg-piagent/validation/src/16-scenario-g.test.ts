// Context injection, compaction, and summarization: when handlers run, what they can change,
// and which hooks cannot inject anything.
import assert from "node:assert/strict";
import { test } from "node:test";
import { Type } from "typebox";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { ExtensionFactory } from "@earendil-works/pi-coding-agent";
import { captureNextRequest, createHarness } from "./kit.ts";

const tick: ExtensionFactory = (pi) => {
  pi.registerTool({
    name: "tick",
    label: "Tick",
    description: "Records one tool call.",
    parameters: Type.Object({}),
    execute: async () => ({ content: [{ type: "text", text: "ticked" }], details: {} }),
  });
};

// Two assistant replies: the first calls a tool, so the run makes two provider requests.
function twoRequestRun(): ExtensionFactory {
  return tick;
}

test("a context handler runs once per provider request and its messages are not persisted", async () => {
  let calls = 0;
  const usersPerRequest: number[] = [];
  const inject: ExtensionFactory = (pi) => {
    pi.on("context", (event) => {
      calls += 1;
      const hidden: AgentMessage = { role: "user", content: "INJECTED CONTEXT", timestamp: Date.now() };
      return { messages: [...event.messages, hidden] };
    });
  };
  const h = await createHarness({ factories: [inject, twoRequestRun()], tools: ["tick"] });
  h.faux.setResponses([
    (context) => {
      usersPerRequest.push(context.messages.filter((message) => message.role === "user").length);
      return fauxAssistantMessage([fauxToolCall("tick", {})]);
    },
    (context) => {
      usersPerRequest.push(context.messages.filter((message) => message.role === "user").length);
      return fauxAssistantMessage("done");
    },
  ]);
  await h.session.prompt("go");
  assert.equal(calls, 2, "one context dispatch per provider request (the tool loop makes two)");
  // One real user message plus one injected message in each request.
  assert.deepEqual(usersPerRequest, [2, 2]);
  // The injected message never reached the transcript.
  assert.equal(JSON.stringify(h.session.messages).includes("INJECTED CONTEXT"), false);
  assert.equal(h.sessionManager.getEntries().some((entry) => JSON.stringify(entry).includes("INJECTED CONTEXT")), false);
  h.session.dispose();
});

test("a run with one tool call dispatches agent_start and before_agent_start once, turn_start and context twice", async () => {
  const counts: Record<string, number> = {};
  const bump = (type: string) => {
    counts[type] = (counts[type] ?? 0) + 1;
  };
  const counting: ExtensionFactory = (pi) => {
    pi.on("agent_start", () => bump("agent_start"));
    pi.on("before_agent_start", () => bump("before_agent_start"));
    pi.on("turn_start", () => bump("turn_start"));
    pi.on("context", () => bump("context"));
  };
  const h = await createHarness({ factories: [counting, twoRequestRun()], tools: ["tick"] });
  h.faux.setResponses([fauxAssistantMessage([fauxToolCall("tick", {})]), fauxAssistantMessage("done")]);
  await h.session.prompt("go");
  // Only turn_start and context match "once per provider request".
  assert.deepEqual(counts, { agent_start: 1, before_agent_start: 1, turn_start: 2, context: 2 });
  h.session.dispose();
});

test("a context handler cannot drop the system prompt or the tool declarations", async () => {
  const only: ExtensionFactory = (pi) => {
    pi.on("context", () => ({ messages: [{ role: "user", content: "ONLY THIS", timestamp: Date.now() }] }));
  };
  const h = await createHarness({ factories: [only] });
  const request = captureNextRequest(h);
  await h.session.prompt("go");
  assert.deepEqual(request.roles, ["system", "user"]);
  assert.equal(request.system.startsWith("You are a test assistant."), true);
  assert.deepEqual([...request.toolNames].sort(), ["bash", "edit", "read", "write"]);
  h.session.dispose();
});

test("a context handler sees the current context usage", async () => {
  let usage: { tokens: number | null; contextWindow: number; percent: number | null } | undefined;
  const watch: ExtensionFactory = (pi) => {
    pi.on("context", (_event, ctx) => {
      usage = ctx.getContextUsage();
    });
  };
  const h = await createHarness({ factories: [watch] });
  h.faux.setResponses([fauxAssistantMessage("ok")]);
  await h.session.prompt("go");
  assert.ok(usage);
  assert.equal(usage.contextWindow, 128000);
  assert.equal(typeof usage.tokens, "number");
  assert.ok((usage.tokens ?? 0) > 0);
  h.session.dispose();
});

test("a before_agent_start message lands in the transcript as a custom_message entry", async () => {
  let starts = 0;
  const brief: ExtensionFactory = (pi) => {
    pi.on("before_agent_start", () => {
      starts += 1;
      return { message: { customType: "briefing", content: "PRELOADED CONTEXT", display: false, details: { source: "db" } } };
    });
  };
  const h = await createHarness({ factories: [brief, tick], tools: ["tick"] });
  h.faux.setResponses([fauxAssistantMessage([fauxToolCall("tick", {})]), fauxAssistantMessage("done")]);
  await h.session.prompt("go");
  // One run, two provider requests: before_agent_start fires once per run, not per request.
  assert.equal(starts, 1);
  const custom = h.session.messages.find((message) => message.role === "custom");
  assert.ok(custom && custom.role === "custom");
  assert.equal(custom.customType, "briefing");
  assert.equal(custom.content, "PRELOADED CONTEXT");
  const entry = h.sessionManager.getEntries().find((candidate) => candidate.type === "custom_message");
  assert.ok(entry && entry.type === "custom_message");
  assert.equal(entry.customType, "briefing");
  h.session.dispose();
});

test("agent_start and turn_start handler return values cannot inject messages", async () => {
  let agentStarts = 0;
  let turnStarts = 0;
  const ignored: ExtensionFactory = (pi) => {
    // These handler result types are void; return an object anyway to prove nothing reads it.
    pi.on("agent_start", (() => {
      agentStarts += 1;
      return { message: { customType: "x", content: "IGNORED", display: false } };
    }) as never);
    pi.on("turn_start", (() => {
      turnStarts += 1;
      return { message: { customType: "x", content: "IGNORED", display: false } };
    }) as never);
  };
  const h = await createHarness({ factories: [ignored, tick], tools: ["tick"] });
  h.faux.setResponses([fauxAssistantMessage([fauxToolCall("tick", {})]), fauxAssistantMessage("done")]);
  await h.session.prompt("go");
  assert.equal(agentStarts, 1);
  assert.equal(turnStarts, 2);
  assert.equal(h.session.messages.some((message) => message.role === "custom"), false);
  h.session.dispose();
});

test("manual compact() adopts the compaction returned by a session_before_compact handler", async () => {
  let reasons: string[] = [];
  let firstKept = "";
  let tokensBefore = 0;
  const custom: ExtensionFactory = (pi) => {
    pi.on("session_before_compact", (event) => {
      reasons.push(event.reason);
      firstKept = event.preparation.firstKeptEntryId;
      tokensBefore = event.preparation.tokensBefore;
      return { compaction: { summary: "EXTENSION SUMMARY", firstKeptEntryId: firstKept, tokensBefore } };
    });
  };
  const h = await createHarness({ factories: [custom] });
  h.settingsManager.applyOverrides({ compaction: { keepRecentTokens: 1 } });
  h.faux.setResponses([fauxAssistantMessage("first"), fauxAssistantMessage("second")]);
  await h.session.prompt("question one");
  await h.session.prompt("question two");
  const result = await h.session.compact();
  assert.deepEqual(reasons, ["manual"]);
  assert.equal(result.summary, "EXTENSION SUMMARY");
  assert.equal(result.firstKeptEntryId, firstKept);
  assert.equal(result.tokensBefore, tokensBefore);
  const entry = h.sessionManager.getEntries().find((candidate) => candidate.type === "compaction");
  assert.ok(entry && entry.type === "compaction");
  assert.equal(entry.fromHook, true);
  assert.equal(entry.summary, "EXTENSION SUMMARY");
  const projected = h.session.messages.find((message) => message.role === "compactionSummary");
  assert.ok(projected && projected.role === "compactionSummary");
  assert.equal(projected.summary, "EXTENSION SUMMARY");
  h.session.dispose();
});

test("a session_before_compact handler can cancel compaction and the failure is reported", async () => {
  const failures: Array<{ reason: string; aborted: boolean; fromExtension: boolean }> = [];
  const cancel: ExtensionFactory = (pi) => {
    pi.on("session_before_compact", () => ({ cancel: true }));
    pi.on("session_compact_failed", (event) => {
      failures.push({ reason: event.reason, aborted: event.aborted, fromExtension: event.fromExtension });
    });
  };
  const h = await createHarness({ factories: [cancel] });
  h.settingsManager.applyOverrides({ compaction: { keepRecentTokens: 1 } });
  h.faux.setResponses([fauxAssistantMessage("first"), fauxAssistantMessage("second")]);
  await h.session.prompt("question one");
  await h.session.prompt("question two");
  await assert.rejects(h.session.compact(), /Compaction cancelled/);
  assert.deepEqual(failures, [{ reason: "manual", aborted: true, fromExtension: false }]);
  assert.equal(h.sessionManager.getEntries().some((entry) => entry.type === "compaction"), false);
  const end = h.events.filter((type) => type === "compaction_end").length;
  assert.equal(end, 1);
  h.session.dispose();
});

test("auto-compaction runs after a run that crossed the threshold and records its reason", async () => {
  const h = await createHarness({ faux: { models: [{ id: "faux-1", contextWindow: 500, maxTokens: 256 }] } });
  h.settingsManager.applyOverrides({ compaction: { reserveTokens: 50, keepRecentTokens: 1 } });
  h.faux.setResponses([fauxAssistantMessage("reply"), fauxAssistantMessage("AUTO SUMMARY")]);
  await h.session.prompt("x".repeat(3000));
  const entry = h.sessionManager.getEntries().find((candidate) => candidate.type === "compaction");
  assert.ok(entry && entry.type === "compaction", "post-run threshold check compacted the session");
  // A split-turn compaction wraps the model's text in turn-context framing, so match the body.
  assert.equal(entry.summary.includes("AUTO SUMMARY"), true);
  assert.equal(entry.fromHook, false);
  assert.ok(entry.usage, "the summarization call's usage is stored on the entry");
  assert.equal(h.events.includes("compaction_start"), true);
  assert.equal(h.events.includes("compaction_end"), true);
  const scored = h.session.messages.find((message) => message.role === "compactionSummary");
  assert.ok(scored && scored.role === "compactionSummary");
  h.session.dispose();
});

test("disabling auto-compaction suppresses threshold compaction", async () => {
  const h = await createHarness({ faux: { models: [{ id: "faux-1", contextWindow: 500, maxTokens: 256 }] } });
  h.settingsManager.setCompactionEnabled(false);
  h.settingsManager.applyOverrides({ compaction: { reserveTokens: 50 } });
  h.faux.setResponses([fauxAssistantMessage("reply")]);
  await h.session.prompt("x".repeat(3000));
  assert.equal(h.sessionManager.getEntries().some((entry) => entry.type === "compaction"), false);
  assert.equal(h.events.includes("compaction_start"), false);
  h.session.dispose();
});

test("disabling auto-compaction suppresses overflow recovery", async () => {
  const h = await createHarness({ faux: { models: [{ id: "faux-1", contextWindow: 500, maxTokens: 256 }] } });
  h.settingsManager.setCompactionEnabled(false);
  h.faux.setResponses([
    fauxAssistantMessage("overflowing", { stopReason: "error", errorMessage: "prompt is too long: 600 tokens > 500 maximum" }),
  ]);
  await h.session.prompt("x".repeat(3000));
  const last = h.session.messages.findLast((message) => message.role === "assistant");
  assert.ok(last && last.role === "assistant");
  assert.equal(last.stopReason, "error");
  assert.match(last.errorMessage ?? "", /prompt is too long/);
  assert.equal(h.sessionManager.getEntries().some((entry) => entry.type === "compaction"), false);
  assert.equal(h.events.includes("compaction_start"), false);
  h.session.dispose();
});

test("summarization retries use the retry policy and report on the subscribe channel", async () => {
  const retryEvents: Array<{ type: string; source?: string; reason?: string }> = [];
  const h = await createHarness();
  h.session.subscribe((event) => {
    if (event.type === "summarization_retry_scheduled") retryEvents.push({ type: event.type });
    if (event.type === "summarization_retry_attempt_start") retryEvents.push({ type: event.type, source: event.source, ...("reason" in event ? { reason: event.reason } : {}) });
    if (event.type === "summarization_retry_finished") retryEvents.push({ type: event.type });
  });
  h.settingsManager.applyOverrides({ retry: { enabled: true, maxRetries: 1, baseDelayMs: 1 } });
  h.faux.setResponses([
    fauxAssistantMessage("first answer"),
    fauxAssistantMessage("", { stopReason: "error", errorMessage: "overloaded" }),
    fauxAssistantMessage("RETRIED BRANCH SUMMARY"),
  ]);
  await h.session.prompt("first question");
  const userEntry = h.sessionManager.getEntries().find((entry) => entry.type === "message" && entry.message.role === "user");
  assert.ok(userEntry);
  const result = await h.session.navigateTree(userEntry.id, { summarize: true });
  assert.ok(result.summaryEntry);
  assert.equal(result.summaryEntry.summary.includes("RETRIED BRANCH SUMMARY"), true);
  assert.deepEqual(retryEvents, [
    { type: "summarization_retry_scheduled" },
    { type: "summarization_retry_attempt_start", source: "branchSummary" },
    { type: "summarization_retry_finished" },
  ]);
  h.session.dispose();
});

test("pi.appendEntry stores extension state without sending it to the model", async () => {
  let seen = "";
  const keep: ExtensionFactory = (pi) => {
    pi.on("session_start", () => {
      pi.appendEntry("state", { cursor: 42 });
    });
  };
  const h = await createHarness({ factories: [keep] });
  h.faux.setResponses([
    (context) => {
      seen = JSON.stringify(context.messages);
      return fauxAssistantMessage("ok");
    },
  ]);
  await h.session.prompt("go");
  assert.equal(seen.includes("cursor"), false);
  const entry = h.sessionManager.getEntries().find((candidate) => candidate.type === "custom");
  assert.ok(entry && entry.type === "custom");
  assert.equal(entry.customType, "state");
  assert.deepEqual(entry.data, { cursor: 42 });
  h.session.dispose();
});

test("pi.sendMessage persists a custom_message entry that later requests carry", async () => {
  let seen = "";
  const brief: ExtensionFactory = (pi) => {
    pi.on("session_start", () => {
      pi.sendMessage({ customType: "briefing", content: "DURABLE BRIEFING", display: false }, { deliverAs: "nextTurn" });
    });
  };
  const h = await createHarness({ factories: [brief] });
  h.faux.setResponses([
    (context) => {
      seen = JSON.stringify(context.messages);
      return fauxAssistantMessage("ok");
    },
  ]);
  await h.session.prompt("go");
  assert.equal(seen.includes("DURABLE BRIEFING"), true);
  const entry = h.sessionManager.getEntries().find((candidate) => candidate.type === "custom_message");
  assert.ok(entry && entry.type === "custom_message");
  assert.equal(entry.customType, "briefing");
  h.session.dispose();
});

test("a context handler does not run for a compaction summarization request", async () => {
  let contextCalls = 0;
  const watch: ExtensionFactory = (pi) => {
    pi.on("context", () => {
      contextCalls += 1;
    });
  };
  const h = await createHarness({ faux: { models: [{ id: "faux-1", contextWindow: 500, maxTokens: 256 }] }, factories: [watch] });
  h.settingsManager.applyOverrides({ compaction: { reserveTokens: 50, keepRecentTokens: 1 } });
  h.faux.setResponses([fauxAssistantMessage("reply"), fauxAssistantMessage("AUTO SUMMARY")]);
  await h.session.prompt("x".repeat(3000));
  assert.equal(contextCalls, 1, "only the one assistant request ran handlers; the summarization call skipped them");
  assert.equal(h.faux.state.callCount, 2, "the run made one request and compaction made one");
  assert.equal(h.sessionManager.getEntries().some((entry) => entry.type === "compaction"), true);
  h.session.dispose();
});

test("after compaction getContextUsage() reports unknown tokens until the next assistant reply", async () => {
  const h = await createHarness();
  h.settingsManager.applyOverrides({ compaction: { keepRecentTokens: 1 } });
  h.faux.setResponses([fauxAssistantMessage("first"), fauxAssistantMessage("second"), fauxAssistantMessage("HISTORY SUMMARY"), fauxAssistantMessage("PREFIX SUMMARY")]);
  await h.session.prompt("question one");
  await h.session.prompt("question two");
  assert.equal(typeof h.session.getContextUsage()?.tokens, "number");
  await h.session.compact();
  const usage = h.session.getContextUsage();
  assert.equal(usage?.tokens, null);
  assert.equal(usage?.percent, null);
  assert.equal(usage?.contextWindow, 128000);
  h.session.dispose();
});

test("navigateTree with summarize asks the model for a branch summary and appends an entry", async () => {
  const treeEvents: string[] = [];
  const watch: ExtensionFactory = (pi) => {
    pi.on("session_tree", (event) => {
      treeEvents.push(event.summaryEntry?.summary ?? "no-summary");
    });
  };
  const h = await createHarness({ factories: [watch] });
  h.faux.setResponses([fauxAssistantMessage("first answer"), fauxAssistantMessage("BRANCH SUMMARY TEXT")]);
  await h.session.prompt("first question");
  const userEntry = h.sessionManager.getEntries().find((entry) => entry.type === "message" && entry.message.role === "user");
  assert.ok(userEntry);
  const result = await h.session.navigateTree(userEntry.id, { summarize: true });
  assert.equal(result.cancelled, false);
  assert.ok(result.summaryEntry);
  assert.equal(result.summaryEntry.type, "branch_summary");
  assert.equal(result.summaryEntry.summary.includes("BRANCH SUMMARY TEXT"), true);
  assert.deepEqual(treeEvents, [result.summaryEntry.summary]);
  h.session.dispose();
});

test("session_before_tree fires even when navigation asks for no summary", async () => {
  const wants: boolean[] = [];
  const watch: ExtensionFactory = (pi) => {
    pi.on("session_before_tree", (event) => {
      wants.push(event.preparation.userWantsSummary);
    });
  };
  const h = await createHarness({ factories: [watch] });
  h.faux.setResponses([fauxAssistantMessage("first answer")]);
  await h.session.prompt("first question");
  const userEntry = h.sessionManager.getEntries().find((entry) => entry.type === "message" && entry.message.role === "user");
  assert.ok(userEntry);
  const result = await h.session.navigateTree(userEntry.id);
  assert.equal(result.cancelled, false);
  assert.deepEqual(wants, [false]);
  assert.equal(h.sessionManager.getEntries().some((entry) => entry.type === "branch_summary"), false);
  h.session.dispose();
});

test("a session_before_tree handler can supply the summary without a model call", async () => {
  let beforeTree = 0;
  const custom: ExtensionFactory = (pi) => {
    pi.on("session_before_tree", (event) => {
      beforeTree += 1;
      if (!event.preparation.userWantsSummary) return undefined;
      return { summary: { summary: "EXTENSION TREE SUMMARY" } };
    });
  };
  const h = await createHarness({ factories: [custom] });
  h.faux.setResponses([fauxAssistantMessage("first answer")]);
  await h.session.prompt("first question");
  const callsAfterPrompt = h.faux.state.callCount;
  const userEntry = h.sessionManager.getEntries().find((entry) => entry.type === "message" && entry.message.role === "user");
  assert.ok(userEntry);
  const result = await h.session.navigateTree(userEntry.id, { summarize: true });
  assert.equal(beforeTree, 1);
  assert.ok(result.summaryEntry);
  assert.equal(result.summaryEntry.summary, "EXTENSION TREE SUMMARY");
  assert.equal(h.faux.state.callCount, callsAfterPrompt, "no summarization request was made");
  h.session.dispose();
});

test("a session_before_tree handler can cancel navigation and leave the leaf in place", async () => {
  const cancel: ExtensionFactory = (pi) => {
    pi.on("session_before_tree", () => ({ cancel: true }));
  };
  const h = await createHarness({ factories: [cancel] });
  h.faux.setResponses([fauxAssistantMessage("first answer")]);
  await h.session.prompt("first question");
  const leafBefore = h.sessionManager.getLeafId();
  const userEntry = h.sessionManager.getEntries().find((entry) => entry.type === "message" && entry.message.role === "user");
  assert.ok(userEntry);
  const result = await h.session.navigateTree(userEntry.id, { summarize: true });
  assert.equal(result.cancelled, true);
  assert.equal(h.sessionManager.getLeafId(), leafBefore);
  h.session.dispose();
});