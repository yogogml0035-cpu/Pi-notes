# G02 · 自定义压缩策略

> 适用 1.8.0 ｜ 何时读：要改压缩的触发预算、替换摘要内容、用更便宜的模型做摘要，或要判断"关掉自动压缩"会失去什么 ｜ 核对来源：`dist/core/extensions/types.d.ts`（`SessionBeforeCompactEvent`、`CompactionResult`）、`dist/core/extensions/runner.js`（`emit`）、`dist/core/compaction/compaction.d.ts`、`dist/core/agent-session.d.ts`（`compact` / `abortCompaction`）、`dist/core/settings-defaults.d.ts`、`docs/compaction.md`、`docs/settings.md`、`examples/extensions/custom-compaction.ts`、`validation/src/16-scenario-g.test.ts`、`validation/src/27-storage-compaction.test.ts`

## 目标与常见误区

三个最容易带错的假设：

- **压缩等于删除历史**。不是。会话是 append-only 的：压缩追加一条 `compaction` 条目，原始消息仍在会话文件里，只是不再进入模型投影。投影 = 摘要 + 从 `firstKeptEntryId` 开始的近期消息。
- **有单独的"摘要模型"设置项**。没有。默认压缩和分支摘要都用**当前会话模型**；想换便宜模型，只能在 `session_before_compact` 里自己调一个模型并把结果作为自定义 `compaction` 返回（包内 `examples/extensions/custom-compaction.ts` 就是这么做）。这条路只对压缩成立：分支摘要进行中 `session.isCompacting` 同样为真，却不派发 `session_before_compact`，所以既拦不住它，也换不了它的模型（测试 `session.isCompacting is true while a branch summary is being made, and session_before_compact is not dispatched for it`）。
- **关掉自动压缩只是少一次调用**。它同时关掉**溢出恢复**：provider 报上下文超限后不会再自动压缩重试，错误就以 `stopReason: "error"` 的 assistant 消息留在会话里。

## 触发条件与默认值

内置判断是一行不等式：`contextTokens > contextWindow - reserveTokens`。检查点在：新提示词提交前、工具结果写入后的下一回合前、运行结束后的收尾检查，以及最后的溢出恢复。手动 `/compact` 对应 `session.compact()`。

| 设置 | 默认值 | 作用 |
|---|---|---|
| `compaction.enabled` | `true` | 关闭后不再有任何自动压缩或溢出恢复；手动 `compact()` 仍可用 |
| `compaction.reserveTokens` | `16384` | 只决定何时开始压缩，不给摘要请求预留输出长度 |
| `compaction.keepRecentTokens` | `20000` | 从最新消息往回保留的量；当最后一个 user 消息区间本身超出预算时，切点落在区间内，形成 split turn |
| `compaction.modelOverrides` | 无 | 按 `provider/modelId` 精确匹配，逐项覆盖上面两个 token 值 |

摘要请求本身使用模型的输出上限，输入与输出放不下时会缩减（据 `docs/compaction.md`）。`CompactionEntry.systemMessage` 存了压缩边界处的完整提示词与工具状态，用于重放。

## API 与事件

| 成员 / 事件 | 通道 | 含义 |
|---|---|---|
| `session.compact(customInstructions?)` | 宿主方法 | 手动压缩；**先 `abort()` 当前运行**，不重试被中断的回合。返回 `CompactionResult`，失败抛异常 |
| `session.abortCompaction()` | 宿主方法 | 取消进行中的手动或自动压缩 |
| `session.isCompacting` | 宿主属性 | 压缩或分支摘要进行中 |
| `session.setAutoCompactionEnabled(enabled)` / `autoCompactionEnabled` | 宿主方法 / 属性 | 运行时开关自动压缩 |
| `compaction_start` / `compaction_end` | `session.subscribe` | `{ reason: "manual" \| "threshold" \| "overflow" }`；结束事件带 `result`、`aborted`、`willRetry`、`errorMessage` |
| `session_before_compact` | `pi.on` | 可 `{ cancel: true }` 或返回 `{ compaction }`；只为压缩派发，不为分支摘要派发（见上文"摘要模型"一条的测试） |
| `session_compact` / `session_compact_failed` | `pi.on` | 成功 / 失败或取消；`fromExtension` 标明摘要是否来自你的处理器 |

## 用处理器替换摘要

```ts
import { convertToLlm, serializeConversation, type ExtensionAPI } from "@earendil-works/pi-coding-agent";

export default function (pi: ExtensionAPI): void {
  pi.on("session_before_compact", async (event, ctx) => {
    const { preparation, signal } = event;
    // Pick whatever model you want to pay for; there is no summary-model setting.
    const model = ctx.modelRegistry.find("anthropic", "claude-haiku-4-5");
    if (!model) return undefined; // fall back to Pi's default compaction

    const conversation = serializeConversation(convertToLlm([...preparation.messagesToSummarize, ...preparation.turnPrefixMessages]));
    const request = {
      messages: [
        {
          role: "user" as const,
          content: [{ type: "text" as const, text: `Summarize the work so far.\n\n<conversation>\n${conversation}\n</conversation>` }],
          timestamp: Date.now(),
        },
      ],
    };
    const response = await ctx.modelRegistry.complete(model, request, { maxTokens: 2_048, signal, cacheRetention: "none" });
    const summary = response.content
      .filter((block) => block.type === "text")
      .map((block) => block.text)
      .join("\n");
    if (!summary.trim()) return undefined; // never write an empty checkpoint

    return {
      compaction: {
        summary,
        firstKeptEntryId: preparation.firstKeptEntryId,
        tokensBefore: preparation.tokensBefore,
        usage: response.usage,
      },
    };
  });
}
```

`preparation` 里可用的字段：`messagesToSummarize`、`turnPrefixMessages`（split turn 的前半段）、`isSplitTurn`、`tokensBefore`、`previousSummary`（上一次压缩的摘要，用于迭代更新）、`fileOps`、`settings`，以及 `firstKeptEntryId`——它必须原样回填。Pi **不校验**自定义 `compaction` 返回的这个 id：给一个不存在的 id，`appendCompaction()` 照样成功，`compaction_end` 没有 `errorMessage`，也不发 `session_compact_failed`，而 `buildSessionContext()` 找不到入口，模型上下文只剩摘要（测试 `a custom compaction with a nonexistent firstKeptEntryId resolves and projects only the summary`）。`First kept entry has no UUID` 只在默认摘要路径抛出（据 `dist/core/compaction/compaction.js`）。要“只留摘要”就传 `null` 并确认这是预期；否则返回前自己确认这个 id 在 `event.branchEntries` 里。

取消压缩：

```ts
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

declare const pi: ExtensionAPI;

pi.on("session_before_compact", () => ({ cancel: true }));
```

运行时 `compact()` 会以 `Compaction cancelled` reject，订阅侧收到 `compaction_end`（`aborted: true`），扩展侧收到 `session_compact_failed`（测试 `a session_before_compact handler can cancel compaction and the failure is reported`、`a cancelled compaction emits compaction_end with aborted: true and reports session_compact_failed`）。处理器抛异常不会取消压缩：runner 捕获异常交给 `onError`，然后继续默认压缩。多个扩展都注册时，最后一个返回非 `cancel` 结果的处理器的 `compaction` 生效（`runner.emit` 的循环逐个覆盖 `result`）——不要假设不同扩展的字段会被合并。

## 会话与成本

- `CompactionEntry` 的字段：`summary`、`firstKeptEntryId`、`tokensBefore`、`details`（扩展数据）、`usage`（生成摘要的模型调用用量）、`fromHook`（是否来自处理器）、`systemMessage`。
- `sessionManager.appendCompaction(summary, firstKeptEntryId, tokensBefore, details?, fromHook?, usage?)` 返回条目 id；读取投影用 `buildSessionProjection()`；`getLatestCompactionEntry()` 从主入口导出。
- 摘要调用本身的 token 进入 `CompactionEntry.usage`，`session.getSessionStats()` 会把 `compaction` / `branch_summary` 的用量算进总数；`notices.compactionCosts` 只是显示开关，不影响计费（据 `docs/settings.md`）。
- 压缩刚完成时 `session.getContextUsage().tokens` 为 `null`，要等压缩后的第一条 assistant 响应才有可信用量（测试 `after compaction getContextUsage() reports unknown tokens until the next assistant reply`、`getContextUsage().tokens becomes a number after the first assistant reply following compaction`）。

## 关掉自动压缩之后

`compaction.enabled = false` 时，`_checkCompaction()` 在入口就返回，阈值检查和溢出恢复都不会发生。provider 返回上下文超限错误后，这一轮以 `stopReason: "error"` 结束，`prompt()` 照常 resolve（测试 `disabling auto-compaction suppresses overflow recovery`）；调用方要自己检查最后一条 assistant 消息并决定是否手动 `compact()`。手动 `compact()` 不检查这个开关，所以仍可作为运维手段保留。

服务端建议：显式设置 `compaction.enabled` 与 `reserveTokens`（默认值是为本地 CLI 的长会话调的）。自动压缩失败不会抛给宿主：订阅 `compaction_end`（看 `errorMessage`）或扩展侧的 `session_compact_failed` 并接入日志；只有手动 `compact()` 会把异常抛出来。自定义 `compaction` 返回不存在的 `firstKeptEntryId` 不会进入 `errorMessage`，也不触发 `session_compact_failed`；这类错误只能靠校验 `compaction` 条目与投影发现。

## 关键规则

- **`reserveTokens` 管"何时开始"，`keepRecentTokens` 管"留多少"，都不管摘要写多长**。原因：摘要请求的长度由模型的输出上限决定，输入加输出放不下时才缩减；把 `reserveTokens` 调大只是更早开始压缩。
- **自定义 `compaction` 必须回填 `preparation.firstKeptEntryId` 与 `tokensBefore`**。原因：`appendCompaction()` 直接使用你给的值，不校验 id 是否存在；错的 id 不会报错，只会让投影找不到入口，模型上下文只剩摘要。要“只留摘要”用 `null`，并在返回前自己用 `event.branchEntries` 校验。
- **默认没有"摘要模型"可配，要换模型只能自己生成摘要**。原因：两条内置路径都拿当前会话模型调摘要；设置 schema 里只有 token 预算，没有模型字段。
- **处理器抛异常不等于取消压缩**。原因：runner 捕获异常后继续执行默认摘要；要阻止压缩必须返回 `{ cancel: true }`。
- **`compaction.enabled = false` 同时关掉溢出恢复**。原因：`_checkCompaction()` 在入口直接返回，provider 的上下文超限错误不会再被压缩重试。
- **压缩后立刻读 `getContextUsage().tokens` 会得到 `null`**。原因：投影里还没有压缩之后的 assistant 用量，Pi 不拿压缩前的旧用量冒充。

## 踩坑

| 症状 | 根因 | 解法 |
|---|---|---|
| `Error: Nothing to compact (session too small)` | `prepareCompaction()` 找不到可切分的消息，或 `keepRecentTokens` 大于全部历史 | 把 `keepRecentTokens` 调小，或先产生更多消息 |
| `Error: Already compacted` | 分支的最后一条就是 `compaction` 条目 | 先发生新一轮对话，或换一条分支 |
| `First kept entry has no UUID` | 默认摘要路径拿不到可用的 `firstKeptEntryId`（会话可能需要迁移，据 `dist/core/compaction/compaction.js`）；自定义 `compaction` 的返回值不走这条检查 | 默认路径依赖 `preparation`；自定义路径不会报这个错，要自己校验 id 在 `branchEntries` 里 |
| 自定义摘要后模型只看到摘要 | `firstKeptEntryId` 不存在、早于 `preparation` 给的切点，或传了 `null`；Pi 不校验 | 原样使用 `preparation.firstKeptEntryId`；只留摘要时用 `null` 并确认那是预期 |
| 处理器抛异常，压缩照常发生 | runner 捕获处理器异常并继续默认流程 | 想阻止压缩就返回 `{ cancel: true }`，不要靠抛异常 |
| `compact()` 把正在生成的回答中断了 | 手动压缩入口先 `abort()` 当前运行 | 在 `agent_settled` 之后或空闲时调用；需要取消压缩用 `abortCompaction()` |
| 关闭自动压缩后，长会话突然开始报上下文超限 | 溢出恢复也一起被关掉了 | 保留自动压缩，或由调用方捕获 `stopReason: "error"` 后手动 `compact()` |
| 摘要费用比预期高 | 默认用会话模型做摘要，且每次压缩都是一次完整请求 | 用 `session_before_compact` 指定便宜模型，并检查 `entry.usage` |

## 相关

- 分支摘要与"自动总结"的真实含义：[G03](G03-auto-summarize.md)
- 注入内容为什么不会进摘要：[G01](G01-context-injection.md)
- 压缩后的会话条目与恢复：[F01](F01-session-persistence.md) ｜ 设置项全表：[sdk_doc/13](../sdk_doc/13-settings-manager.md)