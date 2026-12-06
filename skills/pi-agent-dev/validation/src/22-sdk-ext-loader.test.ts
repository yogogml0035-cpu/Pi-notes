// ExtensionAPI at runtime and DefaultResourceLoader discovery, defaults and reload semantics.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import {
  DefaultResourceLoader,
  type ExtensionAPI,
  type ExtensionFactory,
  type InlineExtension,
  type PathMetadata,
  SettingsManager,
} from "@earendil-works/pi-coding-agent";
import { createHarness } from "./kit.ts";

function makeDirs(): { cwd: string; agentDir: string } {
  const root = mkdtempSync(join(tmpdir(), "pi-agent-dev-extloader-"));
  const cwd = join(root, "project");
  const agentDir = join(root, "agent");
  mkdirSync(cwd, { recursive: true });
  mkdirSync(agentDir, { recursive: true });
  return { cwd, agentDir };
}

function writeFile(path: string, body: string): string {
  writeFileSync(path, body);
  return path;
}

const extensionSource = (body: string): string =>
  ['import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";', body].join("\n");

test("resource loader getters return empty results until reload() completes", async () => {
  const { cwd, agentDir } = makeDirs();
  const loader = new DefaultResourceLoader({
    cwd,
    agentDir,
    extensionFactories: [() => {}],
    systemPrompt: "You are the host.",
  });
  assert.equal(loader.getSystemPrompt(), undefined);
  assert.deepEqual(loader.getExtensions().extensions, []);
  assert.deepEqual(loader.getSkills().skills, []);
  assert.deepEqual(loader.getPrompts().prompts, []);
  assert.deepEqual(loader.getAgentsFiles().agentsFiles, []);
  assert.deepEqual(loader.getThemes().themes, []);
  assert.equal(loader.getSystemPromptSource(), undefined);
  assert.deepEqual(loader.getAppendSystemPrompt(), []);
  assert.deepEqual(loader.getAppendSystemPromptSources(), []);

  await loader.reload();

  assert.equal(loader.getSystemPrompt(), "You are the host.");
  assert.equal(loader.getExtensions().extensions.length, 1);
  assert.deepEqual(loader.getExtensions().errors, []);
});

test("named inline extensions report <inline:name> in diagnostics and bare factories their index", async () => {
  const { cwd, agentDir } = makeDirs();
  const loader = new DefaultResourceLoader({
    cwd,
    agentDir,
    extensionFactories: [
      () => {},
      {
        name: "boom",
        factory: () => {
          throw new Error("kaboom");
        },
      },
    ],
  });
  await loader.reload();
  const errors = loader.getExtensions().errors;
  assert.deepEqual(
    errors.map((error) => error.path),
    ["<inline:boom>"],
  );
  assert.match(errors[0]!.error, /kaboom/);
  assert.deepEqual(
    loader.getExtensions().extensions.map((extension) => extension.path),
    ["<inline:1>"],
  );
});

test("reload() runs every factory again and replaces the extension set", async () => {
  const { cwd, agentDir } = makeDirs();
  let runs = 0;
  const loader = new DefaultResourceLoader({
    cwd,
    agentDir,
    extensionFactories: [
      () => {
        runs += 1;
      },
    ],
  });
  await loader.reload();
  const first = loader.getExtensions().extensions[0];
  await loader.reload();
  assert.equal(runs, 2);
  assert.equal(loader.getExtensions().extensions.length, 1);
  assert.notEqual(loader.getExtensions().extensions[0], first);
});

test("additionalExtensionPaths load .ts extension files even when noExtensions is set", async () => {
  const { cwd, agentDir } = makeDirs();
  const extensionPath = writeFile(
    join(cwd, "file-extension.ts"),
    extensionSource(
      'export default function (pi: ExtensionAPI): void { pi.registerCommand("from-file", { description: "x", handler: async () => {} }); }',
    ),
  );
  const loader = new DefaultResourceLoader({
    cwd,
    agentDir,
    noExtensions: true,
    additionalExtensionPaths: [extensionPath],
  });
  await loader.reload();
  assert.deepEqual(loader.getExtensions().errors, []);
  assert.deepEqual(
    loader.getExtensions().extensions.map((extension) => extension.path),
    [extensionPath],
  );
  assert.equal(loader.getExtensions().extensions[0]!.commands.has("from-file"), true);
});

test("an extension file must default-export one factory; arrays and objects are rejected", async () => {
  const { cwd, agentDir } = makeDirs();
  const arrayPath = writeFile(join(cwd, "array-extension.ts"), "export default [() => {}];\n");
  const objectPath = writeFile(join(cwd, "object-extension.ts"), 'export default { name: "named", factory: () => {} };\n');
  const loader = new DefaultResourceLoader({
    cwd,
    agentDir,
    noExtensions: true,
    additionalExtensionPaths: [arrayPath, objectPath],
  });
  await loader.reload();
  const errors = loader.getExtensions().errors;
  assert.equal(errors.length, 2);
  for (const error of errors) assert.match(error.error, /does not export a valid factory function/);
  assert.equal(loader.getExtensions().extensions.length, 0);
});

test("builtin:true factories load by default, are skipped by noExtensions and load through builtin:<name>", async () => {
  const { cwd, agentDir } = makeDirs();
  let runs = 0;
  const probe: InlineExtension = {
    name: "probe",
    factory: () => {
      runs += 1;
    },
    builtin: true,
  };
  const makeLoader = (options: {
    noExtensions?: boolean;
    additionalExtensionPaths?: string[];
    disabledBuiltinExtensions?: string[];
  }): DefaultResourceLoader => new DefaultResourceLoader({ cwd, agentDir, extensionFactories: [probe], ...options });

  const byDefault = makeLoader({});
  await byDefault.reload();
  assert.equal(runs, 1);
  assert.deepEqual(
    byDefault.getExtensions().extensions.map((extension) => extension.path),
    ["builtin:probe"],
  );

  const off = makeLoader({ noExtensions: true });
  await off.reload();
  assert.equal(runs, 1);
  assert.equal(off.getExtensions().extensions.length, 0);

  const explicit = makeLoader({ noExtensions: true, additionalExtensionPaths: ["builtin:probe"] });
  await explicit.reload();
  assert.equal(runs, 2);
  assert.deepEqual(
    explicit.getExtensions().extensions.map((extension) => extension.path),
    ["builtin:probe"],
  );

  const disabled = makeLoader({
    noExtensions: true,
    additionalExtensionPaths: ["builtin:probe"],
    disabledBuiltinExtensions: ["probe"],
  });
  await disabled.reload();
  assert.equal(runs, 2);
  assert.equal(disabled.getExtensions().extensions.length, 0);
});

test("a replaceable extension yields to a non-replaceable one registering the same command", async () => {
  const { cwd, agentDir } = makeDirs();
  const command = (pi: ExtensionAPI): void => {
    pi.registerCommand("clash", { description: "x", handler: async () => {} });
  };
  const loader = new DefaultResourceLoader({
    cwd,
    agentDir,
    extensionFactories: [
      { name: "fallback", factory: command, replaceable: true },
      { name: "owner", factory: command },
    ],
  });
  await loader.reload();
  assert.deepEqual(
    loader.getExtensions().extensions.map((extension) => extension.path),
    ["<inline:owner>"],
  );
});

test("agent-dir extensions load without trust; project .pi extensions need projectTrusted", async () => {
  const { cwd, agentDir } = makeDirs();
  mkdirSync(join(agentDir, "extensions"), { recursive: true });
  writeFile(
    join(agentDir, "extensions", "global.ts"),
    extensionSource(
      'export default function (pi: ExtensionAPI): void { pi.registerCommand("global-ext", { description: "x", handler: async () => {} }); }',
    ),
  );
  mkdirSync(join(cwd, ".pi", "extensions"), { recursive: true });
  writeFile(
    join(cwd, ".pi", "extensions", "project.ts"),
    extensionSource(
      'export default function (pi: ExtensionAPI): void { pi.registerCommand("project-ext", { description: "x", handler: async () => {} }); }',
    ),
  );

  const untrusted = new DefaultResourceLoader({
    cwd,
    agentDir,
    settingsManager: SettingsManager.inMemory({}, { projectTrusted: false }),
  });
  await untrusted.reload();
  const untrustedCommands = untrusted
    .getExtensions()
    .extensions.flatMap((extension) => [...extension.commands.keys()]);
  assert.deepEqual(untrustedCommands.sort(), ["global-ext"]);

  const trusted = new DefaultResourceLoader({
    cwd,
    agentDir,
    settingsManager: SettingsManager.inMemory({}, { projectTrusted: true }),
  });
  await trusted.reload();
  const trustedCommands = trusted
    .getExtensions()
    .extensions.flatMap((extension) => [...extension.commands.keys()]);
  assert.deepEqual(trustedCommands.sort(), ["global-ext", "project-ext"]);
});

test("context files are discovered without project trust; noContextFiles is the only switch", async () => {
  const { cwd, agentDir } = makeDirs();
  writeFile(join(agentDir, "AGENTS.md"), "global context");
  writeFile(join(cwd, "AGENTS.md"), "project context");

  const untrusted = new DefaultResourceLoader({
    cwd,
    agentDir,
    settingsManager: SettingsManager.inMemory({}, { projectTrusted: false }),
  });
  await untrusted.reload();
  assert.deepEqual(
    untrusted.getAgentsFiles().agentsFiles.map((file) => file.content),
    ["global context", "project context"],
  );

  const off = new DefaultResourceLoader({
    cwd,
    agentDir,
    settingsManager: SettingsManager.inMemory({}, { projectTrusted: false }),
    noContextFiles: true,
  });
  await off.reload();
  assert.deepEqual(off.getAgentsFiles().agentsFiles, []);
});

test("noSkills stops skill discovery but additionalSkillPaths still load", async () => {
  const { cwd, agentDir } = makeDirs();
  const skillsDir = join(agentDir, "skills");
  mkdirSync(join(skillsDir, "demo"), { recursive: true });
  writeFile(join(skillsDir, "demo", "SKILL.md"), "---\nname: demo\ndescription: Demo skill\n---\n\nBody.\n");

  const auto = new DefaultResourceLoader({ cwd, agentDir });
  await auto.reload();
  assert.ok(auto.getSkills().skills.some((skill) => skill.name === "demo"));

  const off = new DefaultResourceLoader({ cwd, agentDir, noSkills: true });
  await off.reload();
  assert.equal(off.getSkills().skills.length, 0);

  const explicit = new DefaultResourceLoader({ cwd, agentDir, noSkills: true, additionalSkillPaths: [skillsDir] });
  await explicit.reload();
  assert.deepEqual(
    explicit.getSkills().skills.map((skill) => skill.name),
    ["demo"],
  );
});

test("SYSTEM.md and APPEND_SYSTEM.md in the agent dir are the base the overrides receive", async () => {
  const { cwd, agentDir } = makeDirs();
  writeFile(join(agentDir, "SYSTEM.md"), "GLOBAL PROMPT");
  writeFile(join(agentDir, "APPEND_SYSTEM.md"), "GLOBAL APPEND");
  let promptBase: string | undefined;
  let appendBase: string[] | undefined;
  const loader = new DefaultResourceLoader({
    cwd,
    agentDir,
    systemPromptOverride: (base) => {
      promptBase = base;
      return `${base} + override`;
    },
    appendSystemPromptOverride: (base) => {
      appendBase = base;
      return [...base, "extra"];
    },
  });
  await loader.reload();
  assert.equal(promptBase, "GLOBAL PROMPT");
  assert.equal(loader.getSystemPrompt(), "GLOBAL PROMPT + override");
  assert.deepEqual(appendBase, ["GLOBAL APPEND"]);
  assert.deepEqual(loader.getAppendSystemPrompt(), ["GLOBAL APPEND", "extra"]);
});

test("override callbacks receive the discovered base and their return replaces it", async () => {
  const { cwd, agentDir } = makeDirs();
  const loader = new DefaultResourceLoader({
    cwd,
    agentDir,
    noContextFiles: true,
    agentsFilesOverride: (base) => ({
      agentsFiles: [{ path: "/virtual/AGENTS.md", content: `base=${base.agentsFiles.length}` }],
    }),
    skillsOverride: (base) => ({
      skills: base.skills,
      diagnostics: [...base.diagnostics, { type: "warning", message: "seen-by-override", path: cwd }],
    }),
  });
  await loader.reload();
  assert.deepEqual(loader.getAgentsFiles().agentsFiles, [{ path: "/virtual/AGENTS.md", content: "base=0" }]);
  assert.ok(loader.getSkills().diagnostics.some((diagnostic) => diagnostic.message === "seen-by-override"));
});

test("extendResources adds resources without a second reload", async () => {
  const { cwd, agentDir } = makeDirs();
  const skillDir = join(cwd, "extra-skill");
  mkdirSync(skillDir, { recursive: true });
  writeFile(join(skillDir, "SKILL.md"), "---\nname: extra\ndescription: Extra skill\n---\n");
  let factoryRuns = 0;
  const counting: ExtensionFactory = () => {
    factoryRuns += 1;
  };
  const loader = new DefaultResourceLoader({ cwd, agentDir, noSkills: true, extensionFactories: [counting] });
  await loader.reload();
  assert.equal(factoryRuns, 1);
  assert.equal(loader.getSkills().skills.length, 0);
  const metadata: PathMetadata = { source: "cli", scope: "temporary", origin: "top-level", baseDir: skillDir };
  loader.extendResources({ skillPaths: [{ path: skillDir, metadata }] });
  assert.deepEqual(
    loader.getSkills().skills.map((skill) => skill.name),
    ["extra"],
  );
  assert.equal(factoryRuns, 1, "extendResources does not run the extension factories again");
});

test("ExtensionAPI reads tools and settings and ignores unknown names in setActiveTools", async () => {
  let snapshot:
    | {
        all: string[];
        builtinSources: string[];
        active: string[];
        settings: object | undefined;
      }
    | undefined;
  const h = await createHarness({
    factories: [
      (pi) => {
        pi.on("session_start", () => {
          const all = pi.getAllTools();
          snapshot = {
            all: all.map((tool) => tool.name),
            builtinSources: all.filter((tool) => tool.sourceInfo.source === "builtin").map((tool) => tool.name),
            active: pi.getActiveTools(),
            settings: pi.getSettings(),
          };
          pi.setActiveTools(["read", "does-not-exist"]);
        });
      },
    ],
  });
  assert.ok(snapshot);
  for (const name of ["read", "bash", "edit", "write"]) {
    assert.equal(snapshot.all.includes(name), true, `getAllTools() should list ${name}`);
    assert.equal(snapshot.builtinSources.includes(name), true, `${name} should have a builtin source`);
    assert.equal(snapshot.active.includes(name), true, `${name} should be active by default`);
  }
  assert.equal(typeof snapshot.settings, "object");
  assert.deepEqual(h.session.getActiveToolNames(), ["read"]);
  h.session.dispose();
});

test("headless UI resolves select and input to undefined and reports mode print", async () => {
  const h = await createHarness({
    factories: [
      (pi) => {
        pi.registerTool({
          name: "ui_probe",
          label: "UI probe",
          description: "Reads the default UI context.",
          parameters: Type.Object({}),
          execute: async (_toolCallId, _params, _signal, _onUpdate, ctx) => ({
            content: [
              {
                type: "text",
                text: `select=${await ctx.ui.select("t", ["a"])} input=${await ctx.ui.input("t")} mode=${ctx.mode} hasUI=${ctx.hasUI}`,
              },
            ],
            details: {},
          }),
        });
      },
    ],
    tools: ["ui_probe"],
  });
  h.faux.setResponses([fauxAssistantMessage([fauxToolCall("ui_probe", {})]), fauxAssistantMessage("done")]);
  await h.session.prompt("go");
  const result = h.session.messages.findLast((message) => message.role === "toolResult");
  assert.match(JSON.stringify(result?.content), /select=undefined input=undefined mode=print hasUI=false/);
  h.session.dispose();
});

test("pi.getSettings() returns explicit settings; unset fields stay undefined in an in-memory manager", async () => {
  let cacheWarming: unknown;
  const h = await createHarness({
    factories: [
      (pi) => {
        pi.on("session_start", () => {
          cacheWarming = pi.getSettings().cacheWarming;
        });
      },
    ],
  });
  assert.equal(cacheWarming, undefined);
  h.session.dispose();
});

test("pi.on returns an unsubscribe function that removes only that registration", async () => {
  let seen = 0;
  const h = await createHarness({
    factories: [
      (pi) => {
        const off = pi.on("agent_start", () => {
          seen += 1;
        });
        pi.on("agent_start", () => {
          seen += 10;
        });
        off();
      },
    ],
  });
  h.faux.setResponses([fauxAssistantMessage("ok")]);
  await h.session.prompt("hi");
  assert.equal(seen, 10);
  h.session.dispose();
});

test("an async extension factory is awaited before session_start runs", async () => {
  const order: string[] = [];
  const h = await createHarness({
    factories: [
      async (pi) => {
        await new Promise((resolve) => setTimeout(resolve, 10));
        order.push("factory");
        pi.on("session_start", () => {
          order.push("session_start");
        });
      },
    ],
  });
  assert.deepEqual(order, ["factory", "session_start"]);
  h.session.dispose();
});

test("duplicate extension commands keep both, suffixed in load order", async () => {
  const h = await createHarness({
    factories: [
      (pi) => pi.registerCommand("dup", { description: "first", handler: async () => {} }),
      (pi) => pi.registerCommand("dup", { description: "second", handler: async () => {} }),
    ],
  });
  const names = h.session.extensionRunner.getRegisteredCommands().map((command) => command.invocationName);
  assert.deepEqual(
    names.filter((name) => name.startsWith("dup")),
    ["dup:1", "dup:2"],
  );
  h.session.dispose();
});
test("extensions load in path order: additionalExtensionPaths, then settings and auto-discovered paths, then inline factories", async () => {
  const { cwd, agentDir } = makeDirs();
  const body = "export default function (): void {}\n";
  const explicit = writeFile(join(cwd, "a.ts"), body);
  const fromSettings = writeFile(join(cwd, "b.ts"), body);
  mkdirSync(join(agentDir, "extensions"), { recursive: true });
  const discovered = writeFile(join(agentDir, "extensions", "c.ts"), body);
  let loader = new DefaultResourceLoader({
    cwd,
    agentDir,
    settingsManager: SettingsManager.inMemory({ extensions: [fromSettings] }, { projectTrusted: false }),
    additionalExtensionPaths: [explicit],
    noSkills: true,
    noPromptTemplates: true,
    noThemes: true,
    noContextFiles: true,
    extensionFactories: [() => {}],
  });
  await loader.reload();
  assert.deepEqual(loader.getExtensions().extensions.map((extension) => extension.path), [explicit, fromSettings, discovered, "<inline:1>"]);
  assert.deepEqual(loader.getExtensions().errors, []);
});

test("a directory given as an extension path loads through its pi.extensions manifest, or through index.ts or index.js", async () => {
  const { cwd, agentDir } = makeDirs();
  const body = "export default function (): void {}\n";
  const withManifest = join(cwd, "with-manifest");
  mkdirSync(withManifest, { recursive: true });
  const declared = writeFile(join(withManifest, "declared.ts"), body);
  // A manifest wins over an index file present in the same directory.
  writeFile(join(withManifest, "index.ts"), body);
  writeFileSync(join(withManifest, "package.json"), JSON.stringify({ name: "with-manifest", pi: { extensions: ["./declared.ts"] } }));
  const withIndex = join(cwd, "with-index");
  mkdirSync(withIndex, { recursive: true });
  writeFile(join(withIndex, "index.ts"), body);
  const empty = join(cwd, "empty");
  mkdirSync(empty, { recursive: true });
  const loader = new DefaultResourceLoader({
    cwd,
    agentDir,
    settingsManager: SettingsManager.inMemory({}, { projectTrusted: false }),
    additionalExtensionPaths: [withManifest, withIndex, empty],
    noSkills: true,
    noPromptTemplates: true,
    noThemes: true,
    noContextFiles: true,
  });
  await loader.reload();
  // A directory resolved through its index file keeps the directory path; a manifest entry reports the declared file.
  assert.deepEqual(loader.getExtensions().extensions.map((extension) => extension.path), [declared, withIndex]);
  // A directory with neither a manifest nor an index file is reported, not skipped silently.
  assert.equal(loader.getExtensions().errors.length, 1);
  assert.equal(loader.getExtensions().errors[0]?.path, empty);
  assert.match(loader.getExtensions().errors[0]?.error ?? "", /Failed to load extension: Cannot find module/);
});
