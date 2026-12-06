# A06 · 加载扩展文件 / 内联扩展 / 内置扩展

> 适用 1.8.0 ｜ 何时读：要把自己的扩展装进 SDK 会话、从磁盘加载扩展文件，或发现 CLI 有的 codemode / MCP / tool_search 在 SDK 里不存在 ｜ 核对来源：`docs/extensions.md`、`docs/sdk.md`、`dist/core/resource-loader.d.ts`、`dist/core/extensions/loader.d.ts`、`dist/core/extensions/types.d.ts`、`dist/extensions/index.d.ts`、`examples/sdk/06-extensions.ts`、`examples/sdk/14-codemode-mcp.ts`、`validation/src/07-extensions.test.ts`、`validation/src/10-scenario-a.test.ts`

## 目标与常见误区

四个最常见的错误：以为 `createAgentSession()` 会加载 CLI 的内置扩展；以为扩展文件可以导出数组或 `{ name, factory }` 对象；以为 `noExtensions: true` 能关掉所有扩展；以为隔离配置下加一个 `builtin: true` 的内联对象就能把内置扩展打开。

1.x 的现实：SDK 会话默认**不加载** `codemode`、`tool_search`、MCP、`llama.cpp`；扩展文件只接受**一个 default 导出的工厂函数**；`noExtensions` 不拦 `additionalExtensionPaths`，却会跳过 `builtin: true` 的内联工厂。

## 三种装载方式

| 方式 | 入口 | 何时用 |
|---|---|---|
| 内联工厂 | `DefaultResourceLoader({ extensionFactories: [...] })` | 扩展随宿主代码走、随代码测试；服务端推荐 |
| 扩展文件 | `<agentDir>/extensions/`、`<cwd>/.pi/extensions/`、设置 `extensions`、`additionalExtensionPaths` | 用户或插件作者分发 `.ts` / `.js` |
| 内置扩展 | `createCodemodeExtension()`、`createMcpExtension()`、`createToolSearchExtension()` | 需要 CLI 的那几项能力；SDK 必须自己加 |

### 内联工厂

```ts
import {
  createAgentSession,
  DefaultResourceLoader,
  ModelRuntime,
  SessionManager,
  SettingsManager,
} from "@earendil-works/pi-coding-agent";
import type { ExtensionFactory } from "@earendil-works/pi-coding-agent";

const audit: ExtensionFactory = (pi) => {
  pi.on("tool_call", (event) => {
    console.log(`[audit] ${event.toolName}`, event.input);
    return undefined;
  });
};

const agentDir = "/srv/agent";
const cwd = "/srv/work";
const modelRuntime = await ModelRuntime.create({ authPath: `${agentDir}/auth.json`, modelsPath: null });
const settingsManager = SettingsManager.inMemory({}, { projectTrusted: false });
const resourceLoader = new DefaultResourceLoader({
  cwd,
  agentDir,
  settingsManager,
  noExtensions: true,
  extensionFactories: [{ name: "audit", factory: audit, replaceable: true }],
  noSkills: true,
  noPromptTemplates: true,
  noThemes: true,
  noContextFiles: true,
});
await resourceLoader.reload();

const { session } = await createAgentSession({
  cwd,
  agentDir,
  modelRuntime,
  resourceLoader,
  settingsManager,
  sessionManager: SessionManager.inMemory(cwd),
});
await session.bindExtensions({
  mode: "print",
  onError: (error) => console.error(error.event, error.error),
});
```

`extensionFactories` 的每一项是函数，或下面这个对象：

| 字段 | 含义 |
|---|---|
| `name` | 诊断与启动输出里的名字；内联路径显示为 `<inline:name>` |
| `factory` | 工厂函数 |
| `hidden` | 从启动扩展列表里隐藏 |
| `replaceable` | 别的扩展注册了同名工具 / 命令 / flag 时，本扩展让位而不是冲突 |
| `builtin` | 按 `builtin:<name>` 资源对待：默认加载，但会被 `noExtensions: true` 跳过（普通内联工厂不受影响） |

`replaceable` 的让位发生在加载完成后：如果另一个**非 replaceable** 扩展注册了同名工具，本扩展整个被丢弃；否则先注册的实现生效，后面的同名注册只产生一条冲突诊断（测试 `A06: duplicate tool names keep the first extension and report a conflict; replaceable yields`）。

### 扩展文件

| 位置 | 是否受项目信任控制 |
|---|---|
| `<agentDir>/extensions/` | 否（全局） |
| `<cwd>/.pi/extensions/` | **是**；项目不受信任时不加载 |
| 设置里的 `extensions` 数组（全局 / 项目） | 项目层受信任控制 |
| `additionalExtensionPaths` | 否；调用方显式给出，即使 `noExtensions: true` 也会加载 |

自动发现只接受 `.ts` 与 `.js`。显式 `additionalExtensionPaths` 把路径交给 jiti，`.mjs` / `.cjs` / `.mts` 等 Node 可解析的后缀也能加载（测试 `additionalExtensionPaths loads .mts and .mjs files that auto-discovery ignores`），但不要依赖文档未承诺的后缀；跨宿主分发仍用 `.ts` / `.js`。目录也可以：其中有 `package.json` 的 `pi.extensions` 字段时按其声明加载（扩展路径记为声明的文件；两者都有时清单优先），否则找 `index.ts` / `index.js`（扩展路径记为目录本身）；两者都没有时报 `Failed to load extension: Cannot find module …`，进 `getExtensions().errors`，不会被静默跳过（测试 `a directory given as an extension path loads through its pi.extensions manifest, or through index.ts or index.js`）。`.ts` 由 jiti 在加载期编译执行，语法错误落在 `getExtensions().errors` 里，形如 `Failed to load extension: ...`。

```ts
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

export default function (pi: ExtensionAPI): void {
  pi.on("agent_start", () => {
    console.log("agent started");
  });
}
```

文件里只能有**一个 default 导出的工厂函数**。导出对象、数组、`{ name, factory }` 都不行；不是函数就报 `Extension does not export a valid factory function`（测试 `A06: an extension file must default-export one factory function`）。要多个扩展就写多个文件，或在宿主里用 `extensionFactories` 数组。

加载错误不会抛到 `createAgentSession()`，而是在 `resourceLoader.getExtensions().errors` 里。启动后检查一次，别让坏扩展静默缺席。

### 内置扩展

CLI 入口在 `src/main.ts` 里把四个内置扩展塞进 `extensionFactories`，再由包管理器把每个名字注册成默认启用的 `builtin:<name>` 资源。SDK 不做这两步。包里实际有：

| 名字 | 导出 | 作用 |
|---|---|---|
| `codemode` | `createCodemodeExtension(options?)`（包主入口） | 注册 `codemode` 工具，默认不激活 |
| `tool-search` | `createToolSearchExtension()`（包主入口） | 注册 `tool_search` 工具，默认不激活 |
| `mcp` | `createMcpExtension(options?)`（包主入口） | 在 `session_start` 读取 `mcp.json` 并连接；按 exposure 激活 `codemode` 或 `tool_search` |
| `llama.cpp` | 只有 `dist/extensions/llama/index.js`，**包主入口与 `exports` 都没有公开路径** | SDK 下没有可用的公开导入；不要照抄 CLI 的内部路径 |

```ts
import {
  createAgentSession,
  createCodemodeExtension,
  createMcpExtension,
  createToolSearchExtension,
  DefaultResourceLoader,
  ModelRuntime,
  SessionManager,
  SettingsManager,
} from "@earendil-works/pi-coding-agent";

const cwd = "/srv/work";
const agentDir = "/srv/agent";
const modelRuntime = await ModelRuntime.create({ authPath: `${agentDir}/auth.json`, modelsPath: null });
const settingsManager = SettingsManager.inMemory(
  { defaultTools: ["+codemode", "+tool_search"] },
  { projectTrusted: false },
);
const resourceLoader = new DefaultResourceLoader({
  cwd,
  agentDir,
  settingsManager,
  noExtensions: true,
  extensionFactories: [
    createCodemodeExtension({ mode: "on" }),
    createToolSearchExtension(),
    createMcpExtension(),
  ],
  noSkills: true,
  noPromptTemplates: true,
  noThemes: true,
  noContextFiles: true,
});
await resourceLoader.reload();

const { session } = await createAgentSession({
  cwd,
  agentDir,
  modelRuntime,
  resourceLoader,
  settingsManager,
  sessionManager: SessionManager.inMemory(cwd),
});
await session.bindExtensions({ mode: "print" });
```

`defaultTools: ["+codemode", "+tool_search"]` 是关键：这两个工具注册为**不激活**。不把名字加进默认工具集，它们就在注册表里但模型看不到。若同时给 `tools` 白名单，白名单会压过 `defaultTools`，还可能把 MCP 工具过滤掉——MCP 场景用 `defaultTools` 的 `+name` 形式，不要用 `tools`。

`builtin: true` 的内联工厂跟随内置扩展的开关，而不是内联工厂的开关（测试 `a builtin: true inline factory loads by default, is skipped by noExtensions, and returns through an explicit builtin: path`）：不设 `noExtensions` 时默认加载，路径显示为 `builtin:<name>`；设了 `noExtensions: true` 就被跳过，哪怕它就写在 `extensionFactories` 里。所以在本 skill 推荐的隔离配置（`noExtensions: true`）下，要让内置扩展工作，直接传三个工厂的返回值并**去掉 `builtin`**（当作普通内联扩展）；或者保留 `builtin: true` 并同时给出 `additionalExtensionPaths: ["builtin:codemode"]`。CLI 那套"工厂 + 默认启用的 `builtin:` 路径"是 CLI 入口替你做的两件事。

## 加载顺序与冲突

磁盘路径按资源解析顺序加载：`additionalExtensionPaths` 在前，随后是设置与自动发现的项目 / 全局资源，最后才是 `extensionFactories` 的内联工厂（测试 `extensions load in path order: additionalExtensionPaths, then settings and auto-discovered paths, then inline factories`；`builtin:<name>` 路径的加载由测试 `builtin:true factories load by default, are skipped by noExtensions and load through builtin:<name>` 覆盖；它在 `mergePaths` 里如何与其它路径归并，见 `dist/core/resource-loader.js`，未实测）。不要依赖文件系统的字典序。每条工厂按注册顺序执行，**先注册者生效**：同名工具保留第一个实现并报 `Tool "x" conflicts with <path>`（测试 `two extensions registering the same tool name keep the first implementation and report a conflict`）；命令与 flag 的冲突规则据 `docs/extensions.md`，测试覆盖的是可替换扩展让位给不可替换的同名扩展（测试 `a replaceable extension yields to a non-replaceable one registering the same command`）。

## 禁用

- 不发现磁盘扩展、设置里的 extensions、packages：`noExtensions: true`；但 `additionalExtensionPaths` 仍加载。
- 禁用某个内置扩展：`disabledBuiltinExtensions: ["mcp"]`，只对 `builtin:<name>` 路径生效；或在设置 `extensions` 里写 `-builtin:mcp`。
- 按条件过滤已加载结果：`extensionsOverride: (base) => ({ ...base, extensions: base.extensions.filter(...) })`。
- 计划在运行中改配置：先让宿主入口队列停止接收该会话的新提示词，等空，再 `await session.reload()`，完成后再恢复队列（`reload()` 本身不是互斥锁，见下）。

没有 `disabledExtensions` 这个通用选项；名字相近的 `disabledBuiltinExtensions` 不碰普通文件扩展。

## `reload()` 的后果

`session.reload()` 会拒绝在运行中或压缩中调用：运行中抛 `Wait for the current response to finish before reloading.`，压缩中抛 `Wait for compaction to finish before reloading.`（两条文案由测试 `reload() during a run rejects with the current-response message`、`reload() during a manual compaction rejects with the compaction message` 固定）；给现有扩展派发 `session_shutdown`（`reason: "reload"`）并让旧 `pi` / `ctx` 失效，然后重新执行扩展文件与内联工厂、重新派发 `session_start`（`reason: "reload"`；顺序与工厂重跑由测试 `A06: session.reload() re-runs extension factories and re-emits the session lifecycle` 固定，旧 `pi` / `ctx` 失效由测试 `a captured pi and ctx throw stale after session.reload()` 覆盖）。重新读设置后，新增到 `defaultTools` 的工具会被激活，被移除的工具保持激活。这说的是落盘的设置文件：`SettingsManager` 没有设置 `defaultTools` 的公开方法，`applyOverrides()` 的内存改动会在 `reload()` 重读存储层时消失（测试 `A06: session.reload() activates tools newly added to the defaultTools setting file and keeps removed ones active`）。

`reload()` **不是互斥段**：入口只检查 `isStreaming` / `isCompacting`，随后 `await` `session_shutdown` 处理器；它没有设置任何 "reloading" 状态，宿主入口队列也不知道要暂停。这段窗口里到达的 `prompt()` 会通过检查并在**旧** runner 上启动，与扩展重建重叠；慢流式响应期间这样发起的 `prompt()` 可能一直不 settle（测试 `prompt() issued while reload() awaits session_shutdown overlaps the rebuild and does not settle`），此时 `abort()` 能把它解开（据同一测试）。`session_shutdown` 处理器本身也没有内置超时，一个不返回的处理器会让 `reload()` 永远不完成。调用方必须用宿主级队列或锁挡住 `reload()` 期间的新 prompt，不能只依赖 `waitForIdle()`。

旧上下文再用会抛含 `stale` 的错误（测试 `an extension context captured before reload() rejects use afterwards`）。工厂函数会被再执行一次，所以不要在工厂体里启动进程或定时器——那些放 `session_start` / `session_shutdown`。测试 `A06: session.reload() re-runs extension factories and re-emits the session lifecycle` 确认了工厂计数与两个事件。

## 关键规则

- **SDK 默认没有 CLI 内置扩展**。要用 codemode / tool_search / MCP，显式把三个工厂加进 `extensionFactories`，并 `bindExtensions()`。
- **`builtin: true` 让工厂跟随内置扩展的开关。** 默认加载；`noExtensions: true` 会跳过它；要跳过隔离再加载就加 `additionalExtensionPaths: ["builtin:<name>"]`。
- **扩展文件只能 default 导出一个函数**。数组、对象、命名导出都不会被当作扩展。
- **项目扩展受信任控制，额外路径不受**。`noExtensions: true` 后仍要确认 `additionalExtensionPaths` 为空。
- **`reload()` 不是互斥锁。** 它只在入口拒绝已经在跑/压缩中的调用，随后在 `await` `session_shutdown` 期间对新的 `prompt()` 不设防；宿主入口必须在 reload 期间暂停接收该会话的请求（运行中与压缩中的拒绝文案由测试 `reload() during a run rejects with the current-response message`、`reload() during a manual compaction rejects with the compaction message` 固定；测试 `prompt() issued while reload() awaits session_shutdown overlaps the rebuild and does not settle` 观察到慢流式 prompt 在 400ms 后仍未 settle，abort() 后才结算）。
- **加载失败看 `getExtensions().errors`**。`onError` 只收处理器运行时异常。
- **同名先到先得**。需要替换内置实现时用 `replaceable: true`，并确保替换者先加载或内置者在后。

## 踩坑

| 症状 | 根因 | 解法 |
|---|---|---|
| 扩展文件完全不执行，没有报错 | 项目不受信任，`<cwd>/.pi/extensions` 被跳过 | 改用 `<agentDir>/extensions`、`additionalExtensionPaths`，或显式信任项目 |
| `Extension does not export a valid factory function` | 文件导出的是对象 / 数组 / 命名导出 | 改成唯一的 `export default function (pi) {...}` |
| SDK 会话里没有 `codemode` / `tool_search` / MCP 工具 | CLI 的内置扩展不会自动加载 | 加 `createCodemodeExtension()` 等工厂并 `bindExtensions()` |
| 加了 codemode 工厂，工具还是不可见 | 工具默认不激活 | 设置 `defaultTools: ["+codemode"]` 或 `setActiveToolsByName()` |
| 给 `{ name, factory, builtin: true }` 却什么都没发生 | 同时设了 `noExtensions: true`，内置工厂被跳过 | 去掉 `builtin` 当普通内联工厂，或加 `additionalExtensionPaths: ["builtin:<name>"]` |
| 同名工具只有一个生效，另一个像没加载 | 先注册者优先，后者只留冲突诊断 | 需要替换就声明 `replaceable: true`；否则改名字 |
| `noExtensions: true` 后某个扩展仍在运行 | 它在 `additionalExtensionPaths` 里 | 隔离配置里清空该选项 |
| 运行中调用 `reload()` 抛 `Wait for the current response to finish before reloading.` | 有在途运行 | 等 `agent_settled`（或 `waitForIdle()`）后再 reload；`prompt()` resolve 可能早于运行结束 |
| 压缩中调用 `reload()` 抛 `Wait for compaction to finish before reloading.` | `compact()` 尚未结束 | 等压缩结束；两段文案不同，不要只匹配一条 |
| reload 期间入口又发来 `prompt()`，之后长时间没有回答 | reload 没有互斥状态，prompt 在旧 runner 上启动并与重建重叠 | 宿主入口在 reload 期间暂停接收，完成后再恢复；卡住时用 `abort()` 解开 |

## 相关

- 扩展的处理器、上下文与生命周期：[E02](E02-extension-basics.md)
- `pi.on` 全表与注册 API：[sdk_doc/07](../sdk_doc/07-extensions-api.md)
- codemode / MCP / tool_search 的深入用法：[H08](H08-codemode-mcp.md)
- 资源发现位置全表与 `no*` 开关：[sdk_doc/08](../sdk_doc/08-resource-loader.md)、[A05](A05-custom-cwd.md)