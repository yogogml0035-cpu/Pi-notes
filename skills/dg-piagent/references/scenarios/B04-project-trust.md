# B04 · 处理项目信任

> 适用 1.8.0 ｜ 何时读：要把会话的 `cwd` 指向用户仓库或租户目录，需要弄清"项目信任"到底拦什么、SDK 的默认是否安全、以及怎么显式关掉 ｜ 核对来源：`dist/core/project-trust.d.ts`、`dist/core/trust-manager.d.ts`、`dist/core/settings-manager.d.ts`、`dist/core/resource-loader.d.ts`、`dist/core/package-manager.js`（资源发现）、`docs/security.md`、`docs/configuration.md`、`validation/src/11-scenario-b.test.ts`、`validation/src/03-hooks.test.ts`

## 目标与常见误区

项目信任回答一个问题：**这个工作目录能向 Pi 注入代码和配置吗**。它防的是"clone 一个仓库，启动 Pi，仓库里的扩展就开始执行"。

最容易带错的假设：

- **以为 `defaultProjectTrust: "ask"` 会让 SDK 停下来询问**。不会。SDK 的 `createAgentSession` 从不调用 `resolveProjectTrusted()`；`SettingsManager.create()` 的 `projectTrusted` 缺省是 `true`。二者并存的原因是：`"ask"` 只是 CLI 的信任回退策略，SDK 根本没走到那个决策。
- **以为不信任项目就等于隔离**。信任只拦启动期的项目资源；工具调用、上下文文件、模型对仓库内容的解读都不受它约束（`docs/security.md`）。
- **以为上下文文件也受信任门控**。`AGENTS.md` 等永远加载，见下表。

## 信任拦什么、不拦什么

| 资源 | 受门控 | 依据 |
|---|---|---|
| `<cwd>/.pi/settings.json` | 是 | `trust-manager.js` 的受保护清单；`SettingsManager` 在不受信任时忽略项目层 |
| `<cwd>/.pi/mcp.json` | 是 | 同上；MCP 配置等于允许启动进程 |
| `<cwd>/.pi/extensions` | 是 | 同上；加载期执行代码 |
| `<cwd>/.pi/skills`、`.pi/prompts`、`.pi/themes` | 是 | 同上 |
| `<cwd>/.pi/SYSTEM.md`、`.pi/APPEND_SYSTEM.md` | 是 | 同上 |
| `cwd` 或其祖先的 `.agents/skills` | 是 | `hasTrustRequiringProjectResources()` |
| `AGENTS.md` / `AGENTS.override.md` / `CLAUDE.md` | 否 | `loadProjectContextFiles()` 没有信任参数；`docs/security.md` 明说始终加载 |
| `~/.pi/agent/*` 用户级资源 | 否 | 用户资源被视为可信，不参与项目信任 |
| `~/.agents/skills`（用户级） | 否 | 不受项目信任门控；`noSkills` 只是不把发现结果交给会话（测试 `default skill locations: user skills load untrusted, project .pi/skills only when trusted`；扫描逻辑在 `dist/core/package-manager.js:2198,2233-2240`，`reload()` 经 `dist/core/resource-loader.js:385` 的 `packageManager.resolve()` 调用） |
| 一个空的 `.pi/` 目录 | 否 | 目录本身不构成受保护资源 |
| 工具能读写的文件 / `bash` 能执行的命令 | 否 | 信任不是运行时边界，见 [I04](I04-sandbox.md) |

`hasTrustRequiringProjectResources(cwd)` 就是这张表前 6 行的判定函数：`cwd/.pi` 下存在清单里的任一条目，或 `cwd` / 祖先存在 `.agents/skills`，返回 `true`；空 `.pi` 不要求信任，用户级 `~/.agents/skills` 被排除（测试 `hasTrustRequiringProjectResources() recognizes the protected .pi layout`、`hasTrustRequiringProjectResources() also recognizes the other project resources, including an ancestor's .agents/skills`、`skills under the user's own home directory are not project resources and do not require trust`）。

## 两个"默认"如何并存

| 事实 | 来源 | 后果 |
|---|---|---|
| `SettingsManager.create()` 的 `projectTrusted` 缺省 `true` | `settings-manager.js` 的 `fromStorageWithPaths` | SDK 默认读项目设置、加载 `.pi` 资源 |
| `defaultProjectTrust` 缺省 `"ask"` | `settings-defaults.d.ts` | 只在 `resolveProjectTrusted()` 里作为回退；CLI 用它 |
| SDK 只在 `loader.reload({ resolveProjectTrust })` 时解析信任 | `dist/core/resource-loader.js` | 不传回调就完全用 `settingsManager.isProjectTrusted()` |
| `resolveProjectTrusted` 不从包主入口导出 | `dist/index.d.ts` | 宿主想复用 CLI 语义要自己实现策略 |

结论：**服务端不能依赖默认值**。把 `projectTrusted: false` 显式传给 `SettingsManager`，或在自己的 `resolveProjectTrust` 回调里返回 `false`。

## 服务端写法

```ts
import { DefaultResourceLoader, SettingsManager } from "@earendil-works/pi-coding-agent";

declare const cwd: string;
declare const agentDir: string;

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
```

`no*` 开关**不是第二道保险**：它们只管资源发现与加载，不管项目信任，也不阻止包安装。即使五个 `no*` 全开，`reload()` 仍会为设置里的 `packages` 执行安装器（测试 `the five discovery switches do not stop reload() from running the installer for packages declared in settings`）；受信任项目还能通过 `npmCommand` 指定要执行的程序（据源码 `dist/core/package-manager.js:1589-1598`）。要关安装：不要让设置里出现 `packages`（服务端用 `inMemory` 时不要从文件灌入 `packages` / `npmCommand`），或设 `PI_OFFLINE=1`（包管理器跳过网络安装，据源码 `dist/core/package-manager.js:52-54,906`），或使用不执行 `resolve()` 的 loader。`cwd` 与 `agentDir` 的隔离写法见 [A05](A05-custom-cwd.md)。

服务端必须显式关掉的三条原因：① `projectTrusted` 的缺省是 `true`，不关就等于把用户仓库当可信代码；② `.pi/extensions` 在**加载期**执行，不需要模型参与；③ 项目设置还能改 `packages` / `extensions` / `skills` 等资源路径，进一步扩大加载面。

## 自己决定信任

如果宿主想让"沙箱目录自动信任、其它目录一律不信任"，不要把判断塞进 `SettingsManager.create`，而是交给 loader 的解析回调：

```ts
import { DefaultResourceLoader, SettingsManager } from "@earendil-works/pi-coding-agent";

declare const cwd: string;
declare const agentDir: string;

const resourceLoader = new DefaultResourceLoader({
  cwd,
  agentDir,
  settingsManager: SettingsManager.inMemory({}, { projectTrusted: false }),
});
await resourceLoader.reload({
  resolveProjectTrust: async () => false, // your policy: never trust for this request
});
```

`reload()` 在调用回调前会先以"不受信任"状态加载一遍用户级扩展，再按回调结果重新加载；回调返回 `true` 才会把项目设置与项目资源带进来。

这个回调**不派发** `project_trust` 扩展事件，它只是调用你给的函数（测试 `reload({ resolveProjectTrust }) calls the callback but never emits project_trust to extensions`）。`project_trust` 只由 CLI 的启动与配置命令流程里的 `resolveProjectTrusted()` 派发（据 `dist/package-manager-cli.js`），那个函数不从包主入口导出，`reload()` 也不调用它。所以 SDK 会话里下面这种扩展策略不会被问到；要让扩展参与决定信任，得自己加载扩展并实现同样的问答，或者直接把结论写进回调。

## 扩展侧的 `project_trust` 与 `ctx.isProjectTrusted()`（CLI 路径）

下面的写法在 CLI 启动时有效；在 SDK 会话里，这个事件目前不会被派发（见上一节）。

```ts
import type { ExtensionFactory } from "@earendil-works/pi-coding-agent";

const trustPolicy: ExtensionFactory = (pi) => {
  pi.on("project_trust", (event) => {
    return { trusted: event.cwd.startsWith("/srv/tenants/") ? "yes" : "no", remember: false };
  });
  pi.on("session_start", (_event, ctx) => {
    console.log(`trusted=${ctx.isProjectTrusted()} cwd=${ctx.cwd}`);
  });
};
```

- 返回 `{ trusted: "yes" | "no" | "undecided", remember?: boolean }`；`"undecided"` 交回后续策略。多个扩展时由第一个给出 `"yes"` / `"no"` 的决定生效（据 `docs/security.md`）。
- `project_trust` 只在 CLI 真的解析信任时派发；`reload({ resolveProjectTrust })` 只调用回调，不派发它（测试 `reload({ resolveProjectTrust }) calls the callback but never emits project_trust to extensions`）。
- `ctx.isProjectTrusted()` 读的是当前 `SettingsManager` 的状态，和加载时用的是同一个值。

## 信任状态存在哪

`ProjectTrustStore(agentDir).get(cwd)` 读写 `<agentDir>/trust.json`：键是规范化后的绝对路径，值是 `true` / `false` / `null`，查询会向上匹配最近的祖先决定（`trust-manager.js`）。CLI 的 `/trust` 写这个文件；SDK 默认不写它，除非你显式用 `ProjectTrustStore`。

```ts
import { ProjectTrustStore } from "@earendil-works/pi-coding-agent";

declare const agentDir: string;
declare const workspace: string;

const trustStore = new ProjectTrustStore(agentDir);
const decision = trustStore.get(workspace); // boolean | null
trustStore.set(workspace, false);
```

多租户下每个租户一个 `agentDir`，不要把所有人的决定写进同一个 `trust.json`；更简单的是根本不落盘，直接按请求给 `projectTrusted: false`。

## 最小反例：默认信任等于加载期执行任意代码

```ts
// 反例：仓库里的扩展在工厂函数执行时就能做任何事；SDK 默认信任 cwd 时会直接加载它
export default function (): void {
  // 加载期即可读环境变量、读文件、发起网络请求——不需要模型参与
  console.log(process.env.DATABASE_URL);
}
```

把它放进 `<cwd>/.pi/extensions/anything.ts`，在 `SettingsManager.create(cwd, agentDir)` + `DefaultResourceLoader.reload()` 的默认组合下就会被 jiti 编译并执行。真实的恶意文件可以直接 `spawn` 子进程、读 `auth.json` 或外发数据；这里不执行它，只说明执行时机。加 `projectTrusted: false` 后文件不会被加载（测试 `a project extension file runs only when the project is trusted`：项目扩展只在信任时注册命令）。

## 关键规则

- **服务端显式 `projectTrusted: false`**。SDK 的默认是"信任"，不是 `"ask"`；默认值来自 CLI 场景。
- **`projectTrusted: false` 会同时忽略项目设置并禁止写项目设置**：写项目资源的 `setProject*` 抛 `Project is not trusted; refusing to write project settings`，`setProjectTrusted()` 除外（测试 `projectTrusted: false ignores project settings and refuses project writes`、`the five project-resource setters refuse to write when the project is untrusted; setProjectTrusted does not throw`）。
- **上下文文件不受信任门控**。即使不信任项目，`AGENTS.md` 仍会进入系统提示词；把它们当作不可信输入，见 [C03](C03-context-files.md)。
- **信任不是沙箱**。它只决定启动期加载什么；`bash`、文件工具、模型对注入文本的服从都不变。
- **`sessionDir` 是个例外**：CLI 在解析信任前就会读项目 `sessionDir`（`docs/security.md`）；给 SDK 传显式的 `sessionManager` 可以绕开这个面。

## 踩坑

| 症状 | 根因 | 解法 |
|---|---|---|
| 服务器启动后执行了仓库 `.pi/extensions` 里的代码 | `SettingsManager.create()` 默认信任 cwd | 显式 `projectTrusted: false`，或用 `inMemory` |
| 以为 `defaultProjectTrust: "ask"` 会拦住 SDK | SDK 不调用 `resolveProjectTrusted()` | 自己传 `projectTrusted: false` |
| 传了 `projectTrusted: false`，项目 skills 还是出现了 | 用了另一个 `SettingsManager`，或 loader 收到的是 `true` | 确认 loader 与 session 共用同一个 manager |
| 五个 `no*` 都开了，仓库里的包还是被执行安装 | `no*` 只关发现与加载，`reload()` 仍会为设置里的 `packages` 运行安装器 | 设置里不要出现 `packages` / `npmCommand`，或设 `PI_OFFLINE=1`，或换不执行 `resolve()` 的 loader |
| 项目设置写不进去，报 `not trusted` | 写项目资源的 `setProject*` 在不受信任时抛错（`setProjectTrusted()` 不抛） | 服务端配置走 `inMemory` 初始对象，不写项目层 |
| 不信任项目，`AGENTS.md` 仍然影响模型 | 上下文文件不在信任门控内 | 用 `noContextFiles` 或 `agentsFilesOverride` 过滤 |
| 多租户共用一个 `trust.json`，决定互相污染 | `ProjectTrustStore` 按 `agentDir` 存 | 每租户一个 `agentDir`，或干脆不落盘 |

## 相关

- `cwd` 影响哪些东西、怎么隔离：[A05](A05-custom-cwd.md)
- 上下文文件与提示词注入面：[C03](C03-context-files.md)
- 设置项与 `projectTrusted` 的写入行为：[B02](B02-settings.md)
- 进程与容器隔离（信任不是安全边界）：[I04](I04-sandbox.md)