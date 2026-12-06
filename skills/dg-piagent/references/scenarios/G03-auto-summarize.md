# G03 · 自动总结历史

> 适用 1.8.0 ｜ 何时读：以为 pi 有一个"自动总结历史"的功能，想配置它、换模型或关闭它 ｜ 核对来源：`dist/core/agent-session.d.ts`（`navigateTree`、`summarization_retry_*`）、`src/core/agent-session.ts`（`_getSummarizationRequestAuth`、`navigateTree`）、`src/core/compaction/branch-summarization.ts`、`dist/core/settings-defaults.d.ts`、`docs/compaction.md`、`docs/sessions.md`、`docs/settings.md`、`validation/src/16-scenario-g.test.ts`

## 目标与常见误区

**基线版本没有独立的"自动总结历史"能力。** 你记忆里的那个功能，实际上拆成了两件不同的事：

1. **自动压缩**：上下文逼近模型上限时，把旧历史摘要成一条 `compaction` 条目。触发条件是 token 阈值或上下文溢出，过程与配置见 [G02](G02-custom-compaction.md)。
2. **分支摘要**：你在会话树里**离开一条分支**时，可以选择让 pi 把被放弃的分支摘要成一条 `branch_summary` 条目。它不在切换会话、分叉或压缩时自动发生；`navigateTree()` 的 `summarize` 默认是 `false`。

两者都不叫"自动总结"，但共用同一套摘要重试事件与 `settings.retry` 预算。`session.summarizeForBugReport()` 是给 `/bug` 报告用的，和这里无关。

## 分支摘要：唯一的"离开分支时总结"

```ts
import type { AgentSession } from "@earendil-works/pi-coding-agent";

declare const session: AgentSession;

const targets = session.getUserMessagesForForking();
const target = targets.at(-2);
if (target) {
  const result = await session.navigateTree(target.entryId, {
    summarize: true,
    customInstructions: "Keep decisions, file paths, and open questions.",
    label: "alternative-plan",
  });
  if (!result.cancelled && result.summaryEntry) {
    console.log(result.summaryEntry.summary);
  }
}
```

一次带摘要的导航按这个顺序发生：

1. 收集从当前叶子回溯到与目标位置的共同祖先之间的条目（`collectEntriesForBranchSummary`）。
2. 派发 `session_before_tree`。**无论你是否要摘要它都会触发**（测试 `session_before_tree fires even when navigation asks for no summary`、`a session_before_tree handler can supply the summary without a model call`、`a session_before_tree summary is ignored when navigateTree did not request a summary`）；只有 `preparation.userWantsSummary` 为真时，处理器返回的 `summary` 才会被采用。
3. 没有处理器提供摘要时，用当前会话模型调用 `generateBranchSummary()`；预算来自 `branchSummary.reserveTokens`（默认 16384）。
4. 在**目标位置**（不是被放弃的旧分支）追加 `branch_summary` 条目，派发 `session_tree`，返回 `{ editorText, cancelled, summaryEntry }`。

`branchSummary.skipPrompt`（默认 `false`）只影响 CLI `/tree` 是否弹问"要摘要吗"（据 `docs/settings.md`）；SDK 里没有这个交互，`summarize` 由调用方显式给。

## 用自己的摘要替换

```ts
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

export default function (pi: ExtensionAPI): void {
  pi.on("session_before_tree", (event) => {
    if (!event.preparation.userWantsSummary) return undefined;
    if (event.preparation.entriesToSummarize.length === 0) return undefined;
    return {
      summary: {
        summary: `Abandoned branch: ${event.preparation.entriesToSummarize.length} entries.`,
        details: { generatedBy: "acme-summary" },
      },
    };
  });
}
```

返回 `{ summary: { summary, details?, usage? } }` 时不会发起模型调用（测试 `a session_before_tree handler can supply the summary without a model call`）；返回 `{ cancel: true }` 则整次导航取消、叶子不动（测试 `a session_before_tree handler can cancel navigation and leave the leaf in place`）。还能在同一个返回值里覆盖 `customInstructions`、`replaceInstructions`、`label`。

想用一个更便宜的模型生成这个摘要，就在处理器里自己调用 `ctx.modelRegistry.complete()`（选模与请求写法与 [G02](G02-custom-compaction.md) 的例子相同），再把文本放进 `summary.summary`。

## 模型、成本与重试

- **模型**：默认摘要请求使用当前会话模型（虚拟模型会先解析成物理模型）；没有单独的"摘要模型"设置项。
- **成本**：每次带 `summarize: true` 的导航都是一次额外的模型调用；生成的 `BranchSummaryEntry.usage` 会进入会话统计（`getSessionStats()` 聚合 `compaction` 与 `branch_summary` 的用量）。
- **重试**：摘要调用使用 `settings.retry` 的预算，失败时在 `session.subscribe` 上派发三个事件（扩展通道收不到）：
  - `summarization_retry_scheduled`：`{ attempt, maxAttempts, delayMs, errorMessage }`
  - `summarization_retry_attempt_start`：`source` 为 `"branchSummary"`，或 `"compaction"` 且带 `reason`
  - `summarization_retry_finished`

```ts
import type { AgentSession } from "@earendil-works/pi-coding-agent";

declare const session: AgentSession;

session.subscribe((event) => {
  if (event.type === "summarization_retry_scheduled") {
    console.warn(`summary retry ${event.attempt}/${event.maxAttempts} in ${event.delayMs}ms: ${event.errorMessage}`);
  }
  if (event.type === "summarization_retry_finished") {
    console.info("summary retry loop finished");
  }
});
```

## 关键规则

- **SDK 里分支摘要默认关闭**。原因：`navigateTree(targetId)` 不传 `summarize` 时 `userWantsSummary` 为 `false`，不会调用模型；这符合按需付费的原则。CLI 的 `/tree` 是否询问由 `branchSummary.skipPrompt` 控制，与 SDK 无关。
- **`session_before_tree` 是按导航触发，不是按摘要触发**。原因：它在判断 `userWantsSummary` 之前就派发；处理器里无条件的模型调用会让"只是切换分支"也产生费用。
- **摘要条目挂在目标位置**。原因：`branchWithSummary(newLeafId, ...)` 把摘要追加在新位置上，旧叶子的历史不会多出一条摘要。
- **不要用 `summarization_retry_*` 判断对话重试**。原因：它们只覆盖压缩和分支摘要的模型调用；agent 回合的重试看 `auto_retry_start` / `auto_retry_end`。
- **要关闭"自动总结"只需不传 `summarize`**。原因：分支摘要不是后台自动行为；真正会自动发生的是压缩，关闭它用 `compaction.enabled = false`，代价见 [G02](G02-custom-compaction.md)。

## 踩坑

| 症状 | 根因 | 解法 |
|---|---|---|
| `/new`、`fork()`、`switchSession()` 之后没有出现任何摘要 | 这三条路径不生成分支摘要；`fork()` 也没有 `summarize` 选项 | 用 `navigateTree(targetId, { summarize: true })`，或把摘要逻辑放进自己的流程 |
| `Error: Wait for the current response to finish before navigating the session tree.` | 导航要求会话空闲 | 等 `agent_settled`（或 `waitForIdle()`）后再导航；`prompt()` resolve 可能早于运行结束 |
| `Error: Wait for the current compaction or tree navigation to finish before navigating the session tree.` | 压缩或另一次导航正在进行 | 用 `ctx.waitForIdle()`（命令上下文）或等 `compaction_end` |
| `Error: Entry <id> not found` | `targetId` 不是当前会话里的条目 | 用 `getUserMessagesForForking()` 或 `getEntries()` 拿真实 id |
| `Error: No model available for summarization` | `summarize: true` 但会话没有可用模型 | 先完成选模，或不要请求摘要 |
| 只是切换分支，账单里却多了一次模型调用 | `session_before_tree` 处理器没检查 `userWantsSummary` | 先判断 `preparation.userWantsSummary` 再取数/调用模型 |
| 以为改 `branchSummary.skipPrompt` 能控制 SDK 摘要 | 它是 CLI 的询问偏好 | 在 `navigateTree` 的 `summarize` 参数上控制 |
| 摘要在旧分支上找不到 | 条目挂在导航目标位置 | 在 `session_tree` 事件的 `summaryEntry` 或 `result.summaryEntry` 里取 |

## 相关

- 自动压缩的触发、设置与自定义摘要：[G02](G02-custom-compaction.md)
- 每次请求注入外部上下文：[G01](G01-context-injection.md)
- 会话树、分叉与条目结构：[F01](F01-session-persistence.md)、[sdk_doc/12](../sdk_doc/12-session-manager.md)
- 事件与结束信号：[sdk_doc/04](../sdk_doc/04-events.md)