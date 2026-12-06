# 二开项目结构

> 适用 1.8.0 ｜ 何时读：从零搭一个嵌入 pi 的项目，或者已有项目里与 pi 有关的代码开始散落在路由、工具和脚本各处 ｜ 核对来源：`validation/package.json` 与 `validation/tsconfig.json`（编译选项与下面的一致；验证工程把测试放在 `src/`，所以它的 `test` 脚本通配的是 `src/`）、各包 `package.json` 的 `engines` / `exports` / `dependencies`、`validation/src/24-server-integration.test.ts`

## 目标与常见误区

嵌入 pi 的代码有一个特点：**组装逻辑（建会话、传组件、绑扩展）决定安全与正确性，而业务逻辑（工具做什么、怎么回复）决定产品**。两者混在一起时，每个请求处理器都会自己写一遍 `createAgentSession()`，默认值随之泄漏，而且没法脱离模型测试。

四个最常见的错误：

- **在请求处理器里直接组装会话。** 绕过隔离配置，且每次请求都重新加载资源。
- **让会话级状态进入模块作用域。** 并发请求互相串会话。
- **把扩展写成磁盘文件再让服务端去发现。** 服务端的扩展应该内联，随代码走、随代码测。
- **照抄普通 Node 项目的 tsconfig。** `NodeNext` 下不开 `skipLibCheck` 会编译不过。

## 依赖与工程配置

`package.json`（把 `<基线版本>` 换成 [SKILL.md](../SKILL.md) 顶部声明的版本）：

```json
{
  "name": "acme-agent",
  "private": true,
  "type": "module",
  "scripts": {
    "check": "tsc --noEmit -p tsconfig.json",
    "test": "node --test \"test/**/*.test.ts\"",
    "start": "node src/main.ts"
  },
  "dependencies": {
    "@earendil-works/pi-coding-agent": "<基线版本>",
    "@earendil-works/pi-agent-core": "<基线版本>",
    "@earendil-works/pi-ai": "<基线版本>",
    "typebox": "<与 pi-coding-agent 锁定的版本一致>"
  },
  "devDependencies": {
    "@types/node": "^22",
    "typescript": "^7"
  }
}
```

- **`"type": "module"` 是必须的。** pi 的包只导出 `import` 条件，CommonJS 的 `require()` 报 `ERR_PACKAGE_PATH_NOT_EXPORTED`。
- **只装 `@earendil-works/pi-coding-agent` 就能跑**，它把同族的六个包钉在精确版本上。但只要你的代码直接 `import` 了某个包（例如为了 `Model` 类型或 faux provider 而导入 `@earendil-works/pi-ai`，为了 `Type` 而导入 `typebox`，为了 MCP 而导入 `@earendil-works/pi-mcp`），就把它写进自己的 `dependencies`：它们对你是传递依赖，pnpm 这类严格的解析器不会把它提升给你的代码。
- **所有 pi 包钉同一个版本。** 混装会在同一个进程里出现两套类型与行为。

`tsconfig.json`：

```json
{
  "compilerOptions": {
    "target": "ES2024",
    "lib": ["ES2024"],
    "module": "NodeNext",
    "moduleResolution": "NodeNext",
    "strict": true,
    "erasableSyntaxOnly": true,
    "verbatimModuleSyntax": true,
    "esModuleInterop": true,
    "skipLibCheck": true,
    "noEmit": true,
    "allowImportingTsExtensions": true,
    "types": ["node"]
  },
  "include": ["src/**/*.ts", "test/**/*.ts"]
}
```

| 选项 | 为什么 |
|---|---|
| `include` 带上 `test/` | Node 的原生类型剥离不做类型检查，所以测试文件里的类型错误 `node --test` 不会报；放进 `include`，`npm run check` 才会一起查 |
| `module` / `moduleResolution` 为 `NodeNext` | `Node16` 与 `Bundler` 也可以；`node10` 已被 TypeScript 7 移除 |
| `skipLibCheck: true` | `NodeNext` 下不开它，`pi-ai/dist/providers/*.models.d.ts` 里的 JSON 导入会报 TS1543 |
| `verbatimModuleSyntax` | 强制类型用 `import type`，否则运行时导入不存在的绑定 |
| `erasableSyntaxOnly` + `allowImportingTsExtensions` + `noEmit` | 直接用 Node 运行 `.ts`：Node 的原生类型剥离只支持可擦除语法，所以不能用枚举、参数属性、namespace；相对导入要带 `.ts` 后缀 |
| `target` / `lib` 为 `ES2024` | 与 pi 自身的构建目标一致，需要 Node 22.19.0 及以上（各包的 `engines` 字段） |

## 按生命周期分层

嵌入 pi 的代码里有三种寿命不同的东西。分层的依据不是"MVC"，而是**它活多久、谁能改它**：

| 寿命 | 包含什么 | 放哪 |
|---|---|---|
| 进程级 | `ModelRuntime`（每套凭据一个）、配置、凭据来源、指标 | `src/runtime/` |
| 会话级 | 隔离会话（`agentDir`、内存设置、`SessionManager`、资源加载器、扩展）、请求队列、事件桥 | `src/sessions/` |
| 请求级 | 一条 prompt、超时与中止、这次请求的事件出口 | `src/sessions/run.ts` 与 `src/transport/` |

```
acme-agent/
├─ package.json
├─ tsconfig.json
├─ src/
│  ├─ main.ts                 启动与优雅退出
│  ├─ runtime/
│  │  └─ model-runtime.ts     进程级：ModelRuntime、凭据来源、模型目录
│  ├─ sessions/
│  │  ├─ isolated-session.ts  会话工厂，见 server-integration.md；它调用的 giveUpAfter 从 lifecycle.ts 导入
│  │  ├─ run.ts               runOnce：超时、中止、结果与错误判定；RunTimedOutError 只在这里定义一次
│  │  ├─ lifecycle.ts         giveUpAfter 与 shutdown()：会话工厂和 main.ts 的退出路径共用
│  │  └─ queue.ts             每会话一条串行队列、全局并发上限
│  ├─ extensions/
│  │  ├─ audit.ts             审计日志
│  │  ├─ guard.ts             tool_call 政策与路径护栏
│  │  ├─ approval.ts          人工审批桥
│  │  └─ index.ts             汇总成 factories 数组
│  ├─ tools/
│  │  └─ lookup-order.ts      业务工具：纯函数 + schema
│  ├─ transport/
│  │  ├─ http.ts              路由
│  │  └─ events.ts            事件 → SSE / WebSocket 信封
│  └─ storage/
│     └─ sessions.ts          会话历史的落库与恢复
└─ test/
   ├─ kit.ts                  离线夹具：faux provider + 临时目录
   └─ *.test.ts
```

依赖只有一个方向：`transport` → `sessions` → `runtime` / `extensions` / `tools`。`tools` 与 `extensions` 不认识传输层，`storage` 只依赖会话条目的类型。

- **会话级状态绝不进模块作用域。** 它只能从 `sessions/` 创建出来的对象上拿。
- **`ModelRuntime` 是唯一可以跨会话共享的*有状态* pi 对象**（测试 `two isolated sessions can run concurrently on one shared ModelRuntime without seeing each other`）；凭据与模型目录挂在它上面，所以每套凭据一个。只读使用的 `Model` 记录、无状态的 `ExtensionFactory` 与工具定义也可以跨会话共享（据源码 `pi-ai/dist/types.d.ts` 的 `Model` 定义与 `dist/core/extensions/types.d.ts` 的 `ExtensionFactory`；[H06](scenarios/H06-multi-agent.md) 的兄弟会话示例就是复用一个运行时和模型对象）。
- **下列对象必须每会话一份**：`SettingsManager`（信任状态与设置）、`ResourceLoader` / `DefaultResourceLoader`（本会话的扩展、skill、prompt 快照）、`SessionManager`（条目树与叶子）、`AgentSession`（运行状态与队列）、以及 `bindExtensions()` 产生的 extension runner。每个兄弟会话自己 `bindExtensions()`、自己 `dispose()`（据源码 `dist/core/settings-manager.d.ts`、`dist/core/resource-loader.d.ts`、`dist/core/session-manager.d.ts`、`dist/core/agent-session.d.ts`；见 [H06](scenarios/H06-multi-agent.md)）。
- **扩展集中在一个目录。** 与 pi 事件、上下文、工具拦截有关的全部知识都在这里，审查安全策略时只看这一处。
- **工具保持纯粹。** `execute` 只依赖参数、注入的服务和 `ctx.executeTool`，不依赖传输层，这样不启动会话也能单测工具。

## 扩展与工具怎么放

- 每个扩展文件 default 导出一个 `ExtensionFactory`，由 `extensions/index.ts` 汇总成数组传给会话工厂。内联扩展随代码编译、随代码测试，也不会被 `noExtensions` 之外的发现规则意外加载。
- 需要状态（连接、缓存、审批队列）的扩展，在 `session_start` 里初始化、在 `session_shutdown` 里释放；工厂体里只做注册，原因见 [E02](scenarios/E02-extension-basics.md)。
- 服务端不要依赖磁盘上的扩展文件：那是给本机单人 CLI 用的分发方式，在服务端它意味着"从可写目录加载并执行代码"。

## 测试

三层，全部离线：

| 层 | 测什么 | 怎么测 |
|---|---|---|
| 工具 | 参数处理、返回值、错误 | 直接调用 `execute`，不需要 pi 运行时 |
| 会话行为 | 提示词、工具白名单、事件顺序、拦截与审批 | 用 faux provider 的夹具：临时 `agentDir`、内存设置与内存会话。照抄 `validation/src/kit.ts` 即可，见 [H03](scenarios/H03-faux-provider.md) |
| 模型接入 | 自定义端点或兼容网关的协议 | 起一个 `127.0.0.1` 的本地 HTTP 服务，见 [H02](scenarios/H02-custom-provider.md) |

测试里永远显式给出 `agentDir`、`SettingsManager.inMemory(..., { projectTrusted: false })` 与 `SessionManager.inMemory(...)`，否则默认值会让测试读写运行机器上的 `~/.pi`。

## 什么时候拆进程

出现以下任一情况时，把会话放进 RPC 子进程而不是留在请求进程里：需要执行不可信代码；租户之间要求强隔离；宿主不是 Node 运行时。判断依据见 [architecture.md](architecture.md)，隔离层次见 [I04](scenarios/I04-sandbox.md)。

## 踩坑

| 症状 | 根因 | 解法 |
|---|---|---|
| `pi-ai/dist/providers/*.models.d.ts` 报 TS1543 | `NodeNext` 下检查了依赖包的 JSON 导入 | `skipLibCheck: true` |
| `require()` 报 `ERR_PACKAGE_PATH_NOT_EXPORTED` | 包是 ESM-only | `"type": "module"` 并用 `import` |
| pnpm 下报找不到 `typebox` 或 `@earendil-works/pi-ai` | 它们是 pi 的传递依赖，不是你的 | 写进自己的 `dependencies` |
| 用 Node 直接跑 `.ts` 报语法错误 | 用了枚举、参数属性等不可擦除语法 | 去掉它们，或加一步真正的编译 |
| 升级 TypeScript 7 后报 TS5108 | `node10` 模块解析已被移除 | 改用 `NodeNext` / `Node16` / `Bundler` |
| `npm test` 一个测试都没跑，或测试里的类型错误从没被发现 | `test` 脚本的通配符与测试所在目录不一致；`include` 没带上测试目录 | 两者都指向同一个目录（上面的模板是 `test/`） |
| 两个并发请求读到了对方的消息 | 会话级状态放进了模块作用域 | 状态挂在会话对象上 |
| 测试跑完，本机的 pi 会话列表里多了记录 | 测试用了默认的持久化会话 | 显式传内存 `SessionManager` 与临时 `agentDir` |
| 安装后出现两套 pi 包 | 各自装了不同版本 | 全部钉在同一版本 |

## 相关

- 最小骨架：[A01](scenarios/A01-minimal-startup.md) ｜ 服务端设计：[server-integration.md](server-integration.md)
- 选型与进程边界：[architecture.md](architecture.md) ｜ 离线测试：[H03](scenarios/H03-faux-provider.md)
