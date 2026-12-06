// How the tools / noTools / excludeTools options select the initial tool set.
import assert from "node:assert/strict";
import { test } from "node:test";
import { Type } from "typebox";
import { createAgentSession, DefaultResourceLoader, type ExtensionFactory, SessionManager } from "@earendil-works/pi-coding-agent";
import { createHarness } from "./kit.ts";

const biz: ExtensionFactory = (pi) => {
  pi.registerTool({
    name: "biz",
    label: "Biz",
    description: "A tool registered by an extension.",
    parameters: Type.Object({}),
    execute: async () => ({ content: [{ type: "text", text: "ok" }], details: {} }),
  });
};

async function activeToolsFor(options: Record<string, unknown>): Promise<string[]> {
  const h = await createHarness({ factories: [biz] });
  const { session } = await createAgentSession({
    cwd: h.agentDir,
    agentDir: h.agentDir,
    modelRuntime: h.modelRuntime,
    model: h.faux.getModel(),
    resourceLoader: h.resourceLoader,
    ...options,
    sessionManager: SessionManager.inMemory(h.agentDir),
    settingsManager: h.settingsManager,
  });
  const names = [...session.getActiveToolNames()].sort();
  session.dispose();
  h.session.dispose();
  return names;
}

test("without an option the four built-in tools and extension tools are active", async () => {
  assert.deepEqual(await activeToolsFor({}), ["bash", "biz", "edit", "read", "write"]);
});

test("noTools: 'builtin' keeps extension tools; noTools: 'all' keeps nothing", async () => {
  assert.deepEqual(await activeToolsFor({ noTools: "builtin" }), ["biz"]);
  assert.deepEqual(await activeToolsFor({ noTools: "all" }), []);
});

test("a tools list of names is an allowlist", async () => {
  assert.deepEqual(await activeToolsFor({ tools: ["biz"] }), ["biz"]);
  assert.deepEqual(await activeToolsFor({ tools: [] }), []);
});

test("a tools list made only of +name / -name entries edits the default selection", async () => {
  assert.deepEqual(await activeToolsFor({ tools: ["-bash", "-write"] }), ["biz", "edit", "read"]);
  assert.deepEqual(await activeToolsFor({ tools: ["+biz"] }), ["bash", "biz", "edit", "read", "write"]);
});

test("+name / -name entries take exact names: a pattern among them is rejected", async () => {
  await assert.rejects(activeToolsFor({ tools: ["+biz", "-*"] }), /Invalid tools option: \+name and -name entries take exact tool names, not patterns/);
});

test("mixing +name entries with plain names is rejected", async () => {
  await assert.rejects(activeToolsFor({ tools: ["read", "+biz"] }), /Invalid tools option/);
});

test("tools: ['codemode'] replaces the default set; ['+codemode'] adds codemode to it", async () => {
  // codemode is a built-in that a host supplies through its factory, so the loader is built here rather than taken
  // from the harness.
  const { createCodemodeExtension } = await import("@earendil-works/pi-coding-agent");
  const sets = async (tools: string[]) => {
    const h = await createHarness({ factories: [biz] });
    const loader = new DefaultResourceLoader({
      cwd: h.agentDir,
      agentDir: h.agentDir,
      settingsManager: h.settingsManager,
      noExtensions: true,
      extensionFactories: [createCodemodeExtension({ mode: "on" }), biz],
      noSkills: true,
      noPromptTemplates: true,
      noThemes: true,
      noContextFiles: true,
    });
    await loader.reload();
    const { session } = await createAgentSession({
      cwd: h.agentDir,
      agentDir: h.agentDir,
      modelRuntime: h.modelRuntime,
      model: h.faux.getModel(),
      resourceLoader: loader,
      tools,
      sessionManager: SessionManager.inMemory(h.agentDir),
      settingsManager: h.settingsManager,
    });
    const names = {
      registered: session.getAllTools().map((tool) => tool.name).sort(),
      active: [...session.getActiveToolNames()].sort(),
    };
    session.dispose();
    h.session.dispose();
    return names;
  };
  assert.deepEqual(await sets(["codemode"]), { registered: ["codemode"], active: ["codemode"] });
  // The registry under a +name list also holds the built-in tools that are off by default (find, grep, ls,
  // powershell); a plain name list registers only what it names.
  assert.deepEqual(await sets(["+codemode"]), {
    registered: ["bash", "biz", "codemode", "edit", "find", "grep", "ls", "powershell", "read", "write"],
    active: ["bash", "biz", "codemode", "edit", "read", "write"],
  });
});

test("excludeTools applies after the allowlist", async () => {
  assert.deepEqual(await activeToolsFor({ tools: ["read", "bash", "biz"], excludeTools: ["bash"] }), ["biz", "read"]);
});
