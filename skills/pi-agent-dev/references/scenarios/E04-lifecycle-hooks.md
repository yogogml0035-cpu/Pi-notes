# E04 · 在运行、回合、会话各阶段挂逻辑

> 适用 1.8.0 ｜ 何时读：不确定某段逻辑该挂哪个生命周期事件，或要利用 `turn_end` / `agent_before_settle` 这类可操作边界 ｜ 核对来源：`dist/core/extensions/types.d.ts`（`BoundaryState`、`TurnEndEvent`、`AgentBeforeSettleEvent`、`SessionBefore*`）、`dist/core/extensions/runner.js`（`emitBoundary`）、`dist/core/agent-session.js`（派发点）、`docs/extensions.md` 的 Lifecycle 与 Agent Events 两节、`validation/src/05-events.test.ts`、`validation/src/07-extensions.test.ts`、`validation/src/14-scenario-e.test.ts`

## 目标与常见误区

pi 的运行有三层边界：**回合**（`turn_end`，一次模型回复 + 工具调用）、**运行**（`agent_end`，一次底层循环）、**结算**（`agent_settled`，不会再有任何自动动作）。能追加会话条目、要求再请求一次模型的可操作边界只有 `turn_end` 与 `agent_before_settle`；`agent_settled` 只是通知。

最常见的错误是把 `agent_settled` 当"可以在里面继续跑"的地方。在它里面发起新 `prompt()` 时，调用会被推迟到所有 settled 处理器结束之后，且调用者立刻拿到已 resolve 的 Promise（`dist/core/agent-session.js` 把它放进 `_deferredSettledActions` 后直接返回；验证测试 `E04 a prompt() started from an agent_settled subscriber is deferred and still runs`）。第二轮确实会发生，但你无法用这个 Promise 等它完成。

## 目标 → 事件

| 我想… | 挂哪个事件 | 返回什么 / 关键点 |
|---|---|---|
| 每次运行前改系统提示词或注入一条消息 | `before_agent_start` | `{ systemPrompt?, message? }`；`event.messageType` 区分用户提示与自定义消息 |
| 每次模型请求前改对话消息（不落库） | `context` | `{ messages }`；Pi 会在返回的消息前重放当前提示词与工具声明 |
| 连系统消息一起改（自己负责提示词与工具） | `context_with_system` | `{ messages }`；风险最高，丢掉系统消息就丢掉工具声明 |
| 每回合结束后检查、补条目、再问一次 | `turn_end` | `{ entries?, continue? }`；在 assistant 与工具结果落库之后、底层 `turn_end` 之前 |
| 所有重试 / 压缩 / 排队消息之后再补一次 | `agent_before_settle` | `{ entries?, continue? }`；被中止的运行会跳过它 |
| 运行完全结束后的状态通知 | `agent_settled` | 只读 `{ aborted }`；不要在这里等新一轮 |
| 会话开始 / 结束管理资源 | `session_start` / `session_shutdown` | 在这里开连接、起定时器，在 shutdown 释放 |
| 切换 / 分叉 / 树导航 / 压缩前拦截 | `session_before_switch` / `session_before_fork` / `session_before_tree` / `session_before_compact` | `{ cancel: true }`；压缩还可返回自定义 `compaction` |
| 模型或推理档位变化 | `model_select` / `thinking_level_select` | 仅通知 |

这张表之外还有 `message_end`（可替换定稿消息，必须保持 role）、`agent_start` / `agent_end`（观察底层循环）、`user_bash`（拦截 `!` / `!!`，见 [E05](E05-input-transform.md)）。完整 41 个重载见 [sdk_doc/07](../sdk_doc/07-extensions-api.md)。表里的触发时机与可取消性来自 `docs/extensions.md` 与 `dist/core/extensions/types.d.ts`；标出测试名的条目另有行为验证。

## 可操作边界：`turn_end`

```ts
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

export default function (pi: ExtensionAPI): void {
  let reminded = false;
  pi.on("turn_end", (event) => {
    // 只在"完成的普通回复、没有工具结果"时补一次，否则会每回合都追加并可能无限续跑。
    if (reminded || event.outcome !== "completed" || event.toolResults.length > 0) return undefined;
    reminded = true;
    return {
      entries: [
        ...event.entries,
        { type: "custom_message", customType: "review-reminder", content: "Review the final diff before replying.", display: false },
      ],
      continue: true,
    };
  });
}
```

`event` 同时是 `TurnEndEvent` 和 `BoundaryState`：

| 字段 | 内容 |
|---|---|
| `message` / `toolResults` | 本回合的 assistant 消息与工具结果（已落库） |
| `messageEntryId` / `toolResultEntryIds` | 它们在会话树里的条目 id，可用于 `context_edit` |
| `outcome` | `completed` / `aborted` / `error`，来自 assistant 的 `stopReason` |
| `entries` | 截至目前所有处理器提出的条目草稿 |
| `continue` | 截至目前是否要求再请求一次 |
| `context` | 由当前草稿重建的预览：`contextEntries`、`contextMessages`、`llmMessages`、`pendingMessages`、`canContinue` |

返回值只合并 `entries` 和 `continue`：不返回 `entries` 就保留前一个处理器的提案；不返回 `continue` 就保留当前决定。允许的草稿类型是 `custom`、`custom_message`、`context_edit`、`compaction`；`custom_message` 会以 **user 角色**进入下一次模型请求（测试 `E04 turn_end can append a custom_message and request one continuation`）。

`continue: true` 只保证**一次**下一次请求：如果工具结果、steering 或 follow-up 本来就会引发下一次请求，它就被满足，不会额外多发。无条件返回 `continue: true` 会在下一次回复后再次评估，形成无限循环。`continue: false` 不会压制本来就有的工作（据 `docs/extensions.md`）。

## 结算边界：`agent_before_settle`

```ts
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

export default function (pi: ExtensionAPI): void {
  pi.on("agent_before_settle", (event) => {
    if (event.outcome !== "completed") return undefined;
    return {
      entries: [...event.entries, { type: "custom", customType: "run.outcome", data: { outcome: event.outcome } }],
    };
  });
}
```

它跑在自动重试、溢出压缩、排队消息全部处理完之后，形状与 `turn_end` 相同。区别是：这里适合写"整轮运行结束时的状态快照"；`turn_end` 则适合逐回合检查。被 `abort()` 的运行从 `agent_end` 直接到 `agent_settled`，看不到 `agent_before_settle`（据 `docs/extensions.md`；测试 `E04 agent_before_settle can append entries after the run but before settlement` 观察到的顺序是 `agent_end → before_settle → settled`）。

`agent_settled` 的处理器能看到 `event.aborted`，此时 `ctx.isIdle()` 为真（据 `docs/extensions.md`）。它不接收返回值；想在这一刻启动新一轮，只能交给外部调度器（或接受它被推迟、且调用方无法等待）。

## 改提示词与注入消息：`before_agent_start`

```ts
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

export default function (pi: ExtensionAPI): void {
  pi.on("before_agent_start", (event) => {
    if (event.messageType !== "user") return undefined; // 跳过由 sendMessage(triggerTurn) 发起的运行
    return {
      message: { customType: "retrieval", content: "Host-provided context for this run.", display: false, details: {} },
      // 只在确实需要整段替换时返回；优先改 event.systemPromptOptions 的分节，保住前缀缓存。
      systemPrompt: event.systemPrompt.includes("Acme") ? undefined : `${event.systemPrompt}\n\nThis deployment is Acme's.`,
    };
  });
}
```

返回的 `message` 会作为一条 `custom` 消息持久化在用户消息之后（测试 `E05 before_agent_start can inject a persisted custom message after the user turn`）。`event.systemPrompt` 与 `ctx.getSystemPrompt()` 都反映截至当前处理器的链式结果；返回 `systemPrompt` 会替换整段提示词。`event.systemPromptOptions` 是可变的，改分节比整段替换更能保住缓存（据 `docs/extensions.md`）。

## 会话替换与 `withSession`

`session_before_switch` 等处理器可以取消操作：

```ts
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

export default function (pi: ExtensionAPI): void {
  pi.on("session_before_switch", (event) => {
    if (event.reason === "new" && !canDiscardCurrentWork()) {
      return { cancel: true };
    }
    return undefined;
  });
}

declare function canDiscardCurrentWork(): boolean;
```

替换成功后旧 `pi` 与旧 `ctx` 全部失效，再访问属性会抛含 `stale` 的错误（测试 `a captured pi and ctx throw stale after session.reload()`、`the extension pi captured before reload() rejects use afterwards`、`an extension context captured before reload() rejects use afterwards`）。需要在替换后的会话里继续做事时，用宿主侧 `AgentSessionRuntime` 的 `withSession` 回调，而不是抓住旧上下文：

```ts
import type { AgentSessionRuntime } from "@earendil-works/pi-coding-agent";

declare const runtime: AgentSessionRuntime;

const { cancelled } = await runtime.newSession({
  // ctx 的类型由 AgentSessionRuntime 上下文推断（ReplacedSessionContext 不在包主入口导出）。
  withSession: async (ctx) => {
    await ctx.sendMessage({ customType: "handoff", content: "Continue in the new session.", display: false, details: {} });
  },
});
if (cancelled) console.log("session_before_switch cancelled the replacement");
```

会话替换后的重新订阅与重新绑定见 [F02](F02-session-runtime.md)；`AgentSessionRuntime` 的完整方法表见 [sdk_doc/03](../sdk_doc/03-agent-session-runtime.md)。

## 顺序与失败

- 处理器按**扩展加载顺序，再按注册顺序**执行。`turn_end` / `agent_before_settle` 是链式的：每个处理器收到前面已累积的 `entries` 与 `continue`，以及重建后的 `context`（测试 `E04 boundary handlers chain: each handler sees the prior proposal, entries commit in order`）。
- 某个边界处理器抛异常会被 `onError` 上报，后面的处理器仍继续；所有草稿在全部处理器结束后统一校验、按顺序追加。校验能防止部分语义错误，但持久化不是事务性的（据 `docs/extensions.md`）。
- 普通事件（`before_agent_start`、`tool_call`、`input`、`context` 等）的异常多数被捕获并上报，但 `tool_call` 的异常会拦截该调用（见 [E01](E01-tool-intercept.md)）。
- 扩展处理器被逐个 `await`。在任何处理器里做慢 I/O 都会直接拖慢对应阶段；流式通知（`message_update`）尤其应该只入队，不要阻塞（测试 `extension handlers are awaited in registration order; subscribers are not awaited`）。

## 关键规则

- **`agent_end` 不是完成信号**。之后还可能有重试、溢出压缩、排队续跑；完成等 `agent_settled`，`prompt()` resolve 只在它确实发起了运行时才算。
- **只有 `turn_end` 与 `agent_before_settle` 的返回值能提交条目草稿与续跑决定**。其他事件可以做别的事（`pi.appendEntry` 随时可写自定义条目），但返回值语义不同（`message_end` 只能换消息，`session_before_*` 只能取消/定制），混用会静默无效。
- **边界里追加 `custom_message` 等于给模型发一条 user 消息**，但它不经过 `input`、斜杠命令、skill 或模板展开；别把用户输入的处理逻辑依赖在这里（`docs/extensions.md`）。
- **`continue: true` 要带条件**。无条件的续跑会形成"回复 → turn_end → 再请求 → 回复 …"的循环。
- **`agent_settled` 里 `prompt()` 的 Promise 不可用于等待**。调用被推迟到 settled 处理器之后执行，调用本身立刻返回一个已 resolve 的 Promise（`dist/core/agent-session.js` 的早退；已本地验证第二轮仍会发生）。
- **会话替换后不要持有旧 `ctx` / `pi`**，跨会话只传普通数据，后续动作放进 `withSession`。
- **慢工作不要放在被 await 的处理器里**，尤其是 `message_update` 和 `tool_result`；落库、转发、计费应走宿主队列。

## 踩坑

| 症状 | 根因 | 解法 |
|---|---|---|
| 在 `subscribe` 里监听 `turn_end` / `agent_before_settle` 什么都收不到 | 它们是扩展专属事件 | 写进 `pi.on`；订阅侧只能看 12 个共享事件 |
| 多个扩展时，先注册的处理器追加的条目不见了 | 后一个处理器返回的 `entries` 覆盖了前序提案，而不是合并 | 用 `[...event.entries, draft]` 保留前序条目 |
| 加了 `continue: true` 后停不下来 | 无条件续跑，每回合都再请求一次 | 加一次性守卫（如 `reminded`）或只在特定 `outcome` 下续跑 |
| 在 `agent_settled` 里 `await session.prompt(...)`，以为能拿到第二轮结果 | 调用被推迟，Promise 立刻 resolve | 用外部调度器，或在 `withSession` / 宿主循环里串联 |
| 被中止的运行没有触发 `agent_before_settle` | 中止路径从 `agent_end` 直接到 `agent_settled` | 清理逻辑放 `agent_settled`，并检查 `event.aborted` |
| 替换会话后扩展报含 `stale` 的错误 | 旧运行时上下文已失效 | 用 `withSession` 回调提供的新上下文 |
| 第二个边界处理器没有看到第一个处理器追加的条目 | 它没读 `event.entries`，或返回时用新数组覆盖了前序提案 | 读 `event.entries`，返回 `[...event.entries, draft]` |
| 在 `turn_end` 返回 `{ cancel: true }` 想拦住运行 | 边界返回值只有 `entries` / `continue`，没有 `cancel` | 用 `continue` 控制续跑；取消操作只属于 `session_before_*` |
| 在 `message_update` 里同步写日志/发网络包，整轮变慢 | 扩展处理器被 `await` | 只入内存队列，转发交给订阅侧或后台任务 |

## 相关

- 事件全集、两条通道：[sdk_doc/04](../sdk_doc/04-events.md) ｜ `pi.on` 全部重载与载荷：[sdk_doc/07](../sdk_doc/07-extensions-api.md)
- 拦截工具调用：[E01](E01-tool-intercept.md) ｜ 改写用户输入：[E05](E05-input-transform.md)
- 会话替换与重新绑定：[F02](F02-session-runtime.md)
- 压缩边界与自定义摘要：[G02](G02-custom-compaction.md)