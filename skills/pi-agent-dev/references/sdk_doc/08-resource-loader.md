# 08 · DefaultResourceLoader 速查

> 适用 1.8.0 ｜ 何时读：要接管或收窄资源发现（扩展、skill、提示词模板、主题、上下文文件），或排查"为什么它加载了不该加载的东西" ｜ 核对来源：`dist/core/resource-loader.d.ts`、`src/core/resource-loader.ts`、`src/core/package-manager.ts`、`dist/core/system-prompt.d.ts`、`docs/sdk.md`、`docs/extensions.md`、`examples/sdk/06-extensions.ts`、`validation/src/22-sdk-ext-loader.test.ts`

## 目标与常见误区

`DefaultResourceLoader` 是 SDK 的资源边界：它决定哪些扩展文件被 jiti 编译执行、哪些 skill / 模板被发现、系统提示词由哪些节拼成。它不创建会话，也不启动扩展——`reload()` 只做发现和工厂执行；`session.bindExtensions()` 才是扩展收到 `session_start` 的地方（见 [04](04-events.md)）。

三个最容易带错的假设：

- **`noExtensions` / `noSkills` 关掉了一切**。它们只关自动发现（agent 目录、项目目录、设置里的条目）和内置扩展；`additionalExtensionPaths`、`additionalSkillPaths` 与 `extensionFactories` 照旧加载（测试 `noExtensions turns off agent-dir and project extension discovery but keeps explicit paths and factories`；测试 `noSkills stops skill discovery but additionalSkillPaths still load`；测试 `a builtin: true inline factory loads by default, is skipped by noExtensions, and returns through an explicit builtin: path`；设置 `extensions` 的 +/− 模式只作用于自动发现，据 `src/core/package-manager.js`，未实测）。
- **构造完就能读到资源**。所有 getter 在 `reload()` 之前返回空或 `undefined`（测试 `resource loader getters return empty results until reload() completes`）。
- **`projectTrusted` 管住了所有项目内容**。它只挡 `.pi/extensions`、`.pi/skills`、`.pi/prompts`、`.pi/themes` 与项目 `SYSTEM.md` / `APPEND_SYSTEM.md`（`src/core/resource-loader.ts` 与 `src/core/package-manager.ts` 的 `projectTrusted` 分支）；`AGENTS.md` 类上下文文件的发现**没有**信任检查。扩展与上下文文件两项已由测试确认（测试 `agent-dir extensions load without trust; project .pi extensions need projectTrusted`；测试 `context files are discovered without project trust; noContextFiles is the only switch`）；要隔离上下文注入只能用 `noContextFiles`。

## `DefaultResourceLoaderOptions` 全表

| 选项 | 类型 | 缺省 | 含义 / 嵌入者要注意什么 |
|---|---|---|---|
| `cwd` | `string` | 必填 | 项目资源、上下文文件、相对路径解析的基准。不是 `process.cwd()` 时必须显式传。 |
| `agentDir` | `string` | 必填 | "用户级"资源的基准目录。与 `cwd` 相同会让用户级与项目级资源重叠，信任判断失去意义。 |
| `settingsManager` | `SettingsManager` | `SettingsManager.create(cwd, agentDir)` | 缺省读盘上的全局与项目设置，并且**信任 cwd**。服务端传 `SettingsManager.inMemory(..., { projectTrusted: false })`。 |
| `eventBus` | `EventBus` | `createEventBus()` | 扩展共享事件总线；同一个 loader 只应有一个。 |
| `packageCommandOutput` | `"inherit" \| "capture"` | `"inherit"` | 安装或刷新 pi 包时 git / npm 子进程输出去哪。服务端用 `"capture"` 或干脆不让设置有 `packages`。 |
| `onPackageProgress` | `(event) => void` | 无 | 包安装进度回调，例如显示 `Installing npm:foo...`。 |
| `additionalExtensionPaths` | `string[]` | `[]` | 额外扩展文件或目录。按 CLI 临时来源处理：**`noExtensions` 不会挡住它们**。可包含 `builtin:<name>`，但只有 `extensionFactories` 里存在同名且 `builtin: true` 的工厂时才加载；SDK 默认不提供任何 builtin 工厂，只写 `builtin:codemode` 会得到 `Unknown built-in extension: builtin:codemode` |
| `additionalSkillPaths` | `string[]` | `[]` | 额外 skill 目录或文件；同样不受 `noSkills` 影响。 |
| `additionalPromptTemplatePaths` | `string[]` | `[]` | 额外提示词模板；不受 `noPromptTemplates` 影响。 |
| `additionalThemePaths` | `string[]` | `[]` | 额外主题；不受 `noThemes` 影响。 |
| `extensionFactories` | `InlineExtension[]` | `[]` | 内联扩展。每项是工厂函数或 `{ name, factory, hidden?, replaceable?, builtin? }`。 |
| `noExtensions` | `boolean` | `false` | 关闭自动发现的扩展与内置扩展资源；不关内联工厂和 `additionalExtensionPaths`。 |
| `disabledBuiltinExtensions` | `string[]` | `[]` | 按名字禁用内置扩展（如 `mcp`），即使设置或 `builtin:` 路径启用了它。 |
| `noSkills` | `boolean` | `false` | 关闭 skill 自动发现；不关 `additionalSkillPaths`。 |
| `noPromptTemplates` | `boolean` | `false` | 关闭模板自动发现；不关 `additionalPromptTemplatePaths`。 |
| `noThemes` | `boolean` | `false` | 关闭主题自动发现。 |
| `noContextFiles` | `boolean` | `false` | 关闭 `AGENTS.md` / `CLAUDE.md` 发现。服务端隔离上下文注入的唯一开关。 |
| `systemPrompt` | `string` | 无 | 基础提示词。值若指向存在的文件就读取文件，否则当作字面文本。 |
| `appendSystemPrompt` | `string[]` | 无 | 追加节（`addendum`）的来源，字符串按文件/字面值规则逐个解析。 |
| `extensionsOverride` | `(base: LoadExtensionsResult) => LoadExtensionsResult` | 无 | 发现完成后替换整个扩展结果。返回 `base` 即"只观察"。 |
| `skillsOverride` | `(base: { skills; diagnostics }) => 同形` | 无 | 替换 skill 列表或诊断。 |
| `promptsOverride` | `(base: { prompts; diagnostics }) => 同形` | 无 | 替换模板列表或诊断。 |
| `themesOverride` | `(base: { themes; diagnostics }) => 同形` | 无 | 替换主题列表或诊断。 |
| `agentsFilesOverride` | `(base: { agentsFiles }) => 同形` | 无 | 替换上下文文件。应用层注入业务规则用它，不要往用户仓库写 `AGENTS.md`。 |
| `systemPromptOverride` | `(base: string \| undefined) => string \| undefined` | 无 | 接住发现到的 `SYSTEM.md` 或 `systemPrompt` 值，返回最终基础提示词。 |
| `appendSystemPromptOverride` | `(base: string[]) => string[]` | 无 | 接住发现到的 `APPEND_SYSTEM.md` 或 `appendSystemPrompt`，返回最终追加节。 |

## `DefaultResourceLoader` 公开成员

| 成员 | 返回 / 签名 | 未 `reload()` 时 |
|---|---|---|
| `getExtensions()` | `LoadExtensionsResult`：`extensions`、`errors`、`warnings?`、`runtime` | `{ extensions: [], errors: [], runtime }` |
| `getSkills()` | `{ skills, diagnostics }` | `{ skills: [], diagnostics: [] }` |
| `getPrompts()` | `{ prompts, diagnostics }` | 空 |
| `getThemes()` | `{ themes, diagnostics }` | 空 |
| `getAgentsFiles()` | `{ agentsFiles: Array<{ path, content }> }` | 空 |
| `getSystemPrompt()` | `string \| undefined` | `undefined` |
| `getSystemPromptSource()` | `{ path } \| undefined` | `undefined`；只有来源是实际存在的文件时才有值，字面文本没有 |
| `getAppendSystemPrompt()` | `string[]` | `[]` |
| `getAppendSystemPromptSources()` | `Array<{ path }>` | `[]` |
| `extendResources(paths)` | `void`，`{ skillPaths?, promptPaths?, themePaths? }`，每项带 `{ path, metadata }` | 直接合并进当前路径并重读对应资源，不重新执行扩展工厂（测试 `extendResources adds resources without a second reload`） |
| `loadProjectTrustExtensions()` | `Promise<LoadExtensionsResult>` | 强制 `projectTrusted: false` 后再加载一次，供宿主做信任决策；普通嵌入不用调 |
| `reload(options?)` | `Promise<void>`；`options.resolveProjectTrust({ extensionsResult })` 可接管信任判定 | 首次调用完成全部发现 |

`reload()` 依次做这些事：清扩展模块缓存 → `settingsManager.reload()` → `packageManager.resolve()`（设置里有 `packages` 时会启动 git/npm 安装或刷新）→ 重新发现全部资源 → 逐个 `await` 执行扩展工厂 → 跑 `*Override` 回调 → 标记 `loaded`。

它**不触碰已经绑定扩展的会话**：要重载运行中的扩展，调 `session.reload()`。后者会先派发 `session_shutdown`（`reason: "reload"`）、让旧 `pi` / `ctx` 失效，再重建 runner 并派发 `session_start`（`reason: "reload"`）。只调 `loader.reload()` 的结果是：磁盘上的新扩展文件已编译，但当前会话仍跑在旧 runner 上。

服务端隔离的最小写法：

```ts
import { DefaultResourceLoader, SettingsManager } from "@earendil-works/pi-coding-agent";

declare const cwd: string;
declare const agentDir: string;

const settingsManager = SettingsManager.inMemory({}, { projectTrusted: false });
const resourceLoader = new DefaultResourceLoader({
  cwd,
  agentDir,
  settingsManager,
  packageCommandOutput: "capture",
  noExtensions: true,
  noSkills: true,
  noPromptTemplates: true,
  noThemes: true,
  noContextFiles: true,
  extensionFactories: [],
  systemPromptOverride: () => "You are Acme's support agent.",
  appendSystemPromptOverride: () => [],
  agentsFilesOverride: () => ({ agentsFiles: [] }),
});
await resourceLoader.reload();
```

这段不会读开发机的凭据、扩展、skill、模板或 `AGENTS.md`。但 `additionalExtensionPaths` 一旦由上层传入用户可控的路径，`noExtensions` 就挡不住它——那是代码执行面。

## 资源发现位置总表

| 资源 | 用户级（不要求项目信任） | 项目级（`projectTrusted` 为真才加载） | 显式入口 | 关闭方式 |
|---|---|---|---|---|
| 扩展 | `<agentDir>/extensions/*.ts\|*.js`、`<agentDir>/extensions/*/index.ts\|*.js`、带 `pi.extensions` 的 `package.json`；`extensionFactories` 里 `builtin: true` 的工厂默认以 `builtin:<name>` 加载（SDK 自身不提供任何 builtin 工厂） | `<cwd>/.pi/extensions/`，布局相同 | `additionalExtensionPaths`、设置 `extensions`（支持 `+` / `-` / `!` 模式）、`extensionFactories` | `noExtensions`、`disabledBuiltinExtensions` |
| Skill | `<agentDir>/skills/` 下的 `SKILL.md`（含子目录）、`~/.agents/skills/` | `<cwd>/.pi/skills/`、cwd 祖先目录的 `.agents/skills/` | `additionalSkillPaths`、设置 `skills` | `noSkills` |
| 提示词模板 | `<agentDir>/prompts/*.md` | `<cwd>/.pi/prompts/*.md` | `additionalPromptTemplatePaths`、设置 `prompts` | `noPromptTemplates` |
| 主题 | `<agentDir>/themes/*.json` | `<cwd>/.pi/themes/*.json` | `additionalThemePaths`、设置 `themes` | `noThemes` |
| 上下文文件 | `<agentDir>/` 下的候选，每目录只取第一个命中：`AGENTS.override.md` → `AGENTS.md` → `AGENTS.MD` → `CLAUDE.md` → `CLAUDE.MD` | `cwd` 及其祖先目录的同一候选顺序；**不检查信任** | `agentsFilesOverride` | `noContextFiles` |
| 系统提示词 | `<agentDir>/SYSTEM.md`、`APPEND_SYSTEM.md` | `<cwd>/.pi/SYSTEM.md`、`.pi/APPEND_SYSTEM.md`（需信任） | `systemPrompt` / `appendSystemPrompt` 选项 | 覆盖回调返回 `undefined` / `[]` |

扩展发现只向下走一层；需要多文件或依赖的扩展用目录加 `index.ts` 或 `package.json` 的 `pi.extensions`（见 `docs/extensions.md` 的 Extension Locations 一节）。设置里的 `extensions` 条目既可以是路径，也可以是 `builtin:<name>`；后者同样要求 `extensionFactories` 里有同名 `builtin: true` 工厂。

## 系统提示词分节

| 顺序 | 节 | 由什么决定 |
|---|---|---|
| 1 | `preamble` | `systemPrompt` 或 `systemPromptOverride` 的结果；都没有时是 pi 的默认前置语 |
| 2 | `tools` | 默认前置语存在时才有；内容来自各工具的 `promptSnippet` |
| 3 | `rules` | 默认前置语存在时才有；工具 `promptGuidelines` + `promptGuidelines` 选项 |
| 4 | `docs` | 默认前置语存在时才有；指向包内 docs 与 examples。**自定义 `preamble` 会丢掉它** |
| 5 | `addendum` | `appendSystemPrompt` / `appendSystemPromptOverride` |
| 6 | `project_context` | `getAgentsFiles()`（先跑 `agentsFilesOverride`）；没有文件则整节省略 |
| 7 | `skills` | `getSkills()`；仅当选中工具含 `read` 或 `bash` 时出现（`read` 被隐藏时改成间接提示） |
| 8 | `cwd` | 总是追加，反斜杠会转成 `/` |

除 `preamble` 外每节都包在 `<节名>…</节名>` 里（例如 `<addendum>`），模型因此能识别后续更新属于哪一节。工具**并不依赖**这份列表：工具声明是单独通过 API 发给模型的。

## 关键规则

- **任何"读资源"的动作都排在 `await loader.reload()` 之后**。getter 不会替你做发现，未 reload 时一律为空（测试 `resource loader getters return empty results until reload() completes`）。
- **`no*` 只关自动发现**。宿主显式给的 `additional*Paths` 与 `extensionFactories` 依然生效；把用户可控路径塞进这些选项等于绕过隔离。
- **项目级资源与上下文文件是两套信任语义**。`.pi/*` 需要 `projectTrusted`；`AGENTS.md` 不需要。服务端若要零磁盘内容进入提示词，必须同时关 `noContextFiles` 并覆盖 `agentsFiles`。
- **`builtin: true` 的工厂不是内联扩展**。它只提供 `builtin:<name>` 资源的代码：默认加载、`noExtensions` 关闭、`additionalExtensionPaths: ["builtin:<name>"]` 显式加载、`disabledBuiltinExtensions` 强制禁用（测试 `builtin:true factories load by default, are skipped by noExtensions and load through builtin:<name>`）。前提是宿主在 `extensionFactories` 里提供了同名工厂；SDK 默认没有 builtin 工厂，显式写 `builtin:<name>` 而缺少对应工厂时会记录 `Unknown built-in extension: <path>` 诊断（测试 `additionalExtensionPaths accepts builtin:<name> only when a builtin:true factory with that name exists`）。
- **`extensionsOverride` 等回调是发现之后的最后一道口子**。返回 `base` 即观察，返回新对象即替换；未 reload 前它们不会执行。
- **重载运行中的会话用 `session.reload()`，不是 `loader.reload()`**。后者不会派发 `session_shutdown`，旧扩展的资源清理逻辑不会跑。

## 踩坑

| 症状 | 根因 | 解法 |
|---|---|---|
| `getSkills()` / `getExtensions()` 永远是空 | 自建 loader 只构造没 `reload()` | `await loader.reload()` 后再读 |
| 设了 `noExtensions: true`，扩展文件仍然被加载 | 它挂在 `additionalExtensionPaths` 或 `extensionFactories` 上 | 这两个是显式入口；要完全关闭就都传空并检查调用方 |
| 项目里的 `.pi/extensions` 不加载 | `settingsManager` 传了 `projectTrusted: false`（`SettingsManager.create()` 的默认是 `true`） | 确实要加载时传 `projectTrusted: true`；服务端保持 `false` |
| 服务端提示词里出现了仓库的 `AGENTS.md` | 上下文文件发现不受项目信任限制 | `noContextFiles: true` 或 `agentsFilesOverride: () => ({ agentsFiles: [] })` |
| 自定义提示词后 `<docs>` 节消失、工具说明也没了 | 自定义 `preamble` 只保留 addendum / project_context / skills / cwd | 需要默认节就改用 `appendSystemPrompt`，或自己重建所需的节 |
| 改完设置或扩展文件，当前会话行为没变 | 只调了 `loader.reload()` | 调 `session.reload()`（会发 `session_shutdown`）或重建会话 |
| 启动时服务器跑了 `git` / `npm` | `reload()` 会解析设置里的 `packages` 并安装 | 用内存设置且不含 `packages`；`packageCommandOutput: "capture"` 只藏输出不阻止执行 |
| `agentDir` 和 `cwd` 指向同一个目录 | 用户级与项目级资源重叠，项目信任实际失效 | 两个目录分开，`agentDir` 用宿主私有目录 |
| 内联扩展同名工具"没报错但少了一个" | 两个扩展注册同一工具名，先加载者胜；`replaceable: true` 的那个被跳过 | 改工具名；或让可替换的那个只注册独占名字 |

## 相关

- 扩展工厂与 `ExtensionAPI` 全表：[07](07-extensions-api.md)
- 事件与时序：[04](04-events.md)
- 换提示词：[A03](../scenarios/A03-system-prompt.md) ｜ 工作目录与隔离：[A05](../scenarios/A05-custom-cwd.md)
- 装载扩展文件与内置扩展：[A06](../scenarios/A06-load-extensions.md)
- 资源注入的安全含义：[C01](../scenarios/C01-custom-skill.md)、[C02](../scenarios/C02-prompt-templates.md)、[C03](../scenarios/C03-context-files.md)