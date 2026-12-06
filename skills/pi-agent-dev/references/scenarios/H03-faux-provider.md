# H03 · 不花 token 做测试

> 适用 1.8.0 ｜ 何时读：想离线跑通会话、检查模型实际收到的提示词与工具、验证工具调用或中止行为，又不想调用真实模型 ｜ 核对来源：`pi-ai/dist/providers/faux.d.ts`、`pi-ai/dist/providers/faux.js`、`pi-ai/dist/utils/transcript.d.ts`、`pi-ai/dist/index.d.ts`、`dist/core/model-runtime.d.ts`、`validation/src/kit.ts`、`validation/src/18-scenario-h2.test.ts`、`validation/src/01-session.test.ts`、`validation/src/27-storage-compaction.test.ts`

## 目标与常见误区

`fauxProvider()` 不是一个只在 SDK 外面打桩的假函数，它是**真正的 `Provider`**：注册进 `ModelRuntime` 后，会话走与真实模型相同的选模、请求、流式事件、工具调用和错误路径。不同的只有网络与计费。

最容易带错的四个假设：

- **以为注册后立刻就能被自动选中**。注册 provider 会触发一次异步的可用性检查，`createAgentSession()` 的自动选模在它完成前读取快照，所以刚注册就创建会话会落到占位模型上；`await modelRuntime.refresh({ allowNetwork: false })` 之后再创建则可以自动选中（测试 `createAgentSession right after registering the faux provider cannot select it automatically`、`once the availability refresh has completed, automatic selection finds the faux model`）。测试总是显式传 `model: faux.getModel()`。
- **以为回复队列可以反复用**。每个模型请求消费一条回复——包括自动 / 手动压缩摘要与分支摘要这些内部请求；队列空了再请求，得到的是一条 `stopReason: "error"`、`errorMessage` 为 `No more faux responses queued` 的 assistant 消息，`prompt()` 照常 resolve（测试 `an exhausted faux queue yields a model error message instead of throwing`、`an auto-compaction summary consumes a response from the same faux queue as the conversation`、`a branch summary consumes a response from the same faux queue as the conversation`、`a manual compact() consumes responses from the same faux queue as the conversation`）。测试大量历史、小 `contextWindow` 或大工具结果时，先给压缩 / 分支摘要补足响应，或关掉自动压缩，否则原本排给对话的回复会被摘要请求拿走。
- **以为 faux 会校验 provider 协议**。它把脚本化的 assistant 消息直接送进流，不发 HTTP、不解析 SSE，也不在 wire 上校验工具参数 schema（本地 agent 循环仍会按工具定义校验参数）。兼容端点的问题只能靠本地 HTTP 服务测（见 [H02](H02-custom-provider.md)）。
- **以为 usage 是真实值**。faux 用字符数估算 token，`cost` 恒为 0（测试 `faux derives output tokens from the character count and reports zero cost`）。断言成本请用真实 provider 的录制回放或账单，不要用 faux。

现成的参考实现在 [kit.ts](../../validation/src/kit.ts)：它把临时 agentDir、faux、内存设置、关闭自动发现、创建会话与绑定扩展都封装好了。下面是可以独立运行的等价最小版。

## 最小可跑测试

```ts
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fauxAssistantMessage, fauxProvider, getCurrentSystemPrompt, getCurrentTools } from "@earendil-works/pi-ai";
import { createAgentSession, DefaultResourceLoader, ModelRuntime, SessionManager, SettingsManager } from "@earendil-works/pi-coding-agent";

test("a faux run records the request and answers", async () => {
  const agentDir = mkdtempSync(join(tmpdir(), "pi-faux-"));
  const modelRuntime = await ModelRuntime.create({ authPath: join(agentDir, "auth.json"), modelsPath: null });
  const faux = fauxProvider();
  modelRuntime.registerNativeProvider(faux.provider);

  const settingsManager = SettingsManager.inMemory({}, { projectTrusted: false });
  const resourceLoader = new DefaultResourceLoader({
    cwd: agentDir,
    agentDir,
    settingsManager,
    noExtensions: true,
    noSkills: true,
    noPromptTemplates: true,
    noThemes: true,
    noContextFiles: true,
  });
  await resourceLoader.reload();

  const { session } = await createAgentSession({
    cwd: agentDir,
    agentDir,
    modelRuntime,
    model: faux.getModel(),
    resourceLoader,
    tools: [],
    sessionManager: SessionManager.inMemory(agentDir),
    settingsManager,
  });
  await session.bindExtensions({ mode: "print" });

  const seen = { system: "", tools: [] as string[], roles: [] as string[] };
  faux.setResponses([
    (context) => {
      seen.system = getCurrentSystemPrompt(context.messages);
      seen.tools = getCurrentTools(context.messages).map((tool) => tool.name);
      seen.roles = context.messages.map((message) => message.role);
      return fauxAssistantMessage("ok");
    },
  ]);

  await session.prompt("hello");
  assert.equal(session.getLastAssistantText(), "ok");
  assert.ok(seen.system.length > 0);
  assert.deepEqual(seen.roles, ["system", "user"]);
  assert.deepEqual(seen.tools, []);
  // The minimal test has no extensions; keep the shutdown-before-dispose rule anyway.
  await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
  session.dispose();
});
```

`context.messages` 是 `TranscriptContext.messages`：首条系统消息已把提示词分节与工具声明折进去。`getCurrentSystemPrompt` 回放这些系统消息得到最终提示词，`getCurrentTools` 回放工具增删得到当次请求声明的工具（两者都从 `@earendil-works/pi-ai` 主入口导出）。

## 句柄与选项

`FauxProviderHandle` 的全部成员（`faux.d.ts`）：

| 成员 | 含义 |
|---|---|
| `provider: Provider` | 交给 `modelRuntime.registerNativeProvider(faux.provider)` |
| `api`、`models` | 本次注册的 API 标识与模型元组；`models[0]` 是默认模型 |
| `getModel()` | 返回第一个模型，即默认模型 |
| `getModel(id)` | 按 id 查，未知 id 返回 `undefined` |
| `state` | `{ callCount, deferredFetchCount, cancelledDeferred }`，请求计数与 deferred 记录 |
| `setResponses(steps)` | 替换整个回复队列 |
| `appendResponses(steps)` | 往队尾追加 |
| `getPendingResponseCount()` | 队列中剩余回复数 |

句柄上没有 `unregister`。要撤销注册用 `modelRuntime.unregisterProvider(faux.provider.id)`；同一个 provider id 再次 `registerNativeProvider` 会替换旧 provider（`dist/core/model-runtime.js`）。`faux.d.ts` 还导出 `createFauxCore`（把流函数挂到别的 `Models` 集合）与带 `unregister` 的 `FauxProviderRegistration`；用 `ModelRuntime` 时直接用 `fauxProvider` 的句柄即可。

`RegisterFauxProviderOptions`（全部字段）：

| 选项 | 默认 | 用途 |
|---|---|---|
| `provider` | `"faux"` | provider id。同一 runtime 上注册多个 faux 时必须各不相同，否则后者替换前者 |
| `api` | `faux:<时间戳>:<随机>` | API 标识；一般不用管，除非要断言 model 的 `api` |
| `models` | `[{ id: "faux-1", name: "Faux Model", reasoning: false, input: ["text","image"], contextWindow: 128000, maxTokens: 16384 }]` | 模型目录；`reasoning: true` 才能让 `thinkingLevel` 不被截成 `off` |
| `tokensPerSecond` | 未设 | 每块流式增量前的延迟。未设时用 `queueMicrotask` 立即推进 |
| `tokenSize` | `{ min: 3, max: 5 }` | 每次流式增量的 token 数，实际字符数为 token 数 × 4 |
| `deferred` | 未设 | `{ pendingFetches, pollAfterMs }`，只在测 `fetchDeferred` 这条 deferred-response 路径时用 |

`models` 条目还可以给 `name`、`inputLimits`、`cost`、`contextWindow`、`maxTokens`。`cost` 只影响 model 元数据，不影响 faux 回复里的 usage（那里恒为 0）。

## 回复步骤与内容辅助

`FauxResponseStep` 有两种：

- 一条 `AssistantMessage`：`fauxAssistantMessage(content, options?)`。
- 一个工厂：`(context, options, state, model) => AssistantMessage | Promise<AssistantMessage>`。每次模型请求调用一次，适合按请求内容分支、按 `state.callCount` 计数、或让两个会话各拿到自己的答案。

`fauxAssistantMessage` 的 `options`：`stopReason`（默认 `"stop"`）、`errorMessage`、`deferred`、`responseId`、`timestamp`。`content` 可以是字符串，也可以是内容块或数组。

```ts
import { fauxAssistantMessage, fauxText, fauxThinking, fauxToolCall, type FauxProviderHandle } from "@earendil-works/pi-ai";

declare const faux: FauxProviderHandle;

const call = fauxToolCall("demo", { text: "hi" }, { id: "call-1" });
// 一次工具调用需要两条回复：先给工具调用，工具结果回来后再给最终答复。
faux.setResponses([
  fauxAssistantMessage([fauxThinking("think first"), fauxText("calling demo"), call]),
  fauxAssistantMessage("done"),
]);
```

`fauxText` / `fauxThinking` / `fauxToolCall` 分别构造 `text`、`thinking`、`toolCall` 内容块；`fauxToolCall` 的第三个参数可固定 `id`，便于断言嵌套调用。上述内容块的形状由测试 `faux content helpers build the blocks the agent loop consumes` 固定。

**每发生一次 provider 请求就消费一条回复。** 一轮里模型调用一次工具后还会再请求一次，所以“工具调用 + 最终答复”至少要排两条。压缩摘要、分支摘要也是 provider 请求，同样从这个队列取响应。不要把两条回复当成一轮。

## 流式速度控制

```ts
import { fauxProvider } from "@earendil-works/pi-ai";

const faux = fauxProvider({
  provider: "faux-slow",
  api: "faux-slow-api",
  tokensPerSecond: 50,
  tokenSize: { min: 2, max: 4 },
});
```

`tokensPerSecond` 适合把一次运行保持在“正在流式”的状态，用来测中止、steer / followUp、并发事件桥。设得太低会让测试真的变慢；几十到几千之间按回复长度选。测试 `tokensPerSecond and tokenSize control how the reply is chunked into stream deltas`：设置 `tokenSize: { min: 1, max: 1 }` 时一条短回复会被拆成多个 `text_delta`，拼接后与原文一致。

## 关键规则

- **总是显式传 `model: faux.getModel()`**。刚注册 faux 就创建会话时，可用性快照里还没有它，不传模型会话会落在 `provider` / `id` 均为 `"unknown"` 的占位模型上，直到 `prompt()` 才抛 “No API key found”（测试 `faux availability is asynchronous: not configured right after registration, configured once a refresh has run`、`createAgentSession right after registering the faux provider cannot select it automatically`、`createAgentSession reports no fallback message for an explicit model, and the no-models message when nothing can be selected`）。
- **队列是 FIFO、属于该 provider，不是一个会话一份**。`faux.js` 的 `pendingResponses` 在 `createFauxCore` 闭包里，两个会话共用一个 provider 时按请求到达顺序被任意一方取走；自动 / 手动压缩摘要与分支摘要也从同一队列取响应（测试 `an auto-compaction summary consumes a response from the same faux queue as the conversation` 与 `a branch summary consumes a response from the same faux queue as the conversation` 固定了这一点）。多会话测试给每个会话各自的 faux provider（不同 `provider` / `api`），测试 `two AgentSessions share one ModelRuntime and keep separate histories` 确认两个并发会话互不串话。
- **回复可以写成函数而不是固定值**。函数能读到本次请求的完整 transcript，既做断言又做分支，比“按顺序摆 N 条回复”稳。
- **请求检查用 `getCurrentSystemPrompt` / `getCurrentTools`，不要读 `session.messages`**。后者包含工具结果、压缩边界等，且首条系统消息不是渲染后的提示词。
- **测试结束先派发 `session_shutdown` 再 `dispose()`**。`dispose()` 不派发它，依赖 shutdown 的扩展资源不会释放（测试 `dispose() does not emit session_shutdown; emitting it before dispose does`）。
- **不要把 faux 当协议兼容测试**。它绕过 HTTP、SSE、鉴权与 usage 计算；这些要用本地 `127.0.0.1` 服务加真实兼容协议测。

## faux 做不到的事

- 不校验 wire protocol：没有 HTTP、SSE 事件形状、请求头或工具 schema 的往返。
- 不计真实成本：`usage` 是字符数估算，`cost` 恒 0。
- 不模拟 provider 侧的截断、溢出、限流；要测重试与溢出压缩，需要脚本化 `stopReason: "error"` 或真实的本地端点。
- 不证明模型会遵守提示词；它只能证明你把什么发给了模型。

## 踩坑

| 症状 | 根因 | 解法 |
|---|---|---|
| `prompt()` 报 “No API key found for the selected model.” | 没传 `model`，而创建会话时 faux 的可用性检查还没完成 | 显式 `model: faux.getModel()`；创建后检查 `modelFallbackMessage` |
| 第二条 assistant 消息变成 `stopReason: "error"`，`errorMessage` 是 “No more faux responses queued” | 队列耗尽 | 用 `setResponses` / `appendResponses` 补足；工具调用后还要一条最终回复 |
| 排好的对话回复被摘要拿走，随后真正的对话请求报 “No more faux responses queued” | 压缩摘要 / 分支摘要和对话共用同一个 faux 队列 | 给摘要也排响应，或测试时关掉自动压缩、避免触发 `navigateTree` 的 summarize |
| 工具调用没有执行，模型直接“答复” | 只排了文本回复，或把工具调用写成了字符串 | 用 `fauxToolCall(name, args)` 构造内容块 |
| 两个并发会话拿到了对方的回答 | 共用了一个 faux provider 的先进先出队列 | 每个会话使用独立 provider，或让回复函数按 `context` 分支 |
| 测试卡住数秒才结束 | `tokensPerSecond` 太低且回复太长 | 提高速度；只为需要“运行中”的测试放慢 |
| `thinkingLevel` 始终是 `off` | 默认 faux 模型 `reasoning: false` | `models: [{ id: "faux-reasoning", reasoning: true }]` 后再选该模型 |
| 断言 usage 成本时报 0 | faux 的 usage 是估算，成本恒 0 | 不要在 faux 上断言真实成本 |

## 相关

- 可复用的离线测试工具：[kit.ts](../../validation/src/kit.ts) ｜ 本主题的验证测试在 18 号文件里，上表后三行各由其中一条固定：测试 `tokensPerSecond and tokenSize control how the reply is chunked into stream deltas`、`an exhausted faux queue yields a model error message instead of throwing`、`the faux provider reports zero cost even though it estimates token usage`
- 真实兼容端点的联调：[H02](H02-custom-provider.md) ｜ 流式事件桥接：[E06](E06-streaming-events.md)
- 最小会话与默认值：[A01](A01-minimal-startup.md) ｜ 选模与占位模型：[A02](A02-model-selection.md)