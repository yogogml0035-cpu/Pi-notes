// Run as a plain script by 30-server-hardening.test.ts. The question is whether a rejecting subscriber produces an
// unhandled rejection, and node:test treats every unhandled rejection as a test failure, so it has to be asked
// outside the test runner.
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { createHarness } from "../kit.ts";

const unhandled: string[] = [];
process.on("unhandledRejection", (reason) => {
  unhandled.push(reason instanceof Error ? reason.message : String(reason));
});

const harness = await createHarness();
harness.faux.setResponses([fauxAssistantMessage("first reply")]);
harness.session.subscribe(async (event) => {
  if (event.type === "message_end" && event.message.role === "assistant") throw new Error("async listener failure");
});

let outcome = "resolved";
try {
  await harness.session.prompt("hi");
} catch (error) {
  outcome = `rejected: ${(error as Error).message}`;
}
await new Promise((resolve) => setTimeout(resolve, 50));

console.log(JSON.stringify({ outcome, unhandled }));
harness.session.dispose();
