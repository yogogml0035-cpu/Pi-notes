/**
 * The server patterns printed in references/server-integration.md. Keep this file identical to the document:
 * the tests import the same code the reader copies.
 */
import { lstatSync, mkdtempSync, rmSync, type Stats } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import type { Api, AssistantMessage, Model } from "@earendil-works/pi-ai";
import {
  type AgentSession,
  createAgentSession,
  DefaultResourceLoader,
  type ExtensionFactory,
  type ModelRuntime,
  SessionManager,
  SettingsManager,
} from "@earendil-works/pi-coding-agent";

export interface IsolatedSession {
  session: AgentSession;
  agentDir: string;
  /** Tells extensions the session is over (waiting at most `graceMs`), disposes it and deletes agentDir when that is
   *  the directory the factory made (see removeSessionDir). Calls that overlap share one attempt. An attempt that
   *  fails rejects and may be repeated; after a successful one, further calls do nothing. */
  dispose(graceMs?: number): Promise<void>;
}

const SHUTDOWN_GRACE_MS = 2000;
const SESSION_DIR_PREFIX = "pi-session-";

/** Deletes the session directory, and nothing else. The path is known by its shape, not by where it came from: it has
 *  to be an absolute path to a `pi-session-*` directory directly under `sessionRoot` (the OS temporary directory
 *  unless given), which is the only kind this file creates, and it may not be a symbolic link or a file. A recursive delete of a path that came from anywhere
 *  else can take a home directory with it, so the path is checked before anything is removed, and it is removed as it
 *  was checked, by the normalised path and not as the caller wrote it: written with a trailing slash, rmSync follows a
 *  symlink to a directory, so a link put in the directory's place after the check would be followed. Says whether the
 *  directory is gone afterwards (it may have been gone already); false means nothing was touched. */
export function removeSessionDir(agentDir: string, sessionRoot: string = tmpdir()): boolean {
  if (!isAbsolute(agentDir)) return false;
  const target = resolve(agentDir);
  if (dirname(target) !== resolve(sessionRoot) || !basename(target).startsWith(SESSION_DIR_PREFIX)) return false;
  let stat: Stats;
  try {
    stat = lstatSync(target);
  } catch (error) {
    // Nothing there is nothing to remove. Any other failure to look at the path is a failure to remove it.
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return true;
    throw error;
  }
  // lstat does not follow a link: a symlink to a directory is not a directory here.
  if (!stat.isDirectory()) return false;
  rmSync(target, { recursive: true, force: true });
  return true;
}

/** One session, one throwaway world. `modelRuntime` is shared process-wide; everything else is per session. */
export async function createIsolatedSession(
  modelRuntime: ModelRuntime,
  model: Model<Api>,
  factories: ExtensionFactory[],
  tools: string[] = [],
): Promise<IsolatedSession> {
  // The root is remembered as it was when the directory was made: the guard compares against it, not against whatever
  // the environment says when the session is disposed.
  const sessionRoot = tmpdir();
  const agentDir = mkdtempSync(join(sessionRoot, SESSION_DIR_PREFIX));
  let session: AgentSession | undefined;
  try {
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
      extensionFactories: factories,
    });
    await resourceLoader.reload();

    const created = await createAgentSession({
      cwd: agentDir,
      agentDir,
      modelRuntime,
      model,
      resourceLoader,
      tools, // also empty for tools registered by `factories`: name them here to expose them
      sessionManager: SessionManager.inMemory(agentDir),
      settingsManager,
    });
    session = created.session;
    // Loading problems do not throw; they are only reported here, before any extension is started.
    if (created.extensionsResult.errors.length > 0) throw new Error(`extension failed to load: ${created.extensionsResult.errors[0].error}`);
    await session.bindExtensions({ mode: "print", onError: (error) => console.error(error.event, error.error) });
    const live = session;

    let disposed = false;
    let notified = false;
    let attempt: Promise<void> | undefined;
    return {
      session,
      agentDir,
      dispose(graceMs = SHUTDOWN_GRACE_MS) {
        if (disposed) return Promise.resolve();
        attempt ??= (async () => {
          try {
            // A shutdown handler that never returns must not keep the session and its directory alive.
            if (!notified) {
              await giveUpAfter(live.extensionRunner.emit({ type: "session_shutdown", reason: "quit" }), graceMs);
              notified = true;
            }
          } finally {
            // Whatever the handlers did, the session is torn down.
            const failures: unknown[] = [];
            try {
              live.dispose();
            } catch (error) {
              failures.push(error);
            }
            // dispose() itself can throw (a session-resource cleanup that fails); the directory goes regardless. A
            // path the guard refuses is not a directory this file made, and is left alone: that is reported too, so
            // that a directory still standing never passes for a disposal that succeeded. When both went wrong,
            // neither failure may hide the other. A removal that itself throws (no permission, a directory that
            // would not go) is the second failure too.
            try {
              if (!removeSessionDir(agentDir, sessionRoot)) {
                failures.push(new Error(`the session directory was not removed: ${agentDir} is not a directory directly under ${sessionRoot}`));
              }
            } catch (error) {
              failures.push(error);
            }
            if (failures.length === 1) throw failures[0];
            if (failures.length > 1) throw new AggregateError(failures, failures.map((failure) => (failure instanceof Error ? failure.message : String(failure))).join("; "));
          }
          disposed = true;
        })();
        const current = attempt;
        // A failed attempt can be repeated: a later call starts a new one instead of waiting on the old rejection.
        current.catch(() => {
          if (attempt === current) attempt = undefined;
        });
        return current;
      },
    };
  } catch (error) {
    // A session that was created but could not be returned must not keep the timers and connections its extensions
    // opened in session_start. None of this may replace the original failure.
    if (session) {
      try {
        await giveUpAfter(session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" }), SHUTDOWN_GRACE_MS);
      } catch {
        // Extensions may not be bound at all.
      }
      try {
        session.dispose();
      } catch {
        // The original failure is what the caller needs.
      }
    }
    try {
      removeSessionDir(agentDir, sessionRoot);
    } catch {
      // The original failure matters more than a directory that could not be removed.
    }
    throw error;
  }
}

/** The run did not settle in time. Check `sessionUnusable` before reusing the session. */
export class RunTimedOutError extends Error {
  /** A snapshot taken when the deadline hit. True when the session must not be reused at that moment: a run is
   *  going (it has been asked to abort; a tool that ignores its abort signal keeps the session busy), or a compaction
   *  or a branch summary is in progress (not touched, it is not this text's), or the prompt has not started yet and
   *  will be aborted the moment the SDK starts it. False when the run had already settled and only its `agent_settled` handlers were
   *  still running. A session that was disposed looks like that last case and must not be reused either. */
  readonly sessionUnusable: boolean;
  constructor(message: string, sessionUnusable: boolean) {
    super(message);
    this.sessionUnusable = sessionUnusable;
  }
}

/** `prompt()` took the text without starting a run, so there is no reply to return. */
export class PromptNotStartedException extends Error {}

/** How long `runOnce` waits for `prompt()` to report a failure once the run is over without a reply. `prompt()`
 *  rejects right after the settle handlers returned; a rejection delayed further, behind a deferred run of another
 *  caller, is not waited for and the caller gets a generic error instead. */
const PROMPT_ERROR_GRACE_MS = 100;

/** Runs one prompt to completion and returns the final text. Resolves once this run's `agent_settled` reaches the
 *  subscribers, which is after the `agent_settled` extension handlers returned. Rejects when the SDK refuses the
 *  prompt, an extension command or an input handler takes it without a run, the run fails, is aborted, is cut off,
 *  ends on a terminated tool batch or exceeds `timeoutMs`, and when older messages are still queued. At the deadline
 *  a run that is going is asked to abort at once. A text that has not started yet is not aborted then (another
 *  caller's run may be the active one): it is aborted the moment the SDK starts it, on the Agent itself, which holds
 *  after `dispose()` too. The session must still emit events: on a disposed one every call runs into the deadline. */
export async function runOnce(session: AgentSession, text: string, timeoutMs: number): Promise<string> {
  const queued = session.pendingMessageCount;
  if (queued > 0) throw new Error(`${queued} message(s) queued from an earlier run would be answered together with this prompt; call clearQueue() first or resend them`);
  let chosen: string | undefined; // the last preflightResult report: how the SDK says what became of the text
  let decide!: (value: string) => void;
  const decided = new Promise<string>((resolve) => {
    decide = resolve;
  });
  let started = false;
  let settled = false;
  let aborted = false; // an abort during agent_before_settle leaves the last message's stopReason untouched
  let timedOut = false;
  let promptError: unknown; // why prompt() rejected, when it does
  let promptSettled = false;
  let notePromptSettled!: () => void;
  const promptOutcome = new Promise<void>((resolve) => {
    notePromptSettled = resolve;
  });
  let announceStart!: () => void;
  let announceSettled!: () => void;
  const runStarted = new Promise<void>((resolve) => {
    announceStart = resolve;
  });
  const runSettled = new Promise<void>((resolve) => {
    announceSettled = resolve;
  });
  const replies: AssistantMessage[] = [];
  // Text that outlived its deadline is stopped on the Agent's own `agent_start`. The session's event handling, which
  // `session.abort()` relies on to turn the abort request into `agent.abort()`, is switched off by dispose(); this
  // subscription is not. Between the SDK's report of `started` and `agent.prompt()` no other run can begin, so the
  // next `agent_start` belongs to this text.
  let stopNextStart = false;
  const stopNextRun = session.agent.subscribe((event) => {
    if (!stopNextStart || event.type !== "agent_start") return;
    stopNextStart = false;
    stopNextRun();
    session.agent.abort();
  });
  // The reply comes from this run's events, not from session.messages: a prompt that was handled before starting
  // leaves the previous reply as the last one, and overflow recovery can drop a failed message from that view.
  const unsubscribe = session.subscribe((event) => {
    // Text sent while agent_settled handlers still run is deferred behind what was deferred before it, and those
    // earlier runs start first. "started" is reported right before this run's own agent_start.
    if (chosen === undefined) return;
    if (!started) {
      if (event.type === "agent_start") {
        started = true;
        announceStart();
      }
      return;
    }
    if (event.type === "agent_settled" && !settled) {
      settled = true;
      aborted = event.aborted;
      announceSettled();
      return;
    }
    if (!settled && event.type === "message_end" && event.message.role === "assistant") replies.push(event.message);
  });
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      // Which window the deadline hit decides what can still be stopped. A run of another caller is never touched.
      timedOut = true;
      let advice: string;
      let sessionUnusable: boolean;
      if (chosen !== "started") {
        // The SDK has not announced a start in this caller's name: the session deferred the text, or an input
        // handler, an extension command or a before_agent_start handler is still holding it. Either way there is no
        // run of this text to abort yet; it is stopped the moment its start is announced, before the first request.
        advice = "the prompt has not started: the session deferred it, or an input handler, an extension command or a before_agent_start handler is still holding it. It is aborted the moment it starts; do not send the text again";
        sessionUnusable = true;
      } else if (session.isStreaming) {
        // The run is going (or still inside its settle boundary). abort() is cooperative and may never settle, so
        // it is started but not awaited.
        session.abort().catch(() => undefined);
        advice = "the run was still going and has been asked to abort; a tool that ignores its abort signal keeps the session busy, so dispose the session before reusing it";
        sessionUnusable = true;
      } else if (session.isCompacting) {
        // The run is over. A compaction or a branch summary is in progress, started by an agent_settled handler or
        // another caller; it is not this text's, so it is left alone.
        advice = "the run had settled, but a compaction or a branch summary is in progress and was not touched; the session can be reused once it ends, or disposed";
        sessionUnusable = true;
      } else {
        // The run is over; only its agent_settled handlers may still be running. A session that no longer emits
        // events because it was disposed looks the same from here.
        advice = "the run had settled; the session can be reused once the agent_settled handlers return. A disposed session looks the same and must not be reused";
        sessionUnusable = false;
      }
      reject(new RunTimedOutError(`run timed out after ${timeoutMs} ms; ${advice}`, sessionUnusable));
    }, timeoutMs);
  });
  let refuse!: (error: unknown) => void;
  const refused = new Promise<never>((_resolve, reject) => {
    refuse = reject;
  });
  try {
    // prompt() is used for its rejections only. When it resolves says nothing about this run: without any run when
    // an extension command or an input handler took the text, before the run starts when the text was deferred, and
    // only after runs that a settled hook started afterwards. A rejection that comes after this call has returned
    // (a deferred prompt of another caller failing during this run's settle dispatch) has a handler here, so it
    // does not surface as an unhandled rejection.
    session
      .prompt(text, {
        preflightResult: (value) => {
          chosen = value;
          decide(value);
          if (!timedOut) return;
          if (value === "started") {
            // "started" is reported once the run is marked active and before the first model request. The abort is
            // asked of the session and, for a session that was disposed meanwhile, armed on the Agent.
            stopNextStart = true;
            session.abort().catch(() => undefined);
          } else {
            stopNextRun();
          }
        },
      })
      .then(
        () => {
          promptSettled = true;
          notePromptSettled();
        },
        (error: unknown) => {
          promptError = error;
          promptSettled = true;
          notePromptSettled();
          // prompt() is over for this text: no run of it can start any more, so the guard on the Agent has nothing
          // left to stop and must not wait for anybody else's agent_start.
          stopNextStart = false;
          stopNextRun();
          refuse(error);
        },
      );
    await Promise.race([decided, refused, timeout]);
    // Deferred text is reported the same way once its turn comes.
    if (chosen !== "started") throw new PromptNotStartedException("an extension command or an input handler took the prompt, so there is no new reply to return");
    await Promise.race([runStarted, refused, timeout]);
    await Promise.race([runSettled, refused, timeout]);
  } finally {
    clearTimeout(timer);
    unsubscribe();
    // A text that has not been announced yet keeps its guard on the Agent. It is released by the preflight report that
    // says the text will not run, by a rejection of prompt(), or by the `agent_start` it stops. A text whose holder
    // never returns keeps it: the guard is then not armed and aborts nothing.
    if (!timedOut || chosen !== undefined) stopNextRun();
  }
  if (aborted || replies.at(-1)?.stopReason === "aborted") throw new Error("run was aborted");
  const last = replies.at(-1);
  if (!last) {
    // prompt() reports a failure only after the settle handlers returned, which is after this caller saw
    // agent_settled. Give it a short, bounded moment so its reason is thrown instead of a generic one.
    let grace: NodeJS.Timeout | undefined;
    if (!promptSettled) {
      await Promise.race([promptOutcome, new Promise<void>((resolve) => {
        grace = setTimeout(resolve, PROMPT_ERROR_GRACE_MS);
      })]);
    }
    clearTimeout(grace);
    throw promptError ?? new Error("run produced no assistant message");
  }
  if (last.stopReason === "error") throw new Error(last.errorMessage ?? "model error");
  if (last.stopReason === "length") throw new Error("reply was cut off at the model output limit");
  // A tool batch that was terminated stops the run without a final assistant message.
  if (last.content.some((block) => block.type === "toolCall")) throw new Error("run ended on a terminated tool batch, without a final assistant message");
  return last.content.flatMap((block) => (block.type === "text" ? [block.text] : [])).join("");
}

/** Resolves when `promise` settles or `ms` has passed, whichever comes first. A rejection is not an error here. */
export function giveUpAfter(promise: Promise<unknown>, ms: number): Promise<void> {
  let timer: NodeJS.Timeout | undefined;
  const clock = new Promise<void>((resolve) => {
    timer = setTimeout(resolve, ms);
    // When the promise wins, the clock must not keep the process alive until it fires.
    timer.unref();
  });
  return Promise.race([
    promise.then(
      () => undefined,
      () => undefined,
    ),
    clock,
  ]).finally(() => clearTimeout(timer));
}

/** Stops every session that is in `sessions` when called, each within `graceMs`, and waits at most `graceMs` for
 *  credential writes to land, in parallel. It does not delete per-session directories: their owner does that. */
export async function shutdown(sessions: Map<string, AgentSession>, modelRuntime: ModelRuntime, graceMs: number): Promise<void> {
  await Promise.all([
    ...[...sessions.values()].map(async (session) => {
      const deadline = Date.now() + graceMs;
      // A tool or an extension handler that never returns would otherwise keep the process alive forever. The first
      // half of the budget goes to stopping the run; the rest is left for the shutdown handlers, which flush buffers
      // and close connections and must not be starved by a tool that ignores its abort signal.
      await giveUpAfter(session.abort(), Math.max(0, deadline - graceMs / 2 - Date.now()));
      await giveUpAfter(session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" }), Math.max(0, deadline - Date.now()));
      try {
        // A session that fails to tear down (a session-resource cleanup that throws) must not stop the others.
        session.dispose();
      } catch {
        // A session-resource cleanup error does not go through the extension error listener; log it here if it
        // matters. Nothing more can be done during exit.
      }
    }),
    // An unfinished credential write (a background OAuth refresh) must not hold up the exit either.
    giveUpAfter(modelRuntime.settleCredentialWrites(), graceMs),
  ]);
  sessions.clear();
}

/** Refuses to start when a runtime offers a provider that is not in `expected`, or, for each entry of `keys`
 *  (provider id → the key the host injected), when the runtime would use a different key for it: the process
 *  environment can supply a same-named provider, which the list alone lets through. */
export async function assertOnlyProviders(
  runtime: ModelRuntime,
  expected: readonly string[],
  keys: Readonly<Record<string, string>> = {},
): Promise<void> {
  await runtime.refresh({ allowNetwork: false });
  const offered = new Set(runtime.getAvailableSnapshot().map((model) => model.provider));
  const problems = [...offered].filter((provider) => !expected.includes(provider)).map((provider) => `${provider} is not in the expected list (${runtime.getProviderAuthStatus(provider).source ?? "unknown source"})`);
  for (const [provider, key] of Object.entries(keys)) {
    const auth = await runtime.getAuth(provider);
    if (auth?.auth.apiKey !== key) {
      problems.push(`${provider} would not use the injected key (${auth ? (runtime.getProviderAuthStatus(provider).source ?? "unknown source") : "no credential"})`);
    }
  }
  if (problems.length > 0) throw new Error(`credential check failed: ${problems.join("; ")}`);
}
