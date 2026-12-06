/**
 * Observe a run: subscribe before prompting, assemble deltas, tell a finished run from a failed one.
 * Runs offline against the faux provider: `node src/examples/02-observe-events.ts`
 */
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import { fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai";
import { createAgentSession, DefaultResourceLoader, ModelRuntime, SessionManager, SettingsManager } from "@earendil-works/pi-coding-agent";

const agentDir = mkdtempSync(join(tmpdir(), "pi-events-"));
const modelRuntime = await ModelRuntime.create({ authPath: join(agentDir, "auth.json"), modelsPath: null });
const faux = fauxProvider();
modelRuntime.registerNativeProvider(faux.provider);

const settingsManager = SettingsManager.inMemory({ cacheWarming: "off" }, { projectTrusted: false });
const resourceLoader = new DefaultResourceLoader({
  cwd: agentDir,
  agentDir,
  settingsManager,
  noExtensions: true,
  noSkills: true,
  noPromptTemplates: true,
  noContextFiles: true,
  systemPromptOverride: () => "You are a terse assistant.",
  appendSystemPromptOverride: () => [],
});
await resourceLoader.reload();

const { session } = await createAgentSession({
  cwd: agentDir,
  agentDir,
  modelRuntime,
  model: faux.getModel(),
  resourceLoader,
  tools: [],
  sessionManager: SessionManager.inMemory(agentDir),
  settingsManager,
});
await session.bindExtensions({
  mode: "print",
  onError: (error) => console.error("extension error:", error.event, error.error),
});

let text = "";
session.subscribe((event) => {
  if (event.type === "message_update" && event.message.role === "assistant" && event.assistantMessageEvent.type === "text_delta") {
    text += event.assistantMessageEvent.delta;
  }
  if (event.type === "message_end" && event.message.role === "assistant") {
    const message = event.message as AssistantMessage;
    console.log(`message_end stopReason=${message.stopReason} errorMessage=${message.errorMessage ?? "-"}`);
  }
  if (event.type === "agent_end") console.log(`agent_end willRetry=${event.willRetry}`);
  if (event.type === "agent_settled") console.log(`agent_settled aborted=${event.aborted}`);
});

faux.setResponses([fauxAssistantMessage("Hello from the faux model.")]);
await session.prompt("hi");
console.log("streamed preview:", text);
console.log("authoritative reply:", session.getLastAssistantText());

await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
session.dispose();
