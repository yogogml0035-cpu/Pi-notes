# A05 · 指定工作目录并隔离环境

> 适用 1.8.0 ｜ 何时读：要让会话跑在指定目录、按租户隔离资源与会话文件，或想知道 `cwd` 到底影响哪些东西 ｜ 核对来源：`docs/sdk.md`、`docs/environment-variables.md`、`dist/core/resource-loader.d.ts`、`dist/core/session-manager.d.ts`、`dist/core/agent-session-runtime.d.ts`、`dist/core/session-cwd.d.ts`、`src/core/resource-loader.ts`、`src/core/package-manager.ts`、`validation/src/10-scenario-a.test.ts`

## 目标与常见误区

最常见的误解是把 `cwd` 当沙箱：它只是**相对路径的基准**和**项目资源 / 设置的发现根**。`read`、`write`、`edit`、`bash` 都能通过 `..` 或绝对路径离开它；真正的隔离要叠加工具白名单、进程或容器（见 [I04](I04-sandbox.md)）。

另一个误解是 `cwd` 会改变 `process.cwd()`。不会：它是会话级参数，每个会话可以不同；宿主进程的当前目录保持不变。

## `cwd` 影响什么

| 面 | 行为 | 依据 |
|---|---|---|
| 项目设置 | 读 `<cwd>/.pi/settings.json`；项目不受信任时整份忽略 | `SettingsManager.create(cwd, agentDir)`；测试 `A05: project settings and project extensions are ignored unless the project is trusted` |
| 项目资源 | 发现 `<cwd>/.pi/{extensions,skills,prompts,themes}`；**只有项目受信任时才加载** | `src/core/package-manager.ts` 的 `addAutoDiscoveredResources`；同上测试 |
| 上下文文件 | 从 `cwd` 向上逐级找 `AGENTS.override.md`、`AGENTS.md`、`AGENTS.MD`、`CLAUDE.md`、`CLAUDE.MD`，并加 `agentDir` 下的同名文件；**不受项目信任影响** | `src/core/resource-loader.ts` 的 `loadProjectContextFiles`；测试 `A05: AGENTS.md in cwd is loaded even when the project is untrusted` |
| 提示词 | `<cwd>` 节总是写入最终系统提示词 | `dist/core/system-prompt.d.ts`；测试 `A03: session.systemPrompt is the assembled prompt; the loader getter is only the custom source` |
| 内置工具 | `read` / `write` / `edit` / `bash` 等的相对路径以 `cwd` 为基准 | `dist/core/tools/*.d.ts`；测试 `A05: cwd is the base for relative read and write paths` |
| 会话文件 | 会话头记录 `cwd`；默认目录是 `<agentDir>/sessions/<编码后的 cwd>/` | `dist/core/session-manager.d.ts` 的 `SessionHeader.cwd`、`SessionManager.create(cwd, sessionDir?)` |

`agentDir` 是另一个维度：凭据、`models.json`、全局设置、全局扩展 / skills / 提示词 / 主题、会话根目录都在这里。默认是 `~/.pi/agent`，可用 `PI_CODING_AGENT_DIR` 改，或在每个组件上显式传 `agentDir`。

## 每租户一套组件与状态的写法

每个租户一个临时工作目录、一个临时 agent 目录、内存设置、内存会话、最小工具集。它隔离的是**组件与状态**（凭据文件、资源发现、会话存储），不是文件系统：下面的 `tools: ["read"]` 只是演示，`read` 能读进程用户可读的任意绝对路径，`cwd` 管不住它。租户之间要求强隔离时，只有进程 / 容器 / 独立挂载能做到（见 [I04](I04-sandbox.md)）。`tools: []` 约束的是模型能调用的工具，[D06](D06-protected-paths.md) 的 `operations` 级守卫约束的是被替换的那个工具，而扩展代码仍在同一个进程里：两者都是纵深防御，不是边界。

```ts
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createAgentSession,
  DefaultResourceLoader,
  ModelRuntime,
  SessionManager,
  SettingsManager,
} from "@earendil-works/pi-coding-agent";

const tenantDir = mkdtempSync(join(tmpdir(), "tenant-work-"));
const agentDir = mkdtempSync(join(tmpdir(), "tenant-agent-"));
const modelRuntime = await ModelRuntime.create({
  authPath: join(agentDir, "auth.json"),
  modelsPath: null,
});

declare const tenantApiKey: string;
await modelRuntime.setRuntimeApiKey("anthropic", tenantApiKey);

const model = modelRuntime.getModel("anthropic", "claude-sonnet-4-6");
if (!model) throw new Error("model is not in the catalog");

const settingsManager = SettingsManager.inMemory(
  { cacheWarming: "off", defaultProjectTrust: "never" },
  { projectTrusted: false },
);

const resourceLoader = new DefaultResourceLoader({
  cwd: tenantDir,
  agentDir,
  settingsManager,
  noExtensions: true,
  noSkills: true,
  noPromptTemplates: true,
  noThemes: true,
  noContextFiles: true,
  systemPromptOverride: () => "You are the tenant's support agent.",
  appendSystemPromptOverride: () => [],
  agentsFilesOverride: () => ({ agentsFiles: [] }),
});
await resourceLoader.reload();

const { session } = await createAgentSession({
  cwd: tenantDir,
  agentDir,
  modelRuntime,
  model,
  resourceLoader,
  settingsManager,
  tools: ["read"],
  sessionManager: SessionManager.inMemory(tenantDir),
});
await session.bindExtensions({
  mode: "print",
  onError: (error) => console.error(error.event, error.error),
});
```

`tenantApiKey` 是这段里唯一必须替换的占位：换成从请求头或密钥管理里取到的值。`declare const` 只是让这个代码块能单独编译，照抄不改，运行时会报 `ReferenceError`。

逐个开关的含义：

| 选项 | 关掉什么 |
|---|---|
| `noExtensions` | `<agentDir>/extensions`、`<cwd>/.pi/extensions`、设置里的 `extensions` 与 packages 里的扩展；**不关** `additionalExtensionPaths`，**也不阻止包安装**（[I01](I01-pi-package.md)） |
| `noSkills` | `<agentDir>/skills`、`<cwd>/.pi/skills`、`.agents/skills`、设置里的 skills |
| `noPromptTemplates` | `<agentDir>/prompts`、`<cwd>/.pi/prompts`、设置里的 prompts |
| `noThemes` | 主题目录；服务端一般不需要主题 |
| `noContextFiles` | `AGENTS.md` 类上下文文件；`agentsFilesOverride: () => ({ agentsFiles: [] })` 是第二道保险 |
| `systemPromptOverride` / `appendSystemPromptOverride` | 默认 pi 人设与磁盘上的 `SYSTEM.md` / `APPEND_SYSTEM.md` |

`noExtensions` **不**阻止 `additionalExtensionPaths`，因为后者被视为调用方显式给出的临时路径（测试 `A06: extension files load from additionalExtensionPaths even with noExtensions`）。隔离时不要同时给它传路径。五个开关全开也不会跳过设置里 `packages` 的安装（[I01](I01-pi-package.md)）。

## `PI_CODING_AGENT_DIR`

`getAgentDir()` 每次调用都读环境变量，返回 `PI_CODING_AGENT_DIR` 或 `~/.pi/agent`（`config.ts`）。测试 `getAgentDir() reads PI_CODING_AGENT_DIR on every call, so it can be changed within a process` 确认了设置后立即生效：

```ts
import { getAgentDir } from "@earendil-works/pi-coding-agent";

const agentDir = getAgentDir();
console.log(agentDir);
```

两个注意点：

- **它是进程级的全局开关。** `getAgentDir()` 每次调用都读取它（测试 `getAgentDir() reads PI_CODING_AGENT_DIR on every call, so it can be changed within a process`），进程内修改立即影响之后所有走默认路径的组件；不要用它区分租户，给每个会话显式传 `agentDir`。例外是 MCP 扩展默认的 `mcp.json` 与 OAuth 凭据库：它们读的就是 `getAgentDir()`，会话的 `agentDir` 管不到（见 [H08](H08-codemode-mcp.md)）。
- **`SessionManager.create(cwd)` 的默认会话目录取自进程级的 `getAgentDir()`**（`PI_CODING_AGENT_DIR` 或 `~/.pi/agent`），这个静态方法没有 `agentDir` 参数。`createAgentSession` 会把它自己的 `agentDir` 传给默认会话管理器，所以走那条路不会落到家目录；直接调用静态方法时请自己传 `sessionDir`（[F01](F01-session-persistence.md)）。`PI_CODING_AGENT_SESSION_DIR` 只有 CLI 入口读取，SDK 不认。
- **`cwd` 只展开 `~`，不解析符号链接。** `SessionManager.create(cwd)` 会展开开头的 `~`，但不会 `realpath`；会话头里记的是这个结果，默认会话目录又由它推出（测试 `SessionManager.create expands ~ in cwd but does not resolve symlinks`）。所以 `~` 和它的绝对路径是同一个会话分组，一个目录的符号链接别名和它的真实路径却是两个分组。传规范化后的绝对路径。

## 运行中切换 cwd

`AgentSession` 没有 `setCwd()`，`cwd` 是构造参数，运行中不可变。`dist/core/session-cwd.d.ts` 里的函数只处理"恢复的会话所记录的 cwd 已不存在"，不是切换 API。

需要换目录时：

- 新建一个 `AgentSession`（或新的 `AgentSessionRuntime`），传新 `cwd`；
- 或 `runtime.switchSession(sessionPath, { cwdOverride })` / `runtime.importFromJsonl(path, cwdOverride)`，把已有会话文件挂到目标目录；`cwdOverride` 是给"会话头里的 cwd 不可用 / 想换根"用的，不是热切换当前会话。

```ts
import { createAgentSession, DefaultResourceLoader, ModelRuntime, SessionManager, SettingsManager } from "@earendil-works/pi-coding-agent";
import type { Api, Model } from "@earendil-works/pi-ai";

declare const modelRuntime: ModelRuntime;
declare const model: Model<Api>;

// 换目录就是新建一个会话：隔离参数与第一个会话一样成套给，只是根目录换成租户 b 的。
const cwd = "/srv/tenants/b";
const agentDir = "/srv/tenants/b/agent";
const settingsManager = SettingsManager.inMemory({}, { projectTrusted: false });
const resourceLoader = new DefaultResourceLoader({
  cwd,
  agentDir,
  settingsManager,
  noExtensions: true,
  noSkills: true,
  noPromptTemplates: true,
  noThemes: true,
  noContextFiles: true,
});
await resourceLoader.reload();

const next = await createAgentSession({
  cwd,
  agentDir,
  modelRuntime,
  model,
  resourceLoader,
  sessionManager: SessionManager.inMemory(cwd),
  settingsManager,
});
```

多租户下不要复用同一个 `AgentSession` 换目录，也不要用 `process.chdir()`：后者是进程全局的，会同时改掉所有在途会话的相对路径。

## 多租户的每会话组件

| 组件 | 建议 | 原因 |
|---|---|---|
| `cwd` | 每租户一个独立目录 | 项目资源、上下文文件、相对工具路径都从这里出发 |
| `agentDir` | 每租户一个独立目录 | 凭据、模型、设置、会话文件都在这里，共享等于共享身份 |
| `SettingsManager` | `inMemory(..., { projectTrusted: false })` | 不读盘上的项目设置，也不会写回 |
| `SessionManager` | `inMemory(cwd)` 或显式 `sessionDir` | 会话历史进你自己的存储；不落到共享家目录 |
| `ModelRuntime` | 凭据不隔离时可共享；需要隔离时每租户一个 | 它持有 provider 与凭据状态；共享时 `setRuntimeApiKey` 会互相影响 |
| `DefaultResourceLoader` | 每 `cwd` 一个，全部 `no*` 打开 | 资源发现按 `cwd` 绑定，不能跨租户复用 |
| 工具 | `tools` 显式白名单 | 默认四件套含 `bash`，等于给租户宿主权限 |

## 边界

- 项目信任的判定、`project_trust` 事件、信任状态落盘：见 [B04](B04-project-trust.md)。这里只说明 `cwd` 与信任的交叉点。
- 进程 / 容器级隔离、`bash` 的现实边界：见 [I04](I04-sandbox.md)。
- 工具只能访问特定目录的包装：见 [D06](D06-protected-paths.md)；它只是纵深防御的一层。

## 关键规则

- **`cwd` 只约束相对路径**。绝对路径与 `..` 都能离开它；不要把它当沙箱。
- **项目资源受信任控制，上下文文件不受**。不信任项目时 `.pi/extensions` 不会执行，但 `AGENTS.md` 仍会进入提示词；服务端要么把 `cwd` 指向空目录，要么显式 `noContextFiles`。
- **`noExtensions` 不是"全关"**。`additionalExtensionPaths` 仍会加载；隔离时保持它为空。五个开关也都不管包安装。
- **会话文件按 `cwd` 分组，凭据按 `agentDir` 分组**。多租户下这两个都必须每租户独立。
- **换目录 = 换会话**。没有运行中 `setCwd()`；用新会话或 `switchSession` 的 `cwdOverride`。

## 踩坑

| 症状 | 根因 | 解法 |
|---|---|---|
| 用户仓库里的 `.pi/extensions` 被执行了 | `SettingsManager.create()` 默认信任 cwd | 用 `inMemory(..., { projectTrusted: false })`，见 [B04](B04-project-trust.md) |
| 项目不受信任，`AGENTS.md` 还是进了提示词 | 上下文文件发现不检查项目信任 | `noContextFiles: true` + `agentsFilesOverride: () => ({ agentsFiles: [] })` |
| 设了 `cwd`，`read` 仍能读系统文件 | 绝对路径不受 `cwd` 限制 | 工具层路径限制 + 进程隔离，见 [D06](D06-protected-paths.md)、[I04](I04-sandbox.md) |
| 每个租户的会话文件混在一起 | 默认会话目录按 `agentDir` + `cwd` 分层；共享 `agentDir` 会把所有租户放进同一会话根 | 每租户独立 `agentDir`，或 `SessionManager.inMemory()` / 显式 `sessionDir` |
| 运行中改 `cwd` 没效果 | `cwd` 是构造参数 | 新建会话；不要 `process.chdir()` |
| 服务重启后会话打不开 | 会话头记录的 `cwd` 已删除 | 打开前检查 `MissingSessionCwdError`，用 `cwdOverride` 继续或分叉 |
| 只想"关扩展"，结果 `additionalExtensionPaths` 还在加载 | `noExtensions` 不覆盖显式临时路径 | 隔离配置里不要传 `additionalExtensionPaths` |
| 改了 `PI_CODING_AGENT_DIR` 之后，别的会话的目录也跟着变了 | 它是进程级全局变量，每次调用 `getAgentDir()` 都读取 | 不靠它隔离；每个会话显式传 `agentDir` |

## 相关

- 项目信任的完整语义：[B04](B04-project-trust.md)
- 工具白名单与权限：[A04](A04-tool-whitelist.md) ｜ 路径限制：[D06](D06-protected-paths.md)
- 进程 / 容器隔离：[I04](I04-sandbox.md)
- 资源发现位置全表：[sdk_doc/08](../sdk_doc/08-resource-loader.md)