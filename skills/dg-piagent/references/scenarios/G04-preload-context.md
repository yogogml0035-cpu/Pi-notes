# G04 · 回合开始时预加载数据（以及为什么不建议）

> 适用 1.8.0 ｜ 何时读：想在每个回合开始时把一批数据塞进上下文，或已经这么做了发现 token 成本失控 ｜ 核对来源：`dist/core/extensions/types.d.ts`（`AgentStartEvent`、`TurnStartEvent`、`BeforeAgentStartEvent`、`ContextEvent`、`BoundaryState`）、`dist/core/messages.d.ts`（`convertToLlm`）、`pi-agent-core/dist/agent-loop.js`、`src/core/agent-session.ts`（`_prepareRun`）、`validation/src/16-scenario-g.test.ts`

## 目标与常见误区

"回合开始时预加载"这个需求，读者第一反应是挂在 `turn_start` 或 `agent_start` 上返回一条消息。这两条路**都不行**：它们的处理器返回值类型是 `void`，agent 循环也不读返回值——返回对象不会有任何效果（测试 `agent_start and turn_start handler return values cannot inject messages`）。

基线版本里真正能影响上下文的是表里的后四条路，触发频率差别很大：

| 钩子 | 触发 | 可返回 | 注入结果 |
|---|---|---|---|
| `agent_start` | 每次底层 agent 循环开始 | 无（`void`） | 不能注入 |
| `turn_start` | 每个 assistant 回合 | 无（`void`） | 不能注入 |
| `before_agent_start` | **每次运行**一次（用户提示或 `triggerTurn` 的自定义消息） | `{ message?, systemPrompt? }` | 一条 `custom` 消息，**写进会话**，后续请求都带着 |
| `context` | **每个 provider 请求** | `{ messages? }` | 仅当次请求，不落库 |
| `turn_end` / `agent_before_settle` | 每回合结束 / 运行结算 | `BoundaryResult.entries` | 持久条目；其中 `CustomMessageEntryDraft` 会在下一请求里作为 user 消息出现 |
| `pi.sendMessage(...)` | 你调用时 | — | 持久 `custom_message`，后续请求可见 |

一次带工具调用的运行（两个 provider 请求）里，测试 `a run with one tool call dispatches agent_start and before_agent_start once, turn_start and context twice` 观测到：`agent_start` 1 次、`turn_start` 2 次、`before_agent_start` 1 次、`context` 2 次。也就是说，**"每回合"只有 `turn_start` 和 `context` 匹配，而它们一个不能注入、一个不持久化**。

`turn_end` 和 `agent_before_settle` 看起来像"回合钩子"，但它们在该回合的 assistant 消息和工具结果都写完之后才触发，追加的消息只能被**下一个**请求看到；用它做"本回合预加载"会慢一拍，而且条目一旦落库就长期占上下文。

## 为什么不建议每回合预加载

- **成本按请求翻倍**：`context` 在每个 provider 请求前都跑一次，工具循环里一轮可能有好几个请求；同一批数据会被重复发送、重复计费。`before_agent_start` 只跑一次，但它写进会话的消息会在后续每个请求里继续占 token。
- **数据会过期**：运行开始时取的快照，到第三、第四个回合已经旧了。按需取数在模型真要用的那一刻才查，天然更新鲜。
- **和压缩的关系不对称**：`before_agent_start` 的持久消息会被压缩切掉或概括进摘要；`context` 的注入又完全不进摘要（摘要请求绕开 `transformContext`，见 [G01](G01-context-injection.md)）。两种方式都不能保证"压缩之后它还在"。
- **占掉本该留给对话的窗口**：预加载的数据和用户消息、工具结果抢同一个上下文窗口，压缩会更早触发，压缩本身又是一次模型调用。

结论：**默认做成工具按需取；只有"每次请求都必须有、且取数很便宜"的内容才用 `context`；固定规则放提示词，不要放消息。**

## 首选替代：按需取数工具

```ts
import { defineTool, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

declare function searchDocs(query: string): Promise<string[]>;

export default function (pi: ExtensionAPI): void {
  pi.registerTool(
    defineTool({
      name: "search_docs",
      label: "Search docs",
      description:
        "Search the product documentation. Call this before answering questions about product behavior; do not guess.",
      parameters: Type.Object({
        query: Type.String({ description: "Keywords to search for" }),
        limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 10 })),
      }),
      execute: async (_toolCallId, params, _signal, _onUpdate, _ctx) => {
        const hits = await searchDocs(params.query);
        const shown = hits.slice(0, params.limit ?? 5);
        return {
          content: [{ type: "text", text: shown.length > 0 ? shown.join("\n---\n") : "No matches." }],
          details: { count: hits.length },
        };
      },
    }),
  );
}
```

`description` 会随工具声明原样发给模型，所以要写"什么时候该调用"，而不是只复述参数。工具结果同样进上下文，因此输出要截断：用参数 `limit` 让模型自己控制，或在 `execute` 里按字符预算截断。

## 稳定内容放对位置

| 内容 | 放哪 | 原因 |
|---|---|---|
| 产品规则、语气、禁止事项 | `systemPromptOverride` / `appendSystemPromptOverride` | 每条请求都在系统提示词里，且不占对话历史 |
| 仓库或租户的固定说明 | 上下文文件（`agentsFilesOverride`），或系统提示词的 addendum | 同上；注意来源不可信，见 [C03](C03-context-files.md) |
| 每次请求都要的最新状态 | `context` 处理器，带预算 | 每请求刷新，可丢弃 |
| 模型必须长期记住的结论 | `pi.sendMessage` 或工具结果 | 持久化，能在后续请求里看到 |
| 大批可检索数据 | 按需工具 | 只在用到时付费，输出可控 |

## 关键规则

- **不要指望 `agent_start` / `turn_start` 的返回值**。原因：处理器的结果类型是 `void`，`agent-loop.js` 只派发事件、不读返回值；写了也不报错，只是静默无效（测试 `agent_start and turn_start handler return values cannot inject messages`）。
- **`before_agent_start` 是"每次运行"，不是"每回合"**。原因：它在 `_prepareRun()` 里调用一次；一次运行里的多个工具回合不会再触发（测试 `a before_agent_start message lands in the transcript as a custom_message entry`）。
- **要按回合注入就用 `context`，并自己控制预算**。原因：它是唯一在每个 provider 请求之前执行、又能改内容的钩子；但它不持久化，所以每次都要重新取。
- **预加载消息会永久占上下文**。原因：`before_agent_start` 返回的 `message` 会作为 `custom_message` 条目落库，之后每个请求都带着它，直到它被压缩切掉或摘要概括；这也意味着压缩之后它可能只剩摘要里的一句话。
- **工具输出也要限长**。原因：工具结果和用户消息一样进入下一次请求；一次返回整页文档等于把预加载的成本搬到了工具里。

## 踩坑

| 症状 | 根因 | 解法 |
|---|---|---|
| 在 `turn_start` 返回消息，模型完全没看到 | 返回值类型是 `void`，循环不读 | 改用 `context`（按请求）或 `before_agent_start`（按运行） |
| 第一个回合有预加载数据，第二个回合就没了 | 用了 `before_agent_start`，它每次运行只触发一次 | 每回合都要就用 `context`，或把数据做成工具让模型再取 |
| token 用量随工具调用次数线性上涨 | `context` 每请求跑一次且每次都注入全量数据 | 缓存取数结果、按预算截断，或改成工具按需取 |
| 压缩后模型"忘了"预加载的关键事实 | 持久消息被摘要概括，`context` 注入不进摘要 | 把关键事实放进工具可重新检索的数据源，或在摘要处理器里保留它（[G02](G02-custom-compaction.md)） |
| 工具从不被调用 | 工具没在激活集合里，或 `description` 没说明适用场景 | 检查 `tools` 白名单 / `setActiveToolsByName`；把"何时用"写进描述 |
| 预加载内容与当前状态矛盾 | 运行开始时取的快照，多回合后已过期 | 改为按需工具，在调用时取最新值 |
| 把整份文档塞进 `appendSystemPrompt`，每轮都贵 | 系统提示词每个请求都发送 | 只放稳定规则；文档内容做成工具 |

## 相关

- 每请求注入的完整写法与预算控制：[G01](G01-context-injection.md)
- 系统提示词与 addendum：[A03](A03-system-prompt.md) ｜ 上下文文件：[C03](C03-context-files.md)
- 压缩对预加载内容的影响：[G02](G02-custom-compaction.md)
- 工具定义全表：[sdk_doc/06](../sdk_doc/06-tools.md)