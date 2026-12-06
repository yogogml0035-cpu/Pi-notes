# H07 · 评估企业内网模型接口能否接入

> 适用 1.8.0 ｜ 何时读：公司有一个内网模型网关（多半声称“OpenAI 兼容”），要判断 pi 能不能接、要满足什么 ｜ 核对来源：`pi-ai/dist/api/openai-completions.d.ts`、`pi-ai/dist/api/openai-responses-shared.js`、`pi-ai/dist/api/anthropic-messages.d.ts`、`pi-ai/dist/utils/overflow.js`、`packages/ai/src/api/`、`docs/providers.md`、`docs/environment-variables.md`、`validation/src/17-scenario-h1.test.ts`

## 目标与常见误区

这不是 API 教学，是一张**从 pi 兼容层实现反推出来的评估清单**。每条都指到源码里的依据，并给出可复现的验证方式。

最常见的错误：把“OpenAI 兼容”当成布尔值。兼容层只认它实现的具体字段；一个网关能回 `/chat/completions`，不代表 `finish_reason`、`usage`、工具调用增量、错误文案都合契约。另一个错误：以为核心会走非流式请求。基线版本的聊天请求**只有流式**：`completeSimple` 也是 `streamSimple` 的包装（`pi-ai/dist/compat.js`），摘要与压缩都走 SSE。

## 最低兼容面

按 `api` 分三张皮。只接 OpenAI Chat Completions 时看第一列即可。

| 检查项 | `openai-completions` | `openai-responses` | `anthropic-messages` |
|---|---|---|---|
| 端点 | `POST {baseUrl}/chat/completions` | `POST {baseUrl}/responses` | `POST {baseUrl}/messages` |
| 流 | SSE，每行 `data: {...}`，以 `data: [DONE]` 收尾 | SSE，`event:` 命名事件 + `data:` | SSE，`event:` 命名事件 + `data:` |
| 文本增量 | `choices[0].delta.content` | `response.output_text.delta` | `content_block_delta` / `text_delta` |
| 思考增量 | `delta.reasoning_content`（按 `thinkingFormat`） | `response.reasoning_summary_text.delta` | `thinking_delta` |
| 工具调用 | `delta.tool_calls[]`：`index` / `id` / `function.name` / `function.arguments` 片段 | `response.output_item.added` + `function_call_arguments.delta` / `.done` | `content_block_start`（`tool_use`）+ `input_json_delta` |
| 用量 | 末 chunk `usage`（`prompt_tokens` / `completion_tokens` / `total_tokens`），或 `choice.usage` 兜底 | `response.completed` 的 `response.usage` | `message_delta` 的 `usage` |
| 结束原因 | `finish_reason`：`stop` / `end` → `stop`，`length` → `length`，`tool_calls` / `function_call` → `toolUse` | `response.completed` / `incomplete` | `stop_reason`：`end_turn` / `max_tokens` / `tool_use` |
| 错误 | HTTP 非 2xx，JSON body 的 message 进入 `errorMessage` | 同左 | 同左 |

依据：`pi-ai/dist/api/openai-completions.js`（`buildParams`、`mapStopReason`、流循环）、`openai-responses-shared.js`（`processResponsesStream` 的事件分支）、`anthropic-messages.js`（`message_start` / `content_block_*` / `message_delta` 分支）。

## 请求侧契约

响应侧合规，不代表请求能过网关：pi 默认会发一些老网关不认识的字段。下表的“依据”只写到字段级，标“未实测”的行没有对应的离线测试。

| 字段 | 何时发出 | 开关 / 改名 | 依据 |
|---|---|---|---|
| `model` | 每次请求，值是 `model.id` | 无；不要在 pi 里做别名替换 | 测试 `a default openai-completions request sends max_completion_tokens, store, stream_options and stream, and compat switches rename or drop them` |
| `messages` | 每次请求 | 工具历史形状受下面几行的 compat 控制 | 测试 `compat tool-history switches add the tool result name, non-null assistant content, an assistant bridge and empty tools` |
| `stream` | 固定 `true` | 无；聊天没有非流式请求路径 | 测试 `a default openai-completions request sends max_completion_tokens, store, stream_options and stream, and compat switches rename or drop them` |
| `stream_options: { include_usage: true }` | 默认发送 | `compat.supportsUsageInStreaming: false` 时不发；网关若自己发末 chunk usage，pi 仍会记账 | 测试 `a default openai-completions request sends max_completion_tokens, store, stream_options and stream, and compat switches rename or drop them` |
| `max_completion_tokens` | 请求带 `maxTokens` 时；simple 请求默认取 `model.maxTokens` 并按上下文夹紧 | `compat.maxTokensField: "max_tokens"` 改名；部分 provider/baseUrl 会被自动检测成 `max_tokens` | 测试 `a default openai-completions request sends max_completion_tokens, store, stream_options and stream, and compat switches rename or drop them`；默认值来源 `pi-ai/dist/api/simple-options.js:36` |
| `store: false` | 解析后的 `supportsStore` 为 `true` 时发送。默认就是 `true`；provider 或 `baseUrl` 命中 pi 认定的一批网关（如 xAI、DeepSeek、Moonshot、Together、Chutes、NVIDIA、Cerebras、Cloudflare AI Gateway）时自动变成 `false` | `compat.supportsStore: false` 时不发 | 测试 `a default openai-completions request sends max_completion_tokens, store, stream_options and stream, and compat switches rename or drop them`；自动检测见 `pi-ai/dist/api/openai-completions.js:1208-1236` |
| `tools` / `tool_choice` | 上下文里有工具时发 `tools`；调用方给 `toolChoice` 时发 `tool_choice` | `compat.requiresToolsWithToolHistory: true` 在有工具历史但当前无工具时补 `tools: []` | 测试 `tool calls streamed as chat-completions deltas execute over a compatible gateway`、`compat tool-history switches add the tool result name, non-null assistant content, an assistant bridge and empty tools`；`tool_choice` 见 `pi-ai/dist/api/openai-completions.js:555-560` |
| 工具历史形状 | 多轮工具调用 / 工具结果 | `requiresToolResultName`、`requiresAssistantAfterToolResult`、`requiresNonNullAssistantContent`、`requiresToolsWithToolHistory`；思考回放还有 `requiresThinkingAsText`、`requiresReasoningContentOnAssistantMessages` | 测试 `compat tool-history switches add the tool result name, non-null assistant content, an assistant bridge and empty tools`；字段表见 `pi-ai/dist/providers/compat-schema.d.ts:65-77` |
| `temperature` / `samplingParams` | 调用方设置时 | `samplingParams` 原样并入请求体，并覆盖同名的具名字段 | 据源码 `pi-ai/dist/api/openai-completions.js:543-545,687-690`，未实测 |
| `reasoning_effort` / `thinking` / `enable_thinking` / `chat_template_kwargs` / `reasoning` | 模型声明 `reasoning` 且有思考级别/`compat.thinkingFormat` 时；部分格式在关闭思考时也会发 `disabled` 值 | `compat.thinkingFormat`、`compat.supportsReasoningEffort`、`compat.thinkingTokenBudgetField` | 据源码 `pi-ai/dist/api/openai-completions.js:563-668`，未实测 |
| `prompt_cache_key` / `prompt_cache_retention` | `cacheRetention` 非 `none` 且命中 OpenAI 域名或长期缓存支持时 | `cacheRetention`、`compat.promptCacheKeyMode`、`compat.supportsLongCacheRetention` | 据源码 `pi-ai/dist/api/openai-completions.js:519-525`，未实测 |

## 逐项评估清单

1. **流式 SSE 是硬需求**。聊天没有非流式路径；`completeSimple` 仍调用 `streamSimple`。验证：本地 HTTP 服务回一段 SSE，`modelRuntime.completeSimple(model, context)` 应拿到 `stop` 与文本（`summarization's completeSimple still calls the streaming endpoint`）。
2. **`finish_reason` 必须出现在最后一个 chunk**。默认 `supportsFinishReason: true`；流结束时没有它，pi 抛 `Stream ended without finish_reason`，变成 `stopReason: "error"`。网关不给就设 `compat: { supportsFinishReason: false }`，pi 在流结束时推断 `stop` / `toolUse`。验证：`a gateway that omits finish_reason errors unless compat.supportsFinishReason is false`。
3. **工具调用必须按增量发**。Chat Completions 用 `delta.tool_calls[]`，参数是 JSON 字符串片段；`toolcall_end` 时必须能拼成合法 JSON。`finish_reason` 为 `tool_calls` 时映射成 `toolUse`；pi 是否执行工具看消息里有没有 toolCall 块，不看 `finish_reason`。验证：`tool calls streamed as chat-completions deltas execute over a compatible gateway`。
4. **`usage` 要真实**。缺用量时成本记 0、上下文计量失真。Chat Completions 需要 `stream_options: { include_usage: true }`（pi 默认发）；不支持的网关设 `compat.supportsUsageInStreaming: false`，但这样只是在“网关自己会在末 chunk 提供 usage”时才能拿到成本——pi 不再请求 usage，能拿到的前提是网关主动发。验证：注册的测试断言 `last.usage.totalTokens` 与 `output`（测试 `a provider registered with api openai-completions streams from a local gateway`）；关闭 `stream_options` 后仍从网关自己的末 chunk 记账（测试 `a default openai-completions request sends max_completion_tokens, store, stream_options and stream, and compat switches rename or drop them`）。
5. **错误体要可读，溢出文案要匹配**。非 2xx 不抛异常，变成 `stopReason: "error"` + `errorMessage`。上下文溢出只有匹配 `pi-ai/dist/utils/overflow.js` 里的模式才会触发压缩重试（如 “exceeds the context window”）；网关自创文案（“input too big”）不会被识别。验证：`error bodies become stopReason error, and only recognized overflow wording is detected`。不能改网关时，在扩展的 `message_end` 里把自定义文案归一成 pi 的模式（`docs/custom-provider.md`）。
6. **鉴权**。`apiKey` 支持字面量、`$NAME` / `${NAME}`、`!command`；`headers` 的值同样解析；`authHeader: true` 额外发 `Authorization: Bearer`。验证：`a provider registered with api openai-completions streams from a local gateway` 断言 `Bearer test-key` 与自定义租户头。
7. **网络边界**。`allowModelNetwork` 默认 `false`，只控制 pi.dev 目录刷新，不控制模型请求；`PI_OFFLINE` 关闭启动期联网。SDK 嵌入**不会**自动安装 CLI 的代理 dispatcher：`configureHttpDispatcher()` 只在 CLI / RPC 入口（`main.js`、`rpc-entry`、`cli/setup.js`、interactive-mode）调用（`dist/core/http-dispatcher.js`），所以 `HTTP_PROXY` / `HTTPS_PROXY` 对 SDK 里的 OpenAI 适配器不自动生效。需要代理时自己用 `undici` 装 `EnvHttpProxyAgent`，或走自定义 provider 的 `fetch`。自签名证书没有 pi 级选项，走 Node 运行时信任（如 `NODE_EXTRA_CA_CERTS`）。
8. **超时与两条重试链**。`httpIdleTimeoutMs` 默认 300000（`dist/core/http-dispatcher.js`）；网关若长时间不吐 chunk，会先撞空闲超时。重试要分两层看：
   - **provider / 流层面**：`retry.provider.maxRetries` 未设置时请求层按 0 次处理（测试 `getProviderRetrySettings() leaves provider maxRetries unset; the zero-retry default is applied by the request layer`）；`retry.provider.maxRetryDelayMs` 默认 60000。触发条件是请求层抛出可重试的 provider 错误：无 status、408/409/429/5xx，或 `x-should-retry: true`（据源码 `pi-ai/dist/utils/provider-retry.js:9-22,78-79`）。可观测信号是网关侧收到重复的同形请求，agent 事件里没有 `auto_retry_*`（测试 `provider-level retry resends the HTTP request without agent auto_retry events`）。
   - **agent 层面**：`retry.enabled` 默认 `true`，`retry.maxRetries` 默认 3、`baseDelayMs` 默认 2000（`dist/core/settings-defaults.js:17-24`；测试 `agent retry defaults to three attempts while provider retries are unset and default to zero`）。触发条件是整轮结束后最后一条 assistant 消息 `stopReason: "error"`，且错误文案匹配可重试模式（overloaded / rate limit / 429 / 5xx 等；`pi-ai/dist/utils/retry.js:261-267`）；上下文溢出走压缩，不进入这条链（`dist/core/agent-session.js:3183-3187`）。可观测信号是 `auto_retry_start`（`attempt` / `maxAttempts` / `delayMs` / `errorMessage`）与 `auto_retry_end`（`success` / `finalError`），`agent_end` 还带 `willRetry`（`dist/core/agent-session.js:829`）；`session.setAutoRetryEnabled(false)` 写的是 `settings.retry.enabled`（`dist/core/agent-session.js:3280-3288`）。测试 `agent-level auto retry emits auto_retry_start and auto_retry_end after a retryable error`。
   验证：把 `httpIdleTimeoutMs` 调小，观察 `stopReason: "error"`。
9. **目录元数据**。模型要有 `contextWindow`、`maxTokens`、`cost`、`reasoning`、`input`；否则压缩阈值与成本计算失真。目录声明见 [H02](H02-custom-provider.md)。
10. **遥测**。`pi-telemetry` 只有契约与内存适配器，**没有 exporter**；pi-ai 只有在调用方传入 `telemetry?: TelemetrySpan` 时才记录，而 coding-agent 的 SDK 路径从不传。所以 SDK 嵌入默认没有遥测外发。验证：读 `pi-telemetry/README.md` 与 `dist/core/sdk.js`（无 telemetry 引用）。
11. **模型名照传**。请求里的 `model` 就是 `model.id`；网关若按部署名路由，自己在网关侧映射。pi 不做别名替换。

## 验证脚本清单

| 项 | 方式 | 通过标准 |
|---|---|---|
| SSE 最小面 | 本地 HTTP 服务 + `registerProvider`（测试 `a provider registered with api openai-completions streams from a local gateway`） | 文本到达，`stream: true`，路径 `/v1/chat/completions` |
| 工具调用 | 同上，回 `tool_calls` 增量（测试 `tool calls streamed as chat-completions deltas execute over a compatible gateway`） | 工具执行，第二轮请求含 `role: "tool"` |
| `finish_reason` | 回不带 `finish_reason` 的流（测试 `a gateway that omits finish_reason errors unless compat.supportsFinishReason is false`） | 默认报错；`compat.supportsFinishReason: false` 后为 `stop` |
| 错误与溢出 | 回 400 + 文案（测试 `error bodies become stopReason error, and only recognized overflow wording is detected`） | `isContextOverflow` 对已知文案为真、自定义文案为假 |
| 摘要流式 | `modelRuntime.completeSimple`（测试 `summarization's completeSimple still calls the streaming endpoint`） | 请求体 `stream: true`，摘要文本返回 |
| 代理 / CA | 手工：网关只在代理后可达时，起代理 + 会话 | 需自装 dispatcher 或自定义 `fetch`；本 skill 离线测试不覆盖 |
| 目录联网 | `ModelRuntime.create({ allowModelNetwork: false })` + 抓包 | 无 pi.dev 请求，模型仍可请求 |
| 遥测 | 读源码/网络抓包 | 无 exporter、无外发 |

## 判定代码

```ts
import { isContextOverflow } from "@earendil-works/pi-ai";
import type { AgentSession } from "@earendil-works/pi-coding-agent";

declare const session: AgentSession;

const last = session.messages.findLast((message) => message.role === "assistant");
if (last?.role === "assistant" && last.stopReason === "error") {
  if (isContextOverflow(last)) {
    // 已知溢出文案：pi 会压缩重试
  } else {
    // 网关自创文案：不会触发压缩；在 message_end 里归一化
  }
}
```

## 关键规则

- **网关的“兼容”要用请求体与事件形状证明，不用产品名证明**。原因：适配器逐字段解析，缺一个就降级或报错。
- **`finish_reason`、`usage`、`tool_calls` 是三条硬契约**。缺第一条报错，缺第二条成本失真，缺第三条工具永远不会被调用。
- **错误不抛异常**。调用方要读最后一条 assistant 消息的 `stopReason`，而不是 `try/catch`；溢出恢复还可能把它从投影上下文移走，原始消息在 `SessionManager` 条目里。
- **代理与证书是宿主运行时责任**。SDK 不装 CLI 的 dispatcher；`HTTP_PROXY` 不自动生效。
- **遥测默认不外发**。`pi-telemetry` 是契约库，不是上报器。

## 踩坑

| 症状 | 根因 | 解法 |
|---|---|---|
| `Stream ended without finish_reason` | 最后一个 chunk 没有 `finish_reason` | 网关补；或 `compat.supportsFinishReason: false` |
| `400 unknown field: max_completion_tokens` | 默认发 `max_completion_tokens`，老网关只认 `max_tokens` | `compat: { maxTokensField: "max_tokens" }`（测试 `a default openai-completions request sends max_completion_tokens, store, stream_options and stream, and compat switches rename or drop them`） |
| `400 unknown field: store` / `stream_options` | 默认发 `store: false` 与 `stream_options` | `compat.supportsStore: false` / `compat.supportsUsageInStreaming: false`（测试 `a default openai-completions request sends max_completion_tokens, store, stream_options and stream, and compat switches rename or drop them`） |
| 网关日志是 HTTP 200 + 一整段 JSON，pi 仍报 `Stream ended without finish_reason` | 网关忽略 `stream: true`，返回非流式 JSON（包括 200 的错误体），pi 只按 SSE 解析 | 改成 SSE；错误用非 2xx 返回（测试 `a gateway that returns HTTP 200 JSON instead of SSE yields Stream ended without finish_reason, including an error body`） |
| 单轮正常，多轮工具调用后 400 | 网关不接受默认的工具历史形状 | 按网关要求打开 `requiresToolResultName` / `requiresAssistantAfterToolResult` / `requiresNonNullAssistantContent` / `requiresToolsWithToolHistory`（测试 `compat tool-history switches add the tool result name, non-null assistant content, an assistant bridge and empty tools`） |
| 工具调用不执行 | 没有 `tool_calls` 增量，或工具名对不上 | 按增量发；名字与注册名一致 |
| 上下文爆了但不压缩 | 网关错误文案不在 overflow 模式表 | 归一化到 “exceeds the context window” 等已知文案 |
| `usage` 全是 0 | 流里没有 usage chunk | 开 `stream_options.include_usage` 或末 chunk 带 usage |
| SDK 里 `HTTP_PROXY` 不生效 | dispatcher 只在 CLI/RPC 安装 | 自己装 `EnvHttpProxyAgent`，或用自定义 provider |
| 自签名证书握手失败 | pi 没有 TLS 选项 | 把 CA 放进 Node 信任（`NODE_EXTRA_CA_CERTS`） |
| 流一直挂着不结束 | 缺 `[DONE]` 或末 chunk | 补 `data: [DONE]` / `response.completed` |
| 请求打到 `/v1/v1/...` | `baseUrl` 重复带版本段 | `baseUrl` 给到版本根，不要带端点名 |

## 相关

- 怎么接（代码与字段）：[H02](H02-custom-provider.md)
- 完全手动组装与错误面：[H01](H01-full-control.md)
- 凭据与 OAuth：[B01](B01-auth-config.md)
- 模型目录字段全表：[sdk_doc/05](../sdk_doc/05-model-runtime.md) ｜ 包内 `docs/models-configuration.md`、`docs/providers.md`

## 附注

调研报告 `R4-known-issues.md` 里没有企业代理条目；本篇清单全部来自本地源码与离线测试，未引用社区传闻。代理与自签名证书两项是宿主运行时行为，未在本 skill 的离线测试里验证。