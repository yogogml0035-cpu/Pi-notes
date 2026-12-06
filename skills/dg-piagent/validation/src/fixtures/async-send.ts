// Run as a plain script by 14-scenario-e.test.ts. `send` has to be synchronous; this asks what happens when a host
// hands the bridge an async function whose promise rejects. node:test treats every unhandled rejection as a test
// failure, so it has to be asked outside the test runner.
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { attachStream } from "./stream-bridge.ts";
import { createHarness } from "../kit.ts";

const unhandled: string[] = [];
process.on("unhandledRejection", (reason) => {
  unhandled.push(reason instanceof Error ? reason.message : String(reason));
});
const reported: string[] = [];

const harness = await createHarness();
harness.faux.setResponses([fauxAssistantMessage("calm reply")]);
const stop = attachStream(
  harness.session,
  async () => {
    throw new Error("async socket failure");
  },
  {
    onSendError: (error) => {
      reported.push(error instanceof Error ? error.message : String(error));
    },
  },
);

let outcome = "resolved";
try {
  await harness.session.prompt("hi");
} catch (error) {
  outcome = `rejected: ${(error as Error).message}`;
}
await new Promise((resolve) => setTimeout(resolve, 50));
stop();

console.log(JSON.stringify({ outcome, lastText: harness.session.getLastAssistantText(), reported, unhandled }));
harness.session.dispose();
