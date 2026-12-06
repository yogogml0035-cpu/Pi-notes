// Context resources: skills, prompt templates and AGENTS.md context files — discovery, overrides,
// prompt rendering, and slash dispatch.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fauxAssistantMessage, getCurrentSystemPrompt } from "@earendil-works/pi-ai";
import {
  createAgentSession,
  createSyntheticSourceInfo,
  DefaultResourceLoader,
  type ExtensionFactory,
  SessionManager,
  SettingsManager,
  type Skill,
} from "@earendil-works/pi-coding-agent";
import { captureNextRequest, createHarness, type Harness } from "./kit.ts";

function tempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

function writeSkill(root: string, folder: string, frontmatter: string, body: string): string {
  const skillDir = join(root, folder);
  mkdirSync(skillDir, { recursive: true });
  writeFileSync(join(skillDir, "SKILL.md"), `---\n${frontmatter}\n---\n\n${body}\n`);
  return skillDir;
}

interface ResourceSessionOptions {
  cwd: string;
  /** Defaults to the harness agentDir. */
  agentDir?: string;
  settingsManager?: SettingsManager;
  /** Extra DefaultResourceLoader options; the rest are pinned to "no ambient discovery". */
  loader?: Partial<ConstructorParameters<typeof DefaultResourceLoader>[0]>;
  factories?: ExtensionFactory[];
  /** Passed to createAgentSession; undefined keeps the SDK default tool set. */
  tools?: string[];
}

/** A session over a loader whose discovery is limited to what the test passes in. */
async function resourceSession(options: ResourceSessionOptions): Promise<Harness> {
  const base = await createHarness();
  base.session.dispose();
  const agentDir = options.agentDir ?? base.agentDir;
  const settingsManager = options.settingsManager ?? base.settingsManager;
  const loader = new DefaultResourceLoader({
    noExtensions: true,
    noSkills: true,
    noPromptTemplates: true,
    noThemes: true,
    noContextFiles: true,
    ...options.loader,
    cwd: options.cwd,
    agentDir,
    settingsManager,
    extensionFactories: options.factories ?? [],
  });
  await loader.reload();
  const { session } = await createAgentSession({
    cwd: options.cwd,
    agentDir,
    modelRuntime: base.modelRuntime,
    model: base.faux.getModel(),
    resourceLoader: loader,
    ...(options.tools ? { tools: options.tools } : {}),
    sessionManager: SessionManager.inMemory(options.cwd),
    settingsManager,
  });
  await session.bindExtensions({ mode: "print" });
  const events: string[] = [];
  session.subscribe((event) => events.push(event.type));
  return { ...base, resourceLoader: loader, session, settingsManager, events };
}

interface Captured {
  system: string;
  /** Text blocks of the last user message in the request. */
  userText: string;
}

function messageText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((block) => (block && typeof block === "object" && "type" in block && block.type === "text" && "text" in block ? String(block.text) : ""))
    .join("");
}

/** Records the prompt and the last user message of the next model request, then answers "ok". */
function captureNext(harness: Harness): Captured {
  const captured: Captured = { system: "", userText: "" };
  harness.faux.setResponses([
    (context) => {
      captured.system = getCurrentSystemPrompt(context.messages);
      const user = [...context.messages].reverse().find((message) => message.role === "user") as { content?: unknown } | undefined;
      captured.userText = user ? messageText(user.content) : "";
      return fauxAssistantMessage("ok");
    },
  ]);
  return captured;
}

test("a skill from an explicit path is advertised in the prompt's available_skills list", async () => {
  const project = tempDir("dg-c-skill-");
  const skillDir = writeSkill(
    project,
    "pdf-tools",
    "name: pdf-tools\ndescription: Extract text from PDFs. Use when reading a PDF.",
    "# PDF tools\n\nRead references/formats.md before converting.",
  );
  // noSkills remains true: it turns off discovery of user and project skill directories, not the
  // explicit additionalSkillPaths this loader was given.
  const h = await resourceSession({ cwd: project, loader: { additionalSkillPaths: [skillDir] } });

  assert.deepEqual(h.resourceLoader.getSkills().skills.map((skill) => skill.name), ["pdf-tools"]);
  assert.equal(h.resourceLoader.getSkills().skills[0]?.filePath, join(skillDir, "SKILL.md"));
  const captured = captureNext(h);
  await h.session.prompt("go");
  assert.match(captured.system, /<skills>/);
  assert.match(captured.system, /<available_skills>/);
  assert.match(captured.system, /<name>pdf-tools<\/name>/);
  assert.match(captured.system, /<description>Extract text from PDFs\. Use when reading a PDF\.<\/description>/);
  assert.ok(captured.system.includes(`<location>${join(skillDir, "SKILL.md")}</location>`));
  // The instructions themselves are not injected, only the name, description and path.
  assert.equal(captured.system.includes("Read references/formats.md"), false);
  h.session.dispose();
});

test("skills reach the prompt only when a read or bash reader is declared", async () => {
  const project = tempDir("dg-c-skill-tools-");
  const skillDir = writeSkill(project, "pdf-tools", "name: pdf-tools\ndescription: Extract text from PDFs.", "# PDF tools");
  const h = await resourceSession({
    cwd: project,
    loader: { additionalSkillPaths: [skillDir] },
    tools: [],
  });
  assert.equal(h.resourceLoader.getSkills().skills.length, 1);
  const captured = captureNext(h);
  await h.session.prompt("go");
  assert.equal(captured.system.includes("<available_skills>"), false);
  h.session.dispose();
});

test("disable-model-invocation hides a skill from the prompt but /skill:name still expands it", async () => {
  const project = tempDir("dg-c-skill-secret-");
  const skillDir = writeSkill(
    project,
    "secret-skill",
    "name: secret-skill\ndescription: Internal runbook.\ndisable-model-invocation: true",
    "# Runbook\n\nSECRET BODY: restart the service.",
  );
  const h = await resourceSession({ cwd: project, loader: { additionalSkillPaths: [skillDir] } });

  const first = captureNext(h);
  await h.session.prompt("go");
  assert.equal(first.system.includes("secret-skill"), false);
  assert.equal(h.resourceLoader.getSkills().skills.length, 1);

  const second = captureNext(h);
  await h.session.prompt("/skill:secret-skill run the checks");
  assert.match(second.userText, /^<skill name="secret-skill" location="[^"]+SKILL\.md">/);
  assert.match(second.userText, /References are relative to /);
  assert.match(second.userText, /SECRET BODY: restart the service\./);
  assert.ok(second.userText.endsWith("</skill>\n\nrun the checks"));
  h.session.dispose();
});

test("default skill locations: user skills load untrusted, project .pi/skills only when trusted", async () => {
  const home = tempDir("dg-c-skill-home-");
  const project = tempDir("dg-c-skill-proj-");
  const agentDir = join(home, ".pi", "agent");
  writeSkill(join(agentDir, "skills"), "user-skill", "name: user-skill\ndescription: User skill.", "# user");
  writeSkill(join(home, ".agents", "skills"), "shared-skill", "name: shared-skill\ndescription: Shared skill.", "# shared");
  writeSkill(join(project, ".pi", "skills"), "project-skill", "name: project-skill\ndescription: Project skill.", "# project");

  const previousHome = process.env.HOME;
  process.env.HOME = home;
  try {
    const makeLoader = (projectTrusted: boolean): DefaultResourceLoader =>
      new DefaultResourceLoader({
        cwd: project,
        agentDir,
        settingsManager: SettingsManager.inMemory({}, { projectTrusted }),
        noExtensions: true,
        noPromptTemplates: true,
        noThemes: true,
        noContextFiles: true,
      });

    const untrusted = makeLoader(false);
    await untrusted.reload();
    const untrustedNames = untrusted.getSkills().skills.map((skill) => skill.name);
    assert.equal(untrustedNames.includes("user-skill"), true);
    assert.equal(untrustedNames.includes("shared-skill"), true);
    assert.equal(untrustedNames.includes("project-skill"), false);

    const trusted = makeLoader(true);
    await trusted.reload();
    assert.equal(trusted.getSkills().skills.map((skill) => skill.name).includes("project-skill"), true);
  } finally {
    if (previousHome === undefined) delete process.env.HOME;
    else process.env.HOME = previousHome;
  }
});

test("skillsOverride can replace discovery with an inline skill", async () => {
  const project = tempDir("dg-c-skill-inline-");
  const inline: Skill = {
    name: "inline-skill",
    description: "Inline skill supplied by the host application.",
    filePath: "/virtual/SKILL.md",
    baseDir: "/virtual",
    sourceInfo: createSyntheticSourceInfo("/virtual/SKILL.md", { source: "sdk" }),
    disableModelInvocation: false,
  };
  const h = await resourceSession({
    cwd: project,
    loader: { skillsOverride: () => ({ skills: [inline], diagnostics: [] }) },
  });
  assert.deepEqual(h.resourceLoader.getSkills().skills.map((skill) => skill.name), ["inline-skill"]);
  const captured = captureNext(h);
  await h.session.prompt("go");
  assert.match(captured.system, /<name>inline-skill<\/name>/);
  assert.match(captured.system, /Inline skill supplied by the host application\./);
  h.session.dispose();
});

test("a resources_discover handler contributes skill paths when extensions bind", async () => {
  const project = tempDir("dg-c-skill-discover-");
  const skillDir = writeSkill(project, "late-skill", "name: late-skill\ndescription: Added by an extension.", "# late");
  const discover: ExtensionFactory = (pi) => {
    pi.on("resources_discover", () => ({ skillPaths: [skillDir] }));
  };
  const h = await resourceSession({ cwd: project, factories: [discover] });
  assert.equal(h.resourceLoader.getSkills().skills.some((skill) => skill.name === "late-skill"), true);
  assert.ok(h.session.systemPrompt.includes("<name>late-skill</name>"));
  h.session.dispose();
});

test("a directory with SKILL.md is a skill root; nested SKILL.md files below it are ignored", async () => {
  const project = tempDir("dg-c-skill-root-");
  const outer = writeSkill(project, "outer", "name: outer\ndescription: Outer skill.", "# outer");
  mkdirSync(join(outer, "nested"), { recursive: true });
  writeFileSync(join(outer, "nested", "SKILL.md"), "---\nname: inner\ndescription: Inner skill.\n---\n# inner\n");
  const h = await resourceSession({ cwd: project, loader: { additionalSkillPaths: [outer] } });
  assert.deepEqual(h.resourceLoader.getSkills().skills.map((skill) => skill.name), ["outer"]);
  h.session.dispose();
});

test("a plain .md file in a skills directory is a standalone skill when the directory has no SKILL.md", async () => {
  const project = tempDir("dg-c-skill-flat-");
  const skillsDir = join(project, "skills");
  mkdirSync(skillsDir, { recursive: true });
  writeFileSync(join(skillsDir, "flat-skill.md"), "---\nname: flat-skill\ndescription: Flat standalone skill.\n---\n# flat\n");
  const h = await resourceSession({ cwd: project, loader: { additionalSkillPaths: [skillsDir] } });
  assert.deepEqual(h.resourceLoader.getSkills().skills.map((skill) => skill.name), ["flat-skill"]);
  h.session.dispose();
});

test("a skill name collision keeps the first discovered skill and records a diagnostic", async () => {
  const project = tempDir("dg-c-skill-collision-");
  const first = writeSkill(project, "first", "name: duplicate\ndescription: First copy.", "# first");
  const second = writeSkill(project, "second", "name: duplicate\ndescription: Second copy.", "# second");
  const h = await resourceSession({ cwd: project, loader: { additionalSkillPaths: [first, second] } });
  const skills = h.resourceLoader.getSkills().skills;
  assert.deepEqual(skills.map((skill) => skill.name), ["duplicate"]);
  assert.equal(skills[0]?.filePath, join(first, "SKILL.md"));
  assert.equal(h.resourceLoader.getSkills().diagnostics.some((diagnostic) => diagnostic.type === "collision"), true);
  h.session.dispose();
});

test("a prompt template expands /name arguments into the user message", async () => {
  const project = tempDir("dg-c-prompt-");
  const promptsDir = join(project, "prompts");
  mkdirSync(promptsDir, { recursive: true });
  writeFileSync(
    join(promptsDir, "review.md"),
    '---\ndescription: Review changes\nargument-hint: "[focus]"\n---\nReview ${1:-correctness} with focus on $2.\nAll: $@.\nSlice: ${@:2:1}.\n',
  );
  const h = await resourceSession({ cwd: project, loader: { additionalPromptTemplatePaths: [promptsDir] } });
  assert.deepEqual(h.session.promptTemplates.map((template) => template.name), ["review"]);
  assert.equal(h.resourceLoader.getPrompts().prompts.find((template) => template.name === "review")?.argumentHint, "[focus]");

  const captured = captureNext(h);
  await h.session.prompt("/review security tests docs");
  assert.equal(captured.userText, "Review security with focus on tests.\nAll: security tests docs.\nSlice: tests.");

  const withDefault = captureNext(h);
  await h.session.prompt("/review");
  assert.equal(withDefault.userText, "Review correctness with focus on .\nAll: .\nSlice: .");
  h.session.dispose();
});

test("a template without frontmatter takes its name from the filename and description from the first line", async () => {
  const project = tempDir("dg-c-prompt-flat-");
  const promptsDir = join(project, "prompts");
  mkdirSync(promptsDir, { recursive: true });
  writeFileSync(join(promptsDir, "plain.md"), "Explain the diff in one paragraph.\nThen list the risks.\n");
  const h = await resourceSession({ cwd: project, loader: { additionalPromptTemplatePaths: [promptsDir] } });
  const template = h.resourceLoader.getPrompts().prompts.find((entry) => entry.name === "plain");
  assert.ok(template);
  assert.equal(template.description, "Explain the diff in one paragraph.");
  h.session.dispose();
});

test("expandPromptTemplates: false sends slash text and skill commands verbatim", async () => {
  const project = tempDir("dg-c-prompt-raw-");
  const promptsDir = join(project, "prompts");
  mkdirSync(promptsDir, { recursive: true });
  writeFileSync(join(promptsDir, "review.md"), "Review ${1:-everything}.\n");
  const skillDir = writeSkill(project, "flat-skill", "name: flat-skill\ndescription: Flat skill.", "# Flat\nBody.");
  const h = await resourceSession({ cwd: project, loader: { additionalPromptTemplatePaths: [promptsDir], additionalSkillPaths: [skillDir] } });

  const templateRaw = captureNext(h);
  await h.session.prompt("/review security", { expandPromptTemplates: false });
  assert.equal(templateRaw.userText, "/review security");

  const skillRaw = captureNext(h);
  await h.session.prompt("/skill:flat-skill run", { expandPromptTemplates: false });
  assert.equal(skillRaw.userText, "/skill:flat-skill run");
  h.session.dispose();
});

test("an extension command with the same name wins over a prompt template", async () => {
  const project = tempDir("dg-c-prompt-command-");
  const promptsDir = join(project, "prompts");
  mkdirSync(promptsDir, { recursive: true });
  writeFileSync(join(promptsDir, "review.md"), "TEMPLATE BODY ${1:-none}\n");
  const handled: string[] = [];
  const command: ExtensionFactory = (pi) => {
    pi.registerCommand("review", {
      description: "Extension version of /review",
      handler: async (args) => {
        handled.push(args);
      },
    });
  };
  const h = await resourceSession({
    cwd: project,
    factories: [command],
    loader: { additionalPromptTemplatePaths: [promptsDir] },
  });
  assert.equal(h.session.promptTemplates.some((template) => template.name === "review"), true);

  await h.session.prompt("/review security");
  assert.deepEqual(handled, ["security"]);
  // The extension command ran, so no user message was created and no model request was made.
  assert.equal(h.session.messages.length, 0);

  // With slash dispatch off, the same text reaches the model and the command stays untouched.
  const raw = captureNext(h);
  await h.session.prompt("/review raw", { expandPromptTemplates: false });
  assert.deepEqual(handled, ["security"]);
  assert.equal(raw.userText, "/review raw");
  h.session.dispose();
});

test("project .pi/prompts load only when the project is trusted", async () => {
  const agentDir = tempDir("dg-c-prompt-home-");
  const project = tempDir("dg-c-prompt-project-");
  const projectPrompts = join(project, ".pi", "prompts");
  mkdirSync(projectPrompts, { recursive: true });
  writeFileSync(join(projectPrompts, "deploy.md"), "Deploy to ${1:-staging}.\n");

  const makeLoader = (projectTrusted: boolean): DefaultResourceLoader =>
    new DefaultResourceLoader({
      cwd: project,
      agentDir,
      settingsManager: SettingsManager.inMemory({}, { projectTrusted }),
      noExtensions: true,
      noSkills: true,
      noThemes: true,
      noContextFiles: true,
    });

  const untrusted = makeLoader(false);
  await untrusted.reload();
  assert.equal(untrusted.getPrompts().prompts.some((template) => template.name === "deploy"), false);

  const trusted = makeLoader(true);
  await trusted.reload();
  assert.equal(trusted.getPrompts().prompts.some((template) => template.name === "deploy"), true);
});

test("context files are discovered from the agent dir and every cwd ancestor and rendered in project_context", async () => {
  const agentDir = tempDir("dg-c-ctx-agent-");
  writeFileSync(join(agentDir, "AGENTS.md"), "# Global rules\n- answer in English\n");
  const project = tempDir("dg-c-ctx-project-");
  writeFileSync(join(project, "AGENTS.md"), "# Project rules\n- run tests\n");
  const cwd = join(project, "nested");
  mkdirSync(cwd);
  writeFileSync(join(cwd, "AGENTS.md"), "# Nested rules\n- be brief\n");

  const h = await resourceSession({ cwd, agentDir, loader: { noContextFiles: false } });
  const paths = h.resourceLoader.getAgentsFiles().agentsFiles.map((file) => file.path);
  const at = (path: string): number => paths.indexOf(path);
  assert.ok(at(join(agentDir, "AGENTS.md")) >= 0, "agent dir context file should load");
  assert.ok(at(join(project, "AGENTS.md")) > at(join(agentDir, "AGENTS.md")), "ancestor should come after the agent dir");
  assert.ok(at(join(cwd, "AGENTS.md")) > at(join(project, "AGENTS.md")), "nearest ancestor should come last");

  const captured = captureNext(h);
  await h.session.prompt("go");
  assert.match(captured.system, /<project_context>/);
  assert.ok(captured.system.includes(`<project_instructions path="${join(cwd, "AGENTS.md")}">`));
  assert.match(captured.system, /# Nested rules\n- be brief/);
  h.session.dispose();
});

test("AGENTS.override.md shadows AGENTS.md in the same directory", async () => {
  const agentDir = tempDir("dg-c-ctx-override-agent-");
  const project = tempDir("dg-c-ctx-override-");
  writeFileSync(join(project, "AGENTS.md"), "# plain\n");
  writeFileSync(join(project, "AGENTS.override.md"), "# override wins\n");
  const h = await resourceSession({ cwd: project, agentDir, loader: { noContextFiles: false } });
  const own = h.resourceLoader.getAgentsFiles().agentsFiles.filter((file) => file.path.startsWith(project));
  assert.equal(own.length, 1);
  assert.equal(own[0]?.path, join(project, "AGENTS.override.md"));
  assert.match(own[0]?.content ?? "", /override wins/);
  h.session.dispose();
});

test("noContextFiles disables discovery and agentsFilesOverride can still inject business rules", async () => {
  const project = tempDir("dg-c-ctx-inject-");
  writeFileSync(join(project, "AGENTS.md"), "# repo rules that must not reach the model\n");
  const h = await resourceSession({
    cwd: project,
    loader: {
      noContextFiles: true,
      agentsFilesOverride: (current) => ({
        agentsFiles: [...current.agentsFiles, { path: "/virtual/AGENTS.md", content: "# Business rules\n- escalate refunds" }],
      }),
    },
  });
  assert.deepEqual(h.resourceLoader.getAgentsFiles().agentsFiles.map((file) => file.path), ["/virtual/AGENTS.md"]);
  const captured = captureNext(h);
  await h.session.prompt("go");
  assert.ok(captured.system.includes('<project_instructions path="/virtual/AGENTS.md">'));
  assert.match(captured.system, /# Business rules\n- escalate refunds/);
  assert.equal(captured.system.includes("repo rules that must not reach the model"), false);
  h.session.dispose();
});

test("a before_agent_start handler can append a context file for the coming run", async () => {
  const project = tempDir("dg-c-ctx-runtime-");
  const runtimeRule: ExtensionFactory = (pi) => {
    pi.on("before_agent_start", (event) => {
      event.systemPromptOptions.contextFiles.push({ path: "/runtime/rules.md", content: "# Runtime rule\n- injected per run" });
    });
  };
  const h = await resourceSession({ cwd: project, factories: [runtimeRule] });
  const captured = captureNext(h);
  await h.session.prompt("go");
  assert.ok(captured.system.includes('<project_instructions path="/runtime/rules.md">'));
  assert.match(captured.system, /injected per run/);
  h.session.dispose();
});
test("a whitelist that keeps only bash, or only read, still lists skills", async () => {
  for (const tools of [["bash"], ["read"]]) {
    const project = tempDir("dg-c-skill-reader-");
    const skillDir = writeSkill(project, "pdf-tools", "name: pdf-tools\ndescription: Extract text from PDFs.", "# PDF tools");
    const h = await resourceSession({
      cwd: project,
      loader: { additionalSkillPaths: [skillDir] },
      tools,
    });
    const captured = captureNextRequest(h, "ok");
    await h.session.prompt("go");
    assert.deepEqual(captured.toolNames, tools, "only the whitelisted tool is declared");
    assert.equal(captured.system.includes("<available_skills>"), true, `skills are listed with tools: ${JSON.stringify(tools)}`);
    h.session.dispose();
  }
});
