# 12 · SessionManager 速查

> 适用 1.8.0 ｜ 何时读：要持久化 / 恢复会话、在条目树里分叉导航、往会话写自定义状态，或查 `SessionManager` 某个方法叫什么 ｜ 核对来源：`dist/core/session-manager.d.ts`、`src/core/session-manager.ts`（含 `sdk.ts` 的初始条目）、`docs/session-format.md`、`examples/sdk/11-sessions.ts`、`validation/src/04-sessions.test.ts`、`validation/src/23-sdk-storage-settings.test.ts`、`validation/src/27-storage-compaction.test.ts`

## 目标与常见误区

`SessionManager` 是会话历史的**权威**，不是"一条条消息的数组"。它保存一个 append-only 的条目树：`id` / `parentId` 组成分支，`leaf` 指向当前位置；发给模型的上下文是"从叶子回溯到根"的投影，并在这里应用压缩与上下文编辑。

最常见的三个错误假设：

- 改 `session.agent.state.messages` 以为能改历史。它编译通过但运行无效，下次请求仍从 `SessionManager` 重建。
- 以为 `getEntries()` 里只有消息。实际有 11 种条目，模型、档位、压缩、标签、自定义状态各占一种。
- 以为新建后 `getSessionFile()` 指向的文件已经存在。文件只在出现第一条 user / assistant 消息时才创建；模型与档位条目先留在内存里。

## 数据模型

会话头（JSONL 第一行）：

| 字段 | 类型 | 含义 |
|---|---|---|
| `type` | `"session"` | 固定值 |
| `version` | `number?` | 当前 `CURRENT_SESSION_VERSION = 3`；旧文件加载时自动迁移 |
| `id` | `string` | 会话 ID，`create` / `inMemory` 的 `options.id` 可指定；只允许字母数字与 `-_.`，且必须以字母数字开头和结尾 |
| `timestamp` | `string` | ISO 8601 |
| `cwd` | `string` | 会话创建时的工作目录。只有 `open()` 用它恢复；`inMemory(…, entries)` 不用它 |
| `parentSession` | `string?` | 分叉来源的会话文件路径 |

条目基类 `SessionEntryBase` 是 `{ type, id, parentId, timestamp }`；`parentId` 为 `null` 即一个树根。11 种条目：

| `type` | 额外字段 | 进入模型上下文？ |
|---|---|---|
| `message` | `message: AgentMessage`（system / user / assistant / toolResult / custom 等） | 是 |
| `model_change` | `provider`、`modelId` | 否，决定当前模型 |
| `thinking_level_change` | `thinkingLevel` | 否，决定当前档位 |
| `usage` | `kind`、`provider`、`model`、`usage: Usage`、`note?` | 否，只计入 token / 成本统计 |
| `compaction` | `summary`、`firstKeptEntryId`、`tokensBefore`、`details?`、`usage?`、`fromHook?`、`systemMessage?` | 是（摘要 + 可选提示词检查点） |
| `branch_summary` | `fromId`、`summary`、`details?`、`usage?`、`fromHook?` | 是（`branchSummary` 消息） |
| `custom` | `customType`、`data?` | 否，给扩展存状态 |
| `custom_message` | `customType`、`content`、`display`、`details?` | 是（`custom` 消息） |
| `context_edit` | `targetId`、`replacement: { content } \| null` | 修改或省略目标条目的贡献 |
| `label` | `targetId`、`label: string \| undefined` | 否，书签 / 标记 |
| `session_info` | `name?` | 否，会话显示名 |

树与分支：追加总是把新条目挂到当前叶子下；`branch(id)` 只移动叶子，旧分支仍然在文件里，可以用 `getBranch(id)` 重新走。`resetLeaf()` 后追加会产生新的根，所以一个会话文件可以有多棵树（`getTree()` 返回多个根节点）。

## 创建与打开

| 静态方法 | 持久化 | 行为 |
|---|---|---|
| `create(cwd, sessionDir?, options?)` | 是 | 新会话。`sessionDir` 缺省时由 `getDefaultAgentDir()`（`PI_CODING_AGENT_DIR` 或 `~/.pi/agent`）推导 `sessions/<编码后的 cwd>/`；这个静态方法**没有 `agentDir` 参数**（`createAgentSession` 才会把它的 `agentDir` 传给 `getDefaultSessionDir(cwd, agentDir)`）。会话文件 `<sessionDir>/<timestamp>_<id>.jsonl`，但首条 user / assistant 消息前不落盘 |
| `inMemory(cwd?, options?, entries?)` | 否 | `getSessionFile()` 为 `undefined`，`getSessionDir()` 为空串。传 `entries`（`FileEntry[]`）即恢复；header 放在最前时沿用原会话 ID。**cwd 取第一个参数，缺省 `process.cwd()`，不从 header 恢复** |
| `open(path, sessionDir?, cwdOverride?)` | 是 | 打开已有 JSONL，`cwd` 取自 header（`cwdOverride` 可覆盖）；`sessionDir` 只影响之后 `/new` 类操作 |
| `continueRecent(cwd, sessionDir?)` | 是 | 打开该目录最近的会话，没有就新建 |
| `forkFrom(sourcePath, targetCwd, sessionDir?, options?)` | 是 | 新 ID、新文件、`cwd` 目标目录、`parentSession` 指向源文件，条目原样复制；源文件必须是有效会话 |
| `findById(cwd, id, sessionDir?)` | — | 只按 header 找精确 ID，返回路径或 `undefined` |
| `list(cwd, sessionDir?, onProgress?, signal?)` | — | `Promise<SessionInfo[]>`，按活动时间排序；`SessionInfo` 含 `path/id/cwd/name?/created/modified/messageCount/firstMessage` |
| `listAll(...)` | — | 跨全部项目目录列出 |

带 `options` 的构造（`create` / `inMemory` / `forkFrom`）共用 `NewSessionOptions`：只有 `id?` 与 `parentSession?`；`open` 的第三个参数是 `cwdOverride`，不是 options。**没有 `SessionManagerOptions` 这个类型**。另外 `navigateTree` 不在 `SessionManager` 上；它是扩展命令上下文的 `ctx.navigateTree()`，最终落到 `branch()` / `branchWithSummary()`，见 [07](07-extensions-api.md)。

每会话一个目录时把 `sessionDir` 传成租户目录即可。注意 SDK **不会**替你读设置里的 `sessionDir`：CLI 入口在 `src/main.ts` 里读取并传给 `SessionManager`，SDK 宿主必须自己读 `settingsManager.getSessionDir()` 再传入。

## 公开成员

| 分组 | 成员 | 说明 |
|---|---|---|
| 身份 | `getCwd()` / `getSessionId()` / `getSessionFile()` | 工作目录、ID、当前文件（内存会话为 `undefined`） |
| | `getSessionDir()` / `getCustomSessionDir()` / `usesDefaultSessionDir()` | 新会话文件放哪；`usesDefaultSessionDir()` 说的是有没有传自定义会话目录，传了就是 `false`，不比较两个路径是否相同（据源码 `dist/core/session-manager.js`） |
| | `isPersisted()` | 是否写盘 |
| | `setSessionFile(path)` | 切换到另一个会话文件；文件不存在时新建且延迟落盘 |
| | `newSession(options?)` | 清空条目、换 ID、重置叶子；返回新文件路径（内存会话为 `undefined`） |
| 追加 | `appendMessage(message)` | 接受 pi-ai 的 `Message` 或 `CustomMessage` / `BashExecutionMessage`；返回条目 ID |
| | `appendModelChange(provider, modelId)` / `appendThinkingLevelChange(level)` | 记录选择，不进入上下文 |
| | `appendUsage(kind, provider, model, usage, note?)` | 记录不计入上下文的用量，返回条目对象 |
| | `appendCompaction(summary, firstKeptEntryId, tokensBefore, details?, fromHook?, usage?)` | `firstKeptEntryId` 传 `null` 表示不保留任何旧条目（写入自身 ID） |
| | `appendCustomEntry(customType, data?)` | 自定义状态，不进入上下文 |
| | `appendCustomMessageEntry(customType, content, display, details?)` | 注入会进入上下文的消息 |
| | `appendSessionInfo(name)` | 设置显示名（换行会被压成空格） |
| | `appendContextEdit(targetId, replacement)` | `replacement` 为 `null` 是省略，`{ content }` 是只替换内容 |
| | `appendLabelChange(targetId, label)` | `undefined` / 空串清除标签 |
| 读取 | `getLeafId()` / `getLeafEntry()` | 当前叶子 |
| | `getEntry(id)` / `getChildren(parentId)` | 未知 ID 返回 `undefined` / `[]` |
| | `getLabel(id)` / `getSessionName()` | 最新标签 / 最新名称 |
| | `getBranch(fromId?)` | 从指定条目（缺省为叶子）回溯到根，返回根 → 叶顺序；未知 ID 返回 `[]` |
| | `getEntries()` / `getEntryCount()` / `getHeader()` | 全量条目（浅拷贝）、条目数、header |
| | `getTree()` | `SessionTreeNode[]`，带子节点与解析后的标签 |
| 上下文 | `buildContextEntries()` | 压缩感知的活动条目列表（含压缩条目、保留区间） |
| | `buildSessionProjection()` | 同上，但保留每条目的来源并应用 `context_edit` |
| | `buildSessionContext()` | 最终发给模型的 `{ messages, thinkingLevel, model }` |
| 导航 | `branch(id)` | 移动叶子；未知 ID 抛 `Entry ... not found` |
| | `resetLeaf()` | 叶子置空，下一次追加成为新的根 |
| | `branchWithSummary(id \| null, summary, details?, fromHook?, usage?)` | 移动叶子并追加 `branch_summary`（`fromId` 是原叶子） |
| | `createBranchedSession(leafId)` | 新文件只含该路径；**manager 本身被改写成这个新会话**，路径外的条目从内存索引里消失 |
| 内部 | `_persist(entry)` | 声明为公开但只应内部使用；手工调用会绕过索引与回滚 |

## 持久化行为

- **同步写盘，没有 `flush()`**：每次 `appendXXX()` 立即 `appendFileSync`（第一次则整文件创建）；写失败会回滚内存里的条目与叶子并抛错。文件在追加后立刻可读（测试 `a persistent session file is written only once a user or assistant message exists`）。
- **写入失败会从 `prompt()` 冒出来**：`message_end` 里的 `appendMessage()` 没有捕获，`prompt()` 直接 reject 写入抛出的原始错误。文件只读（`EACCES`）已实测；`ENOSPC` / `EDQUOT` 没有真实写满磁盘，而是在同一条写入边界上注入对应错误码验证的。这次运行的 user / assistant 没有进入 `SessionManager`（条目与叶子回滚），agent 侧只留下一个 `stopReason: "error"` 的空回复；下一次按 `SessionManager` 重建就会忘记它（测试 `a session-file write failure rejects prompt() while the SessionManager keeps its old entries`）。把这类错误视为会话不可继续：记录原始错误、不要在同一会话重试，从 `SessionManager` 重建或新建会话。
- **读取端跳过坏行**：`parseSessionEntries` / `loadEntriesFromFile` 跳过无法解析的行；`open()` 只在 header 无效时抛 `Session file is not a valid pi session`。截断最后一行只丢最后一条；中间损坏会让其后的 `parentId` 悬空，`open()` 仍成功而 `buildSessionContext()` 只剩能回溯到根的片段（测试 `opening a session whose final JSONL line is truncated drops that entry without an error`、`a corrupt middle line in a session file orphans later entries in the projection`）。服务端不要假设“文件能打开 = 历史完整”。
- **第一条 user / assistant 消息才创建文件**：`model_change`、`thinking_level_change`、system 提示词等 setup 条目先只在内存；因此"打开又关闭不聊天"不会留下空文件（据 `docs/session-format.md`）。
- **初始选择条目**：`createAgentSession()` 为新会话写一条 `model_change`（有模型时）和一条 `thinking_level_change`；续接旧会话只补缺失的 `thinking_level_change`（`src/core/sdk.ts`）。一次运行通常以 `model_change, thinking_level_change, message(system), message(user), message(assistant)` 开头。
- **用户内容不总是文本块数组**：`prompt()` 写入的用户消息是 `[{ type: "text", text }]`（可再拼图片块）；`appendMessage()` 原样保存调用方给的 `content`，字符串或数组都行，不替你规范化。解析时不要假设一定是裸字符串或一定是数组。
- **JSONL 一行一个条目**，header 在第一行。`parseSessionEntries(text)` 解析成 `FileEntry[]`；`loadEntriesFromFile` / `findMostRecentSession` 在模块里导出（供测试），但包主入口不导出。
- **没有导入 / 导出方法**：要存进自己的数据库，就保存 `getHeader()` + `getEntries()`（它们是纯 JSON 值）；恢复用 `SessionManager.inMemory(cwd, undefined, [header, ...entries])`，其中 `cwd` 是你显式给的工作目录。

```ts
import type { AssistantMessage } from "@earendil-works/pi-ai";
import { SessionManager } from "@earendil-works/pi-coding-agent";

declare const assistantReply: AssistantMessage; // 真实项目里来自 session.messages 或模型回复

const manager = SessionManager.inMemory(process.cwd());
const first = manager.appendMessage({ role: "user", content: "first turn", timestamp: Date.now() });
manager.appendMessage(assistantReply);
manager.appendLabelChange(first, "checkpoint");
manager.appendCustomEntry("host.state", { phase: "review" });

manager.branch(first);
manager.appendMessage({ role: "user", content: "try another direction", timestamp: Date.now() });

const tree = manager.getTree();          // 一个根、两条子分支
const branch = manager.getBranch();      // 根 → 当前叶子
const context = manager.buildSessionContext(); // messages + thinkingLevel + model
console.log(tree.length, branch.length, context.messages.length);
```

恢复一个外部保存的会话：

```ts
import assert from "node:assert/strict";
import type { SessionHeader, SessionEntry } from "@earendil-works/pi-coding-agent";
import { SessionManager } from "@earendil-works/pi-coding-agent";

declare const header: SessionHeader;
declare const entries: SessionEntry[];
declare const workingDir: string; // 该会话现在的工作目录；inMemory 不会从 header 恢复 cwd

const restored = SessionManager.inMemory(workingDir, undefined, [header, ...entries]);
assert.equal(restored.getSessionId(), header.id);
const leaf = restored.getLeafId();
const context = restored.buildSessionContext();
console.log(leaf, context.messages.map((message) => message.role));
```

## 关键规则

- **历史只走 SessionManager**。发给模型的上下文由 `buildSessionContext()` 从叶子重建；改 `agent.state.messages` 不会改下一次请求，也不会改会话文件。
- **条目 append-only**。没有"修改 / 删除条目"的 API；要撤销某条对模型的影响，追加 `context_edit`（`replacement: null` 即省略），原始条目和审计仍在。
- **分支是移动叶子，不是复制**。`branch(id)` 后旧分支仍然存在；`createBranchedSession()` 才会把它裁掉，并且会改写 manager 自身。
- **自定义状态用 `custom` 条目**。它不进模型上下文；需要在模型上下文里出现时用 `custom_message`。
- **`getEntries()` 返回浅拷贝**。条目对象与消息内容仍共享引用，不要原地改它们然后指望持久化层感知。
- **额外用量在 `usage` 条目；普通 token / 成本在 assistant 消息的 `usage` 字段**。`usage` 条目只承载不属于某条 assistant 消息的调用（如 cache warm），`buildSessionContext()` 会忽略它。

## 踩坑

| 症状 | 根因 | 解法 |
|---|---|---|
| 改了 `session.agent.state.messages`，下一次请求又变回去 | SessionManager 才是权威 | 用 `appendMessage` / `context_edit`，或替换整个 `sessionManager` |
| `sessionFile` 有路径但 `existsSync` 为 false | 首条 user / assistant 消息前不落盘 | 判断 `existsSync`，不要把路径当"已保存" |
| 追加后进程被杀，最后一条可能丢失 | 每次 append 是同步写，但文件系统缓存未刷盘 | 需要更强持久性时在 `agent_settled` 后自己做 fsync / 备份 |
| `createBranchedSession()` 之后 `getEntry()` 找不到原来的兄弟分支 | 它把 manager 改写成只含所选路径的新会话 | 需要保留旧会话就先 `getEntries()` 快照，或从旧文件重新 `open()` |
| `branch(id)` 抛 `Entry ... not found` | ID 不在当前 manager 的索引里（例如没先 `open` 旧文件） | 用 `getEntry(id)` 确认；从文件恢复后再分支 |
| 在 `message_end` 里 `getLeafId()` 拿到上一条 | 事件先于 `appendMessage` | 推迟到 `agent_settled` 后读，见 [04](04-events.md) |
| `entry_appended` 收不到普通消息 | 该事件只对扩展写入的条目触发 | 增量落库改用 `agent_settled` 后读 `getEntries()`，见 [F01](../scenarios/F01-session-persistence.md) |
| 服务端把会话写进了 `~/.pi` | `SessionManager.create(cwd)` 没有 `agentDir` 参数，缺省目录由 `getDefaultAgentDir()`（`PI_CODING_AGENT_DIR` 或 `~/.pi/agent`）决定 | 显式传租户 `sessionDir`，或一律 `inMemory` 由宿主落库；`createAgentSession` 会把自己的 `agentDir` 传给默认目录 |
| `prompt()` 抛 `EACCES` / `ENOSPC` / `EDQUOT`，但 `session.messages` 里已有这次运行 | `message_end` 的 `appendMessage()` 抛出；`SessionManager` 已回滚条目与叶子 | 视为会话不可继续；从 `SessionManager` 重建或新建，不要在同一会话重试 |
| 会话文件能打开，恢复后历史却少了 | 读取跳过损坏行；中间损坏让后续 `parentId` 悬空 | 落库前核对条目数与 `getLeafId()` 可回溯，或用 `inMemory` + 自己的事务存储 |
| 从数据库恢复后 `getSessionId()` 是新的 | 只传了 `getEntries()`；没有 header 时 `inMemory` 会新建一个 header | 把 header 放在 `entries` 最前，会话 ID 才是原来的 |
| 从数据库恢复后 `getCwd()` 是宿主进程的启动目录 | `inMemory` 的 cwd 从不取自 header；省略第一个参数就是 `process.cwd()` | 显式传该会话现在的工作目录。只有 `open()` 才沿用 header 里的 cwd |

## 相关

- 存到自己的库、恢复与增量落库：[F01](../scenarios/F01-session-persistence.md)
- 新建 / 切换 / 分叉会话与重绑定：[F02](../scenarios/F02-session-runtime.md)
- `AgentSession` 的只读 `sessionManager` 与 `session.messages`：[02](02-agent-session.md)
- 设置项的默认值与写入行为：[13](13-settings-manager.md)