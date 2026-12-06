# H06 · 多 Agent 协作 / 子 Agent

> 适用 1.8.0 ｜ 何时读：要在一个宿主里跑多个会话、让模型把子任务委派给独立会话，或评估用子进程做子 Agent ｜ 核对来源：`docs/sdk.md`、`docs/extensions.md`、`dist/core/agent-session.d.ts`、`examples/extensions/subagent/`、`validation/src/18-scenario-h2.test.ts`、`validation/src/01-session.test.ts`

## 目标与常见误区

基线版本没有叫 “subagent” 的 SDK 原语。多 Agent 就是**你自己建多个 `AgentSession`**，或让每个子 Agent 跑在独立进程里。SDK 提供的是组装会话的材料，编排、并发、超时、成本归宿主。

三个最常见的误解：

- **以为可以在当前会话里“开一轮子任务”**。运行中再 `prompt()` 会 reject；工具执行期间会话同样在运行中（`ctx.isIdle()` 为 `false`）。子任务必须有自己的会话，父会话的上下文不能直接复用（测试 `prompt() during a run requires streamingBehavior; steer() and followUp() queue instead`、`a tool spawns a child AgentSession, awaits it, and returns its text to the parent`、`a child session sees only the task text, not the parent transcript, and survives the parent abort when the signal is not forwarded`）。
- **以为共享 `ModelRuntime` 就够了**。`ModelRuntime` 可以共享（provider 注册与模型目录是进程级的），但**每个会话必须有各自的 `SessionManager`**。共用一个 `SessionManager` 就是共用同一棵条目树和历史。
- **以为父被 `abort()` 会连子一起停**。父会话中止只会中止父的运行；工具的 `signal` 会 abort（测试 `abort reaches the tool's signal; a child session is aborted by the tool, not by the parent`），但子会话是独立对象，需要工具自己把它接上（不转发时子会话继续运行，见 `a child session sees only the task text, not the parent transcript, and survives the parent abort when the signal is not forwarded`）。

## 三种结构

| 结构 | 是什么 | 适合 | 代价 |
|---|---|---|---|
| 同进程兄弟会话 | 多个 `AgentSession` 共享一个 `ModelRuntime` | 多租户、并行对话、同一产品里的多个角色 | 共享进程资源与事件循环 |
| 工具内子会话 | 工具里创建子 `AgentSession` 并 `await prompt()` | 模型主动委派、需要把结果回填给父模型 | 子运行期间父工具一直占着 |
| 编排器 | 宿主代码按顺序 / 并发驱动多个会话 | 固定工作流、批处理、多阶段流水线 | 编排、限流、成本全由你写 |

官方还有一个**跨进程**版本：`examples/extensions/subagent/` 为每次委派起一个 `pi` 子进程，用 JSON 模式收回结构化结果。它在隔离与可杀性上更强，见下文“官方示例”。

## 结构一：同进程兄弟会话

```ts
import { createAgentSession, DefaultResourceLoader, type AgentSession, type ModelRuntime, SessionManager, SettingsManager } from "@earendil-works/pi-coding-agent";
import type { Api, Model } from "@earendil-works/pi-ai";

async function createSibling(runtime: ModelRuntime, model: Model<Api>, agentDir: string): Promise<AgentSession> {
  const settingsManager = SettingsManager.inMemory({}, { projectTrusted: false });
  const resourceLoader = new DefaultResourceLoader({
    cwd: agentDir,
    agentDir,
    settingsManager,
    noExtensions: true,
    noSkills: true,
    noPromptTemplates: true,
    noThemes: true,
    noContextFiles: true,
  });
  await resourceLoader.reload();
  const { session } = await createAgentSession({
    cwd: agentDir,
    agentDir,
    modelRuntime: runtime,
    model,
    resourceLoader,
    tools: [],
    sessionManager: SessionManager.inMemory(agentDir),
    settingsManager,
  });
  await session.bindExtensions({ mode: "print" });
  return session;
}
```

每个兄弟都要：自己的 `SessionManager`、自己的 `bindExtensions()`、自己的 `dispose()`。`ModelRuntime`、`agentDir`、只读的模型对象可以共享。两个会话并发跑互不干扰，历史也不会串（测试 `two AgentSessions share one ModelRuntime and keep separate histories`）。

```ts
import type { ModelRuntime } from "@earendil-works/pi-coding-agent";
import type { Api, Model } from "@earendil-works/pi-ai";

declare const runtime: ModelRuntime;
declare const modelA: Model<Api>;
declare const modelB: Model<Api>;
declare const agentDir: string;

const a = await createSibling(runtime, modelA, agentDir);
const b = await createSibling(runtime, modelB, agentDir);
try {
  await Promise.all([a.prompt("question for A"), b.prompt("question for B")]);
} finally {
  await a.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
  await b.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
  a.dispose();
  b.dispose();
}
```

`AgentSessionRuntime` 不是为“兄弟”准备的：它管理一个活动会话的替换（新建 / 切换 / 分叉），替换后订阅与扩展都要重绑。需要那套语义时看 [F02](F02-session-runtime.md)。

## 结构二：工具内的子 Agent

子会话必须在工具的 `execute()` 里新建，不能对父会话再 `prompt()`。子会话结束后把最终文本提炼成工具结果，父模型只看到这份结果，看不到子会话的完整 transcript。

```ts
import type { ExtensionFactory, ModelRuntime } from "@earendil-works/pi-coding-agent";
import type { Api, Model } from "@earendil-works/pi-ai";
import { Type } from "typebox";

declare const runtime: ModelRuntime;
declare const childModel: Model<Api>;
declare const agentDir: string;

const subagent: ExtensionFactory = (pi) => {
  pi.registerTool({
    name: "delegate",
    label: "Delegate",
    description: "Runs a child agent with an isolated context and returns its final answer.",
    parameters: Type.Object({ task: Type.String() }),
    execute: async (_toolCallId, params, signal, _onUpdate, ctx) => {
      // The parent counts as busy during tool execution, so the child must be a separate session.
      const child = await createSibling(runtime, childModel, agentDir);
      const relay = () => {
        void child.abort();
      };
      signal?.addEventListener("abort", relay, { once: true });
      try {
        await child.prompt(params.task);
        const text = child.getLastAssistantText();
        return { content: [{ type: "text", text: text ?? "(child produced no text)" }], details: {} };
      } finally {
        signal?.removeEventListener("abort", relay);
        await child.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
        child.dispose();
      }
    },
  });
};
```

`createSibling` 来自上一块。要点：

- **子会话是独立上下文**。它看不到父的消息、工具结果和临时结论；委派时把必要信息写进 `task`。
- **子会话要有自己的模型与工具白名单**。用 `tools: []` 或明确列出业务工具；不要默认继承父的 `bash`。
- **父的 `signal` 要显式转发**。上例监听 `abort` 后调 `child.abort()`；不转发时子会话不会被父中止（测试 `abort reaches the tool's signal; a child session is aborted by the tool, not by the parent` 确认 `signal` 会 abort、转发后子的最后一条消息为 `stopReason: "aborted"`；不转发时子会话继续运行，见 `a child session sees only the task text, not the parent transcript, and survives the parent abort when the signal is not forwarded`）。
- **收结果前检查错误**。模型错误不抛异常：`getLastAssistantText()` 可能为空，最后一条 assistant 消息是 `stopReason: "error"`。需要区分失败时读它，而不是靠 `catch`。
- **深度与并发自己设上限**。子会话里的工具也能再建子会话；不在工具层限制深度，模型可以无限递归。

## 结构三：编排器

宿主自己持有会话池，按顺序或并发驱动。SDK 不限制并发数；限制来自你的模型配额、内存与下游速率。给每个子任务建独立会话，把结果汇总到宿主，而不是塞回同一个会话。

```ts
import type { AgentSession } from "@earendil-works/pi-coding-agent";

declare function createWorker(task: string): Promise<AgentSession>;

const tasks = ["scan the API", "scan the tests", "scan the docs"];
const workers = await Promise.all(tasks.map((task) => createWorker(task)));
try {
  const results = await Promise.allSettled(workers.map((worker, index) => worker.prompt(tasks[index]!)));
  for (const result of results) {
    if (result.status === "rejected") console.error("worker failed:", result.reason);
  }
} finally {
  for (const worker of workers) {
    await worker.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
    worker.dispose();
  }
}
```

- **超时**：SDK 没有每会话超时。用 `AbortSignal.timeout` 加一个计时器调 `abort()`，或 `Promise.race` 后补 `abort()`；只 race 不 abort 会留下仍在跑的运行。
- **成本**：每个会话的 usage 只在自己的消息里，父会话不会自动汇总子会话的用量。要总成本就在宿主侧累加。
- **隔离**：每个 worker 用独立的 `cwd` / `agentDir`（或至少独立的 `SessionManager` 与工具白名单）。共享 `agentDir` 意味着共享凭据与 `mcp.json`。

## 官方示例：跨进程子 Agent

`examples/extensions/subagent/` 是一个完整扩展，不是 SDK 内建能力：

- 每次委派 `spawn` 一个 `pi` 子进程，用 JSON 模式捕获结构化输出，`Ctrl+C` 会向子进程发 SIGTERM，5 秒后升级 SIGKILL。
- 三种模式：单任务、并行（最多 8 个任务、4 个并发，这是示例自己的策略，不是 SDK 限制）、链式（`{previous}` 占位符）。
- 子 Agent 定义是 markdown + frontmatter（`name`、`description`、`tools`、`model`）；省略 `model` 时继承派发会话的模型与推理档位。
- 安全模型：`.pi/agents/*.md` 是仓库可控的提示词，默认只加载用户级 agents；开启 `agentScope: "both"` 前要确认仓库可信。
- 子进程的 usage 会显示在工具 details 里，但不并入父会话的用量总计（据 `examples/extensions/subagent/README.md`）。

需要更强的隔离、可杀性或独立语言运行时，用子进程而不是同进程兄弟会话。RPC 子进程模式见 [I04](I04-sandbox.md)。

## 关键规则

- **一个会话一份 `SessionManager`**。历史、分支、叶子都在它里面；共用就是共用对话（`docs/sdk.md` 把 `SessionManager` 定义为模型上下文的权威）。
- **`ModelRuntime` 共享是安全的**。provider 与凭据注册是进程级状态；不同会话各自选模型即可。测试 `two AgentSessions share one ModelRuntime and keep separate histories` 确认两个会话并发共享一个 runtime。
- **每个会话单独 `bindExtensions()`**。`createAgentSession()` 不绑定扩展，子会话同样不会自动收到 `session_start`。
- **子会话结束后先发 `session_shutdown` 再 `dispose()`**。`AgentSession.dispose()` 不派发它（测试 `dispose() does not emit session_shutdown; emitting it before dispose does`）；在长驻服务里这会留下扩展连接和定时器。
- **委派结果只回传文本或结构化摘要**。子会话的完整历史留在子会话里，不要把整段 transcript 塞回父模型，否则上下文成本翻倍。
- **并发上限、超时、深度由宿主决定**。SDK 没有这些策略，也没有每会话的 token 预算。

## 踩坑

| 症状 | 根因 | 解法 |
|---|---|---|
| 工具里调父会话的 `prompt()` 报 “streaming… steer… followUp” | 父正在运行，运行中不能再次 `prompt()` | 建独立子会话，见结构二 |
| 子会话看到了父的对话 | 共用了 `SessionManager`（或直接把父的 entries 传进去） | 每个会话新建 `SessionManager.inMemory(...)` |
| 父被中止后子还在烧 token | 子会话不共享父的 abort | 工具里监听 `signal` 并调 `child.abort()` |
| 子会话的回答是空字符串 | 子模型返回 `stopReason: "error"`，错误不抛异常 | 检查最后一条 assistant 消息的 `stopReason` / `errorMessage` |
| 子会话能跑 `bash`、读父仓库 | 资源加载器与 `tools` 用了默认值 | 子会话用 `tools: []` 或白名单，`DefaultResourceLoader` 关自动发现，必要时换 `cwd` |
| 进程退出后还有子会话的连接 / 定时器 | 只 `dispose()`，没派发 `session_shutdown` | 先 `extensionRunner.emit` 再 `dispose` |
| 并行测试里两个子 Agent 拿到对方的回复 | 两个 faux provider 同名，或共用一个回复队列 | 每个子会话独立 provider，见 [H03](H03-faux-provider.md) |
| 开了项目级子 Agent 后行为被仓库改写 | `.pi/agents/*.md` 是不可信仓库内容 | 默认只用用户级定义；`agentScope: "both"` 仅对可信仓库 |

## 相关

- 会话替换 / 分叉（不是兄弟会话）：[F02](F02-session-runtime.md) ｜ 运行时增减工具：[D02](D02-dynamic-tools.md)
- 进程与沙箱隔离、RPC 子进程：[I04](I04-sandbox.md) ｜ 离线测子 Agent：[H03](H03-faux-provider.md)
- 业务工具写法：[D01](D01-custom-tool.md) ｜ 扩展装载：[E02](E02-extension-basics.md)