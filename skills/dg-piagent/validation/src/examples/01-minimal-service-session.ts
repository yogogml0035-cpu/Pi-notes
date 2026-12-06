/**
 * A headless session with everything a service needs to set explicitly, and nothing discovered from the machine.
 * Runs offline against the faux provider: `node src/examples/01-minimal-service-session.ts`
 */
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Type } from "typebox";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai";
import {
  createAgentSession,
  DefaultResourceLoader,
  type ExtensionFactory,
  ModelRuntime,
  SessionManager,
  SettingsManager,
} from "@earendil-works/pi-coding-agent";

// 1. Model access. authPath points into a directory you own; modelsPath: null skips models.json.
const agentDir = mkdtempSync(join(tmpdir(), "pi-service-"));
const modelRuntime = await ModelRuntime.create({ authPath: join(agentDir, "auth.json"), modelsPath: null });
// Real code registers a provider and a key instead of the faux provider, for example:
//   modelRuntime.registerProvider("acme", { baseUrl, apiKey, api: "openai-completions", authHeader: true, models });
//   await modelRuntime.setRuntimeApiKey("acme", process.env.ACME_API_KEY!);
const faux = fauxProvider();
modelRuntime.registerNativeProvider(faux.provider);

// 2. Tools. Business tools live in code; `bash` and the other coding tools stay off.
const lookup: ExtensionFactory = (pi) => {
  pi.registerTool({
    name: "lookup_order",
    label: "Lookup order",
    description: "Returns the status of an order by id.",
    parameters: Type.Object({ orderId: Type.String() }),
    execute: async (_toolCallId, params) => {
      if (params.orderId !== "A-1") throw new Error(`unknown order ${params.orderId}`);
      return { content: [{ type: "text", text: "shipped" }], details: { status: "shipped" } };
    },
  });
};

// 3. Settings and resources. In memory only, and the working directory is never trusted.
const settingsManager = SettingsManager.inMemory({ cacheWarming: "off" }, { projectTrusted: false });
const resourceLoader = new DefaultResourceLoader({
  cwd: agentDir,
  agentDir,
  settingsManager,
  systemPromptOverride: () => "You are Acme's support agent.",
  appendSystemPromptOverride: () => [],
  agentsFilesOverride: () => ({ agentsFiles: [] }),
  noExtensions: true,
  noSkills: true,
  noPromptTemplates: true,
  noThemes: true,
  noContextFiles: true,
  extensionFactories: [lookup],
});
await resourceLoader.reload();

// 4. The session.
const sessionManager = SessionManager.inMemory(agentDir);
const { session } = await createAgentSession({
  cwd: agentDir,
  agentDir,
  modelRuntime,
  model: faux.getModel(),
  resourceLoader,
  tools: ["lookup_order"],
  sessionManager,
  settingsManager,
});
await session.bindExtensions({ mode: "print", onError: (error) => console.error("extension error:", error.error) });

// 5. Events, installed before the first prompt.
session.subscribe((event) => {
  if (event.type === "tool_execution_end") console.log(`tool ${event.toolName} isError=${event.isError}`);
  if (event.type === "agent_settled") console.log(`run finished, aborted=${event.aborted}`);
});

faux.setResponses([fauxAssistantMessage([fauxToolCall("lookup_order", { orderId: "A-1" })]), fauxAssistantMessage("Your order has shipped.")]);
await session.prompt("Where is order A-1?");
console.log("reply:", session.getLastAssistantText());
console.log("active tools:", session.getActiveToolNames());

// 6. Shutdown. dispose() alone never tells extensions that the session is over.
await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
session.dispose();
