# 07 · ExtensionAPI 速查

> 适用 1.8.0 ｜ 何时读：写扩展时要查 `pi.*` 有没有某个方法、`pi.on` 每个事件的载荷与返回值、`ctx` 上能拿到什么 ｜ 核对来源：`dist/core/extensions/types.d.ts`、`dist/core/extensions/runner.d.ts`、`dist/core/extensions/loader.d.ts`、`docs/extensions.md`、`src/core/extensions/runner.ts`、`validation/src/22-sdk-ext-loader.test.ts`、`validation/src/07-extensions.test.ts`、`validation/src/03-hooks.test.ts`

## 目标与常见误区

`ExtensionAPI`（扩展工厂拿到的 `pi`）是 pi 的扩展面：它可以注册工具、命令、provider、MCP 服务器与虚拟模型，往会话里追加条目，订阅 41 个事件，并在事件处理器里拿到三类上下文。它和订阅通道的区别是：扩展处理器会被逐个 `await`，可以改写和拦截（见 [04](04-events.md)）。

三个最容易带错的假设：

- **`pi` 在会话替换后还能用**。宿主通过 `bindExtensions({ commandContextActions })` 接入运行时后，`ctx.newSession()` / `ctx.fork()` / `ctx.switchSession()` 会让旧 `pi` 与旧 `ctx` 全部失效（测试 `a captured pi and ctx throw stale after ctx.newSession()`、`a captured pi and ctx throw stale after ctx.fork()`、`a captured pi and ctx throw stale after ctx.switchSession()`）；`session.reload()` 不需要那种接入，同样让它们失效（测试 `a captured pi and ctx throw stale after session.reload()`）。之后再访问会抛含 `stale` 的错误，见 [E02](../scenarios/E02-extension-basics.md)。从未接入 `commandContextActions` 时这些 ctx 方法是返回 `{ cancelled: false }` 的空操作（测试 `ctx.newSession() is a no-op when the host binds no commandContextActions`）。
- **终端 UI 方法在无界面时可用**。SDK 默认无界面：未注入 `uiContext` 时 `ctx.ui.confirm()` 恒为 `false`，`ctx.ui.select()` / `ctx.ui.input()` 返回 `undefined`，`ctx.hasUI` 为 `false`，`ctx.mode` 是 `"print"`（测试 `without a bound UI, ctx.ui.confirm() resolves false and ctx.hasUI is false`；测试 `headless UI resolves select and input to undefined and reports mode print`）。
- **`pi.on` 的处理器返回值都无所谓**。`tool_call`、`tool_result`、`message_end`、`before_agent_start`、`context` 等事件会使用处理器的返回值；返回错形状会静默失效。

## `ExtensionAPI` 成员

| 分组 | 成员 | 签名摘要 |
|---|---|---|
| 事件 | `on` | 41 个重载，见下表；返回 `() => void` 反订阅 |
| 注册 | `registerTool` | `(tool: ToolDefinition<TParams, TDetails, TState>) => void`；工具立刻对模型可见 |
| 注册 | `registerCommand` | `(name, { description?, getArgumentCompletions?, handler }) => void`；重名带 `:1` 后缀 |
| 注册 | `registerProvider` | `(provider: Provider)` 或 `(name, config: ProviderConfig)` |
| 注册 | `unregisterProvider` | `(name) => void`，移除模型并还原被覆盖的内置模型 |
| 注册 | `registerMcpServer` / `unregisterMcpServer` / `getMcpServers` | `(name, config) => void`；`getMcpServers()` 返回扩展**注册**的服务器（`RegisteredMcpServer[]`，含 `name` / `config` / `extensionPath`），不含连接状态 |
| 注册 | `registerVirtualModel` / `unregisterVirtualModel` | `(model) => void`；`(provider, id) => void` |
| 注册 | `registerFlag` / `getFlag` | `(name, { type: "boolean" \| "string", default?, description? })`；`getFlag(name)` |
| 注册 | `registerShortcut` | `(shortcut, { description?, handler }) => void`，终端界面专属 |
| 注册 | `registerMessageRenderer` | `(customType, renderer) => void`；渲染 `CustomMessageEntry`，终端界面专属 |
| 注册 | `registerEntryRenderer` | `(customType, renderer) => void`；渲染 `CustomEntry`，终端界面专属 |
| 注册 | `registerToolRenderer` | `(resolver) => void`，终端界面专属 |
| 注册 | `registerMarkdownTransformer` | `(transformer, options?) => void`；默认作用在 user / assistant / thinking，终端界面专属 |
| 消息 | `sendMessage` | `(message, { triggerTurn?, deliverAs?: "steer" \| "followUp" \| "nextTurn" }) => void` |
| 消息 | `sendUserMessage` | `(content, { deliverAs?, expandPromptTemplates? }) => void`；空闲时总会发起一轮 |
| 消息 | `appendEntry` | `(customType, data?) => void`；只写会话，不进模型上下文 |
| 消息 | `appendUsage` | `(record) => void`；记录本会话不携带的用量（子 agent 等） |
| 会话 | `setSessionName` / `getSessionName` | `(name) => void`；`() => string \| undefined` |
| 会话 | `setLabel` | `(entryId, label) => void`；书签与分支导航用 |
| 会话 | `exec` | `(command, args, options?) => Promise<ExecResult>`；受管理的子进程执行 |
| 查询 | `getCommands` | `() => SlashCommandInfo[]`；`/` 命令与模板、skill 命令的清单 |
| 查询 | `getActiveTools` / `getAllTools` / `setActiveTools` | `() => string[]`；`() => ToolInfo[]`；`(names) => void` |
| 查询 | `getSettings` | `() => Settings`；合并后的显式设置，不填默认值 |
| 查询 | `getThinkingLevel` / `setThinkingLevel` | `() => ThinkingLevel`；`(level) => void`，按模型能力截断 |
| 查询 | `setModel` | `(model: Model<any>) => Promise<boolean>`；无凭据返回 `false` |
| 事件 | `events` | `EventBus`；扩展间通信总线 |

## `pi.on` 事件与载荷

41 个事件：12 个共享事件 + 29 个扩展专属事件。另有 11 个事件只走 `session.subscribe`，`pi.on` 没有它们的重载。分组与时序见 [04](04-events.md)，这里只列载荷与返回值。

| 事件 | 载荷要点 | 返回值 |
|---|---|---|
| `project_trust` | `{ cwd }`，第二参数是 `ProjectTrustContext`。只在 CLI 启动流程里派发；SDK 的 `reload({ resolveProjectTrust })` 只调用回调、不派发它，见 [B04](../scenarios/B04-project-trust.md) | `{ trusted: "yes" \| "no" \| "undecided", remember? }` |
| `resources_discover` | `{ cwd, reason: "startup" \| "reload" }` | `{ skillPaths?, promptPaths?, themePaths? }` |
| `session_start` | `{ reason: "startup" \| "reload" \| "new" \| "resume" \| "fork", previousSessionFile? }` | — |
| `session_info_changed` | `{ name: string \| undefined }` | — |
| `session_before_switch` | `{ reason: "new" \| "resume", targetSessionFile? }` | `{ cancel? }` |
| `session_before_fork` | `{ entryId, position: "before" \| "at" }` | `{ cancel?, skipConversationRestore? }` |
| `session_before_compact` | `{ preparation, branchEntries, customInstructions?, reason, willRetry, signal }` | `{ cancel?, compaction? }` |
| `session_compact` | `{ compactionEntry, fromExtension, reason, willRetry }` | — |
| `session_compact_failed` | `{ reason, errorMessage?, aborted, willRetry, fromExtension }` | — |
| `session_shutdown` | `{ reason: "quit" \| "reload" \| "new" \| "resume" \| "fork", targetSessionFile? }` | — |
| `mcp_servers_change` | `{ servers: RegisteredMcpServer[] }` | — |
| `session_before_tree` | `{ preparation, signal }` | `{ cancel?, summary?, customInstructions?, replaceInstructions?, label? }` |
| `session_tree` | `{ newLeafId, oldLeafId, summaryEntry?, fromExtension? }` | — |
| `context` | `{ messages: AgentMessage[] }`，不含系统消息 | `{ messages? }` |
| `context_with_system` | `{ messages }`，完整 transcript（含系统消息） | `{ messages? }`，原样作为请求 |
| `cache_warming_decision` | `{ warmCost, missCost, continuationProbability, action: "warm" \| "stop" }` | `{ action? }` |
| `before_provider_request` | `{ payload: unknown }` | 替换后的 payload |
| `before_provider_headers` | `{ headers }`，原地改 | 忽略 |
| `after_provider_response` | `{ status, headers }` | — |
| `provider_stream_event` | `{ provider, api, model, data }` | — |
| `before_agent_start` | `{ messageType: "user" \| "custom", prompt?, images?, message?, systemPrompt, systemPromptOptions }` | `{ systemPrompt?, message? }` |
| `agent_start` | `{}` | — |
| `agent_end` | `{ messages }` | — |
| `agent_before_settle` | `{ entries, continue, context, outcome }` | `{ entries?, continue? }` |
| `agent_settled` | `{ aborted }` | — |
| `ui_prompt_start` | `{ reason: "ui_prompt", kind, title? }` | — |
| `ui_prompt_end` | `{ reason: "ui_prompt", kind, title? }` | — |
| `turn_start` | `{ turnIndex, timestamp }` | — |
| `turn_end` | `{ turnIndex, message, toolResults, messageEntryId, toolResultEntryIds, entries, continue, context, outcome }` | `{ entries?, continue? }` |
| `message_start` | `{ message }` | — |
| `message_update` | `{ message, assistantMessageEvent }` | — |
| `message_end` | `{ message }` | `{ message? }`，同 role 替换 |
| `tool_execution_start` | `{ toolCallId, toolName, args, parentToolCallId? }` | — |
| `tool_execution_update` | `{ toolCallId, toolName, args, partialResult, parentToolCallId? }` | — |
| `tool_execution_end` | `{ toolCallId, toolName, result, isError, durationMs?, parentToolCallId? }` | — |
| `model_select` | `{ model, previousModel, source: "set" \| "cycle" \| "restore" }` | — |
| `thinking_level_select` | `{ level, previousLevel }` | — |
| `tool_call` | `{ toolCallId, toolName, input, parentToolCallId? }`，`input` 可原地改 | `{ block?, reason?, terminate? }` |
| `tool_result` | `{ toolCallId, toolName, input, content, structuredContent?, details, isError, usage?, parentToolCallId? }` | `{ content?, details?, structuredContent?, isError?, usage? }` |
| `user_bash` | `{ command, excludeFromContext, cwd }` | `{ operations }` 或 `{ result }` |
| `input` | `{ text, images?, source: "interactive" \| "rpc" \| "extension", streamingBehavior? }` | `{ action: "continue" }` / `{ action: "transform", text, images? }` / `{ action: "handled" }` |

## 处理器拿到的 `ctx`

`ExtensionContext`（所有事件处理器）：

| 成员 | 类型 / 签名 | 说明 |
|---|---|---|
| `ui` | `ExtensionUIContext` | 用户交互；无界面时是空实现 |
| `mode` | `"tui" \| "rpc" \| "json" \| "print"` | 当前运行模式 |
| `hasUI` | `boolean` | 由是否注入了 `uiContext` 对象决定（测试注入的是一个没有任何方法的空对象），与 `mode` 无关：注入后即使 `mode: "print"` 也为 `true`；SDK 默认未注入时为 `false`（测试 `an injected uiContext makes ctx.hasUI true in print mode; without one it stays false`） |
| `cwd` | `string` | 当前工作目录 |
| `sessionManager` | `ReadonlySessionManager` | 只读会话状态（条目、分支、叶子、header） |
| `modelRegistry` | `ModelRegistry` | 模型目录与凭据解析 |
| `model` | `Model<any> \| undefined` | 当前模型 |
| `scopedModels` | `readonly ScopedModel[]` | 本会话作用域的模型集合 |
| `thinkingLevel` | `ThinkingLevel \| undefined` | 当前推理档位 |
| `isIdle()` | `() => boolean` | 运行中（含工具执行）恒为 `false` |
| `isProjectTrusted()` | `() => boolean` | 项目级信任是否生效 |
| `signal` | `AbortSignal \| undefined` | 当前运行的取消信号 |
| `abort()` | `() => void` | 中止当前操作 |
| `hasPendingMessages()` | `() => boolean` | 是否有排队消息 |
| `shutdown()` | `() => void` | 请求优雅退出 |
| `getContextUsage()` | `() => ContextUsage \| undefined` | 上下文用量 |
| `compact()` | `(options?) => void` | 触发压缩（不等待） |
| `getSystemPrompt()` | `() => string` | 当前系统提示词 |

`ExtensionToolContext` 在之上加：`tools: readonly AgentTool[]`、`executeTool(name, args, options?): Promise<AgentToolCallOutcome>`（工具失败不抛异常，返回 `isError`）。

`ExtensionCommandContext` 在之上加了七个方法。`getSystemPromptOptions()` 总是可用；其余六个由宿主在 `bindExtensions({ commandContextActions })` 里接入，从未接入过时都是空操作，不报错、不换会话、不重跑工厂（`dist/core/extensions/runner.js` 的 `bindCommandContext`；测试 `without commandContextActions the six session methods of the command context are no-ops`）：

| 方法 | 未接入时 | [F02](../scenarios/F02-session-runtime.md) 骨架里的接法 |
|---|---|---|
| `waitForIdle()` | 立即返回 `undefined` | `runtime.session.waitForIdle()` |
| `newSession(options?)` | 返回 `{ cancelled: false }` | `runtime.newSession()` |
| `fork(entryId, options?)` | 返回 `{ cancelled: false }` | `runtime.fork()` |
| `navigateTree(targetId, options?)` | 返回 `{ cancelled: false }` | `runtime.session.navigateTree()` |
| `switchSession(sessionPath, options?)` | 返回 `{ cancelled: false }` | `runtime.switchSession()` |
| `reload()` | 返回 `undefined` | `runtime.session.reload()` |

CLI 的三种模式会自己接入；`createAgentSession` 和 `createAgentSessionRuntime` 都不会，要宿主自己传，首次绑定和之后每次替换会话都要传（测试 `wired to an AgentSessionRuntime, the six command-context methods work after the initial bind and after every replacement`）。再次 `bindExtensions()` 时不传这个字段不会清除上一次接入的动作，所以"不传就是空操作"只对从未接入过的会话成立（测试 `a later bindExtensions() without commandContextActions keeps the actions of an earlier bind`）。

`ReplacedSessionContext` 再加异步版的 `sendMessage(...)` / `sendUserMessage(...)`，供 `withSession` 回调使用。

## `ExtensionUIContext` 成员

| 分组 | 成员 | 无界面时的取值 |
|---|---|---|
| 对话框 | `select` / `confirm` / `input` / `editor` / `custom` | `confirm` 恒 `false`；`select` / `input` / `editor` / `custom` 返回 `undefined` |
| 通知与状态 | `notify` / `setStatus` / `setWorkingMessage` / `setWorkingVisible` / `setWorkingIndicator` / `setHiddenThinkingLabel` / `setTitle` | no-op |
| 组件与编辑器 | `setWidget` / `setFooter` / `setHeader` / `pasteToEditor` / `setEditorText` / `getEditorText` / `addAutocompleteProvider` / `setEditorComponent` / `getEditorComponent` | no-op；`getEditorText()` 返回 `""`，`getEditorComponent()` 返回 `undefined` |
| 主题与展开 | `theme` / `getAllThemes` / `getTheme` / `setTheme` / `getToolsExpanded` / `setToolsExpanded` | `theme` 是默认主题；`getAllThemes()` 为 `[]`，`getTheme()` 为 `undefined`，`setTheme()` 返回 `{ success: false, error: "UI not available" }`，`getToolsExpanded()` 为 `false` |
| 终端输入 | `onTerminalInput` | 返回空的反订阅 |

## 扩展工厂的形态

| 形态 | 写法 | 加载为 |
|---|---|---|
| 内联裸函数 | `(pi) => { ... }` | `<inline:1>` |
| 内联命名 | `{ name: "audit", factory, hidden?, replaceable?, builtin? }` | `<inline:audit>` |
| 扩展文件 | `export default function (pi: ExtensionAPI) { ... }` | 该文件路径 |
| 内置扩展 | `{ name: "codemode", factory, replaceable: true, builtin: true }` | `builtin:codemode` |

扩展文件必须 default-export **一个**函数；`export default [..]` 或 `export default {..}` 会被报 `Extension does not export a valid factory function`（测试 `an extension file must default-export one factory; arrays and objects are rejected`；函数形态可加载见测试 `additionalExtensionPaths load .ts extension files even when noExtensions is set`）。`{ name, path, factory }` 这种带路径的对象形态不存在：路径由 `additionalExtensionPaths`、设置 `extensions` 或自动发现给出。

```ts
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

export default function (pi: ExtensionAPI): void {
  pi.on("session_start", async (_event, ctx) => {
    ctx.ui.notify("Extension ready.", "info");
  });

  pi.registerCommand("hello", {
    description: "Say hello",
    handler: async (args, ctx) => {
      ctx.ui.notify(`Hello ${args || "world"}`, "info");
    },
  });
}
```

## 关键规则

- **事件全集必须与 [04](04-events.md) 的 12 / 11 / 29 分组一致**。本表只补载荷与返回值；时序、派发顺序和"订阅通道收不到"的判断不在本表重复。
- **处理器按扩展加载顺序、再按注册顺序逐个 `await`**。`pi.on` 返回的反订阅只移除那一个处理器（测试 `extension handlers are awaited in registration order; subscribers are not awaited`；测试 `handlers run in extension load order and in registration order within one extension`；测试 `pi.on returns an unsubscribe function that removes only that registration`）。
- **工厂函数是加载期执行**。不要在工厂里启动进程、定时器或连接；资源放到 `session_start` / `session_shutdown`。
- **异步工厂会被等待**。工厂返回 `Promise` 时，pi 等它 resolve 后才进入 `session_start`（测试 `an async extension factory is awaited before session_start runs`）。
- **`registerTool` 可在运行期调用**。工具立刻出现在 `pi.getAllTools()` 并可按名激活；`registerProvider` / `registerVirtualModel` / `registerMcpServer` 在加载期调用时排队到 runner 绑定后生效。
- **`tool_result` 整体替换 `content` 时 `structuredContent` 会被丢掉**。要保留就一并返回 `structuredContent`。
- **`tool_call` 里原地改 `event.input` 后不再做 schema 校验**。想拦截用 `{ block: true, reason }`。
- **`message_end` 的替换必须同 role**。替换后的消息会原样进入会话历史（`agent-session.ts` 的 `_replaceMessageInPlace` 先改 `event.message`，随后 `appendMessage`），不只是影响本次请求。
- **`setActiveTools` 忽略未知与 `hidden` 工具**。`codemode` / `deferred` 暴露的工具即使不激活也仍可被嵌套调用。
- **`getSettings()` 返回显式合并的设置，不填默认值**。内存版里未设置的字段是 `undefined`（测试 `pi.getSettings() returns explicit settings; unset fields stay undefined in an in-memory manager`）；默认值查 `dist/core/settings-defaults.d.ts`。

## 踩坑

| 症状 | 根因 | 解法 |
|---|---|---|
| `Extension does not export a valid factory function` | 文件导出数组、对象或非函数 | `export default function (pi: ExtensionAPI)` |
| 扩展注册的工具/命令在运行期不见了 | `replaceable: true` 的被同名非替换扩展挤掉 | 改独立名字，或让替换方只注册独占名 |
| 在 `session.subscribe` 里监听 `tool_call` 永不触发 | 29 个扩展专属事件只在 `pi.on` 派发 | 写成内联扩展工厂，见 [04](04-events.md) |
| `pi.setModel()` 返回 `false` 且模型没变 | 该 provider 没配凭据 | 先 `registerProvider` / `setRuntimeApiKey`，或换有凭据的模型 |
| `/cmd` 里 `pi.sendUserMessage()` 没有效果 | 命令经 `prompt()` 派发时该调用被静默丢弃 | 用 `pi.sendMessage(..., { triggerTurn: true })` |
| `pi.on(...)` 处理器返回数字导致类型报错 | 箭头函数把 `push()` 的返回值当处理器返回值 | 改成带花括号的块体函数 |
| 扩展里的 `ctx.ui.confirm()` 永远 `false` | 无界面时 UI 是空实现 | `bindExtensions({ uiContext })` 注入宿主实现，见 [D04](../scenarios/D04-confirm-destructive.md) |
| 旧 `ctx` 报含 `stale` 的错误 | 会话替换 / reload 后旧上下文失效 | 在 `withSession` 回调里取新上下文，跨边界只传普通数据 |
| 扩展里调 `ctx.newSession()` / `ctx.switchSession()` / `ctx.fork()` / `ctx.navigateTree()` 没有效果，也不报错 | 宿主没有在 `bindExtensions({ commandContextActions })` 里接入运行时，这些方法是空操作 | 传入 `commandContextActions`，映射见 [F02](../scenarios/F02-session-runtime.md)；或改成宿主直接调：`newSession` / `fork` / `switchSession` 在 `AgentSessionRuntime` 上，`waitForIdle` / `navigateTree` / `reload` 在 `runtime.session` 上 |
| 工厂里启动的连接在会话之间残留 | 工厂在加载期执行，可能早于任何会话 | 资源移到 `session_start` / `session_shutdown` |

## 相关

- 事件时序与分组：[04](04-events.md)
- 扩展基础与装载：[E02](../scenarios/E02-extension-basics.md) ｜ 资源加载器选项：[08](08-resource-loader.md)
- 工具定义：[D01](../scenarios/D01-custom-tool.md) ｜ 工具拦截：[E01](../scenarios/E01-tool-intercept.md)
- 生命周期钩子：[E04](../scenarios/E04-lifecycle-hooks.md)