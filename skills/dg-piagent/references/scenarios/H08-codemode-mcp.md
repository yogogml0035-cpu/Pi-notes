# H08 · 在 SDK 会话里用 MCP、codemode、tool_search

> 适用 1.8.0 ｜ 何时读：要在线程内 SDK 里接 MCP 服务器、用 codemode 脚本批量调工具、让模型按需搜索工具，或排查“工具没声明 / 服务器没连 / 进程不退” ｜ 核对来源：`examples/sdk/14-codemode-mcp.ts`、`docs/sdk.md`、`docs/mcp.md`、`docs/codemode.md`、`dist/index.d.ts`、`dist/extensions/codemode/index.d.ts`、`dist/extensions/mcp/index.d.ts`、`dist/extensions/tool-search/index.d.ts`、`dist/extensions/index.js`、`dist/extensions/mcp/config.d.ts`、`pi-mcp/dist/index.d.ts`、`pi-codemode/dist/index.d.ts`、`validation/src/18-scenario-h2.test.ts`、`validation/src/01-session.test.ts`

## 目标与常见误区

CLI 里 `codemode`、`tool_search`、MCP 是**内置扩展**，由 CLI 在装配时塞进扩展工厂列表（`src/main.ts`：`[...builtInExtensions, ...(options?.extensionFactories ?? [])]`）。**SDK 会话不会加载它们**。`createAgentSession()` 默认只**激活**四个内置工具（`read` / `bash` / `edit` / `write`）；`grep` / `find` / `ls` / `powershell` 同样已注册、只是未激活（见 [A04](A04-tool-whitelist.md)）。

四个最常见的误解：

- **以为可以从主入口拿 `builtInExtensions` 数组**。没有导出；包的 `exports` 只有 `.` 和 `./rpc-entry`，深导入 `dist/extensions/index.js` 会报 `ERR_PACKAGE_PATH_NOT_EXPORTED`（据包内 `package.json` 的 `exports`，未实测）。三个工厂是主入口的具名导出，直接用它们（测试 `the built-in extension factories are exported from the package main entry`）。
- **以为加了工厂模型就能调**。`codemode` 与 `tool_search` 注册时 `defaultActive: false`。必须用 `defaultTools: ["+codemode", "+tool_search"]`、`tools` 白名单或会话侧的 `setActiveToolsByName()` 激活（扩展侧的 `pi.setActiveTools()` 是另一个入口）。不要同时用 `noTools`：它让 `defaultTools` 的 `+name` 失效（测试 `A04: noTools takes the defaultTools setting out of the initial selection, and leaves defaultActive: false tools off`），这时改用 `tools: ["+codemode"]` 或 `setActiveToolsByName()`。
- **以为 MCP 工具会出现在工具声明里**。MCP 服务器默认 `exposure: "codemode"`：工具可被 codemode 脚本调用，但不对模型声明，也不列在 codemode 描述里，脚本用 `searchTools()` 找。
- **以为不调 `bindExtensions()` 也会连 MCP**。MCP 扩展在 `session_start` 读取配置并连接；`createAgentSession()` 不派发它。

## 最小骨架

```ts
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fauxProvider } from "@earendil-works/pi-ai";
import { createAgentSession, createCodemodeExtension, createMcpExtension, createToolSearchExtension, DefaultResourceLoader, ModelRuntime, SessionManager, SettingsManager } from "@earendil-works/pi-coding-agent";

const agentDir = mkdtempSync(join(tmpdir(), "pi-codemode-"));
const cwd = agentDir;
const modelRuntime = await ModelRuntime.create({ authPath: join(agentDir, "auth.json"), modelsPath: null });
const faux = fauxProvider();
modelRuntime.registerNativeProvider(faux.provider);

const settingsManager = SettingsManager.inMemory({}, { projectTrusted: false });
const resourceLoader = new DefaultResourceLoader({
  cwd, agentDir, settingsManager,
  // createMcpExtension() 默认读取 getAgentDir()/mcp.json 与（受信任的）项目 .pi/mcp.json；前者是进程级的目录。
  extensionFactories: [createCodemodeExtension({ mode: "on" }), createToolSearchExtension(), createMcpExtension()],
  // 不设 noExtensions：MCP、codemode、tool_search 都要靠上面的扩展工厂加载。
  noSkills: true, noPromptTemplates: true, noThemes: true, noContextFiles: true,
});
await resourceLoader.reload();

// 两个工具默认 inactive；+name 表示在默认工具集上追加，而不是替换。
settingsManager.applyOverrides({ defaultTools: ["+codemode", "+tool_search"] });

const { session } = await createAgentSession({
  cwd,
  agentDir,
  modelRuntime,
  model: faux.getModel(),
  resourceLoader,
  sessionManager: SessionManager.inMemory(agentDir),
  settingsManager,
});
// 这里才派发 session_start，MCP 服务器从这里开始连接。
await session.bindExtensions({ mode: "print" });

// 退出路径：先派发 session_shutdown 关闭 MCP 连接与扩展资源，再 dispose。
await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
session.dispose();
```

## 三件套的分工

| 工厂 | 注册的工具 | 默认激活 | 关键选项 / 行为 |
|---|---|---|---|
| `createCodemodeExtension(options?)` | `codemode` | 否 | `mode: "on" \| "only"`（覆盖设置的 `codemode.mode`）、`inlineBudget`（默认 3000 估算 token）、`models`（默认 `true`，向脚本暴露模型目录） |
| `createToolSearchExtension()` | `tool_search` | 否 | 只在未激活的 `codemode` / `deferred` 工具里按 BM25 搜索，默认返回 8 条，命中的工具被激活供下一次请求声明 |
| `createMcpExtension(options?)` | `mcp__<server>__<tool>` 与资源工具 | 视 exposure | `loadConfig`、`createTransport`、`credentials`、`logPath`、`startupWaitMs`（默认 10000）等 |

激活规则（详细的白名单 / MCP 豁免逻辑见 `dist/core/agent-session.js` 的 `_isAllowedTool` 与 `_isActivatable`）：

- `tools: ["codemode"]` 会**替换**默认工具集，普通扩展工具不在其中就不注册；`tools: ["+codemode"]` 才是追加（测试 `tools: ['codemode'] replaces the default set; ['+codemode'] adds codemode to it`）。混用抛 `Invalid tools option`（测试 `mixing +name entries with plain names is rejected`）；`setActiveToolsByName` 可在运行时切换，未知名字被忽略（测试 `setActiveToolsByName() changes the active tools and ignores unknown names`）；`tools` 白名单替换默认工具集（测试 `a tools list of names is an allowlist`）。
- `defaultTools` 的 `+name` / `-name` 只做增删，不做注册过滤。MCP 工具有白名单豁免，但不在白名单里时仍不一定会被声明；要声明就用 `exposure: "direct"` 并列入白名单，或走 codemode / tool_search。

## codemode 是什么

`codemode` 让模型写一段 **JavaScript 源码**（工具输入字段是 `code`，不是 JSON），在 QuickJS 沙箱里作为 async 函数体运行。沙箱没有 Node API、文件系统、网络和计时器；脚本只能通过 `tools.<name>(args)` 调本会话的工具，通过 `models.*` 调非 LLM 模型。只有脚本的输出进入模型，中间工具结果可以被 `Promise.allSettled`、过滤、聚合。

- 脚本首行可以写 `// @options: {"max_output_tokens": 2000, "timeout_ms": 60000}`；`max_output_tokens` 默认 10000，`timeout_ms` 默认不设。
- `mode: "on"`（默认）保留已声明工具；`mode: "only"` 把它们从模型声明中隐藏，只在 codemode 描述里列出，模型改用脚本调用。
- 嵌套调用走正常工具管线：参数校验、`tool_call` / `tool_result` 钩子、权限扩展都生效；嵌套结果不进 transcript，只有调用工具的 `details` 保留摘要。
- 脚本里可以 `store()` / `load()` 小 JSON 状态；成功脚本会把写入追加为 `codemode-store` 自定义条目，随分支持久化。

## MCP 配置与注册

`mcp.json` 的形状与其它 MCP 客户端一致：

```json
{
  "mcpServers": {
    "filesystem": {
      "command": "npx",
      "args": ["-y", "@modelcontextprotocol/server-filesystem", "."],
      "exposure": "direct"
    },
    "docs": {
      "url": "https://example.com/mcp",
      "headers": { "Authorization": "Bearer ${DOCS_TOKEN}" }
    }
  }
}
```

- 读取位置：`getAgentDir()` 下的 `mcp.json`（进程级的目录：环境变量 `PI_CODING_AGENT_DIR` 指向的目录，没设就是 `~/.pi/agent`；不是会话参数里的 `agentDir`）与 `<cwd>/.pi/mcp.json`；**项目文件只在项目受信任时读取**。同名时项目条目覆盖全局条目；项目条目若没有 `command` / `url` / `type`，只覆盖 `enabled`、`exposure`、`toolExposure`，其余字段沿用全局（包括凭据）。
- stdio 字段：`command`、`args`、`env`、`cwd`、`timeout`；HTTP 字段：`url`、`headers`、`oauth`、`auth`。旧 SSE 传输被拒绝。
- **OAuth 凭据按服务器存，不按用户存，而且是进程级的。** 远端 MCP 服务器的 OAuth 令牌默认放在 `getAgentDir()/mcp-auth.json` 里，以服务器名和 URL 为键（据类型声明 `dist/extensions/mcp/oauth.d.ts` 与实现 `dist/extensions/mcp/oauth.js`）。`getAgentDir()` 只认环境变量 `PI_CODING_AGENT_DIR`，没设就是 `~/.pi/agent`；`createAgentSession` 的 `agentDir` 参数到不了这里（测试 `getAgentDir() follows PI_CODING_AGENT_DIR and nothing else: a session made with another agent directory leaves it where it was`）。所以同一个进程里的会话共用同一份登录：[服务端接入](../server-integration.md) 那种每个会话一个一次性目录的做法，不会让每个会话各得一份。
- **连接不会自己发起浏览器登录。** 连接时先发存下的访问令牌，收到 401 再试刷新令牌；都不行就以 `McpOAuthAuthorizationRequiredError` 失败，登录要另外做（`/mcp` 或 `pi mcp login`）。无界面的服务端因此要事先登录好，登录结果得落在服务器进程的 `getAgentDir()` 里（据类型声明，未实测）。
- **按用户隔离有三条路。** 其一，自己写凭据库：`createMcpExtension` 的选项 `credentials` 是公开的，凭据库的类 `McpOAuthCredentialStore` 却不从包的入口导出（包只有 `.` 和 `./rpc-entry` 两个入口，测试 `the main entry exports createMcpExtension but not the OAuth credential store class`），所以不能直接构造它；可以照 `@earendil-works/pi-mcp/oauth` 导出的 `McpOAuthServerStore` 接口自己实现，每个用户一份，传进去时做一次类型转换，扩展运行时用到它的 `forServer()`、`tokens()` 与 `remove()`（测试 `createMcpExtension takes a credential store the host wrote itself, although the store's class is not exported`；三个方法的调用处据 `dist/extensions/mcp/index.js`，完整的登录流程未实测）。其二，每个用户一个进程，启动前把 `PI_CODING_AGENT_DIR` 指到该用户的目录。其三，把需要用户身份的 MCP 服务器挡在自己的网关后面，由网关带上用户的令牌，再以带 `headers` 的 HTTP 服务器接进来。
- `command` 是一个可执行文件（不是 shell 字符串），`args` 是参数数组；`env` 与 `headers` 的值可以写 `${VAR}` 或 `!command`（命令必须占满整个值），后者会执行命令取输出。
- 服务器名只允许字母、数字、`_`、`-`；工具名是 `mcp__<server>__<tool>`，非法字符被替换为 `_`，冲突名加哈希后缀。

扩展也可以在加载期注册服务器，随 `session_start` 一起连接：

```ts
import type { ExtensionFactory } from "@earendil-works/pi-coding-agent";

const registerJira: ExtensionFactory = (pi) => {
  pi.registerMcpServer("jira", { url: "https://mcp.example.com/jira", exposure: "codemode" });
  pi.on("session_start", () => {
    // 每个注册项含 name / config / extensionPath，可在自建 MCP 扩展里读取。
    for (const server of pi.getMcpServers()) console.log(server.name);
  });
};
```

`registerMcpServer` 的注册不落盘，每次加载都要重新注册；`mcp.json` 里的同名服务器优先；`unregisterMcpServer(name)` 立即关闭连接并让工具不可达。`session_start` 之后注册的服务器立即连接。

## exposure 怎么选

| MCP exposure | 模型看到什么 | 调用路径 | 自动激活 |
|---|---|---|---|
| `codemode`（默认） | 不声明；系统提示词的 `mcp_servers` 节列出服务器 | codemode 脚本 `tools.mcp__server__tool(...)`，或 `tool_search` 搜到后直接调 | 激活 `codemode` |
| `deferred` | 不声明，直到 `tool_search` 加载 | `tool_search` 搜到后模型直接调 | 激活 `tool_search` |
| `direct` | 连接后立即声明 | 模型直接调 | 无需 |
| `hidden` | 不声明 | 不可达 | — |

MCP 的 `codemode` 与 `deferred` 在 pi 工具层面都注册为 `deferred` exposure：都能被 codemode 脚本调用，也都会进入 `tool_search` 的候选集（`tool.js` 的 `isSearchable` 接受两者）；`docs/mcp.md` 的 “only callable from codemode scripts” 是就模型声明而言，别据此认为 `tool_search` 搜不到。

## 生命周期

1. **连接**：`session_start` 读取配置，`pi-mcp` 的 `StdioTransport` 用 `command` + `args` spawn 子进程（独立进程组，继承环境并叠加 `env`），启动所有启用的服务器；连接在后台跑。首次请求只等 `direct` 工具的服务器，最多 `startupWaitMs`（默认 10 秒）；codemode / tool_search / 资源工具在真正需要时等对应服务器。
2. **变化**：`registerMcpServer` / `unregisterMcpServer` 触发 `mcp_servers_change`；新服务器立即连接，移除的关闭。服务器报告工具列表变化时，新增工具注册、被撤回的工具重注册为 `hidden`。
3. **关闭**：`session_shutdown` 里中止会话信号并关闭所有连接。stdio 关闭是先关 stdin，再 SIGTERM，最后 SIGKILL **整个进程组**，所以 `npx` / `uvx` 包出来的子进程也会被停掉。已用真实本地 stdio 子进程验证：`session_shutdown` 后子进程退出并留下标记。
4. **`dispose()` 不派发 `session_shutdown`**：直接 dispose 会留下连接与子进程。宿主必须先 `await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" })`（测试 `dispose() does not emit session_shutdown; emitting it before dispose does`、`pi.registerMcpServer adds a server for the session; session_shutdown closes its transport`、`a stdio MCP server is a child process that session_shutdown terminates`）。

## 测试 MCP 而不起进程

`createMcpExtension` 的 `createTransport` 可以换成实现 `McpTransport` 的对象：`start / send / close / onMessage / onError / onClose`。在 `send` 里对 `initialize`、`tools/list`、`tools/call` 回 JSON-RPC 响应，就能不依赖任何子进程测完整注册与调用链。`validation/src/18-scenario-h2.test.ts` 里测试 `the MCP extension connects a configured server and exposes its tool to the model` 用的 `createFakeMcpTransport` 是一个可用实现；启动真实 stdio 子进程的用例是 `a stdio MCP server is a child process that session_shutdown terminates`。

```ts
import { createMcpExtension } from "@earendil-works/pi-coding-agent";
import type { McpTransport } from "@earendil-works/pi-mcp";

declare const fakeTransport: McpTransport;

const mcp = createMcpExtension({
  loadConfig: () => ({
    servers: [{ name: "fake", config: { command: "unused", exposure: "direct" }, source: "test" }],
    errors: [],
  }),
  createTransport: () => fakeTransport,
  startupWaitMs: 2000,
});
```

`loadConfig` 返回 `{ servers, autoEnableCodemode?, errors, projectConfig? }`。服务端可以完全不用磁盘上的 `mcp.json`，而是从自己的配置中心组装这个对象，只允许固定白名单的服务器。

## 服务端风险

- **`mcp.json` 等于允许启动任意进程**：stdio 服务器以宿主进程的用户权限运行，`env` / `headers` 的 `!command` 还会执行命令。把它当可执行配置，限制写权限、固定版本、放进沙箱（见 [I04](I04-sandbox.md)）。HTTP 服务器还会发网络请求，内网 / 代理 / 证书按 [H07](H07-enterprise-interface.md) 验证。
- **项目级 `mcp.json` 是不可信仓库内容**：只在项目受信任时读取。服务端应显式 `projectTrusted: false`，见 [B04](B04-project-trust.md)。
- **MCP 工具调用仍然经过 pi 的工具管线**，所以 `tool_call` / `tool_result` 钩子可以审计、拦截、脱敏；但服务器进程本身的副作用不受工具钩子约束。

## `pi-mcp` 与 `pi-codemode`

两者都是 `pi-coding-agent` 的**普通 dependencies**（不是 peer），随 pi 安装；宿主直接 `import` 时仍应在自己的 `package.json` 里声明，否则严格包管理器不保证传递依赖可解析。`@earendil-works/pi-mcp` 导出 `McpClient`、三种 transport、配置校验与协议类型；`@earendil-works/pi-codemode` 导出 `CodemodeSandbox` / `InlineCodemodeSandbox` / `RemoteCodemodeSandbox` / `parseCodemodeSource` / wasm 加载与声明渲染。想自己实现客户端或运行时才需要它们。

## 关键规则

- **先 `bindExtensions()`，再期待 MCP 工作**。MCP 扩展只在 `session_start` 读取配置并连接；`createAgentSession()` 不派发它。
- **`codemode` 与 `tool_search` 必须显式激活**。它们注册为 `defaultActive: false`，这是为了不把工具体积强加给所有会话；不激活就是不可见。
- **`defaultTools` 不是白名单的替代**。`tools` 白名单替换默认集并决定哪些工具注册；`defaultTools` 的 `+name` / `-name` 只在默认集上增删，不做注册过滤。服务端两样都要：注册过滤靠 `tools`，要在默认集上追加 `codemode` 这类内置扩展时才用 `defaultTools` 的 `+name`（见 [A04](A04-tool-whitelist.md)）。MCP 工具虽有白名单豁免，激活仍受限。
- **MCP 服务器配置当可执行代码管理**。`command`、`env`、`headers` 的 `!command` 都会以宿主权限执行；白名单、固定版本、只读配置与沙箱缺一不可。
- **退出前派发 `session_shutdown`**。stdio 服务器是独立进程组；不派发就只 `dispose()`，连接和子进程会留在后台。
## 踩坑

| 症状 | 根因 | 解法 |
|---|---|---|
| `codemode` / `tool_search` 不在工具列表 | 工厂注册为 inactive | `defaultTools: ["+codemode", "+tool_search"]` 或 `setActiveToolsByName` |
| `tool_search` 永远返回 “No matching tools found.” | `tools` 白名单把 `deferred` 工具挡在注册之外 | 不要用限制性白名单，或把工具名也列进去（测试 `a tools allowlist that omits a deferred tool keeps tool_search from finding it`） |
| 默认 exposure 下模型看不到 `mcp__*` 工具 | MCP 默认 `exposure: "codemode"` | 改 `exposure: "direct"`，或让模型走 codemode 脚本 / tool_search |
| 服务器完全没连 | 没调 `bindExtensions()`，或项目 `mcp.json` 未受信任 | 创建后立即 bind；服务端显式给 `projectTrusted: false` 时只读全局配置 |
| 首次 `prompt()` 卡 10 秒 | 有 `direct` 服务器连不上，`startupWaitMs` 默认 10000 | 修服务器，或测试里调小 `startupWaitMs` |
| stdio 服务器启动失败但看不到原因 | `command` 不是可执行文件 / 参数写成了 shell 字符串 | 修 `command` + `args`；用 `pi mcp list` 或 `/mcp` 看连接错误与 stderr 尾部，日志在 `mcp.log` |
| 测试结束后进程不退出 | 只 `dispose()`，没派发 `session_shutdown` | 先 emit 再 dispose；stdio 进程组会被收掉 |
| `Cannot find package '@earendil-works/pi-mcp'` | 直接导入了传递依赖 | 在宿主 `package.json` 里显式声明 |
| 深导入 `@earendil-works/pi-coding-agent/dist/extensions/index.js` 报 `ERR_PACKAGE_PATH_NOT_EXPORTED` | 包只暴露 `.` 与 `./rpc-entry` | 用主入口的三个 `create*Extension` 工厂 |
| 配置了 `sse` 的 URL 起不来 | 旧 SSE 传输不支持 | 换服务器提供的 streamable HTTP `/mcp` 端点 |
| 需要登录的远端服务器连不上，报 `McpOAuthAuthorizationRequiredError` | 连接不发起登录，令牌要事先存进 `getAgentDir()/mcp-auth.json`（进程级的目录） | 事先登录到服务器进程的这个目录；或改用不需要 OAuth 的接入方式 |
| 租户 A 登录过的 MCP 服务器，租户 B 的会话也直接能用 | OAuth 令牌按服务器名和 URL 存在 `getAgentDir()/mcp-auth.json` 里，同一进程的会话共用；会话自己的 `agentDir` 改不了它 | 每个用户一个进程并各设 `PI_CODING_AGENT_DIR`；或按 `McpOAuthServerStore` 接口自己实现凭据库，经 `createMcpExtension({ credentials })` 传入；或走网关 |
| 模型看不到 `mcp_servers` 一节 | 没有 codemode/deferred 服务器，或连接尚未建立 | 该节只列非 direct 服务器；等连接完成或改 `exposure` |

## 相关

- 扩展的基本装载与生命周期：[E02](E02-extension-basics.md)、[A06](A06-load-extensions.md)
- 工具的 exposure 与运行时切换：[D02](D02-dynamic-tools.md) ｜ 拦截 MCP 工具调用：[E01](E01-tool-intercept.md)
- 进程 / 容器隔离：[I04](I04-sandbox.md) ｜ 离线测 MCP：[H03](H03-faux-provider.md)