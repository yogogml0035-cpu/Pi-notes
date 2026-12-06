# D02 · 运行时增减工具与工具可见性

> 适用 1.8.0 ｜ 何时读：运行中要开关工具、让某些工具只供别的工具嵌套调用而不出现在模型面前，或排查"注册了却调用不到" ｜ 核对来源：`dist/core/agent-session.d.ts`（`getActiveToolNames` / `getCallableToolNames` / `getAllTools` / `setActiveToolsByName`）、`dist/core/extensions/types.d.ts`（`ToolExposure`、`defaultActive`、`ExtensionAPI` 的 `getActiveTools` / `setActiveTools`）、`dist/core/extensions/runner.js`（`getAllRegisteredTools`）、`dist/core/resource-loader.js`（冲突诊断）、`validation/src/02-tools.test.ts`、`validation/src/06-tool-selection.test.ts`、`validation/src/13-scenario-d.test.ts`、`validation/src/28-tools-edge-cases.test.ts`

## 目标与常见误区

1.x 的工具不是一个布尔集合，而是三层：

- **已注册**：存在工具注册表里（`getAllTools()`）。
- **激活 / 已声明**：会出现在发给模型的工具声明里（`getActiveToolNames()`）。
- **可调用**：别的工具能通过 `ctx.executeTool()` 调到（`getCallableToolNames()`、`ctx.tools`）。

"注册了"不等于"模型看得到"；"模型看得到"不等于"别的工具调得到"；"可调用"也不等于"已声明"。`exposure` 就是这三层之间的开关。运行时的增删只有"切换激活集合"这一种可靠手段；工具**没有注销 API**。

## exposure 的五个取值

| `exposure` | 注册时自动激活 | 声明给模型 | 可被 `ctx.executeTool()` 调用 | 用途 |
|---|---|---|---|---|
| `direct`（默认） | 是 | 激活时才声明 | 激活时 | 普通业务工具、给模型直接用的工具 |
| `model-only` | 是 | 激活时才声明 | **永不** | 编排型 / 需要对用户说话的工具，防止被别的工具代调 |
| `codemode` | 否 | 否（显式激活后可以） | 只要注册就可用 | 供 codemode 脚本调用；codemode 的描述里会列出它 |
| `deferred` | 否 | 否 | 只要注册就可用 | 同上，但不列在 codemode 描述里，由 `tool_search` 查找并激活 |
| `hidden` | 否 | 否 | 否 | 注册但不可达；用于撤回已注册工具（重新注册同名工具为 `hidden`） |

这张表的激活与可达形状由测试 `exposure decides declaration and ctx.executeTool reachability; hidden cannot be activated` 确认：`model-only` 工具出现在激活集合里但 `executeTool` 返回错误；`codemode` / `deferred` 不在激活集合里却可嵌套调用；`hidden` 即使被 `setActiveToolsByName` 点名也不激活。"codemode 在描述里列出工具、tool_search 负责 deferred、重注册为 hidden 即撤回"这些机制据 `docs/extensions.md`。

```ts
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

declare const pi: ExtensionAPI;

pi.registerTool({
  name: "lookup_user",
  label: "Lookup user",
  description: "Look up a user by id.",
  exposure: "codemode",
  parameters: Type.Object({ userId: Type.String() }),
  execute: async (_toolCallId, params) => ({
    content: [{ type: "text", text: `user ${params.userId}` }],
    details: {},
  }),
});

pi.registerTool({
  name: "ask_operator",
  label: "Ask operator",
  description: "Ask the human operator a question.",
  exposure: "model-only",
  parameters: Type.Object({ question: Type.String() }),
  execute: async (_toolCallId, params) => ({
    content: [{ type: "text", text: `asked: ${params.question}` }],
    details: {},
  }),
});
```

`defaultActive: false` 是另一条正交的开关：`direct` / `model-only` 工具注册时默认激活，加了这个字段就变成"注册但不激活"，直到名字出现在 `tools` 里（测试 `defaultActive: false keeps a tool registered but undeclared until named`）、`defaultTools` 里（测试 `a defaultTools entry activates a defaultActive: false extension tool`）或调用 `setActiveTools()`（测试 `a direct tool with defaultActive: false stays out until named`）。

## 运行时 API

| 目的 | `AgentSession` | 扩展里的 `pi` |
|---|---|---|
| 读激活集合（= 模型可见） | `getActiveToolNames(): string[]` | `getActiveTools(): string[]` |
| 读可调用集合 | `getCallableToolNames(): string[]` | 无同名方法；`ctx.tools` 是 `AgentTool[]` |
| 读全部注册工具（含 exposure） | `getAllTools(): ToolInfo[]` | `getAllTools(): ToolInfo[]` |
| 读单个定义 | `getToolDefinition(name): ToolDefinition \| undefined` | 无 |
| 替换激活集合 | `setActiveToolsByName(names: string[])` | `setActiveTools(names: string[])` |
| 注册工具 | 构造时 `customTools`，或扩展里注册 | `registerTool(definition)` |

`setActiveToolsByName()` / `setActiveTools()` 是**整体替换**，不是增删：只写 `["read"]` 会把所有扩展工具一起关掉。未知名字和 `hidden` 名字被忽略——所以工具名拼错不会报错，只会静默不生效。

```ts
import type { AgentSession } from "@earendil-works/pi-coding-agent";

declare const session: AgentSession;

export function enterReadOnlyMode(session: AgentSession): void {
  session.setActiveToolsByName(["read", "grep", "find", "ls"]);
}

export function enterSupportMode(session: AgentSession): void {
  session.setActiveToolsByName(["lookup_order", "refund_order", "read"]);
}
```

改动会重建系统提示词里的工具节，并在**下一个 agent turn** 发出请求时生效（测试 `pi.setActiveTools inside a tool call changes the tools declared on the next request` 确认工具执行中调用 `pi.setActiveTools(["beta"])` 时本次工具调用照常完成、同一轮的下一个请求只剩 `beta`；系统提示词的工具节由测试 `setActiveTools inside a tool call rebuilds the next request's system prompt tools section` 确认重建）。

`pi.registerTool()` 在扩展加载期和 `session_start` / 命令处理器里都能用（后者据 `docs/extensions.md`）；注册 `direct` 工具后立即可见，不需要 `reload()`（测试 `a tool registered in session_start becomes active without a reload` 确认 `session_start` 里的注册立即可见）。工具**没有** `unregisterTool`；要让它不可达，重新注册同名工具为 `exposure: "hidden"`（据 `docs/extensions.md`）。

## 白名单与 exposure 的交互

这是最容易踩的一处，因为 `tools` 有两种写法：

| 写法 | 效果 |
|---|---|
| `tools: ["probe"]`（普通名字） | 白名单：只保留这些名字。**它同时过滤掉未列出的 `codemode` / `deferred` 工具**，嵌套调用会得到 `Tool X not found` |
| `tools: ["+probe", "-bash"]`（只有 `+` / `-`） | 增删默认集合，不是白名单。未列出的 `codemode` / `deferred` 保持可调用 |

测试 `exposure decides what is declared, callable and reachable at all`：`tools: ["+probe", "-bash", "-read", "-edit", "-write"]` 时 `codemode` / `deferred` 工具仍在 `getCallableToolNames()` 里；换成普通名字白名单后它们不在可调用集合里，嵌套调用得到 `Tool X not found`（测试 `a tool outside the tools allowlist is not registered, whatever its exposure`）。若你的产品依赖"模型看不见但脚本能调"，用修饰符形式，或干脆不传 `tools` 再用 `setActiveTools` 收敛激活集合。

另一个方向：把 `codemode` 工具写进普通白名单会**激活**它，从而声明给模型。要它可调用但不可见，有两条路：在白名单里点名激活它，再 `setActiveToolsByName()` 把它移出声明集合，它仍在可调用集合里（测试 `a codemode-exposed tool listed in the allowlist is callable but not declared to the model`）；或者用修饰符形式，不点名的 codemode 工具不会激活但可调用（`without an allowlist a codemode-exposed tool is never active but stays callable`）。

## 关键规则

- **先决定"模型能不能看见"，再决定"能不能调"**。两者由 exposure + 激活集合共同决定；只改 `tools` 选项无法表达"仅嵌套调用"。
- **运行时切换只影响下一个 turn**。原因：工具声明随请求发送，已经发出的 assistant 消息和其中的调用在当前设计下无法改写。需要立即阻止残余调用时用 `tool_call` 拦截，见 [E01](E01-tool-intercept.md)。
- **`setActiveTools` 不做校验**。拼错的名字被静默忽略，`getActiveTools()` 才是事实；在切换后读回一次，别只看调用是否"没报错"。
- **同名工具的优先级分层，不是一律覆盖**。同一扩展内重复 `registerTool`：后注册替换先注册（`extension.tools` 是 Map）；跨扩展同名（都不是 `replaceable`）：**先加载者胜**，后来者只产生 `Tool "x" conflicts with <path>` 诊断，旧实现继续生效；`replaceable` 扩展与非 `replaceable` 扩展同名：`replaceable` 扩展整个不加载；扩展工具与内置工具同名：扩展工具替换内置工具；`customTools` 与扩展工具同名：`customTools` 胜出（在扩展工具之后写入注册表）。测试 `two extensions registering the same tool name keep the first implementation and report a conflict`、`a replaceable extension that shares a tool name with a normal extension is not loaded`、`re-registering the same tool name inside one extension replaces the earlier definition`、`customTools override an extension tool with the same name`、`an extension tool with a built-in tool's name replaces the built-in implementation`。
- **`model-only` 仍会自动激活**。如果不希望模型看到它，用 `codemode` / `deferred`，或设 `defaultActive: false` 并永不激活。

## 踩坑

| 症状 | 根因 | 解法 |
|---|---|---|
| 设置了 `exposure: "codemode"`，模型却说没有这个工具 | `codemode` 工具注册时不激活，不声明给模型 | 显式 `setActiveTools` 激活，或让 codemode / tool_search 去用 |
| 模型能直接调 `model-only` 工具，或反过来嵌套调用报 `Tool X not found` | `model-only` 会被激活但永不可调用；`codemode` 可调用但默认不声明 | 按上表选 exposure；需要两者兼得就用 `direct` |
| `setActiveTools(["reconcile"])` 之后工具全没了 | 它是整体替换，不是追加 | 传入完整的激活名字列表，或用 `getActiveTools()` 拼出目标集合 |
| 工具名拼错但没有任何报错，工具就是不可用 | 未知名字被静默忽略 | 切换后立刻 `getActiveTools()` / `getActiveToolNames()` 读回 |
| 用 `tools: ["read", "query_db"]` 后，codemode 脚本里的辅助工具报 not found | 普通名字白名单过滤了未列出的 `codemode` / `deferred` 工具 | 改用 `+name` / `-name` 形式，或不传 `tools` 再收窄激活集合 |
| 把 `codemode` 工具写进白名单后它反而出现在模型面前 | 白名单里的名字会被激活，激活即声明 | 不要在白名单里点名；注册后用 `setActiveToolsByName` 控制 |
| 运行中切了工具，当前这轮仍然调用了旧工具 | 切换只影响下一个请求 | 要拦下当前调用，写 `tool_call` 策略 |
| `pi.registerTool()` 注册的工具在会话里不存在 | 没调用 `bindExtensions()`，或工厂没被加载 | 见 [E02](E02-extension-basics.md)；`session_start` 里注册的工具不用 reload 就会激活（测试 `a tool registered in session_start becomes active without a reload`） |

## 相关

- 工具定义与 execute 写法：[D01](D01-custom-tool.md) ｜ 工具选择选项的完整规则：[A04](A04-tool-whitelist.md)
- `ToolDefinition` / `ToolInfo` 全表：[sdk_doc/06](../sdk_doc/06-tools.md) ｜ `pi.setActiveTools` 等注册方法：[sdk_doc/07](../sdk_doc/07-extensions-api.md)
- 拦截当前调用：[E01](E01-tool-intercept.md) ｜ 扩展基础：[E02](E02-extension-basics.md)
- 危险工具的人工审批：[D04](D04-confirm-destructive.md)