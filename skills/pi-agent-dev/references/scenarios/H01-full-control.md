# H01 · 完全手动组装所有组件

> 适用 1.8.0 ｜ 何时读：`createAgentSession` 的默认装配不够用，或你不想让 SDK 替你选模型、建工具、读盘 ｜ 核对来源：`examples/sdk/12-full-control.ts`、`dist/core/sdk.d.ts`、`dist/core/agent-session.d.ts`（`AgentSessionConfig`）、`src/core/sdk.ts`、`validation/src/17-scenario-h1.test.ts`

## 目标与常见误区

官方示例 12 的"完全手动"**仍然调用 `createAgentSession`**：它只是把每个组件换成自己传的，让 SDK 跳过所有默认装配。真正直接 `new AgentSession` 也可以，但这时连"组件已经接好"这件事都要自己保证。

两个最容易带错的假设：

- 以为手动组装后 `AgentSession` 还会替你选模型、定推理档位、解析 `defaultTools`。不会：模型选择、档位截断与 `defaultTools` 解析都在 `createAgentSession` 里，不在 `AgentSession` 构造函数里；构造函数仍会登记内置工具定义，并按 `initialActiveToolNames` 激活（省略时四个内置工具，见下文）（测试 `a manual AgentSession with initialActiveToolNames omitted activates the four built-in tools and writes no model/thinking entries`）。
- 以为传一个实现 `ResourceLoader` 接口的字面量就够了。`getExtensions()` 里的 `runtime` 必须是 `createExtensionRuntime()` 的产物；用 `undefined` 或自制对象，构造函数在 `new ExtensionRunner` 时就崩。

## 组件分工

| 组件 | 负责什么 | 你怎么换 |
|---|---|---|
| `ModelRuntime` | 模型目录、凭据、按模型解析鉴权、把请求分发给 provider | 换 provider（`registerProvider` / `registerNativeProvider`），不是换整个 runtime。`AgentSession` 构造时用它建 `new ModelRegistry(modelRuntime)`，鸭子类型对象不行 |
| `SettingsManager` | 压缩、重试、缓存预热、默认工具等运行时设置 | `SettingsManager.inMemory(...)`；文件版会读写 `agentDir` 下的设置 |
| `SessionManager` | 会话历史的唯一权威，条目树、分支、JSONL 落盘 | `inMemory(cwd)` 或 `create(cwd)` / `open(path)`；没有"自定义存储后端"选项，要进自己的库就按 [F01](F01-session-persistence.md) 读条目 |
| `ResourceLoader` | 扩展、skill、提示词模板、主题、上下文文件、基础系统提示词 | 最容易替换：任何实现该接口的对象都行，官方示例就是一个字面量。见下方骨架 |
| `Agent`（`pi-agent-core`） | 底层循环：发请求、执行工具、队列、消息状态 | 构造参数里有 `streamFn`、`beforeToolCall`、`afterToolCall`、`finishTurn`、`prepareRequest` 等 `createAgentSession` 不暴露的钩子 |
| `AgentSession` | 在 `Agent` 之上加持久化、工具注册表、扩展、压缩、重试、cache warmer、鉴权路由 | 一个会话一个；配置项见下一节 |
| `ExtensionRunner` | 派发扩展事件、执行处理器 | 由 `AgentSession` 在构造时从 `resourceLoader.getExtensions()` 建出来，不是构造参数 |

`AgentSessionConfig` 的必填字段（`dist/core/agent-session.d.ts`）：`agent`、`sessionManager`、`settingsManager`、`cwd`、`resourceLoader`、`modelRuntime`。可选字段里常用的是 `initialActiveToolNames`、`customTools`、`allowedToolNames`、`excludedToolNames`、`cacheWarmer`、`scopedModels`、`sessionStartEvent`。

## 完整骨架

```ts
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Agent } from "@earendil-works/pi-agent-core";
import {
  AgentSession,
  createExtensionRuntime,
  ModelRuntime,
  SessionManager,
  SettingsManager,
  type ResourceLoader,
} from "@earendil-works/pi-coding-agent";

const dir = mkdtempSync(join(tmpdir(), "pi-manual-"));
const modelRuntime = await ModelRuntime.create({ authPath: join(dir, "auth.json"), modelsPath: null });

const model = modelRuntime.getModel("anthropic", "claude-sonnet-4-6");
if (!model) throw new Error("model is not in the catalog");
if (!modelRuntime.hasConfiguredAuth(model.provider)) throw new Error(`no credential for ${model.provider}`);

const settingsManager = SettingsManager.inMemory({ cacheWarming: "off" }, { projectTrusted: false });
const sessionManager = SessionManager.inMemory(dir);

// The extension runner writes onto this object; a plain {} crashes with
// "Cannot set properties of undefined (setting 'reportError')".
const runtime = createExtensionRuntime();
const resourceLoader: ResourceLoader = {
  getExtensions: () => ({ extensions: [], errors: [], runtime }),
  getSkills: () => ({ skills: [], diagnostics: [] }),
  getPrompts: () => ({ prompts: [], diagnostics: [] }),
  getThemes: () => ({ themes: [], diagnostics: [] }),
  getAgentsFiles: () => ({ agentsFiles: [] }),
  getSystemPrompt: () => "You are Acme's support agent. Read files with the read tool and answer briefly.",
  getSystemPromptSource: () => undefined,
  getAppendSystemPrompt: () => [],
  getAppendSystemPromptSources: () => [],
  extendResources: () => {},
  reload: async () => {},
};

const agent = new Agent({
  initialState: {
    systemPrompt: "", // seeded; the loader's prompt replaces it on the first request
    model,
    thinkingLevel: "off",
    tools: [],
    messages: [],
  },
  streamFn: (requestModel, context, options) => modelRuntime.streamSimple(requestModel, context, options),
});

const session = new AgentSession({
  agent,
  sessionManager,
  settingsManager,
  cwd: dir,
  resourceLoader,
  modelRuntime,
  initialActiveToolNames: [], // [] exposes nothing; omitting it exposes read/bash/edit/write
});

await session.bindExtensions({ mode: "print", onError: (error) => console.error(error.event, error.error) });

await session.prompt("Summarize this directory.");
console.log(session.getLastAssistantText());

await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
session.dispose();
```

这个骨架里，基础提示词来自 `resourceLoader.getSystemPrompt()`；`getAppendSystemPrompt()` 的每一段进 `<addendum>` 节，`<cwd>` 节总是追加。工具声明不依赖提示词，由系统消息单独发给模型（测试 `manual assembly runs on exactly the components passed and writes no model/thinking entries`、`appendSystemPrompt lands in an addendum section and context files in project_context`、`a faux response function sees the transcript context, current prompt and declared tools`）。

## createAgentSession 替你做了什么

按 `src/core/sdk.ts` 的顺序。手动组装时，每一项都变成你的责任：

| 步骤 | 不做的后果 |
|---|---|
| 解析 `cwd` / `agentDir`，建默认 runtime、设置、会话 | 路径和存储全要自己给 |
| 选模型：参数 → 会话记录 → 设置默认 → 第一个有凭据的模型；都没有时给 `modelFallbackMessage` 和 `unknown/unknown` 占位模型 | `agent.state.model` 为空时，`prompt()` 抛 "No model selected" |
| 定推理档位（默认 `medium` 再按模型截断） | 手动给什么就是什么，不做能力截断 |
| 往会话写 `model_change` 与 `thinking_level_change` 初始条目 | 恢复会话时没有模型/档位记录，只能落到设置默认（测试 `manual assembly runs on exactly the components passed and writes no model/thinking entries`、`a resumed session without model/thinking entries falls back to the settings defaults`） |
| 处理 `defaultTools`、`tools`、`excludeTools`、`+name`/`-name` 校验 | 只有 `initialActiveToolNames` 生效；不传时用四个内置工具（测试 `a manual AgentSession with initialActiveToolNames omitted activates the four built-in tools and writes no model/thinking entries`、`manual assembly runs on exactly the components passed and writes no model/thinking entries`） |
| 建 `DefaultResourceLoader` 并 `reload()` | 你传的 loader 不会被 reload；资源要自己就绪 |
| 建 cache warmer，接 `before_provider_request` / `after_provider_response` / `provider_stream_event` 钩子 | 不传 `cacheWarmer` 就没有缓存预热；这些 provider 钩子也没有 |
| 把 `agent.streamFunction` 标记为 `ModelRuntime` 的流函数（摘要鉴权用） | 摘要路径会走自己的鉴权解析 |
| 构造 `AgentSession`，**但不调用 `bindExtensions()`** | 手动同样必须自己调用，否则 `session_start` 永不派发，扩展不初始化 |

如果你只想换一两个组件，用 `createAgentSession` 注入更省事；除了 `streamFn` 这类 `Agent` 钩子之外，它能覆盖大部分手动场景：

```ts
import type { Api, Model } from "@earendil-works/pi-ai";
import {
  createAgentSession,
  ModelRuntime,
  SessionManager,
  SettingsManager,
  type ResourceLoader,
} from "@earendil-works/pi-coding-agent";

declare const cwd: string;
declare const agentDir: string;
declare const modelRuntime: ModelRuntime;
declare const settingsManager: SettingsManager;
declare const sessionManager: SessionManager;
declare const resourceLoader: ResourceLoader;
declare const model: Model<Api>;

const { session } = await createAgentSession({
  cwd,
  agentDir,
  modelRuntime,
  model,
  resourceLoader,
  sessionManager,
  settingsManager,
  thinkingLevel: "off",
  tools: [],
});
// Injection does not change two things: the loader is not reloaded, extensions are not bound.
await session.bindExtensions({ mode: "print", onError: (error) => console.error(error.event, error.error) });
```

## 关键规则

- **模型必须由你选并写进 `agent.state.model`**。`AgentSession` 的配置里没有 `model` 字段；模型是 `Agent` 状态的一部分。原因：请求由 `Agent` 发起，`AgentSession` 只读取当前状态。
- **`getExtensions().runtime` 必须是 `createExtensionRuntime()` 的返回值**。`AgentSession` 构造时立即 `new ExtensionRunner(...)`，runner 会给 runtime 挂 `reportError` 等回调；缺了它构造就抛异常。
- **手动构造不会产生 `model_change` / `thinking_level_change` 条目**。持久会话靠这两类条目恢复选择；需要恢复就自己 `sessionManager.appendModelChange(provider, id)` 和 `appendThinkingLevelChange(level)`。
- **`initialActiveToolNames` 省略时的默认值是四个内置工具**，不是空集。服务端只要业务工具时显式传名字数组或 `[]`（测试 `a manual AgentSession with initialActiveToolNames omitted activates the four built-in tools and writes no model/thinking entries`、`manual assembly runs on exactly the components passed and writes no model/thinking entries`）。
- **原生 provider 注册后的可用性刷新是异步的**。注册后立刻读 `hasConfiguredAuth` 可能还是旧快照；`await modelRuntime.refresh({ allowNetwork: false })` 后再依赖它（测试 `faux availability is asynchronous: not configured right after registration, configured once a refresh has run`、`a native Provider built with createProvider and the built-in completions adapter works`）。
- **`dispose()` 不派发 `session_shutdown`**，手动组装也一样。长驻进程在 `dispose()` 前自己 `extensionRunner.emit(...)`。

## 踩坑

| 症状 | 根因 | 解法 |
|---|---|---|
| `TypeError: Cannot set properties of undefined (setting 'reportError')` | `getExtensions()` 返回的 `runtime` 是 `undefined` 或自制对象 | 用 `createExtensionRuntime()` 建一次，所有调用返回同一个 |
| `prompt()` 抛 `No model selected` | `agent` 的 `initialState` 没给 `model` | 显式选模并写入 `initialState.model` |
| `No API key found for "xxx"` | 该 provider 没有凭据，或原生 provider 的异步刷新还没落 | 配 key 后 `await modelRuntime.refresh({ allowNetwork: false })`，或改用 `modelRuntime.setRuntimeApiKey` |
| 模型能看到四个内置工具，但你没打算开放 | `initialActiveToolNames` 省略了 | 传 `[]`，或列出白名单 |
| 手动组装的会话恢复后模型变了 | 没写 `model_change` / `thinking_level_change` 条目 | 构造后补写这两个条目 |
| 扩展的 `session_start` 没执行 | 没调用 `bindExtensions()` | 构造后立即 `await session.bindExtensions(...)` |
| 自定义 loader 的 `getSkills()` 一直是空 | 你传的 loader 不会被 `createAgentSession` reload | 自己 `await loader.reload()`，或让 `reload()` 无副作用地就绪 |

## 相关

- 默认装配做了什么：[A01](A01-minimal-startup.md) ｜ 每个选项的完整表：[sdk_doc/01](../sdk_doc/01-create-agent-session.md)
- 扩展为何需要 `bindExtensions`：[E02](E02-extension-basics.md)
- 会话历史怎么自己存与恢复：[F01](F01-session-persistence.md)
- 换 provider 而不是换 runtime：[H02](H02-custom-provider.md)