# C01 · 加载 / 过滤 / 内联定义 Skill

> 适用 1.8.0 ｜ 何时读：要给宿主加 skill、给模型一份"按需加载的说明书"，或排查 skill 没进提示词、`/skill:name` 不展开 ｜ 核对来源：`docs/skills.md`、`docs/security.md`（项目信任保护哪些资源）、`examples/sdk/04-skills.ts`、`dist/core/skills.d.ts`、`dist/core/resource-loader.d.ts`、`dist/core/package-manager.js`（默认发现目录）、`validation/src/12-scenario-c.test.ts`

## 目标与常见误区

Skill 是"模型先看到目录，需要时自己读正文"的机制：提示词里只有名字、描述和路径，`SKILL.md` 正文留在磁盘上。四个最容易带错的假设：

- 以为 skill 全文会被拼进系统提示词。实际只列 `name / description / location`；正文由模型用 `read` 或 `bash` 去读。
- 以为 `noSkills: true` 会关掉一切 skill。它只关掉**自动发现**；显式传入的 `additionalSkillPaths` 和 `skillsOverride` 仍然生效（测试 `noSkills stops skill discovery but additionalSkillPaths still load`、`skillsOverride can replace discovery with an inline skill`）。
- 以为项目里的 `<cwd>/.pi/skills` 总会加载。它只在项目被信任时才会被发现。
- 以为 `disable-model-invocation: true` 是禁用技能。它只是不把 skill 广告给模型，`/skill:name` 仍会展开正文（测试 `disable-model-invocation hides a skill from the prompt but /skill:name still expands it`）。

## Skill 文件与发现规则

一个 skill 是一个含 `SKILL.md` 的目录。frontmatter 里 pi 实际消费三个字段（其余字段只解析、不参与路由）：

| 字段 | 作用 | 缺省时 |
|---|---|---|
| `name` | 命令与显示名，`/skill:<name>` 用它 | 取父目录名 |
| `description` | 决定模型何时加载它，写清"做什么 + 何时用" | 缺失则该 skill 不加载 |
| `disable-model-invocation` | `true` 时不进入系统提示词，只保留 `/skill:name` | `false` |

发现规则（`dist/core/skills.js`）：目录里有 `SKILL.md` 就把它当 skill 根，不再向下递归；否则根目录的直接 `.md` 子文件被当作独立 skill，并继续递归子目录找 `SKILL.md`。因此嵌套在某个 skill 目录里的 `SKILL.md` 不会单独出现（测试 `a directory with SKILL.md is a skill root; nested SKILL.md files below it are ignored`、`a plain .md file in a skills directory is a standalone skill when the directory has no SKILL.md`）。

默认发现位置，以及加载它们的前置条件：

| 位置 | 条件 | 来源 |
|---|---|---|
| `<agentDir>/skills/`（默认 `~/.pi/agent/skills`） | 总是 | `dist/core/package-manager.js` |
| `~/.agents/skills/` | 总是 | 同上 |
| `<cwd>/.pi/skills/` | 项目被信任 | 同上 |
| `<cwd>` 到 git 仓库根（无仓库则到文件系统根）各层的 `.agents/skills/` | 项目被信任 | 同上 |
| 设置项 `skills` 里的路径 | `noSkills` 为 false | `docs/settings.md#resources` |
| `additionalSkillPaths` | 总是（含 `noSkills: true`） | `dist/core/resource-loader.d.ts` |
| `skillsOverride` 返回的数组 | 总是 | 同上 |
| 扩展 `resources_discover` 返回的 `skillPaths` | `bindExtensions()` 时 | `dist/core/extensions/types.d.ts` |

同名 skill 先发现者胜，后一个只产生 `collision` 诊断（源码行为）。

## 最小做法：服务端只给自己信任的 skill

不要依赖用户机器上的 `~/.pi` 和 `~/.agents`，也不要让仓库里的 skill 自动进来。只设 `noSkills` 不够：`DefaultResourceLoader` 的其余 `no*` 默认是 `false`，`settingsManager` 的默认实现还信任 cwd，所以 `<cwd>/.pi/extensions/`、`<agentDir>/extensions/` 与 `AGENTS.md` 仍会被发现，未传 `agentDir` 的 `createAgentSession` 还会读默认 agent 目录并在那里创建 `auth.json`（测试 `C01's noSkills-only loader still executes a project .pi/extensions file and createAgentSession falls back to the default agent dir`）。服务端骨架要同时关掉五类自动发现，并显式给出隔离参数：

```ts
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fauxProvider } from "@earendil-works/pi-ai";
import {
  createAgentSession,
  createSyntheticSourceInfo,
  DefaultResourceLoader,
  ModelRuntime,
  SessionManager,
  SettingsManager,
  type Skill,
} from "@earendil-works/pi-coding-agent";

const agentDir = mkdtempSync(join(tmpdir(), "pi-skill-server-"));
const settingsManager = SettingsManager.inMemory({ cacheWarming: "off" }, { projectTrusted: false });
const inlineSkill: Skill = {
  name: "refund-policy",
  description: "Answer refund questions with Acme's policy. Use for any refund or billing dispute.",
  filePath: "/virtual/refund-policy/SKILL.md",
  baseDir: "/virtual/refund-policy",
  sourceInfo: createSyntheticSourceInfo("/virtual/refund-policy/SKILL.md", { source: "sdk" }),
  disableModelInvocation: false,
};

const loader = new DefaultResourceLoader({
  cwd: agentDir,
  agentDir,
  settingsManager,
  noExtensions: true,
  noSkills: true,
  noPromptTemplates: true,
  noThemes: true,
  noContextFiles: true,
  extensionFactories: [],
  skillsOverride: (current) => ({
    skills: [...current.skills, inlineSkill],
    diagnostics: current.diagnostics,
  }),
});
await loader.reload();

const modelRuntime = await ModelRuntime.create({ authPath: join(agentDir, "auth.json"), modelsPath: null });
// faux 只用于让示例离线可运行；换成你自己的 provider 与模型。
const faux = fauxProvider();
modelRuntime.registerNativeProvider(faux.provider);

const { session } = await createAgentSession({
  cwd: agentDir,
  agentDir,
  modelRuntime,
  model: faux.getModel(),
  resourceLoader: loader,
  sessionManager: SessionManager.inMemory(agentDir),
  settingsManager,
});
console.log(loader.getSkills().skills.map((skill) => skill.name));
session.dispose();
```

这里 `noSkills: true` 只关自动发现，`skillsOverride` 注入的 `inlineSkill` 仍在。五个 `no*` 必须一起设：任何一个留在 `false`，对应的 `agentDir` / `cwd` 发现都会继续工作。

要让扩展在绑定阶段补充目录（例如从数据库读出该租户的 skill 目录），用 `resources_discover`。它在 `session_start` 之后被派发，返回的路径会立即进入 loader 并重建提示词：

```ts
import type { ExtensionFactory } from "@earendil-works/pi-coding-agent";

declare const tenantSkillDir: string;

const discoverTenantSkills: ExtensionFactory = (pi) => {
  pi.on("resources_discover", () => ({ skillPaths: [tenantSkillDir] }));
};
```

## Skill 如何到达模型

`buildSystemPromptSections()` 只在模型**声明了** `read` 或 `bash` 工具时才写入 `skills` 节；两个都没有时整节省略。若有工具但被设为"对模型不可见"（`hiddenTools`），提示词仍保留但不再点名工具。节内容形如：

```text
<skills>
<available_skills>
  <skill>
    <name>refund-policy</name>
    <description>Answer refund questions with Acme's policy…</description>
    <location>/virtual/refund-policy/SKILL.md</location>
  </skill>
</available_skills>
```

`disableModelInvocation` 的 skill 不出现在这里；但 `session.prompt("/skill:refund-policy 退款多久到账")` 会读取文件并把正文展开为：

```text
<skill name="refund-policy" location="…/SKILL.md">
References are relative to …/refund-policy.

（SKILL.md 去掉 frontmatter 后的正文）
</skill>

退款多久到账
```

这意味着 skill 的 `description` 是路由器，正文里则应写"相对路径怎么解析、先读哪个文件、跑哪些脚本"。`docs/skills.md` 有 Agent Skills 规范的字段全集和写作建议。

## 关键规则

- **`tools` 白名单里既没有 `read` 也没有 `bash` 时，skill 不会进入提示词**。原因：提示词构建器以是否声明了这两个读取工具之一为前提，决定是否生成 skills 节（测试 `skills reach the prompt only when a read or bash reader is declared`、`a whitelist that keeps only bash, or only read, still lists skills`）。只给业务工具时，要么保留 `read`，要么在宿主侧自己做检索并注入。读取工具被隐藏但仍激活时（例如经 codemode 暴露），skills 节保留、只是不再点名工具（据 `dist/core/system-prompt.js`，未实测）。
- **服务端五个 `no*` 全开，再用 `additionalSkillPaths` / `skillsOverride` 给受控内容**。原因：`<cwd>/.pi/skills` 与 `.agents/skills` 来自仓库或用户目录，内容可以指示模型执行脚本、改文件，属于不可信输入（`docs/skills.md` 也如此警告）；只关 `noSkills` 不挡扩展与 `AGENTS.md`。
- **项目 skill 的信任门槛来自项目信任状态，不是 `noSkills`**。`noSkills: false` 时，`<cwd>/.pi/skills` 只有在 `projectTrusted` 为真（显式设置或 `resolveProjectTrust` 通过）时才被收集。信任细节见 [B04](B04-project-trust.md)。
- **自建或替换过的 loader 必须 `await loader.reload()`**。skill 列表、诊断和提示词节都在这之后才有值；`createAgentSession` 不会替你 reload 传入的 loader。
- **`disable-model-invocation` 是"不广告"而不是"不可用"**。模型不会主动选它，但外部仍可用 `/skill:name` 调用；如果连这也想禁，就别把 skill 放进 loader。
- **同名 skill 先加载者胜**。合并多个租户目录时要在 `skillsOverride` 里自己决定冲突策略，否则结果取决于路径顺序。

## 踩坑

| 症状 | 根因 | 解法 |
|---|---|---|
| 系统提示词里完全没有 `<available_skills>` | 工具白名单里既没有 `read` 也没有 `bash` | 保留 `read`，或改由宿主注入 skill 内容 |
| `loader.getSkills()` 返回空 | 自建 loader 没 `reload()`；或 `noSkills: true` 且没给显式路径 | 先 `reload()`；服务端加 `additionalSkillPaths` / `skillsOverride` |
| 仓库里的 skill 在服务端被模型读到 | `noSkills` 为 false 且项目被信任 | 五个 `no*` 全开，只给应用自己的目录 |
| 项目 skill 在 CI 里加载、本机不加载 | 项目信任状态不同（`defaultProjectTrust` / `projectTrusted`） | 显式 `SettingsManager.inMemory({}, { projectTrusted: false })` |
| `/skill:name` 被原样发给模型 | 命令名拼错、skill 没有 `description`（不会被加载）、或调用传了 `{ expandPromptTemplates: false }` | 用 `loader.getSkills().skills` 核对名字；需要展开就别关模板 |
| 新增或修改了 skill 列表后不生效 | 提示词里的 `name/description` 与 `/skill:name` 的命中都来自加载时的列表 | 重新 `loader.reload()`；仅改正文时 `/skill:name` 会在展开时读到新内容 |
| 两个租户同名 skill 互相覆盖 | 同名先发现者胜，冲突只是一条诊断 | 在 `skillsOverride` 里做命名隔离或显式选择 |

## 相关

- 提示词模板与 skill 命令的优先级：[C02](C02-prompt-templates.md)
- 上下文文件（AGENTS.md）的发现与覆盖：[C03](C03-context-files.md)
- 扩展怎么注册 `resources_discover`、加载期与绑定期的区别：[E02](E02-extension-basics.md)
- 工具白名单对提示词节的影响：[A04](A04-tool-whitelist.md)
- loader 的全部选项与 getter：[sdk_doc/08](../sdk_doc/08-resource-loader.md)