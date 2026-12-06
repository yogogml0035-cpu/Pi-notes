# F05 · 运行中插话、排队与读取历史

> 适用 1.8.0 ｜ 何时读：运行中要插话、排队、要区分 steer 与 follow-up，或读历史时发现条数对不上 ｜ 核对来源：`dist/core/agent-session.d.ts`、`src/core/agent-session.ts`、官方源码 `packages/agent/src/agent-loop.ts`、`packages/agent/src/agent.ts`、`docs/sdk.md`、`validation/src/01-session.test.ts`、`validation/src/15-scenario-f.test.ts`

## 目标与常见误区

`steer()` 和 `followUp()` 都是把消息**排队**，不是立刻插入当前模型请求。两者的区别是投递时机：

- **steer**：在当前 assistant 回合的工具调用结束后、下一次 LLM 请求之前投递。
- **followUp**：在当前运行本来会停止时（没有更多工具调用、没有 steering）才投递；它会**多产生一轮 assistant 回合**。

最常见的四个误判：

- 以为 `steer()` 能打断正在进行中的流式输出。实际流式输出还在跑，消息在下一个边界才进入。
- 以为运行中 `prompt()` 会自动排队。实际不带 `streamingBehavior` 的普通文本会 reject；扩展命令与 `input` 处理器是例外，见"关键规则"。
- 以为 `pendingMessageCount` 是模型已经看到的消息数。实际它是尚未投递的队列长度。
- 以为 `session.messages` 与 `sessionManager.getEntries()` 是同一份。它们是同一份 transcript 的不同视图。

## steer 与 follow-up 的关系

| 项 | `steer()` | `followUp()` |
|---|---|---|
| 投递时机 | 当前 assistant 回合的工具调用结束后、下次请求前 | 运行将要停止时（无更多工具调用与 steering） |
| 是否新增回合 | 不一定；若还有工具调用则并入同一次运行 | 是；作为下一次运行的起点 |
| 返回值 | `"queued"`（扩展处理了输入时 `"handled"`） | 同左 |
| 典型用途 | 运行中纠偏、补充约束 | "跑完这轮再处理这个" |
| 底层方法 | `AgentSession.steer()` → `agent.steer()` | `AgentSession.followUp()` → `agent.followUp()` |

```ts
import type { AgentSession } from "@earendil-works/pi-coding-agent";

declare const session: AgentSession;

const disposition = await session.steer("focus on the failing test");
if (disposition === "queued") console.log(session.pendingMessageCount);

await session.followUp("after this run, summarize the diff");
```

## 运行中再次 prompt

运行中再调 `prompt()` 必须显式声明投递方式，否则直接 reject（`AgentSession.prompt()` 的文案）：

```text
Error: Agent is already processing. Specify streamingBehavior ('steer' or 'followUp') to queue the message.
```

`prompt(text, { streamingBehavior: "steer" | "followUp" })` 与 `steer()` / `followUp()` 只在普通文本上近似等价，两处不等价：

- **斜杠文本会先派发扩展命令。** `prompt("/doit", { streamingBehavior: "steer" })` 在运行中也会**立即执行**命令；`steer("/doit")` 直接抛 `Extension command "/doit" cannot be queued`（测试 `prompt('/cmd', { streamingBehavior: 'steer' }) executes an extension command while steer('/cmd') rejects it`）。
- **手动 `compact()` 进行中。** `prompt()` 在排队前就 reject `Cannot submit a prompt while compaction is in progress`——这是对普通文本说的，已注册的扩展命令先于这项检查执行（测试 `a registered extension command that was deferred behind that dispatch still runs: the command handlers run before the compaction check`）；`steer()` 不检查这个状态，会正常排队（测试 `prompt() during a manual compaction rejects while steer() queues`）。

要严格的排队语义就用 `steer()` / `followUp()`；面向外部输入同时传 `{ expandPromptTemplates: false }` 可避免把用户文本当命令/模板展开。在空闲时这两个选项没有作用。

```ts
import type { AgentSession } from "@earendil-works/pi-coding-agent";

declare const session: AgentSession;

if (session.isStreaming) {
  await session.prompt("also check the logs", { streamingBehavior: "steer" });
  await session.prompt("when done, write a summary", { streamingBehavior: "followUp" });
}
```

## 队列模式

队列模式决定一次投递几条：

| 模式 | 行为 |
|---|---|
| `"one-at-a-time"` | 每个轮询只取队列头部一条（默认） |
| `"all"` | 一次取走全部 |

`Agent` 的 `PendingMessageQueue` 在 `one-at-a-time` 下 `drain()` 只返回第一条；`all` 返回全部。`AgentSession` 的 `steeringMode` / `followUpMode` getter 反映当前模式，`setSteeringMode()` / `setFollowUpMode()` 可切换；默认从设置同步（默认 `one-at-a-time`）。

```ts
import type { AgentSession } from "@earendil-works/pi-coding-agent";

declare const session: AgentSession;

session.setSteeringMode("all");
session.setFollowUpMode("one-at-a-time");
const steeringMode = session.steeringMode;
```

## 队列 API

| API | 作用 |
|---|---|
| `session.pendingMessageCount` | 待投递消息总数（steering + follow-up） |
| `session.getSteeringMessages()` | 待投递 steering 文本数组 |
| `session.getFollowUpMessages()` | 待投递 follow-up 文本数组 |
| `session.clearQueue()` | 取回并清空两个队列；返回 `{ steering, followUp }`，并触发 `queue_update` |
| `session.subscribe` 的 `queue_update` | 队列变化时推送 `{ steering, followUp }` |

队列里存的是**文本**；图片在内部队列另行规范化，`getSteeringMessages()` 只返回文本（源码 `_steeringMessages.push(text)`）。

```ts
import type { AgentSession } from "@earendil-works/pi-coding-agent";

declare const session: AgentSession;

session.subscribe((event) => {
  if (event.type === "queue_update") {
    console.log(event.steering.length, event.followUp.length);
  }
});
```

## 读取历史的三条途径

| 途径 | 内容 | 用途 |
|---|---|---|
| `session.messages` | `agent.state.messages` 的实时引用（只读） | 快速读取当前对话；改历史走 `SessionManager`，之后 `refreshContext()` |
| `sessionManager.getEntries()` | append-only 全树，含被放弃分支、custom、compaction、label、usage | 落库、审计、导出 |
| `sessionManager.getBranch()` | 从 root 到当前 leaf 的活动路径 | 确认当前分支 |
| `sessionManager.buildSessionContext().messages` | 应用压缩与 `context_edit` 后的模型可见消息 | 发请求前的上下文 |
| `sessionManager.getLeafId()` / `getEntry(id)` | 当前叶子 id / 指定条目 | 定位、分支、去重 |

```ts
import type { AgentSession } from "@earendil-works/pi-coding-agent";

declare const session: AgentSession;

const live = session.messages;
const raw = session.sessionManager.getEntries();
const branch = session.sessionManager.getBranch();
const modelContext = session.sessionManager.buildSessionContext().messages;
const leafId = session.sessionManager.getLeafId();
```

**`message_end` 期间 leaf 还是上一条**：事件在 `appendMessage` 之前派发（测试 `after message_end a subscriber sees the new leaf one microtask later, an extension handler still sees the previous leaf`），要条目 id 就推迟到 `agent_settled` 之后，或在微任务后读取。**`getEntries()` 会包含已放弃分支**：直接倒给模型会带回旧内容，应用 `buildSessionContext()`。

## 关键规则

- **steering 与 follow-up 都是队列，不是中断。** 底层 `runLoop` 在每次 LLM 调用前取 steering；只有在当前运行本来会停止时才取 follow-up（官方源码 `packages/agent/src/agent-loop.ts`）。
- **运行中 `prompt()` 的普通文本必须带 `streamingBehavior`。** 否则 reject；这是防止"第二次请求悄悄另起一轮"的硬约束。例外有两个，都排在 streaming 检查之前：`prompt("/cmd")` 命中扩展命令时直接执行并 resolve；文本被 `input` 处理器返回 `handled` 时直接 resolve（测试 `a prompt() sent during a run resolves without streamingBehavior when an extension command or an input handler takes it`）。服务端把外部输入原样传给 `prompt()` 时，运行中的斜杠命令会立刻执行，不受队列约束；要让外部文本只走队列，不要把它原样交给 `prompt()`：宿主自己解析命令，或在调用前拒掉以 `/` 开头的输入（斜杠派发的顺序见 [C02](C02-prompt-templates.md)）。
- **`steer()` / `followUp()` 的返回值是 `"queued"` 或 `"handled"。** 扩展可以在 `input` 事件里吞掉输入，此时返回 `"handled"`；普通输入返回 `"queued"`。
- **`clearQueue()` 是取回，不是丢弃。** 它返回两个数组并清空队列，同时发 `queue_update`；中止后想"把消息还给编辑器"就用它。
- **`session.messages` 是 `agent.state.messages` 的实时引用，不是副本。** 把它当只读：直接 push/修改会改到 Agent 的实时状态，却不写进 `SessionManager`，下一次投影又会被覆盖。要改历史用 `SessionManager`，之后 `session.refreshContext()` 才把投影反映到 Agent state（测试 `session.messages is the live agent state array, not a copy`）。
- **不要在空闲时用 `steer()` / `followUp()` 预排队。** 下一次 `prompt()` 会把它们排在新提示词之后：旧 steer 成为最后一条 user 消息，模型很可能回答它；follow-up 还会额外多跑一轮 assistant（多一次模型调用与计费）。空闲时直接 `prompt()`；确实要丢弃旧队列用 `clearQueue()`（测试 `steer() while idle queues behind the next prompt()`、`followUp() while idle adds an extra model round after the next prompt()`）。
- **follow-up 会产生额外回合。** follow-up 消息进入后，即使当前没有工具调用，也会再请求一次模型；因此它适合"跑完再做"，不适合"顺便加一句"。

## 踩坑

| 症状 | 根因 | 解法 |
|---|---|---|
| 运行中 `prompt()` 报 `already processing` | 没有 `streamingBehavior` | 用 `steer()` / `followUp()`，或传 `{ streamingBehavior }` |
| 空闲时先 `steer()` 再 `prompt()`，模型回答的是旧插话 | 队列排在新提示词之后，旧消息成为最后一条 user 消息 | 空闲时直接 `prompt()`；要丢弃旧队列先 `clearQueue()` |
| 手动 `compact()` 期间 `prompt()` 报 `Cannot submit a prompt while compaction is in progress` | `prompt()` 在排队前检查压缩状态；只对普通文本，已注册的扩展命令不受影响 | 等 `compact()` 结束；或改用 `steer()`（它不检查该状态） |
| `steer()` 之后模型没反应 | 消息要等当前工具调用结束才投递 | 等当前回合结束；急着打断用 `abort()` |
| `followUp()` 迟迟不执行 | 当前运行还有工具调用或 steering | 等运行停止；或 `abort()` 后 `clearQueue()` |
| `pendingMessageCount` 一直不降 | 消息要等当前助手回合/工具调用结束才投递 | 等运行结束；或 `clearQueue()` 取回 |
| `message_end` 里 `getLeafId()` 是上一条 | 事件先于 `appendMessage` | 推迟到 `agent_settled` 后读取 |
| `getEntries()` 里出现旧分支内容 | 全树读取，不是活动分支 | 用 `getBranch()` / `buildSessionContext()` |
| `getSteeringMessages()` 里没有图片 | 队列 API 只返回文本 | 图片在投递时规范化，不要从队列反推 |
| `steer("/cmd")` 抛错 | 注册过的扩展命令不能被排队 | 空闲时用 `prompt()`；运行中用普通文本 |

## 相关

- 中止运行与 `abort()`：[F04](F04-abort-session.md)
- 会话替换后的队列去向：[F02](F02-session-runtime.md)
- 把队列接到 SSE / WebSocket：[E06](E06-streaming-events.md)
- `AgentSession` 的逐成员 API：[sdk_doc/02](../sdk_doc/02-agent-session.md)
- 事件全集：[sdk_doc/04](../sdk_doc/04-events.md)