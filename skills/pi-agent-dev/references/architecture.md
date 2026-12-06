# 架构与选型

> 适用 1.8.0 ｜ 何时读：开始一个嵌入 pi 的项目、要决定用哪一层包或哪种接入形态、或者怀疑自己选错了层 ｜ 核对来源：各包 `package.json` 的 `description` 与 `exports`、`pi-coding-agent/docs/how-pi-works.md`、`docs/rpc.md`、`docs/json.md`、`docs/security.md`、`dist/core/agent-session.d.ts`、`pi-agent-core/dist/agent.d.ts`、`pi-durable/README.md`（官方源码）、`validation/src/08-agent-core.test.ts`

## 目标与常见误区

pi 不是一个包，是十一个同版本发布的包，外加几种接入形态。选错层的代价很高：选高了，你被迫绕开一大套为"本机单人编码助手"设计的默认值；选低了，你要自己重写会话、压缩、扩展和工具循环，而这些 SDK 里都有。

四个最常见的错误假设：

- **"SDK 会话就是 CLI"**。不是。CLI 是搭在同一个 `AgentSession` 之上的一个宿主程序，它额外装配了终端界面和一批内置扩展。SDK 会话只有核心机制。
- **"`pi-agent-core` 还带着会话和 harness"**。那是 0.x。它现在只剩 `Agent`、agent 循环和类型。
- **"要崩溃后能恢复，就得自己往 SDK 外面加一层持久化"**。先看 `pi-durable`，它就是为此而生的（但仍是实验性的）。
- **"进程内调用最简单，所以并发和隔离以后再说"**。工具与扩展以宿主进程的用户权限运行，这一点决定了多租户场景该不该进程内。

## 包地图

十一个包在 npm 上同版本发布。`@earendil-works/pi-coding-agent` 把其中六个作为依赖**精确钉在同一版本**，所以装它一个就够了；只有当你要直接 `import` 另一个包时，才把那个包声明成自己的依赖。

| 包 | 它是什么 | 什么时候需要直接依赖 |
|---|---|---|
| `pi-coding-agent` | 高层 SDK（`AgentSession`、`SessionManager`、`ModelRuntime`、`DefaultResourceLoader`、扩展、内置工具），同时是 CLI（`bin: pi`）与 RPC 模式的宿主 | 默认选它 |
| `pi-ai` | 统一模型 API：provider 集合、模型目录、凭据解析、token 与成本统计、faux 测试 provider | 直接用 `Model` 等类型、faux provider，或只用模型层时 |
| `pi-agent-core` | 有状态的 `Agent`：agent 循环、工具执行、事件流、steering / follow-up 队列 | 自己掌控循环与上下文、不要 SDK 的会话与扩展体系时 |
| `pi-mcp` | 独立的 MCP 客户端 | 自己接 MCP 而不走内置扩展时 |
| `pi-codemode` | 沙箱化的 JavaScript 执行，唯一能力是调用注入的工具 | 自己装配 codemode 时 |
| `pi-schema` | 不用 `eval` 的 JSON Schema 校验 | 一般不需要 |
| `pi-tui` | 终端 UI 库 | 做终端界面时 |
| `pi-telemetry` | 遥测契约与 schema 工具 | 接入自己的可观测性时 |
| `pi-durable` | 持久化优先的 agent harness（实验性） | 见下文 |
| `chord` | 跨进程的对象运行时，`pi-durable` 的基础 | 用 `pi-durable` 时 |
| `pi-env` | 给 `pi-durable` 用的远程执行环境（SSH 守护进程与客户端） | 用 `pi-durable` 的远程执行时 |

## 接入形态

| 形态 | 进程边界 | 控制方式 | 适合 | 不适合 |
|---|---|---|---|---|
| CLI 一次性调用 | 子进程 | `pi --mode json "…"`，读 JSONL 直到进程退出 | 任何语言里"跑一次、拿结果" | 需要中途控制、多轮复用会话 |
| RPC | 子进程 | `pi --mode rpc --no-session`，stdin 写命令、stdout 读事件 | 非 Node 语言、要求进程隔离、IDE、自定义客户端 | 需要进程内扩展 API 的深度定制 |
| SDK（`createAgentSession`） | 宿主进程内 | 直接调 TypeScript 方法、订阅事件 | Node / Bun 服务与桌面应用，默认选择 | 不可信代码执行、非 JS 运行时 |
| `pi-agent-core`（`new Agent`） | 宿主进程内 | 自己提供 `streamFn`，自己管历史 | 只要"模型 + 工具循环"，其余全部自己做 | 需要 pi 的会话、压缩、扩展、资源发现 |
| `pi-durable` | 宿主进程内 | `Harness` + 存储 + 注册表 | 进程中途崩溃后必须从断点继续、任务图、子任务 | 不能接受 API 无通知变更的项目 |

前两种不涉及 API 耦合，代价是只能通过协议控制。后三种都在进程内，差别在于**多少东西由 pi 替你做**：SDK 最多，`pi-agent-core` 最少。

RPC 模式下，包主入口导出的 `RpcClient` 替你处理子进程与 JSONL 协议：

```ts
import { RpcClient } from "@earendil-works/pi-coding-agent";

// Requires the `pi` CLI that ships with the package. Each client owns a separate process.
const client = new RpcClient({ cwd: process.cwd(), args: ["--no-session"] });
const unsubscribe = client.onEvent((event) => {
  if (event.type === "agent_settled") console.log("run settled, aborted =", event.aborted);
});
await client.start();
try {
  const disposition = await client.prompt("What files are in the current directory?");
  // "handled" means an extension command took the input and no run started, so agent_settled never comes.
  if (disposition !== "handled") await client.waitForIdle();
} finally {
  unsubscribe();
  await client.stop();
}
```

`prompt()` 返回这次输入的去向：`started`、`queued` 或 `handled`。前两种之后才有 `agent_settled`；`handled` 表示没有启动运行（例如命中了扩展命令），而 `waitForIdle()` 要等到 `agent_settled` 才返回，这时只会等到超时（据 `dist/modes/rpc/rpc-client.d.ts` 的注释与 `PromptDisposition` 类型）。协议细节（严格的 LF 分帧、不能用 `readline`、关闭 stdin 触发有序退出）见包内 `docs/rpc.md`。这条路径只做了类型检查，验证套件没有启动真实的 CLI 进程。

## SDK 会话的五个部件

```
你的代码
  └─ AgentSession
       ├─ agent            pi-agent-core 的 Agent：循环、工具执行、队列
       ├─ sessionManager   会话树：历史的权威
       ├─ modelRuntime     模型目录、凭据、provider 注册
       ├─ resourceLoader   提示词、skills、模板、上下文文件、扩展的发现与装配
       ├─ tools            内置四件 + 你的工具
       └─ extensionRunner  扩展工厂、事件派发、UI 上下文
```

`createAgentSession()` 在你不传的情况下为每个部件建一个默认实现，而这些默认值是为本机单人准备的。每个部件都是独立的替换边界：

| 部件 | 默认实现 | 服务端通常换成 | 怎么换 |
|---|---|---|---|
| `modelRuntime` | 读 agent 目录下的 `auth.json` / `models.json` | 自己的凭据来源 | [B01](scenarios/B01-auth-config.md)、[05](sdk_doc/05-model-runtime.md) |
| `settingsManager` | 读盘上的设置文件，**信任 cwd** | 内存设置 + 显式关键项 | [B02](scenarios/B02-settings.md)、[B04](scenarios/B04-project-trust.md) |
| `sessionManager` | 会话写到 `~/.pi/agent/sessions/` | 内存会话 + 自己落库 | [F01](scenarios/F01-session-persistence.md) |
| `resourceLoader` | 发现 agent 目录与 cwd 下的全部资源 | 关闭自动发现，只给内联内容 | [A03](scenarios/A03-system-prompt.md)、[A05](scenarios/A05-custom-cwd.md)、[08](sdk_doc/08-resource-loader.md) |
| 工具 | `read` `bash` `edit` `write` | 白名单 + 业务工具 | [A04](scenarios/A04-tool-whitelist.md)、[D01](scenarios/D01-custom-tool.md) |
| 界面 | 无界面空实现 | 自定义 `ExtensionUIContext` | [D04](scenarios/D04-confirm-destructive.md) |

逐项决定的清单在 [SKILL.md](../SKILL.md) 的"二开起步检查清单"。

## SDK 会话与 CLI 的差异

两者共用同一套 agent 与会话机制（`docs/how-pi-works.md`）。CLI 比裸 SDK 会话多出来的东西，正是嵌入者最容易误以为存在的东西：

| CLI 有 | SDK 会话默认 | 后果 |
|---|---|---|
| 终端界面 | `ctx.hasUI === false`，`ctx.ui.confirm()` 恒为 `false` | 依赖确认框的工具被静默拦截（测试 `without a bound UI, ctx.ui.confirm() resolves false and ctx.hasUI is false`、`without a bound UI a confirm-based policy blocks the call and the model sees the reason`） |
| 一批内置扩展（MCP、codemode、tool_search 等） | 不装配 | 要用就自己加进 `extensionFactories`，见 [H08](scenarios/H08-codemode-mcp.md) |
| 交互式模式 | 绑定扩展时默认 `mode` 为 `"print"` | 扩展里按 `ctx.mode` 分支的行为不同 |

## 降级到 `pi-agent-core`

`pi-agent-core` 只导出 `Agent`、agent 循环、proxy 流、`setDefaultStreamFn` 和类型。它没有会话持久化、没有压缩、没有扩展、没有资源发现、没有设置。代价换来的自由是：循环怎么跑、上下文怎么裁剪、历史存哪，全由你决定。

```ts
import { fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai";
import { Agent } from "@earendil-works/pi-agent-core";

const faux = fauxProvider();
faux.setResponses([fauxAssistantMessage("hello")]);

const agent = new Agent({
  initialState: { systemPrompt: "You are a helpful assistant.", model: faux.getModel() },
  streamFn: faux.provider.streamSimple.bind(faux.provider),
});

const unsubscribe = agent.subscribe((event) => {
  if (event.type === "message_update" && event.assistantMessageEvent.type === "text_delta") {
    process.stdout.write(event.assistantMessageEvent.delta);
  }
});

await agent.prompt("hi");
unsubscribe();
```

与 `AgentSession` 的四个行为差异（测试 `pi-agent-core keeps the transcript in agent.state.messages; there is no separate session store`、`pi-agent-core awaits listener promises, unlike AgentSession.subscribe`、`pi-agent-core Agent never emits agent_settled; that event belongs to AgentSession`、`pi-agent-core appends a system message to change the prompt because state.systemPrompt is read-only`、`a before_agent_start handler returning systemPrompt replaces the whole prompt for that run`、`a run with one tool call emits the documented event sequence and ends with agent_settled`）：

| | `Agent`（pi-agent-core） | `AgentSession`（SDK） |
|---|---|---|
| 历史在哪 | `agent.state.messages`，就是它本身 | `SessionManager`，`agent.state` 只是投影 |
| 订阅者是否被等待 | **是**，监听器返回的 Promise 会被 `await` | 否，调用后立即继续 |
| 结束事件 | `agent_end`，没有 `agent_settled` | `agent_end` 之后还有 `agent_settled` |
| 换提示词 | `state.systemPrompt` 只读，要追加一条 system 消息 | `systemPromptOverride` 或 `before_agent_start` |

## 升级到 `pi-durable`

`pi-durable` 是持久化优先的 harness：会话、模型回合、工具调用和你自己的状态都**先落存储再呈现**，进程中途死掉后重新打开存储会从断点继续；死在模型请求中的那一次算作失败尝试并重试。它建立在 `pi-ai` 与 `chord` 之上，自带子任务、任务图、hooks 等概念。

它自带一句声明："Experimental. The API changes without notice between releases." 所以选它之前要同时接受两件事：API 会无通知变化；本 skill 没有覆盖它（验证套件没有安装和运行这个包）。入口、存储与概念见官方源码 `packages/durable/README.md`。

## 反模式

| 反模式 | 为什么是问题 | 改成 |
|---|---|---|
| 把 `createAgentSession()` 的零参数写法带上服务器 | 读运行机器的 `~/.pi`、信任 cwd、开 `bash` | 按 [A01](scenarios/A01-minimal-startup.md) 的服务端骨架显式给每一项 |
| 用 `pi-agent-core` 再自己拼会话、压缩、扩展 | 重复实现 SDK 已有的东西，且拿不到后续修复 | 除非确实不要这些能力，否则用 SDK |
| 工程里同时装两个版本的 pi 包 | 同族包按精确版本互相依赖，混装会出现同一进程里两套类型与行为 | 全部钉在基线版本 |
| 在一个进程里给多个租户共用 `agentDir` 与会话目录 | 凭据、设置、会话互相可见 | 每个会话（至少每个租户）独立目录与内存设置，见 [server-integration.md](server-integration.md) |
| 在 SDK 会话里假设 MCP、codemode 已可用 | 它们是 CLI 装配的内置扩展 | [H08](scenarios/H08-codemode-mcp.md) |

## 踩坑

| 症状 | 根因 | 解法 |
|---|---|---|
| 装了 `pi-coding-agent` 后 `import … from "@earendil-works/pi-ai"` 在 pnpm 下报找不到包 | 它是传递依赖，严格的解析器不把它提升给你的代码 | 把你直接 import 的每个 pi 包都写进自己的 `dependencies` |
| `require("@earendil-works/pi-coding-agent")` 报 `ERR_PACKAGE_PATH_NOT_EXPORTED` | 包只导出 `import` 条件 | 用 `import`，或 CommonJS 里用 `await import()` |
| 想在 `Agent` 上等 `agent_settled` | 那是 `AgentSession` 的事件 | 在 `Agent` 上 `await agent.prompt()` 或 `waitForIdle()` |
| `Agent` 的订阅者里做了慢操作，整轮被拖慢 | `Agent` 会等待监听器的 Promise | 慢 I/O 自己排队；需要"不等待"的观察通道就用 SDK |
| 给 `Agent` 的 `streamFn` 绑错了 `this` | 方法内部依赖 `this` | 用 `.bind(provider)` 或箭头函数包一层 |
| 以为项目信任能限制工具 | 信任只决定启动时加载哪些项目资源，不构成安全边界（`docs/security.md`） | 安全来自限制进程能访问的文件、凭据、进程与网络，见 [I04](scenarios/I04-sandbox.md) |
| 用 `readline` 解析 RPC 的 stdout | 它会把 `U+2028` / `U+2029` 当作行边界，而它们可以出现在 JSON 字符串里 | 按字节或 UTF-8 流解码，只在 LF 上切分 |

## 相关

- 起步与默认值：[A01](scenarios/A01-minimal-startup.md) ｜ 项目分层：[project-structure.md](project-structure.md)
- 完全手动组装：[H01](scenarios/H01-full-control.md) ｜ 服务端设计：[server-integration.md](server-integration.md)
- 隔离：[I04](scenarios/I04-sandbox.md) ｜ 子 Agent 与多会话：[H06](scenarios/H06-multi-agent.md)
