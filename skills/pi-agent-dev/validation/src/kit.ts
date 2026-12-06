/**
 * Shared harness: every test runs fully offline against the real packages.
 *
 * - faux provider instead of a real model (no API key, no network)
 * - a fresh temporary agentDir, so nothing under ~/.pi is read or written
 * - in-memory settings that never trust the working directory
 * - no ambient discovery: extensions, skills, prompts and context files come only from what a test passes in
 */
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  fauxAssistantMessage,
  fauxProvider,
  getCurrentSystemPrompt,
  getCurrentTools,
  type FauxProviderHandle,
  type RegisterFauxProviderOptions,
} from "@earendil-works/pi-ai";
import {
  type AgentSession,
  createAgentSession,
  DefaultResourceLoader,
  type ExtensionError,
  type ExtensionFactory,
  type ExtensionUIContext,
  ModelRuntime,
  SessionManager,
  SettingsManager,
} from "@earendil-works/pi-coding-agent";

export interface HarnessOptions {
  /** Inline extension factories (no extension files are discovered). */
  factories?: ExtensionFactory[];
  /** `tools` allowlist. Default: the SDK's, which is the four built-in coding tools plus extension tools. */
  tools?: string[];
  /** `noTools`, forwarded as given. Default: not set. */
  noTools?: "all" | "builtin";
  /** Replaces the prompt preamble. Default: a short fixed string. Pass `null` to keep pi's default prompt. */
  systemPrompt?: string | null;
  /** Text for the addendum section. Default: none. */
  appendSystemPrompt?: string[];
  /** Context files placed in the project_context section. Default: none. */
  contextFiles?: Array<{ path: string; content: string }>;
  /** Options for the faux provider, for example `tokensPerSecond` to slow streaming down. */
  faux?: RegisterFauxProviderOptions;
  /** Bind extensions after creation, which emits `session_start`. Default: true. */
  bind?: boolean;
  /** A custom UI context for `ctx.ui`. Default: the SDK's headless no-op UI. */
  uiContext?: ExtensionUIContext;
  /** Receives extension errors reported through `onError`. */
  errors?: ExtensionError[];
}

export interface Harness {
  agentDir: string;
  modelRuntime: ModelRuntime;
  faux: FauxProviderHandle;
  resourceLoader: DefaultResourceLoader;
  sessionManager: SessionManager;
  settingsManager: SettingsManager;
  session: AgentSession;
  /** Types of the session events seen so far, in order. */
  events: string[];
}

export async function createHarness(options: HarnessOptions = {}): Promise<Harness> {
  const agentDir = mkdtempSync(join(tmpdir(), "pi-agent-dev-"));
  const modelRuntime = await ModelRuntime.create({ authPath: join(agentDir, "auth.json"), modelsPath: null });
  const faux = fauxProvider(options.faux);
  modelRuntime.registerNativeProvider(faux.provider);
  const settingsManager = SettingsManager.inMemory({}, { projectTrusted: false });
  const resourceLoader = new DefaultResourceLoader({
    cwd: agentDir,
    agentDir,
    settingsManager,
    noExtensions: true,
    noSkills: true,
    noPromptTemplates: true,
    noThemes: true,
    noContextFiles: true,
    ...(options.systemPrompt === null ? {} : { systemPromptOverride: () => options.systemPrompt ?? "You are a test assistant." }),
    appendSystemPromptOverride: () => options.appendSystemPrompt ?? [],
    agentsFilesOverride: () => ({ agentsFiles: options.contextFiles ?? [] }),
    extensionFactories: options.factories ?? [],
  });
  await resourceLoader.reload();
  const sessionManager = SessionManager.inMemory(agentDir);
  const { session } = await createAgentSession({
    cwd: agentDir,
    agentDir,
    modelRuntime,
    model: faux.getModel(),
    resourceLoader,
    ...(options.tools ? { tools: options.tools } : {}),
    ...(options.noTools ? { noTools: options.noTools } : {}),
    sessionManager,
    settingsManager,
  });
  const events: string[] = [];
  session.subscribe((event) => events.push(event.type));
  if (options.bind !== false) {
    await session.bindExtensions({
      mode: "print",
      ...(options.uiContext ? { uiContext: options.uiContext } : {}),
      onError: (error) => {
        options.errors?.push(error);
      },
    });
  }
  return { agentDir, modelRuntime, faux, resourceLoader, sessionManager, settingsManager, session, events };
}

/** What the model received in the first request made after the call. */
export interface CapturedRequest {
  /** Rendered system prompt: the leading system message's content plus its sections. */
  system: string;
  /** Tools declared to the model. */
  toolNames: string[];
  /** Role of every message in the request. */
  roles: string[];
}

/** Scripts one model reply that records the request instead of answering, then returns `reply`. */
export function captureNextRequest(harness: Harness, reply = "ok"): CapturedRequest {
  const captured: CapturedRequest = { system: "", toolNames: [], roles: [] };
  harness.faux.setResponses([
    (context) => {
      captured.system = getCurrentSystemPrompt(context.messages);
      captured.toolNames = getCurrentTools(context.messages).map((tool) => tool.name);
      captured.roles = context.messages.map((message) => message.role);
      return fauxAssistantMessage(reply);
    },
  ]);
  return captured;
}
