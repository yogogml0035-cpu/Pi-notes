---
name: pi-agent-dev
description: |
  Use when building or changing software that embeds the pi coding-agent SDK (@earendil-works/pi-coding-agent,
  pi-agent-core, pi-ai) in its own Node/Bun process — 基于 pi 做二次开发：服务端或桌面端接入、自定义工具、
  扩展与钩子、自定义模型接入、会话与事件处理、MCP、多租户隔离与上线。
  只要任务涉及 @earendil-works/pi-coding-agent、pi-agent-core、pi-ai、createAgentSession、AgentSession、
  session.subscribe、pi.on、DefaultResourceLoader、SessionManager、ModelRuntime、defineTool，
  或用户提到 pi agent、pi sdk、pi 二开、接入 pi，就加载本 skill。
  不适用于树莓派（Raspberry Pi）、数学常数 π、Pi Network 等同名事物，也不适用于只把 pi CLI 当工具用、不写嵌入代码的任务。
  不要凭记忆写 pi 的 API：模型训练记忆里的 pi 绝大多数是 0.x，与当前版本的入口、默认值、事件语义都已不同。
  本 skill 核对到 pi SDK 1.8.0：文档里的 ts 代码块都对真实安装包编译（只编译，不运行），两类除外——
  依赖同一文档里另一个代码块所定义名字的片段，和首行标明“反例”的故意写错的示例；
  正文里带测试名引用的行为断言有对应的离线测试（多数走 faux provider，provider 兼容断言走本机 loopback；不访问外部网络、不花 token），
  标“据源码”“未实测”或指向包内文档的条目，依据只有源码、包内文档或包内元数据；
  真实 provider、Windows、真实磁盘写满没有实测，未覆盖的范围见 CHANGELOG.md 的“没有验证到的范围”。
---

# pi SDK 二开指南

> ⚠️ **版本基线 1.8.0**（`@earendil-works/pi-coding-agent` / `pi-agent-core` / `pi-ai` 同版本）。
> 你的记忆里的 pi 很可能来自 0.x。先花一分钟读下面的校准，再动手。

## 60 秒校准

这十条是 0.x 时代的记忆在基线版本上**不成立**的地方，按踩中概率排序。完整对照见 [migration-0x-to-1x.md](references/migration-0x-to-1x.md)。

| 你可能记得 | 基线版本的现实 |
|---|---|
| `@mariozechner/pi-coding-agent` | 包名是 `@earendil-works/pi-coding-agent`。旧名止于 0.73.1 |
| `AuthStorage.create()`、`ModelRegistry.create()`、`authStorage` 选项 | 都不可用了：`AuthStorage` 不再从主入口导出，`ModelRegistry` 只能 `new ModelRegistry(runtime)`。模型与凭据统一走 `ModelRuntime.create({ authPath, modelsPath })` |
| `import { getModel } from "@earendil-works/pi-ai"` | 主入口不导出它。用 `modelRuntime.getModel(provider, id)`；`/compat` 入口里的 `getModel` 已弃用并计划删除 |
| `import { Type } from "@earendil-works/pi-ai"`（宿主代码） | 宿主工程里从 `typebox` 导入，并把它声明为自己的依赖 |
| `session.agent.state.messages = [...]` 改历史 | 编译通过、运行无效。`SessionManager` 才是会话历史的权威 |
| `tools: [createReadTool(cwd)]` 或 `readOnlyTools` | `tools` 是**工具名字符串**数组；工具对象走 `customTools` 或扩展。不传时 `read` / `bash` / `edit` / `write` 四个内置工具默认全部激活 |
| `createAgentSession()` 之后扩展就开始工作 | 不会。必须 `await session.bindExtensions({...})`，`session_start` 才会派发 |
| `agent_end` 表示本轮结束 | 之后可能还有重试、溢出压缩、排队消息。完成信号是 `agent_settled`；`prompt()` resolve 只在它确实发起了运行时才算，比事件晚；文本被接走时不发起运行就 resolve，但仍要等接走它的处理器返回；被推迟时立即 resolve |
| `pi-agent-core` 带 harness、会话、压缩 | 1.0.0 起只剩 `Agent`、agent 循环、proxy 流和类型。`./harness/*`、`./node` 子路径已删除 |
| CLI 自带 MCP、codemode、tool_search | SDK 会话**不加载**这些内置扩展，要自己加进 `extensionFactories` |

另有六条最容易让服务端出事的默认值：

- **默认读、也可能写运行机器的 `~/.pi`**：凭据、模型、设置都在那里；没有 `auth.json` 时 `ModelRuntime.create()` 会新建一个空文件；设置里声明的包还会在 `reload()` 时被自动安装，五个 `no*` 开关也拦不住。进程环境变量里的 provider 密钥对模型运行时同样可见，`auth.json` 为空也能发出请求。
- **默认信任当前目录**：`<cwd>/.pi/extensions/` 下的 `.ts` 会被当作代码加载执行。`SettingsManager.inMemory()` 不传选项时同样信任。
- **上下文文件不受项目信任约束**：`AGENTS.md` 会从 cwd 的各级祖先目录被发现并进入提示词，`projectTrusted: false` 拦不住它。
- **不传 `tools` 时四个内置工具全部激活**：`read` 能读任意路径，`write` / `edit` 能改文件，`bash` 以宿主用户的权限执行任意命令，并继承宿主进程的全部环境变量，`echo $API_KEY` 就能拿到你的凭据。`tools` 是名字白名单，不是开关。
- **会话默认落盘**：不传 `sessionManager` 时，会话以 JSONL 文件写进 `<agentDir>/sessions/`；`agentDir` 缺省就是 `~/.pi/agent`。
- **无界面时 `ctx.ui.confirm()` 恒为 `false`**：依赖确认框的工具会被静默拦截。

## 适用范围

本 skill 面向**把 pi 嵌进自己的程序**的开发：Node/Bun 服务、桌面应用、工作流引擎、多 Agent 编排。主要覆盖 `@earendil-works/pi-coding-agent` 的高层 SDK，并在 [architecture.md](references/architecture.md) 里说明何时该改用 `pi-agent-core`、`pi-durable` 或 RPC 子进程。

不在范围：pi CLI 与终端界面的使用、主题与按键、仅面向终端的渲染 API、自己写终端界面组件（`pi-tui`）、直接使用 `pi-agent-core` 的低层循环与代理流（`agentLoop`、`runToolCall`、`streamProxy`）、`@earendil-works/pi-durable`。这些以安装包自带的文档与类型声明为准，入口见 [source-fallback.md](references/source-fallback.md)。

## 版本协议

1. **安装一律钉基线，三个包同版本**：`npm install --save-exact @earendil-works/pi-coding-agent@1.8.0 @earendil-works/pi-agent-core@1.8.0 @earendil-works/pi-ai@1.8.0`。不装 `latest`：1.x 从 2026-10-01 的 1.0.0 到基线发了 16 个版本，`pi-coding-agent` 自己的变更记录里有 8 个带 `Breaking Changes`。单包的 16 与 8 由测试 `the 1.x version and breaking-change counts printed in SKILL.md match the installed pi-coding-agent CHANGELOG` 从安装包的 `CHANGELOG.md` 统计；三个包合起来是 12 个，这个数离线核对不了，来自官方仓库 1.8.0 标签下的 `packages/ai/CHANGELOG.md` 与 `packages/agent/CHANGELOG.md`。

   宿主代码自己 `import "typebox"` 时，把 `typebox` 也声明为依赖，版本跟随 `pi-coding-agent` 的 `dependencies.typebox`（基线是 1.3.27，npm 上的最新版可能更新）。Node 低于 22.19.0 的环境只能装 dist-tag `legacy-node20`（0.x 线），本 skill 不适用。
2. **动手前确认项目里装的是哪个版本**：读 `node_modules/@earendil-works/pi-coding-agent/package.json` 的 `version`，另外两个包也各读一次。三个包版本不一致时，同一进程里会出现两套类型。不等于基线时，本 skill 的默认值、事件集合、选项名都可能过期，按下文"源码兜底"以安装包为准，并告诉用户这个差异。
3. **升级前评估**：读**项目当前版本到目标版本之间**每个版本的变更记录，从嵌入角度列出受影响的点，交用户决定。不只是 `Breaking Changes`：`Fixed` / `Changed` 里涉及 SDK 的条目也会改变嵌入方看到的结果，例如 1.6.0 对 `toolActivation: "auto"` 的修复就记在 `Fixed` 下。按事件名、选项名、工具选择的关键词检索（配方见 [source-fallback.md](references/source-fallback.md)）。npm 包里只有 `pi-coding-agent` 自带 `CHANGELOG.md`；`pi-ai` 与 `pi-agent-core` 的变更记录在官方仓库的 `packages/ai/CHANGELOG.md` 与 `packages/agent/CHANGELOG.md`，需要联网查看，离线时只能对比 `.d.ts` 或写探针。最容易被升级改掉的断言：事件集合与数量、默认值、选项名、工具选择规则、五个 `no*` 开关的范围。
4. **升级后排查自己的项目**：① 读项目当前版本到目标版本之间每个版本的变更记录（`Breaking Changes`，以及 `Fixed` / `Changed` 里涉及 SDK 的条目），按事件集合与数量、默认值、选项名、工具选择规则、五个 `no*` 的范围列一份风险清单；② 跑项目自己的测试，没覆盖到的行为照 [source-fallback.md](references/source-fallback.md) 用 faux provider 写十行探针去问安装包；③ 对照 [migration-0x-to-1x.md](references/migration-0x-to-1x.md) 与 [pitfalls.md](references/pitfalls.md) 找已知差异。本 skill 的 `npm run verify` 只证明本 skill 的断言，不验证你的项目。
5. **升级后更新本 skill**：按 [skill-maintenance.md](references/skill-maintenance.md) 走，先让验证套件变绿再改文档。

## 心智模型

```
createAgentSession(options)        组装：模型运行时 + 设置 + 会话存储 + 资源加载器 + 工具
        │
        ├─ session.bindExtensions()   启动扩展：派发 session_start，接上 UI 与错误监听
        │
        ├─ session.prompt(text)       驱动一轮运行；确实发起运行时在 agent_settled 之后 resolve，文本被接走时不发起运行就 resolve、但要等接走它的处理器返回，被推迟时立即 resolve；模型错误不抛异常
        │
        ├─ session.subscribe(fn)      宿主观察通道：12 个共享事件 + 11 个会话状态事件；不被等待，抛出的异常会让 prompt() reject
        │
        └─ pi.on(event, fn)           扩展通道：12 个共享事件 + 29 个扩展专属事件；逐个 await（两个例外见 04），可改写可拦截
```

三条不变量：

- **会话历史以 `SessionManager` 为准**，发给模型的上下文是它的投影。改历史用 `SessionManager` 的方法，不改 `agent.state`。
- **系统提示词是分节拼出来的**（`preamble / tools / rules / docs / addendum / project_context / skills / cwd`）。换掉 `preamble` 不等于得到最终提示词。
- **工具通过 API 的工具声明发给模型**，不依赖系统提示词里列了什么。

## 二开起步检查清单

默认值是为"本机单人编码助手"准备的。下表左侧是默认行为，右侧是宿主应用通常要做的决定。**逐项做出选择**，不要默认沿用。

| 默认行为 | 要决定的事 | 去哪 |
|---|---|---|
| 人设是 pi 的编码助手 | 换成产品自己的提示词 | [A03](references/scenarios/A03-system-prompt.md) |
| `read` `bash` `edit` `write` 全开 | 留哪些内置工具；业务工具怎么注册 | [A04](references/scenarios/A04-tool-whitelist.md)、[D01](references/scenarios/D01-custom-tool.md) |
| 会话以 JSONL 文件写进 `<agentDir>/sessions/`（默认在家目录） | 内存会话 + 自己落库，还是沿用 JSONL 文件 | [F01](references/scenarios/F01-session-persistence.md) |
| 读 `~/.pi` 下的凭据与模型，也读进程环境变量里的 provider 密钥 | 凭据从哪来；多租户的组件与状态怎么隔离 | [B01](references/scenarios/B01-auth-config.md)、[A05](references/scenarios/A05-custom-cwd.md)（自备密钥 + 每租户组件与状态隔离的唯一端到端示例）、[服务端接入](references/server-integration.md) |
| 读盘上的设置文件，可能写回 | 用内存设置并显式给出关键项 | [B02](references/scenarios/B02-settings.md) |
| 信任 `cwd` 的项目级资源（`inMemory()` 也一样） | 服务端一律显式 `projectTrusted: false`，cwd 指向可控目录 | [B04](references/scenarios/B04-project-trust.md)、[A05](references/scenarios/A05-custom-cwd.md) |
| 发现 `~/.pi`、`~/.agents/skills` 与 `cwd` 下的 skills、模板、上下文文件 | 要不要发现（五个 `no*` 开关成套设，它们不管项目信任、也不阻止包安装）；上下文文件不受项目信任约束，要单独关 | [C01](references/scenarios/C01-custom-skill.md)、[C03](references/scenarios/C03-context-files.md)、[A05](references/scenarios/A05-custom-cwd.md) |
| 没有界面，`ctx.ui.*` 是空实现 | 人工审批、追问由谁应答 | [D04](references/scenarios/D04-confirm-destructive.md) |
| `cacheWarming: "idle"`（运行后发付费预热请求） | 服务端设为 `"off"` | [B02](references/scenarios/B02-settings.md) |
| `bash` 以宿主用户权限执行，并继承全部环境变量 | 进程外隔离；路径与命令护栏；凭据不进 `process.env` | [I04](references/scenarios/I04-sandbox.md)、[D06](references/scenarios/D06-protected-paths.md) |
| `prompt()` 没有截止时间：不响应中止信号的工具、永不返回的扩展处理器都能让它一直不返回 | 每个请求的超时；超时后会话怎么处置；退出时给扩展留多久 | [服务端接入](references/server-integration.md)、[F04](references/scenarios/F04-abort-session.md) |
| 订阅回调的异常会让 `prompt()` reject；扩展的异常没绑 `onError` 就无声消失 | 错误从哪里接出来，接到哪个日志 | [04](references/sdk_doc/04-events.md)、[服务端接入](references/server-integration.md) |
| 斜杠开头的 `prompt()` 会派发扩展命令、展开 skill 与模板（`expandPromptTemplates` 默认 `true`）；`input` 处理器拦不住命中的命令 | 外部原始文本进会话之前，要不要关掉展开、要不要在宿主侧解析命令 | [C02](references/scenarios/C02-prompt-templates.md)、[E05](references/scenarios/E05-input-transform.md)、[服务端接入](references/server-integration.md) |

服务端的并发模型、事件桥、错误传播与优雅退出集中写在 [server-integration.md](references/server-integration.md)。

## 构建路线

从零搭一个嵌入 pi 的项目，按这个顺序读：

1. **定形态**：进程内 SDK、RPC 子进程、`pi-agent-core` 自管循环，还是 `pi-durable` → [architecture.md](references/architecture.md)
2. **搭骨架**：环境约束、依赖、最小会话、目录分层 → [A01](references/scenarios/A01-minimal-startup.md)、[project-structure.md](references/project-structure.md)
3. **接模型**：凭据来源、兼容端点、选模 → [B01](references/scenarios/B01-auth-config.md)、[H02](references/scenarios/H02-custom-provider.md)、[B03](references/scenarios/B03-available-models.md)
4. **换默认值**：过一遍上面的检查清单
5. **加工具与护栏**：业务工具、工具拦截、审批、路径限制 → [D01](references/scenarios/D01-custom-tool.md)、[E01](references/scenarios/E01-tool-intercept.md)、[D04](references/scenarios/D04-confirm-destructive.md)、[D06](references/scenarios/D06-protected-paths.md)
6. **接事件**：先读 [sdk_doc/04](references/sdk_doc/04-events.md)，再做流式输出 → [E06](references/scenarios/E06-streaming-events.md)
7. **会话控制**：恢复、中止、插话、压缩 → [F02](references/scenarios/F02-session-runtime.md)、[F04](references/scenarios/F04-abort-session.md)、[F05](references/scenarios/F05-steer-session.md)
8. **测试**：用 faux provider 离线跑通，不花 token → [H03](references/scenarios/H03-faux-provider.md)；可运行的参考实现在 `validation/src/examples/`（见 [validation/README.md](validation/README.md)）
9. **上线前**：隔离、并发、超时与退出 → [server-integration.md](references/server-integration.md)、[I04](references/scenarios/I04-sandbox.md)；要分发扩展或 skill → [I01](references/scenarios/I01-pi-package.md)

## 意图总表

按"我想做什么"找文件。编号保留在文件名里。

### A · 启动与组装

| 我想… | 详见 |
|---|---|
| 最小跑起来，了解每个默认值的后果 | [A01](references/scenarios/A01-minimal-startup.md) |
| 选模型 / 推理档位 | [A02](references/scenarios/A02-model-selection.md) |
| 换系统提示词 / 人设 | [A03](references/scenarios/A03-system-prompt.md) |
| 决定开哪些工具 | [A04](references/scenarios/A04-tool-whitelist.md) |
| 指定工作目录并隔离环境 | [A05](references/scenarios/A05-custom-cwd.md) |
| 加载扩展文件 / 内联扩展 / 内置扩展 | [A06](references/scenarios/A06-load-extensions.md) |

### B · 模型、认证与设置

| 我想… | 详见 |
|---|---|
| 配置 API key、OAuth、凭据来源 | [B01](references/scenarios/B01-auth-config.md) |
| 管理设置项（压缩、重试、缓存预热等） | [B02](references/scenarios/B02-settings.md) |
| 列出可用模型 | [B03](references/scenarios/B03-available-models.md) |
| 处理项目信任 | [B04](references/scenarios/B04-project-trust.md) |

### C · 上下文资源

| 我想… | 详见 |
|---|---|
| 加载 / 过滤 / 内联定义 Skill | [C01](references/scenarios/C01-custom-skill.md) |
| 定义 `/command` 提示词模板 | [C02](references/scenarios/C02-prompt-templates.md) |
| 注入或屏蔽 AGENTS.md 类上下文文件 | [C03](references/scenarios/C03-context-files.md) |

### D · 工具

| 我想… | 详见 |
|---|---|
| 写业务工具 | [D01](references/scenarios/D01-custom-tool.md) |
| 运行时增减工具；控制工具对模型可见还是仅供嵌套调用 | [D02](references/scenarios/D02-dynamic-tools.md) |
| 危险操作要人工确认 | [D04](references/scenarios/D04-confirm-destructive.md) |
| 限制工具只能访问特定目录 | [D06](references/scenarios/D06-protected-paths.md) |

### E · 扩展与事件

| 我想… | 详见 |
|---|---|
| 拦截 / 改写工具调用，脱敏工具结果 | [E01](references/scenarios/E01-tool-intercept.md) |
| 写第一个扩展 | [E02](references/scenarios/E02-extension-basics.md) |
| 在运行、回合、会话各阶段挂逻辑 | [E04](references/scenarios/E04-lifecycle-hooks.md) |
| 处理 / 改写 / 吞掉用户输入 | [E05](references/scenarios/E05-input-transform.md) |
| 把流式输出接到 SSE / WebSocket | [E06](references/scenarios/E06-streaming-events.md) |

### F · 会话

| 我想… | 详见 |
|---|---|
| 持久化到自己的存储 / 恢复会话 | [F01](references/scenarios/F01-session-persistence.md) |
| 新建 / 切换 / 分叉会话 | [F02](references/scenarios/F02-session-runtime.md) |
| 中止运行 | [F04](references/scenarios/F04-abort-session.md) |
| 运行中插话、排队、读取历史 | [F05](references/scenarios/F05-steer-session.md) |

### G · 上下文与记忆

| 我想… | 详见 |
|---|---|
| 每次请求注入外部上下文 | [G01](references/scenarios/G01-context-injection.md) |
| 自定义压缩策略 | [G02](references/scenarios/G02-custom-compaction.md) |
| 切换或离开分支时让模型先总结那段历史（没有独立的"自动总结"） | [G03](references/scenarios/G03-auto-summarize.md) |
| 回合开始时预加载数据（以及为什么不建议） | [G04](references/scenarios/G04-preload-context.md) |

### H · 高级主题

| 我想… | 详见 |
|---|---|
| 完全手动组装所有组件 | [H01](references/scenarios/H01-full-control.md) |
| 接入 OpenAI 兼容端点或自定义协议 | [H02](references/scenarios/H02-custom-provider.md) |
| 不花 token 做测试 | [H03](references/scenarios/H03-faux-provider.md) |
| 多 Agent 协作 / 子 Agent | [H06](references/scenarios/H06-multi-agent.md) |
| 评估企业内网模型接口能否接入 | [H07](references/scenarios/H07-enterprise-interface.md) |
| 在 SDK 会话里用 MCP、codemode、tool_search | [H08](references/scenarios/H08-codemode-mcp.md) |

### I · 隔离与分发

| 我想… | 详见 |
|---|---|
| 打包分发扩展或 Skill；扩展如何带第三方依赖 | [I01](references/scenarios/I01-pi-package.md) |
| 沙箱与进程隔离 | [I04](references/scenarios/I04-sandbox.md) |

### 服务端接入

| 我想… | 详见 |
|---|---|
| 多租户 / 并发：每个会话一份什么、哪些能共享 | [服务端接入](references/server-integration.md)、[A05](references/scenarios/A05-custom-cwd.md)（每租户自备密钥的完整示例）、[project-structure.md](references/project-structure.md) |
| 给每个请求加超时，处理卡住的运行，优雅退出 | [服务端接入](references/server-integration.md)、[F04](references/scenarios/F04-abort-session.md) |
| 统计 token 用量、控制成本、接入日志与指标 | [服务端接入](references/server-integration.md)、[G02](references/scenarios/G02-custom-compaction.md) |
| 上线前做一次安全复核（工具、凭据、路径、包、上下文文件） | [服务端接入](references/server-integration.md)、[I04](references/scenarios/I04-sandbox.md)、[D06](references/scenarios/D06-protected-paths.md)、[B04](references/scenarios/B04-project-trust.md)、[I01](references/scenarios/I01-pi-package.md) |
| 判断某个"没生效 / 没报错"的现象从哪查 | [踩坑总表](references/pitfalls.md) |

## SDK 速查

| 模块 | 内容 | 详细 |
|---|---|---|
| `createAgentSession` | 每个选项的含义、默认值、内部步骤 | [01](references/sdk_doc/01-create-agent-session.md) |
| `AgentSession` | `prompt` / `steer` / `followUp` / `abort` / 状态读取 | [02](references/sdk_doc/02-agent-session.md) |
| `AgentSessionRuntime` | 新建 / 切换 / 分叉 / 导入与重绑定 | [03](references/sdk_doc/03-agent-session-runtime.md) |
| 事件系统 | 两条通道、52 个事件、结束信号 | [04](references/sdk_doc/04-events.md) |
| `ModelRuntime` | 模型查询、凭据、运行时密钥 | [05](references/sdk_doc/05-model-runtime.md) |
| 工具定义 | `ToolDefinition` 字段、exposure、内置工具工厂 | [06](references/sdk_doc/06-tools.md) |
| `ExtensionAPI` | `pi.on` 全表、`ctx`、注册方法 | [07](references/sdk_doc/07-extensions-api.md) |
| `DefaultResourceLoader` | 提示词、skills、模板、上下文文件的装配 | [08](references/sdk_doc/08-resource-loader.md) |
| `SessionManager` | 条目树、创建与恢复、JSONL | [12](references/sdk_doc/12-session-manager.md) |
| `SettingsManager` | 嵌入者关心的设置项与默认值 | [13](references/sdk_doc/13-settings-manager.md) |

## 出错了从哪查

按症状查 [pitfalls.md](references/pitfalls.md)。最常见的三类：

- **静默无效**：分支永不命中、调用被丢弃、没有任何日志。多半是没调 `bindExtensions()`、改了不该改的对象，或者在纯 JS 里把扩展事件写在了 `subscribe` 里（TypeScript 项目里这种写法过不了编译，报 TS2367）。
- **默认值泄漏**：读到了开发机的 `~/.pi`、加载了用户目录里的扩展、`cacheWarming` 在计费。
- **模型错误没抛异常**：它是一条 `stopReason: "error"` 的 assistant 消息，检查最后一条 assistant 消息。

## 源码兜底

本 skill 没覆盖、或与实际行为冲突时，**不要凭记忆推断**。装了 pi 的项目本地就有权威资料，优先级从高到低：

| 层 | 查什么 | 回答什么问题 |
|---|---|---|
| 1 | `node_modules/@earendil-works/pi-coding-agent/examples/sdk/*.ts` | 怎么做 X（官方示例随包发布，且与包同版本） |
| 2 | `node_modules/@earendil-works/pi-coding-agent/docs/*.md` | X 是什么、有哪些能力 |
| 3 | `node_modules/@earendil-works/*/dist/**/*.d.ts` | 某符号有哪些字段和方法 |
| 4 | `node_modules/@earendil-works/*/dist/**/*.js` | 为什么是这样 |

**装好的包大于本 skill**。两者冲突时以包为准，并提示用户本 skill 该更新了。检索配方与路径导航见 [source-fallback.md](references/source-fallback.md)。

读包内文档而不是网上的 `/latest`：官方站点的 `latest` 对应主分支，可能领先于你安装的版本。

## 维护

- 验证套件在 [validation/](validation/README.md)，`npm run verify` 离线跑完全部检查。
- 发现文档与实际不符、或要把 skill 对齐新版本：按 [skill-maintenance.md](references/skill-maintenance.md)。
- 变更记录：[CHANGELOG.md](CHANGELOG.md)。
