# F01 · 会话持久化与恢复

> 适用 1.8.0 ｜ 何时读：要把对话存进自己的数据库、从历史恢复会话，或发现会话文件出现在意料之外的位置 ｜ 核对来源：`dist/core/session-manager.d.ts`、`src/core/session-manager.ts`、`docs/session-format.md`、`docs/sessions.md`、`examples/sdk/11-sessions.ts`、`validation/src/04-sessions.test.ts`、`validation/src/15-scenario-f.test.ts`、`validation/src/27-storage-compaction.test.ts`

## 目标与常见误区

三个最容易带错的假设：

- **以为会话只在内存里。** 不传 `sessionManager` 时，`createAgentSession` 会建一个持久化的 `SessionManager`，把会话以 JSONL 文件写进 `<agentDir>/sessions/<编码后的 cwd>/`；不传 `agentDir` 时 agent 目录就是 `~/.pi/agent`（测试 `createAgentSession without a sessionManager stores the session under the agentDir it was given` 确认会话文件跟随传入的 `agentDir`）。
- **以为会话一创建就有文件。** `sessionFile` 在创建时已有值，但文件要等第一条 user 或 assistant 消息才写出来；只有模型、档位、系统提示这些设置条目的会话不会落盘。
- **以为 `getEntries()` 就是发给模型的历史。** 它是 append-only 的整棵树，包含被放弃的分支、自定义条目和压缩前的原始消息；模型上下文是 `buildSessionContext()` 对活动分支的投影。

这篇讲清三件事：文件版与内存版的差别、把条目存进自己数据库并在之后恢复的做法、树与压缩对"历史"的影响。

## 三种创建方式

| 方法 | 用途 | 落盘 | 要点 |
|---|---|---|---|
| `SessionManager.create(cwd, sessionDir?, { id, parentSession })` | 新建文件版会话 | 是，延迟到首条对话消息 | 不传 `sessionDir` 就按 `getDefaultAgentDir()`（`PI_CODING_AGENT_DIR` 或 `~/.pi/agent`）推导 `sessions/…`；这个静态方法没有 `agentDir` 参数 |
| `SessionManager.inMemory(cwd?, options?, entries?)` | 不落盘；从外部条目恢复 | 否 | `entries` 可带 `SessionHeader`，此时 id 以 header 为准。**cwd 只取第一个参数**（省略即 `process.cwd()`），不从 header 恢复 |
| `SessionManager.open(path, sessionDir?, cwdOverride?)` | 打开现有 JSONL | 是 | cwd 取自 header；要换目录时用 `cwdOverride` |
| `SessionManager.continueRecent(cwd, sessionDir?)` | 续最近一个会话 | 是 | 没有则新建 |
| `SessionManager.forkFrom(sourcePath, targetCwd, sessionDir?, options?)` | 把别的目录的会话复制到当前目录 | 是 | 新 id、`parentSession` 指向源文件 |
| `SessionManager.list(cwd, sessionDir?)` / `listAll()` | 列出会话元数据 | — | 返回 `SessionInfo`，含首条消息摘要 |

文件版与内存版的核心差别是 `persist` 标志；`isPersisted()` 可查询。`AgentSessionRuntime` 用同一个规则决定 `/new` 之后是文件版还是内存版（见 [F02](F02-session-runtime.md)）。

## 存进自己的数据库

一次运行产生的条目（测试 `a fresh persistent session writes model_change and thinking_level_change before the system message`、`a run with one tool call emits the documented event sequence and ends with agent_settled`）：`model_change`、`thinking_level_change`、`message(system)`、`message(user)`、`message(assistant)`；有工具调用时还会有 `message(toolResult)`。用户内容在 `prompt()` 路径下是文本块数组；直接 `appendMessage()` 则原样保存调用方给的 `content`（字符串也可以，测试 `SessionManager.appendMessage stores a caller-supplied string content unchanged`）。

**保存什么**：`SessionHeader` + **全部** `SessionEntry`。不要按 `type` 过滤：`compaction`、`context_edit`、`branch_summary`、`custom`、`custom_message`、`usage`、`label`、`session_info` 都影响重建或审计。JSONL 就长这样（`docs/session-format.md`）：

```text
{"type":"session","version":3,"id":"<uuid>","timestamp":"...","cwd":"/work"}
{"type":"model_change","id":"a1b2c3d4","parentId":null,"timestamp":"...","provider":"anthropic","modelId":"..."}
{"type":"thinking_level_change","id":"b2c3d4e5","parentId":"a1b2c3d4","timestamp":"...","thinkingLevel":"off"}
{"type":"message","id":"c3d4e5f6","parentId":"b2c3d4e5","timestamp":"...","message":{"role":"system","content":"","sections":{...},"timestamp":1733234400000}}
{"type":"message","id":"d4e5f6a7","parentId":"c3d4e5f6","timestamp":"...","message":{"role":"user","content":[{"type":"text","text":"hi"}],"timestamp":1733234401000}}
{"type":"message","id":"e5f6a7b8","parentId":"d4e5f6a7","timestamp":"...","message":{"role":"assistant","content":[{"type":"text","text":"hello"}],"stopReason":"stop","timestamp":1733234402000}}
```

这是 `createAgentSession` 一次正常运行的真实顺序：`model_change`、`thinking_level_change` 先于 system 消息（测试 `a fresh persistent session writes model_change and thinking_level_change before the system message`、`a tool-less persistent session's system entry carries no toolsAdded field`）。`toolsAdded` 只在工具集变化时出现在 system 消息上；上面这个没有工具变化的示例没有该字段。

**什么时候取**：在 `agent_settled` 之后读 `sessionManager.getEntries()` 做增量。不要在 `message_end` 里取条目 id：`appendMessage` 在事件之后执行，那一刻 `getLeafId()` 还是上一条（测试 `after message_end a subscriber sees the new leaf one microtask later, an extension handler still sees the previous leaf`）。也不要依赖 `entry_appended`：它只对扩展写入的条目触发，普通 user / assistant 消息不触发（测试 `entry_appended announces extension-written entries but not ordinary messages`）。

```ts
import type { AgentSession, SessionEntry } from "@earendil-works/pi-coding-agent";

declare const session: AgentSession;
declare function persist(entries: SessionEntry[]): Promise<void>;

const saved = new Set<string>();
session.subscribe((event) => {
  if (event.type !== "agent_settled") return;
  const fresh = session.sessionManager.getEntries().filter((entry) => !saved.has(entry.id));
  if (fresh.length === 0) return;
  // Fire-and-forget is not durable; enqueue into your own writer with retry.
  void persist(fresh).then(() => {
    for (const entry of fresh) saved.add(entry.id);
  });
});
```

**恢复**：把 header 和条目一起传给 `SessionManager.inMemory`，再把这个 manager 传给 `createAgentSession`。只恢复一部分条目会得到一条被截断的历史；把 messages 直接赋给 `session.agent.state.messages` 不会替换持久上下文，`SessionManager` 才是权威。

读取端同样是**宽容**的。`open()` 会跳过无法解析的行：最后一行被截断只丢那一条；中间一行损坏会让其后的条目 `parentId` 悬空，`open()` 仍成功，但 `buildSessionContext()` 只剩能回溯到根的那段（测试 `opening a session whose final JSONL line is truncated drops that entry without an error`、`a corrupt middle line in a session file orphans later entries in the projection`、`a session file with an invalid header throws instead of opening partially`）。只有 header 本身无效时才抛 `Session file is not a valid pi session`。所以“文件能打开”不等于“历史完整”：落库或恢复前核对 `getEntries().length` 与文件行数、确认 `getLeafId()` 能回溯，或把 `inMemory` 配合自己的事务存储使用。直接把手动解析的 `entries` 传给 `inMemory` 不会补上缺失的父条目——悬空的 `parentId` 同样会让投影只剩可达的后缀（同一测试文件）。

```ts
import assert from "node:assert/strict";
import type { FileEntry, SessionEntry, SessionHeader } from "@earendil-works/pi-coding-agent";
import { SessionManager } from "@earendil-works/pi-coding-agent";

declare const agentDir: string; // 新建的租户目录：既是 agent 目录，也是这个会话现在的工作目录
declare function loadSession(id: string): { header: SessionHeader; entries: SessionEntry[] };

const stored = loadSession("session-id");
const entries: FileEntry[] = [stored.header, ...stored.entries];
// The first argument is the working directory from now on; the header's own cwd is not restored.
const sessionManager = SessionManager.inMemory(agentDir, undefined, entries);
assert.equal(sessionManager.getSessionId(), stored.header.id);
```

header 存在时 `options.id` 会被忽略，恢复出的 id 就是 header 里的 id。**cwd 不会跟着 header 恢复**：上面第一个参数就是这个会话之后的工作目录，省略它就是 `process.cwd()`。服务端把它传成该会话现在应使用的目录（通常是新建的租户目录）；传错不会报错，但 `read` / `bash` 的相对路径会落到宿主进程的启动目录上。

要从文件恢复直接 `SessionManager.open(path)`。`open` 与 `inMemory` 在这一点上相反：它会读入并迁移旧版本（当前 `CURRENT_SESSION_VERSION` 为 3，v1/v2 在加载时自动迁移，据 `docs/session-format.md`），并且**会**沿用 header 里的 cwd，除非传 `cwdOverride`（测试 `SessionManager.inMemory takes cwd from its first argument (default: process.cwd()), never from the restored header; open() does take it from the header`）。

## 分支与树

`branch(entryId)` 只移动 leaf，不删除任何条目；下一次 append 成为该条目的子节点。`getTree()` 返回完整树，`getBranch()` 返回 root 到当前 leaf 的活动路径，`createBranchedSession(leafId)` 把这条路径复制成一个新文件（内存版则直接替换当前会话的条目）。

```ts
import { SessionManager } from "@earendil-works/pi-coding-agent";

declare const manager: SessionManager;

const leaf = manager.getLeafId();
if (leaf) {
  manager.branch(leaf);
  manager.appendMessage({ role: "user", content: [{ type: "text", text: "new direction" }], timestamp: Date.now() });
}
const activePath = manager.getBranch();
const tree = manager.getTree();
```

`buildSessionContext()` 在活动路径上应用压缩：最新的 `compaction` 条目替换它之前的消息，`firstKeptEntryId` 之后的条目保留；`context_edit` 只改模型看到的内容，不改原始条目。分叉的原子操作（带摘要）是 `branchWithSummary()`，会话级的 `/fork` 归 [F02](F02-session-runtime.md)。

## 自定义条目与业务状态

扩展用 `pi.appendEntry(customType, data)` 写 `custom` 条目：它持久化、能通过 `entry_appended` 被订阅者看到，但**不进模型上下文**。要进上下文，用 `pi.sendMessage(...)` 或 `sendCustomMessage`，它写 `custom_message`，`buildSessionContext()` 会把它作为 `custom` 角色消息交给 `convertToLlm()` 转成 user 消息（测试 `custom entries stay out of model context while custom messages enter it`）。

```ts
import type { ExtensionFactory } from "@earendil-works/pi-coding-agent";

declare function snapshot(): unknown;
declare function restore(state: unknown): void;

const stateKeeper: ExtensionFactory = (pi) => {
  pi.on("session_start", (_event, ctx) => {
    const latest = ctx.sessionManager
      .getEntries()
      .filter((entry) => entry.type === "custom" && entry.customType === "biz.state")
      .at(-1);
    if (latest?.type === "custom") restore(latest.data);
  });
  pi.on("agent_settled", () => {
    pi.appendEntry("biz.state", snapshot());
  });
};
```

## 关键规则

- **服务端要么用 `inMemory`，要么给 `create(cwd, sessionDir)` 显式传目录。** 默认目录由 `getDefaultAgentDir()` 决定（`PI_CODING_AGENT_DIR` 或 `~/.pi/agent`）；`createAgentSession` 会把自己的 `agentDir` 传给默认的 `SessionManager`，所以传了临时 `agentDir` 的会话文件不会落到家目录。`PI_CODING_AGENT_SESSION_DIR` 只有 CLI 入口读取，SDK 不认。
- **不要在第一条对话消息之前断言文件存在。** `_persist()` 只有在条目里出现 user 或 assistant 消息时才创建文件；这样只打开不聊天不会留下垃圾文件（源码注释）。
- **增量落库以 `agent_settled` 为界。** `prompt()` 在它之后 resolve；此时本次运行的消息与工具结果都已 append，且 leaf 已前移。
- **持久化写入失败不是模型错误。** `message_end` 里的 `appendMessage()` 没有捕获：写入抛错时异常会冒到 `prompt()`，这次运行的 user / assistant 没有进入 `SessionManager`（条目与叶子回滚），agent 侧只留下一个 `stopReason: "error"` 的空回复。文件只读（`EACCES`，测试 `a session-file write failure rejects prompt() while the SessionManager keeps its old entries`）；`ENOSPC` / `EDQUOT` 没有真实写满磁盘，而是在同一条写入边界上注入对应错误码验证的（测试 `a simulated ENOSPC or EDQUOT from the session file write follows the same path as a read-only file`）。宿主应把这类错误视为会话不可继续：记录原始错误、不要在同一会话上重试，从 `SessionManager` 重建或新建会话。
- **`getEntries()` 是全树，`getBranch()` 是活动路径，`buildSessionContext()` 是模型视图。** 三者用途不同；把全量 entries 直接倒给模型会带上废弃分支与原始压缩前消息。
- **恢复时 header 与 entries 成对出现，cwd 要另外传。** header 只决定 id 与版本；缺 header 时 `inMemory` 会新建一个，原有 id 丢失（源码 `_loadEntries`）。cwd 不在 header 的恢复范围里：`inMemory` 取第一个参数，省略时是 `process.cwd()`；只有 `open()` 才从 header 读 cwd。
- **会话文件包含完整提示词、工具参数与工具输出。**（测试 `a persisted session writes a version 3 JSONL header and reopens through SessionManager.open`）；落库前按敏感数据对待，不要原样暴露给终端用户。

**进程在工具运行中途退出，会话文件停在带工具调用的那条 assistant 消息上。** assistant 消息在它的工具调用执行之前就写进了会话文件；工具还没返回时进程没了，文件里就没有这次调用的工具结果。SDK 重开会话时不补：下一次请求把它原样发给模型，后面直接跟着新的用户消息（测试 `when the process died while a tool was running, the reopened session sends the tool call that has no result as it is, until the host adds a result for it`）。要求工具调用后面必须紧跟工具结果的 provider 会拒绝这样的请求（据 provider 的接口约定，未实测）。续跑之前自己补上：给那条没有结果的调用追加一条 `isError: true` 的 toolResult 消息，下一次请求里它就排在 assistant 消息后面（同一测试）；或者用 `appendContextEdit(assistantEntryId, null)` 把那条 assistant 消息整个从上下文里省略掉：`assistantEntryId` 是那条消息写进会话之后的条目 id（`getEntries()` 里 `type === "message"` 那一条的 `id`），不是工具调用的 `call.id`，传错了会抛 `Entry … not found`（见 [12](../sdk_doc/12-session-manager.md)；据 `dist/core/session-manager.js`，未实测）。

## 踩坑

| 症状 | 根因 | 解法 |
|---|---|---|
| 没传 `agentDir` 也没传 `sessionManager`，会话写进了 `~/.pi/agent/sessions` | 默认 agent 目录在家目录，默认会话目录在它下面 | 传临时 `agentDir`，或 `SessionManager.inMemory` / 显式 `sessionDir` |
| 创建后 `existsSync(session.sessionFile)` 为 `false` | 文件延迟到首条 user / assistant 消息 | 以首条对话消息为界；不要用文件存在判断会话可用 |
| 恢复后模型只看到最近几条消息 | 只恢复了压缩后的条目，或忽略了 `compaction` / `context_edit` | 保存并恢复全部条目，交给 `buildSessionContext()` 投影 |
| 业务状态写进 `custom` 条目后模型完全不知道 | `custom` 不进模型上下文 | 需要模型看见时用 custom message（`pi.sendMessage`） |
| `message_end` 里保存的条目 id 总是少一条 | `appendMessage` 在事件之后执行 | 在 `agent_settled` 后读 `getEntries()` 增量 |
| `prompt()` 抛 `EACCES` / `ENOSPC`，但 `session.messages` 里已有这次运行 | `message_end` 的 `appendMessage()` 抛出；`SessionManager` 回滚条目与叶子 | 视为会话不可继续；从 `SessionManager` 重建或新建，不要在同一会话重试 |
| 会话文件能打开，恢复后历史却少了 | 读取跳过损坏行；中间损坏让后续 `parentId` 悬空 | 落库前核对条目数与叶子可回溯，或用 `inMemory` + 自己的事务存储 |
| 会话历史里出现两个同名分支或旧内容 | 用了 `getEntries()` 当上下文 | 用 `getBranch()` / `buildSessionContext()` |
| 恢复出的会话里，`read` / `bash` 的相对路径解析到了宿主代码目录 | `inMemory` 省略了 cwd，它是 `process.cwd()`；header 里的 cwd 不会被用来恢复 | 显式传该会话现在的工作目录（通常是新建的租户目录） |
| 用 `AgentSessionRuntime.switchSession()` 打开时报 cwd 不存在 | `open()` 沿用 header 里的 cwd，而那个目录已被删除或改名；`open()` 本身不校验，runtime 会 | 传 `cwdOverride`，或用 `forkFrom()` 复制到现有目录 |
| `forkFrom()` 出来的分支会话落在了默认 agent 目录下面 | 没传 `sessionDir` 时它用目标 cwd 的默认会话目录（据类型声明），而默认会话目录在默认 agent 目录下面 | 传 `sessionDir`；传了之后分支文件就在那个目录里（测试 `when the process died while a tool was running, the reopened session sends the tool call that has no result as it is, until the host adds a result for it` 里断言了文件位置） |
| 从数据库恢复后 `prompt()` 不带历史 | 只把 messages 赋给了 `session.agent.state.messages` | 恢复 `SessionManager` 并用它创建会话 |
| 重启后续跑会话，provider 报工具调用缺结果，或者模型重做一遍已经做过的事 | 进程退出时工具还在运行，会话里留下一条没有工具结果的 assistant 消息，SDK 不补 | 续跑前给那条调用追加一条 `isError: true` 的 toolResult，或用 `context_edit` 省略它（见"自定义条目与业务状态"末尾的说明） |

## 相关

- `SessionManager` 的 API 全表与条目类型：[sdk_doc/12](../sdk_doc/12-session-manager.md)
- 新建 / 切换 / 分叉 / 导入会话：[F02](F02-session-runtime.md)
- 会话与 cwd 的关系：[A05](A05-custom-cwd.md)
- 最小启动里的会话默认值：[A01](A01-minimal-startup.md)