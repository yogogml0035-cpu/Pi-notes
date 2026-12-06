# H02 · 接入 OpenAI 兼容端点或自定义协议

> 适用 1.8.0 ｜ 何时读：要把公司网关或本地模型接进 pi，而不只是换一个内置 provider 的 key ｜ 核对来源：`docs/custom-provider.md`、`examples/sdk/02-custom-model.ts`、`dist/core/provider-composer.d.ts`、`dist/core/model-runtime.d.ts`、`pi-ai/dist/types.d.ts`、`pi-ai/dist/models.d.ts`、`validation/src/17-scenario-h1.test.ts`

## 目标与常见误区

接一个网关有两条路径，先选最小的那条：

- 端点已经实现 pi 支持的协议 → `modelRuntime.registerProvider(name, config)`（或扩展里的 `pi.registerProvider`），只声明 `baseUrl` / `api` / `models`。
- 需要自定义鉴权、动态目录、请求改写，或协议不在支持列表 → 传一个完整的原生 `Provider`（`registerNativeProvider` / `pi.registerProvider(provider)`）。

最常见的错误：**把“OpenAI 兼容”当成布尔值**。兼容层只认它实现的具体字段和事件；一个网关能回 `/chat/completions`，不代表 `finish_reason`、`usage`、工具调用增量都符合 pi 的契约（清单见 [H07](H07-enterprise-interface.md)）。

## 写法一：兼容端点

```ts
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createAgentSession, ModelRuntime, SessionManager, SettingsManager } from "@earendil-works/pi-coding-agent";

const dir = mkdtempSync(join(tmpdir(), "pi-provider-"));
const modelRuntime = await ModelRuntime.create({ authPath: join(dir, "auth.json"), modelsPath: null });

modelRuntime.registerProvider("acme", {
  name: "Acme AI",
  baseUrl: "https://api.acme.example/v1",
  apiKey: "$ACME_API_KEY",
  api: "openai-completions",
  headers: { "X-Acme-Tenant": "$ACME_TENANT" },
  models: [
    {
      id: "acme-chat",
      name: "Acme Chat",
      reasoning: false,
      input: ["text"],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      contextWindow: 128000,
      maxTokens: 8192,
    },
  ],
});

const model = modelRuntime.getModel("acme", "acme-chat");
if (!model) throw new Error("model not found");

const settingsManager = SettingsManager.inMemory({}, { projectTrusted: false });
const { session } = await createAgentSession({
  cwd: dir,
  agentDir: dir,
  modelRuntime,
  model,
  sessionManager: SessionManager.inMemory(dir),
  settingsManager,
});
```

`api` 的合法值来自 `pi-ai/dist/types.d.ts` 的 `KnownApi`：

| `api` | 传输 |
|---|---|
| `openai-completions` | `POST {baseUrl}/chat/completions`，SSE `data:` chunk |
| `openai-responses` / `azure-openai-responses` / `openai-codex-responses` | Responses API，命名 SSE 事件 |
| `anthropic-messages` | `POST {baseUrl}/messages`，Anthropic SSE 事件 |
| `google-generative-ai` / `google-vertex` | Google 协议 |
| `mistral-conversations` | Mistral 协议 |
| `bedrock-converse-stream` | Bedrock Converse |
| `pi-messages` | pi 自有的消息协议 |

`models` 的每一项按 `ProviderChatModelConfig` 校验。最少要给 `id`、`name`、`input`、`cost`（四个价格字段）、`reasoning`、`contextWindow`、`maxTokens`。`api` / `baseUrl` 可以按模型覆盖。没有 `models` 时只是给内置 provider 换端点，模型表沿用内置的——不要为了改 `baseUrl` 复制一份内置模型表。

## 写法二：原生 Provider

```ts
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { createProvider, envApiKeyAuth, type Model } from "@earendil-works/pi-ai";
import { openAICompletionsApi } from "@earendil-works/pi-ai/api/openai-completions.lazy";

declare const modelRuntime: ModelRuntime;

const baseUrl = "https://api.acme.example/v1";
const models: Model<"openai-completions">[] = [
  {
    id: "acme-native-chat",
    name: "Acme Native Chat",
    api: "openai-completions",
    provider: "acme-native",
    baseUrl,
    input: ["text"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    reasoning: false,
    contextWindow: 128000,
    maxTokens: 8192,
  },
];

const provider = createProvider({
  id: "acme-native",
  name: "Acme Native",
  baseUrl,
  auth: { apiKey: envApiKeyAuth("Acme API key", ["ACME_API_KEY"]) },
  models,
  api: openAICompletionsApi(),
});

modelRuntime.registerNativeProvider(provider);
// Registration refreshes availability asynchronously.
await modelRuntime.refresh({ allowNetwork: false });
```

`openAICompletionsApi` 有两条可用的导入路径，表现不同：

- `@earendil-works/pi-ai/api/openai-completions.lazy`（上面的写法）：导出同名工厂，返回 `ProviderStreams`；第一次 `stream` 调用时才动态 `import()` 真正实现（`pi-ai/dist/api/openai-completions.lazy.js`）。这个模块没有弃用标记，也不注册任何全局 API（据源码 `pi-ai/dist/api/openai-completions.lazy.d.ts` 与 `.js`）。
- `@earendil-works/pi-ai/compat`：临时兼容入口，把这个工厂连同旧的全局 `pi-ai` API（`stream` / `complete` / `getModel` 等）一起重导出；`compat.d.ts` 头部写明它会随 coding-agent 的 ModelManager 迁移删除（`pi-ai/dist/compat.d.ts:1-10`）。导入 `compat` 还会在模块加载期构造全部内置 API 并调用 `registerBuiltInApiProviders()`（`pi-ai/dist/compat.js:109-140`）。

两者返回的 `ProviderStreams` 形状相同（`compat.d.ts` 直接 `export * from "./api/openai-completions.lazy.ts"`），都能交给 `createProvider({ api })`；区别是待删除的兼容入口 vs 当前的 `.lazy` 子路径，以及加载期是否带上旧全局 API 和内置注册。新代码选 `.lazy`；升级前按包内迁移说明改写。测试 `a native Provider built with createProvider and the built-in completions adapter works` 与 `a native Provider built with the lazy openai-completions API factory streams from a local gateway` 分别走这两条路径。

和写法一的关键差异：原生 `models` 是**完整的 `Model` 记录**，`provider`、`api`、`baseUrl` 不会替你补；少一个，`stream` 时分发不到 API 实现。`auth` 至少要有一项；`envApiKeyAuth` 让“有没有凭据”由环境变量决定。

`Provider` 的公开面（`pi-ai/dist/models.d.ts`）：`id`、`name`、`baseUrl?`、`headers?`、`auth`、`getModels()`、`getAllModels?()`、`refreshModels?()`、`filterModels?()`、`filterAllModels?()`、`stream()`、`streamSimple()`、`fetchDeferred?()`、`cancelDeferred?()`、`generateImages?()`、`classify?()`。`stream` 与 `streamSimple` 是必填。

## 写法三：自定义协议

只有现有 API 实现都表达不了时才自己写流。`streamSimple(model, context, options)` 的 `context` 是 **`TranscriptContext`**，不是 `Context`：系统提示词和工具声明都在 transcript 的 system 消息里。

```ts
import { getCurrentSystemPrompt, getCurrentTools, type TranscriptContext } from "@earendil-works/pi-ai";

declare const context: TranscriptContext;
const systemPrompt = getCurrentSystemPrompt(context.messages);
const tools = getCurrentTools(context.messages);
```

把这两个结果发给你的传输，并返回 `AssistantMessageEventStream`。必须遵守 `pi-ai/dist/types.d.ts` 里的流契约：先 `start`，再增量（text / thinking / toolcall），最后恰好一个 `done` 或 `error`；工具参数在 `toolcall_end` 时必须是合法 JSON；`usage` 与 `stopReason` 要真实。能委托就委托：`anthropicMessagesApi().streamSimple(...)` / `openAICompletionsApi().streamSimple(...)`，把 baseUrl、headers、apiKey 换掉即可（官方 `examples/extensions/custom-provider-gitlab-duo` 就是这么做的）。

## 关键规则

- **注册要发生在建会话之前**。扩展工厂在加载期执行，异步工厂会被 `await`；用 `createAgentSession` 时先 `registerProvider` 再选模型。原因：选模和 `getAvailable()` 读的是注册后的目录。
- **重复注册按字段合并**：新值覆盖旧值，`undefined` 保留旧值。`unregisterProvider` 删除该 provider 并恢复被覆盖的内置 provider。
- **`apiKey` 支持 `$NAME` / `${NAME}` / `!command`**；`headers` 的值同样解析。命令型值在需要时执行，空输出或非零退出等于没配置。
- **`authHeader: true`** 让兼容层额外发 `Authorization: Bearer <key>`；OpenAI 适配器本身也会从 `apiKey` 生成 Bearer。网关要自定义头时用 `headers`，不要两头都配。
- **目录里有模型 ≠ 有凭据**。`getModel()` 是同步查目录；`getAvailable()` 才按凭据过滤。本地无鉴权服务也要给一个哑 key，否则服务端模型不可选。
- **`allowModelNetwork` 只控制目录刷新**，不控制模型请求。默认 `false`；模型请求永远发给你配的 `baseUrl`。
- **模型错误不抛异常**。端点不通、4xx/5xx、鉴权失败都会变成一条 `stopReason: "error"` 的 assistant 消息，`prompt()` 照常 resolve（测试 `an unreachable gateway produces an error assistant message instead of throwing`、`error bodies become stopReason error, and only recognized overflow wording is detected`、`HTTP 401 and 500 responses become error assistant messages without rejecting prompt()`）。

## 踩坑

| 症状 | 根因 | 解法 |
|---|---|---|
| `Provider acme: "baseUrl" is required when defining custom models.` | 给了 `models` 但 provider 和模型都没有 `baseUrl` | 在 provider 或每个模型上给 `baseUrl`：provider 级见测试 `tool calls streamed as chat-completions deltas execute over a compatible gateway`，模型级见 `a custom model's own baseUrl sends its requests to that gateway when the provider has none`，两处都没有时报错见 `registering custom models without a baseUrl throws at registration` |
| 以为不带 `name` 会报错，或者反过来把报错归因于缺 `name` | `name` 是可选字段，缺省回落到 providerId（据 `dist/core/provider-composer.js` 的 `composeModelProvider`）；带 `models` 时必需的是 `baseUrl` | 需要显示名就传 `name`，否则不用管；报错时先看 `baseUrl`（测试 `registerProvider() does not require name: baseUrl, api and models are enough`、`registering custom models without a baseUrl throws at registration`） |
| `No API key found for "acme"` | `$ACME_API_KEY` 没设，或 `!command` 输出为空 | 设环境变量；或先 `setRuntimeApiKey`；再 `hasConfiguredAuth` 确认 |
| `Provider acme-native has no API implementation for "undefined"` | 原生 `Model` 缺 `api` / `provider` / `baseUrl` | 补齐三个字段；不要 `as any` 绕过 |
| `Stream ended without finish_reason` | 网关最后一个 chunk 没有 `finish_reason` | 让网关补；或模型 `compat: { supportsFinishReason: false }`（测试 `a gateway that omits finish_reason errors unless compat.supportsFinishReason is false`） |
| 工具调用不执行 | 流里没有 `tool_calls` 增量，或工具名对不上 | 按 Chat Completions 的 delta 形状发；见 [H07](H07-enterprise-interface.md) |
| `context.systemPrompt` / `context.tools` 是 `undefined` | 自定义流拿到了 `TranscriptContext` | 用 `getCurrentSystemPrompt(context.messages)` / `getCurrentTools(...)` |
| `Generic type 'Model<TApi>' requires 1 type argument(s)` | `Model` 是泛型 | 写 `Model<Api>` 或具体 `Model<"openai-completions">` |
| 请求 404 或打到 `/v1/v1/...` | `baseUrl` 已含 `/v1`，适配器又拼了路径 | `baseUrl` 给到版本根，如 `https://host/v1`，不要再带端点名 |

## 相关

- 凭据来源、OAuth、`auth.json`：[B01](B01-auth-config.md)
- 企业网关逐项评估清单：[H07](H07-enterprise-interface.md)
- 模型目录字段全表：[sdk_doc/05](../sdk_doc/05-model-runtime.md) ｜ 包内 `docs/models-configuration.md`
- 用法示例：`examples/sdk/02-custom-model.ts` ｜ 原生 provider 示例：`examples/extensions/custom-provider-gitlab-duo/`