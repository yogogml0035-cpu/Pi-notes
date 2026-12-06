# A02 · 选模型与推理档位

> 适用 1.8.0 ｜ 何时读：要指定模型、换推理档位、运行中切换模型，或排查"为什么选了这个模型 / 为什么档位被降了" ｜ 核对来源：`dist/core/sdk.d.ts`、`dist/core/agent-session.d.ts`、`dist/core/settings-manager.d.ts`、`docs/models.md`、`docs/models-configuration.md`、`docs/virtual-models.md`、`examples/sdk/02-custom-model.ts`、`validation/src/01-session.test.ts`、`validation/src/10-scenario-a.test.ts`

## 目标与常见误区

最常见的三个错误假设：`Model` 可以裸写；`getModel` 可以像 0.x 那样从 `@earendil-works/pi-ai` 主入口导入；模型出现在目录里就等于能用。1.x 里前两个都不成立，第三个取决于**凭据**，不是目录。

这篇讲模型对象怎么拿到、自动选模按什么顺序、推理档位怎么被截断，以及选择如何写进会话并在恢复时生效。

## 传模型：先查目录，再查凭据

```ts
import {
  createAgentSession,
  DefaultResourceLoader,
  ModelRuntime,
  SessionManager,
  SettingsManager,
} from "@earendil-works/pi-coding-agent";
import type { Api, Model } from "@earendil-works/pi-ai";

const cwd = "/srv/work";
const agentDir = "/srv/agent";
const modelRuntime = await ModelRuntime.create({
  authPath: `${agentDir}/auth.json`,
  modelsPath: `${agentDir}/models.json`,
});

function pickModel(provider: string, id: string): Model<Api> {
  const model = modelRuntime.getModel(provider, id);
  if (!model) throw new Error(`model ${provider}/${id} is not in the catalog`);
  if (!modelRuntime.hasConfiguredAuth(model.provider)) throw new Error(`no credential for ${model.provider}`);
  return model;
}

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

const { session, modelFallbackMessage } = await createAgentSession({
  cwd,
  agentDir,
  modelRuntime,
  model: pickModel("anthropic", "claude-sonnet-4-6"),
  resourceLoader,
  sessionManager: SessionManager.inMemory(cwd),
  settingsManager,
  thinkingLevel: "medium",
});

if (modelFallbackMessage) console.warn(modelFallbackMessage);
```

`model` 只接受 `Model<Api>` 对象，不接受 `"provider/id"` 字符串。`Model<TApi extends Api>` 是泛型，函数签名、数组元素、变量声明里都必须写 `Model<Api>`（或更窄的具体 API 类型）；裸写 `Model` 报 TS2314。`AnyModel` 是 `Model | ImageModel | ClassifierModel`，只有确实要同时容纳图像与分类模型时才用它。

## 自动选模的顺序

不传 `model` 时，`createAgentSession()` 依次尝试：

| 顺序 | 来源 | 生效条件 |
|---|---|---|
| 1 | `options.model` | 总是最高优先；显式传入会跳过会话模型恢复 |
| 2 | 会话里最近一次 `model_change` | 会话已有消息、模型仍在目录中、provider 有凭据；否则写 `modelFallbackMessage` |
| 3 | 设置里的 `defaultProvider` + `defaultModel` | 模型存在且 provider 有凭据 |
| 4 | 第一个可用模型 | `getAvailableSnapshot()` 非空；优先各 provider 的已知默认模型，否则取第一个 |
| 5 | 无 | 不报错。会话跑在 `provider`/`id` 都是 `"unknown"` 的占位模型上，返回 `modelFallbackMessage` |

`scopedModels` **不参与**初始选模：`createAgentSession()` 调用 `findInitialModel()` 时把 `scopedModels` 硬编码为空数组，你传入的集合只用于后续 `cycleModel()` 的轮换（测试 `scopedModels does not decide the initial model: createAgentSession picks the first available model instead`）。

第 5 种情况只有到 `prompt()` 才抛 "No API key found for the selected model."。**不要用 `session.model` 是否为空判断选模成功**，它从不为空；检查 `modelFallbackMessage` 或 `session.model?.provider === "unknown"`（测试 `without any usable model the session still starts on an 'unknown' placeholder and prompt() rejects`）。

"可用"看的是**可用性快照**，不只是凭据：`getModels(provider)` 列目录里的全部模型；`getAvailable()` 只列 provider 已配置凭据的模型，而"是否已配置"在 provider 创建或注册之后由后台检查**异步**更新。测试用的 faux provider 就是这样：注册后立刻创建会话，自动选模读到的快照里还没有它，于是落到占位模型；`await modelRuntime.refresh({ allowNetwork: false })` 之后再创建就能自动选到（测试 `faux availability is asynchronous: not configured right after registration, configured once a refresh has run`、`once the availability refresh has completed, automatic selection finds the faux model`）。所以测试总是显式传 `model`。

## 推理档位

档位共七级：`off / minimal / low / medium / high / xhigh / max`。初值顺序：

1. `thinkingLevel` 参数；
2. 恢复的会话里的 `thinking_level_change`（同样要求会话已有消息）；
3. 该模型的设置覆盖 `setModelThinkingLevel(provider, id, level)`；
4. 全局 `defaultThinkingLevel`；
5. `"medium"`。

得到候选值后按模型能力截断：不支持 reasoning 的模型只有 `off`；支持 reasoning 的模型从 `off` 到 `high` 默认都有，`xhigh` 与 `max` 只有模型的 `thinkingLevelMap` 把它们映射成字符串时才出现；映射为 `null` 的档位被隐藏。请求一个不存在的档位不会报错，会向上找最近的可用档位，找不到再向下（测试 `A02: available thinking levels hide levels mapped to null, and an unsupported level clamps`）。

```ts
import type { AgentSession } from "@earendil-works/pi-coding-agent";
import type { Api, Model } from "@earendil-works/pi-ai";

declare const session: AgentSession;
declare const nextModel: Model<Api>;

await session.setModel(nextModel); // async：先校验凭据，失败抛 "No API key for provider/id"
session.setThinkingLevel("high"); // sync：截断后写入，档位真变了才记录
console.log(session.getAvailableThinkingLevels());
console.log(session.supportsThinking(), session.thinkingLevel);
```

运行时可用的模型相关方法：

| 方法 | 作用 |
|---|---|
| `await session.setModel(model, { persist? })` | 校验凭据、写 `model_change`、按新模型重算档位；`persist: true` 才改全局默认 |
| `session.setThinkingLevel(level, { persist? })` | 截断并写入；`thinking_level_changed` 只在实际变化时发出 |
| `await session.cycleModel("forward" \| "backward")` | 有 `scopedModels` 时在其间循环，否则在可用模型快照间循环 |
| `session.cycleThinkingLevel()` | 在当前模型支持的档位间循环；不支持 reasoning 时返回 `undefined` |
| `session.getAvailableThinkingLevels()` / `supportsThinking()` | 查询当前模型的能力 |
| `session.routedModel` | 虚拟模型选中时，返回最近一次响应实际使用的物理模型与档位 |

`setModel()` 之后档位会按新模型重新解析：优先该模型的设置覆盖，其次全局默认，最后沿用当前档位，然后截断。所以从 reasoning 模型切到普通模型会看到 `thinkingLevel` 变成 `off`。

## 选择如何持久化

会话把选择写成条目，而不是依赖内存：

- 新会话创建时写一条 `model_change`（有模型时）和一条 `thinking_level_change`；
- `setModel()` 总写 `model_change`；`setThinkingLevel()` 只在实际变化时写 `thinking_level_change`；
- 恢复时从当前分支最近的 `model_change` / `thinking_level_change` 读取；
- assistant 消息记录**实际回答的物理模型**；虚拟模型的选中项只存在于 `model_change`。

```ts
import type { SessionManager } from "@earendil-works/pi-coding-agent";

declare const sessionManager: SessionManager;

for (const entry of sessionManager.getEntries()) {
  if (entry.type === "model_change") console.log("model", entry.provider, entry.modelId);
  if (entry.type === "thinking_level_change") console.log("thinking", entry.thinkingLevel);
}
```

恢复模型与档位有一个容易忽略的前提：**会话必须已经有一条消息**。"有 `model_change` 条目"不等于"这是已有会话"；没有消息的新会话再次创建时会重新走自动选模，而不是恢复上次的选择（测试 `A02: an explicit model beats the model saved in the session; without one the saved model is restored`）。

## 虚拟模型

一个可选模型在每次请求时挑一个物理模型，用 `modelRuntime.registerVirtualModel({ provider, id, route })` 或扩展里的 `pi.registerVirtualModel()` 注册。它出现在 `/model`、scoped models 和 `model_change` 里，但 provider 只会收到物理模型。够用就走 `docs/virtual-models.md`，不要在宿主里自己写一层"伪 provider"。

## 关键规则

- **显式传 `model` 是服务端默认做法**。自动选模面向本机单用户，依赖 `~/.pi` 里的凭据和默认设置；多租户下它可能选到别的租户的默认模型。
- **模型目录和凭据是两件事**。`getModel()` 查目录，`hasConfiguredAuth()` / `getAvailable()` 查凭据，`setModel()` 用后者做校验。
- **档位是"请求值"不是"保证值"**。模型能力决定最终值，检查 `session.thinkingLevel` 而不是假设 `setThinkingLevel("max")` 一定得到 `max`。
- **切换模型会重算档位**。需要固定档位时在 `setModel()` 之后立刻 `setThinkingLevel()`，或给该模型写设置覆盖。
- **`persist` 默认 false**。运行时切换只影响当前会话；不传 `persist` 不会改宿主配置。

## 踩坑

| 症状 | 根因 | 解法 |
|---|---|---|
| TS2314 `Generic type 'Model<TApi>' requires 1 type argument(s)` | `Model` 在 1.x 是泛型 | 写 `Model<Api>`；要图像/分类模型时用 `AnyModel` |
| `Module '"@earendil-works/pi-ai"' has no exported member 'getModel'` | 主入口不再导出它 | 用 `modelRuntime.getModel(provider, id)`；`/compat` 入口的同名导出已弃用 |
| 目录里有模型，`prompt()` 却报没有 API key | 目录 ≠ 凭据；该 provider 没有可解析的 key | 显式给凭据或用 `setRuntimeApiKey()`，见 [B01](B01-auth-config.md) |
| 没传模型时跑在 `unknown/unknown` 上 | 没有任何"目录中有且配了凭据"的模型 | 总是显式传 `model`；检查 `modelFallbackMessage` |
| `setThinkingLevel("xhigh")` 后读到 `high` | 模型没有把 `xhigh` 映射成字符串 | 在模型定义里写 `thinkingLevelMap: { xhigh: "xhigh" }`，或接受截断 |
| 切换模型后档位从 `high` 变成 `off` | 新模型不支持 reasoning | 切回支持 reasoning 的模型，或把档位视为模型能力的一部分 |
| 恢复会话后模型是"第一个可用"而不是上次的 | 会话没有消息，恢复分支没有执行 | 先产生一条用户消息再持久化；或由宿主保存选择并显式传入 |
| `session.setModel()` 的 rejection 被忽略，旧模型还在用 | 它是 async 且先校验凭据 | `await` 并 `try/catch`；失败时不要继续提示词 |

## 相关

- 凭据来源与轮换：[B01](B01-auth-config.md) ｜ 可用模型列表与选择器：[B03](B03-available-models.md)
- 模型运行时全表：[sdk_doc/05](../sdk_doc/05-model-runtime.md)
- 系统提示词里与模型无关的默认人设：[A03](A03-system-prompt.md)