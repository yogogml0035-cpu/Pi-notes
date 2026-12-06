# C02 · 定义 /command 提示词模板

> 适用 1.8.0 ｜ 何时读：想用斜杠命令复用长提示词，或排查 `/name` 没展开、用户输入意外触发了命令 ｜ 核对来源：`docs/prompt-templates.md`、`docs/slash-commands.md`、`docs/security.md`（项目信任保护哪些资源）、`examples/sdk/08-prompt-templates.ts`、`dist/core/prompt-templates.d.ts`、`dist/core/agent-session.js`（派发顺序）、`validation/src/12-scenario-c.test.ts`

## 目标与常见误区

提示词模板把 Markdown 文件变成可复用的 `/命令`。四个最容易带错的假设：

- 以为模板会被拼进系统提示词。实际它展开成**用户消息**，不是 system 节。
- 以为 `expandPromptTemplates: false` 只是"不展开模板"。它同时关掉扩展命令派发和 skill 命令展开（测试 `expandPromptTemplates: false sends slash text and skill commands verbatim`、`an extension command with the same name wins over a prompt template`）。
- 以为扩展命令和模板同名时模板优先。实际扩展命令先执行，模板会被忽略（测试 `an extension command with the same name wins over a prompt template`）。
- 以为模板是"可信命令"。模板名来自文件名，任何以 `/` 开头的用户输入都可能命中并触发副作用。

## 模板文件与发现

一个模板是一个 `.md` 文件，frontmatter 可选：

```text
---
description: Review staged git changes
argument-hint: "[focus]"
---
Review the staged changes. Focus on ${1:-correctness, security, and error handling}.
```

| 字段 | 作用 | 缺省时 |
|---|---|---|
| 文件名 | 命令名：`review.md` → `/review` | — |
| `description` | 命令补全里显示 | 取正文第一个非空行（截到 60 字符） |
| `argument-hint` | 补全里的参数提示 | 无 |

发现位置（`dist/core/prompt-templates.js` 与 `dist/core/package-manager.js`）：`<agentDir>/prompts/`（默认 `~/.pi/agent/prompts`）与 `<cwd>/.pi/prompts/` 的直接 `.md` 子文件（不递归），以及 `additionalPromptTemplatePaths`、设置项 `prompts`、`promptsOverride`、扩展 `resources_discover` 的 `promptPaths`。项目目录只有在项目被信任时才被收集。

## 参数语法

替换发生在模板字符串上，支持以下写法（源码 `substituteArgs()`）：

| 写法 | 含义 |
|---|---|
| `$1`、`$2` | 第 1、2 个位置参数 |
| `$@` / `$ARGUMENTS` | 全部参数按空格连接 |
| `${1:-default}` | 第 1 个参数，缺失或空时用 `default` |
| `${@:-default}` | 全部参数，空时用 `default` |
| `${@:N}` | 从第 N 个参数起（1 起算） |
| `${@:N:L}` | 从第 N 个参数起取 L 个 |

参数按 shell 风格引号切分；引号只在参数开头生效，`don't` 里的撇号保持原样。

## 最小做法：文件模板

模板的发现同样不能只关 `noPromptTemplates`：其余 `no*` 默认开启、默认 `settingsManager` 还信任 cwd，会让 `<cwd>/.pi/extensions` 之类的资源一起进入。下面给出显式隔离、且不依赖 `~/.pi` 凭据的完整骨架；`faux` 只用于离线演示，真实项目换成你自己的 provider 与模型：

```ts
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai";
import {
  createAgentSession as createSession,
  DefaultResourceLoader,
  ModelRuntime,
  SessionManager,
  SettingsManager,
} from "@earendil-works/pi-coding-agent";

const cwd = mkdtempSync(join(tmpdir(), "pi-prompts-"));
const agentDir = join(cwd, "agent");
mkdirSync(agentDir, { recursive: true });
const promptsDir = join(cwd, "prompts");
mkdirSync(promptsDir, { recursive: true });
const template = [
  "---",
  "description: Review staged changes",
  'argument-hint: "[focus]"',
  "---",
  "Review the staged diff. Focus on ${1:-correctness and error handling}.",
].join("\n");
writeFileSync(join(promptsDir, "review.md"), template);

const settingsManager = SettingsManager.inMemory({ cacheWarming: "off" }, { projectTrusted: false });
const loader = new DefaultResourceLoader({
  cwd,
  agentDir,
  settingsManager,
  noExtensions: true,
  noSkills: true,
  noPromptTemplates: true,
  noThemes: true,
  noContextFiles: true,
  extensionFactories: [],
  additionalPromptTemplatePaths: [promptsDir],
});
await loader.reload();

const modelRuntime = await ModelRuntime.create({ authPath: join(agentDir, "auth.json"), modelsPath: null });
const faux = fauxProvider();
modelRuntime.registerNativeProvider(faux.provider);
faux.setResponses([fauxAssistantMessage("ok")]);

const { session } = await createSession({
  cwd,
  agentDir,
  modelRuntime,
  model: faux.getModel(),
  resourceLoader: loader,
  sessionManager: SessionManager.inMemory(cwd),
  settingsManager,
});
await session.prompt("/review security");
session.dispose();
```

`/review security` 会在进入 agent 前展开为用户消息 `Review the staged diff. Focus on security.`。`noPromptTemplates: true` 只关自动发现，`additionalPromptTemplatePaths` 仍生效（测试 `C02's fixed example expands /review security into the user message with an explicit faux model`）。

省掉 `modelRuntime` / `model` 时，`createAgentSession` 会建默认 `ModelRuntime` 读默认 agent 目录；干净环境里没有凭据，会话落到 `unknown/unknown` 占位模型，`prompt()` 会先抛 `No API key found for the selected model.`，根本走不到模板展开（测试 `C02's original assembly selects the unknown placeholder and prompt() rejects before the template expands`）。

内联模板用 `PromptTemplate` + `promptsOverride`，适合模板由代码生成或来自数据库：

```ts
import { createSyntheticSourceInfo, type PromptTemplate } from "@earendil-works/pi-coding-agent";

const inline: PromptTemplate = {
  name: "deploy",
  description: "Deploy the application",
  argumentHint: "[environment]",
  content: "Deploy to ${1:-staging} and verify the health endpoint.",
  filePath: "/virtual/deploy.md",
  sourceInfo: createSyntheticSourceInfo("/virtual/deploy.md", { source: "sdk" }),
};
```

```ts
// 片段：只演示 promptsOverride 的返回形状；服务端隔离写法见上面的完整骨架。
import { DefaultResourceLoader, type PromptTemplate } from "@earendil-works/pi-coding-agent";

declare const inline: PromptTemplate;
declare const agentDir: string;
declare const cwd: string;

const loader = new DefaultResourceLoader({
  cwd,
  agentDir,
  promptsOverride: (current) => ({
    prompts: [...current.prompts, inline],
    diagnostics: current.diagnostics,
  }),
});
```

## 派发顺序与优先级

`session.prompt("/x")` 的实际顺序：

1. **扩展命令**：`registerCommand("x", ...)` 先被尝试执行；命中就返回，不再请求模型，也不再运行 `input` 处理器。
2. **`input` 处理器**：拿到的是斜杠文本原文（扩展命令未命中时才走到这里），可以 `continue` / `transform` / `handled`。
3. **skill 命令**：`/skill:name` 展开成 skill 正文。
4. **提示词模板**：`/name args` 展开成用户消息。
5. **`before_agent_start`**：看到的是第 3、4 步展开后的文本。

`input` 在 skill 与模板之前，所以它改写的是斜杠文本原文；给 `input` 加前缀会破坏 `/skill:` 与模板匹配（测试 `an input handler sees the raw slash text while before_agent_start sees the expanded message`）。

所以扩展命令与模板同名时扩展优先；skill 命令与模板同名不冲突，因为前缀不同。传 `{ expandPromptTemplates: false }` 时以 `/` 开头的派发（扩展命令、skill、模板）全部跳过，文本原样进入 agent；`input` 事件处理器仍会运行，因为它不属于斜杠派发。

## 关键规则

- **模板名来自文件名，不是 frontmatter 的 `name`**。改名要改文件名。
- **服务端把不可信文本喂给 `prompt()` 时传 `expandPromptTemplates: false`**。原因：以 `/` 开头的文本会命中模板或扩展命令；扩展命令带副作用（测试 `an extension command with the same name wins over a prompt template` 确认扩展命令确实执行）。
- **`noPromptTemplates: true` 不阻止 `additionalPromptTemplatePaths`**。它只关自动发现；显式路径、`promptsOverride`、`resources_discover` 返回的 `promptPaths` 仍工作（测试 `noPromptTemplates leaves promptsOverride and resources_discover's promptPaths working`）。注意 `resources_discover` 在 `session_start` 之后才派发：只调 `reload()`、不调 `session.bindExtensions()`，扩展返回的路径不会被读到。
- **模板文件改动后要 `reload()`**。否则 `promptTemplates` 仍是旧内容。
- **项目模板的信任门槛来自项目信任状态**。`docs/prompt-templates.md` 明确"project templates become commands after trust is granted"（测试 `project .pi/prompts load only when the project is trusted`）。

## 踩坑

| 症状 | 根因 | 解法 |
|---|---|---|
| `/review` 被原样发给模型 | 模板没被加载（没 `reload()`、在未信任项目目录、或 `expandPromptTemplates: false`） | 检查 `session.promptTemplates` 里有 `review` |
| 用户发一句话意外触发命令 | 任何 `/` 开头的输入都会尝试匹配命令 | 对外部输入传 `expandPromptTemplates: false` |
| 模板里的 `${1}` 原样出现 | `${1}` 不是受支持的占位（只支持 `$1` / `${N:-默认}` / `${@:N[:L]}`） | 改成 `$1` 或 `${1:-默认值}` |
| `{{args}}` 之类写法无效 | 这是别的工具的语法，pi 只认 `$1` / `$@` / `${...}` | 改成 pi 语法 |
| 子目录里的模板找不到 | 目录扫描不递归，只读直接 `.md` 子文件 | 给文件路径或直接把目录放进 `additionalPromptTemplatePaths` |
| 扩展命令和模板同名时模板不生效 | 扩展命令先派发 | 有意为之；给其中一个改名 |
| 模板改动后会话里还是旧列表 | 没有重新 `reload()` | `await loader.reload()`，再重建会话 |

## 相关

- skill 命令的展开与优先级：[C01](C01-custom-skill.md)
- 上下文文件（AGENTS.md）的注入：[C03](C03-context-files.md)
- 扩展命令注册与生命周期：[E02](E02-extension-basics.md)
- 斜杠命令全集与 `/reload`：`docs/slash-commands.md`（随包发布）