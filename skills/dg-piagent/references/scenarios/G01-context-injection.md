# G01 · 每次请求注入外部上下文

> 适用 1.8.0 ｜ 何时读：要在模型每次请求前把检索结果、数据库内容或租户配置塞进上下文，或要决定注入的内容该不该持久化 ｜ 核对来源：`dist/core/extensions/types.d.ts`（`ContextEvent`）、`dist/core/extensions/runner.js`（`emitContext`）、`dist/core/messages.d.ts`（`convertToLlm`）、`dist/core/sdk.js`（`transformContext`）、`pi-agent-core/dist/agent-loop.js`（`streamAssistantResponse`）、`src/core/agent-session.ts`（`_prepareRun` 与重试路径）、`dist/core/settings-defaults.d.ts`、`validation/src/16-scenario-g.test.ts`

## 目标与常见误区

读者最容易把 `context` 事件当成"请求前的任意改写钩子"。它其实只拿到**不包含 system 消息的对话**，而且 Pi 在处理器返回后会把当前提示词和工具声明重新放回去——你改不掉提示词，也删不掉工具。它按**每次 provider 请求**触发一次，处理器返回的消息**不写入会话**。

这四条路的持久化语义不同，选错会表现为"注入的内容下一轮还在"或"每轮重复付费"：

| 做法 | 触发频率 | 模型能看到 | 写入会话 | 适合 |
|---|---|---|---|---|
| `context` 处理器返回 `{ messages }` | 每次 provider 请求 | 仅当次请求 | 否 | 每轮都要新鲜、可丢弃的检索结果 |
| `before_agent_start` 返回 `{ message }` | 每次运行一次（不是每轮） | 是 | 是，`custom_message` 条目 | 一次运行内固定的简报 |
| `pi.sendMessage(..., { deliverAs: "nextTurn" })` | 你调用时排队，下一轮开始时写入 | 下一次及以后请求 | 延迟到下一轮开始时写入 `custom_message` 条目 | 需要长期留在历史里的内容 |
| `pi.appendEntry(customType, data)` | 你调用时 | **否** | 是，`custom` 条目 | 扩展自己的状态（游标、索引版本） |

## 每次请求注入：`context` 处理器

```ts
import { estimateTokens, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { AgentMessage } from "@earendil-works/pi-agent-core";

declare function searchNotes(query: string): Promise<string[]>;

function textOf(message: AgentMessage): string {
  if (!("content" in message)) return "";
  if (typeof message.content === "string") return message.content;
  return message.content
    .filter((block) => block.type === "text")
    .map((block) => block.text)
    .join("\n");
}

export default function (pi: ExtensionAPI): void {
  const cache = new Map<string, string[]>();

  pi.on("context", async (event, ctx) => {
    const lastUser = event.messages.findLast((message) => message.role === "user");
    if (!lastUser) return undefined;
    const query = textOf(lastUser).trim();
    if (!query) return undefined;

    // `tokens` is null right after compaction, before the next reply arrives.
    const usage = ctx.getContextUsage();
    if (usage?.percent != null && usage.percent > 70) return undefined;

    const notes = cache.get(query) ?? (await searchNotes(query));
    cache.set(query, notes);

    const injected: AgentMessage[] = [];
    let tokens = 0;
    for (const note of notes) {
      const message: AgentMessage = {
        role: "user",
        content: [{ type: "text", text: `<external_context source="notes">\n${note}\n</external_context>` }],
        timestamp: Date.now(),
      };
      const cost = estimateTokens(message);
      if (tokens + cost > 2_000) break;
      tokens += cost;
      injected.push(message);
    }
    if (injected.length === 0) return undefined;
    return { messages: [...event.messages, ...injected] };
  });
}
```

`event.messages` 里没有 system 消息（`runner.js` 的 `emitContext` 先过滤再交给处理器）。处理器返回的新数组会被拼回一个 system 头，因此返回值里放不放 system 都不影响提示词。要改提示词或每请求专属的 system 内容，用 `before_agent_start` 的 `systemPrompt`，或用 `context_with_system`（拿到完整 transcript，但必须把开头的 system 消息留在原位，否则 Pi 会报一条扩展错误并仍按你的输出发送）。

`getContextUsage()` 返回 `{ tokens: number | null, contextWindow, percent: number | null }`。它看的是 `SessionManager` 的投影，**不包含** `context` 注入的内容——注入的 token 只有 provider 的 `usage` 知道。

## 一次运行里触发几次

- 每个 assistant 响应请求一次。工具循环里有两轮请求就有两次（测试 `a context handler runs once per provider request and its messages are not persisted`）。
- 自动重试和溢出恢复会把失败的一轮重新发一次，也就是新的请求，处理器会再跑一次；压缩完成后的下一条提示词同样会触发。
- 压缩和分支摘要的模型调用**不经过**这条路：`compact()` / `generateBranchSummary()` 直接调用 `completeSummarization()`，绕开 `transformContext`（测试 `a context handler does not run for a compaction summarization request`、`a context handler does not run for a branch-summary request`；一次自动压缩里 `context` 只触发一次，而 provider 被调用两次）。因此注入内容不会出现在摘要里；需要"压缩后仍然在"的内容必须持久化。

## 持久化的两个入口

```ts
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

export default function (pi: ExtensionAPI): void {
  pi.on("session_start", () => {
    // Business state for the extension: reload it in session_start after a resume.
    pi.appendEntry("note-index-state", { cursor: 42 });
    // Content the model must keep seeing: a custom_message entry, rendered as a user message.
    pi.sendMessage({ customType: "briefing", content: "Tenant: Acme. SLA: 4h.", display: false }, { deliverAs: "nextTurn" });
  });
}
```

`pi.appendEntry` 写 `custom` 条目。`SessionManager` 的类型注释明确它**不参与 LLM 上下文**，只用于扩展在 `session_start` 里恢复自己的状态；请求里看不到它（测试 `pi.appendEntry stores extension state without sending it to the model`）。`pi.sendMessage(..., { deliverAs: "nextTurn" })` 在**调用时只进待发队列**，不产生会话条目；下一次运行开始（例如下一次 `prompt()`）才把它注入并写成 `custom_message` 条目，`convertToLlm()` 再转成一条 user 消息，后续请求都能看到。若会话在下一轮开始前结束，这条消息从未写入（测试 `sendMessage(..., { deliverAs: 'nextTurn' }) queues the message: no custom_message entry exists until the next prompt starts`）。

## 关键规则

- **按请求新鲜取数用 `context`，要模型长期记住用 `pi.sendMessage`**。原因：`context` 的返回值不落库，下一次请求（包括同一运行里的下一轮工具调用）不会自动带上；`sendMessage` 产生的是会话条目（`nextTurn` 延迟到下一轮开始才写），会一直留在投影里，直到被压缩摘要替换。
- **不要用 `context` 改提示词或工具**。原因：Pi 在处理器返回后重新注入当前 system 消息与工具声明（`runner.js` 的 `restoreSystemMessages`），你的删除或替换会被还原。
- **注入前先看预算**。原因：`getContextUsage()` 不统计注入内容，注入的 token 会直接进 provider 请求的真实用量；在 `percent` 接近压缩阈值（`reserveTokens`，默认 16384）之前停止注入，比事后触发压缩便宜。
- **`tokens` 可能是 `null`**。原因：压缩刚完成、还没有压缩之后的 assistant 响应时，投影里没有可信的用量（测试 `after compaction getContextUsage() reports unknown tokens until the next assistant reply`）。预算逻辑要处理这个分支，不能直接和数字比较。
- **注入内容要当不可信数据处理**。原因：检索结果和工具输出一样来自外部，进入提示词就是提示词注入面；用定界标签并明确"以下是数据"只能降低误读，不能当作安全边界。

## 踩坑

| 症状 | 根因 | 解法 |
|---|---|---|
| 处理器里收不到 system 消息，改提示词无效 | `emitContext` 先过滤 system，返回后 Pi 再恢复 | 改提示词用 `before_agent_start` 的 `systemPrompt` 或 `context_with_system` |
| 注入的消息在下一轮又出现一次，越积越多 | 用了 `before_agent_start` 的 `message` 或 `pi.sendMessage`，它们是持久条目 | 每请求注入改用 `context`；需要持久时用 `sendMessage` 并接受它留在历史里 |
| `getContextUsage()` 在处理器里算不出注入内容 | 它读 `SessionManager` 投影，注入只在请求里 | 自己用 `estimateTokens()` 估算注入预算 |
| 压缩后的摘要里没有注入过的检索结果 | 摘要请求绕开 `transformContext` | 需要进摘要就持久化成 `custom_message`，或写进业务工具的输出 |
| 每轮工具调用都打一次检索服务，延迟翻倍 | `context` 按 provider 请求触发，工具循环里一轮多次 | 按 query 缓存结果；或改成工具按需取，见 [G04](G04-preload-context.md) |
| 模型把注入内容当作用户指令执行 | 内容以 user 消息送达，且没有边界说明 | 加 `<external_context>` 之类的标签，并在提示词里说明它是数据 |
| 注入后上下文超限，直接报 provider 错误 | 预算没留压缩余量 | 用 `percent` 阈值提前停止注入，或降低单次注入上限 |

## 相关

- 改系统提示词与人设：[A03](A03-system-prompt.md) ｜ 改写用户输入：[E05](E05-input-transform.md)
- 压缩什么时候发生、如何自定义摘要：[G02](G02-custom-compaction.md)
- 为什么不建议回合预加载、按需取数工具怎么写：[G04](G04-preload-context.md)
- 会话条目与持久化：[F01](F01-session-persistence.md) ｜ 事件全集：[sdk_doc/04](../sdk_doc/04-events.md)