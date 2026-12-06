# E01 · 拦截 / 改写工具调用，脱敏工具结果

> 适用 1.8.0 ｜ 何时读：要在工具执行前做权限判断、改参数，或要在结果进入模型上下文之前脱敏 ｜ 核对来源：`docs/extensions.md` 的 Tool Events 一节、`dist/core/extensions/types.d.ts`（`ToolCallEvent` / `ToolResultEvent` / 两个 Result 接口）、`dist/core/extensions/runner.js`、`examples/extensions/permission-gate.ts`、`examples/extensions/protected-paths.ts`、`validation/src/02-tools.test.ts`、`validation/src/14-scenario-e.test.ts`、`validation/src/28-tools-edge-cases.test.ts`、`validation/src/34-tool-result-redaction.test.ts`、`dist/core/tools/bash.js`（`fullOutputPath` 的来源）

## 目录

- [目标与常见误区](#目标与常见误区)
- [钩子的位置](#钩子的位置)
- [模式一：审计 + 策略拦截](#模式一审计--策略拦截)
- [模式二：脱敏工具结果](#模式二脱敏工具结果)
- [嵌套调用](#嵌套调用)
- [反例：在订阅通道拦截](#反例在订阅通道拦截)
- [终端渲染器不是拦截器](#终端渲染器不是拦截器)
- [关键规则](#关键规则)
- [踩坑](#踩坑)
- [相关](#相关)

## 目标与常见误区

工具拦截只有一条路：写在扩展工厂的 `pi.on("tool_call", ...)` / `pi.on("tool_result", ...)` 里。宿主侧 `session.subscribe` 收不到这两个事件，把它写成订阅监听器时类型会报 TS2367；绕过类型检查后，分支永远不命中，也没有日志。

另一个常见错误是以为工具结果的渲染器（`renderResult`）就是模型看到的内容。渲染器只影响终端界面；要改模型看到的工具输出，必须改 `tool_result` 返回的 `content`。

## 钩子的位置

一次会执行的工具调用按固定顺序经过这些点（据 `docs/extensions.md`）：

```text
tool_execution_start
tool_call           ← 可拦截、可原地改参数
execute()
tool_execution_update …（工具调用 onUpdate 时）
tool_result         ← 可替换 content / details / isError / usage
tool_execution_end
message_start(toolResult) / message_end(toolResult)   ← 此时才写入会话
```

没执行到的调用也会发 `tool_execution_end`（带错误结果），所以"统计所有工具调用"要挂 `tool_execution_end`，不要只挂 `tool_result`。未知工具名或参数校验失败会跳过 `tool_call`；被拦截或被中止的调用跳过 `execute` 和 `tool_result`（据 `docs/extensions.md`）。嵌套调用（工具里的 `ctx.executeTool`）走同一套钩子，事件带 `parentToolCallId`。

## 模式一：审计 + 策略拦截

```ts
import { isToolCallEventType, type ExtensionAPI } from "@earendil-works/pi-coding-agent";

export default function (pi: ExtensionAPI): void {
  pi.on("tool_call", (event) => {
    console.log(`[audit] call ${event.toolName} id=${event.toolCallId} input=${JSON.stringify(event.input)}`);

    if (isToolCallEventType("bash", event) && /\brm\s+-rf\b/.test(event.input.command)) {
      return { block: true, reason: "rm -rf is not allowed by policy" };
    }
    if (isToolCallEventType("write", event) && event.input.path.startsWith("/etc/")) {
      return { block: true, reason: "writes outside the workspace are not allowed" };
    }
    return undefined;
  });

  pi.on("tool_result", (event) => {
    console.log(`[audit] result ${event.toolName} id=${event.toolCallId} isError=${event.isError}`);
  });
}
```

`ToolCallEvent` 是联合类型：内置工具各有一个 `input` 类型，自定义工具落到 `CustomToolCallEvent`，其 `input` 是 `Record<string, unknown>`。用 `isToolCallEventType(name, event)` 收窄内置工具；自定义工具需要显式传输入类型：

```ts
import { isToolCallEventType, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

type DeployInput = { environment: string; dryRun?: boolean };

export default function (pi: ExtensionAPI): void {
  pi.on("tool_call", (event) => {
    if (!isToolCallEventType<"deploy", DeployInput>("deploy", event)) return undefined;
    if (event.input.environment === "production") {
      // 原地改。返回值只认 block / reason / terminate，返回新 input 不会被采用。
      event.input.dryRun = true;
    }
    return undefined;
  });
}

// 工具的 schema 仍要用 TypeBox 定义；钩子里的类型不会替它校验。
export const deployParameters = Type.Object({
  environment: Type.String(),
  dryRun: Type.Optional(Type.Boolean()),
});
```

拦截的返回值语义：

| 返回 | 效果 | 依据 |
|---|---|---|
| `{ block: true, reason }` | 工具不执行，模型收到一条 `isError` 的结果，内容含 `reason` | 测试 `E01 tool_call runs before execution, tool_result after, and subscribers see the final message` |
| `{ block: true, terminate: true }` | 除拦截外，当本批所有最终结果都带 `terminate` 时，本轮在工具批次后结束，不再请求模型 | 测试 `E01 a blocked tool_call with terminate: true ends the batch without another model call`；`docs/extensions.md` |
| `throw` | 等同于拦截：异常消息进入模型上下文，工具不执行 | 测试 `a tool_call handler that throws blocks the call and its message reaches the model` |
| 原地改 `event.input` | 生效，且不再做 schema 校验；之后的 `tool_call` 处理器看到改动 | 测试 `a tool_call handler can block a call and can rewrite arguments in place` |

`tool_call` 抛异常是 fail-closed。异常不会进入 `bindExtensions` 的 `onError`，而是直接成为该工具的错误结果（测试 `a throwing tool_call handler fails the tool with its message without reaching bindExtensions onError`）；只有普通 `emit()` 事件（含 `tool_result`）的处理器异常会被 `onError` 捕获。如果你想"策略检查出错时放行"，在处理器里自己 `try/catch` 并返回 `undefined`；如果想让服务在策略不可用时停止调用，保持抛出。

## 模式二：脱敏工具结果

```ts
import { rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, resolve } from "node:path";
import type { ImageContent, TextContent } from "@earendil-works/pi-ai";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { ExtensionAPI, ToolResultEvent, ToolResultEventResult } from "@earendil-works/pi-coding-agent";

type ContentBlock = ToolResultEvent["content"][number];

/** 常见密钥的形态。这是起点，不是通用脱敏：按你的部署里真实出现的格式增删，并用真实格式的样本写测试。 */
const SECRET =
  /\b(?:sk-[A-Za-z0-9_-]{8,}|gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|xox[baprs]-[A-Za-z0-9-]{10,}|AKIA[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{30,})/g;
const FULL_OUTPUT_LINE = /Full output: [^\]\n]+/g;
/** 只有这两个工具的 `details.fullOutputPath` 指向 shell 工具写的完整输出文件。 */
const SHELL_TOOLS = new Set(["bash", "powershell"]);
/** shell 工具的完整输出文件叫 `<tmpdir>/pi-bash-<16 位十六进制>.log`（或 pi-powershell-…）。工具名可以被扩展占用，
 *  所以删除还要认路径：别的路径只从 details 里拿掉，不动文件。 */
const SHELL_OUTPUT_FILE = /^pi-(?:bash|powershell)-[0-9a-f]{16}\.log$/;
const OMITTED = "[omitted]";
const CIRCULAR = "[circular]";
const REJECTED = "Tool result rejected by the redaction handler: unexpected shape.";

/** 只认得字符串；图片块的 data 也按文本脱敏。 */
function redactText(text: string): string {
  return text.replace(SECRET, "[redacted]").replace(FULL_OUTPUT_LINE, "Full output: [withheld]");
}

function isPlain(prototype: object | null): boolean {
  return prototype === Object.prototype || prototype === null;
}

/** `Object.entries` 列出来的 __proto__ 是自有属性（JSON.parse 会产生这种键）；用赋值会改掉副本的原型。 */
function define(target: Record<string, unknown>, key: string, value: unknown): void {
  Object.defineProperty(target, key, { value, enumerable: true, writable: true, configurable: true });
}

/** 脱敏，并复制成一个只含普通数据的值：字符串脱敏；数组、普通对象逐项复制；BigInt 变十进制字符串；函数与
 *  Symbol 变 "[omitted]"；循环引用变 "[circular]"；Map 变普通对象，Set 变数组；二进制数据变 "[omitted]"；Date 变
 *  等时刻的新 Date。对象只保留自有的可枚举字符串键，属性名同样脱敏。每个值只读一次，读到的就是副本里的数据：
 *  取值器、Proxy、toJSON 读第二次可以给出别的值，所以原对象永远不放行，往下走的一定是这里复制出来的副本。 */
function redactDeep<T>(value: T, copies: Map<object, unknown>): T {
  if (typeof value === "string") return redactText(value) as T;
  if (value === null || value === undefined || typeof value === "number" || typeof value === "boolean") return value;
  if (typeof value === "bigint") return value.toString() as T;
  if (typeof value === "function" || typeof value === "symbol") return OMITTED as T;
  // JSON.stringify(new String(x)) 写出的是 x；按字段复制会把它拆成单个字符，密钥就从缝里漏出去。
  if (value instanceof String || value instanceof Number || value instanceof Boolean) return redactDeep(value.valueOf(), copies) as T;
  const source = value as object;
  if (copies.has(source)) return CIRCULAR as T;
  if (value instanceof Date) {
    // Date 落盘是它的 toJSON 给出的时间串。子类可以覆盖 toISOString，自带 toJSON 的 Date 落盘出来的不是时间，
    // 所以不原样放行；副本是只有时刻的普通 Date。
    const copy = new Date(Date.prototype.getTime.call(value));
    copies.set(source, copy);
    return copy as T;
  }
  if (value instanceof ArrayBuffer || value instanceof SharedArrayBuffer || ArrayBuffer.isView(value)) return OMITTED as T;
  if (value instanceof Map) {
    const entries: Record<string, unknown> = {};
    copies.set(source, entries);
    for (const [key, item] of value) define(entries, redactText(String(key)), redactDeep(item, copies));
    return entries as T;
  }
  if (value instanceof Set) {
    const items: unknown[] = [];
    copies.set(source, items);
    for (const item of value) items.push(redactDeep(item, copies));
    return items as T;
  }
  if (Array.isArray(value)) {
    const items: unknown[] = [];
    copies.set(source, items);
    for (const item of value) items.push(redactDeep(item, copies));
    return items as T;
  }
  const copy: Record<string, unknown> = {};
  copies.set(source, copy);
  for (const [key, item] of Object.entries(value)) define(copy, redactText(key), redactDeep(item, copies));
  return copy as T;
}

/** 整理 content：文本块脱敏；图片块只留下 mimeType 与 data，data 里的密钥同样脱敏；其它形状不猜。每个字段只读
 *  一次。任何一处读不出来或形状不对都抛出，由 redact() 转成一条错误结果。 */
function redactContent(content: unknown): ContentBlock[] {
  if (!Array.isArray(content)) throw new Error("content is not an array");
  const blocks: ContentBlock[] = [];
  for (const item of content) {
    if (item === null || typeof item !== "object") throw new Error("content block is not an object");
    const { type } = item as { type?: unknown };
    if (type === "text") {
      const { text } = item as { text?: unknown };
      if (typeof text !== "string") throw new Error("text block without string text");
      const block: TextContent = { type: "text", text: redactText(text) };
      blocks.push(block);
      continue;
    }
    if (type === "image") {
      const { mimeType, data } = item as { mimeType?: unknown; data?: unknown };
      if (typeof mimeType !== "string" || typeof data !== "string") throw new Error("image block without string mimeType and data");
      const block: ImageContent = { type: "image", mimeType, data: redactText(data) };
      blocks.push(block);
      continue;
    }
    throw new Error(`unknown content block type: ${String(type)}`);
  }
  return blocks;
}

/** 工具有用量、而这里给不出它的副本时顶上去的空用量，每次一份新的：补丁里省略 usage，agent loop 会退回工具的原对象。 */
function emptyUsage(): NonNullable<ToolResultEventResult["usage"]> {
  return { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };
}

/** 事件对象上的 content、details、structuredContent、usage 是属性，排在前面的事实上可以给它们换上取值器：第一次读给安全值，
 *  第二次读给密钥。所以每个字段只读一次，读到的存下来再用。读的时候抛异常的记成 UNREADABLE，与读不了的值同样处理。 */
const UNREADABLE = Symbol("unreadable");

function readField<T>(read: () => T): T | typeof UNREADABLE {
  try {
    return read();
  } catch {
    return UNREADABLE;
  }
}

type Field = "content" | "details" | "structuredContent" | "usage" | "isError";

/** 把 `event` 上的字段换成 `value` 的普通属性，值是 undefined 时也留下一个普通属性：删掉它，原型上的取值器就露出来。
 *  返回是否换成：不可重定义的属性换不掉。 */
function settle(event: ToolResultEvent, field: Field, value: unknown): boolean {
  try {
    Object.defineProperty(event, field, { value, writable: true, enumerable: true, configurable: true });
    return true;
  } catch {
    return false;
  }
}

/** 排在前面的处理器可以给事件换一个原型，在原型上放取值器：字段的自有属性一旦不在了，读到的就是它们。原型先换回
 *  `Object.prototype`；换不动的事件（被冻结的）保持原样。 */
function detach(event: ToolResultEvent): void {
  try {
    Object.setPrototypeOf(event, Object.prototype);
  } catch {
    // A frozen event keeps its prototype.
  }
}

/** content 的形状不认识，或者读它的时候抛了错：不猜，整条结果换成固定的错误内容。抛异常会让 runner 丢弃整个返回值，
 *  排在后面的密钥块就原样放行了。`usage` 是这条失败路径上给工具用量的值：工具有用量而这里给不出副本时是空用量。 */
function rejected(event: ToolResultEvent, usage: ToolResultEventResult["usage"]): ToolResultEventResult {
  const content: ToolResultEvent["content"] = [{ type: "text", text: REJECTED }];
  // runner 把返回值逐个写回事件对象；写回时撞上没有 setter 的取值器，这个返回值就被整个丢掉，所以先换成普通属性。
  settle(event, "content", content);
  settle(event, "details", {});
  settle(event, "structuredContent", undefined);
  settle(event, "usage", usage);
  settle(event, "isError", true);
  return { content, isError: true, details: {}, ...(usage === undefined ? {} : { usage }) };
}

function redact(event: ToolResultEvent): ToolResultEventResult {
  detach(event);
  let rawUsage: unknown = UNREADABLE; // 读过之后是读到的值；没读过就是 UNREADABLE
  let usageRead = false;
  try {
    const content = redactContent(event.content);

    // details、structuredContent 与 usage 来自工具，类型不受约束（自定义工具的 details 是 unknown）。读它们的时候抛异常，
    // 整个返回值会被丢弃，连 content 的改动也不生效，明文就进了模型上下文；所以读不了的那部分换成空值。
    const rawDetails = readField(() => event.details);
    const rawStructured = readField(() => event.structuredContent);
    rawUsage = readField(() => event.usage);
    usageRead = true;
    let details: unknown;
    let structured: ToolResultEventResult["structuredContent"];
    let usage: ToolResultEventResult["usage"];
    // 一处读不了，三处一起换成空值：不返回不完整的补丁。工具本来有用量时补一个空用量；省略的话，agent loop 会退回
    // 工具的原对象，读不出来的那份就原样进了消息。
    const reset = () => {
      details = rawDetails === undefined ? undefined : {};
      structured = undefined;
      usage = rawUsage === undefined ? undefined : emptyUsage();
    };
    try {
      if (rawDetails !== undefined && rawDetails !== UNREADABLE) details = redactDeep(rawDetails, new Map());
      if (rawStructured !== undefined && rawStructured !== UNREADABLE) structured = redactDeep(rawStructured, new Map()) as ToolResultEventResult["structuredContent"];
      if (rawUsage !== undefined && rawUsage !== UNREADABLE) usage = redactDeep(rawUsage, new Map()) as ToolResultEventResult["usage"];
    } catch {
      reset();
    }
    if (rawDetails === UNREADABLE || rawStructured === UNREADABLE || rawUsage === UNREADABLE) reset();
    // 兜底：副本必须能落盘。SessionManager 用 JSON.stringify 写条目，写不进去时整条 toolResult 会悄悄消失。
    try {
      JSON.stringify(details);
      JSON.stringify(structured);
      JSON.stringify(usage);
    } catch {
      reset();
    }
    if (SHELL_TOOLS.has(event.toolName)) {
      // fullOutputPath 指向工具写在主机上的完整输出文件，模型只要 read 它就能取回明文。只有路径确实是 shell 工具
      // 输出文件的命名时才删；别的路径只从模型可见的 details 里拿掉。占用 bash 这个名字的扩展工具放进来的路径
      // 也走同一条规则：符合命名的文件会被删掉，不符合的只拿掉路径。
      if (isRecord(details)) {
        const { fullOutputPath: path } = details;
        // 值不是字符串（冒充 bash 的工具放一个数组进来）也删掉这个字段：details 里别处出现的 shell 输出文件名照样藏起来。
        if (path !== undefined) {
          if (typeof path === "string" && isShellOutputFile(path)) {
            try {
              rmSync(path, { force: true });
            } catch {
              // 删除失败也不能让其它改动一起被丢弃；路径仍从模型可见的 details 里移除。
            }
          }
          delete details.fullOutputPath;
          // 别的字段里再出现这个路径（或符合 shell 输出命名的文件名）也一样藏起来。
          details = withholdPaths(details, typeof path === "string" ? path : "");
        }
      }
      // 内置 shell 工具把同一个路径也放进 structuredContent（codemode 调用方读的就是它），截断失败时还有一个
      // full_output_error；两者都只给宿主看，从副本里拿掉。
      if (isRecord(structured)) {
        delete structured.full_output_path;
        delete structured.full_output_error;
      }
    }
    // 事件对象由这一轮的 tool_result 处理器共用，runner 派发完还要从它上面读一次结果。读完就把字段换成副本的普通属性：
    // 取值器给不出第二个值，runner 写回下面的返回值时也不会撞上没有 setter 的取值器。换成不可重定义的取值器时换不掉，
    // 之后看它在哪个字段上：在 content 上，runner 第一次写回就抛 TypeError，整个返回值被丢掉，原结果原样进模型；
    // 在别的字段上，runner 最后从事件上读到的是取值器的下一次回答。
    settle(event, "content", content);
    settle(event, "details", details);
    settle(event, "structuredContent", structured);
    settle(event, "usage", usage);
    // 副本永远顶替原值。换了 content 却不返回 structuredContent，runner 会把它丢掉：所以它有值时要跟着一起返回，
    // 而读不了的 structuredContent 正是靠"带上 content、不带它"来丢掉的。usage 同理：工具的用量对象也是工具
    // 给的，读第二次可以给出别的东西，所以一样换成副本。
    return {
      content,
      ...(details === undefined ? {} : { details }),
      ...(structured === undefined ? {} : { structuredContent: structured }),
      ...(usage === undefined ? {} : { usage }),
    };
  } catch {
    // content 的形状不认识，或者读它的时候抛了错：不猜，整条结果换成固定的错误内容。工具原有的用量对象不能跟着
    // 回去（runner 在这条路径上直接读事件上的 usage），换成空用量；usage 还没读过时先读一次，看工具有没有用量。
    if (!usageRead) rawUsage = readField(() => event.usage);
    return rejected(event, rawUsage === undefined ? undefined : emptyUsage());
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value) && isPlain(Object.getPrototypeOf(value));
}

/** 把副本里指向完整输出文件的字符串换成占位：等于或包含那个路径的，以及文件名符合 shell 输出命名的。数组的元素、
 *  对象的值与属性名都走一遍。只走副本，副本里只有普通数据。 */
function withholdPaths(value: unknown, path: string): unknown {
  if (typeof value === "string") return hidesPath(value, path) ? "[withheld]" : value;
  if (Array.isArray(value)) return value.map((item) => withholdPaths(item, path));
  if (isRecord(value)) {
    const copy: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value)) define(copy, hidesPath(key, path) ? "[withheld]" : key, withholdPaths(item, path));
    return copy;
  }
  return value;
}

/** `path` 为空串时只按文件名认：文本里出现符合 shell 输出命名的文件名就藏起来。 */
function hidesPath(text: string, path: string): boolean {
  return (path !== "" && text.includes(path)) || SHELL_OUTPUT_FILE.test(basename(text));
}

function isShellOutputFile(path: string): boolean {
  const absolute = resolve(path);
  return dirname(absolute) === resolve(tmpdir()) && SHELL_OUTPUT_FILE.test(basename(absolute));
}

/** 嵌套调用的参数和错误文本记在父结果的 nestedCalls 上，tool_result 事件里没有这个字段。它在 message_start 之前挂到
 *  消息上，而扩展处理器先于订阅者收到事件，所以在这里原地换成脱敏后的副本：订阅 message_start 的宿主代码也拿不到明文。
 *  记录只读一次，读到的才是写回的依据：读不了的那部分不能留，整条记录去掉。 */
function redactNestedCalls(message: AgentMessage): void {
  if (message.role !== "toolResult") return;
  try {
    const record = message.nestedCalls;
    if (record === undefined) return;
    message.nestedCalls = redactDeep(record, new Map());
  } catch {
    try {
      // 宁可少一条嵌套调用的用量记录。
      message.nestedCalls = undefined;
    } catch {
      // 消息被别的扩展冻结或定义成了只读：写不进去，只能让它原样留下。
    }
  }
}

export default function (pi: ExtensionAPI): void {
  pi.on("tool_result", (event) => redact(event));
  pi.on("message_start", (event) => redactNestedCalls(event.message));
}
```

`tool_result` 处理器像中间件一样链式执行：每个处理器看到前一个处理器改过的结果，返回的字段是**部分补丁**，省略的字段保持当前值。三条后果：
- 替换后的 `content` 就是模型看到的内容，也是写进 `SessionManager` 的内容；`session.subscribe` 收到的 `tool_execution_end.result` 与随后 `message_end` 里的 `toolResult` 都是替换后的版本（测试 `E01 a tool_result replacement reaches the subscriber, the transcript, and tool_execution_end`）。
- 只替换 `content` 而不返回 `structuredContent`，runner 会把结构化的 `structuredContent` 丢掉（它可能与新内容不再匹配）。示例因此把脱敏后的 `structuredContent` 跟着 `content` 一起返回：里面没有密钥时它原样保留（测试 `the documented redaction handler keeps a structuredContent that carries no secret when it replaces the content`）；密钥只在它里面、文本里没有时，它同样被脱敏，订阅侧 `tool_execution_end.result.structuredContent` 拿到的是脱敏后的值（测试 `the documented redaction handler redacts a secret that is only in structuredContent, before tool_execution_end sees it`；据 `dist/core/extensions/types.d.ts` 的 `ToolResultEventResult` 注释与 `runner.js`）。
- `details` 是给 UI 和宿主看的，也会写进会话条目；它里面有敏感值时要一起替换，否则订阅侧的日志仍会泄露。示例对 `details` 和 `structuredContent` 里的字符串脱敏，因为自定义工具可能把请求头之类的字段放进去：数组的元素、对象的自有可枚举字段、属性名、`Map` 的值与键、`Set` 的元素都算。副本按落盘后的样子来：顶层数组还是数组，类实例变成只保留可枚举字段的普通对象，`Date` 变成等时刻的新 `Date`，传入的对象本身不被改动（测试 `the documented redaction handler leaves a top-level array an array and a Date a Date of the same moment, and copies a class instance to a plain object`、`the documented redaction handler reaches the strings in a Map or a Set and replaces what it cannot inspect`）。
- **失败的结果同样要脱敏。** `isError` 的结果照常进入模型上下文和会话条目；`bash` 以非零退出码结束时，截断详情和临时文件也照常存在。按 `isError` 提前返回等于对这些结果完全不设防（测试 `the documented redaction handler also redacts failed results, in the content and in the details a tool adds`）。

**原对象永远不放行，往下走的是处理器亲手复制的副本。** 工具返回的对象可以在第二次被读时给出别的东西：一个取值器第一次返回安全值、之后返回密钥；一个 Proxy 遍历时干净、按索引读时带出密钥；一个 `toJSON()` 在 `JSON.stringify` 时替对象说话；一个覆盖了 `toISOString` 的 `Date` 子类落盘出来的不是时间。所以"没有字符串需要改"不能等于"原值可以放行"。示例对 `content`、`details`、`structuredContent` 和工具的用量对象 `usage` 一律返回自己的副本：每个值只读一次，读到的存成数据属性；函数变成 `"[omitted]"`，副本里没有可调用的 `toJSON`（测试 `the documented redaction handler never passes a tool's own object on, so a value that answers differently the second time leaks nowhere`、`the documented redaction handler does not let a secret that is only visible through toJSON reach a persisted session`）。`usage` 同样出自工具之手，取值器第一次给安全值、之后给密钥时，落盘的、`tool_execution_end` 与 `message_start` 订阅者拿到的都是第一次读到的那个值，成了普通数据（测试 `the documented redaction handler copies the tool's usage object too, so a getter in it cannot give a later reader the secret`）。事件对象上的 `content`、`details`、`structuredContent`、`usage` 四个字段也是这样：它们是同一轮 `tool_result` 处理器共用的对象上的属性，runner 派发结束后还要从它上面读一次结果（据 `dist/core/extensions/runner.js` 的 `emitToolResult`）。示例对每个字段只读一次，读完就把字段换成副本的普通属性，所以排在前面的事实上装上的取值器给不出第二个值：落盘的、`tool_execution_end` 与 `message_start` 订阅者拿到的都是第一次读到的值的副本（测试 `the documented redaction handler reads each field of the event once, so a getter an earlier handler installed cannot hand it a second value`）。排在前面的处理器还可以给事件换一个原型，把取值器放在原型上：示例先把事件的原型换回 `Object.prototype`，每个字段都留下自己的普通属性，runner 之后再删，也露不出继承来的东西（测试 `the documented redaction handler strips a prototype an earlier handler gave the event, so accessors inherited from it reach neither the message, the session file nor a subscriber`）。`content` 也要换：runner 把返回值写回事件对象时，第一个写的就是它，那里撞上没有 setter 的取值器会抛错，整个返回值被丢掉，原结果原样进模型；取值器带 setter 时，runner 之后读到的是它的第二个回答。整条结果被拒绝的那条路径上，`content`、`details`、`structuredContent`、`usage`、`isError` 五个字段同样先换成普通属性（测试 `the documented redaction handler is not thrown away by an accessor an earlier handler put on the content: the runner's write-back lands on a plain property`）。取值器被设成不可重定义的换不掉：那时示例只保证自己读了一次、返回的是第一次读到的值，之后看它在哪个字段上。在 `content` 上，runner 第一次写回就抛 `TypeError`，整个返回值被丢掉，进模型的是工具自己的原结果，`onError` 收到这次失败（测试 `in a session, a content made non-configurable before the documented redaction handler ran makes the runner drop the whole patch: the tool's own content reaches the model, and onError says so`）。在 `details` 这类字段上，写回或删除同样抛错，runner 最后从事件上读到的是取值器的下一次回答，那才是进消息与会话文件的东西（直接调用处理器见测试 `the documented redaction handler cannot replace a field that was made non-configurable before it ran: it reads it once and leaves the accessor in place`，真实会话见测试 `in a session, a details field made non-configurable before the documented redaction handler ran lets the accessor's next answer into the message, and the runner reports the write that failed`）。取值器带 setter 时不抛错，写回走 setter，之后读到的同样是下一次回答（测试 `in a session, a content whose non-configurable accessor has a setter lets the runner write through it: nothing fails, and the accessor's next answer is what reaches the model`）。能做到这一步的是同一个进程里的扩展，它本来就能直接改写结果；这一层防的不是它。

**处理器自己不能抛异常。** `details` 来自工具，类型不受约束（自定义工具的 `details` 是 `unknown`）。这个示例的第一个版本用 `JSON.stringify` 比较改动、不带保护地递归：`details` 里有 BigInt 或循环引用时它自己抛错，runner 把整个返回值丢掉，连已经算好的 `content` 脱敏也一起失效，明文进了模型上下文。现在读不了的时候三处一起换成空值，不返回不完整的补丁：`details` 换成空对象，`structuredContent` 去掉，`usage` 换成全零的空用量（测试 `the documented redaction handler keeps the redaction of the content when details cannot be read: a getter that throws, nesting too deep`、`the documented redaction handler drops a structuredContent it cannot read and replaces a usage object it cannot read with an empty one, and keeps the redaction of the content`）。`usage` 不能整个去掉：补丁里没有它，agent loop 合并补丁时退回工具自己的用量对象（据 `dist/core/agent-loop.js`，`usage: afterResult.usage ?? result.usage`），读不出来的那份就原样进了消息，它的取值器在落盘时抛错，整条 toolResult 跟着从会话文件里消失。整条结果被拒绝的那条路径上也一样：runner 在那里直接读事件上的 `usage`，所以返回值里带一个空用量（测试 `the documented redaction handler does not let the tool's own usage object through on a failure path: an empty usage stands in`、`the documented redaction handler keeps the tool result in a persisted session when the tool's usage cannot be copied, and puts an empty usage in its place`）。出错的不只是值里面的取值器，字段本身也可以在读取时抛错：结果一样，`content` 的脱敏保住，不退回固定的错误文本（测试 `the documented redaction handler keeps the redaction of the content when reading a field of the event itself throws`）。读 `content` 的某个块时出错，则按下面的规则整条拒绝。`bash` 把一个自带 `fullOutputPath` 取值器的 `Date` 放进 `details` 时，这个取值器一次也不被读：`Date` 只按时刻复制成一个新的 `Date`，取值器抛不抛错都无关（测试 `the documented redaction handler never reads an own fullOutputPath accessor of a Date that bash returns as details`）。

**副本必须能落盘。** 会话条目是 `SessionManager` 用 `JSON.stringify` 写出去的，副本里留一个 JSON 写不出的值，后果比处理器抛错更隐蔽：示例的第二个版本把 BigInt、循环引用和函数原样保留，落盘时 `JSON.stringify` 抛错、条目回滚，**整条 toolResult 从会话文件里消失，`prompt()` 照常 resolve，`onError` 也不报**。现在的副本里没有这类值：BigInt 变十进制字符串，函数与 Symbol 变 `"[omitted]"`，循环引用变 `"[circular]"`（测试 `the documented redaction handler returns a copy a session file can hold: BigInt, a cycle, a function and a Symbol do not survive it`、`the documented redaction handler keeps the tool result in a persisted session when details hold a BigInt or a cycle`），二进制数据也变 `"[omitted]"`（测试 `the documented redaction handler reaches the strings in a Map or a Set and replaces what it cannot inspect`）。

**密钥模式是起点，不是通用脱敏。** 示例的 `SECRET` 覆盖几种常见形态：`sk-…`（含 `sk-ant-api03-…`、`sk-proj-…`）、GitHub 的 `ghp_` / `github_pat_`、Slack 的 `xox?-`、AWS 的 `AKIA…`、Google 的 `AIza…`；模式从词边界开始，`risk-assessment-2024` 这类长得像的词不受影响（测试 `the documented redaction handler matches the key shapes of common providers and leaves look-alike words alone`）。早先的 `/sk-[A-Za-z0-9]{8,}/` 连 `sk-ant-api03-…` 都匹配不上。多行密钥、PEM、没有固定前缀的令牌它都不认；模式逐块匹配，同一条密钥拆进两个文本块、或者中间夹着模式没收录的字符（例如点号）时也认不出来。按你的部署里真实出现的格式增删，并用真实格式的样本写测试。

**`bash` 截断是这条脱敏的旁路**：完整输出落在主机临时文件，路径进入模型可见的 `content`；只替换 `content` 时 `details.truncation.content` 仍是明文，`fullOutputPath` 也还指向完整文件（测试 `a tool_result handler that rewrites content leaves the truncation details and full-output file unredacted`）。上面的示例把两者一起改写，并删除完整输出文件（这段代码原样放在 `validation/src/fixtures/redact-tool-result.ts`；测试 `the documented redaction handler also redacts the truncation details, withholds the file path and deletes the full-output file`）。删除认两件事：工具名是 `bash` 或 `powershell`，并且文件在系统临时目录下、名字符合 shell 工具输出文件的命名，`pi-bash-<16 位十六进制>.log`（`powershell` 是 `pi-powershell-`，据 `dist/utils/output-files.js` 的 `createOutputFilePath`）。只认名字不够：扩展可以占用内置工具名（测试 `an extension tool with a built-in tool's name replaces the built-in implementation`）。名字是文件出身的唯一证据，所以符合命名的文件不管是谁写的都会被删，调用之前就在的也一样；别的路径一律不删，只从模型可见的 `details` 里拿掉，包括占用 `bash` 这个名字的扩展工具放进来的路径（测试 `the documented redaction handler deletes a full-output file only when bash names a file with a shell tool's output name`、`the documented redaction handler deletes whatever file is named like a shell tool's output file under the temp directory, whoever created it`、`the documented redaction handler deletes the full-output file of the real bash tool and withholds its path`）。内置 `bash` 还把同一个路径放进 `structuredContent`：输出超过 1 MB 时，codemode 调用方和 `tool_execution_end` 的订阅者读的就是它，截断失败时还有一个 `full_output_error`；示例把这两个字段一并拿掉：真实 `bash` 的测试证明路径不再到订阅者手里（测试 `the documented redaction handler withholds the full-output path that bash also puts into its structuredContent`），它的截断是保存成功的那一种，没有 `full_output_error`；两个字段都拿掉，由占用 `bash` 名字的扩展工具的测试证明（测试 `the documented redaction handler withholds the full-output path and the truncation error that an impostor puts into its structuredContent`）。会话文件里本来就没有这份结构化内容：toolResult 消息不带 `structuredContent`。同一个路径再出现在 `details` 的别的字段的值里、数组的元素里、属性名里，或者某个字符串正好是 shell 输出文件的文件名，也一并换成 `"[withheld]"`（测试 `the documented redaction handler withholds the full-output path an impostor names anywhere in its details`）。`fullOutputPath` 的值不是字符串时（冒充 `bash` 的工具放进一个数组）字段照样删掉（测试 `the documented redaction handler also removes a fullOutputPath that an impostor does not write as a string`）。如果不接受删除（模型需要按需读取全文），就只能把会话放进模型访问不到该文件的沙箱，或者不要启用 `bash`。

**进度更新是第三条旁路**：`bash` 运行期间的 `tool_execution_update` 事件带着尚未脱敏的 `partialResult`（含输出快照与 `fullOutputPath`），而 `tool_result` 处理器要到工具结束才运行（测试 `tool_execution_update carries the unredacted bash snapshot and the full-output path before tool_result can redact`）。不要把它原样转发给不可信的前端或日志；[E06](E06-streaming-events.md) 的桥接默认只转发调用 id，`partialResult` 仅对点名的工具开放。

**嵌套调用的参数是第四处。** 工具通过 `ctx.executeTool()` 发出的调用，它的完整 `arguments`（有大小上限）和错误文本会记在父工具结果消息的 `nestedCalls` 上，写进会话条目；`tool_result` 事件里没有这个字段。它在 `message_start` 之前就挂到 `toolResult` 消息上，而扩展处理器先于订阅者收到每个事件（据 `dist/core/agent-session.js` 的 `_handleAgentEvent`），所以示例在 `message_start` 里把 `nestedCalls` 原地换成脱敏后的副本：订阅 `message_start` 的宿主代码拿到的也是副本（测试 `the documented redaction handler redacts the arguments a nested call left on its parent result, before any subscriber sees them`）。记录只读一次，读到的才是写回的依据：带着取值器的记录，写回的是第一次读到的值的副本；读取时抛错的算读不了（测试 `the documented redaction handler reads a nested-call record once: a getter that changes its answer or throws cannot pass a second value on`）。原地替换假定这条记录写得进去。副本读不出来时，示例把整条记录去掉（测试 `the documented redaction handler removes a nested-call record it cannot read, instead of leaving it as it is`）；排在前面的扩展把消息冻结了、或者把这条记录定义成只读时，两次赋值都会抛 TypeError，示例接住它们、不再做别的，那条记录原样留下：后面的订阅者读到的就是明文，记录是个读起来会抛错的取值器时读到的则是那个异常——这是示例里明文仍可能到达 `message_start` 订阅者的一种情况（测试 `the documented redaction handler does not throw when a nested-call record cannot be replaced in place, and then leaves it as it is`）。`message_end` 处理器也能替换消息，但只有返回 `{ message }` 才生效，直接返回一条消息会被忽略（测试 `a message_end handler replaces a message only when it returns { message }; a bare message is ignored`），而且那时 `message_start` 的订阅者已经见过明文。

**`tool_result` 够不着的订阅侧事件。** 工具调用的参数原文在 `tool_execution_start.args` 和 `tool_execution_update.args` 里，嵌套调用的也一样；`tool_result` 管不到它们，也不能在事件里原地改写，因为工具自己要用这份参数。上面那条测试对这两个事件各断言了一次。不要把这些事件原样写进日志或转发给前端；确有需要时在转发层自己脱敏。模型把密钥写进调用参数、或者在自己的回复里复述出来时，它还会出现在 assistant 消息里，同样不经过 `tool_result`。

**内容块的形状不认识，就整条拒绝。** 工具返回的 `content` 可能不是数组、某个 `type: "text"` 块的 `text` 可能不是字符串、块的类型可能没见过，读一个块的时候也可能抛错（类型上不允许，只有不做类型检查的 JS 扩展会这样）。遇到这些形状示例不猜也不抛，直接返回一条固定的错误结果（`isError: true`）：抛异常会让 runner 丢掉整个返回值，排在畸形块后面的密钥块就原样放行了。图片块只保留 `mimeType` 与 `data`，`data` 也按文本脱敏；`data` 是不透明数据，拆散了藏进去的密钥发现不了（测试 `the documented redaction handler turns a tool result whose content it cannot inspect into an error result, so nothing uninspected passes`、`the documented redaction handler turns a content block that throws while it is read into an error result, so the block behind it does not pass`、`the documented redaction handler redacts an image block's data and keeps only its two fields`）。

## 嵌套调用

```ts
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

export default function (pi: ExtensionAPI): void {
  pi.on("tool_call", (event) => {
    // 模型直接发的调用没有 parentToolCallId；工具通过 ctx.executeTool() 发出时有。
    if (event.parentToolCallId) console.log(`[audit] nested ${event.toolName} under ${event.parentToolCallId}`);
    return undefined;
  });
  pi.on("tool_execution_end", (event) => {
    if (event.parentToolCallId) console.log(`[audit] nested call ${event.toolCallId} took ${event.durationMs ?? "?"}ms`);
  });
}
```

嵌套调用的 `toolCallId` 由 pi 分配为 `<父调用 id>/<序号>`，不会作为普通 tool call / tool result 出现在会话记录里；父工具的结果带 `nestedCalls` 记录，里面有每次调用的完整 `arguments` 和错误文本，会原样写进会话条目——脱敏见上文"模式二"。前两个由测试 `E01 nested calls carry parentToolCallId on tool_call and tool_result` 固定；三个 `tool_execution_*` 事件上，`start` 由 `nested tool calls report parentToolCallId on subscribe events` 固定，`update` 与 `end` 由 `the documented bridge marks a nested call with its parent's id on tool.start, tool.update and tool.end` 固定，那个测试读的就是这两个事件的 `parentToolCallId`。

## 反例：在订阅通道拦截

```ts
// 反例 TS2367 TS2339：tool_call 只在扩展通道派发。TypeScript 在比较 event.type 的那一行就报错；JavaScript 里则是分支永不命中，也没有日志
import type { AgentSession } from "@earendil-works/pi-coding-agent";

declare const session: AgentSession;

session.subscribe((event) => {
  if (event.type === "tool_call") {
    console.log(event.toolName);
  }
});
```

上面这段在 TypeScript 里编译不过：`event.type` 的联合里没有 `"tool_call"`（TS2367），收窄成 `never` 之后也没有 `toolName`（TS2339）。所以 TypeScript 项目里这种写法到不了运行时；**只有 JavaScript、或类型被断言成 `string` 的代码，才会静默地永不命中**。

`session.subscribe` 只能观察 12 个共享事件和 11 个会话事件；`tool_call`、`tool_result` 都不在其中。完整事件集合见 [sdk_doc/04](../sdk_doc/04-events.md)。

## 终端渲染器不是拦截器

旧文档里常出现 `registerToolRenderer` / `registerMessageRenderer` / `registerEntryRenderer` / `renderResult`。它们只决定 TUI 里怎么画，既不改变发给模型的内容，也不改变落库内容（据 `docs/extensions.md`）。服务端无界面时这些注册没有意义；要改内容回到 `tool_result`。自定义渲染的签名与适用范围见包内 `docs/extensions.md` 的 UI 章节。

## 关键规则

- **只有 `pi.on` 能拦截**。订阅监听器拿不到 `tool_call` / `tool_result`，因为这两个事件是扩展专属（12 / 11 / 29 分组见 [sdk_doc/04](../sdk_doc/04-events.md)）。
- **改参数只能原地改**。钩子的返回值契约只有 `block` / `reason` / `terminate`；写 `{ input }` 不会被读取（`types.d.ts` 的 `ToolCallEventResult`；测试 `a tool_call handler's returned input is ignored`）；原地修改 `event.input` 才生效，拦截与原地改写见测试 `a tool_call handler can block a call and can rewrite arguments in place`。
- **拦截后模型需要知道原因**。`reason` 会进入错误结果；省略它模型就拿不到策略依据，容易反复尝试同一个调用。
- **`terminate` 是批次级提示，不是立即退出**。它只在同批所有最终结果都为终止时生效；一批里有一个正常结果就不会提前结束。
- **`tool_result` 里抛异常不会中断运行**。runner 捕获后经 `onError` 上报，这个处理器的改动被丢弃，结果保持此前处理器的值（`runner.js` 的 `emitToolResult`）；要保证脱敏成功，宁可返回明确的替换内容，不要把失败留给异常。示例因此不用 `JSON.stringify` 做变更检测，读不了 `details` 时返回空对象，内容块的形状不认识时返回错误结果。
- **脱敏要覆盖 `content`、`details`、`structuredContent`、失败结果、`bash` 的旁路和嵌套调用的参数**。原因：`details.truncation.content` 保存同一段可读文本，`details.fullOutputPath` 指向主机上的完整输出文件；`structuredContent` 是给 codemode 调用方的结构化结果；`isError` 的结果同样进入上下文；`nestedCalls` 记着嵌套调用的参数。只替换成功的 `content` 时，UI、日志或模型自己 `read` 该文件仍会带出明文。副本还必须能落盘：留着一个 JSON 写不出的值，整条 toolResult 会从会话文件里消失而不报错；带着 `toJSON` 的原对象不能因为"没有可改的字符串"就放行。`tool_result` 之前发出的进度更新、`tool_execution_*` 事件的 `args` 和 assistant 消息不经过这里，要单独处理。

## 踩坑

| 症状 | 根因 | 解法 |
|---|---|---|
| `event.input.text` 是 `unknown` / 编译报 `Property 'text' does not exist` | `ToolCallEvent` 是联合类型，自定义工具分支的 `input` 是 `Record<string, unknown>` | 用 `isToolCallEventType<"名字", 输入类型>("名字", event)` 收窄 |
| TypeScript 报 TS2367：`event.type` 与 `"tool_call"` 没有交集；或 JavaScript 里这个判断从不执行 | 事件只在扩展通道派发，`subscribe` 的事件联合里没有它 | 放进 `ExtensionFactory` 的 `pi.on`，并确认 `bindExtensions()` 已调用 |
| 返回 `{ input: { ... } }` 想改参数，工具仍收到旧值 | 返回值不包含 `input`，只有原地修改生效 | `event.input.xxx = ...` |
| 拦截了危险调用，模型又在同一轮继续请求工具 | 只拦截当前调用，没要求结束批次 | 需要停止时返回 `terminate: true`，并确认同批所有结果都终止 |
| 在 `tool_result` 里只改了 `renderResult`，模型仍看到明文 | 渲染器只影响 TUI | 返回 `{ content }` 替换模型可见内容 |
| 脱敏后 `structuredContent` 消失了 | 替换 `content` 时未返回 `structuredContent`，runner 主动丢弃它 | 同时返回匹配的结构化值，或确认嵌套调用不需要它 |
| `bash` 的 `content` 已脱敏，`details` 或临时文件里仍是明文 | 截断详情与完整输出文件不在 `content` 里 | 同时改写 `details.truncation.content`；路径是 shell 工具自己的输出文件（`<tmpdir>/pi-bash-….log`）时删掉它并从 `details` 拿掉，或不开 `bash` |
| 脱敏处理器在 `onError` 里报了错，`content` 的明文进了模型上下文 | 处理器读 `details` 时抛了异常（BigInt、循环引用），runner 丢弃了它的整个返回值 | 不用序列化做变更检测；读不了时返回空值，保住 `content` 的改动 |
| 真实格式的密钥没被遮住 | 模式只认 `sk-` 加字母数字 | 按部署里真实出现的格式扩展模式，并用真实格式的样本写测试 |
| 会话记录里嵌套调用的参数还是明文 | `nestedCalls` 不在 `tool_result` 事件里，`message_start` 之前才挂到消息上 | 在 `message_start` 里把 `nestedCalls` 原地换成脱敏后的副本；扩展处理器先于订阅者 |
| 会话文件里少了整条 toolResult，程序没有报任何错 | 脱敏后的 `details` 里留着 JSON 写不出的值（BigInt、循环引用），`SessionManager` 落盘时抛错并回滚了这条 | 副本必须能 `JSON.stringify`：BigInt、循环引用、函数换成占位，别原样保留 |
| 脱敏测试全过，密钥却在会话文件里 | 工具返回的对象带了 `toJSON()`，密钥只在它的返回值里，字段上看不见 | 原对象里有副本装不下的东西（函数、Symbol 键、类实例）就用副本顶替它，不放行原对象 |
| 脱敏测试全过，密钥却在会话文件里，而字段里看不到它 | 工具返回的对象带取值器、Proxy 或 `toJSON()`，第二次读才给出密钥 | 永远用处理器亲手复制的副本顶替原值，每个值只读一次 |
| 一个叫 `bash` 的扩展工具让脱敏处理器删掉了主机文件 | 处理器只按工具名决定删不删 `details.fullOutputPath` | 删除同时认路径：只删 `<tmpdir>` 下 shell 工具命名规则的那个文件 |
| 用了 `outputSchema` 的工具漏了密钥，文本里却找不到 | 密钥只在 `structuredContent` 里 | 对 `structuredContent` 同样脱敏；换了 `content` 时把它一起返回 |
| 日志或前端里出现工具参数的明文 | `tool_execution_start.args`、`tool_execution_update.args` 与 `partialResult` 是原始值，`tool_result` 管不到 | 不转发、不落日志，或在这一层自己脱敏 |
| 失败的命令（非零退出码）或 `isError` 的工具结果没有脱敏 | 处理器按 `isError` 提前返回 | 失败结果同样处理；只改内容与详情，不动 `isError` |
| 自定义工具放进 `details` 的请求头被原样写进了会话 | 脱敏只认 `bash` 的 `truncation.content` | 对 `details` 里的字符串递归脱敏，像上面的示例那样 |
| 前端日志里出现 `bash` 的明文快照，虽然最终结果已脱敏 | `tool_execution_update` 在 `tool_result` 之前发出，带的是原始进度 | 不转发 `partialResult`，或只对确认无敏感内容的工具转发，见 [E06](E06-streaming-events.md) |
| 嵌套调用的 `parentToolCallId` 是 `undefined` | 那是模型直接发出的顶层调用 | 用它区分层级；顶层没有父 id 是正常行为 |
| 工具调用统计少了几条 | 只监听 `tool_result` | 被拦截、参数非法、未知工具的调用没有 `tool_result`；统计挂 `tool_execution_end` |

## 相关

- 扩展怎么装载、`ctx` 的字段：[E02](E02-extension-basics.md)
- 要不要让人点头确认：[D04](D04-confirm-destructive.md)
- 文件工具的路径限制：[D06](D06-protected-paths.md)
- 事件全集与时序：[sdk_doc/04](../sdk_doc/04-events.md) ｜ 工具类型全表：[sdk_doc/06](../sdk_doc/06-tools.md) ｜ `pi.on` 全表：[sdk_doc/07](../sdk_doc/07-extensions-api.md)