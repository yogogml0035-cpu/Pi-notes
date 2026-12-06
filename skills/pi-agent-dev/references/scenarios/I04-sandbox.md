# I04 · 沙箱与进程隔离

> 适用 1.8.0 ｜ 何时读：要决定不可信会话跑在哪一层隔离里，或排查"cwd 隔离了但 bash 还能读全盘" ｜ 核对来源：`dist/core/tools/bash.d.ts`、`dist/core/extensions/types.d.ts`、`src/core/tools/bash.ts`、`dist/utils/shell.js`、`dist/utils/tools-manager.js`、`docs/security.md`、`docs/containerization.md`、`docs/environment-variables.md`、`docs/rpc.md`、`validation/src/19-scenario-i.test.ts`、`validation/src/28-tools-edge-cases.test.ts`

## 目标与常见误区

pi **没有内置沙箱**：`docs/security.md` 把 "lack of a built-in sandbox" 列为预期行为，`bash` 工具以宿主用户权限执行任意命令。`cwd` 只决定资源发现、会话位置和工具的默认工作目录，不限制 `read` / `write` / `bash` 访问绝对路径。无界面时 `ctx.ui.confirm()` 恒为 `false`，人工审批也不改变进程权限。隔离只能由宿主选择并叠加，下面按纵深给出每层挡什么、挡不住什么。

## 按层选择

| 层 | 能挡住什么 | 挡不住什么 | 怎么配 |
|---|---|---|---|
| 工具白名单 | 模型主动调用危险工具 | 扩展工具自身的代码、`read` 读到敏感文件 | `tools` / `noTools`，见 [A04](A04-tool-whitelist.md) |
| `bash` 自身的隔离 | 无。基线版本没有 `sandbox` 选项 | 一切宿主权限内的命令 | 只能替换执行后端，见下节 |
| 每会话目录与环境 | 资源互相污染、会话串话 | 绝对路径读写、网络访问 | 独立 `cwd` / `agentDir` + 内存设置 + `no*` 开关 |
| OS / 容器 | 宿主文件、进程、网络（按你的挂载与网络策略） | 容器内你显式暴露的资源 | 见 `docs/containerization.md` |
| RPC 子进程 | 会话可被整体杀死、可加 OS 资源限制 | 子进程仍是同用户权限 | `RpcClient` / `pi --mode rpc`，见下 |

容器落地时按 `docs/containerization.md`：只读挂载工作目录、不要把 `~/.pi/agent` 挂进去、限制网络出口，凭据用代理替换。低权限用户与网络策略由你的容器 / OS 配置，pi 只给方案与示例，不替你设边界。

## bash 没有内置沙箱

`BashToolOptions` 只有 `operations`、`commandPrefix`、`shellPath`、`exposeSessionEnvironment`（默认 `true`）、`spawnHook` 五个字段（`dist/core/tools/bash.d.ts`）；设置里没有 `sandbox` 项。`createLocalShellOperations()` 在宿主上 `spawn` shell，Unix 下 `detached` 启动并在中止/超时时杀进程树，但这只是进程生命周期管理，不是隔离。SDK 的默认工具集就含 `bash`，创建会话即生效；shell 本身支持 Unix 的 `/bin/bash` / PATH 上的 bash / `sh` 回退和 Windows 的 Git Bash（据 `dist/utils/shell.js` 的 `getShellConfig`），`shellPath` 可覆盖；Windows 上默认工具集仍含 `bash`，没有 Git Bash 时 `getShellConfig` 抛 `No bash shell found`（据源码，未实测）。`powershell` 在注册不分平台（`dist/core/tools/index.js` 无条件创建它的定义；Windows 上未实测），非 Windows 调用得到 `The powershell tool is only available on Windows.`（测试 `powershell is registered on non-Windows platforms and fails with a platform error`）。所谓"平台支持"只是找得到 shell，不是沙箱。

`bash` 的输出按 UTF-8 解码：非法字节变成 `U+FFFD`，NUL 会留在字符串里并写进会话（测试 `bash decodes non-UTF-8 output with replacement characters and keeps NUL in the transcript`）。不要用 `bash` 读二进制。截断后的完整输出落在主机临时文件，路径进入模型可见的 `content`（测试 `a truncated bash result writes the full output to a temp file and puts its path in the model-visible content`）。只替换文本时，那一行路径还在，文件本身的内容也不在 `content` 里，删不掉它（测试 `a tool_result handler that rewrites content leaves the truncation details and full-output file unredacted`：它替换了文本，路径、`fullOutputPath` 与文件仍在）；要把路径一并藏起来并删掉文件，用 [E01](E01-tool-intercept.md) 的脱敏处理器（测试 `the documented redaction handler also redacts the truncation details, withholds the file path and deletes the full-output file`）；不接受由处理器删文件时，就在会话结束时清理，或者不要启用 `bash`。

可用的只有"换执行后端"和"改 spawn 前上下文"，两者都是你的代码：

```ts
import { createBashToolDefinition } from "@earendil-works/pi-coding-agent";

export function sandboxedBash(cwd: string, sandboxMount: string) {
  return createBashToolDefinition(cwd, {
    exposeSessionEnvironment: false,
    spawnHook: (context) => ({
      command: context.command,
      cwd: `${sandboxMount}${context.cwd}`,
      env: { PATH: context.env.PATH ?? "/usr/bin:/bin", HOME: context.env.HOME ?? "/tmp" },
    }),
  });
}
```

`spawnHook` 在 pi 注入 `PI_*` 之后运行，所以能删除它们；它是工具选项里进程内改 env/cwd 的入口。把 `operations` 换成容器 / SSH 后端才是真正的边界，官方示例见 `examples/extensions/ssh.ts` 与 `examples/extensions/gondolin/`。**hook 写错等于没隔离**：它自己就是一段放行逻辑，不会校验命令。

## 工具进程拿到什么环境

`bash` 与 `powershell` 共用一段装配逻辑：`getShellEnv()` 先复制整个 `process.env`，`resolveSpawnContext()` 再删掉旧的 `PI_SESSION_ID` / `PI_SESSION_FILE` / `PI_PROVIDER` / `PI_MODEL` / `PI_REASONING_LEVEL`，然后按需注入（`dist/utils/shell.js`、`dist/core/tools/bash.js`）：

| 变量 | 值 | 备注 |
|---|---|---|
| 宿主全部环境变量 | `process.env` | 包括任何 `ANTHROPIC_API_KEY` 等凭据 |
| `PI_SESSION_ID` | 当前会话 id | 每次命令执行前解析 |
| `PI_SESSION_FILE` | 会话 JSONL 绝对路径 | 仅持久会话 |
| `PI_PROVIDER` / `PI_MODEL` | 当前模型 | 不是路由后的上游模型 |
| `PI_REASONING_LEVEL` | 当前推理档位 | 切换模型后下一条命令即生效 |

测试 `bash inherits the host environment and exposes PI_* session variables` 确认 `bash` 能读到宿主自定义环境变量与 `PI_MODEL` / `PI_SESSION_ID`；另一条测试 `a spawn hook can strip environment variables and session metadata from bash` 用 `spawnHook` 把 env 收敛到只剩 `PATH`（下例保留 `PATH` 与 `HOME`）后，这些值全部不可见。**凭据放环境变量时，任何一条 `bash` 命令都能打印它**。SDK 不会设置 `AI_AGENT=pi` / `PI_CODING_AGENT=true`（那是 CLI 的行为）。`getShellEnv()` 还会在 PATH 里补上全局 `<getAgentDir()>/bin`：当前 PATH 不含它时插到最前（测试 `bash puts the process-wide agentDir/bin first on PATH even when the session has its own agentDir`），已经含它时保持原位置、不移动（测试 `bash leaves PATH alone when the process-wide agentDir/bin is already on it`）。它不属于会话的临时 `agentDir`，同一进程里任何能写它的会话都能影响其他会话执行的 `rg` / `fd` / 同名命令。启用 `bash` 时用 `spawnHook` 重写 PATH，或让容器给进程一套独立的 HOME。`grep` / `find` 在系统没有 rg/fd 时会从 GitHub Releases 下载并安装到同一个全局 `<agentDir>/bin`；`allowModelNetwork:false` 不控制工具期网络，只有 `PI_OFFLINE=1` 才挡（据源码）。

## 最小隔离会话骨架

每会话一个全新临时目录、内存设置、关闭一切环境发现、只开必要工具。这样跑起来的会话不会读开发机的 `~/.pi`，也不受仓库里的 `.pi/extensions` 影响：

```ts
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createAgentSession, DefaultResourceLoader, ModelRuntime, SessionManager, SettingsManager } from "@earendil-works/pi-coding-agent";
import type { Api, Model } from "@earendil-works/pi-ai";

export async function createIsolatedSession(model: Model<Api>) {
  const agentDir = mkdtempSync(join(tmpdir(), "pi-isolated-"));
  const modelRuntime = await ModelRuntime.create({ authPath: join(agentDir, "auth.json"), modelsPath: null });
  const settingsManager = SettingsManager.inMemory({ cacheWarming: "off" }, { projectTrusted: false });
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
    modelRuntime,
    model,
    resourceLoader,
    settingsManager,
    tools: ["read"],
    sessionManager: SessionManager.inMemory(agentDir),
  });
  await session.bindExtensions({ mode: "print", onError: () => {} });
  return session;
}
```

测试 `an isolated session factory runs in its own temporary directory with only allowed tools` 用同一骨架（`tools: ["bash"]`）跑通了 `realpath .`，输出等于临时 `cwd`；同时确认没有发现任何扩展 / skill / 提示词模板。`tools: ["read"]` 仍能读任意绝对路径（据 `dist/core/tools/path-utils.js` 的 `resolveReadPath`），`cwd` 不是读取边界。这个骨架隔离的是**会话级**资源：它不传 `PI_CODING_AGENT_DIR`，也不改 `getShellEnv()`，所以进程级 `<getAgentDir()>/bin` 仍在 `bash` 的 PATH 里，PATH 原本不含它时还排在最前（见上节）；要连这条路径一起隔离，必须在容器里给进程独立的 HOME，或用 `spawnHook` 重写 PATH。

## 进程外隔离：RPC 子进程

`RpcClient` 在包主入口导出，用 `spawn("node", [cliPath, "--mode", "rpc", ...])` 启动一个长驻子进程，JSONL 通信，事件流与命令响应分离。它适合把不可信会话放进可随时杀掉的进程，并可配合 OS 资源限制；它**不是**文件 / 网络沙箱。

```ts
import { join } from "node:path";
import { getPackageDir, RpcClient } from "@earendil-works/pi-coding-agent";

async function runIsolatedPrompt(prompt: string): Promise<void> {
  const client = new RpcClient({
    cliPath: join(getPackageDir(), "dist", "cli.js"),
    cwd: "/tmp/pi-isolated",
  });
  await client.start();
  try {
    const events = await client.promptAndWait(prompt, [], 60_000);
    console.log(`settled with ${events.length} events`);
  } finally {
    await client.stop();
  }
}

void runIsolatedPrompt;
```

子进程继承父进程的全部环境变量（据 `dist/modes/rpc/rpc-client.js` 的 `env: { ...process.env, ...this.options.env }`），所以它不是凭据边界：宿主环境里的 provider 密钥，子进程一样读得到。

`RpcClient` 默认 `cliPath: "dist/cli.js"` 相对于子进程 `cwd`，离开包根就找不到；用 `getPackageDir()` 拼绝对路径。关闭 stdin 请求有序退出，SIGTERM / SIGHUP 也可触发；超时后再杀。`runRpcMode(runtimeHost)` 也是主入口导出，供宿主用自己的 runtime 驱动协议循环（据 `dist/modes/rpc/rpc-mode.d.ts`）。

## 关键规则

- **想彻底限制 bash，只能在进程 / 容器级做**。工具白名单只是"不开门"，路径规则只是"贴封条"；一旦 `bash` 开启，它就以宿主权限执行任意命令，见 [D06](D06-protected-paths.md)。
- **每会话独立 `agentDir` 和 `cwd`**：默认 `agentDir` 是 `~/.pi/agent`，会读真实凭据、设置、扩展与会话；隔离会话必须显式传临时目录，并用 `SettingsManager.inMemory(..., { projectTrusted: false })`。
- **`PI_CODING_AGENT_DIR` 是进程级的全局开关，每次调用 `getAgentDir()` 时读取**（测试 `getAgentDir() reads PI_CODING_AGENT_DIR on every call, so it can be changed within a process`）。这正是不该拿它做租户隔离的原因：一改，之后所有走默认路径的组件都跟着变。创建会话时显式传 `agentDir`。
- **容器内不要挂载 `~/.pi/agent`**：那等于把凭据、设置与会话一起交给容器；按需只挂工作目录，凭据用代理或短期令牌注入（据 `docs/containerization.md`）。
- **扩展与包安装同权限**：扩展代码在 Pi 进程内执行；`reload()` 触发的自动安装也会执行第三方生命周期脚本，见 [I01](I01-pi-package.md)。

## 踩坑

| 症状 | 根因 | 解法 |
|---|---|---|
| `bash` 能打印 `ANTHROPIC_API_KEY` | `getShellEnv()` 继承整个 `process.env` | 凭据改走凭据存储；或 `spawnHook` 只保留白名单变量 |
| 会话用了临时 `agentDir`，`bash` 却仍优先命中全局 `<agentDir>/bin` 里的同名程序 | `getShellEnv()` 把进程级 bin 目录放在 PATH 最前 | 用 `spawnHook` 重写 PATH；或让容器给进程独立的 HOME |
| 内网调用 `grep` / `find` 触发 GitHub 请求 | 缺少 rg/fd 时 `ensureTool()` 下载到全局 `<agentDir>/bin`，`allowModelNetwork` 不控制 | 预装 rg/fd，或设 `PI_OFFLINE=1`（据源码） |
| 用 `bash` 读二进制后模型看到 `U+FFFD` 和 NUL | 输出按 UTF-8 解码，非法字节被替换，NUL 保留 | 不要用 `bash` 读二进制；用专门的文件工具 |
| 会话结束后临时目录里残留 `pi-bash-*.log` | 截断的完整输出落在主机临时文件，路径还进了模型内容 | 会话结束主动清理；敏感场景不要开 `bash` |
| 改了 hook 的 `cwd`，文件却仍落在宿主目录 | 只改了 `cwd` 字符串，没有挂载/映射 | 用 `operations` 把执行委托进容器，或确保路径真的映射到沙箱 |
| `cwd` 指向临时目录，`read` 仍读到了 `/etc/passwd` | 文件工具解析绝对路径，不留 cwd 边界 | 这是设计行为；用容器或受保护路径扩展，且知道后者不是边界 |
| `RpcClient` 报找不到 `dist/cli.js` | 默认路径相对子进程 cwd | 传 `join(getPackageDir(), "dist", "cli.js")` |
| 容器里凭据、模型、行为和宿主机不一致 | 挂载了宿主 `~/.pi/agent` 或注入了不同环境变量 | 只挂工作目录；凭据用代理替换 |
| 无界面下依赖确认框的工具全被静默拦截 | `ctx.ui.confirm()` 恒为 `false` | 注入宿主 `uiContext` 或改用策略拦截，见 [D04](D04-confirm-destructive.md) |

## 相关

- 工具白名单的完整规则：[A04](A04-tool-whitelist.md) ｜ 路径限制及其边界：[D06](D06-protected-paths.md)
- 人工审批与拦截策略：[D04](D04-confirm-destructive.md) ｜ 项目信任：[B04](B04-project-trust.md)
- 容器与沙箱方案（包内）：`docs/containerization.md`、`docs/security.md`、`docs/rpc.md`
- 服务端整体接线：[server-integration.md](../server-integration.md)