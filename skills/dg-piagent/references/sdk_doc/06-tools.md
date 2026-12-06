# 06 · 工具定义与内置工具速查

> 适用 1.8.0 ｜ 何时读：要写 `ToolDefinition`、查 `exposure` / 激活 / `ctx.executeTool` 的规则、或确认某个内置工具的选项与权限 ｜ 核对来源：`dist/core/extensions/types.d.ts`（`ToolDefinition`、`ToolExposure`）、`dist/core/tools/index.d.ts`、`dist/core/tools/*.d.ts`、`dist/core/sdk.d.ts`、`dist/index.d.ts`、`pi-agent-core/dist/types.d.ts`、`pi-ai/dist/types.d.ts`、`dist/core/extensions/loader.js`、`validation/src/21-sdk-model-tools.test.ts`、`validation/src/28-tools-edge-cases.test.ts`

## 目录

- [目标与常见误区](#目标与常见误区)
- [类型关系](#类型关系)
- [ToolDefinition 字段全表](#tooldefinition-字段全表)
- [execute() 的参数与返回值](#execute-的参数与返回值)
- [exposure 与激活](#exposure-与激活)
- [内置工具工厂](#内置工具工厂)
- [工具选择规则](#工具选择规则)
- [运行时切换](#运行时切换)
- [关键规则](#关键规则)
- [踩坑](#踩坑)
- [相关](#相关)

## 目标与常见误区

pi 里有三个容易混淆的"工具"类型，服务端代码最常带错的假设是把它们当成同一个：

- **`ToolDefinition`**（`dist/core/extensions/types.d.ts`）是**注册形态**：扩展的 `pi.registerTool()` 和 `createAgentSession({ customTools })` 收它。带 `label`、`execute`、`exposure`、`promptSnippet` 等宿主元数据。
- **`Tool`**（`pi-ai/dist/types.d.ts`）是**模型请求里的声明**：只有 `name` / `description` / `parameters` / `constrainedSampling`。模型从未见过 `label` 或 `execute`。
- **`AgentTool`**（`pi-agent-core/dist/types.d.ts`）是**运行时形态**：`Tool` 加上 `label`、四参数的 `execute`、`executionMode` 等。内置工厂的 `createXTool()` 返回它，`createXToolDefinition()` 返回注册形态。

第二个常见错误是把工具**对象**塞进 `tools`。`tools` 是名字（或 `*` 模式）数组，工具对象只能走 `customTools` 或 `pi.registerTool()`。第三个：宿主代码里的 `Type` 来自 `typebox`，不是 `@earendil-works/pi-ai`。

## 类型关系

| 类型 | 定义位置 | 关系与用途 |
|---|---|---|
| `ToolDefinition<TParams, TDetails, TState>` | `dist/core/extensions/types.d.ts` | 注册单位；`execute` 五参数、返回 `AgentToolResult<TDetails>` |
| `Tool<TParameters>` | `pi-ai/dist/types.d.ts` | 模型可调用的声明；`parameters` 是 JSON Schema（TypeBox 也是） |
| `AgentTool<TParams, TDetails>` | `pi-agent-core/dist/types.d.ts` | `Tool` + `label` + 四参数 `execute` + `prepareArguments` / `outputSchema` / `executionMode` / `replay` |
| `TypeBoxAgentTool<TParams, TDetails>` | `dist/core/tools/tool-definition-wrapper.d.ts` | 内置工厂 `createXTool()` 的返回：`AgentTool` 但 `execute` / `prepareArguments` 用 TypeBox 推导 |
| `AgentToolResult<T>` | `pi-agent-core/dist/types.d.ts` | `execute` 的返回值；见下节字段 |
| `ToolResultMessage<TDetails>` | `pi-ai/dist/types.d.ts` | 落进会话的 toolResult 消息；`details` 必须是 JSON 兼容值 |
| `ToolExposure` | `dist/core/extensions/types.d.ts` | `"direct" \| "model-only" \| "codemode" \| "deferred" \| "hidden"` |

```ts
import { Type } from "typebox";
import { defineTool } from "@earendil-works/pi-coding-agent";

export const orderLookup = defineTool({
  name: "order_lookup",
  label: "Order lookup",
  description: "Return the status of one order. Use it when the user gives an order id.",
  parameters: Type.Object({ orderId: Type.String() }),
  execute: async (toolCallId, params, signal, onUpdate) => {
    onUpdate?.({ content: [{ type: "text", text: "looking up" }], details: {} });
    if (signal?.aborted) {
      return { content: [{ type: "text", text: "aborted" }], details: {}, isError: true };
    }
    return { content: [{ type: "text", text: `${params.orderId}:${toolCallId}` }], details: { orderId: params.orderId } };
  },
});
```

`defineTool` 只做类型保真：不写它时，把工具对象放进数组或变量会让 `params` 被推宽成 `unknown`。

它还有第二个作用，和容器类型有关。`customTools` 选项声明成不带类型参数的 `ToolDefinition[]`，而 `defineTool()` 的返回类型自带一层 `ToolDefinition<any, any, any>`，所以它的结果放得进去。**一旦工具的类型被显式写成 `ToolDefinition<P, D, …>`**（最常见的是工厂函数写了返回类型），它就放不进 `ToolDefinition[]`：报 TS2322，错误指向 `renderCall`。原因是 `renderCall` / `renderResult` 是函数类型的属性，参数按严格逆变比较，而 `execute` 是方法声明、不受这条规则约束，所以报错位置和直觉对不上。

```ts
// 反例 TS2322：类型被标注成 ToolDefinition<P, D> 的工具，放不进不带类型参数的 ToolDefinition[]
import { defineTool, type ToolDefinition } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

const schema = Type.Object({ orderId: Type.String() });
type Details = { found: boolean };

// The return annotation narrows the value to a plain ToolDefinition<P, D>, dropping defineTool's wider type.
export function makeOrderLookup(): ToolDefinition<typeof schema, Details> {
  return defineTool({
    name: "order_lookup",
    label: "Order lookup",
    description: "Look up one order.",
    parameters: schema,
    execute: async () => ({ content: [{ type: "text", text: "ok" }], details: { found: true } }),
  });
}

export const deps: { customTools?: ToolDefinition[] } = { customTools: [makeOrderLookup()] };
```

容器一律把三个类型参数全打开。这样无论工具是 `defineTool()` 的返回值，还是被标注成 `ToolDefinition<P, D>`，都放得进：

```ts
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";

export interface SessionDeps {
  customTools?: ToolDefinition<any, any, any>[];
}
```

## `ToolDefinition` 字段全表

| 字段 | 类型摘要 | 缺省 | 作用与坑 |
|---|---|---|---|
| `name` | `string` | 必填 | 模型调用与激活都按精确字符串匹配；包内没有字符集校验：空格、中文、`/` 都能注册并原样进入 provider 声明（测试 `the SDK accepts tool names with spaces, Chinese characters and slashes and declares them unchanged`），真实 provider 可能拒绝 |
| `label` | `string` | 必填 | 终端界面显示用；服务端也要给，类型上不可省 |
| `description` | `string` | 必填 | 给模型看的说明；写得含糊会让模型少调或乱调 |
| `promptSnippet` | `string?` | 无 | 默认系统提示词 Available tools 节的一行摘要；省略时自定义工具不出现在该节 |
| `promptGuidelines` | `string[]?` | 无 | 工具激活时追加到 Guidelines 节 |
| `parameters` | `TSchema` | 必填 | 参数 schema；`pi.registerTool` 只检查它是 JS 对象（非 `null`、非数组），不检查 schema 的 `type`，`Type.String()` 也能注册（测试 `pi.registerTool accepts a non-object TypeBox schema because it only checks that parameters is an object`） |
| `constrainedSampling` | `false \| ConstrainedSamplingConfig?` | 不请求 | provider 端约束采样；`false` 与省略等价 |
| `prepareArguments` | `(unknown) => Static<TParams>?` | 无 | schema 校验前的兼容垫片；必须返回符合 schema 的对象 |
| `outputSchema` | `TSchema?` | 无 | 声明成功结果里的 `structuredContent`；codemode 脚本拿结构化值而不是文本 |
| `exposure` | `ToolExposure?` | `"direct"` | 决定是否声明给模型、能否被 `ctx.executeTool()` 调到，见下节 |
| `namespace` | `ToolNamespace?` | 无 | 分组（如一个 MCP server）；codemode 按组列出 |
| `reachesTools` | `(input) => "all" \| readonly string[]?` | 无 | 编排类工具声明"这次调用可能触达哪些工具"，MCP 晚注册时用来补注册 |
| `annotations` | `ToolAnnotations?` | 无 | 只读 / 破坏性 / 幂等 / 开放世界提示；作者声明，未经验证，权限扩展可用 |
| `defaultActive` | `boolean?` | `direct` / `model-only` 为 `true` | 注册时是否激活；`false` 需要被 `tools` 点名或 `setActiveToolsByName` 激活 |
| `prepareLoadout` | `(loadout) => ToolLoadoutChanges?` | 无 | 激活集变化时调整模型看到的描述，或隐藏某些声明 |
| `executionMode` | `"sequential" \| "parallel"?` | agent 默认 `parallel` | 单工具覆盖并发策略 |
| `execute` | 五参数函数 | 必填 | 见下节 |
| `renderShell` / `renderCall` / `renderResult` | 终端渲染 | 无 | 只影响终端界面；无界面服务不用 |

## `execute()` 的参数与返回值

| 参数 | 类型 | 含义 |
|---|---|---|
| `toolCallId` | `string` | 本次调用的 id；结果消息与嵌套调用记录靠它关联 |
| `params` | `Static<TParams>` | 已按 schema 校验（并可能被 `prepareArguments` 预处理）的参数 |
| `signal` | `AbortSignal \| undefined` | 中止信号；长任务要检查它，否则 `abort()` 后仍会继续跑 |
| `onUpdate` | `(partialResult) => void \| undefined` | 流式进度；`execute` 的 promise 结算后的调用被忽略 |
| `ctx` | `ExtensionToolContext` | 含 `cwd`、只读 `sessionManager`、`modelRegistry`、`tools`、`executeTool(name, args)` 等 |

| 返回字段 | 类型 | 作用 |
|---|---|---|
| `content` | `(TextContent \| ImageContent)[]` | **模型看到的结果**；文本和图片。SDK **不截断**：100 KB 会完整进入会话与下一次请求（测试 `a custom tool's content is not truncated before it reaches the session or the next request`），更大的结果会先触发自动压缩；自定义工具要自己按预算截断或把全文放进 `details` |
| `details` | `TDetails` | 宿主日志 / UI 用；必填，模型只看到 `content`，但 `details` 会随 `ToolResultMessage` 落进会话，保持 JSON 可序列化 |
| `structuredContent` | `JsonValue?` | 与 `outputSchema` 对应的机器可读结果；不发模型，codemode 脚本接收 |
| `usage` | `Usage?` | 工具自身用量；不计入主 LLM 上下文 |
| `isError` | `boolean?` | 让模型把它当错误结果；`details` 仍保留 |
| `terminate` | `boolean?` | 当前批次里**每个**最终结果都为真时才提前结束 agent 循环 |

返回值必须是 `Promise<AgentToolResult<TDetails>>`。抛异常与 `isError: true` 对模型等价，但抛异常就没有机会返回结构化 `details`（测试 `a tool reports failure with isError: true or by throwing; both reach the model as an error result`）。`ToolResultMessage` 另含 `role`、`toolCallId`、`toolName`、`isError`、`timestamp`、`durationMs?`、`nestedCalls?`、`usage?`。

## exposure 与激活

| 取值 | 声明给模型 | `ctx.executeTool` 可达 | 注册时自动激活 |
|---|---|---|---|
| `direct`（缺省） | 激活时 | 激活时 | 是（除非 `defaultActive: false`） |
| `model-only` | 激活时 | **永不可达** | 是（除非 `defaultActive: false`） |
| `codemode` | 只有被显式激活时 | 注册后即可达 | 否 |
| `deferred` | 只有被显式激活时 | 注册后即可达 | 否 |
| `hidden` | 从不 | **不可达** | 否；激活它无效 |

测试 `without an allowlist a codemode-exposed tool is never active but stays callable` 确认：无 `tools` 白名单时，`codemode` / `deferred` 工具不在 `getActiveToolNames()`，但出现在 `getCallableToolNames()` 且 `ctx.executeTool()` 能调到；`model-only` 被声明却调不到；`hidden` 连激活都不生效。

三个方法回答不同问题：

| 方法 | 回答 |
|---|---|
| `getActiveToolNames()` | 当前 active set（默认都声明给模型；`prepareLoadout` 可隐藏个别声明） |
| `getCallableToolNames()` | 当前 `ctx.executeTool()` 能调到的工具（active `direct` + 全部 `codemode` / `deferred`） |
| `getAllTools()` | **注册表**里的全部工具；无白名单时会含未激活的内置 `grep` / `find` / `ls` / `powershell` |

```ts
import { Type } from "typebox";
import type { ExtensionFactory } from "@earendil-works/pi-coding-agent";

export const tools: ExtensionFactory = (pi) => {
  pi.registerTool({
    name: "report_list",
    label: "List reports",
    description: "Return report names. It is called by codemode scripts.",
    exposure: "codemode",
    parameters: Type.Object({}),
    execute: async () => ({ content: [{ type: "text", text: "q3" }], details: {} }),
  });
};
```

## 内置工具工厂

工具名与工厂（主入口导出 `createXTool` 与 `createXToolDefinition` 两类）：

| 名称 | 工厂 | 关键选项（缺省） | 参数 | 权限 |
|---|---|---|---|---|
| `read` | `createReadTool` / `createReadToolDefinition` | `autoResizeImages`（true）、`resizeOptions`、`operations` | `path`、`offset?`、`limit?` | 读宿主用户可读的任意文件；绝对路径与 `..` 不限制 |
| `bash` | `createBashTool` / `createBashToolDefinition` | `operations`、`commandPrefix`、`shellPath`、`exposeSessionEnvironment`（true）、`spawnHook` | `command`、`timeout?`（秒） | 以宿主用户权限执行任意命令；`cwd` 为会话目录；输出按 `DEFAULT_MAX_LINES` / `DEFAULT_MAX_BYTES` 截断，全文落主机临时文件（路径写进模型可见内容）；stdout/stderr 按 UTF-8 解码，非法字节变 `U+FFFD`，NUL 保留；Windows 默认依赖 Git Bash（据源码，未实测） |
| `edit` | `createEditTool` / `createEditToolDefinition` | `operations` | `path`、`edits[]`（`oldText` / `newText`） | 读 + 写任意文件；`oldText` 必须精确且唯一匹配 |
| `write` | `createWriteTool` / `createWriteToolDefinition` | `operations` | `path`、`content` | 创建目录并写任意文件 |
| `grep` | `createGrepTool` / `createGrepToolDefinition` | `operations`（仅 `isDirectory`） | `pattern`、`path?`、`glob?`、`ignoreCase?`、`literal?`、`context?`、`limit?` | 只读搜索，底层是 ripgrep |
| `find` | `createFindTool` / `createFindToolDefinition` | `operations`（`exists` / `glob`） | `pattern`、`path?`、`limit?` | 只读文件查找，底层是 fd |
| `ls` | `createLsTool` / `createLsToolDefinition` | `operations`（`exists` / `stat` / `readdir`） | `path?`、`limit?` | 只读列目录 |
| `powershell` | `createPowerShellTool` / `createPowerShellToolDefinition` | `operations`、`exposeSessionEnvironment`、`spawnHook` | 同 `bash` | PowerShell 的 shell 工具；**注册不分平台**（`dist/core/tools/index.js` 无条件创建它的定义；Windows 上未实测），在非 Windows 调用得到 `The powershell tool is only available on Windows.`（测试 `powershell is registered on non-Windows platforms and fails with a platform error`）；权限同 `bash` |

`bash` 截断时完整输出写到主机临时文件（`details.fullOutputPath`），路径也作为文本进入模型可见的 `content`。`tool_result` 替换 `content` 不会改写 `details.truncation.content`，也不会删除该文件（测试 `a tool_result handler that rewrites content leaves the truncation details and full-output file unredacted`）；依赖脱敏时同时清理 details、删除文件，或不要在不可信会话里开 `bash`。临时文件由宿主机管理，会话结束时应主动清理。

聚合工厂：`createCodingTools(cwd)` 返回 `read` / `bash` / `edit` / `write`；`createReadOnlyTools(cwd)` 返回 `read` / `grep` / `find` / `ls`。

主入口的工具相关导出（测试 `ModelRegistry is a synchronous facade with no create(); the main entry hides AuthStorage and tool-selection helpers` 逐个核对）：

| 类别 | 符号 |
|---|---|
| 存在 | `createReadTool` / `createBashTool` / `createEditTool` / `createWriteTool` / `createGrepTool` / `createFindTool` / `createLsTool` / `createPowerShellTool`；对应的 `createXToolDefinition`；`createCodingTools` / `createReadOnlyTools`；`defineTool`、`wrapRegisteredTool(s)`、`isXToolResult`；类型 `ToolDefinition`、`ToolExposure`、`ToolExecutionMode`、`ToolAnnotations`、`ToolNamespace`、`ToolLoadout`、`ToolInfo` |
| 不导出 | `DEFAULT_TOOL_NAMES`、`getToolListError`、`applyToolModifiers`、`allToolNames`、`createTool`、`createToolDefinition`、`createAllTools`、`createAllToolDefinitions`、`createCodingToolDefinitions`、`createReadOnlyToolDefinitions` |

`Tool` 类型来自 pi-ai（`pi-ai/dist/types.d.ts`），coding-agent 主入口不转出它。缺失的符号只存在于 `dist/core/tools/index.d.ts` 或 `dist/core/settings-manager.d.ts`；宿主要用就逐个 `createXToolDefinition` 组合。

```ts
import { createGrepToolDefinition, createReadToolDefinition } from "@earendil-works/pi-coding-agent";

declare const cwd: string;

export const customBuiltins = [createReadToolDefinition(cwd), createGrepToolDefinition(cwd)];
```

内置工具的 `cwd` 只是相对路径的解析基准，不是牢笼：`read` / `edit` / `write` 接受绝对路径与 `..`，`bash` 直接在宿主进程外以用户权限执行。路径限制与沙箱是另外的层，见 [D06](../scenarios/D06-protected-paths.md) 与 [I04](../scenarios/I04-sandbox.md)。

## 工具选择规则

| 选项 | 效果 | 行为与依据 |
|---|---|---|
| 不传 `tools` / `noTools` | 设置里的 `defaultTools`，否则 `DEFAULT_TOOL_NAMES` 四个内置；扩展 / custom 的 `direct` 工具照常激活 | 默认激活 `["bash","edit","read","write"]`（测试 `without an option the four built-in tools and extension tools are active`、`customTools is active without a tools option and absent from a plain allowlist that omits it`；设置里的 `defaultTools` 只在不传 `tools` 时生效，测试 `A04: the defaultTools setting replaces the built-in default only when tools is omitted`） |
| `noTools: "builtin"` | 不要四个内置默认，保留默认激活的扩展 / custom 工具（`defaultActive: false` 的不在此列，`defaultTools` 不参与） | 只剩 `["biz"]`（测试 `noTools: 'builtin' keeps extension tools; noTools: 'all' keeps nothing`、`A04: noTools takes the defaultTools setting out of the initial selection, and leaves defaultActive: false tools off`、`A04: customTools are active by default, a tools list can select only them, and noTools: builtin keeps them`） |
| `noTools: "all"` | 注册表清空：内置、扩展、`customTools` 与 MCP 工具都不注册 | `[]`；测试 `noTools 'all' empties the tool registry, not only the active set`（注册表里有扩展工具和一个 `customTools` 工具时 `getAllTools()` 为空）；MCP 一项见 `noTools 'all' and tools: [] keep an MCP tool out of the registry whatever its exposure` |
| `tools: string[]` | 名单（支持 `*` 模式）；白名单之外的工具**不注册**，`customTools` 一起过滤。例外：白名单里没有 `mcp__` 条目时，MCP 工具仍然注册——`direct` 的 MCP 工具不激活、不可调用；`codemode` / `deferred`（MCP 默认 `codemode` 映射为 `deferred`）仍在 `getCallableToolNames()`，可被 codemode 脚本或 `tool_search` 使用（测试 `a default-exposure MCP tool stays registered and callable under a plain allowlist but is not active`）。白名单里一旦有 `mcp__` 条目，只保留匹配的 MCP 工具；`tools: []` / `noTools: "all"` 才完全移除 MCP 工具，默认、`direct`、`codemode`、`deferred`、`hidden` 五种暴露方式都一样（测试 `noTools 'all' and tools: [] keep an MCP tool out of the registry whatever its exposure`） | `["biz"]` → 只有 `biz`；`[]` → `[]` |
| `tools: ["+name" / "-name"]` | 只由修饰符组成时，对默认集合增删；名字必须精确、不能用 `*` | `["-bash"]` 等（测试 `a tools list made only of +name / -name entries edits the default selection`、`tools: ['codemode'] replaces the default set; ['+codemode'] adds codemode to it`；带 `*` 的修饰符报 `Invalid tools option`，测试 `+name / -name entries take exact names: a pattern among them is rejected`） |
| 混合普通名与 `+`/`-` | 抛 `Invalid tools option` | `["read","+biz"]` 报错（测试 `mixing +name entries with plain names is rejected`） |
| `excludeTools: string[]` | 白名单之后再剔除；支持 `*` 模式 | `["read","bash","biz"]` + 排除 `bash`（测试 `excludeTools applies after the allowlist`） |
| `customTools: ToolDefinition[]` | 与内置一起注册；仍受 `tools` 白名单过滤 | `tools:["read"]` 时 custom 不注册（测试 `customTools are added alongside built-ins and are filtered by the tools allowlist`） |
| 设置 `defaultTools` | 普通名替换默认四件套；纯 `+/-` 列表则是改动 | `["+codemode"]` 保留内置并加它（测试 `defaultTools resolves plain names as a replacement and +/- entries as modifiers`、`A04: the defaultTools setting replaces the built-in default only when tools is omitted`） |

测试 `a plain tools allowlist keeps direct-exposure MCP tools registered but inactive until an mcp__ entry names them` 配置的是 `exposure: "direct"`，不能证明默认配置；默认 `codemode` 映射为 `deferred` 的行为由测试 `a default-exposure MCP tool stays registered and callable under a plain allowlist but is not active` 固定。

```ts
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createAgentSession, DefaultResourceLoader, ModelRuntime, SessionManager, SettingsManager } from "@earendil-works/pi-coding-agent";
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import type { Api, Model } from "@earendil-works/pi-ai";

declare const model: Model<Api>;
declare const orderLookup: ToolDefinition;

// 服务端：一次性 agentDir、内存设置、关闭全部自动发现，显式接资源与模型。
const agentDir = mkdtempSync(join(tmpdir(), "pi-tool-selection-"));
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
  tools: ["read", "grep", "find", "ls", "order_lookup"],
  excludeTools: ["bash"],
  customTools: [orderLookup],
  sessionManager: SessionManager.inMemory(agentDir),
});
```

## 运行时切换

`setActiveToolsByName(names)` 替换整个 active set，只保留注册表里存在且非 `hidden` 的名字（MCP 工具还受 `tool_search` 可激活规则约束）；unknown 与 `hidden` 被忽略。测试 `exposure decides declaration and ctx.executeTool reachability; hidden cannot be activated` 确认：只传一个 `hidden` 名字会得到空 active 集（原来的其他工具也被替换掉）。显式激活 `codemode` / `deferred` 工具会把它声明给模型，这正是 exposure 表里"被显式激活时"的含义。改动在下一次请求生效。

```ts
import type { AgentSession } from "@earendil-works/pi-coding-agent";

declare const session: AgentSession;

session.setActiveToolsByName(["read", "order_lookup"]);
const declared = session.getActiveToolNames();
const callable = session.getCallableToolNames();
const registered = session.getAllTools();
```

## 关键规则

- **`parameters` 必须是 JS 对象**：`pi.registerTool` 只检查它不是 `null`、不是数组、`typeof` 为 object；数组或 `null` 会抛 `must define an object parameter schema`。它不检查 schema 的 `type`，`Type.String()` 也能注册（测试 `pi.registerTool accepts a non-object TypeBox schema because it only checks that parameters is an object`）；provider 是否接受取决于 provider 自己的 API。
- **名字按精确字符串匹配**：`tools` / `excludeTools` 支持 `*`，`+name` / `-name` 不支持；`setActiveToolsByName` 也是精确匹配，拼错就静默不激活。MCP 工具用 `mcp__<server>__<tool>`（以及 `list_mcp_resources` 等）命名，core 按前缀识别它们。
- **`exposure` 不是安全边界**：`hidden` 只让它不可达、不可声明，不阻止注册的代码存在于进程里；不要在工具里用 `exposure` 代替权限检查。
- **白名单在注册层生效**：名单外的工具不会进入注册表，所以 `ctx.executeTool()` 返回 `Tool X not found` 而不是权限错误。
- **`getAllTools()` 不等于激活集**：无 `tools` 白名单时 8 个内置定义都注册，默认只激活 4 个；白名单会连注册一起过滤。UI 选择器要用 `getActiveToolNames()` / `getCallableToolNames()`。
- **失败要显式标记**：只在 `content` 文本里写"失败"模型仍会当成成功；用 `isError: true` 或抛异常。
- **长任务检查 `signal`**：`abort()` 只会中止 agent 循环并把信号传进来，不会终止你的异步操作。
- **`details` 落进会话**：它随 `ToolResultMessage` 进入会话历史（持久会话会写盘），保持 JSON 可序列化并避免放密钥。

## 踩坑

| 症状 | 根因 | 解法 |
|---|---|---|
| `Type 'TypeBoxAgentTool<...>' is not assignable to type 'string'` | 把工具对象放进了 `tools` | `tools` 只放名字；对象走 `customTools` 或 `pi.registerTool` |
| `Module '"@earendil-works/pi-ai"' has no exported member 'Type'` | `Type` 不是 pi-ai 的公开导出 | 宿主代码 `import { Type } from "typebox"` |
| `Cannot find module 'typebox'` | 它是 pi 的传递依赖，不是 peer | 在自己的 `package.json` 声明 `typebox` |
| `params` 是 `unknown`、访问属性报错 | 上下文推导丢失（装进数组或变量） | 用 `defineTool({...})` 或显式 `ToolDefinition<typeof schema>` |
| `Type 'ToolDefinition<TObject<…>, …, any>' is not assignable to type 'ToolDefinition<TSchema, unknown, any>'`，并提到 `renderCall`（TS2322） | 工具类型被显式写成了 `ToolDefinition<P, D>`（如工厂函数的返回类型），放进了不带类型参数的 `ToolDefinition[]` | 容器写 `ToolDefinition<any, any, any>[]`；`AnyToolDefinition` 没有导出，自己写全三个参数 |
| 工具注册了却不出现在模型可选列表 | `exposure` 是 `codemode` / `deferred` / `hidden`，或 `defaultActive: false` | 用 `tools` 点名或 `setActiveToolsByName` 激活；`hidden` 永远不可见 |
| `ctx.executeTool()` 得到 `Tool helper not found` | helper 不在白名单，或 `exposure: "model-only"` / `"hidden"` | 把 helper 加入 `tools`；需要嵌套调用就用 `codemode` / `deferred` |
| `getActiveToolNames()` 里没有刚注册的工具 | 注册不等于激活；或名字拼错 | 查 `getAllTools()` 确认注册，再按精确名字激活 |
| `Property 'details' is missing`（TS2741） | `details` 是必填字段 | 返回 `details: {}`；不要把大对象只塞进 `content` |
| 工具失败但模型继续当成成功 | 只在 `content` 里写了错误文本 | 返回 `isError: true` 或抛异常 |
| 中止后工具还在跑 | `execute` 没检查 `signal` | 每个 await 点前检查 `signal?.aborted`，把 signal 传给下层请求 |
| 本以为路径被 cwd 限制，结果读到了 `../` | 文件工具接受绝对路径与 `..`；`cwd` 只影响相对路径 | 用扩展拦截或进程隔离，见 [D06](../scenarios/D06-protected-paths.md) |
| `Invalid tools option: tool names cannot be mixed with +name or -name entries` | 混用了普通名与修饰符 | 二选一：全名单，或全 `+/-` |

## 相关

- 决定开哪些工具：[A04](../scenarios/A04-tool-whitelist.md) ｜ 写业务工具：[D01](../scenarios/D01-custom-tool.md)
- 运行时增减与仅供嵌套：[D02](../scenarios/D02-dynamic-tools.md) ｜ 拦截 / 改写调用：[E01](../scenarios/E01-tool-intercept.md)
- 路径限制：[D06](../scenarios/D06-protected-paths.md) ｜ 进程隔离：[I04](../scenarios/I04-sandbox.md)
- 扩展 API 全表：[07](07-extensions-api.md) ｜ 模型运行时：[05](05-model-runtime.md)
- 工具选择的测试在 `06-tool-selection.test.ts`，例如测试 `without an option the four built-in tools and extension tools are active`；各条工具行为的测试在 `02-tools.test.ts`，例如测试 `a tool_call handler can block a call and can rewrite arguments in place`