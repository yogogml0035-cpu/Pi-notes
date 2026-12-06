# 从 0.x 迁移到 1.x

> 适用 1.8.0 ｜ 何时读：你写过或读过 0.x 时代的 pi 代码，或者你要修改一段"看起来对但跑不起来"的 pi 代码 ｜ 核对来源：`pi-coding-agent/CHANGELOG.md`、`pi-agent-core/CHANGELOG.md`、`pi-ai/CHANGELOG.md`（0.83.0 之后的 Breaking Changes）、`validation/src/09-migration.test.ts`、各包 `dist/*.d.ts`

## 目标与常见误区

从 0.83.0 到当前基线，三个核心包的变更记录里有六十多条破坏性变更（按 `### Breaking Changes` 小节下的顶层条目数：`pi-coding-agent` 35、`pi-ai` 23、`pi-agent-core` 8；同一条变更会在多个包里各记一次）。这不是"改几个名字"级别的升级：入口换了、默认值换了、事件的含义也换了。所以**凭记忆写出来的 0.x 代码，最常见的结局不是编译报错，而是编译通过、运行时静默不生效**。

每条对照都带证据等级，看到"变更记录"时自己先确认再依赖：

- **测试**：本 skill 的测试在真实包上跑过，证据栏里写的是测试名，分散在 `validation/src/09-migration.test.ts` 与各场景、SDK 测试文件里。
- **类型核对**：在安装包的 `.d.ts` 里核对过存在或不存在。
- **变更记录**：只来自上游 `CHANGELOG.md` 的条目，本 skill 没有单独实测。只有 `pi-coding-agent` 的变更记录随 npm 包发布（`node_modules/@earendil-works/pi-coding-agent/CHANGELOG.md`）；`pi-ai` 与 `pi-agent-core` 的只在上游仓库的 `packages/ai/CHANGELOG.md`、`packages/agent/CHANGELOG.md`。

## 1. 包与入口

| 0.x 时代的写法 | 现在 | 证据 |
|---|---|---|
| `@mariozechner/pi-coding-agent` 等旧包名 | `@earendil-works/pi-*`。旧名止于 0.73.1 | 变更记录 |
| `AuthStorage.create()`、`authStorage` 选项、`ModelRegistry.create()` | 模型与凭据统一走 `ModelRuntime.create(...)`。`AuthStorage` 类还在包里但不再从主入口导出；`ModelRegistry` 是扩展侧的同步门面，只能 `new ModelRegistry(runtime)` | 测试 `ModelRegistry is constructed from a ModelRuntime; it has no static create()`、`ModelRegistry is a synchronous facade with no create(); the main entry hides AuthStorage and tool-selection helpers`；类型核对 |
| `import { getModel } from "@earendil-works/pi-ai"` | 主入口不导出它。用 `modelRuntime.getModel(provider, id)`，或 `getBuiltinModel`（`@earendil-works/pi-ai/providers/all`）。`/compat` 入口已弃用 | 测试 `pi-ai's main entry no longer exports Type or getModel; pi-agent-core no longer exports a harness` |
| 宿主代码里 `import { Type } from "@earendil-works/pi-ai"` | `import { Type } from "typebox"` 并自己声明依赖，或改用 `@earendil-works/pi-schema` 的构建器。`typebox` 只是 `pi-coding-agent` 的依赖，`pi-ai` 与 `pi-agent-core` 已不依赖它。扩展**文件**里的旧写法仍可用：pi 的加载器会把它映射到兼容入口 | 测试 `pi-ai's main entry no longer exports Type or getModel; pi-agent-core no longer exports a harness`；变更记录 |
| 用 `pi-agent-core` 的 `AgentHarness`、`./harness/*`、`./node`、`./experimental/pico3` | 1.0.0 起全部移除，只剩 `Agent`、agent 循环、proxy 流和类型。需要可恢复会话的用 `@earendil-works/pi-durable` | 测试 `pi-ai's main entry no longer exports Type or getModel; pi-agent-core no longer exports a harness`；变更记录 |
| `@earendil-works/pi-client` / `pi-protocol` / `pi-server` | 只发布过实验版本（最后是 1.1.0），1.2.0 起不再发布，不要依赖。用 SDK 或 stdio RPC | 变更记录 |
| 把 `Model` 当非泛型类型用 | `Model<TApi extends Api>`，没有默认参数。裸写编译不过（TS2314，见下方反例）；要"任意聊天模型"用 `Model<Api>`，要连图像、分类器模型一起涵盖用 `AnyModel` | 类型核对 |
| `require("@earendil-works/pi-coding-agent")` | 包只导出 `import` 条件，报 `ERR_PACKAGE_PATH_NOT_EXPORTED` | 测试 `the package is import-only: require() fails with ERR_PACKAGE_PATH_NOT_EXPORTED` |
| 一个工程里混装不同版本的 pi 包 | 1.3.0 起同族包互相钉精确版本，混装会出现同进程两套类型与行为 | 变更记录 |

```ts
// 反例 TS2314：Model 没有默认的类型参数，不带参数编译不过
import type { Model } from "@earendil-works/pi-ai";

export type LegacyModel = Model;
```

```ts
import type { Api, AnyModel, Model } from "@earendil-works/pi-ai";

export type AnyChatModel = Model<Api>; // 任意聊天模型
export type AnythingListable = AnyModel; // 聊天、图像、分类器三种模型的联合；用 isModelType() 收窄
```

## 2. 会话与历史

| 0.x 时代的做法 | 现在 | 证据 |
|---|---|---|
| 给 `session.agent.state.messages` 赋值来改历史 | 编译通过、运行无效：下一次请求仍然发送 `SessionManager` 里的历史。改上下文用 `sessionManager.appendContextEdit(id, replacement)`（`null` 表示从后续请求中省略，原始条目保留）、`session.navigateTree()`，或直接往 `sessionManager` 追加 | 测试 `assigning session.agent.state.messages does not change what the next request contains` |
| 对 `SessionEntry` 做穷尽 `switch` | 联合类型里多了 `context_edit`、`usage`、`label`、`session_info`、custom message、branch summary 等条目 | 类型核对 |
| 以为 `session.dispose()` 会通知扩展退出 | `AgentSession.dispose()` 不派发 `session_shutdown`；`AgentSessionRuntime.dispose()` 会 | 测试 `dispose() does not emit session_shutdown; emitting it before dispose does`、`AgentSessionRuntime.dispose() emits session_shutdown for the active session` |
| 替换会话后继续用旧的订阅和扩展绑定 | 旧 `pi` / `ctx` 抛 `stale` 错误，订阅失效。必须重新绑定、重新订阅 | 测试 `a captured pi and ctx throw stale after ctx.newSession()`、`AgentSessionRuntime replaces the session and requires rebinding subscriptions and extensions` |
| `SessionManager.open(path)` 后新建的会话落在被打开文件的目录；靠 `usesDefaultSessionDir()` 比较两个目录是否相同 | 不传 `sessionDir` 时，新会话落在该会话 cwd 的默认目录。`usesDefaultSessionDir()` 现在只说有没有传自定义会话目录（传了就是 `false`），不再比较路径 | 变更记录（默认目录）；类型核对与源码（`customSessionDir === undefined`） |

## 3. 模型、凭据与 Provider

| 0.x 时代的做法 | 现在 | 证据 |
|---|---|---|
| `AgentOptions.shouldStopAfterTurn` | 已移除。用 `finishTurn` 返回 `{ action: "end" }`；注意它在出错和中止的回合也会被调用 | 测试 `pi-agent-core stops after a turn whose finishTurn returns end, instead of the removed shouldStopAfterTurn option`、`pi-agent-core calls finishTurn after a turn that ended in a model error or was aborted too` |
| `prepareNextTurn` 里放"运行结束时"的逻辑 | 它只在循环确实要开始下一个回合时才执行。结束逻辑放 `agent_end` | 变更记录 |
| 自定义 provider 从 `Context` 上读系统提示词与工具 | provider 收到的是归一化后的 `TranscriptContext`，提示词与工具声明在 transcript 的 system 消息里，用 `getCurrentSystemPrompt()` / `getCurrentTools()` 读 | 变更记录 |
| 手写一个 `EventStream` 子类当流函数 | 必须返回 `AssistantMessageEventStream`（如 `createAssistantMessageEventStream()`） | 变更记录 |
| provider id `azure-openai-responses` | 改名为 `azure`，从 `@earendil-works/pi-ai/providers/azure` 导入 | 类型核对 |
| `createImagesModels()` / `ImagesProvider` / `ImagesModel` | 图像模型并入常规 `Models`：`getModelOfType("image", …)`、`generateImages()`、`ImageModel` | 变更记录 |
| 请求选项 `telemetryContext` | `telemetry?: TelemetrySpan`，没有兼容别名 | 变更记录 |
| `getPiUserAgent()` | 已移除，用 `formatUserAgent()` 与 identity API | 变更记录 |
| 把 `ModelRegistry.getApiKeyAndHeaders()` 的值都当字符串 | 类型是 `string \| null`，`null` 表示删除该请求头 | 变更记录 |
| 在 `Provider.refreshModels()` 里用 `context.store.read()` / `write()` | 改为只读的 `context.stored` 与带代际校验的 `context.publish()` | 变更记录 |
| 手写 `ModelsStreamTransforms` 给 provider 改写请求 | 接口改名为 `ModelsRequestTransforms`：请求头的改写现在作用于所有带认证的 provider 请求；旧名在类型里已不存在 | 类型核对（`pi-ai/dist/models.d.ts`）；变更记录 |
| 调 `ModelRegistry.refresh()` 不接返回值，靠 `ModelRuntime.setRuntimeApiKey()` 顺带刷新模型目录 | `refresh()` 接 `ModelsRefreshOptions`、返回 `ModelsRefreshResult`（取消与各 provider 的错误都在里面）；`setRuntimeApiKey()` 只接认证的取消选项，远端目录是否新鲜要另调 `refresh({ providers: [id], signal })` | 类型核对（两个签名）；变更记录（语义） |
| config-form 扩展的 OAuth 回调写成 `refreshToken(credentials)` | 必须是 `refreshToken(credentials, signal)`，并且响应传入的 signal | 类型核对（签名，`dist/core/extensions/types.d.ts`）；变更记录（响应 signal） |
| `models.json` 里走聊天补全接口的图像模型写 `"api": "openrouter-images"` | 改为 `openrouter-chat-images`；`openrouter-images` 现在指 OpenRouter 的 `POST /images` 端点。要改的是 `models.json` 里的自定义条目；模型库里由 pi 1.7.0 存下的图像模型在加载时自动迁移，不用改 | 类型核对（`KnownImageApi`）；变更记录 |
| 用 `GoogleThinkingLevel` 这个类型名 | 改名为 `GoogleApiThinkingLevel`，另有 `ResolvedGoogleThinkingLevel` 表示归一化后的档位；旧名在类型里已不存在 | 类型核对（`pi-ai/dist/api/google-shared.d.ts`） |
| 自定义主题、模型、设置里的 `$schema` 指向旧地址 | 生成的配置 schema 发布在 `https://pi.dev/schemas/*.schema.json`，主题的移到 `https://pi.dev/schemas/theme.schema.json`；启动时加载的主题与之后重载的一样过 schema 校验 | 变更记录 |

## 4. 工具与参数校验

| 0.x 时代的做法 | 现在 | 证据 |
|---|---|---|
| 靠 TypeBox 自己的校验语义约束工具参数 | 参数按 **JSON Schema** 校验，引擎是 `@earendil-works/pi-schema`，并带类型强转：`"7"` → `7`、`"true"` → `true`、单个值 → 数组。`Type.Refine()`、`Type.BigInt()`、`Type.Undefined()`、codecs、`Format.Set()` 对工具参数**不再生效** | 测试 `tool arguments are validated as JSON Schema with coercion, not by TypeBox's own validator`（强转）；变更记录（失效特性清单） |
| `tools: [createReadTool(cwd)]` 或 `readOnlyTools` 选项 | `tools` 是工具**名字**数组（支持通配与 `+name` / `-name`），自定义工具走扩展或 `customTools` | 测试 `A04: customTools are active by default, a tools list can select only them, and noTools: builtin keeps them`、`a tools entry ending in * is a wildcard over registered tool names`、`a tools list made only of +name / -name entries edits the default selection`、`A04: noTools takes the defaultTools setting out of the initial selection, and leaves defaultActive: false tools off` |
| 指定了工具白名单就以为 MCP 工具也会被一并去掉 | MCP 工具默认保留，除非条目以 `mcp__` 开头 | 变更记录 |
| 只知道 `direct` 一种暴露方式 | `ToolExposure` 有 `"direct"`、`"model-only"`、`"codemode"`、`"deferred"`、`"hidden"`；`codemode-deferred` 只是旧别名，不在类型里 | 类型核对 |
| MCP 工具名形如 `mcp__my-server__tool` | 连字符换成下划线：`mcp__my_server__tool`，冲突时加哈希后缀 | 变更记录 |
| 以为工具返回 `isError: true` 会被忽略（社区 skill 的说法） | 会被保留并作为错误结果进入模型上下文 | 测试 `a tool reports failure with isError: true or by throwing; both reach the model as an error result` |
| `bash` 结果里空输出是 `"(no output)"` | 是 `""`；结构化结果上限提高到 1 MiB，并带 `truncated` 与 `full_output_path` | 变更记录 |
| 给 grep 工具的 `operations.readFile` 提供实现，靠它读上下文行（比如去搜远端的文件） | 1.5.1 起不再被调用，上下文行直接来自 ripgrep。字段还在、标了弃用，只是为了旧代码还能编译；要搜别的系统，改为覆盖 grep 工具的 `execute()` | 测试 `a custom GrepOperations.readFile is no longer called for context lines: grep takes them from ripgrep`（不再调用）；类型核对（弃用标注，`dist/core/tools/grep.d.ts`）；变更记录（上下文行的来源与替代做法） |
| 把 `Date`、`Map`、类实例放进工具调用的 `arguments`，或工具结果的 `details` | 类型限定为 JSON 值：`ToolCall.arguments` 是 `JsonObject`，`ToolResultMessage.details` 是 JSON 兼容值，数组也是只读的 | 类型核对（`pi-ai/dist/types.d.ts`） |
| 以为工具全关时 OpenAI 兼容请求会带 `"tools": []` | 历史里有工具调用、而这次没有工具时，`tools` 字段整个省略（vLLM 0.20+ 和 LiteLLM 对空数组报 400）。需要它的代理用 `compat.requiresToolsWithToolHistory` 加回来 | 测试 `compat tool-history switches add the tool result name, non-null assistant content, an assistant bridge and empty tools` |

## 5. 事件与扩展

| 0.x 时代的做法 | 现在 | 证据 |
|---|---|---|
| 在 `session.subscribe` 里等 `tool_call`、`context`、`input`、`before_agent_start` | 这些只在扩展通道（`pi.on`）派发。两条通道的事件集合见 [04-events](sdk_doc/04-events.md) | 测试 `event sets: 12 shared, 11 subscribe-only, 29 extension-only` |
| 把 `agent_end` 当"本次完成" | 之后可能还有重试、溢出压缩、排队消息。完成信号是 `agent_settled`（带 `aborted`）；`prompt()` resolve 只在它确实发起了运行时才算，而且更晚 | 测试 `agent_end carries willRetry only on the subscribe channel` |
| `before_agent_start` 处理器假设一定有 `prompt` 字段 | 它是按 `messageType` 区分的联合类型：用户输入是 `"user"`（带 `prompt` / `images`），`pi.sendMessage(..., { triggerTurn: true })` 发起的运行是 `"custom"`（带 `message`，没有 `prompt`） | 测试 `before_agent_start distinguishes user prompts from custom messages that trigger a turn`（只看 `messageType`）、`an input handler sees the raw slash text while before_agent_start sees the expanded message`（读 `event.prompt`）；`"custom"` 分支带 `message`、没有 `prompt` 据 `types.d.ts`，未实测 |
| 在运行刚启动的阶段假设 `ctx.isIdle()` 为真 | 运行启动期间（含 `before_agent_start`）就是 `false` | 测试 `ctx.isIdle() is false while a run is being prepared, before agent_start` |
| 自定义宿主用 `extensionRunner.emit({ type: "turn_end" })` 派发回合边界 | `emit()` 不再接受 `turn_end`，改用 `emitBoundary(baseEvent, buildContext)` | 类型核对 |
| 在 `agent_settled` 处理器里直接发起新一轮，并用它的返回值等待第二轮 | 运行被推迟到全部 settled 处理器结束之后才真正开始，而那个调用立刻返回一个已 resolve 的 Promise | 测试 `a prompt sent while agent_settled is still being dispatched is deferred, and runOnce returns the answer of the run its text starts later`、`when two prompts are deferred in the same dispatch, runOnce returns the answer of the run its own text started` |
| `user_bash` 处理器出错后期望继续本地执行 | 现在是 fail-closed：出错或返回无效结果就中止该命令 | 变更记录 |
| 拦截工具时只能逐个 `block` | `tool_call` 可返回 `{ block: true, terminate: true }`，终止整批且不再请求模型 | 变更记录 |
| 以为 `--no-extensions` 只关用户扩展 | 它连内置扩展一起关（包括 llama.cpp provider） | 变更记录 |
| 扩展组件的 `render()` 返回可以就地修改的字符串数组 | 返回 `readonly string[]`；`Container` 在子组件没变时返回同一个缓存数组。要改渲染输出先复制，包括 `Container` 子类里对 `super.render()` 的结果 | 类型核对（`pi-tui/dist/tui.d.ts`）；变更记录（缓存行为） |
| 自己按 `getShellConfig()` 起 shell，把命令接在 `args` 后面 | Windows 上的 Git Bash 等 `bash.exe`（WSL 启动器除外）`commandTransport` 是 `"env"`：命令写进 `SHELL_COMMAND_ENV_VAR` 指名的环境变量，不再接在 `args` 后；自己起 shell 的扩展要设这个变量 | 类型核对（两个名字，`dist/utils/shell.d.ts`）；变更记录（哪些 shell 用 `"env"`）；未在 Windows 上实测 |

## 6. 设置

| 0.x 时代的做法 | 现在 | 证据 |
|---|---|---|
| `enableInstallTelemetry` 设置、`PI_TELEMETRY` 环境变量 | 1.7.0 起整体移除，安装遥测上报不再存在 | 类型核对（`dist` 中已无此符号） |
| `showCacheMissNotices` / `getShowCacheMissNotices()` | 拆成 `notices.cacheMisses` 等四项，用 `getNotices()` / `setNotice()` | 变更记录 |
| 不知道 `cacheWarming` 的存在 | 默认 `"idle"`：每次运行结束后继续发付费请求预热缓存 | 测试 `cacheWarming is read from global settings only` |

## 7. JSON 与 RPC 输出

| 0.x 时代的做法 | 现在 | 证据 |
|---|---|---|
| 从 `message_update` 里读累计的 `message` | 只带增量 `assistantMessageEvent`。客户端自己在 `message_start` 与 `message_end` 之间拼，以 `message_end` 为准 | 变更记录 |
| 无法区分"跑完"和"被取消" | `agent_settled.aborted` | 测试 `runOnce rejects 'run was aborted' when an agent_before_settle handler aborts, although the reply's stopReason stays stop` |
| 发完 prompt 就等结果 | `RpcClient.prompt()` 返回的是处置结果（`started` / `queued` / `handled`）。`handled` 表示没有发起运行，不要等 `agent_settled` | 类型核对 |
| 加载错误只能在终端里看到 | `AgentSessionRuntime.takeUnreportedDiagnostics()`：启动时和每次替换会话后各取一次 | 类型核对 |

## 8. 1.x 才有、值得你知道的能力

这些在 0.x 不存在。遇到对应需求时先查它们，不要自己造：

| 能力 | 入口 | 证据 |
|---|---|---|
| 不用 `eval` 的 JSON Schema 校验与构建器 | `@earendil-works/pi-schema`（`compile`、`obj` / `str` / `num` …） | 类型核对 |
| codemode、tool_search、MCP | CLI 的内置扩展；SDK 会话要自己装配，见 [H08](scenarios/H08-codemode-mcp.md) | 变更记录 |
| 工具暴露方式与嵌套调用 | `exposure`、`ctx.executeTool()`、`outputSchema` | 类型核对 |
| 运行中改提示词与工具并随会话保留 | transcript 记录的系统消息与工具变更 | 变更记录 |
| 虚拟模型（按请求路由到不同物理模型） | `pi.registerVirtualModel()`（实验性） | 变更记录 |
| 记录会话消息之外产生的模型用量 | `pi.appendUsage(record)` | 变更记录 |
| 释放 provider 的进程级会话资源 | `@earendil-works/pi-ai/session-resources` 的 `registerSessionResourceCleanup()` / `cleanupSessionResources()` | 类型核对 |

## 踩坑

| 症状 | 根因 | 解法 |
|---|---|---|
| 旧代码几乎不用改就编译过了，但行为不对 | 多数 0.x → 1.x 的变化是语义变化而不是类型变化 | 逐节过上面的表，重点看第 2、4、5 节 |
| `Generic type 'Model<TApi>' requires 1 type argument(s)` | 裸写 `Model` | 写 `Model<Api>` 或 `AnyModel` |
| 工具里的校验规则"没生效" | TypeBox 特有特性不再是校验引擎 | 校验逻辑写进 `execute` 或改用 JSON Schema 能表达的约束 |
| 模型传了数字字符串，工具却收到了数字 | JSON Schema 强转 | 不要假设参数的原始类型；需要原值就在描述里约束模型 |
| 改了 `agent.state.messages` 后下一次请求没变 | 历史以 `SessionManager` 为准 | `appendContextEdit` 或 `navigateTree()` |
| `before_agent_start` 里读 `event.prompt` 得到 `undefined` | 运行是由自定义消息触发的 | 先判断 `event.messageType` |
| 找不到 `AgentHarness`、`pi-server` | 已移除 | 见 [architecture.md](architecture.md) 重新选型 |

## 相关

- 最容易踩的十条在 [SKILL.md](../SKILL.md) 的"60 秒校准" ｜ 按症状排查：[pitfalls.md](pitfalls.md)
- 事件语义：[04-events](sdk_doc/04-events.md) ｜ 工具规则：[A04](scenarios/A04-tool-whitelist.md)、[D01](scenarios/D01-custom-tool.md)
- 自定义 provider：[H02](scenarios/H02-custom-provider.md) ｜ 模型入口：[05](sdk_doc/05-model-runtime.md)
