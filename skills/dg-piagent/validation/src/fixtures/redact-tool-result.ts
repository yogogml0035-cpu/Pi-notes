// The redaction handler printed in references/scenarios/E01-tool-intercept.md (模式二). Keep this file identical to
// the document: the tests import the same code the reader copies, and verify-docs.mjs compares the two.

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
