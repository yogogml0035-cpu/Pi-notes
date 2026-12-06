// What a long-running host must not get wrong, as found by the adversarial review. The server patterns themselves
// (createIsolatedSession, runOnce, shutdown) live in server-kit.ts, which is the code printed in server-integration.md.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, delimiter, dirname, join } from "node:path";
import { syncBuiltinESMExports } from "node:module";
import { mock, test } from "node:test";
import { fileURLToPath } from "node:url";
import { fauxAssistantMessage, fauxProvider, fauxToolCall, registerSessionResourceCleanup } from "@earendil-works/pi-ai";
import type { AgentSession, ExtensionError, ExtensionFactory } from "@earendil-works/pi-coding-agent";
import { createAgentSessionServices, DefaultResourceLoader, ModelRuntime, SettingsManager } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { createHarness, type Harness } from "./kit.ts";
import { assertOnlyProviders, createIsolatedSession, giveUpAfter, PromptNotStartedException, removeSessionDir, RunTimedOutError, runOnce, shutdown } from "./server-kit.ts";

test("the session factory deletes only a pi-session-* directory directly under the OS temporary directory, which is the kind it makes", async () => {
  const { runtime, faux } = await fauxRuntime();
  const isolated = await createIsolatedSession(runtime, faux.getModel(), []);
  const made = isolated.agentDir;
  assert.equal(basename(made).startsWith("pi-session-"), true, "the factory's own directory carries the prefix");

  // A path that merely looks like one, or lies somewhere else, is not touched. Nothing outside what this test made
  // itself is handed to the function, so that a broken guard cannot take anything else with it.
  const nested = mkdtempSync(join(made, "pi-session-nested-"));
  const otherPrefix = mkdtempSync(join(tmpdir(), "dg-not-a-session-"));
  const middle = mkdtempSync(join(tmpdir(), "dg-vendor-pi-session-"));
  const file = join(tmpdir(), `pi-session-file-${process.pid}`);
  writeFileSync(file, "not a directory");
  const victim = mkdtempSync(join(tmpdir(), "dg-not-a-session-"));
  writeFileSync(join(victim, "secret.txt"), "must survive");
  const link = join(tmpdir(), `pi-session-link-${process.pid}`);
  symlinkSync(victim, link);
  try {
    assert.equal(removeSessionDir(nested), false, "a directory with the prefix that is not directly under the temp directory");
    assert.equal(existsSync(nested), true);
    assert.equal(removeSessionDir(otherPrefix), false, "a directory directly under the temp directory that lacks the prefix");
    assert.equal(existsSync(otherPrefix), true);
    assert.equal(removeSessionDir(middle), false, "a directory whose name carries the prefix in its middle");
    assert.equal(existsSync(middle), true);
    assert.equal(removeSessionDir(file), false, "a file with the prefix");
    assert.equal(existsSync(file), true);
    // rmSync follows a symlink to a directory that is written with a trailing slash: until the seventh review the
    // guard read the path one way and rmSync another, and a call like the next one removed what the link pointed to.
    assert.equal(removeSessionDir(`${link}/`), false, "a symlink to another directory, written with a trailing slash");
    assert.equal(existsSync(join(victim, "secret.txt")), true, "what it points to is untouched");
    assert.equal(existsSync(link), true, "the link itself is not the factory's directory either");
    assert.equal(removeSessionDir(link), false, "the same symlink without the slash");
    assert.equal(existsSync(join(victim, "secret.txt")), true);
    assert.equal(removeSessionDir(""), false, "an empty path");
    assert.equal(removeSessionDir(basename(made)), false, "a relative path, although it names the factory's directory");
    assert.equal(removeSessionDir(join(tmpdir(), `pi-session-gone-${process.pid}`)), true, "a path where nothing is: nothing to remove, and nothing touched");
    // A relative path is read from the current directory. Moved next to the factory's directory, the same relative
    // name leads straight to it (the root is given as the real path, because the current directory is reported as
    // one), so only the absolute-path rule can be what refuses it.
    const root = realpathSync(tmpdir());
    const cwd = process.cwd();
    try {
      process.chdir(root);
      assert.equal(removeSessionDir(`./${basename(made)}`, root), false, "a relative path from a directory where it leads to the factory's directory");
    } finally {
      process.chdir(cwd);
    }
    assert.equal(existsSync(made), true, "and the directory is still there");
  } finally {
    for (const path of [otherPrefix, middle, file, link, victim]) rmSync(path, { recursive: true, force: true });
  }

  // The same path as the factory spells it, with a trailing slash: one normalised path is checked and removed.
  assert.equal(removeSessionDir(`${made}/`), true, "the directory the factory made is removed");
  assert.equal(existsSync(made), false);
  await isolated.dispose();
  await isolated.dispose();
  assert.equal(existsSync(made), false, "dispose() finds nothing left to remove and still resolves, twice");
});

test("the session factory removes the directory it checked, not the one the path names as written when it goes up through a symbolic link", () => {
  // resolve() folds `link/..` into the link's own parent on paper, so root/link/../x is checked as root/x. Given the
  // same text as written, rmSync follows the link first and removes another directory (the probe behind this test
  // watched it happen on this machine), so the delete has to go by the checked path. The path is built by joining the
  // pieces with a string: path.join() would fold `..` away before the function ever saw it.
  const name = `pi-session-${process.pid}`;
  const outside = mkdtempSync(join(tmpdir(), "dg-not-a-session-"));
  const through = join(outside, "through");
  mkdirSync(through);
  const victim = join(outside, name);
  mkdirSync(victim);
  writeFileSync(join(victim, "secret.txt"), "must survive");
  const root = mkdtempSync(join(tmpdir(), "dg-root-"));
  symlinkSync(through, join(root, "link"));
  const checked = join(root, name);
  mkdirSync(checked);
  try {
    assert.equal(removeSessionDir(`${root}/link/../${name}`, root), true);
    assert.equal(existsSync(checked), false, "the directory the checks read is the one removed");
    assert.equal(existsSync(join(victim, "secret.txt")), true, "the directory the path names once the link is followed is untouched");
  } finally {
    for (const path of [root, outside]) rmSync(path, { recursive: true, force: true });
  }
});

test("the session factory does not follow a link put in the directory's place after the check, although the path was written with a trailing slash", () => {
  // Between the check and the delete there is a window. It is entered here by hand: the look at the path answers for
  // the directory and swaps it for a link first. node's named exports are live bindings, which is what carries the
  // swap into the function under test; both the binding and the function are put back before the test ends.
  const victim = mkdtempSync(join(tmpdir(), "dg-not-a-session-"));
  writeFileSync(join(victim, "secret.txt"), "must survive");
  const made = mkdtempSync(join(tmpdir(), "pi-session-"));
  const look = fs.lstatSync as (path: fs.PathLike) => fs.Stats;
  let swaps = 0;
  const swap = (path: fs.PathLike) => {
    const stat = look(path);
    rmSync(made, { recursive: true, force: true });
    symlinkSync(victim, made);
    swaps += 1;
    return stat;
  };
  mock.method(fs, "lstatSync", swap as unknown as typeof fs.lstatSync);
  syncBuiltinESMExports();
  try {
    assert.equal(removeSessionDir(`${made}/`), true);
    assert.equal(swaps, 1, "the window was entered: the directory was swapped between the check and the delete");
    assert.equal(existsSync(join(victim, "secret.txt")), true, "what the link points to is untouched");
    assert.equal(existsSync(made), false, "the link in the directory's place is removed, and nothing behind it");
  } finally {
    mock.restoreAll();
    syncBuiltinESMExports();
    rmSync(victim, { recursive: true, force: true });
  }
});

test("dispose() still removes its directory when TMPDIR has changed since the session was made", async () => {
  // The guard compares against the root the directory was made under, which the factory remembers; reading the
  // environment again at disposal time would refuse the directory and leave it behind without a word.
  const roots = [mkdtempSync(join(tmpdir(), "dg-root-a-")), mkdtempSync(join(tmpdir(), "dg-root-b-"))];
  const { runtime, faux } = await fauxRuntime();
  const previous = process.env.TMPDIR;
  process.env.TMPDIR = roots[0];
  let isolated: Awaited<ReturnType<typeof createIsolatedSession>> | undefined;
  try {
    isolated = await createIsolatedSession(runtime, faux.getModel(), []);
    assert.equal(dirname(isolated.agentDir), roots[0], "the directory is made under the temporary directory of that moment");
    process.env.TMPDIR = roots[1];
    await isolated.dispose();
    assert.equal(existsSync(isolated.agentDir), false, "disposed under another TMPDIR: the directory is removed all the same");
  } finally {
    if (previous === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = previous;
    await isolated?.dispose();
    for (const root of roots) rmSync(root, { recursive: true, force: true });
  }
});

test("dispose() refuses a session directory that is no longer a directory it can remove, and rejects instead of reporting success", async () => {
  const { runtime, faux } = await fauxRuntime();
  let cleanups = 0;
  let unregister = () => {};
  const registering: ExtensionFactory = (pi) => {
    pi.on("session_start", () => {
      unregister = registerSessionResourceCleanup(() => {
        cleanups += 1;
      });
    });
  };
  const isolated = await createIsolatedSession(runtime, faux.getModel(), [registering]);
  const victim = mkdtempSync(join(tmpdir(), "dg-not-a-session-"));
  writeFileSync(join(victim, "secret.txt"), "must survive");
  try {
    // The factory's directory goes the way the factory removes it; a link to another directory takes its place.
    assert.equal(removeSessionDir(isolated.agentDir), true);
    symlinkSync(victim, isolated.agentDir);
    await assert.rejects(isolated.dispose(), /the session directory was not removed/);
    // A cleanup registered in session_start only runs from dispose(): the session was torn down, not just left.
    assert.equal(cleanups, 1, "the session itself is torn down all the same");
    assert.equal(existsSync(join(victim, "secret.txt")), true, "what the link points to is untouched");
    assert.equal(lstatSync(isolated.agentDir).isSymbolicLink(), true, "and so is the link");
    assert.equal(isolated.session.isIdle, true, "and the session is idle, as it was before");
  } finally {
    unregister();
    rmSync(isolated.agentDir, { force: true });
    rmSync(victim, { recursive: true, force: true });
  }
});

test("dispose() reports a teardown that throws and a removal that throws together, so that neither hides the other", async () => {
  // The guard accepts the directory and the removal itself fails: that failure is reported next to the teardown's,
  // not instead of it. The removal is made to fail where the fixture calls it, through the named import it uses.
  const { runtime, faux } = await fauxRuntime();
  const isolated = await createIsolatedSession(runtime, faux.getModel(), []);
  const target = isolated.session.sessionId;
  const unregister = registerSessionResourceCleanup((sessionId) => {
    if (sessionId === target) throw new Error("cleanup boom");
  });
  const remove = fs.rmSync;
  mock.method(
    fs,
    "rmSync",
    ((path: fs.PathLike, options?: fs.RmOptions) => {
      if (String(path) === isolated.agentDir) throw Object.assign(new Error("EACCES: permission denied"), { code: "EACCES" });
      return remove(path, options);
    }) as unknown as typeof fs.rmSync,
  );
  syncBuiltinESMExports();
  try {
    await assert.rejects(
      isolated.dispose(),
      (error: unknown) => error instanceof AggregateError && error.errors.length === 2 && /Failed to cleanup session resources/.test(error.message) && /EACCES/.test(error.message),
      "the caller gets both failures",
    );
    assert.equal(existsSync(isolated.agentDir), true, "the directory is still there, and the rejection said so");
  } finally {
    mock.restoreAll();
    syncBuiltinESMExports();
    unregister();
    rmSync(isolated.agentDir, { recursive: true, force: true });
  }
  await isolated.dispose();
  assert.equal(existsSync(isolated.agentDir), false, "once the removal works again, a repeated call finishes the job");
});

test("dispose() reports a teardown that throws and a directory it cannot remove together, so that neither hides the other", async () => {
  const { runtime, faux } = await fauxRuntime();
  const isolated = await createIsolatedSession(runtime, faux.getModel(), []);
  const victim = mkdtempSync(join(tmpdir(), "dg-not-a-session-"));
  writeFileSync(join(victim, "secret.txt"), "must survive");
  const target = isolated.session.sessionId;
  const unregister = registerSessionResourceCleanup((sessionId) => {
    if (sessionId === target) throw new Error("cleanup boom");
  });
  try {
    assert.equal(removeSessionDir(isolated.agentDir), true);
    symlinkSync(victim, isolated.agentDir);
    await assert.rejects(isolated.dispose(), (error: unknown) => error instanceof AggregateError && error.errors.length === 2 && /Failed to cleanup session resources/.test(error.message) && /the session directory was not removed/.test(error.message), "both failures are in what the caller gets");
    assert.equal(existsSync(join(victim, "secret.txt")), true, "the link's target is untouched");
    assert.equal(lstatSync(isolated.agentDir).isSymbolicLink(), true, "and the link still stands: the refusal said so");
  } finally {
    unregister();
    rmSync(isolated.agentDir, { force: true });
    rmSync(victim, { recursive: true, force: true });
  }
});

async function fauxRuntime() {
  const runtime = await ModelRuntime.create({ authPath: join(mkdtempSync(join(tmpdir(), "pi-runtime-")), "auth.json"), modelsPath: null });
  const faux = fauxProvider();
  runtime.registerNativeProvider(faux.provider);
  return { runtime, faux };
}

/** Waits for `promise` to settle, giving up after `ms`. The timer is cleared once the race is over. */
async function settleWithin(promise: Promise<unknown>, ms: number): Promise<void> {
  let timer: NodeJS.Timeout | undefined;
  try {
    await Promise.race([promise, new Promise<void>((resolve) => {
      timer = setTimeout(resolve, ms);
    })]);
  } finally {
    clearTimeout(timer);
  }
}

async function waitFor(condition: () => boolean, label: string): Promise<void> {
  for (let attempt = 0; attempt < 400; attempt += 1) {
    if (condition()) return;
    await new Promise((settle) => setTimeout(settle, 5));
  }
  throw new Error(`timed out waiting for ${label}`);
}

function messageRoles(session: AgentSession): string[] {
  return session.sessionManager
    .getEntries()
    .filter((entry) => entry.type === "message")
    .map((entry) => (entry.type === "message" ? entry.message.role : ""));
}

test("a subscriber that throws makes prompt() reject, skips the later subscribers for that event, and leaves the message out of the session entries", async () => {
  const { runtime, faux } = await fauxRuntime();
  faux.setResponses([fauxAssistantMessage("first reply")]);
  const isolated = await createIsolatedSession(runtime, faux.getModel(), []);
  const rolesSeenByLater: string[] = [];
  isolated.session.subscribe((event) => {
    if (event.type === "message_end" && event.message.role === "assistant") throw new Error("subscriber boom");
  });
  isolated.session.subscribe((event) => {
    if (event.type === "message_end") rolesSeenByLater.push(event.message.role);
  });

  await assert.rejects(isolated.session.prompt("hi"), /subscriber boom/);

  assert.deepEqual(rolesSeenByLater, ["system", "user"], "the later subscriber never saw the assistant message_end");
  assert.deepEqual(messageRoles(isolated.session), ["system", "user"], "the assistant message was not written to the session");
  const agentState = isolated.session.messages.filter((message) => message.role === "assistant");
  assert.deepEqual(
    agentState.map((message) => [message.stopReason, message.errorMessage ?? null]),
    [["stop", null], ["error", "subscriber boom"]],
    "the agent state keeps the finished reply and adds an error message, so it no longer matches the session",
  );
  await isolated.dispose();
});

test("what a throwing subscriber does depends on the event: message_start and message_end reject prompt(), agent_end does both, most other events end the run as an error reply, agent_settled is absorbed", async () => {
  // event, whether the model calls a tool first, what prompt() does, the last assistant message's stopReason and
  // errorMessage ("none" when there is no assistant message), the roles persisted in the session entries
  const cases: Array<[string, boolean, "rejected" | "resolved", string, string | null, string[]]> = [
    ["message_start", false, "rejected", "none", null, ["system", "user"]],
    ["message_end", false, "rejected", "error", "boom at message_end", ["system", "user"]],
    ["agent_start", false, "resolved", "error", "boom at agent_start", ["assistant"]],
    ["turn_start", false, "resolved", "error", "boom at turn_start", ["assistant"]],
    ["message_update", false, "resolved", "error", "boom at message_update", ["system", "user", "assistant"]],
    ["tool_execution_start", true, "resolved", "error", "boom at tool_execution_start", ["system", "user", "assistant", "assistant"]],
    ["tool_execution_update", true, "resolved", "error", "boom at tool_execution_update", ["system", "user", "assistant", "assistant"]],
    ["tool_execution_end", true, "resolved", "error", "boom at tool_execution_end", ["system", "user", "assistant", "assistant"]],
    ["agent_end", false, "rejected", "error", "boom at agent_end", ["system", "user", "assistant", "assistant"]],
    ["agent_settled", false, "rejected", "stop", null, ["system", "user", "assistant"]],
  ];
  const noop: ExtensionFactory = (pi) => {
    pi.registerTool({
      name: "noop",
      label: "Noop",
      description: "Reports progress, then does nothing.",
      parameters: Type.Object({}),
      execute: async (_id, _params, _signal, onUpdate) => {
        onUpdate?.({ content: [{ type: "text", text: "half" }], details: {} });
        return { content: [{ type: "text", text: "ok" }], details: {} };
      },
    });
  };
  for (const [type, withTool, promptOutcome, stop, message, persisted] of cases) {
    const h = await createHarness(withTool ? { factories: [noop], tools: ["noop"] } : {});
    // For the two message events the throw is on the assistant message; the system and user ones pass.
    h.session.subscribe((event) => {
      if (event.type === type && (!type.startsWith("message_") || ("message" in event && event.message.role === "assistant"))) {
        throw new Error(`boom at ${type}`);
      }
    });
    h.faux.setResponses(withTool ? [fauxAssistantMessage([fauxToolCall("noop", {})]), fauxAssistantMessage("after tool")] : [fauxAssistantMessage("plain reply")]);

    let outcome = "resolved";
    await h.session.prompt("hi").then(
      () => undefined,
      (error: unknown) => {
        outcome = `rejected: ${error instanceof Error ? error.message : String(error)}`;
      },
    );

    assert.equal(outcome, promptOutcome === "rejected" ? `rejected: boom at ${type}` : "resolved", type);
    const last = h.session.messages.findLast((reply) => reply.role === "assistant");
    assert.equal(last?.role === "assistant" ? last.stopReason : "none", stop, type);
    assert.equal(last?.role === "assistant" ? (last.errorMessage ?? null) : null, message, type);
    if (stop === "error") {
      const texts = last?.role === "assistant" ? (last.content as Array<{ type: string; text?: string }>).map((block) => block.text ?? "") : ["not an assistant message"];
      assert.deepEqual(texts, [""], `${type}: the error reply the agent makes carries one empty text block, no text`);
    }
    assert.deepEqual(messageRoles(h.session), persisted, type);
    h.session.dispose();
  }
});

test("a subscriber that returns a rejecting promise does not fail the run; the rejection is unhandled", async () => {
  // node:test fails the whole run on an unhandled rejection, so the subscriber runs in a plain child process.
  const child = spawnSync(process.execPath, [join(import.meta.dirname, "fixtures", "unhandled-subscriber.ts")], { encoding: "utf8" });
  assert.equal(child.status, 0, child.stderr);

  assert.deepEqual(JSON.parse(child.stdout.trim()), { outcome: "resolved", unhandled: ["async listener failure"] });
});

test("runOnce still times out when a tool ignores the abort signal; the session stays busy until the tool returns", async () => {
  const { runtime, faux } = await fauxRuntime();
  faux.setResponses([fauxAssistantMessage([fauxToolCall("hang", {})]), fauxAssistantMessage("done")]);
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const hanging: ExtensionFactory = (pi) => {
    pi.registerTool({
      name: "hang",
      label: "Hang",
      description: "Waits until released, whatever the signal says.",
      parameters: Type.Object({}),
      execute: async () => {
        await gate;
        return { content: [{ type: "text", text: "released" }], details: {} };
      },
    });
  };
  const isolated = await createIsolatedSession(runtime, faux.getModel(), [hanging], ["hang"]);

  await assert.rejects(runOnce(isolated.session, "hi", 100), (error: unknown) => error instanceof RunTimedOutError);
  assert.equal(isolated.session.isIdle, false, "the run is still going: this session must be disposed, not reused");

  release();
  await waitFor(() => isolated.session.isIdle, "the run to finish after the tool returned");
  await isolated.dispose();
});

test("runOnce refuses to return the previous turn's answer when an input handler takes the prompt without starting a run", async () => {
  const { runtime, faux } = await fauxRuntime();
  faux.setResponses([fauxAssistantMessage("first answer"), fauxAssistantMessage("second answer")]);
  const handled = new Set(["swallow"]);
  const inputGuard: ExtensionFactory = (pi) => {
    pi.on("input", (event) => (handled.has(event.text) ? { action: "handled" } : { action: "continue" }));
  };
  const isolated = await createIsolatedSession(runtime, faux.getModel(), [inputGuard]);

  assert.equal(await runOnce(isolated.session, "first", 5_000), "first answer");
  await assert.rejects(runOnce(isolated.session, "swallow", 5_000), (error: unknown) => error instanceof PromptNotStartedException);
  assert.equal(await runOnce(isolated.session, "second", 5_000), "second answer");
  await isolated.dispose();
});

test("shutdown() finishes and notifies extensions even when a tool ignores the abort signal", async () => {
  const { runtime, faux } = await fauxRuntime();
  faux.setResponses([fauxAssistantMessage([fauxToolCall("hang", {})]), fauxAssistantMessage("done")]);
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const notified: string[] = [];
  const hanging: ExtensionFactory = (pi) => {
    pi.registerTool({
      name: "hang",
      label: "Hang",
      description: "Waits until released, whatever the signal says.",
      parameters: Type.Object({}),
      execute: async () => {
        await gate;
        return { content: [{ type: "text", text: "released" }], details: {} };
      },
    });
    pi.on("session_shutdown", (event) => {
      notified.push(event.reason);
    });
  };
  const isolated = await createIsolatedSession(runtime, faux.getModel(), [hanging], ["hang"]);
  const running = isolated.session.prompt("hi");
  await waitFor(() => !isolated.session.isIdle, "the run to reach the hanging tool");
  const sessions = new Map([["one", isolated.session]]);

  await shutdown(sessions, runtime, 50);

  assert.deepEqual(notified, ["quit"]);
  assert.equal(sessions.size, 0);

  release();
  await settleWithin(running.catch(() => undefined), 2_000);
  rmSync(isolated.agentDir, { recursive: true, force: true });
});

test("createIsolatedSession removes its directory when initialization fails, and reports a load error instead of ignoring it", async () => {
  const { runtime, faux } = await fauxRuntime();

  const before = sessionDirectories();
  // A factory that throws is reported, not thrown: without the check the session would silently run without it.
  const throwing: ExtensionFactory = () => {
    throw new Error("factory boom");
  };
  await assert.rejects(createIsolatedSession(runtime, faux.getModel(), [throwing]), /extension failed to load: factory boom/);
  // An option the SDK rejects throws out of createAgentSession.
  await assert.rejects(createIsolatedSession(runtime, faux.getModel(), [], ["read", "+bash"]), /Invalid tools option/);

  assert.deepEqual(sessionDirectories().filter((name) => !before.includes(name)), [], "no session directory was left behind");
});

// Session directories that exist right now. The temporary directory is shared, so tests compare before and after.
function sessionDirectories(): string[] {
  return readdirSync(tmpdir()).filter((name) => name.startsWith("pi-session-"));
}

test("the five discovery switches do not stop reload() from running the installer for packages declared in settings", async () => {
  const base = mkdtempSync(join(tmpdir(), "dg-installer-"));
  const log = join(base, "installer.log");
  const shim = join(base, "fake-npm");
  writeFileSync(shim, `#!/bin/sh\necho CALLED >> ${JSON.stringify(log)}\nexit 1\n`);
  chmodSync(shim, 0o755);
  const settingsManager = SettingsManager.inMemory({ packages: ["npm:dg-package-that-does-not-exist"], npmCommand: [shim] }, { projectTrusted: false });
  const resourceLoader = new DefaultResourceLoader({
    cwd: base,
    agentDir: base,
    settingsManager,
    noExtensions: true,
    noSkills: true,
    noPromptTemplates: true,
    noThemes: true,
    noContextFiles: true,
  });

  await resourceLoader.reload();

  assert.equal(existsSync(log), true, "the installer declared in settings ran although every discovery switch is on");
  const warnings = JSON.stringify(resourceLoader.getExtensions().warnings ?? []);
  assert.match(warnings, /failed to install/i);
  rmSync(base, { recursive: true, force: true });
});

test("a runtime whose auth file is empty still reports a provider as configured when its key is in the process environment", async () => {
  const previous = process.env.ANTHROPIC_API_KEY;
  try {
    const makeRuntime = async () => {
      const runtime = await ModelRuntime.create({ authPath: join(mkdtempSync(join(tmpdir(), "pi-runtime-")), "auth.json"), modelsPath: null });
      await runtime.refresh({ allowNetwork: false });
      return runtime;
    };
    delete process.env.ANTHROPIC_API_KEY;
    const clean = await makeRuntime();
    assert.equal(clean.hasConfiguredAuth("anthropic"), false);
    await assertOnlyProviders(clean, []);

    process.env.ANTHROPIC_API_KEY = "sk-ambient-value-for-test";
    const tenant = await makeRuntime();
    assert.equal(tenant.hasConfiguredAuth("anthropic"), true, "the key came from the environment, not from the tenant's auth file");
    assert.equal(tenant.getProviderAuthStatus("anthropic").source, "environment");
    await assert.rejects(assertOnlyProviders(tenant, []), /credential check failed: anthropic is not in the expected list \(environment\)/);
    // The list alone lets a same-named provider through. Naming the key the host injected catches the substitution.
    await assertOnlyProviders(tenant, ["anthropic"]);
    const keys = { anthropic: "sk-tenant-value-for-test" };
    await assert.rejects(assertOnlyProviders(tenant, ["anthropic"], keys), /anthropic would not use the injected key \(environment\)/);
    // With the tenant's key in place the same check passes; a provider without any credential is reported as well.
    tenant.setRuntimeApiKey("anthropic", keys.anthropic);
    await tenant.refresh({ allowNetwork: false });
    await assertOnlyProviders(tenant, ["anthropic"], keys);
    await assert.rejects(assertOnlyProviders(tenant, ["anthropic"], { ...keys, openai: "sk-never-injected" }), /openai would not use the injected key \(no credential\)/);
    // A provider outside the list is still reported, with the source the SDK records for it.
    tenant.setRuntimeApiKey("openai", "sk-runtime-value-for-test");
    await tenant.refresh({ allowNetwork: false });
    assert.equal(tenant.getProviderAuthStatus("openai").source, "runtime");
    await assert.rejects(assertOnlyProviders(tenant, ["anthropic"]), /openai is not in the expected list \(runtime\)/);
  } finally {
    if (previous === undefined) delete process.env.ANTHROPIC_API_KEY;
    else process.env.ANTHROPIC_API_KEY = previous;
  }
});

test("ModelRuntime.create() without authPath creates an empty auth.json and a models-store.json in the default agent directory", async () => {
  const previous = process.env.PI_CODING_AGENT_DIR;
  const agentDir = mkdtempSync(join(tmpdir(), "dg-default-agent-"));
  try {
    process.env.PI_CODING_AGENT_DIR = agentDir;
    const authPath = join(agentDir, "auth.json");
    const storePath = join(agentDir, "models-store.json");
    assert.equal(existsSync(authPath), false);
    assert.equal(existsSync(storePath), false);

    await ModelRuntime.create();

    assert.equal(existsSync(authPath), true, "the default call creates the file, it does not only read it");
    assert.deepEqual(JSON.parse(readFileSync(authPath, "utf8")), {});
    assert.equal(existsSync(storePath), true, "the model catalog cache is created next to it");
  } finally {
    if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previous;
    rmSync(agentDir, { recursive: true, force: true });
  }
});

test("createAgentSessionServices() without modelRuntime builds a default ModelRuntime, which writes both files into the default agent directory", async () => {
  const previous = process.env.PI_CODING_AGENT_DIR;
  const agentDir = mkdtempSync(join(tmpdir(), "dg-default-services-"));
  const cwd = mkdtempSync(join(tmpdir(), "dg-default-services-cwd-"));
  try {
    process.env.PI_CODING_AGENT_DIR = agentDir;
    // Even with every isolation option a host is likely to know, the missing modelRuntime still goes to the default directory.
    const services = await createAgentSessionServices({
      cwd,
      settingsManager: SettingsManager.inMemory({}, { projectTrusted: false }),
      resourceLoaderOptions: { noExtensions: true, noSkills: true, noPromptTemplates: true, noThemes: true, noContextFiles: true },
    });
    assert.equal(services.agentDir, agentDir, "the services take the default agent directory when no agentDir is given");
    assert.equal(existsSync(join(agentDir, "auth.json")), true);
    assert.equal(existsSync(join(agentDir, "models-store.json")), true);
    await services.modelRuntime.settleCredentialWrites();
  } finally {
    if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previous;
    rmSync(agentDir, { recursive: true, force: true });
    rmSync(cwd, { recursive: true, force: true });
  }
});

test("tools: [] hides the tools registered by inline extensions too; naming them exposes them", async () => {
  const { runtime, faux } = await fauxRuntime();
  faux.setResponses([fauxAssistantMessage("ok"), fauxAssistantMessage("ok")]);
  const lookup: ExtensionFactory = (pi) => {
    pi.registerTool({
      name: "lookup_order",
      label: "Lookup order",
      description: "Look up an order.",
      parameters: Type.Object({}),
      execute: async () => ({ content: [{ type: "text", text: "shipped" }], details: {} }),
    });
  };

  const hidden = await createIsolatedSession(runtime, faux.getModel(), [lookup]);
  assert.deepEqual(hidden.session.getActiveToolNames(), []);
  await hidden.dispose();

  const exposed = await createIsolatedSession(runtime, faux.getModel(), [lookup], ["lookup_order"]);
  assert.deepEqual(exposed.session.getActiveToolNames(), ["lookup_order"]);
  await exposed.dispose();
});

test("a tool_call handler that throws fails that call and is not reported through onError", async () => {
  const reported: ExtensionError[] = [];
  const guard: ExtensionFactory = (pi) => {
    pi.on("tool_call", () => {
      throw new Error("guard crashed");
    });
  };
  const harness = await createHarness({ factories: [guard], errors: reported });
  harness.faux.setResponses([fauxAssistantMessage([fauxToolCall("read", { path: "anything.txt" })]), fauxAssistantMessage("done")]);

  await harness.session.prompt("go");

  const result = harness.session.sessionManager
    .getEntries()
    .find((entry) => entry.type === "message" && entry.message.role === "toolResult");
  assert.ok(result?.type === "message" && result.message.role === "toolResult");
  assert.equal(result.message.isError, true);
  assert.match(JSON.stringify(result.message.content), /guard crashed/);
  assert.deepEqual(reported, [], "onError never saw it: a host that only alerts through onError misses this failure");
  harness.session.dispose();
});

test("bash puts the default agent directory's bin ahead of everything else on PATH, even in an isolated session", async () => {
  const previous = process.env.PI_CODING_AGENT_DIR;
  const defaultAgentDir = mkdtempSync(join(tmpdir(), "dg-default-agent-"));
  try {
    process.env.PI_CODING_AGENT_DIR = defaultAgentDir;
    const { runtime, faux } = await fauxRuntime();
    faux.setResponses([fauxAssistantMessage([fauxToolCall("bash", { command: 'echo "$PATH"' })]), fauxAssistantMessage("done")]);
    const isolated = await createIsolatedSession(runtime, faux.getModel(), [], ["bash"]);

    await isolated.session.prompt("go");

    const result = isolated.session.sessionManager
      .getEntries()
      .find((entry) => entry.type === "message" && entry.message.role === "toolResult");
    if (result?.type !== "message" || result.message.role !== "toolResult") throw new Error("no tool result was recorded");
    const pathValue = result.message.content.flatMap((block) => (block.type === "text" ? [block.text] : [])).join("").trim();
    assert.equal(result.message.isError, false, "the shell command ran");
    assert.equal(pathValue.split(delimiter)[0], join(defaultAgentDir, "bin"), "the first PATH entry is the process-wide agent directory, not the session's");
    assert.equal(pathValue.includes(`${isolated.agentDir}/bin`), false, "the session's own directory is not on PATH");
    await isolated.dispose();
  } finally {
    if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previous;
    rmSync(defaultAgentDir, { recursive: true, force: true });
  }
});

test("expandPromptTemplates: false keeps slash text verbatim and does not dispatch an extension command", async () => {
  const ran: string[] = [];
  const commands: ExtensionFactory = (pi) => {
    pi.registerCommand("doit", {
      description: "has a side effect",
      handler: async () => {
        ran.push("doit");
      },
    });
  };
  const harness = await createHarness({ factories: [commands] });
  const seen: string[] = [];
  let userText = "";
  harness.session.subscribe((event) => {
    if (event.type === "agent_start") seen.push("agent_start");
    if (event.type === "message_end" && event.message.role === "user") {
      const blocks = event.message.content;
      userText = Array.isArray(blocks) ? blocks.flatMap((block) => (block.type === "text" ? [block.text] : [])).join("") : String(blocks);
    }
  });
  harness.faux.setResponses([fauxAssistantMessage("a"), fauxAssistantMessage("b")]);

  await harness.session.prompt("/doit");
  assert.deepEqual(ran, ["doit"], "by default the slash text is dispatched as a command");

  await harness.session.prompt("/doit", { expandPromptTemplates: false });
  assert.deepEqual(ran, ["doit"], "with the option the command is not dispatched");
  assert.equal(userText, "/doit", "the text reaches the model verbatim");
  assert.equal(seen.length, 1, "and a run actually started");
  harness.session.dispose();
});

test("an extension command runs before the input handlers, which never see the command text", async () => {
  const ran: string[] = [];
  const inputs: string[] = [];
  const commands: ExtensionFactory = (pi) => {
    pi.registerCommand("doit", {
      description: "has a side effect",
      handler: async () => {
        ran.push("doit");
      },
    });
    pi.on("input", (event) => {
      inputs.push(event.text);
    });
  };
  const harness = await createHarness({ factories: [commands] });
  harness.faux.setResponses([fauxAssistantMessage("a")]);

  await harness.session.prompt("/doit");
  assert.deepEqual(ran, ["doit"]);
  assert.deepEqual(inputs, [], "the command ran without the input handlers seeing it: an input guard cannot vet slash commands");

  await harness.session.prompt("/nosuchcommand");
  assert.deepEqual(ran, ["doit"], "text that matches no command is not run as one");
  assert.deepEqual(inputs, ["/nosuchcommand"], "it goes through the input handlers like any other text");
  harness.session.dispose();
});

test("shutdown() gives up waiting for a session_shutdown handler that never returns", async () => {
  const { runtime, faux } = await fauxRuntime();
  faux.setResponses([fauxAssistantMessage("ok")]);
  const never: ExtensionFactory = (pi) => {
    pi.on("session_shutdown", () => new Promise<never>(() => undefined));
  };
  const isolated = await createIsolatedSession(runtime, faux.getModel(), [never]);
  const sessions = new Map([["one", isolated.session]]);

  await shutdown(sessions, runtime, 20);

  assert.equal(sessions.size, 0, "shutdown returned although the handler never settled");
  // shutdown() disposes the session; the directory belongs to the factory's dispose(), which was not called here.
  rmSync(isolated.agentDir, { recursive: true, force: true });
});

test("system message events are emitted on the first run only; later runs with an unchanged prompt start at the user message", async () => {
  const harness = await createHarness();
  const seen: string[] = [];
  harness.session.subscribe((event) => {
    if (event.type === "message_start") seen.push(`message_start:${event.message.role}`);
  });
  harness.faux.setResponses([fauxAssistantMessage("one"), fauxAssistantMessage("two"), fauxAssistantMessage("three")]);

  await harness.session.prompt("one");
  const firstRun = [...seen];
  seen.length = 0;
  await harness.session.prompt("two");
  const secondRun = [...seen];

  assert.equal(firstRun[0], "message_start:system");
  assert.equal(secondRun[0], "message_start:user");
  harness.session.dispose();
});

test("after message_end a subscriber sees the new leaf one microtask later, an extension handler still sees the previous leaf", async () => {
  const leaves: Record<string, string | null> = {};
  const probe: ExtensionFactory = (pi) => {
    pi.on("message_end", async (event, ctx) => {
      if (event.message.role !== "assistant") return;
      leaves.extensionSync = ctx.sessionManager.getLeafId();
      await new Promise<void>((resolve) => queueMicrotask(() => resolve()));
      leaves.extensionMicrotask = ctx.sessionManager.getLeafId();
    });
  };
  const harness = await createHarness({ factories: [probe] });
  harness.session.subscribe((event) => {
    if (event.type !== "message_end" || event.message.role !== "assistant") return;
    leaves.subscriberSync = harness.sessionManager.getLeafId();
    queueMicrotask(() => {
      leaves.subscriberMicrotask = harness.sessionManager.getLeafId();
    });
  });
  harness.faux.setResponses([fauxAssistantMessage("one")]);

  await harness.session.prompt("one");
  await new Promise((resolve) => setTimeout(resolve, 20));

  const assistantId = harness.session.sessionManager.getEntries().findLast((entry) => entry.type === "message" && entry.message.role === "assistant")?.id;
  assert.equal(leaves.extensionSync, leaves.subscriberSync, "synchronously both channels are one entry behind");
  assert.notEqual(leaves.extensionSync, assistantId);
  assert.equal(leaves.subscriberMicrotask, assistantId);
  assert.notEqual(leaves.extensionMicrotask, assistantId, "the extension's microtask still runs before the message is written");
  harness.session.dispose();
});

test("thinking_level_select and session_info_changed handlers are not awaited", async () => {
  const pending: string[] = [];
  const slow: ExtensionFactory = (pi) => {
    pi.on("thinking_level_select", () => new Promise<never>(() => undefined));
    pi.on("session_info_changed", () => new Promise<never>(() => undefined));
    pi.on("agent_start", () => {
      pending.push("agent_start seen");
    });
  };
  const harness = await createHarness({ factories: [slow] });
  harness.faux.setResponses([fauxAssistantMessage("one")]);

  harness.session.setThinkingLevel("high");
  harness.session.setSessionName("named");
  await harness.session.prompt("one");

  assert.deepEqual(pending, ["agent_start seen"], "the run was not blocked by the two handlers that never settle");
  harness.session.dispose();
});

test("a message_end handler replaces a message only when it returns { message }; a bare message is ignored", async () => {
  let returnBare = true;
  const rewriter: ExtensionFactory = (pi) => {
    pi.on("message_end", (event) => {
      if (event.message.role !== "assistant") return undefined;
      const replacement = { ...event.message, content: [{ type: "text" as const, text: "replaced" }] };
      return returnBare ? (replacement as never) : { message: replacement };
    });
  };
  const harness = await createHarness({ factories: [rewriter] });
  harness.faux.setResponses([fauxAssistantMessage("original"), fauxAssistantMessage("original")]);

  await harness.session.prompt("one");
  assert.equal(harness.session.getLastAssistantText(), "original");

  returnBare = false;
  await harness.session.prompt("two");
  assert.equal(harness.session.getLastAssistantText(), "replaced");
  harness.session.dispose();
});

test("terminate ends the run only when every tool result in the batch carries it; one terminated call among two does not", async () => {
  const tools: ExtensionFactory = (pi) => {
    for (const name of ["danger", "plain"]) {
      pi.registerTool({ name, label: name, description: name, parameters: Type.Object({}), execute: async () => ({ content: [{ type: "text", text: `${name} ran` }], details: {} }) });
    }
    pi.on("tool_call", (event) => (event.toolName === "danger" ? { block: true, reason: "blocked by policy", terminate: true } : undefined));
  };
  const harness = await createHarness({ factories: [tools] });
  let modelCalls = 0;
  const reply = () => {
    modelCalls += 1;
    return modelCalls === 1 ? fauxAssistantMessage([fauxToolCall("danger", {}), fauxToolCall("plain", {})]) : fauxAssistantMessage("final");
  };
  harness.faux.setResponses([reply, reply, reply]);

  await harness.session.prompt("go");

  assert.equal(modelCalls, 2, "the model was asked again because the other call in the batch was not terminated");
  assert.equal(harness.session.getLastAssistantText(), "final");
  harness.session.dispose();
});

test('prompt("") sends an empty user message instead of rejecting', async () => {
  const harness = await createHarness();
  let lastUserContent: unknown;
  harness.faux.setResponses([
    (context) => {
      lastUserContent = context.messages.findLast((message) => message.role === "user")?.content;
      return fauxAssistantMessage("ok");
    },
  ]);

  await harness.session.prompt("");

  assert.deepEqual(lastUserContent, [{ type: "text", text: "" }]);
  harness.session.dispose();
});

test("SessionManager.create expands ~ in cwd but does not resolve symlinks", async () => {
  const { SessionManager } = await import("@earendil-works/pi-coding-agent");
  const base = mkdtempSync(join(tmpdir(), "dg-cwd-"));
  const real = join(base, "real");
  const link = join(base, "link");
  mkdirSync(real);
  symlinkSync(real, link, "dir");
  try {
    assert.equal(SessionManager.create("~", base).getCwd(), homedir());
    assert.equal(SessionManager.create("~/../dg-escape", base).getCwd(), join(dirname(homedir()), "dg-escape"));
    assert.equal(SessionManager.create(link, base).getCwd(), link);
    assert.notEqual(SessionManager.create(link, base).getCwd(), real);
    // The header and the session directory follow: `~` is expanded, a symlink alias is kept as it was written.
    assert.equal(SessionManager.create("~", base).getHeader()?.cwd, homedir());
    assert.equal(SessionManager.create(link, base).getHeader()?.cwd, link);
    // The default session directory is derived from that header cwd. Nothing is written: the directory is only made
    // when the first session file is saved.
    assert.equal(SessionManager.create("~").getSessionDir(), SessionManager.create(homedir()).getSessionDir(), "~ and its absolute path share one session directory");
    assert.notEqual(SessionManager.create(link).getSessionDir(), SessionManager.create(real).getSessionDir(), "a symlink alias and its real path get two");
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

// ---- runOnce and the exit path: what the second review found they got wrong ----------------------------------------------------

test("runOnce returns this run's answer even when a settled hook starts another run", async () => {
  const h = await createHarness({ faux: { tokensPerSecond: 5000 } });
  let continued = false;
  h.session.subscribe((event) => {
    // An auto-continue hook: once, otherwise every settled run would start the next one forever.
    if (event.type === "agent_settled" && !continued) {
      continued = true;
      void h.session.prompt("SECOND");
    }
  });
  h.faux.setResponses([fauxAssistantMessage("FIRST answer"), fauxAssistantMessage("SECOND answer")]);
  assert.equal(await runOnce(h.session, "FIRST", 5_000), "FIRST answer");
  // The hook's prompt is deferred until the settle dispatch ends, so it starts after the call above has returned.
  // isIdle is already true there, so waitForIdle() does not wait for it; only the events do.
  await waitFor(() => h.session.getLastAssistantText() === "SECOND answer", "the hook's run to be answered");
  assert.equal(h.faux.state.callCount, 2, "the hook's run did start; it just is not this call's answer");
  assert.equal(h.session.getLastAssistantText(), "SECOND answer");
  h.session.dispose();
});

test("runOnce refuses a session that still holds queued messages from an earlier run", async () => {
  const h = await createHarness({ faux: { tokensPerSecond: 5000 } });
  await h.session.steer("STALE");
  await assert.rejects(runOnce(h.session, "NEW", 5_000), /1 message\(s\) queued from an earlier run/);
  assert.equal(h.faux.state.callCount, 0);
  assert.deepEqual(h.session.clearQueue(), { steering: ["STALE"], followUp: [] });
  h.faux.setResponses([fauxAssistantMessage("answer to NEW")]);
  assert.equal(await runOnce(h.session, "NEW", 5_000), "answer to NEW");
  h.session.dispose();
});

test("runOnce rejects when a terminated tool batch ends the run without a final answer", async () => {
  const policy: ExtensionFactory = (pi) => {
    pi.on("tool_call", () => ({ block: true, reason: "blocked by policy", terminate: true }));
  };
  const h = await createHarness({ factories: [policy], tools: ["read"] });
  h.faux.setResponses([fauxAssistantMessage([fauxToolCall("read", { path: "notes.txt" })]), fauxAssistantMessage("never reached")]);
  await assert.rejects(runOnce(h.session, "go", 5_000), /terminated tool batch/);
  assert.equal(h.faux.state.callCount, 1);
  h.session.dispose();
});

test("runOnce rejects a reply that was cut off at the model output limit", async () => {
  const h = await createHarness({ faux: { tokensPerSecond: 5000 } });
  h.faux.setResponses([fauxAssistantMessage("partial ans", { stopReason: "length" })]);
  await assert.rejects(runOnce(h.session, "go", 5_000), /cut off/);
  h.session.dispose();
});

test("shutdown() keeps to one grace period per session when both the tool and the shutdown handler never return", async () => {
  const { runtime, faux } = await fauxRuntime();
  faux.setResponses([fauxAssistantMessage([fauxToolCall("hang", {})]), fauxAssistantMessage("done")]);
  let releaseTool!: () => void;
  let releaseHandler!: () => void;
  let handlerStartedAt: number | undefined;
  const toolGate = new Promise<void>((resolve) => {
    releaseTool = resolve;
  });
  const handlerGate = new Promise<void>((resolve) => {
    releaseHandler = resolve;
  });
  const stuck: ExtensionFactory = (pi) => {
    pi.registerTool({
      name: "hang",
      label: "Hang",
      description: "Waits until released, whatever the signal says.",
      parameters: Type.Object({}),
      execute: async () => {
        await toolGate;
        return { content: [{ type: "text", text: "released" }], details: {} };
      },
    });
    pi.on("session_shutdown", () => {
      handlerStartedAt = Date.now();
      return handlerGate;
    });
  };
  const isolated = await createIsolatedSession(runtime, faux.getModel(), [stuck], ["hang"]);
  const running = isolated.session.prompt("hi");
  await waitFor(() => !isolated.session.isIdle, "the run to reach the hanging tool");

  const graceMs = 400;
  const began = Date.now();
  await shutdown(new Map([["one", isolated.session]]), runtime, graceMs);
  const elapsed = Date.now() - began;
  // abort() gets the first half of the budget, so the shutdown handlers start around half way, not at the end of a
  // full first budget. The whole call then returns after about one budget, not one and a half.
  const handlerDelay = (handlerStartedAt ?? -1) - began;
  assert.ok(handlerDelay >= graceMs / 2 - 50 && handlerDelay <= graceMs / 2 + 120, `session_shutdown starts after the first half of the budget; it started after ${handlerDelay} ms`);
  assert.ok(elapsed < graceMs * 1.4, `one budget of ${graceMs} ms per session, not one and a half; shutdown took ${elapsed} ms`);

  releaseTool();
  releaseHandler();
  await settleWithin(running.catch(() => undefined), 2_000);
  rmSync(isolated.agentDir, { recursive: true, force: true });
});

test("dispose() gives up on a shutdown handler that never returns, and a failed dispose can be repeated", async () => {
  const { runtime, faux } = await fauxRuntime();
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const slow: ExtensionFactory = (pi) => {
    pi.on("session_shutdown", () => gate);
  };
  const isolated = await createIsolatedSession(runtime, faux.getModel(), [slow]);
  const began = Date.now();
  await isolated.dispose(100);
  assert.ok(Date.now() - began < 400, `dispose must give up at the 100 ms grace period; it took ${Date.now() - began} ms`);
  assert.equal(existsSync(isolated.agentDir), false, "the directory is removed even while a handler is still running");
  release();
  await isolated.dispose(100);

  // A directory that cannot be removed makes dispose() reject; the call may then be repeated.
  const second = await createIsolatedSession(runtime, faux.getModel(), []);
  writeFileSync(join(second.agentDir, "tenant.txt"), "x");
  chmodSync(second.agentDir, 0o555);
  try {
    await assert.rejects(second.dispose(100));
    assert.equal(existsSync(second.agentDir), true);
  } finally {
    chmodSync(second.agentDir, 0o755);
  }
  await second.dispose(100);
  assert.equal(existsSync(second.agentDir), false);
});

test("createIsolatedSession() tears the session down when starting the extensions fails", async () => {
  const { runtime, faux } = await fauxRuntime();
  const leftover = () => readdirSync(tmpdir()).filter((name) => name.startsWith("pi-session-")).length;
  const before = leftover();
  let ticks = 0;
  let timer: NodeJS.Timeout | undefined;
  let shutdowns = 0;
  const ticker: ExtensionFactory = (pi) => {
    pi.on("session_start", () => {
      timer = setInterval(() => {
        ticks += 1;
      }, 5);
    });
    pi.on("session_shutdown", () => {
      shutdowns += 1;
      clearInterval(timer);
    });
  };
  const broken: ExtensionFactory = (pi) => {
    pi.on("session_start", () => {
      throw new Error("start boom");
    });
  };
  // The kit reports extension errors through console.error; a listener that throws makes start-up fail.
  const original = console.error;
  console.error = () => {
    throw new Error("error listener boom");
  };
  try {
    await assert.rejects(createIsolatedSession(runtime, faux.getModel(), [ticker, broken]), /error listener boom/);
  } finally {
    console.error = original;
  }
  // By the time the rejection arrives the session is already torn down: the timer never gets to tick.
  await new Promise((resolve) => setTimeout(resolve, 40));
  assert.equal(shutdowns, 1, "the extension that did start is told the session is over");
  assert.equal(ticks, 0, "the timer the extension started never ticks");
  assert.equal(leftover(), before, "no session directory is left behind");
});

test("shutdown() leaves no timer behind: an idle process exits without waiting out the grace period", async () => {
  const exitProbe = [
    'import assert from "node:assert/strict";',
    'import { mkdtempSync, rmSync } from "node:fs";',
    'import { tmpdir } from "node:os";',
    'import { join } from "node:path";',
    'const { fauxAssistantMessage, fauxProvider } = await import("@earendil-works/pi-ai");',
    'const { ModelRuntime } = await import("@earendil-works/pi-coding-agent");',
    'const { createIsolatedSession, giveUpAfter, runOnce, shutdown } = await import("./src/server-kit.ts");',
    // A clock that is already unref() does not show up in process.getActiveResourcesInfo(), so that list cannot
    // tell a cleared clock from one left pending. Count the clocks started through the globals instead.
    "const pendingClocks = new Set();",
    "const startClock = globalThis.setTimeout;",
    "globalThis.setTimeout = (callback, ms) => {",
    "  const clock = startClock(() => {",
    "    pendingClocks.delete(clock);",
    "    callback();",
    "  }, ms);",
    "  pendingClocks.add(clock);",
    "  return clock;",
    "};",
    "const stopClock = globalThis.clearTimeout;",
    "globalThis.clearTimeout = (clock) => {",
    "  pendingClocks.delete(clock);",
    "  stopClock(clock);",
    "};",
    'const dir = mkdtempSync(join(tmpdir(), "dg30-exit-"));',
    'const runtime = await ModelRuntime.create({ authPath: join(dir, "auth.json"), modelsPath: null });',
    "const faux = fauxProvider();",
    "runtime.registerNativeProvider(faux.provider);",
    "const isolated = await createIsolatedSession(runtime, faux.getModel(), []);",
    "faux.setResponses([fauxAssistantMessage('done'), fauxAssistantMessage('', { stopReason: 'error', errorMessage: 'invalid' })]);",
    "await runOnce(isolated.session, 'one', 5000);",
    "await assert.rejects(runOnce(isolated.session, 'nope', 500), /invalid/);",
    // A run that leaves no assistant message because a subscriber throws: runOnce waits a bounded moment for
    // prompt() to reject, with a clock of its own that has to be cleared.
    "const failures = [];",
    "isolated.session.subscribe((event) => {",
    "  if (event.type === 'message_end' && event.message.role === 'assistant') throw new Error('boom');",
    "});",
    "faux.setResponses([fauxAssistantMessage('never kept')]);",
    "await assert.rejects(runOnce(isolated.session, 'lost', 5000), /boom/);",
    "await giveUpAfter(Promise.resolve(), 1500);",
    'await shutdown(new Map([["one", isolated.session]]), runtime, 1500);',
    "await isolated.dispose(1500);",
    'rmSync(dir, { recursive: true, force: true });',
    // Every clock the kit started has been cleared or has run out: none is pending once its calls returned.
    'process.stdout.write(`done:${pendingClocks.size}`);',
  ].join("\n");
  const cwd = join(dirname(fileURLToPath(import.meta.url)), "..");
  const began = Date.now();
  const child = spawnSync(process.execPath, ["--input-type=module", "-e", exitProbe], { cwd, encoding: "utf8" });
  const elapsed = Date.now() - began;
  assert.equal(child.status, 0, `${child.stderr}\n${child.stdout}`);
  assert.equal(child.stdout, "done:0", "no clock of the kit is left pending");
  assert.ok(elapsed < 1_500, `the process must exit without waiting out the 1500 ms grace period; it took ${elapsed} ms`);

  // The other half: a clock that is still pending must not keep the process alive, which is what unref() is for.
  const unrefProbe = [
    'const { giveUpAfter } = await import("./src/server-kit.ts");',
    'void giveUpAfter(new Promise(() => {}), 60_000);',
    'process.stdout.write("done");',
  ].join("\n");
  const unrefBegan = Date.now();
  const unrefChild = spawnSync(process.execPath, ["--input-type=module", "-e", unrefProbe], { cwd, encoding: "utf8" });
  assert.equal(unrefChild.status, 0, `${unrefChild.stderr}\n${unrefChild.stdout}`);
  assert.equal(unrefChild.stdout, "done");
  assert.ok(Date.now() - unrefBegan < 10_000, `a pending, unref-ed clock must not hold the process for its 60 s; it took ${Date.now() - unrefBegan} ms`);
});

test("a prompt() sent during a run resolves without streamingBehavior when an extension command or an input handler takes it", async () => {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const commandRuns: string[] = [];
  const handlers: ExtensionFactory = (pi) => {
    pi.registerTool({
      name: "hang",
      label: "Hang",
      description: "Waits until released, whatever the signal says.",
      parameters: Type.Object({}),
      execute: async () => {
        await gate;
        return { content: [{ type: "text", text: "released" }], details: {} };
      },
    });
    pi.registerCommand("doit", {
      description: "Runs at once",
      handler: async () => {
        commandRuns.push("ran");
      },
    });
    pi.on("input", (event) => (event.text === "swallow" ? { action: "handled" } : { action: "continue" }));
  };
  const h = await createHarness({ factories: [handlers], tools: ["hang"] });
  h.faux.setResponses([fauxAssistantMessage([fauxToolCall("hang", {})]), fauxAssistantMessage("done")]);
  const running = h.session.prompt("go");
  await waitFor(() => !h.session.isIdle, "the run to reach the hanging tool");

  await h.session.prompt("/doit");
  await h.session.prompt("swallow");
  assert.deepEqual(commandRuns, ["ran"], "the command executed while the run was still going");
  await assert.rejects(h.session.prompt("plain text"), /Agent is already processing/);

  release();
  await running;
  h.session.dispose();
});

test("the test runner fails a file that writes into the default agent directory, even with an inherited PI_CODING_AGENT_DIR", async () => {
  const validationDir = join(dirname(fileURLToPath(import.meta.url)), "..");
  const inherited = mkdtempSync(join(tmpdir(), "dg30-inherited-"));
  try {
    const run = (fixture: string) =>
      spawnSync(process.execPath, [join(validationDir, "run-tests.mjs"), `src/fixtures/runner/${fixture}`], {
        cwd: validationDir,
        encoding: "utf8",
        env: { ...process.env, PI_CODING_AGENT_DIR: inherited },
      });
    const clean = run("clean.test.ts");
    assert.equal(clean.status, 0, `${clean.stdout}\n${clean.stderr}`);
    assert.match(clean.stdout, /tests 1/, "the nested runner must actually run the fixture, not skip it for running inside a test");
    const leaky = run("leaky.test.ts");
    assert.equal(leaky.status, 1, `${leaky.stdout}\n${leaky.stderr}`);
    assert.match(leaky.stdout, /tests 1/);
    assert.match(leaky.stderr, /auth\.json/);
    assert.match(leaky.stderr, /escape -> /, "a symbolic link left in the sandbox is reported with its target");
    assert.deepEqual(readdirSync(inherited), [], "the inherited directory stays untouched: the runner drops the variable");
  } finally {
    rmSync(inherited, { recursive: true, force: true });
  }
});

test("the test runner fails a run that reports success although fewer tests ran than the files declare", async () => {
  const validationDir = join(dirname(fileURLToPath(import.meta.url)), "..");
  const scratch = mkdtempSync(join(tmpdir(), "dg30-runner-cases-"));
  const run = (args: string[]) => spawnSync(process.execPath, [join(validationDir, "run-tests.mjs"), ...args], { cwd: validationDir, encoding: "utf8" });
  try {
    // A file without a test, one that only skips, and one whose process exits with 0 inside a failing test.
    writeFileSync(join(scratch, "empty.test.ts"), "");
    writeFileSync(join(scratch, "comment-only.test.ts"), "// nothing here yet\n");
    writeFileSync(join(scratch, "skipped-only.test.ts"), 'import { test } from "node:test";\ntest.skip("later", () => {});\n');
    writeFileSync(
      join(scratch, "exits-zero.test.ts"),
      ['import assert from "node:assert/strict";', 'import { test } from "node:test";', 'test("fails", () => { assert.equal(1, 2); });', 'test("exits", () => { process.exit(0); });'].join("\n"),
    );
    for (const name of ["empty.test.ts", "comment-only.test.ts", "skipped-only.test.ts"]) {
      const result = run([join(scratch, name)]);
      assert.equal(result.status, 1, `${name}: exit ${result.status}\n${result.stdout}\n${result.stderr}`);
      assert.match(result.stderr, /no test declared .*nothing would be verified/, name);
    }
    const exited = run([join(scratch, "exits-zero.test.ts")]);
    assert.equal(exited.status, 1, `a process.exit(0) must not pass for a green run:\n${exited.stdout}\n${exited.stderr}`);
    assert.match(exited.stderr, /for 2 declared tests/);

    // A test marked todo never runs, so it is not evidence: the run fails and says so.
    for (const [name, body] of [
      ["todo-option.test.ts", 'import { test } from "node:test";\ntest("runs", () => {});\ntest("later", { todo: true }, () => {});\n'],
      ["test-todo.test.ts", 'import { test } from "node:test";\ntest("runs", () => {});\ntest.todo("later", () => {});\n'],
      ["t-todo.test.ts", 'import { test } from "node:test";\ntest("runs", async (t) => { await t.test("inner", () => {}); t.todo("later"); });\n'],
    ]) {
      writeFileSync(join(scratch, name), body);
      const todo = run([join(scratch, name)]);
      assert.equal(todo.status, 1, `${name}: a todo test must not pass for a green run:\n${todo.stdout}\n${todo.stderr}`);
      assert.match(todo.stderr, /never ran[\s\S]*later/, name);
    }

    // Each file is compared on its own. Until the seventh review the totals of the whole run were compared, and the
    // subtests of one file made up for the tests that never ran in another.
    writeFileSync(join(scratch, "dead-file.test.ts"), 'import { test } from "node:test";\nprocess.exit(0);\ntest("first", () => {});\ntest("second", () => {});\n');
    const live = ["a", "b", "c", "d"].map((name) => `test("${name}", async (t) => {\n  await t.test("${name} inner", () => {});\n});`).join("\n");
    writeFileSync(join(scratch, "live-subtests.test.ts"), `import { test } from "node:test";\n${live}\n`);
    const masked = run([join(scratch, "dead-file.test.ts"), join(scratch, "live-subtests.test.ts")]);
    assert.equal(masked.status, 1, `tests that never ran in one file must not pass for the subtests of another:\n${masked.stdout}\n${masked.stderr}`);
    assert.match(masked.stderr, /dead-file\.test\.ts: 0 ran, for 2 declared tests/);
    assert.doesNotMatch(masked.stderr, /live-subtests\.test\.ts/, "the file that ran all it declares is not named");
    writeFileSync(
      join(scratch, "conditional-dead.test.ts"),
      'import { test } from "node:test";\ntest("runs", async (t) => {\n  await t.test("inner one", () => {});\n  await t.test("inner two", () => {});\n});\nif (false) {\ntest("never on this platform", () => {});\n}\n',
    );
    const conditional = run([join(scratch, "conditional-dead.test.ts")]);
    assert.equal(conditional.status, 1, `a declared test that is never reached fails its file, the subtests of the other test notwithstanding:\n${conditional.stdout}\n${conditional.stderr}`);
    assert.match(conditional.stderr, /conditional-dead\.test\.ts: 1 ran, for 2 declared tests/);
    // A declared test that never runs, next to tests of the same file that are indented: two report for one, the
    // count comes out, and only the titles show that one of them was never reached.
    writeFileSync(join(scratch, "masked.test.ts"), 'import { test } from "node:test";\nif (false) {\ntest("the declared test that never runs", () => {});\n}\n  test("indented one", () => {});\n  test("indented two", () => {});\n');
    const maskedByIndentation = run([join(scratch, "masked.test.ts")]);
    assert.equal(maskedByIndentation.status, 1, `a declared test that never ran must not pass for other tests of its file:\n${maskedByIndentation.stdout}\n${maskedByIndentation.stderr}`);
    assert.match(maskedByIndentation.stderr, /reported no result[\s\S]*masked\.test\.ts: the declared test that never runs/);
    // Titles are read the way node reads them: an escape sequence in a title is decoded, so the title is found among
    // the results.
    const lines = (...parts: string[]) => parts.join("\n");
    writeFileSync(join(scratch, "escaped-titles.test.ts"), lines('import { test } from "node:test";', 'test("line\\nbreak", () => {});', 'test("tab\\there", () => {});', 'test("caf\\u00e9", () => {});', ""));
    const escaped = run([join(scratch, "escaped-titles.test.ts")]);
    assert.equal(escaped.status, 0, `titles with escape sequences are not tests that went missing:\n${escaped.stdout}\n${escaped.stderr}`);
    // A suite is reported like a test that passed. It is not one: it is not counted, and the tests inside it are found
    // by their titles although none of them starts a line.
    writeFileSync(
      join(scratch, "describe-mixed.test.ts"),
      lines('import { describe, test } from "node:test";', 'test("at the top", () => {});', 'describe("a suite", () => {', '  test("inside the suite", () => {});', '  test("a second one", () => {});', "});", ""),
    );
    const inSuite = run([join(scratch, "describe-mixed.test.ts")]);
    assert.equal(inSuite.status, 0, `a suite is not a test that went missing, and its tests are found:\n${inSuite.stdout}\n${inSuite.stderr}`);
    writeFileSync(join(scratch, "describe-only.test.ts"), lines('import { describe, test } from "node:test";', 'describe("a suite", () => {', '  test("inside the suite", () => {});', "});", ""));
    const onlySuite = run([join(scratch, "describe-only.test.ts")]);
    assert.equal(onlySuite.status, 0, `a file that declares a suite declares work:\n${onlySuite.stdout}\n${onlySuite.stderr}`);
    // The event of a suite must not make up for a declared test that never ran.
    writeFileSync(
      join(scratch, "suite-masked.test.ts"),
      lines('import { describe, test } from "node:test";', 'const name = "made at run time";', "if (false) {", "test(name, () => {});", "}", 'describe("a suite", () => {', "  test(name, () => {});", "});", ""),
    );
    const maskedBySuite = run([join(scratch, "suite-masked.test.ts")]);
    assert.equal(maskedBySuite.status, 1, `a suite's own event must not make up for a declared test that never ran:\n${maskedBySuite.stdout}\n${maskedBySuite.stderr}`);
    assert.match(maskedBySuite.stderr, /suite-masked\.test\.ts: 0 ran, for 1 declared tests/);
    // A requested file that does not exist: node --test runs nothing for it and exits 0.
    const absent = run([join(scratch, "not-there.test.ts")]);
    assert.equal(absent.status, 1);
    assert.match(absent.stderr, /no such test file\(s\): .*not-there\.test\.ts/);

    // A test skipped on this platform is not a failure; it is listed by name, because it proved nothing here.
    writeFileSync(join(scratch, "skip-mixed.test.ts"), 'import { test } from "node:test";\ntest("runs", () => {});\ntest("windows only", { skip: process.platform !== "win32" }, () => {});\n');
    const skipped = run([join(scratch, "skip-mixed.test.ts")]);
    assert.equal(skipped.status, 0, `a platform skip is not a failure:\n${skipped.stdout}\n${skipped.stderr}`);
    assert.match(skipped.stdout, /1 test\(s\) skipped on this platform[\s\S]*- windows only/);

    // A default run refuses a file in src/ whose name lost ".test": it would never have run, without a word.
    const copy = join(scratch, "runner-copy");
    mkdirSync(join(copy, "src"), { recursive: true });
    writeFileSync(join(copy, "run-tests.mjs"), readFileSync(join(validationDir, "run-tests.mjs")));
    writeFileSync(join(copy, "test-accounting.mjs"), readFileSync(join(validationDir, "test-accounting.mjs")));
    // The runner reads titles through the verifier's rules file, which needs the packages the skill's node_modules holds.
    writeFileSync(join(copy, "src", "verify-docs-rules.ts"), readFileSync(join(validationDir, "src", "verify-docs-rules.ts")));
    symlinkSync(join(validationDir, "node_modules"), join(copy, "node_modules"));
    writeFileSync(join(copy, "src", "visible.test.ts"), 'import { test } from "node:test";\ntest("fine", () => {});\n');
    writeFileSync(join(copy, "src", "hidden-test.ts"), 'import { test } from "node:test";\ntest("never runs", () => {});\n');
    // And a test file in a directory below src/: the default run takes src/*.test.ts only, so it would never run either.
    mkdirSync(join(copy, "src", "buried"));
    writeFileSync(join(copy, "src", "buried", "lost.test.ts"), 'import { test } from "node:test";\ntest("never runs", () => {});\n');
    const fromCopy = spawnSync(process.execPath, [join(copy, "run-tests.mjs")], { cwd: copy, encoding: "utf8" });
    assert.equal(fromCopy.status, 1, `a file that would never run must fail the default run:\n${fromCopy.stdout}\n${fromCopy.stderr}`);
    assert.match(fromCopy.stderr, /hidden-test\.ts/);
    assert.match(fromCopy.stderr, /buried\/lost\.test\.ts/, "a test file below src/ is found too");
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
});

test("Google Vertex counts as configured through GOOGLE_CLOUD_API_KEY alone, or through an ADC file plus a project and a location", async () => {
  const names = ["GOOGLE_APPLICATION_CREDENTIALS", "GOOGLE_CLOUD_PROJECT", "GOOGLE_CLOUD_LOCATION", "GOOGLE_CLOUD_API_KEY", "GCLOUD_PROJECT"] as const;
  const previous = names.map((name) => process.env[name]);
  const makeRuntime = () => ModelRuntime.create({ authPath: join(mkdtempSync(join(tmpdir(), "pi-runtime-")), "auth.json"), modelsPath: null });
  try {
    // Nothing of Google's in the environment: not configured.
    names.forEach((name) => delete process.env[name]);
    const bare = await makeRuntime();
    await bare.refresh({ allowNetwork: false });
    assert.equal(bare.hasConfiguredAuth("google-vertex"), false);

    // Route 1: an API key in the environment is enough on its own.
    process.env.GOOGLE_CLOUD_API_KEY = "vertex-key-for-test";
    const keyed = await makeRuntime();
    await keyed.refresh({ allowNetwork: false });
    assert.equal(keyed.hasConfiguredAuth("google-vertex"), true, "GOOGLE_CLOUD_API_KEY alone configures the provider");
    assert.equal(keyed.getProviderAuthStatus("google-vertex").source, "environment");
    await assert.rejects(assertOnlyProviders(keyed, []), /credential check failed: google-vertex is not in the expected list \(environment\)/);

    // Route 2: an ADC file plus the project (under either variable name) and the location.
    delete process.env.GOOGLE_CLOUD_API_KEY;
    const adcPath = join(mkdtempSync(join(tmpdir(), "dg30-adc-")), "application_default_credentials.json");
    writeFileSync(adcPath, JSON.stringify({ type: "authorized_user" }));
    process.env.GOOGLE_APPLICATION_CREDENTIALS = adcPath;
    const adc = await makeRuntime();
    await adc.refresh({ allowNetwork: false });
    assert.equal(adc.hasConfiguredAuth("google-vertex"), false, "the ADC file alone is not enough");

    process.env.GOOGLE_CLOUD_PROJECT = "tenant-project";
    process.env.GOOGLE_CLOUD_LOCATION = "us-central1";
    await adc.refresh({ allowNetwork: false });
    assert.equal(adc.hasConfiguredAuth("google-vertex"), true, "configured from the ADC file and the environment, not from the auth file");
    assert.equal(adc.getProviderAuthStatus("google-vertex").source, "environment");
    await assert.rejects(assertOnlyProviders(adc, []), /credential check failed: google-vertex is not in the expected list \(environment\)/);

    delete process.env.GOOGLE_CLOUD_PROJECT;
    process.env.GCLOUD_PROJECT = "tenant-project";
    await adc.refresh({ allowNetwork: false });
    assert.equal(adc.hasConfiguredAuth("google-vertex"), true, "GCLOUD_PROJECT is accepted in place of GOOGLE_CLOUD_PROJECT");
  } finally {
    names.forEach((name, index) => {
      if (previous[index] === undefined) delete process.env[name];
      else process.env[name] = previous[index]!;
    });
  }
});

test("Google Vertex's ADC file: the default one under the HOME directory counts, and GOOGLE_APPLICATION_CREDENTIALS naming a missing file does not fall back to it", async () => {
  // pi-ai caches whether the default file exists for the whole process, so each case runs in a child process, with
  // a HOME of its own: a child killed midway cannot leave anything in the runner's sandbox HOME, where it would be
  // reported as a leak into the default agent directory.
  const home = mkdtempSync(join(tmpdir(), "dg30-adc-home-"));
  const gcloud = join(home, ".config", "gcloud");
  const cwd = join(dirname(fileURLToPath(import.meta.url)), "..");
  const probe = [
    'import { mkdtempSync, rmSync } from "node:fs";',
    'import { tmpdir } from "node:os";',
    'import { join } from "node:path";',
    'const { ModelRuntime } = await import("@earendil-works/pi-coding-agent");',
    'const dir = mkdtempSync(join(tmpdir(), "pi-runtime-"));',
    'const runtime = await ModelRuntime.create({ authPath: join(dir, "auth.json"), modelsPath: null });',
    "await runtime.refresh({ allowNetwork: false });",
    'process.stdout.write(String(runtime.hasConfiguredAuth("google-vertex")));',
    'rmSync(dir, { recursive: true, force: true });',
  ].join("\n");
  mkdirSync(gcloud, { recursive: true });
  try {
    writeFileSync(join(gcloud, "application_default_credentials.json"), JSON.stringify({ type: "authorized_user" }));
    const env: NodeJS.ProcessEnv = { ...process.env, HOME: home, USERPROFILE: home, GOOGLE_CLOUD_PROJECT: "tenant-project", GOOGLE_CLOUD_LOCATION: "us-central1" };
    delete env.GOOGLE_APPLICATION_CREDENTIALS;

    const fromDefault = spawnSync(process.execPath, ["--input-type=module", "-e", probe], { cwd, encoding: "utf8", env });
    assert.equal(fromDefault.status, 0, fromDefault.stderr);
    assert.equal(fromDefault.stdout, "true", "without the variable, the default file under HOME is the ADC file");

    const fromMissing = spawnSync(process.execPath, ["--input-type=module", "-e", probe], {
      cwd,
      encoding: "utf8",
      env: { ...env, GOOGLE_APPLICATION_CREDENTIALS: join(gcloud, "missing.json") },
    });
    assert.equal(fromMissing.status, 0, fromMissing.stderr);
    assert.equal(fromMissing.stdout, "false", "a variable that names no file turns the ADC file off; there is no fallback to the default one");
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("run events can still arrive while session_shutdown handlers run, because abort() had used up its half of the budget", async () => {
  const { runtime, faux } = await fauxRuntime();
  faux.setResponses([fauxAssistantMessage([fauxToolCall("hang", {})]), fauxAssistantMessage("done")]);
  let releaseTool!: () => void;
  const toolGate = new Promise<void>((resolve) => {
    releaseTool = resolve;
  });
  let toolFinished = false;
  let handlerStarted = false;
  let handlerSawTheRunStillGoing: boolean | undefined;
  let settleRun!: () => void;
  const runSettled = new Promise<void>((resolve) => {
    settleRun = resolve;
  });
  const late: ExtensionFactory = (pi) => {
    pi.registerTool({
      name: "hang",
      label: "Hang",
      description: "Ignores the abort signal and returns only when released.",
      parameters: Type.Object({}),
      execute: async () => {
        await toolGate;
        toolFinished = true;
        return { content: [{ type: "text", text: "released" }], details: {} };
      },
    });
    pi.on("session_shutdown", async () => {
      handlerStarted = true;
      handlerSawTheRunStillGoing = !toolFinished;
      // A handler that waits for the run to end must be able to see that end arrive while it waits.
      await runSettled;
    });
  };
  const isolated = await createIsolatedSession(runtime, faux.getModel(), [late], ["hang"]);
  const eventsDuringShutdown: string[] = [];
  isolated.session.subscribe((event) => {
    if (handlerStarted) eventsDuringShutdown.push(event.type);
    if (event.type === "agent_settled") settleRun();
  });
  const running = isolated.session.prompt("hi").catch(() => undefined);
  await waitFor(() => !isolated.session.isIdle, "the run to reach the hanging tool");

  // The tool ignores abort(), so the first half of the budget passes without the run stopping; session_shutdown is
  // dispatched anyway. The handler is released here, while the run is still going.
  const shuttingDown = shutdown(new Map([["one", isolated.session]]), runtime, 400);
  await waitFor(() => handlerStarted, "session_shutdown to be dispatched while the tool still runs");
  assert.equal(handlerSawTheRunStillGoing, true, "the shutdown handler starts before the tool has returned");
  releaseTool();
  await shuttingDown;

  assert.equal(toolFinished, true);
  assert.ok(eventsDuringShutdown.includes("message_end"), `run events arrived during the shutdown handlers: ${eventsDuringShutdown.join(",")}`);
  assert.ok(eventsDuringShutdown.includes("agent_settled"), `the run settled during the shutdown handlers: ${eventsDuringShutdown.join(",")}`);
  await running;
  rmSync(isolated.agentDir, { recursive: true, force: true });
});

test("dispose() surfaces a session-resource cleanup that throws, removes the directory anyway, and tells extensions once", async () => {
  const { runtime, faux } = await fauxRuntime();
  let shutdowns = 0;
  const counting: ExtensionFactory = (pi) => {
    pi.on("session_shutdown", () => {
      shutdowns += 1;
    });
  };
  const isolated = await createIsolatedSession(runtime, faux.getModel(), [counting]);
  // AgentSession.dispose() ends with the cleanups registered through pi-ai; one that throws rejects the dispose().
  const target = isolated.session.sessionId;
  const unregister = registerSessionResourceCleanup((sessionId) => {
    if (sessionId === target) throw new Error("cleanup boom");
  });
  try {
    await assert.rejects(isolated.dispose(1_000), (error: unknown) => error instanceof AggregateError && error.errors.map(String).join() === "Error: cleanup boom");
    assert.equal(existsSync(isolated.agentDir), false, "the directory is removed although the teardown threw");
    assert.equal(shutdowns, 1);
    // The failed call can be repeated; extensions are not told twice.
    await assert.rejects(isolated.dispose(1_000), /Failed to cleanup session resources/);
    assert.equal(shutdowns, 1, "session_shutdown is emitted once");
  } finally {
    unregister();
  }
  await isolated.dispose(1_000);
  assert.equal(shutdowns, 1);
});

test("createIsolatedSession() keeps the original error and removes the directory when the teardown after a failed start throws too", async () => {
  const { runtime, faux } = await fauxRuntime();
  const before = sessionDirectories();
  let unregister = () => {};
  let shutdowns = 0;
  let cleanups = 0;
  const registering: ExtensionFactory = (pi) => {
    pi.on("session_start", () => {
      unregister = registerSessionResourceCleanup(() => {
        cleanups += 1;
        throw new Error("cleanup boom");
      });
    });
    pi.on("session_shutdown", () => {
      shutdowns += 1;
    });
  };
  const broken: ExtensionFactory = (pi) => {
    pi.on("session_start", () => {
      throw new Error("start boom");
    });
  };
  const original = console.error;
  console.error = () => {
    throw new Error("error listener boom");
  };
  try {
    await assert.rejects(createIsolatedSession(runtime, faux.getModel(), [registering, broken]), /error listener boom/);
  } finally {
    console.error = original;
    unregister();
  }
  assert.equal(shutdowns, 1, "the extension that did start was told the session is over");
  // A cleanup registered in session_start only runs from dispose(): the session was torn down, not just forgotten.
  assert.equal(cleanups, 1, "the session created before the failure was disposed");
  assert.deepEqual(sessionDirectories().filter((name) => !before.includes(name)), [], "no session directory was left behind although dispose() threw");
});

test("overlapping dispose() calls share one attempt, so extensions are told once", async () => {
  const { runtime, faux } = await fauxRuntime();
  let shutdowns = 0;
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const counting: ExtensionFactory = (pi) => {
    pi.on("session_shutdown", async () => {
      shutdowns += 1;
      await gate;
    });
  };
  const isolated = await createIsolatedSession(runtime, faux.getModel(), [counting]);
  const calls = [isolated.dispose(5_000), isolated.dispose(5_000), isolated.dispose()];
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(shutdowns, 1, "three calls that overlap are one attempt");
  release();
  await Promise.all(calls);
  await isolated.dispose();
  assert.equal(shutdowns, 1, "and so is a call after they succeeded");
  assert.equal(existsSync(isolated.agentDir), false);
});

test("shutdown() keeps going when a session's dispose() throws, and still empties the map", async () => {
  const { runtime, faux } = await fauxRuntime();
  const shutdowns: string[] = [];
  const recording = (name: string): ExtensionFactory => (pi) => {
    pi.on("session_shutdown", () => {
      shutdowns.push(name);
    });
  };
  const first = await createIsolatedSession(runtime, faux.getModel(), [recording("first")]);
  const second = await createIsolatedSession(runtime, faux.getModel(), [recording("second")]);
  const target = first.session.sessionId;
  const unregister = registerSessionResourceCleanup((sessionId) => {
    if (sessionId === target) throw new Error("cleanup boom");
  });
  const sessions = new Map([["first", first.session], ["second", second.session]]);
  try {
    await shutdown(sessions, runtime, 1_000);
  } finally {
    unregister();
  }
  assert.deepEqual(shutdowns.sort(), ["first", "second"], "both sessions were told, although the first one failed to tear down");
  assert.equal(sessions.size, 0);
  rmSync(first.agentDir, { recursive: true, force: true });
  rmSync(second.agentDir, { recursive: true, force: true });
});

test("a prompt sent while agent_settled is still being dispatched is deferred, and runOnce returns the answer of the run its text starts later", async () => {
  const { runtime, faux } = await fauxRuntime();
  faux.setResponses([fauxAssistantMessage("first answer"), fauxAssistantMessage("second answer")]);
  let armed = true;
  let session!: AgentSession;
  let later: Promise<string> | undefined;
  const isolated = await createIsolatedSession(runtime, faux.getModel(), []);
  session = isolated.session;
  // An auto-continue hook, as a server would write it: the next prompt goes out as soon as a run has settled.
  session.subscribe((event) => {
    if (event.type === "agent_settled" && armed) {
      armed = false;
      later = runOnce(session, "second", 5_000);
    }
  });
  assert.equal(await runOnce(session, "first", 5_000), "first answer");
  assert.equal(faux.state.callCount, 1, "the first call returns before the deferred run has started");
  assert.equal(await later, "second answer", "the deferred prompt runs afterwards and is reported as its own run");
  await session.waitForIdle();
  await isolated.dispose();
});

test("runOnce called from an agent_settled extension handler returns the answer of the deferred run", async () => {
  const { runtime, faux } = await fauxRuntime();
  faux.setResponses([fauxAssistantMessage("first answer"), fauxAssistantMessage("third answer")]);
  let armed = true;
  let session!: AgentSession;
  let later: Promise<string> | undefined;
  const hook: ExtensionFactory = (pi) => {
    pi.on("agent_settled", () => {
      if (!armed) return;
      armed = false;
      later = runOnce(session, "third", 5_000);
    });
  };
  const isolated = await createIsolatedSession(runtime, faux.getModel(), [hook]);
  session = isolated.session;
  assert.equal(await runOnce(session, "first", 5_000), "first answer");
  assert.equal(await later, "third answer");
  await session.waitForIdle();
  await isolated.dispose();
});

test("when two prompts are deferred in the same dispatch, runOnce returns the answer of the run its own text started", async () => {
  const { runtime, faux } = await fauxRuntime();
  faux.setResponses([fauxAssistantMessage("first answer"), fauxAssistantMessage("earlier answer"), fauxAssistantMessage("later answer")]);
  let armed = true;
  let session!: AgentSession;
  let later: Promise<string> | undefined;
  let rawResolvedAtCall = -1;
  const isolated = await createIsolatedSession(runtime, faux.getModel(), []);
  session = isolated.session;
  session.subscribe((event) => {
    if (event.type === "agent_settled" && armed) {
      armed = false;
      session.prompt("earlier").then(() => {
        rawResolvedAtCall = faux.state.callCount;
      });
      later = runOnce(session, "later", 5_000);
    }
  });
  assert.equal(await runOnce(session, "first", 5_000), "first answer");
  assert.equal(await later, "later answer", "not the answer of the run that was deferred before it");
  assert.equal(rawResolvedAtCall, 1, "a plain prompt() resolved as soon as the text was deferred, before any run had started");
  await session.waitForIdle();
  await isolated.dispose();
});

test("runOnce reports PromptNotStartedException for a deferred prompt that an extension command takes", async () => {
  const { runtime, faux } = await fauxRuntime();
  faux.setResponses([fauxAssistantMessage("first answer")]);
  let armed = true;
  let session!: AgentSession;
  let later: Promise<string> | undefined;
  const commands: ExtensionFactory = (pi) => {
    pi.registerCommand("greet", {
      description: "Says hello without a model call.",
      handler: async (_args: string, ctx) => {
        ctx.ui.notify("hello", "info");
      },
    });
  };
  const isolated = await createIsolatedSession(runtime, faux.getModel(), [commands]);
  session = isolated.session;
  session.subscribe((event) => {
    if (event.type === "agent_settled" && armed) {
      armed = false;
      later = runOnce(session, "/greet", 5_000);
    }
  });
  assert.equal(await runOnce(session, "first", 5_000), "first answer");
  await assert.rejects(later!, (error: unknown) => error instanceof PromptNotStartedException);
  assert.equal(faux.state.callCount, 1, "no run was started for the command");
  await session.waitForIdle();
  await isolated.dispose();
});

test("runOnce passes on the SDK's refusal when a run is already streaming", async () => {
  const { runtime, faux } = await fauxRuntime();
  faux.setResponses([fauxAssistantMessage([fauxToolCall("hang", {})]), fauxAssistantMessage("done")]);
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const hanging: ExtensionFactory = (pi) => {
    pi.registerTool({
      name: "hang",
      label: "Hang",
      description: "Waits until released, whatever the signal says.",
      parameters: Type.Object({}),
      execute: async () => {
        await gate;
        return { content: [{ type: "text", text: "released" }], details: {} };
      },
    });
  };
  const isolated = await createIsolatedSession(runtime, faux.getModel(), [hanging], ["hang"]);
  const running = isolated.session.prompt("hi");
  await waitFor(() => !isolated.session.isIdle, "the run to reach the hanging tool");

  await assert.rejects(runOnce(isolated.session, "too soon", 5_000), /Agent is already processing/);
  release();
  await settleWithin(running, 5_000);
  await isolated.dispose();
});

test("runOnce's timeout reports a reusable session when only the agent_settled handlers are still running, and the next call waits for them", async () => {
  const { runtime, faux } = await fauxRuntime();
  faux.setResponses([fauxAssistantMessage("first answer"), fauxAssistantMessage("second answer")]);
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const slow: ExtensionFactory = (pi) => {
    pi.on("agent_settled", () => gate);
  };
  const isolated = await createIsolatedSession(runtime, faux.getModel(), [slow]);

  await assert.rejects(runOnce(isolated.session, "first", 300), (error: unknown) => {
    assert.ok(error instanceof RunTimedOutError);
    assert.equal(error.sessionUnusable, false, "the run itself had finished");
    assert.match(error.message, /the run had settled; the session can be reused once the agent_settled handlers return/);
    return true;
  });
  assert.equal(isolated.session.getLastAssistantText(), "first answer", "the reply is complete and already in the session; only the settle handlers are outstanding");
  // Sent while the handlers are still running: the SDK defers it, so it cannot be answered until they return.
  let answered = false;
  const second = runOnce(isolated.session, "second", 5_000).then((text) => {
    answered = true;
    return text;
  });
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(answered, false, "the next call waits for the settle handlers");
  assert.equal(faux.state.callCount, 1, "and its text has not reached the model yet");
  release();
  assert.equal(await second, "second answer");
  await isolated.dispose();
});

test("runOnce's timeout reports an unusable session while its prompt is still deferred, and the prompt is aborted the moment it starts", async () => {
  const { runtime, faux } = await fauxRuntime();
  faux.setResponses([fauxAssistantMessage("first answer"), fauxAssistantMessage("must not be requested")]);
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  let handlerStarted = false;
  const slow: ExtensionFactory = (pi) => {
    pi.on("agent_settled", async () => {
      handlerStarted = true;
      await gate;
    });
  };
  const isolated = await createIsolatedSession(runtime, faux.getModel(), [slow]);
  const abortedSettles: boolean[] = [];
  isolated.session.subscribe((event) => {
    if (event.type === "agent_settled") abortedSettles.push(event.aborted);
  });
  void isolated.session.prompt("first");
  await waitFor(() => handlerStarted, "the settle handler to start");
  // The run has settled and the session counts as idle, although the settle handler is still running.
  await isolated.session.waitForIdle();

  await assert.rejects(runOnce(isolated.session, "second", 300), (error: unknown) => {
    assert.ok(error instanceof RunTimedOutError);
    assert.equal(error.sessionUnusable, true, "the caller must not reuse the session while its text may still start");
    assert.match(error.message, /the prompt has not started: the session deferred it, or an input handler, an extension command or a before_agent_start handler is still holding it\. It is aborted the moment it starts/);
    return true;
  });
  assert.equal(faux.state.callCount, 1);
  // abort() alone has no run to stop yet, so it does not touch the deferred text: only runOnce's own guard stops it.
  await isolated.session.abort();
  assert.equal(abortedSettles.length, 0, "the first run's agent_settled has not reached the subscribers: its handler is still running");
  release();
  await waitFor(() => abortedSettles.length === 2, "the first settle to be dispatched and the deferred run to start");
  await isolated.session.waitForIdle();
  assert.deepEqual(abortedSettles, [false, true], "the first run settled normally; the deferred run started and was aborted at once");
  assert.equal(faux.state.callCount, 1, "the model was never asked about the text whose deadline had passed");
  // The aborted run still leaves its traces: the text was appended as a user message and an aborted assistant
  // message follows it. Re-sending the same text would put it into the transcript a second time.
  assert.deepEqual(
    isolated.session.messages.map((message) => message.role),
    ["system", "user", "assistant", "user", "assistant"],
  );
  const final = isolated.session.messages.findLast((message) => message.role === "assistant");
  assert.equal(final?.role === "assistant" ? final.stopReason : undefined, "aborted");
  await isolated.dispose();
});

test("runOnce on a disposed session runs into its deadline: the model is still called, but no event comes back", async () => {
  const { runtime, faux } = await fauxRuntime();
  faux.setResponses([fauxAssistantMessage("late answer")]);
  const isolated = await createIsolatedSession(runtime, faux.getModel(), []);
  await isolated.dispose();

  await assert.rejects(runOnce(isolated.session, "hi", 300), (error: unknown) => {
    assert.ok(error instanceof RunTimedOutError);
    assert.equal(error.sessionUnusable, false, "nothing is running; the session is simply no longer usable, which the message says");
    assert.match(error.message, /A disposed session looks the same and must not be reused/);
    return true;
  });
  assert.equal(faux.state.callCount, 1, "the run went to the model although nobody could hear back");
});

test("a deferred prompt that did not come from runOnce is not stopped by abort(), waitForIdle() or dispose()", async () => {
  // The SDK keeps deferred texts and runs them once the dispatch is over. Nothing public clears them: dispose()
  // stops the events and the extensions' context, not the text.
  const { runtime, faux } = await fauxRuntime();
  faux.setResponses([fauxAssistantMessage("first answer"), fauxAssistantMessage([fauxToolCall("count", {})]), fauxAssistantMessage("deferred answer")]);
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  let handlerStarted = false;
  let toolRuns = 0;
  const side: ExtensionFactory = (pi) => {
    pi.on("agent_settled", async () => {
      handlerStarted = true;
      await gate;
    });
    pi.registerTool({
      name: "count",
      label: "Count",
      description: "Counts how often it runs.",
      parameters: Type.Object({}),
      execute: async () => {
        toolRuns += 1;
        return { content: [{ type: "text", text: "counted" }], details: {} };
      },
    });
  };
  const isolated = await createIsolatedSession(runtime, faux.getModel(), [side], ["count"]);
  void isolated.session.prompt("first");
  await waitFor(() => handlerStarted, "the settle handler to start");
  // Deferred: resolved at once, before any run started.
  await isolated.session.prompt("second");
  await isolated.session.abort();
  await isolated.dispose();
  release();
  await waitFor(() => faux.state.callCount === 3, "the deferred prompt to run to its end although the session was disposed");
  assert.equal(toolRuns, 1, "its tool ran, after dispose()");
});

test("runOnce's deadline while a before_agent_start or an agent_start handler is still running stops the run before its first model request", async () => {
  // The two windows report differently (the SDK announces "started" only once before_agent_start returned) and both
  // end without a model request.
  for (const [hook, expected] of [
    ["before_agent_start", /the prompt has not started/],
    ["agent_start", /the run was still going and has been asked to abort/],
  ] as const) {
    const { runtime, faux } = await fauxRuntime();
    faux.setResponses([fauxAssistantMessage("must not be requested")]);
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let handlerStarted = false;
    const hold = async (): Promise<void> => {
      handlerStarted = true;
      await gate;
    };
    const slow: ExtensionFactory = (pi) => {
      if (hook === "before_agent_start") pi.on("before_agent_start", hold);
      else pi.on("agent_start", hold);
    };
    const isolated = await createIsolatedSession(runtime, faux.getModel(), [slow]);
    // Only a run that is going is aborted at the deadline. A text that has not been announced yet is not (another
    // caller's run may be the active one): it is aborted the moment the SDK announces its start.
    const aborts: number[] = [];
    const abort = isolated.session.abort.bind(isolated.session);
    isolated.session.abort = () => {
      aborts.push(Date.now());
      return abort();
    };

    const running = runOnce(isolated.session, "hi", 60);
    await waitFor(() => handlerStarted, `the ${hook} handler to start`);
    await assert.rejects(running, (error: unknown) => {
      assert.ok(error instanceof RunTimedOutError);
      assert.equal(error.sessionUnusable, true);
      assert.match(error.message, expected);
      return true;
    });
    assert.equal(aborts.length, hook === "agent_start" ? 1 : 0, `${hook}: aborts at the deadline`);
    release();
    await waitFor(() => isolated.session.isIdle && !isolated.session.isStreaming, `the aborted run of the ${hook} case to settle`);
    assert.equal(faux.state.callCount, 0, `${hook}: the model was never asked`);
    const last = isolated.session.messages.findLast((message) => message.role === "assistant");
    assert.equal(last?.role === "assistant" ? last.stopReason : undefined, "aborted", hook);
    assert.equal(aborts.length, 1, `${hook}: one abort in all`);
    await isolated.dispose();
  }
});

test("runOnce throws the error prompt() rejected with when a subscriber throws, not a generic message", async () => {
  // A listener that throws before runOnce's own listener keeps the reply from it; prompt() then rejects, but only
  // after the settle handlers returned, which is after runOnce saw agent_settled.
  const h = await createHarness();
  h.session.subscribe((event) => {
    if (event.type === "message_end" && event.message.role === "assistant") throw new Error("subscriber boom");
  });
  h.faux.setResponses([fauxAssistantMessage("first reply")]);

  await assert.rejects(runOnce(h.session, "hi", 5_000), /subscriber boom/);
  h.session.dispose();
});

test("runOnce returns an empty string when the model replies with empty text", async () => {
  const h = await createHarness();
  h.faux.setResponses([fauxAssistantMessage("")]);

  assert.equal(await runOnce(h.session, "hi", 5_000), "");
  h.session.dispose();
});

test("a timed-out prompt that was deferred, or is still held by an input handler, is not sent to the model even when the host disposes the session first", async () => {
  // The document tells the host to dispose() a session whose text timed out. dispose() switches off the session's
  // event handling, through which an abort request reaches the Agent; runOnce therefore also arms the Agent itself.
  for (const hold of ["agent_settled", "input handler"] as const) {
    const { runtime, faux } = await fauxRuntime();
    faux.setResponses([fauxAssistantMessage("first answer"), fauxAssistantMessage("must not be requested")]);
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let handlerStarted = false;
    const slow: ExtensionFactory = (pi) => {
      if (hold === "agent_settled") {
        pi.on("agent_settled", async () => {
          handlerStarted = true;
          await gate;
        });
      } else {
        pi.on("input", async (event) => {
          if (event.text !== "second") return { action: "continue" };
          handlerStarted = true;
          await gate;
          return { action: "continue" };
        });
      }
    };
    const isolated = await createIsolatedSession(runtime, faux.getModel(), [slow]);
    if (hold === "agent_settled") {
      void isolated.session.prompt("first");
      await waitFor(() => handlerStarted, "the settle handler to start");
      await isolated.session.waitForIdle();
    } else {
      faux.setResponses([fauxAssistantMessage("first answer"), fauxAssistantMessage("must not be requested")]);
    }

    const running = runOnce(isolated.session, "second", 300);
    if (hold === "input handler") await waitFor(() => handlerStarted, "the input handler to start");
    await assert.rejects(running, (error: unknown) => {
      assert.ok(error instanceof RunTimedOutError);
      assert.equal(error.sessionUnusable, true);
      return true;
    });
    assert.equal(faux.state.callCount, hold === "agent_settled" ? 1 : 0);
    // What the document tells the host to do next, in this order.
    await isolated.dispose();
    release();
    await new Promise((resolve) => setTimeout(resolve, 150));
    assert.equal(faux.state.callCount, hold === "agent_settled" ? 1 : 0, `${hold}: the model was never asked about the timed-out text`);
  }
});

test("a guard left on the Agent by a timed-out text is released when prompt() then fails before the run starts, so the next request is not aborted", async () => {
  // After the deadline runOnce keeps a guard on the Agent for a text that has not started. The SDK then reports the
  // text started (the guard is armed) and the run fails before the Agent emits agent_start: prompt() rejects. A guard
  // that stayed armed would abort the next agent_start it saw, which is another request's.
  const { runtime, faux } = await fauxRuntime();
  faux.setResponses([fauxAssistantMessage("reached the model"), fauxAssistantMessage("spare")]);
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  let entered = false;
  const slow: ExtensionFactory = (pi) => {
    pi.on("before_agent_start", async () => {
      entered = true;
      await gate;
    });
  };
  const isolated = await createIsolatedSession(runtime, faux.getModel(), [slow]);
  const agent = isolated.session.agent;
  const realPrompt = agent.prompt.bind(agent);
  let failNext = true;
  (agent as { prompt: unknown }).prompt = async (...args: Parameters<typeof realPrompt>) => {
    if (failNext) {
      failNext = false;
      throw new Error("simulated: the run could not start");
    }
    return realPrompt(...args);
  };

  const running = runOnce(isolated.session, "first", 150);
  await waitFor(() => entered, "the before_agent_start handler to start");
  await assert.rejects(running, RunTimedOutError);
  release();
  await waitFor(() => !failNext, "the run that could not start");
  await new Promise((resolve) => setTimeout(resolve, 100));

  assert.equal(await runOnce(isolated.session, "second", 5_000), "reached the model", "the next request of the session is not aborted");
  assert.equal(faux.state.callCount, 1, "by the aborted text's request: it never reached the model");
  const last = isolated.session.messages.findLast((message) => message.role === "assistant");
  assert.equal(last?.role === "assistant" ? last.stopReason : undefined, "stop");
  await isolated.dispose();
});

test("runOnce reports PromptNotStartedException for a top-level extension command: the command runs and the model is not asked", async () => {
  let ran = 0;
  const commands: ExtensionFactory = (pi) => {
    pi.registerCommand("doit", {
      description: "Does something without a model.",
      handler: async () => {
        ran += 1;
      },
    });
  };
  const h = await createHarness({ factories: [commands] });
  h.faux.setResponses([fauxAssistantMessage("never requested")]);

  await assert.rejects(runOnce(h.session, "/doit", 5_000), PromptNotStartedException);

  assert.equal(ran, 1, "the command's handler ran");
  assert.equal(h.faux.state.callCount, 0, "no run started");
  h.session.dispose();
});

test("prompt() resolves without a run when an input handler takes the text, but only after that handler returned", async () => {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  let taking = false;
  const taker: ExtensionFactory = (pi) => {
    pi.on("input", async (event) => {
      if (event.text !== "taken") return { action: "continue" };
      taking = true;
      await gate;
      return { action: "handled" };
    });
  };
  const h = await createHarness({ factories: [taker] });
  h.faux.setResponses([fauxAssistantMessage("never requested")]);

  let resolved = false;
  const call = h.session.prompt("taken").then(() => {
    resolved = true;
  });
  await waitFor(() => taking, "the input handler to start");
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal(resolved, false, "prompt() waits for the handler that is holding the text");
  release();
  await call;
  assert.equal(h.faux.state.callCount, 0, "no run started");
  h.session.dispose();
});

test("prompt() resolves without a run when an extension command handler takes the text, but only after that handler returned", async () => {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  let taking = false;
  const commands: ExtensionFactory = (pi) => {
    pi.registerCommand("doit", {
      description: "Takes its time.",
      handler: async () => {
        taking = true;
        await gate;
      },
    });
  };
  const h = await createHarness({ factories: [commands] });
  h.faux.setResponses([fauxAssistantMessage("never requested")]);

  let resolved = false;
  const call = h.session.prompt("/doit").then(() => {
    resolved = true;
  });
  await waitFor(() => taking, "the command handler to start");
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal(resolved, false, "prompt() waits for the command handler that is holding the text");
  release();
  await call;
  assert.equal(h.faux.state.callCount, 0, "no run started");
  h.session.dispose();
});

test("a guard left on the Agent by a timed-out text is released when the handler holding the text throws: the error goes to onError, prompt() resolves, and the run is stopped as it starts", async () => {
  // A throwing handler is not a rejection of prompt(): the SDK hands the error to onError, the text starts as if
  // nothing had happened, and only the guard stops it, on its own agent_start, before the first model request.
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  let entered = false;
  const errors: ExtensionError[] = [];
  const holder: ExtensionFactory = (pi) => {
    pi.on("before_agent_start", async () => {
      entered = true;
      await gate;
      throw new Error("holder boom");
    });
  };
  const h = await createHarness({ factories: [holder], errors });
  // One reply queued: the stopped run makes no request, so this is the reply of the next one.
  h.faux.setResponses([fauxAssistantMessage("next answer")]);
  const agent = h.session.agent;
  const realPrompt = agent.prompt.bind(agent);
  let promptOutcome = "pending";
  (agent as { prompt: unknown }).prompt = (...args: Parameters<typeof realPrompt>) => {
    const call = realPrompt(...args);
    void call.then(
      () => {
        promptOutcome = "resolved";
      },
      (error: unknown) => {
        promptOutcome = `rejected: ${String(error)}`;
      },
    );
    return call;
  };

  const running = runOnce(h.session, "held", 60);
  await waitFor(() => entered, "the before_agent_start handler to start");
  await assert.rejects(running, RunTimedOutError);
  release();
  await waitFor(() => h.session.isIdle && !h.session.isStreaming, "the stopped run to settle");
  assert.equal(promptOutcome, "resolved", "the handler's exception does not reject prompt()");
  assert.deepEqual(errors.map((error) => String(error.error)), ["holder boom"], "it is reported through onError: the error is the handler's, its message as thrown");
  assert.equal(h.faux.state.callCount, 0, "the run was stopped on its own agent_start, before the first model request");
  const last = h.session.messages.findLast((message) => message.role === "assistant");
  assert.equal(last?.role === "assistant" ? last.stopReason : undefined, "aborted");
  assert.equal(await runOnce(h.session, "next", 5_000), "next answer", "the guard is gone: the next request is served");
  assert.equal(h.faux.state.callCount, 1);
  h.session.dispose();
});

test("abort() during a compaction that a settle handler started waits for it to end, and a text deferred behind that dispatch is refused instead of run", async () => {
  // The deferred-prompt window is not idle when a settle handler started a compaction. abort() then has something
  // to wait for, and prompt() refuses the deferred text while the compaction flag is set (a branch summary sets the
  // same flag and takes the same two code paths, says the source: abort() and the preflight of prompt()). The refusal
  // comes out of the earlier prompt(), whose dispatch held the text; the deferred prompt() itself had resolved at
  // once, as deferred prompts do.
  let session!: AgentSession;
  let armed = true;
  let compactHandlerEntered = false;
  let compactionSignalAborted = false;
  let releaseSettle!: () => void;
  let releaseCompact!: () => void;
  const settleGate = new Promise<void>((resolve) => {
    releaseSettle = resolve;
  });
  const compactGate = new Promise<void>((resolve) => {
    releaseCompact = resolve;
  });
  let compactionOutcome = "pending";
  const hooks: ExtensionFactory = (pi) => {
    pi.on("agent_settled", async () => {
      if (!armed) return;
      armed = false;
      void session.compact("a compaction that is not the caller's").then(
        () => {
          compactionOutcome = "resolved";
        },
        (error: unknown) => {
          compactionOutcome = `rejected: ${String(error)}`;
        },
      );
      await settleGate;
    });
    pi.on("session_before_compact", async (event) => {
      compactHandlerEntered = true;
      // What abort() cancels the compaction with is this signal. The handler returning { cancel: true } would end the
      // compaction too, so the signal is what tells the two apart.
      event.signal.addEventListener("abort", () => {
        compactionSignalAborted = true;
      });
      await compactGate;
      return { cancel: true };
    });
  };
  const h = await createHarness({ factories: [hooks] });
  session = h.session;
  // Keep almost nothing recent, so that the compaction has something to summarize.
  h.settingsManager.applyOverrides({ compaction: { keepRecentTokens: 1 } });
  h.faux.setResponses([fauxAssistantMessage("first answer"), fauxAssistantMessage("deferred answer")]);
  let firstOutcome = "pending";
  void session.prompt("first").then(
    () => {
      firstOutcome = "resolved";
    },
    (error: unknown) => {
      firstOutcome = `rejected: ${String(error)}`;
    },
  );
  await waitFor(() => compactHandlerEntered, "the compaction to be in progress");
  assert.equal(h.session.isCompacting, true);
  assert.equal(h.session.isIdle, false, "the run has settled, but the session is not idle while the compaction goes");

  let aborted = false;
  const aborting = session.abort().then(() => {
    aborted = true;
  });
  let deferredOutcome = "pending";
  void session.prompt("deferred").then(
    () => {
      deferredOutcome = "resolved";
    },
    (error: unknown) => {
      deferredOutcome = `rejected: ${String(error)}`;
    },
  );
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.equal(compactionSignalAborted, true, "abort() has cancelled the compaction: its signal is aborted while its handler is still waiting");
  assert.equal(aborted, false, "and abort() returns only once the session is idle");
  assert.equal(h.session.isCompacting, true, "the compaction lasts until its handler returns");
  assert.equal(deferredOutcome, "resolved", "the deferred prompt() itself resolves at once, before anything ran");

  releaseSettle();
  await waitFor(() => firstOutcome !== "pending", "the dispatch to end in a refusal");
  assert.equal(firstOutcome, "rejected: Error: Cannot submit a prompt while compaction is in progress. Wait for compaction to finish and retry.", "the deferred text is refused, out of the prompt() whose dispatch held it");
  assert.equal(h.faux.state.callCount, 1, "and it never reaches the model");
  assert.equal(aborted, false, "abort() is still waiting for the compaction");
  releaseCompact();
  await aborting;
  assert.match(compactionOutcome, /Compaction cancelled/);
  assert.equal(h.session.isIdle, true);
  assert.equal(h.faux.state.callCount, 1);
  h.session.dispose();
});

test("a registered extension command that was deferred behind that dispatch still runs: the command handlers run before the compaction check", async () => {
  // The refusal of the test above is for plain text. The session runs a registered extension command before it looks
  // for a compaction in progress, so the command is not refused: its handler runs while the session is still
  // compacting, and the prompt() that sent it resolves.
  let session!: AgentSession;
  let armed = true;
  let compactHandlerEntered = false;
  let releaseSettle!: () => void;
  let releaseCompact!: () => void;
  const settleGate = new Promise<void>((resolve) => {
    releaseSettle = resolve;
  });
  const compactGate = new Promise<void>((resolve) => {
    releaseCompact = resolve;
  });
  let commands = 0;
  let compactingWhenTheCommandRan: boolean | undefined;
  const hooks: ExtensionFactory = (pi) => {
    pi.on("agent_settled", async () => {
      if (!armed) return;
      armed = false;
      void session.compact("a compaction that is not the caller's").catch(() => {});
      await settleGate;
    });
    pi.on("session_before_compact", async () => {
      compactHandlerEntered = true;
      await compactGate;
      return { cancel: true };
    });
    pi.registerCommand("doit", {
      description: "Runs while a compaction is in progress.",
      handler: async () => {
        commands += 1;
        compactingWhenTheCommandRan = session.isCompacting;
      },
    });
  };
  const h = await createHarness({ factories: [hooks] });
  session = h.session;
  h.settingsManager.applyOverrides({ compaction: { keepRecentTokens: 1 } });
  h.faux.setResponses([fauxAssistantMessage("first answer"), fauxAssistantMessage("never requested")]);
  let firstOutcome = "pending";
  void session.prompt("first").then(
    () => {
      firstOutcome = "resolved";
    },
    (error: unknown) => {
      firstOutcome = `rejected: ${String(error)}`;
    },
  );
  await waitFor(() => compactHandlerEntered, "the compaction to be in progress");
  let deferredOutcome = "pending";
  void session.prompt("/doit").then(
    () => {
      deferredOutcome = "resolved";
    },
    (error: unknown) => {
      deferredOutcome = `rejected: ${String(error)}`;
    },
  );
  // While the first dispatch is still held, the command has not run: it is deferred behind that dispatch. The
  // prompt() that sent it has resolved already, as a prompt deferred behind a dispatch does.
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(commands, 0, "the command waits for the dispatch that is still held");
  assert.equal(deferredOutcome, "resolved", "while the prompt() that sent it resolved at once");
  releaseSettle();
  await waitFor(() => commands === 1 && firstOutcome !== "pending", "the command to run and the first prompt() to settle");
  assert.equal(compactingWhenTheCommandRan, true, "the command's handler ran while the compaction was still in progress");
  assert.equal(firstOutcome, "resolved", "no compaction check refused the command");
  assert.equal(deferredOutcome, "resolved");
  releaseCompact();
  await waitFor(() => h.session.isIdle, "the compaction to end");
  assert.equal(h.faux.state.callCount, 1, "and the command started no run");
  h.session.dispose();
});

test("runOnce's deadline while a settle handler's compaction is running reports the compaction and leaves it alone", async () => {
  let session: AgentSession | undefined;
  let armed = false;
  let compactHandlerEntered = false;
  let releaseSettle!: () => void;
  let releaseCompact!: () => void;
  const settleGate = new Promise<void>((resolve) => {
    releaseSettle = resolve;
  });
  const compactGate = new Promise<void>((resolve) => {
    releaseCompact = resolve;
  });
  const hooks: ExtensionFactory = (pi) => {
    pi.on("agent_settled", async () => {
      if (!armed) return;
      armed = false;
      // A compaction started by a settle handler and not awaited: isCompacting turns true after the run has settled.
      void session!.compact("a compaction that is not the caller's").catch(() => undefined);
      await settleGate;
    });
    pi.on("session_before_compact", async () => {
      compactHandlerEntered = true;
      // compact() itself calls abort() once before it starts; only what runOnce does from here on counts.
      aborts.length = 0;
      await compactGate;
      return { cancel: true };
    });
  };
  const h = await createHarness({ factories: [hooks] });
  session = h.session;
  // Keep almost nothing recent, so that the compaction has something to summarize.
  h.settingsManager.applyOverrides({ compaction: { keepRecentTokens: 1 } });
  const aborts: number[] = [];
  const abort = h.session.abort.bind(h.session);
  h.session.abort = () => {
    aborts.push(Date.now());
    return abort();
  };
  h.faux.setResponses([fauxAssistantMessage("seed answer"), fauxAssistantMessage("measure answer")]);
  assert.equal(await runOnce(h.session, "seed", 5_000), "seed answer");

  armed = true;
  const failure = await runOnce(h.session, "measure", 250).then(
    () => undefined,
    (error: unknown) => error,
  );
  assert.ok(failure instanceof RunTimedOutError, `a timeout, got ${String(failure)}`);
  assert.equal(failure.sessionUnusable, true);
  assert.match(failure.message, /the run had settled, but a compaction or a branch summary is in progress and was not touched/);
  assert.equal(aborts.length, 0, "runOnce aborted nothing once the compaction was running: it is not this text's");
  assert.equal(compactHandlerEntered, true, "a compaction was really in progress");
  assert.equal(h.session.getLastAssistantText(), "measure answer", "the reply is complete in the session");

  releaseSettle();
  releaseCompact();
  await waitFor(() => !h.session.isCompacting && h.session.isIdle, "the compaction to be called off");
  h.session.dispose();
});

test("runOnce releases every subscription it makes on each way out, except the guard for a text whose holder never returns", async () => {
  // A session that serves many requests must not collect listeners: one per call would keep closures and the
  // replies of every earlier run alive.
  type Subject = { subscribe: (listener: never) => () => void };
  const listenersOf = (session: AgentSession) => {
    const live = new Set<() => void>();
    const track = (subject: Subject) => {
      const real = subject.subscribe.bind(subject);
      subject.subscribe = ((listener: never) => {
        const stop = real(listener);
        const counted = () => {
          live.delete(counted);
          stop();
        };
        live.add(counted);
        return counted;
      }) as Subject["subscribe"];
    };
    track(session as unknown as Subject);
    track(session.agent as unknown as Subject);
    return live;
  };
  const commands: ExtensionFactory = (pi) => {
    pi.registerCommand("doit", { description: "Takes the text.", handler: async () => undefined });
  };

  const answered = await createHarness({ factories: [commands] });
  answered.faux.setResponses([fauxAssistantMessage("ok")]);
  const afterReply = listenersOf(answered.session);
  await runOnce(answered.session, "hi", 5_000);
  assert.equal(afterReply.size, 0, "a reply: every subscription is released");

  const afterCommand = listenersOf(answered.session);
  await assert.rejects(runOnce(answered.session, "/doit", 5_000), PromptNotStartedException);
  assert.equal(afterCommand.size, 0, "a command that takes the text: every subscription is released");
  answered.session.dispose();

  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  let entered = false;
  const holder: ExtensionFactory = (pi) => {
    pi.on("before_agent_start", async () => {
      entered = true;
      await gate;
    });
  };
  const { runtime, faux } = await fauxRuntime();
  faux.setResponses([fauxAssistantMessage("must not be requested")]);
  const isolated = await createIsolatedSession(runtime, faux.getModel(), [holder]);
  const beforeDeadline = listenersOf(isolated.session);
  const running = runOnce(isolated.session, "hi", 60);
  await waitFor(() => entered, "the before_agent_start handler to start");
  await assert.rejects(running, RunTimedOutError);
  assert.equal(beforeDeadline.size, 1, "a text that has not started keeps one guard, on the Agent");
  release();
  await waitFor(() => isolated.session.isIdle && !isolated.session.isStreaming, "the aborted run to settle");
  assert.equal(beforeDeadline.size, 0, "a deadline before the run was announced: the guard is released with the run it stopped");
  await isolated.dispose();

  // A deadline that falls while an agent_start handler holds the run: abort() is asked at the deadline, and the guard
  // on the Agent is released on the way out, not by a later start that never comes.
  let releaseStart!: () => void;
  const startGate = new Promise<void>((resolve) => {
    releaseStart = resolve;
  });
  let startEntered = false;
  const starter: ExtensionFactory = (pi) => {
    pi.on("agent_start", async () => {
      startEntered = true;
      await startGate;
    });
  };
  const startRuntime = await fauxRuntime();
  startRuntime.faux.setResponses([fauxAssistantMessage("must not be requested")]);
  const starting = await createIsolatedSession(startRuntime.runtime, startRuntime.faux.getModel(), [starter]);
  const atStart = listenersOf(starting.session);
  const startCall = runOnce(starting.session, "hi", 60);
  await waitFor(() => startEntered, "the agent_start handler to start");
  await assert.rejects(startCall, RunTimedOutError);
  assert.equal(atStart.size, 0, "a deadline inside agent_start: the guard is released on the way out, the abort having been asked at the deadline");
  releaseStart();
  await waitFor(() => starting.session.isIdle && !starting.session.isStreaming, "the stopped run to settle");
  assert.equal(startRuntime.faux.state.callCount, 0, "the run was stopped before its first model request");
  assert.equal(atStart.size, 0);
  await starting.dispose();

  // A timed-out text that is later taken by an input handler never runs: the report that says so releases the guard.
  let releaseTake!: () => void;
  const takeGate = new Promise<void>((resolve) => {
    releaseTake = resolve;
  });
  let taking = false;
  const taker: ExtensionFactory = (pi) => {
    pi.on("input", async (event) => {
      if (event.text !== "held") return { action: "continue" };
      taking = true;
      await takeGate;
      return { action: "handled" };
    });
  };
  const heldRuntime = await fauxRuntime();
  const held = await createIsolatedSession(heldRuntime.runtime, heldRuntime.faux.getModel(), [taker]);
  const afterTake = listenersOf(held.session);
  const heldCall = runOnce(held.session, "held", 150);
  await waitFor(() => taking, "the input handler to start");
  await assert.rejects(heldCall, RunTimedOutError);
  assert.equal(afterTake.size, 1, "the guard waits for a text that may still start");
  releaseTake();
  await assert.rejects(heldCall, RunTimedOutError, "the rejection is settled already");
  await waitFor(() => afterTake.size === 0, "the report that the text was handled to release the guard");
  heldRuntime.faux.setResponses([fauxAssistantMessage("next answer")]);
  assert.equal(await runOnce(held.session, "next", 5_000), "next answer", "nothing is left that could abort the next run");
  await held.dispose();

  // A timed-out text whose run then fails before agent_start: prompt() rejects, and that releases the guard too.
  let releaseFail!: () => void;
  const failGate = new Promise<void>((resolve) => {
    releaseFail = resolve;
  });
  let failing = false;
  const failingHooks: ExtensionFactory = (pi) => {
    pi.on("before_agent_start", async () => {
      failing = true;
      await failGate;
    });
  };
  const failingRuntime = await fauxRuntime();
  const broken = await createIsolatedSession(failingRuntime.runtime, failingRuntime.faux.getModel(), [failingHooks]);
  const afterFail = listenersOf(broken.session);
  const agent = broken.session.agent;
  const realPrompt = agent.prompt.bind(agent);
  let failNext = true;
  (agent as { prompt: unknown }).prompt = async (...args: Parameters<typeof realPrompt>) => {
    if (failNext) {
      failNext = false;
      throw new Error("simulated: the run could not start");
    }
    return realPrompt(...args);
  };
  const failingCall = runOnce(broken.session, "first", 150);
  await waitFor(() => failing, "the before_agent_start handler to start");
  await assert.rejects(failingCall, RunTimedOutError);
  releaseFail();
  await waitFor(() => !failNext, "the run that could not start");
  await waitFor(() => afterFail.size === 0, "the rejection of prompt() to release the guard");
  await broken.dispose();
});

test("when prompt()'s rejection is delayed behind a deferred run of another caller, runOnce reports a generic error while prompt() still rejects with its own", async () => {
  // prompt() releases the rejection of the first run only after the runs deferred during its settle dispatch have
  // finished. runOnce waits for that rejection a short, bounded moment; a run held longer than that makes it fall
  // back to the generic message. The reason is not lost: prompt() itself still rejects with it.
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  let second = false;
  const hooks: ExtensionFactory = (pi) => {
    pi.on("before_agent_start", async () => {
      if (second) await gate;
    });
  };
  const failing = await createHarness({ factories: [hooks] });
  failing.session.subscribe((event) => {
    if (event.type === "message_end" && event.message.role === "assistant") throw new Error("boom first");
  });
  failing.session.subscribe((event) => {
    if (event.type === "agent_settled" && !second) {
      second = true;
      void failing.session.prompt("second").catch(() => undefined);
    }
  });
  const real = failing.session.prompt.bind(failing.session);
  let firstPrompt: Promise<void> | undefined;
  failing.session.prompt = ((text: string, options?: Parameters<typeof real>[1]) => {
    const pending = real(text, options);
    if (text === "first") firstPrompt = pending;
    return pending;
  }) as typeof real;
  failing.faux.setResponses([fauxAssistantMessage("first reply"), fauxAssistantMessage("second reply")]);

  await assert.rejects(runOnce(failing.session, "first", 5_000), /run produced no assistant message/);
  release();
  await waitFor(() => failing.session.isIdle && !failing.session.isStreaming, "the deferred run to finish");
  await assert.rejects(firstPrompt ?? Promise.resolve(), /boom first/, "prompt() rejects with the real reason once the deferred run is over");
  failing.session.dispose();
});

test("runOnce rejects 'run was aborted' when an agent_before_settle handler aborts, although the reply's stopReason stays stop", async () => {
  const aborting: ExtensionFactory = (pi) => {
    pi.on("agent_before_settle", (_event, ctx) => {
      ctx.abort();
    });
  };
  const h = await createHarness({ factories: [aborting] });
  h.faux.setResponses([fauxAssistantMessage("the reply")]);

  await assert.rejects(runOnce(h.session, "hi", 5_000), /run was aborted/);
  assert.equal(h.session.getLastAssistantText(), "the reply", "the reply is complete; only agent_settled.aborted says that the run was aborted");
  h.session.dispose();
});
test("the credential source that getProviderAuthStatus() reports tells an auth-file key from an injected one", async () => {
  const previous = process.env.ANTHROPIC_API_KEY;
  delete process.env.ANTHROPIC_API_KEY;
  try {
    const authPath = join(mkdtempSync(join(tmpdir(), "pi-runtime-")), "auth.json");
    writeFileSync(authPath, JSON.stringify({ anthropic: { type: "api_key", key: "sk-file-value-for-test" } }));
    const runtime = await ModelRuntime.create({ authPath, modelsPath: null });
    await runtime.refresh({ allowNetwork: false });
    assert.equal(runtime.getProviderAuthStatus("anthropic").source, "stored", "the key comes from the runtime's auth file");
    await assert.rejects(assertOnlyProviders(runtime, []), /credential check failed: anthropic is not in the expected list \(stored\)/);
    // Same provider name, different key: only the keys check tells them apart.
    const injected = "sk-injected-value-for-test";
    await assert.rejects(assertOnlyProviders(runtime, ["anthropic"], { anthropic: injected }), /anthropic would not use the injected key \(stored\)/);
    runtime.setRuntimeApiKey("anthropic", injected);
    await runtime.refresh({ allowNetwork: false });
    assert.equal(runtime.getProviderAuthStatus("anthropic").source, "runtime");
    await assertOnlyProviders(runtime, ["anthropic"], { anthropic: injected });

    // The label is where the SDK got the key, not an environment variable: a provider registered in code is "environment" too.
    const faux = fauxProvider();
    runtime.registerNativeProvider(faux.provider);
    await runtime.refresh({ allowNetwork: false });
    assert.equal(runtime.getProviderAuthStatus("faux").source, "environment");
  } finally {
    if (previous === undefined) delete process.env.ANTHROPIC_API_KEY;
    else process.env.ANTHROPIC_API_KEY = previous;
  }
});
test("shutdown() on a session that dispose() already tore down tells extensions a second time, on a stale context", async () => {
  const { runtime, faux } = await fauxRuntime();
  let shutdowns = 0;
  const reading: ExtensionFactory = (pi) => {
    pi.on("session_shutdown", (_event, ctx) => {
      shutdowns += 1;
      void ctx.cwd;
    });
  };
  const isolated = await createIsolatedSession(runtime, faux.getModel(), [reading]);
  const reported: string[] = [];
  const original = console.error;
  console.error = (...args: unknown[]) => {
    reported.push(args.map(String).join(" "));
  };
  try {
    await isolated.dispose(1_000);
    assert.equal(shutdowns, 1);
    await shutdown(new Map([["one", isolated.session]]), runtime, 1_000);
  } finally {
    console.error = original;
  }
  assert.equal(shutdowns, 2, "the session was disposed, yet shutdown() dispatched session_shutdown again");
  assert.ok(reported.some((line) => line.includes("stale")), `the second handler got an invalid context, reported through onError: ${reported.join(" | ")}`);
});
