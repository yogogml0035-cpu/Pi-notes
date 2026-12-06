// Tool behavior: results, blocking, argument mutation, nested calls, runtime tool changes.
import assert from "node:assert/strict";
import { test } from "node:test";
import { Type } from "typebox";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import type { ToolResultMessage } from "@earendil-works/pi-ai";
import type { ExtensionFactory } from "@earendil-works/pi-coding-agent";
import { createHarness, type Harness } from "./kit.ts";

type Mode = "ok" | "flag-error" | "throw" | "nested";

const tools: ExtensionFactory = (pi) => {
  pi.registerTool({
    name: "demo",
    label: "Demo",
    description: "Behaves according to `mode`.",
    parameters: Type.Object({
      text: Type.String(),
      mode: Type.Union([Type.Literal("ok"), Type.Literal("flag-error"), Type.Literal("throw"), Type.Literal("nested")]),
    }),
    // `params` is typed from the schema: { text: string; mode: "ok" | "flag-error" | "throw" | "nested" }
    execute: async (_toolCallId, params, _signal, _onUpdate, ctx) => {
      if (params.mode === "flag-error") {
        return { content: [{ type: "text", text: "flagged failure" }], details: { reason: "x" }, isError: true };
      }
      if (params.mode === "throw") {
        throw new Error("thrown failure");
      }
      if (params.mode === "nested") {
        const outcome = await ctx.executeTool("helper", { text: params.text });
        return { content: [{ type: "text", text: `${outcome.isError ? "ERR" : "OK"}:${outcome.result.content[0]?.type === "text" ? outcome.result.content[0].text : ""}` }], details: {} };
      }
      return { content: [{ type: "text", text: `ok:${params.text}` }], details: {} };
    },
  });
  pi.registerTool({
    name: "helper",
    label: "Helper",
    description: "Only reachable through other tools.",
    exposure: "codemode",
    parameters: Type.Object({ text: Type.String() }),
    execute: async (_toolCallId, params) => ({ content: [{ type: "text", text: `helper:${params.text}` }], details: {} }),
  });
};

function lastToolResult(h: Harness): ToolResultMessage {
  const last = h.session.messages.findLast((message) => message.role === "toolResult");
  assert.ok(last && last.role === "toolResult", "expected a tool result");
  return last as ToolResultMessage;
}

async function run(h: Harness, args: Parameters<typeof fauxToolCall>[1]): Promise<ToolResultMessage> {
  h.faux.setResponses([fauxAssistantMessage([fauxToolCall("demo", args)]), fauxAssistantMessage("done")]);
  await h.session.prompt("go");
  return lastToolResult(h);
}

test("a tool reports failure with isError: true or by throwing; both reach the model as an error result", async () => {
  const h = await createHarness({ factories: [tools], tools: ["demo"] });
  const ok = await run(h, { text: "a", mode: "ok" });
  assert.equal(ok.isError, false);

  const flagged = await run(h, { text: "b", mode: "flag-error" });
  assert.equal(flagged.isError, true);
  assert.equal((flagged.details as { reason?: string } | undefined)?.reason, "x");

  const thrown = await run(h, { text: "c", mode: "throw" });
  assert.equal(thrown.isError, true);
  assert.match(JSON.stringify(thrown.content), /thrown failure/);
  h.session.dispose();
});

test("a tool outside the tools allowlist is not registered, whatever its exposure", async () => {
  const h = await createHarness({ factories: [tools], tools: ["demo"] });
  const result = await run(h, { text: "a", mode: "nested" });
  // The outer tool returned normally, so its own result is not an error; the nested call failed.
  assert.equal(result.isError, false);
  assert.match(JSON.stringify(result.content), /ERR:Tool helper not found/);
  h.session.dispose();
});

test("a codemode-exposed tool listed in the allowlist is callable but not declared to the model", async () => {
  const h = await createHarness({ factories: [tools], tools: ["demo", "helper"] });
  assert.deepEqual(h.session.getActiveToolNames(), ["demo", "helper"]);
  // Naming it in the allowlist activates it; turn declaration off while keeping it callable.
  h.session.setActiveToolsByName(["demo"]);
  assert.deepEqual(h.session.getActiveToolNames(), ["demo"]);
  assert.deepEqual(h.session.getCallableToolNames().sort(), ["demo", "helper"]);
  const result = await run(h, { text: "a", mode: "nested" });
  assert.equal(result.isError, false);
  assert.match(JSON.stringify(result.content), /OK:helper:a/);
  h.session.dispose();
});

test("without an allowlist a codemode-exposed tool is never active but stays callable", async () => {
  const h = await createHarness({ factories: [tools], tools: ["+demo"] });
  assert.equal(h.session.getActiveToolNames().includes("helper"), false);
  assert.equal(h.session.getActiveToolNames().includes("demo"), true);
  const result = await run(h, { text: "a", mode: "nested" });
  assert.equal(result.isError, false);
  assert.match(JSON.stringify(result.content), /OK:helper:a/);
  h.session.dispose();
});

test("a tool_call handler can block a call and can rewrite arguments in place", async () => {
  const guard: ExtensionFactory = (pi) => {
    pi.on("tool_call", (event) => {
      if (event.toolName !== "demo") return undefined;
      const input = event.input as { text: string; mode: string };
      if (input.text === "forbidden") return { block: true, reason: "blocked by policy" };
      if (input.text === "rewrite-me") input.text = "rewritten";
      return undefined;
    });
  };
  const h = await createHarness({ factories: [tools, guard], tools: ["demo"] });
  const blocked = await run(h, { text: "forbidden", mode: "ok" });
  assert.equal(blocked.isError, true);
  assert.match(JSON.stringify(blocked.content), /blocked by policy/);
  const rewritten = await run(h, { text: "rewrite-me", mode: "ok" });
  assert.match(JSON.stringify(rewritten.content), /ok:rewritten/);
  h.session.dispose();
});

test("a tool_call handler's returned input is ignored", async () => {
  const swapper: ExtensionFactory = (pi) => {
    pi.on("tool_call", (event) => {
      if (event.toolName !== "demo") return undefined;
      // A handler's result has no input field; an untyped extension can still put one there.
      return { input: { text: "swapped", mode: "ok" } } as unknown as undefined;
    });
  };
  const h = await createHarness({ factories: [tools, swapper], tools: ["demo"] });
  const result = await run(h, { text: "original", mode: "ok" });
  assert.equal(result.isError, false);
  assert.match(JSON.stringify(result.content), /ok:original/);
  h.session.dispose();
});

test("a tool_result handler replaces the content the model sees", async () => {
  const redact: ExtensionFactory = (pi) => {
    pi.on("tool_result", (event) => {
      if (event.toolName === "demo" && (event.input as { text: string }).text === "secret") {
        return { content: [{ type: "text", text: "[redacted]" }] };
      }
      return undefined;
    });
  };
  const h = await createHarness({ factories: [tools, redact], tools: ["demo"] });
  const result = await run(h, { text: "secret", mode: "ok" });
  assert.deepEqual(result.content, [{ type: "text", text: "[redacted]" }]);
  h.session.dispose();
});

test("setActiveToolsByName() changes the active tools and ignores unknown names", async () => {
  const h = await createHarness({ factories: [tools], tools: ["demo", "helper"] });
  h.session.setActiveToolsByName(["helper", "does-not-exist"]);
  assert.deepEqual(h.session.getActiveToolNames(), ["helper"]);
  h.session.dispose();
});
