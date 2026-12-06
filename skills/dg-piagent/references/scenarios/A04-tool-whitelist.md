# A04 · 决定开哪些工具

> 适用 1.8.0 ｜ 何时读：要收缩工具集、按租户开放不同能力、只给业务工具，或排查"工具注册了但模型看不到" ｜ 核对来源：`dist/core/sdk.d.ts`、`src/core/sdk.ts`、`dist/core/tools/index.d.ts`、`dist/core/tools/*.d.ts`、`examples/sdk/05-tools.ts`、`validation/src/01-session.test.ts`、`validation/src/02-tools.test.ts`、`validation/src/06-tool-selection.test.ts`、`validation/src/10-scenario-a.test.ts`、`validation/src/28-tools-edge-cases.test.ts`

## 目标与常见误区

三个最容易带错的假设：`tools` 接受工具对象；`tools: []` 表示"只用扩展工具"；SDK 默认只有 `read` `bash` `edit` `write` 四个内置工具被注册。

1.x 的现实是：`tools` 只接受**名字或带 `*` 的模式**；`tools: []` 表示**一个工具都不暴露**，扩展注册的也不行；八个内置工具都会被注册，只是默认只激活四个。`customTools` 与扩展工具则走另一条通道，默认随注册激活。

## 选择规则

| 输入 | 结果 |
|---|---|
| 不传 `tools`、不传 `noTools` | 用设置里的 `defaultTools`；没有该设置时用 `read` `bash` `edit` `write` |
| `tools: ["read", "grep"]` | 白名单。只有匹配的工具被注册；可用 `*` 匹配任意字符（如 `mcp__github__*`） |
| `tools: ["+grep", "-bash"]` | 不替换默认集合，只增删。条目必须是精确名字 |
| 白名单名字与 `+name` / `-name` 混用 | 抛 `Invalid tools option` |
| `noTools: "builtin"` | 不启用内置工具，保留默认激活的扩展 / `customTools`；`defaultTools` 设置不参与初始选择 |
| `noTools: "all"` 或 `tools: []` | 什么工具都没有，扩展 / `customTools` 也不行 |
| `excludeTools: [...]` | 在白名单或默认集合之后生效，支持 `*` |
| `customTools` / 扩展 `registerTool` | 默认激活；同样受 `tools` / `noTools` / `excludeTools` 约束 |

`defaultTools` 设置可以写普通名字（整体替换默认四件套）或 `+name` / `-name`（在默认集合上增删）。`tools` 一旦显式给出，就压过 `defaultTools`。

MCP 工具有一个例外：白名单里不含任何 `mcp__` 条目时，MCP 工具仍保留注册。`direct` 的 MCP 工具不激活、不可调用；`codemode` / `deferred`（MCP 默认 `codemode` 映射为 `deferred`）仍在 `getCallableToolNames()`，可被 codemode 脚本或 `tool_search` 使用（测试 `a default-exposure MCP tool stays registered and callable under a plain allowlist but is not active`）。白名单里一旦有 `mcp__` 条目，只保留匹配的 MCP 工具；`tools: []` 或 `noTools: "all"` 才会连它们一起关掉，默认、`direct`、`codemode`、`deferred`、`hidden` 五种暴露方式都一样（测试 `noTools 'all' and tools: [] keep an MCP tool out of the registry whatever its exposure`）。

```ts
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Type } from "typebox";
import {
  createAgentSession,
  DefaultResourceLoader,
  ModelRuntime,
  SessionManager,
  SettingsManager,
  type ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import type { Api, Model } from "@earendil-works/pi-ai";

declare const model: Model<Api>;

const lookupSchema = Type.Object({ id: Type.String() });

const lookup: ToolDefinition<typeof lookupSchema> = {
  name: "lookup",
  label: "Lookup",
  description: "Looks up one account record by id.",
  parameters: lookupSchema,
  execute: async (_toolCallId, params) => ({
    content: [{ type: "text", text: `record:${params.id}` }],
    details: {},
  }),
};

// 服务端：一次性 agentDir、内存设置，关闭全部自动发现，并显式接资源与模型。
const agentDir = mkdtempSync(join(tmpdir(), "pi-tool-whitelist-"));
const modelRuntime = await ModelRuntime.create({ authPath: join(agentDir, "auth.json"), modelsPath: null });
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
  modelRuntime,
  model,
  resourceLoader,
  settingsManager,
  tools: ["read", "lookup"],
  customTools: [lookup],
  sessionManager: SessionManager.inMemory(agentDir),
});
console.log(session.getActiveToolNames());
```

## 内置工具意味着什么权限

八个内置工具都会被注册。下表是"对服务端意味着什么"，不是功能简介：

| 工具 | 默认激活 | 能力与风险 |
|---|---|---|
| `read` | 是 | 读进程用户可读的任意文件；相对路径以 `cwd` 为基准，绝对路径不受 `cwd` 限制（测试 `A04: a tools allowlist can activate non-default built-ins, and built-in file tools are not confined to cwd`）；图片会作为图像块进入模型 |
| `bash` | 是 | 以宿主进程的用户权限执行任意 shell 命令，可写文件、发网络请求、启动子进程；Windows 的默认 `bash` 依赖 Git Bash，没有时要到首次执行才报 `No bash shell found`，创建工具、创建会话时都不报（据源码，未实测） |
| `edit` | 是 | 修改已存在文件；按精确文本替换，不对路径做根目录限制 |
| `write` | 是 | 创建或覆盖任意可写路径 |
| `grep` | 否 | 只读内容搜索；底层是 `ripgrep`：系统没有时会从 GitHub Releases 下载并安装到全局 `<agentDir>/bin`，`allowModelNetwork:false` 不阻止，`PI_OFFLINE=1` 才挡（据源码） |
| `find` | 否 | 只读文件名搜索；底层是 `fd`，缺少时同样会下载到全局 `<agentDir>/bin`（据源码） |
| `ls` | 否 | 只读目录列举 |
| `powershell` | 否 | PowerShell 的 shell，权限语义同 `bash`；**注册不分平台**（`dist/core/tools/index.js` 无条件创建它的定义；非 Windows 平台上的注册由下面这条测试覆盖，Windows 上未实测），非 Windows 调用返回 `The powershell tool is only available on Windows.`（测试 `powershell is registered on non-Windows platforms and fails with a platform error`） |

没有"内置沙箱"这回事：`cwd` 只是相对路径的基准，`..` 和绝对路径都能离开它。路径限制要自己加（见 [D06](D06-protected-paths.md)），真正的隔离在进程 / 容器层（见 [I04](I04-sandbox.md)）。服务端若不需要 shell，最省事的办法就是不要把它放进白名单。

## 最小工具集

- 只读分析：`tools: ["read", "grep", "find", "ls"]`
- 只读 + 修改：`tools: ["read", "grep", "find", "ls", "edit", "write"]`
- 业务工具会话：`tools: ["lookup"]` + `customTools: [lookup]`，不包含任何内置工具
- 只要扩展工具：`noTools: "builtin"`，同时不要给 `tools` 白名单。它只打开默认激活的那部分扩展工具：`defaultActive: false` 的不会跟着激活，要它们就用 `tools: ["+名字"]`（见本节末尾）

不要在"只需业务工具"的场景用 `tools: []` 再指望扩展工具出现。空数组走的是"什么都不注册"分支，扩展工具也一起消失（测试 `an empty tools list exposes no tools, not even ones an extension registers`）。

## 运行时切换

```ts
import type { AgentSession } from "@earendil-works/pi-coding-agent";

declare const session: AgentSession;

console.log(session.getActiveToolNames()); // 声明给模型的工具
console.log(session.getCallableToolNames()); // 可被 ctx.executeTool() 调用的工具
console.log(session.getAllTools().map((tool) => `${tool.name}:${tool.exposure}`));

session.setActiveToolsByName(["read", "grep"]);
```

| 方法 | 语义 |
|---|---|
| `getActiveToolNames()` | 当前声明给模型的工具，也是系统提示词 `tools` 节与 API 工具声明的来源 |
| `getCallableToolNames()` | 可被其他工具通过 `ctx.executeTool(name, args)` 调用的集合，包含 `codemode` / `deferred` 暴露但未激活的工具 |
| `getAllTools()` / `getToolDefinition(name)` | 查看已注册工具的定义、exposure、来源 |
| `setActiveToolsByName(names)` | 只接受已注册名字；未知名字与 `hidden` 工具被忽略；下一次回合生效，并重建系统提示词 |
| `pi.setActiveTools(names)` | 扩展侧的同一操作，由扩展在运行中调用 |

"对模型不可见但仍可被嵌套调用"就是这样实现的：先把工具列入白名单激活，再 `setActiveToolsByName()` 把它移出声明集合。测试 `a codemode-exposed tool listed in the allowlist is callable but not declared to the model` 确认了这条链路。

## 内置工具工厂

如果要自定义实现（远端文件系统、审计包装、路径限制），用工厂自己构造工具定义，再通过 `customTools` 或扩展注册：

```ts
import { createBashToolDefinition, createReadToolDefinition } from "@earendil-works/pi-coding-agent";

const cwd = "/srv/work";
const read = createReadToolDefinition(cwd, { autoResizeImages: false });
const bash = createBashToolDefinition(cwd, {
  commandPrefix: "source /etc/profile\n",
  exposeSessionEnvironment: false,
});
const customTools = [read, bash];
```

| 工厂 | 选项 |
|---|---|
| `createReadToolDefinition(cwd, options?)` | `autoResizeImages`、`resizeOptions`、`operations`（替换本地文件读取） |
| `createBashToolDefinition(cwd, options?)` | `operations`、`commandPrefix`、`shellPath`、`exposeSessionEnvironment`、`spawnHook` |
| `createEditToolDefinition(cwd, options?)` / `createWriteToolDefinition(cwd, options?)` | 只有 `operations` |
| `createGrepToolDefinition` / `createFindToolDefinition` / `createLsToolDefinition` / `createPowerShellToolDefinition` | 各自的 `operations`（PowerShell 另有 shell 配置） |

聚合的 `createCodingToolDefinitions` / `createReadOnlyToolDefinitions` 只存在于 `dist/core/tools/index.d.ts`，**不属于包主入口的公开 API**，照表导入会得到 TS2305 或运行时 “not a function”。要组合只读工具就逐个用 `createXToolDefinition`：

```ts
import { createFindToolDefinition, createGrepToolDefinition, createLsToolDefinition, createReadToolDefinition } from "@earendil-works/pi-coding-agent";

declare const cwd: string;

export const readOnlyDefinitions = [
  createReadToolDefinition(cwd),
  createGrepToolDefinition(cwd),
  createFindToolDefinition(cwd),
  createLsToolDefinition(cwd),
];
```

`createAgentSession()` 只把设置里的 `images.autoResize` 与 `shellCommandPrefix` / `shellPath` 接进这些工厂；工具工厂自己的选项仍叫 `autoResizeImages`、`commandPrefix`。`edit` / `write` / `grep` / `find` / `ls` 的自定义 `operations` 必须通过 `customTools` 或扩展自己传。带 `Definition` 的工厂返回 `ToolDefinition`，不带的是 `AgentTool`；`customTools` 要前者。

## 关键规则

- **`tools` 是名字数组，不是工具对象数组**。要注册对象走 `customTools`（`ToolDefinition[]`）或扩展的 `pi.registerTool()`。
- **白名单决定"注册不注册"，不只是"声明不声明"**。白名单之外的普通扩展工具与 `customTools` 不会进入注册表，嵌套调用也找不到它（测试 `a tool outside the tools allowlist is not registered, whatever its exposure`）。唯一的例外是 MCP 工具：白名单里没有任何 `mcp__` 条目时它们仍然注册——`direct` 的 MCP 工具不激活、不可调用；`codemode` / `deferred`（MCP 默认映射）仍可被 codemode 脚本或 `tool_search` 调用（测试 `a default-exposure MCP tool stays registered and callable under a plain allowlist but is not active`）。测试 `a plain tools allowlist keeps direct-exposure MCP tools registered but inactive until an mcp__ entry names them` 只覆盖 `exposure: "direct"`。
- **`noTools: "builtin"` 让 `defaultTools` 设置不参与初始选择。** 设了 `noTools`，`defaultTools` 里的 `+名字` 就不生效，也不报错：`defaultTools: ["+opt_in"]` 加 `noTools: "builtin"`，启动后 `opt_in` 没有激活，`defaultActive: false` 的扩展工具同样不会因此激活。要用它们，把修饰符写进 `tools: ["+opt_in"]`（测试 `A04: noTools takes the defaultTools setting out of the initial selection, and leaves defaultActive: false tools off`），或者启动之后用 `setActiveToolsByName()` 点名激活（见 [sdk_doc/02](../sdk_doc/02-agent-session.md)）。
- **`noTools: "builtin"` 关掉的是内置工具，留下的是默认激活的扩展 / `customTools` 工具**。它适合"业务工具集合"整体保留；要只留其中一个业务工具，用上面"最小工具集"的 `tools: ["lookup"]` + `customTools: [lookup]`，因为 `noTools: "builtin"` 不会替你筛掉第二个业务工具。`tools: []` 则把内置与业务工具一起关掉。
- **默认激活四个不等于只注册四个**。`grep` `find` `ls` `powershell` 已在注册表里，白名单写上名字就会激活；`powershell` 在非 Windows 上调用只会得到平台错误（见上表）。
- **`setActiveToolsByName()` 只接受已注册名字**。拼错名字不会报错，工具静默缺席；用 `getAllTools()` 对名字。
- **`bash` 等于任意代码执行**。白名单里留它之前先回答"这个租户的 shell 权限应该有多大"；答案通常是不给。

## 踩坑

| 症状 | 根因 | 解法 |
|---|---|---|
| `tools: [createReadTool(cwd)]` 类型报错或运行异常 | `tools` 只收字符串 | 改成 `tools: ["read"]`；自定义实现放 `customTools` |
| `tools: []` 后扩展工具也不见了 | 空数组是"全部关闭"，不是"只留扩展" | 用 `noTools: "builtin"`，或把扩展工具名字列进白名单 |
| 工具写了 `registerTool`，模型就是看不到 | 名字不在白名单 / 被 `excludeTools` 删掉 / exposure 不是 `direct` 或 `model-only` | 查 `getAllTools()` 的 exposure 和 `getActiveToolNames()` |
| `defaultTools` 改了但新会话还是四个工具 | 同时传了 `tools` 白名单，压过了设置 | 二选一：要么只改设置，要么显式给 `tools` |
| `tools: ["read", "+grep"]` 抛 `Invalid tools option` | 普通名字与 `+name` 混用 | 纯白名单或纯增删，分成两次配置 |
| `read` 读到了 `cwd` 之外的文件 | 只有相对路径以 `cwd` 为基准 | 需要根目录限制就包装 `operations` 或换自定义工具，见 [D06](D06-protected-paths.md) |
| 白名单里拼错一个工具名，没有任何提示 | 未注册名字被静默忽略 | 启动后断言 `getActiveToolNames()` 与预期集合相等 |
| `import { createCodingToolDefinitions }` 报 TS2305 或运行时报 not a function | 聚合工厂只在 `dist/core/tools/index.d.ts`，主入口不导出 | 逐个 `createXToolDefinition` 组合，或自己写数组 |
| 设了 `read.autoResizeImages` / `bash.commandPrefix` 却没有效果 | 这两个设置键不存在；设置名是 `images.autoResize` 与 `shellCommandPrefix` | 用 `sdk_doc/13` 的设置名；工具工厂选项才叫 `autoResizeImages` / `commandPrefix` |
| 白名单不含 `mcp__` 条目，MCP 工具仍能被 codemode 调用 | 默认 `codemode` 映射为 `deferred`，仍在 `getCallableToolNames()` | 要完全移除就 `tools: []` 或 `noTools: "all"`；`direct` 的 MCP 工具才是不可调用 |
| 内网环境调用 `grep` / `find` 触发 GitHub 请求 | 缺少 rg/fd 时 `ensureTool()` 下载并安装到全局 `<agentDir>/bin`，`allowModelNetwork` 不管 | 预装 rg/fd，或设 `PI_OFFLINE=1`（据源码） |
| 服务端开了 `bash`，隔离却只靠 `cwd` | `bash` 不受工具层路径规则约束 | 关掉 `bash`，或把会话放进容器 / 子进程，见 [I04](I04-sandbox.md) |

## 相关

- 工具定义字段与内置工具全表：[sdk_doc/06](../sdk_doc/06-tools.md)
- 写业务工具：[D01](D01-custom-tool.md) ｜ 运行时增减与 exposure：[D02](D02-dynamic-tools.md)
- 危险操作审批：[D04](D04-confirm-destructive.md) ｜ 路径限制：[D06](D06-protected-paths.md)
- 用一个受限 cwd 隔离：[A05](A05-custom-cwd.md) ｜ 进程级沙箱：[I04](I04-sandbox.md)