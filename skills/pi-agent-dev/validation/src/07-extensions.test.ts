// Extension basics: when factories run, commands through prompt(), stale contexts after reload.
import assert from "node:assert/strict";
import { test } from "node:test";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionContext, ExtensionError } from "@earendil-works/pi-coding-agent";
import { captureNextRequest, createHarness } from "./kit.ts";

test("the factory body runs when the loader reloads, before any session exists", async () => {
  const timeline: string[] = [];
  await createHarness({
    factories: [
      (pi) => {
        timeline.push("factory");
        pi.on("session_start", () => {
          timeline.push("session_start");
        });
      },
    ],
  }).then((h) => h.session.dispose());
  assert.deepEqual(timeline, ["factory", "session_start"]);
});

test("session.prompt('/name args') runs an extension command instead of a model request", async () => {
  const calls: string[] = [];
  const h = await createHarness({
    factories: [
      (pi) => {
        pi.registerCommand("greet", {
          description: "Records a greeting",
          handler: async (args) => {
            calls.push(args);
          },
        });
      },
    ],
  });
  const request = captureNextRequest(h);
  await h.session.prompt("/greet hello world");
  assert.deepEqual(calls, ["hello world"]);
  assert.deepEqual(request.roles, []);
  assert.equal(h.session.messages.length, 0);
  h.session.dispose();
});

test("a command started through prompt() cannot start a run with pi.sendUserMessage; sendMessage with triggerTurn can", async () => {
  async function runCommand(body: (pi: ExtensionAPI) => void): Promise<{ streaming: boolean; messages: number; errors: number }> {
    const errors: ExtensionError[] = [];
    const h = await createHarness({
      faux: { tokensPerSecond: 2000 },
      errors,
      factories: [
        (pi) => {
          pi.registerCommand("go", {
            description: "Starts a run",
            handler: async () => {
              body(pi);
            },
          });
        },
      ],
    });
    h.faux.setResponses([fauxAssistantMessage("x".repeat(400_000))]);
    await h.session.prompt("/go");
    const state = { streaming: h.session.isStreaming, messages: h.session.messages.length, errors: errors.length };
    await h.session.abort();
    h.session.dispose();
    return state;
  }

  // The message is dropped: no run, no transcript entry, and no extension error.
  assert.deepEqual(
    await runCommand((pi) => {
      pi.sendUserMessage("the real question");
    }),
    { streaming: false, messages: 0, errors: 0 },
  );

  // A custom message with triggerTurn starts a run that outlives the prompt() call.
  const started = await runCommand((pi) => {
    pi.sendMessage({ customType: "kick", content: "the real question", display: true, details: {} }, { triggerTurn: true });
  });
  assert.equal(started.streaming, true);
  assert.equal(started.errors, 0);
});

test("expanding templates can be switched off so '/name' is sent to the model verbatim", async () => {
  const h = await createHarness({
    factories: [
      (pi) => {
        pi.registerCommand("greet", {
          description: "Records a greeting",
          handler: async () => {},
        });
      },
    ],
  });
  const request = captureNextRequest(h);
  await h.session.prompt("/greet hello", { expandPromptTemplates: false });
  assert.deepEqual(request.roles, ["system", "user"]);
  const sent = h.session.messages.find((message) => message.role === "user");
  assert.deepEqual(sent?.role === "user" ? sent.content : undefined, [{ type: "text", text: "/greet hello" }]);
  h.session.dispose();
});

test("an extension context captured before reload() rejects use afterwards", async () => {
  let stale: ExtensionContext | undefined;
  const h = await createHarness({
    factories: [
      (pi: ExtensionAPI) => {
        pi.on("agent_start", (event, ctx) => {
          stale = ctx;
        });
      },
    ],
  });
  h.faux.setResponses([fauxAssistantMessage("one")]);
  await h.session.prompt("run once");
  assert.ok(stale);
  await h.session.reload();
  assert.throws(() => stale!.cwd, /stale/);
  h.session.dispose();
});
