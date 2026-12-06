# E02 · 扩展基础

> 适用 1.8.0 ｜ 何时读：第一次写扩展，或要决定某段逻辑该放宿主代码、订阅监听器还是扩展 ｜ 核对来源：`docs/extensions.md`（包内，最权威）、`examples/sdk/06-extensions.ts`、`examples/extensions/`（79 个示例）、`dist/core/extensions/types.d.ts`、`src/core/extensions/runner.ts`、`validation/src/07-extensions.test.ts`

## 目标与常见误区

扩展是 pi 的唯一拦截点。只有它能改写发给模型的内容、在工具执行前拦下调用、在请求发出前换掉提示词。订阅监听器只能看。

三个最常见的误解：

- **以为扩展一加载就"活了"**。工厂函数在加载时执行，但此时还没有会话；扩展真正开始工作是在 `session.bindExtensions()` 派发 `session_start` 之后。
- **以为扩展里的 UI 调用会有人应答**。SDK 会话默认没有界面，`ctx.ui.confirm()` 恒返回 `false`。
- **以为扩展抛异常会 crash**。异常被捕获后交给 `onError`；没绑定监听时它被静默丢弃。

## 两种装载方式

**内联工厂**：写在宿主代码里，随 `DefaultResourceLoader` 的 `extensionFactories` 传入。二开服务里推荐这种，扩展随代码走、随代码测。

```ts
import { createAgentSession, DefaultResourceLoader, type ExtensionFactory, ModelRuntime, SessionManager, SettingsManager } from "@earendil-works/pi-coding-agent";

declare const agentDir: string;
declare const modelRuntime: ModelRuntime;

const audit: ExtensionFactory = (pi) => {
  pi.on("session_start", () => {
    // Resources live from session_start to session_shutdown, not in the factory body.
  });
  pi.on("tool_call", (event) => {
    console.log(`[audit] ${event.toolName} ${JSON.stringify(event.input)}`);
    return undefined;
  });
};

const settingsManager = SettingsManager.inMemory({}, { projectTrusted: false });
const resourceLoader = new DefaultResourceLoader({
  cwd: agentDir,
  agentDir,
  settingsManager,
  noExtensions: true,
  extensionFactories: [{ name: "audit", factory: audit }],
});
await resourceLoader.reload();

const { session } = await createAgentSession({
  cwd: agentDir,
  agentDir,
  modelRuntime,
  resourceLoader,
  tools: [],
  sessionManager: SessionManager.inMemory(agentDir),
  settingsManager,
});
await session.bindExtensions({ mode: "print", onError: (error) => console.error(error.extensionPath, error.event, error.error) });
```

`extensionFactories` 的每一项可以是函数，也可以是 `{ name, factory, hidden?, replaceable?, builtin? }`。`name` 出现在诊断和启动输出里；`replaceable: true` 表示别的扩展注册了同名工具或命令时让位，而不是冲突报错——CLI 内置的 codemode、tool_search、MCP 扩展就是这样声明的，你可以用自己的实现替换它们。

**扩展文件**：默认导出一个工厂函数的 `.ts` 文件，由 pi 用 jiti 在加载期编译执行。默认发现路径是 `~/.pi/agent/extensions/`、`<cwd>/.pi/extensions/` 和设置里的 `extensions` 列表；也可以用 `additionalExtensionPaths` 指定。

```ts
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

export default function (pi: ExtensionAPI): void {
  pi.on("agent_start", () => {
    console.log("agent started");
  });
}
```

扩展文件里 pi 会把 `@earendil-works/pi-ai` 映射到一个附加了 TypeBox 的视图，所以文件内可以 `import { Type } from "@earendil-works/pi-ai"`；同一段代码放进宿主工程用 tsc 编译就会失败，宿主代码要从 `typebox` 导入。需要人工审批的扩展还要注意：pi 对不信任目录下的扩展文件是拒绝加载的（见 [B04](B04-project-trust.md)）。

## 工厂里能注册什么

| API | 用途 | 二开常用度 |
|---|---|---|
| `pi.on(event, handler)` | 订阅 29 个扩展专属事件与 12 个共享事件，见 [04-events](../sdk_doc/04-events.md) | 高 |
| `pi.registerTool(definition)` | 注册模型可调用的工具，见 [D01](D01-custom-tool.md) | 高 |
| `pi.registerCommand(name, { description, handler })` | `/name` 斜杠命令 | 中 |
| `pi.registerProvider(name, config)` 或 `pi.registerProvider(provider)` | 运行时注册模型提供商，见 [H02](H02-custom-provider.md) | 中 |
| `pi.registerMcpServer` / `registerVirtualModel` | MCP 服务器、虚拟模型（路由） | 低 |
| `pi.appendEntry(customType, data)` | 往会话写一条不进模型上下文的持久条目 | 中 |
| `pi.sendMessage(...)` / `pi.sendUserMessage(...)` | 主动发起或插入消息 | 中 |
| `pi.setActiveTools` / `pi.setModel` / `pi.setThinkingLevel` | 运行时调整 | 中 |
| `pi.exec(command, args)` | 受管理的子进程执行 | 低 |
| `registerShortcut` / `registerFlag` / `registerMessageRenderer` / `registerEntryRenderer` / `registerToolRenderer` / `registerMarkdownTransformer` / `setWidget` 等 | 终端界面专属 | 无界面服务不用 |

完整签名见 [sdk_doc/07](../sdk_doc/07-extensions-api.md)。

## 处理器拿到的 `ctx`

三类上下文，后者继承前者：

| 上下文 | 谁拿到 | 多出的能力 |
|---|---|---|
| `ExtensionContext` | 所有事件处理器 | `ui`、`mode`、`hasUI`、`cwd`、只读的 `sessionManager`、`modelRegistry`、`model`、`signal`、`abort()`、`isIdle()`、`isProjectTrusted()`、`getContextUsage()`、`getSystemPrompt()`、`shutdown()` |
| `ExtensionToolContext` | 工具的 `execute()` | `tools`、`executeTool(name, args)`，用来嵌套调用别的工具 |
| `ExtensionCommandContext` | 命令的 `handler()` | `waitForIdle()`、`newSession()`、`fork()`、`switchSession()`、`navigateTree()`、`reload()`、`getSystemPromptOptions()` |

`ctx.isIdle()` 在运行启动阶段就已是 `false`（包括 `before_agent_start` 期间），在工具执行期间同样为 `false`。

## 生命周期与失效

1. 加载期：工厂函数执行，只应做注册，**不要**在这里启动进程、连接、定时器。加载可能发生在永远不会有会话的调用里。
2. `session_start`（`bindExtensions()` 触发，`reason` 为 `startup` / `reload` / `new` / `resume` / `fork`）：在这里初始化资源。
3. 运行期：各事件按 [04-events](../sdk_doc/04-events.md) 的顺序派发。
4. `session_shutdown`（`reason` 为 `quit` / `reload` / `new` / `resume` / `fork`）：释放资源。**直接 `session.dispose()` 不会派发它**，需要时在 `dispose()` 前手动派发。

会话被替换（运行时的 `newSession()` / `switchSession()` / `fork()`，或 `session.reload()`）后，旧的 `pi` 和 `ctx` 全部失效：再访问它们的属性会抛出含 `stale` 的错误（测试 `an extension ctx captured before runtime replacement throws stale afterwards`、`a captured pi and ctx throw stale after ctx.switchSession()`、`a captured pi and ctx throw stale after ctx.fork()`、`an extension context captured before reload() rejects use afterwards`、`the extension pi captured before reload() rejects use afterwards`）。续接逻辑要写进这些方法 `withSession` 回调提供的新上下文里，跨边界只传普通数据。注意这是扩展侧的 `ctx.newSession()` 等方法接上了宿主运行时之后的情形；没接时它们是空操作，见 [07](../sdk_doc/07-extensions-api.md)。

## 斜杠命令

`session.prompt("/greet hello world")` 会执行名为 `greet` 的命令处理器，参数是 `"hello world"`，**不会请求模型**。传 `{ expandPromptTemplates: false }` 可以关掉这个行为，让斜杠开头的文本原样发给模型。

命令里要发起一轮运行，用 `pi.sendMessage(message, { triggerTurn: true })`。经 `prompt("/cmd")` 触发的命令里调用 `pi.sendUserMessage()` 会**静默丢弃**：没有运行、没有消息、没有扩展错误（测试 `a command started through prompt() cannot start a run with pi.sendUserMessage; sendMessage with triggerTurn can`）。并且 `prompt("/cmd")` 不会等待命令里发起的那轮运行，它立刻返回。

## 关键规则

- **工厂里只做注册。** 工厂在加载期执行，可能发生在永远不会有会话的 `reload()` 里；资源放在 `session_start` / `session_shutdown`。
- **创建会话后立即 `await session.bindExtensions({ mode, onError })`。** 这是扩展真正开始工作的地方，也是扩展异常唯一的出口。
- **宿主代码从 `typebox` 导入 `Type`。** 只有扩展文件里才能用 pi 映射的旧写法。
- **面向外部输入的 `prompt()` 传 `{ expandPromptTemplates: false }`。** 否则斜杠开头的输入会匹配命令与模板。
- **命令里发起的运行以 `agent_settled` 为完成信号。** `prompt("/cmd")` 只等待命令处理器本身。
- **替换会话或 `reload()` 之后不要再用旧的 `pi` / `ctx`。** 续接逻辑写进 `withSession` 回调提供的新上下文里。

## 踩坑

| 症状 | 根因 | 解法 |
|---|---|---|
| 扩展注册的工具不存在、`session_start` 没触发 | 没调用 `bindExtensions()` | 创建会话后立即调用 |
| 确认框永远返回 `false`，危险工具全被拦 | 无界面时 `ctx.ui` 是空实现 | `bindExtensions({ uiContext })` 注入宿主实现，见 [D04](D04-confirm-destructive.md) |
| 扩展异常消失了 | 没有 `onError` 监听 | 绑定并把错误写进日志 |
| 工厂里启动的连接在会话之间残留或重复 | 工厂在加载期执行，可能早于任何会话 | 资源放到 `session_start` / `session_shutdown` |
| 替换会话后扩展报 `stale` | 旧运行时的 `pi` / `ctx` 已失效 | 在 `withSession` 回调里重新取上下文 |
| `/cmd` 里的 `pi.sendUserMessage()` 没有效果 | 命令经 `prompt()` 派发时该调用被丢弃 | 用 `pi.sendMessage(..., { triggerTurn: true })` |
| 命令里发起的运行在 `prompt()` 返回后还在跑 | `prompt("/cmd")` 只等待命令处理器本身 | 以 `agent_settled` 为完成信号，或直接 `prompt()` 普通文本 |
| 用户输入 `/xxx` 意外触发了有副作用的命令 | 任何斜杠开头的 prompt 都会尝试匹配命令 | 面向外部输入的调用传 `expandPromptTemplates: false` |
| 扩展文件里的 `import { Type } from "@earendil-works/pi-ai"` 在宿主工程编译不过 | 该导出只存在于 pi 给扩展文件的模块视图里 | 宿主代码从 `typebox` 导入 |
| `pi.on("agent_start", (e) => log.push(e))` 类型报错 | `push` 的数字返回值成了处理器返回值 | 改成块体函数 |

## 相关

- 事件全集与时序：[sdk_doc/04](../sdk_doc/04-events.md) ｜ API 全表：[sdk_doc/07](../sdk_doc/07-extensions-api.md)
- 拦截与改写工具调用：[E01](E01-tool-intercept.md) ｜ 生命周期各钩子的用法：[E04](E04-lifecycle-hooks.md)
- 加载扩展文件与内置扩展：[A06](A06-load-extensions.md)
