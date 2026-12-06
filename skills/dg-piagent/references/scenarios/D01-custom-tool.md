# D01 · 写业务工具

> 适用 1.8.0 ｜ 何时读：要把一个业务能力做成模型可调用的工具，或自定义工具没被注册、参数不对、错误没传回模型 ｜ 核对来源：`dist/core/extensions/types.d.ts`（`ToolDefinition`）、`dist/core/sdk.d.ts`（`customTools`）、`dist/core/tools/index.d.ts`、`docs/extensions.md`（Custom Tools）、`examples/sdk/05-tools.ts`、`validation/src/02-tools.test.ts`、`validation/src/13-scenario-d.test.ts`、`validation/src/28-tools-edge-cases.test.ts`

## 目标与常见误区

最容易带错的三件事：以为工具定义里的 `Type.Refine()` 会在执行前校验；以为 `throw` 和 `return { isError: true }` 对模型不一样；以为把工具对象塞进 `tools` 数组就能注册。1.x 里 `tools` 只接受**工具名字符串**，工具对象走 `customTools` 或 `pi.registerTool`；参数校验由 `@earendil-works/pi-schema` 按 JSON Schema 执行，TypeBox 里超出 JSON Schema 的能力不生效。

这篇讲一个业务工具从定义、注册到把错误和进度交还给模型的最小完整路径。工具类型的逐字段全表在 [sdk_doc/06](../sdk_doc/06-tools.md)。

## 定义

```ts
import { defineTool } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

export const lookupOrder = defineTool({
  name: "lookup_order",
  label: "Lookup order",
  description: "Look up one order by id and return its current status.",
  promptSnippet: "Look up an order by id",
  promptGuidelines: ["Use lookup_order when the user asks about an order's status."],
  parameters: Type.Object({
    orderId: Type.String({ description: "Order id, for example ORD-1042" }),
    includeItems: Type.Optional(Type.Boolean({ description: "Include line items" })),
    detail: Type.Optional(Type.Union([Type.Literal("summary"), Type.Literal("full")])),
  }),
  execute: async (toolCallId, params, signal, onUpdate) => {
    onUpdate?.({ content: [{ type: "text", text: `looking up ${params.orderId}` }], details: { stage: "lookup" as const } });
    const order = await fetchOrder(params.orderId, signal);
    if (!order) {
      return { content: [{ type: "text", text: `No order ${params.orderId}` }], details: { stage: "missing" as const }, isError: true };
    }
    const text = params.detail === "full" || params.includeItems ? JSON.stringify(order, null, 2) : `${order.id}: ${order.status}`;
    return { content: [{ type: "text", text }], details: { stage: "found" as const, orderId: order.id } };
  },
});

declare function fetchOrder(id: string, signal: AbortSignal | undefined): Promise<{ id: string; status: string } | undefined>;
```

`execute` 的参数按位置是 `(toolCallId, params, signal, onUpdate, ctx)`（测试 `execute receives toolCallId, params, signal, onUpdate and ctx in that order`、`execute() receives toolCallId, typed params, an AbortSignal, onUpdate, and the extension tool context`）。`params` 由 `parameters` 推断；`ctx.cwd` 是当前会话目录，`ctx` 还提供 `executeTool()` 来嵌套调用别的工具。`signal` 在运行被中止时触发（测试 `abort() reaches a running tool through execute's signal`），长任务应检查 `signal?.aborted` 或把它传给 `fetch`。

`defineTool()` 不是为了注册，而是为了**保住参数推断**：先把定义赋给变量、再放进 `customTools` 数组时，没有它 `params` 会退化成 `unknown` 或 `any`。直接内联在 `pi.registerTool({...})` 里则不需要。

## 注册

两种入口，按生命周期选：

| 方式 | 适合 | 激活规则 |
|---|---|---|
| `createAgentSession({ customTools: [tool] })` | 静态业务工具，随宿主代码走 | 不传 `tools`/`noTools` 时自动激活；传了名字白名单就必须把工具名写进去（测试 `customTools is active without a tools option and absent from a plain allowlist that omits it`） |
| `pi.registerTool(tool)` | 扩展里注册，或 `session_start` 时按配置动态注册 | 注册即激活（`direct` / `model-only`），除非 `defaultActive: false` 或用了其他 exposure |

```ts
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createAgentSession, DefaultResourceLoader, ModelRuntime, SessionManager, SettingsManager } from "@earendil-works/pi-coding-agent";
import type { Api, Model } from "@earendil-works/pi-ai";
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";

declare const model: Model<Api>;
declare const lookupOrder: ToolDefinition;

// 服务端：每个会话一套一次性目录、内存设置，并关闭全部自动发现。
const agentDir = mkdtempSync(join(tmpdir(), "pi-business-tool-"));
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
  customTools: [lookupOrder],
  tools: ["lookup_order"],
  sessionManager: SessionManager.inMemory(agentDir),
});
```

扩展里则是 `pi.registerTool(lookupOrder)`。扩展工具会覆盖同名内置工具（跨扩展同名则先加载者胜，见 [D02](D02-dynamic-tools.md)），覆盖执行实现与渲染是分开的，但**不要**用一个语义不同的实现顶替 `read` / `bash` 这类名字：模型会按内置语义发起调用。

SDK 不校验工具名：空格、中文、`/` 都能注册并原样进入 provider 的工具声明（测试 `the SDK accepts tool names with spaces, Chinese characters and slashes and declares them unchanged`）。跨 provider 的产品统一用 ASCII 字母、数字、`_`、`-`，并控制在 64 字符内；真实 provider 可能在自己的 API 层拒绝，而不是在 `registerTool()` 报错。

## 返回值与失败

| 字段 | 是否必需 | 去向 | 说明 |
|---|---|---|---|
| `content` | 是 | 模型 | `(TextContent \| ImageContent)[]`，不是字符串 |
| `details` | 是 | UI / 日志 / 调用方 | 每个返回和每条 `onUpdate` 都要有，类型保持一致；没有内容时写 `details: {}` 或 `undefined` |
| `isError` | 否 | 模型 | `true` 时按错误结果交给模型，但 `details` 与 `structuredContent` 保留 |
| `structuredContent` | 否 | 程序调用方（如 codemode） | 声明了 `outputSchema` 才使用；模型仍只见 `content` |
| `terminate` | 否 | 运行控制 | 整批工具结果都为 `true` 时才跳过后续模型调用 |

```ts
import type { AgentToolResult } from "@earendil-works/pi-coding-agent";

const failed: AgentToolResult<{ reason: string }> = {
  content: [{ type: "text", text: "upstream unavailable" }],
  details: { reason: "timeout" },
  isError: true,
};

const ok: AgentToolResult<{ reason: string }> = {
  content: [{ type: "text", text: "done" }],
  details: { reason: "none" },
};

export { failed, ok };
```

`throw` 也会变成一条 `isError: true` 的工具结果，消息进入模型上下文（测试 `a tool reports failure with isError: true or by throwing; both reach the model as an error result`）。区别只是：返回 `isError` 时你能控制展示文本并保留 `details`；`throw` 的错误消息由框架包装。**不要**只在 `content` 里写 "failed" 而不设 `isError`，模型会把它当作成功结果继续。

## 参数 schema

参数在 `execute` 之前由 pi-schema 校验并做宽松转换：数字字符串变数字、单值变单元素数组、可选字段的 `null` 被丢掉（测试 `tool arguments are validated as JSON Schema with coercion, not by TypeBox's own validator`、`tool arguments are coerced before execute and optional fields stay undefined`、`tool arguments coerce a single value to an array and drop null optional fields`）。**必填字段不拒绝 `null`**：宽松转换会把必填 `string` 的 `null` 变成字面量 `"null"`、`number` 变 `0`、`boolean` 变 `false`，`execute` 照常运行（测试 `null values for required parameters are coerced to 'null', 0 and false instead of failing validation`）。`required` 只保证"字段存在"；需要拒绝无值输入时在 `execute` 里显式检查 `params.x == null`（以及业务上的空串 / 零值），不要依赖 schema。缺必填字段时 `execute` 不运行，模型收到形如：

```text
Validation failed for tool "strict":
  - query: missing
```

TypeBox 只作为 JSON Schema 的构造器使用。以下能力**不作用于工具参数**（据 `docs/extensions.md`，本 skill 未实测）：`Type.Refine()` 的谓词不跑、`Type.BigInt()` / `Type.Undefined()` / `Type.Void()` 拒绝所有值、Codec 不解码、`Format.Set()` 注册的格式不检查。约束要么写成 JSON Schema 能表达的形状，要么在 `execute` 里自己检查。

```ts
// 反例：Refine 不会在工具参数校验时执行，非法值会直接到达 execute
import { Type } from "typebox";

const positive = Type.Refine(Type.Number(), (value) => (value as number) > 0, () => "must be positive");
export const schema = Type.Object({ amount: positive });
```

`prepareArguments(args)` 在校验前运行，用于兼容恢复的旧会话里的旧参数形状，不是给新调用做变换的地方；保持 `parameters` 严格。`pi.registerTool` 对 `parameters` 的检查只到 JS 对象这一层：`null`、数组和非对象值被拒绝，但 `Type.String()` 这类非 object schema 也能注册（测试 `pi.registerTool accepts a non-object TypeBox schema because it only checks that parameters is an object`）；provider 是否接受取决于它自己的 API。

## 耗时工具

- 进度用 `onUpdate` 推 `AgentToolResult`，订阅侧会收到 `tool_execution_update`，事件里的 `partialResult` 就是这条部分结果（测试 `onUpdate emits tool_execution_update events and the final details reach the transcript`）。`execute` 返回后的 `onUpdate` 调用被忽略（测试 `an onUpdate call made after execute returns emits no tool_execution_update`）。
- 默认同一 assistant 消息里的多个工具**并行**执行（`docs/extensions.md`）。工具要写文件时用 `withFileMutationQueue()` 把读改写窗口串行到同一个目标文件，否则两个工具可能基于同一份旧内容各写一次，后写覆盖先写。
- 工具必须独占可变内存状态时设 `executionMode: "sequential"`，代价是同一批调用不能并发。

```ts
import { withFileMutationQueue } from "@earendil-works/pi-coding-agent";
import { defineTool } from "@earendil-works/pi-coding-agent";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { Type } from "typebox";

export const appendNote = defineTool({
  name: "append_note",
  label: "Append note",
  description: "Append one line to a note file.",
  parameters: Type.Object({ path: Type.String(), note: Type.String() }),
  execute: async (_toolCallId, params, _signal, _onUpdate, ctx) => {
    const absolutePath = resolve(ctx.cwd, params.path);
    return withFileMutationQueue(absolutePath, async () => {
      await mkdir(dirname(absolutePath), { recursive: true });
      const current = await readFile(absolutePath, "utf8").catch(() => "");
      await writeFile(absolutePath, `${current}${params.note}\n`, "utf8");
      return { content: [{ type: "text", text: `appended to ${params.path}` }], details: {} };
    });
  },
});
```

## 关键规则

- **模型看到的是工具声明，不是提示词里的列表**。`description` 属于发给模型的工具声明；`promptSnippet` 决定它是否出现在默认提示词的 `<tools>` 节，没写就不出现；`promptGuidelines` 平铺进 `<rules>`，每条必须写明工具名（`docs/extensions.md`）。
- **`execute` 里不要做无界等待**。`tool_call` 处理器和 `execute` 都被运行等待，一个不返回的工具会让整轮卡住；外部调用都接 `signal`，并设自己的超时。
- **`details` 是必填字段，不是可选装饰**。类型定义要求每次返回都有它；返回值和 `onUpdate` 共用同一个 `TDetails`，形状差得太远时部分结果会编译不过——显式声明 `details` 的形状比让推断出宽联合更稳。
- **工具结果的内容是数组**。写 `content: "done"` 编译不过；图片要 `{ type: "image", data, mimeType }`。
- **覆盖内置工具名是替换**。`name: "read"` 会替换这个会话里的 `read`（以及加载同一扩展的其他会话）；只包装某个能力时用新名字更安全。

## 踩坑

| 症状 | 根因 | 解法 |
|---|---|---|
| `TS2305: Module '"@earendil-works/pi-ai"' has no exported member 'Type'` | 宿主代码从 pi-ai 主入口导入 `Type`；只有扩展加载器的模块视图才补这个导出 | 从 `typebox` 导入 |
| 工具定义单独赋值后 `params` 是 `unknown`，属性访问报 `TS2339` | 对象字面量没有上下文类型，参数被推断成 `any`/`unknown` | 用 `defineTool({...})` 包一层 |
| 报 TS2322：`ToolDefinition<TObject<…>, …>` 赋不给 `ToolDefinition<TSchema, unknown, any>`，错误提到 `renderCall` | 工厂函数把返回类型写成了 `ToolDefinition<P, D>`，再放进不带类型参数的 `ToolDefinition[]` | 容器写 `ToolDefinition<any, any, any>[]`，原因见 [sdk_doc/06](../sdk_doc/06-tools.md) |
| 白名单里写了工具名，模型仍收不到工具 | `tools` 是白名单，不是追加；或工具根本没注册 | 不传 `tools`，或列出全部要用的名字；用 `session.getActiveToolNames()` 核对 |
| `isError` 没设，模型把失败当成功继续编 | 失败只写在 `content` 文本里 | 返回 `{ ..., isError: true }` 或 `throw` |
| `Type.Refine` 的约束没生效，脏数据进了 `execute` | 校验器是 pi-schema，只按 JSON Schema 工作 | 在 `execute` 里补检查，或用 JSON Schema 表达约束 |
| 必填字段收到 `null`，工具把 `"null"` / `0` / `false` 当成真实值 | 宽松转换对必填字段也生效；`required` 只检查字段存在 | 在 `execute` 里显式拒绝 `null` / 空串 / 零值，schema 只能表达类型 |
| 工具名带空格、中文或 `/`，本地能注册，接真实 provider 时请求失败 | SDK 不校验名字，名字原样进入工具声明 | 统一用 ASCII 字母、数字、`_`、`-`，并控制在 64 字符内 |
| 缺参数时报 `Validation failed ... - query: missing`，工具没执行 | 必填字段缺失，pi-schema 在校验阶段拒绝 | 修 schema 或让模型补参数；这不是工具内部错误 |
| 进度更新没有到达前端 | `onUpdate` 在 `execute` 返回后调用，或只更新了 `content` 没有 `details` | 在返回前调用，并给部分结果带 `details` |
| 两个工具改同一文件，改动丢失 | 工具调用默认并行，各自基于旧内容读改写 | 用 `withFileMutationQueue(absolutePath, ...)` 包住整个读改写窗口 |

## 相关

- 工具类型与字段全表：[sdk_doc/06](../sdk_doc/06-tools.md) ｜ 扩展工厂与 `pi.registerTool`：[E02](E02-extension-basics.md)
- 运行时增减工具、exposure：[D02](D02-dynamic-tools.md) ｜ 拦截与改写调用：[E01](E01-tool-intercept.md)
- 危险工具的人工审批：[D04](D04-confirm-destructive.md) ｜ 文件路径限制：[D06](D06-protected-paths.md)
- 用 faux provider 离线测试工具：[H03](H03-faux-provider.md)