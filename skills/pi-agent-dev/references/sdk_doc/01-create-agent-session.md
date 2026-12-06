# 01 · createAgentSession 速查

> 适用 1.8.0 ｜ 何时读：要组装一个会话、确认某个选项缺省时会发生什么，或排查"为什么没选到我给的模型 / 为什么扩展没加载" ｜ 核对来源：`dist/core/sdk.d.ts`、`src/core/sdk.ts`、`docs/sdk.md`、`examples/sdk/README.md`、`validation/src/06-tool-selection.test.ts`、`validation/src/20-sdk-session.test.ts`

## 目标与常见误区

`createAgentSession()` 只**组装**会话：选模型、建存储、加载资源、建工具表，然后返回一个 `AgentSession`。它**不调用 `bindExtensions()`**，所以此时扩展还没收到 `session_start`，扩展注册的工具也还没进注册表。

三个最容易带错的假设：`model` 是 `Model<Api>` 对象而不是 `"provider/id"` 字符串；`tools` 是**名字**数组，工具对象走 `customTools`；不传 `agentDir` 时它读运行机器的 `~/.pi/agent`，只传 `cwd` 不会隔离。

## CreateAgentSessionOptions 全表

| 字段 | 类型 | 缺省时的行为 | 嵌入者注意 |
|---|---|---|---|
| `cwd` | `string` | `options.cwd ?? sessionManager.getCwd() ?? process.cwd()`，再 `resolvePath` | 决定项目资源发现、上下文文件、会话分组与内置工具的根目录。省略时继承 session manager 的 cwd（测试 `cwd defaults to the session manager's cwd when the option is omitted`） |
| `agentDir` | `string` | `getAgentDir()`：环境变量 `PI_CODING_AGENT_DIR`，否则 `~/.pi/agent` | 只传 `cwd` 不隔离配置目录。传了它，下面默认 `ModelRuntime` 的 `auth.json` / `models.json` 才指向该目录 |
| `modelRuntime` | `ModelRuntime` | `ModelRuntime.create({ authPath, modelsPath })`；只有当 `agentDir` 也传了才显式指定这两个路径 | 传入后 `createAgentSession` 不再自建默认 `ModelRuntime`；这个运行时读不读默认文件，取决于它创建时的 `authPath` / `modelsPath` / `credentials`。这是服务端接自己密钥管理或注册 provider 的入口 |
| `model` | `Model<Api>`（泛型，不能裸写 `Model`） | 依次：转录里的 `model_change`（且该 provider 有凭据）→ 设置里的默认 provider/model（有凭据才用）→ 可用模型中优先各 provider 的默认型号，否则第一个 | 显式传入会**跳过**会话模型恢复。自动选择失败不抛异常，只给 `modelFallbackMessage` |
| `thinkingLevel` | `ThinkingLevel` | 显式 → 转录 → 每模型设置 → 全局默认 → `"medium"`；最后按模型能力截断 | 不支持推理的模型最终得到 `"off"`。实际值读 `session.thinkingLevel`；测试 `the requested thinking level defaults to medium and is clamped to what the model supports` 确认 reasoning 模型缺省为 `medium` |
| `scopedModels` | `Array<{ model; thinkingLevel? }>` | 空 | 只用于 `cycleModel()` 的轮换集合，不参与初始选择 |
| `noTools` | `"all" \| "builtin"` | 无 | `"all"` 不开启任何工具；`"builtin"` 只关 `read/bash/edit/write`，默认激活的扩展与自定义工具仍开，`defaultTools` 设置不参与初始选择。完整规则见 [A04](../scenarios/A04-tool-whitelist.md) |
| `tools` | `string[]`，支持 `*` 模式 | 不传时用 `settings.defaultTools`，否则四个内置工具；扩展工具默认也开启（测试 `without an option the four built-in tools and extension tools are active`、`A04: the defaultTools setting replaces the built-in default only when tools is omitted`） | 普通名字是白名单；只有 `+name` / `-name` 表示在默认集合上增删；两种混用抛 `Invalid tools option: ...`；`tools: []` 不暴露任何工具（扩展注册的也不行，测试 `a tools list of names is an allowlist`、`a tools list made only of +name / -name entries edits the default selection`、`mixing +name entries with plain names is rejected`、`an empty tools list exposes no tools, not even ones an extension registers`） |
| `excludeTools` | `string[]`，支持 `*` 模式 | 无 | 在白名单之后生效，MCP 工具也受约束 |
| `customTools` | `ToolDefinition[]` | 无 | 与内置、扩展工具并存。把工具对象放进 `tools` 不会注册任何东西 |
| `resourceLoader` | `ResourceLoader` | `new DefaultResourceLoader({ cwd, agentDir, settingsManager })` 并自动 `await reload()` | 传入自己的 loader 时连 `reload()` 也跳过；不先 reload，skills / 扩展 / 模板都为空，`extensionsResult` 也是空的（测试 `createAgentSession does not reload a supplied resourceLoader; bindExtensions needs the loaded result`、`resource loader getters return empty results until reload() completes`） |
| `sessionManager` | `SessionManager` | `SessionManager.create(cwd, getDefaultSessionDir(cwd, agentDir))`，即 `<agentDir>/sessions/--<cwd>--/` 下的 JSONL | 服务端要 `SessionManager.inMemory(cwd)` 才不落盘 |
| `settingsManager` | `SettingsManager` | `SettingsManager.create(cwd, agentDir)`：读全局与项目设置，**默认信任 cwd** | 默认值会执行 `<cwd>/.pi/extensions/` 下的代码。服务端用 `SettingsManager.inMemory({...}, { projectTrusted: false })`，见 [B04](../scenarios/B04-project-trust.md) |
| `sessionStartEvent` | `SessionStartEvent` | `{ type: "session_start", reason: "startup" }` | 它只是元数据，直到 `bindExtensions()` 才派发；传入后扩展看到的 `reason` / `previousSessionFile` 就是给的值（测试 `sessionStartEvent is metadata for bindExtensions, not something createAgentSession emits`） |

不含 `continueSession`：那是旧 JSDoc 示例里的名字，1.x 的接口没有该字段。要继续已有会话，把带条目的 `SessionManager` 传进来，做法见 [F01](../scenarios/F01-session-persistence.md)。

## 返回值

| 字段 | 类型 | 含义 |
|---|---|---|
| `session` | `AgentSession` | 已组装、**未绑定扩展**的会话。方法全表见 [02](02-agent-session.md) |
| `extensionsResult` | `LoadExtensionsResult` | `resourceLoader.getExtensions()` 的当前快照：`{ extensions, errors, warnings?, runtime }`。它是"加载结果"，不是"已绑定结果"；loader 没 reload 时为空 |
| `modelFallbackMessage` | `string \| undefined` | 没有值表示模型按预期选定；有值只有两种情况，见表格下面的两条 |

`modelFallbackMessage` 有值只有两种情况（赋值点只有两处，据源码 `dist/core/sdk.js`）：

- **恢复的会话里记录的模型不可用。** 文案是 `Could not restore model <provider>/<id>. Using <provider>/<id>`，会话改用自动选出的模型。
- **没有任何可用模型。** 提示 "No models available…"，会话跑在 `provider`/`id` 均为 `"unknown"` 的占位模型上，直到 `prompt()` 才抛 "No API key found for the selected model."（测试 `without any usable model the session still starts on an 'unknown' placeholder and prompt() rejects`）。

两种情况同时成立时只剩后一条：恢复失败的原因不会出现在返回值里，要靠会话条目自己查（两种情况都见测试 `a resumed session whose recorded model is gone reports 'Could not restore model'; with no usable model that message is replaced by the no-models one`）。自动选模成功时没有值（测试 `createAgentSession reports no fallback message when it selects a model on its own`）。

## 它按顺序做了什么

按 `src/core/sdk.ts` 的真实顺序，每一步都是你可以接管的边界。标"跳过"的步骤在你传入对应组件后不再执行。

1. 解析 `cwd`：参数 → session manager 的 cwd → `process.cwd()`。解析 `agentDir`：参数 → `PI_CODING_AGENT_DIR` → `~/.pi/agent`。
2. 建默认 `ModelRuntime`（传 `modelRuntime` 则整步跳过，不读任何凭据文件）。传了 `agentDir` 时它用该目录下的路径；两者都不传时它落在进程级默认 agent 目录，并在那里创建 `auth.json` 与 `models-store.json`（见 [服务端接入](../server-integration.md)）。
3. 建默认 `SettingsManager`（传 `settingsManager` 则跳过，不读盘、不涉及项目信任）。
4. 建默认 `SessionManager`（传 `sessionManager` 则跳过，不创建 sessions 目录）。
5. 建默认 `DefaultResourceLoader` 并 `reload()`（传 `resourceLoader` 则连 reload 也跳过）。
6. 选模型：显式 `model` → 转录 `model_change`（provider 有凭据才采用）→ `findInitialModel`（设置默认 → 各 provider 默认）→ 没有则记 fallback 文案。显式传入时此步整体跳过。
7. 定 `thinkingLevel`：显式 → 转录 → 每模型设置 → 全局默认 → `"medium"` → 按模型能力截断。无模型时强制 `"off"`。
8. 处理工具：`getToolListError` 校验并抛 `Invalid tools option`；算默认集合、`+/-` 修饰、allowlist / denylist，得到 `initialActiveToolNames`。
9. 组装底层 `Agent`：`streamFn`（含缓存预热与 provider 头/负载钩子）、`context` 扩展钩子、steering/followUp 模式、transport、thinking budgets、重试延迟。
10. 新会话先写 `model_change` 与 `thinking_level_change` 条目；构造 `AgentSession`；返回 `{ session, extensionsResult, modelFallbackMessage }`。

## 关键规则

- **显式 `model` 永远赢**，包括与转录里保存的模型冲突时。原因：`let model = options.model;` 之后的恢复分支都在 `if (!model)` 里。这也意味着"恢复会话时想换模型"必须自己传新模型，不能指望自动恢复。
- **`modelFallbackMessage` 不是错误**。创建仍会成功，`session.model` 也非空。原因：占位模型的存在让读取状态安全，直到第一次请求才做凭据校验。把返回值当错误处理会误报。
- **传入的 `resourceLoader` 不会被 reload**。`createAgentSession` 只在自己新建 loader 时调用 `reload()`；否则 getter 返回空结果，`extensionFactories` 的工厂函数不执行，`bindExtensions()` 也无事可做（测试 `createAgentSession does not reload a supplied resourceLoader; bindExtensions needs the loaded result`）。
- **`sessionStartEvent` 是延迟派发的元数据**。原因：它保存在 `AgentSession` 配置里，`bindExtensions()` 才 `emit(this._sessionStartEvent)`。想在启动时改原因或带上一个 `previousSessionFile`，只需改这个字段（测试 `sessionStartEvent is metadata for bindExtensions, not something createAgentSession emits`）。
- **组装和启动是两件事**。创建后立即 `await session.bindExtensions({ mode, onError })`，否则扩展注册的工具不存在、`session_start` 永远不来。原因与场景见 [A01](../scenarios/A01-minimal-startup.md)、[E02](../scenarios/E02-extension-basics.md)。
- **隔离要同时给 `cwd` 和 `agentDir`**。原因：两者控制不同的磁盘面——`cwd` 是项目资源与会话分组的键，`agentDir` 是凭据、设置、会话根目录。只给 `cwd` 仍会读到开发机的 `~/.pi`。

```ts
import { createAgentSession, DefaultResourceLoader, ModelRuntime, SessionManager, SettingsManager } from "@earendil-works/pi-coding-agent";
import type { Api, Model } from "@earendil-works/pi-ai";

declare const cwd: string;
declare const agentDir: string;
declare const model: Model<Api>;

const modelRuntime = await ModelRuntime.create({
  authPath: `${agentDir}/auth.json`,
  modelsPath: `${agentDir}/models.json`,
});
const settingsManager = SettingsManager.inMemory({ cacheWarming: "off" }, { projectTrusted: false });
const resourceLoader = new DefaultResourceLoader({
  cwd,
  agentDir,
  settingsManager,
  noExtensions: true,
  noSkills: true,
  noPromptTemplates: true,
  noThemes: true,
  noContextFiles: true,
});
await resourceLoader.reload();

const { session, extensionsResult, modelFallbackMessage } = await createAgentSession({
  cwd,
  agentDir,
  modelRuntime,
  model,
  resourceLoader,
  tools: ["read", "bash"],
  sessionManager: SessionManager.inMemory(cwd),
  settingsManager,
});
await session.bindExtensions({ mode: "print", onError: (error) => console.error(error.event, error.error) });
console.log(extensionsResult.extensions.length, modelFallbackMessage ?? "model was explicit");
```

## 踩坑

| 症状 | 根因 | 解法 |
|---|---|---|
| `TS2314: Generic type 'Model<TApi>' requires 1 type argument(s)` | 裸写 `Model` | 写 `Model<Api>`；要容纳图像/分类模型时用 `AnyModel` |
| 照抄 README Options 表以为 `thinkingLevel` 默认 `"off"` | README 与 `.d.ts` 不一致：`src/core/defaults.ts` 的 `DEFAULT_THINKING_LEVEL` 是 `"medium"`，再按模型能力截断 | 以 `.d.ts` / `session.thinkingLevel` 为准；测试 `the requested thinking level defaults to medium and is clamped to what the model supports` 确认支持推理的模型缺省 `medium`，不支持才是 `off`。该表还漏了 `noTools` / `excludeTools` / `sessionStartEvent`（`customTools` 在表里；测试 `the packaged SDK README Options table lists customTools but omits noTools, excludeTools and sessionStartEvent` 用安装包的 README 固定了这几项） |
| 照抄 README / JSDoc 里的 `import { getModel } from "@earendil-works/pi-ai"` 报 TS2305 | 主入口不导出 `getModel`（`dist/index.d.ts` 与运行时导出均无） | 用 `modelRuntime.getModel(provider, id)`，或从 `pi-ai/compat` 导入（已弃用） |
| `createAgentSession({ continueSession: true })` 报 TS2353 未知属性 | 旧 JSDoc 示例遗留；接口里没有这个字段 | 传一个已有条目的 `SessionManager` |
| `prompt()` 报 "No API key found for the selected model."，但 `session.model` 有值 | 自动选模失败，会话在 `unknown/unknown` 占位模型上 | 创建后检查 `modelFallbackMessage`；总是显式传 `model` |
| 扩展工厂没执行、`session_start` 没触发、扩展工具不存在 | 传了自己的 loader 但没 reload，或没 bind | `await loader.reload()`；创建后 `await session.bindExtensions(...)` |
| `tools: [myTool]` 编译不过或运行无效果 | `tools` 是名字数组 | 工具对象放 `customTools`，或让扩展 `registerTool` |
| 抛 `Invalid tools option: ...` | 把 `+name` / `-name` 和普通名字混在一个数组里 | 要么全用修饰符编辑默认集合，要么全用白名单 |
| 服务器上凭据、模型、设置与开发机一致得"太巧" | 只传了 `cwd`，`agentDir` 仍是 `~/.pi/agent` | 两个都传，设置与会话改用内存版 |
| 传了 `model` 但会话历史里的旧模型仍在转录中 | `model` 只改当前选择，不改写历史 `model_change` | 这是预期行为；需要干净的转录就新建会话 |

## 相关

- 最小可运行骨架与默认值的后果：[A01](../scenarios/A01-minimal-startup.md)
- 工具选择完整规则：[A04](../scenarios/A04-tool-whitelist.md) ｜ 自定义工具：[D01](../scenarios/D01-custom-tool.md)
- 凭据与 provider：[B01](../scenarios/B01-auth-config.md)、[H02](../scenarios/H02-custom-provider.md)
- 返回的会话怎么用：[02](02-agent-session.md) ｜ 会话替换：[03](03-agent-session-runtime.md)
- 事件与绑定时机：[04](04-events.md)