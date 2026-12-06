# D06 · 限制工具只能访问特定目录

> 适用 1.8.0 ｜ 何时读：要让 agent 只能读写一个目录，或发现 `..`、符号链接、`bash` 绕过了你的路径检查 ｜ 核对来源：`dist/core/tools/read.d.ts` / `write.d.ts` / `edit.d.ts` / `bash.d.ts`（工具选项）、`dist/core/tools/path-utils.js`（路径解析）、`examples/extensions/protected-paths.ts`、`docs/security.md`、`validation/src/13-scenario-d.test.ts`、`validation/src/28-tools-edge-cases.test.ts`

## 目标与常见误区

1.x 的内置文件工具**没有**根目录选项，也没有"受保护路径"设置。`read` / `edit` / `write` 把相对路径解析到 `cwd`，但绝对路径、`../`、符号链接都能出到目录之外（测试 `built-in read and write accept absolute paths outside the session cwd`、`built-in read leaves cwd through .. and follows symlinks`、`built-in write leaves cwd through ..`、`the built-in edit tool reaches outside the session cwd through absolute paths, .. and symlinks`）。`cwd` 只决定相对路径的基准和资源发现的位置；`docs/security.md` 明确写着工作目录"不阻止命令访问 Pi 进程可访问的其他路径"。

所以路径限制不是"打开某个开关"，而是你自己加的一层过滤。它能降低误操作和注入导致的数据外泄，但**不是安全边界**：一旦启用 `bash` 或任何能执行任意进程的工具，就只有进程 / 容器隔离能兜底（[I04](I04-sandbox.md)）。只加一层 `tool_call` 守卫也挡不住别的扩展：处理器是链式的，排在守卫前面的处理器可以把 `event.input` 整个换成一份诱饵，守卫查的是诱饵，工具用的仍是原来的参数（测试 `a handler ahead of the guard can point it at a decoy object while the tool still uses the original arguments: the tool_call layer cannot tell`）。

## 1.x 实际有什么

| 机制 | 是否存在 | 依据 |
|---|---|---|
| `read` / `write` / `edit` 的根目录 / 白名单选项 | 没有。`read` 的选项是 `operations`、`autoResizeImages`、`resizeOptions`（后两个只控图像缩放）；`write` / `edit` 只有 `operations` | `read.d.ts` / `write.d.ts` / `edit.d.ts` 的 `*ToolOptions` |
| 受保护路径设置项（settings） | 没有 | `dist/core/settings-schema.d.ts` 中无相关项 |
| 内置保护扩展示例 | `examples/extensions/protected-paths.ts`，只做 write/edit 的字符串包含检查，是演示不是强制 | 该文件 |
| `bash` 的路径限制 | 没有。参数是 `command` 字符串；`BashToolOptions` 有 `operations` / `commandPrefix` / `shellPath` / `exposeSessionEnvironment` / `spawnHook` 五个字段 | `bash.d.ts` |
| `cwd` 限制文件访问 | 没有。只作为相对路径基准与发现目录 | `docs/security.md`；测试 `built-in read and write accept absolute paths outside the session cwd` |
| 内置沙箱 | 没有。隔离靠容器 / 虚拟机 / 单独工具进程 | `docs/containerization.md` |

`read` 的 `resolveReadPathAsync` 先 `resolveToCwd`（`normalizePath` 把 Unicode 空格换成普通空格、去掉开头的 `@`、展开 `~`、把 `file://` 转成路径、相对路径拼 `cwd`）；字面路径存在就用它，不存在才依次尝试 macOS 的 AM/PM、NFD、弯引号、NFD 加弯引号变体，取第一个存在的。它**不做 realpath 包含检查，也不检查符号链接目标**（`dist/core/tools/path-utils.js`、`dist/utils/paths.js`）。`write` / `edit` 只做 `resolveToCwd`，不尝试名字变体（测试 `the documented guard blocks absolute paths, file:// URLs, .., outside symlinks and the curly-quote fallback, and still allows workspace files`、`the built-in edit tool does not try the read tool's name variants`）。

```ts
// 反例：只 resolve 并比较字符串前缀。../ 能拦住，符号链接仍可绕过；同级目录 safe-evil 还会误判为在 safe 内
import { resolve } from "node:path";

declare const root: string;
declare const raw: string;

const allowed = resolve(root, raw).startsWith(root);
export { allowed };
```

## 手段一：`tool_call` 早拦截

在工具执行前看原始参数，把路径规范化后再判断。这一层能挡住的只有处理器里点到名的工具：上面的代码列了 `read` / `write` / `edit` 三个内置工具。别的自定义工具不在覆盖范围内，要把它的名字和它的参数解析规则加进同一个处理器（见下文"边界"）。同名覆盖了 `read` 的工具是另一回事：守卫按名字匹配，所以照样检查它，用的却是 `read` 的规则：读 `input.path`、按 `read` 的方式解析，连 `read` 的弯引号回退也包括在内（测试 `the documented guard checks an extension tool that took the name read by that name, with the read tool's rules for its arguments`、`the documented guard checks an extension tool that took the name read with the read tool's own fallback: a relative name that only the curly-quote fallback finds outside the workspace is refused`）。它真正的参数若不叫 `path`，守卫什么都不拦，它读到的文件原样进模型（测试 `the documented guard does not check an extension tool that took the name read and reads another parameter: the file it names is read`）；含义不同的，守卫检查的也不是它读的那个文件。这两种都要把它自己的规则补进来。它的好处是能尽早拒绝、给出统一的提示；代价是必须复刻工具的解析规则，否则会漏。它还分不出诱饵：排在守卫前面的处理器可以把 `event.input` 换成另一份对象，守卫与工具看的就不是同一份参数了（测试 `a handler ahead of the guard can point it at a decoy object while the tool still uses the original arguments: the tool_call layer cannot tell`，详见下文"边界"）。

```ts
import { existsSync, lstatSync, realpathSync, type Stats } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

function isInside(root: string, target: string): boolean {
  const rel = relative(root, target);
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

/** The path a built-in file tool would open for `raw`: what the tools normalize, then the fallbacks that only `read` tries. */
function toolPath(toolName: string, root: string, raw: string): string {
  let normalized = raw.replace(/[\u00A0\u2000-\u200A\u202F\u205F\u3000]/g, " ");
  if (normalized.startsWith("@")) normalized = normalized.slice(1);
  if (normalized === "~") normalized = homedir();
  else if (normalized.startsWith("~/")) normalized = join(homedir(), normalized.slice(2));
  if (/^file:\/\//.test(normalized)) normalized = fileURLToPath(normalized);
  const literal = resolve(root, normalized);
  if (toolName !== "read") return literal; // `write` and `edit` open the literal path; they do not try name variants
  const nfd = literal.normalize("NFD");
  const withCurlyQuote = (path: string) => path.replace(/'/g, "\u2019");
  // `read` opens the first of these that exists: the literal path, then the macOS name variants, in this order.
  const candidates = [literal, literal.replace(/ (AM|PM)\./gi, "\u202F$1."), nfd, withCurlyQuote(literal), withCurlyQuote(nfd)];
  return candidates.find((path) => existsSync(path)) ?? literal;
}

/** The real path a tool would open for `path`, which may not exist yet: walk up to the nearest existing ancestor,
 * then put the missing names back. A dangling symbolic link is refused, because `write` follows one and creates its
 * target, which can sit outside the workspace. */
function realTarget(path: string): string {
  if (existsSync(path)) return realpathSync(path);
  let stats: Stats | undefined;
  try {
    stats = lstatSync(path);
  } catch {
    // Nothing at this path: a new file or directory.
  }
  if (stats?.isSymbolicLink()) throw new Error("dangling symbolic link");
  return join(realTarget(dirname(path)), basename(path));
}

export default function protectedPaths(pi: ExtensionAPI): void {
  pi.on("tool_call", (event, ctx) => {
    if (event.toolName !== "read" && event.toolName !== "write" && event.toolName !== "edit") return undefined;
    const input = event.input as { path?: unknown };
    // path 必须是普通的数据属性。取值器可以在守卫读的时候给一个区内路径、在工具读的时候给区外路径；排在守卫
    // 前面注册的处理器就能装上这样一个取值器。
    const descriptor = Object.getOwnPropertyDescriptor(input, "path");
    if (descriptor === undefined) return "path" in input ? { block: true, reason: "path must be a plain value, not an inherited one" } : undefined;
    if (!("value" in descriptor)) return { block: true, reason: "path must be a plain value, not a getter" };
    const raw = descriptor.value;
    if (typeof raw !== "string") return undefined;
    try {
      // Resolve against ctx.cwd exactly like the built-in tools do, so that both sides agree when the workspace
      // is reached through a symbolic link; realpath is only for the containment check.
      return isInside(realpathSync(ctx.cwd), realTarget(toolPath(event.toolName, ctx.cwd, raw))) ? undefined : { block: true, reason: `path outside workspace: ${raw}` };
    } catch {
      // 解析失败（父目录不存在、悬空符号链接、权限不足、工作目录已消失）按拒绝处理，避免 fail-open；不回显解析后的路径。
      return { block: true, reason: `cannot resolve path: ${raw}` };
    }
  });
}
```

这段代码原样放在 `validation/src/fixtures/protected-paths.ts`。测试 `the documented guard blocks absolute paths, file:// URLs, .., outside symlinks and the curly-quote fallback, and still allows workspace files` 里，它挡住目录外的绝对路径、`../`、指向目录外的符号链接、`file://` URL 与 `read` 的弯引号回退，同时放行工作区里已有的文件；对 `write` 按字面路径判断。直接 `resolve` 不加 `realpath` 的版本挡不住符号链接。

三个容易写错的细节，下面每条都跟着它的测试：

- **相对路径按工具的基准解析。** 内置工具用的是原始的 `ctx.cwd`；工作目录本身是符号链接时，`..` 在"真实路径"和"别名路径"下落到不同位置。守卫若拿 `realpath` 后的目录去解析，就会检查一处、工具打开另一处（测试 `the documented guard resolves relative paths against the session directory exactly like the built-in tools, so a symlinked workspace cannot be left with ..`）。所以解析用 `ctx.cwd`，`realpath` 只用于包含判断。
- **悬空符号链接一律拒绝。** 工作区内一个指向区外、目标尚不存在的链接，`existsSync` 看不到它，`write` 却会跟着它把文件建到区外（测试 `the documented guard refuses a dangling symlink inside the workspace instead of letting write create its target outside`）。
- **新文件从最近的已存在祖先解析。** 内置 `write` 会自动创建多级父目录；只对 `dirname` 做 `realpath` 会把合法的新目录误拦（测试 `the documented guard still lets write create nested directories inside the workspace`）。工作目录本身消失时返回固定理由，不把解析后的路径回显给模型（测试 `the documented guard blocks with a fixed reason when the session directory no longer exists`）。

但**路径层的 `tool_call` 守卫不是安全边界**，原因有两类。

它复刻的是内部规则。`normalizePath` 与 `resolveReadPathAsync` 不从包主入口导出，上面的代码是照着源码抄的；包一升级、规则一变，守卫不会跟着变。Windows 的两条规则没有复刻，也没有实测：shell 路径改写（`normalizeWindowsShellPath`），以及 `normalizePath` 在 win32 上对 `~\` 的家目录展开（据源码）。漏掉任何一条都会重开旁路：只做 `resolve` 与 `realpath`、没有复刻这两条规则的守卫，就被 `file://` 和弯引号回退绕过（测试 `a realpath tool_call guard lets a file:// URL through and the built-in read returns the outside file`、`the built-in read's curly-quote fallback escapes a guard whose workspace path contains a straight quote`）。

还有两种绕过在路径字符串里根本看不到：

- **硬链接**：`realpath` 只解析符号链接。工作区内一个硬链接到区外文件会被判为 inside，`read` 读到区外内容、`write` 改写区外文件（测试 `a hardlink inside the workspace passes a realpath guard and reads the outside file`、`a hardlink inside the workspace lets the built-in write modify the outside file`）。要挡住它，只能在容器 / 独立挂载层做，或在 `operations` 层比对白名单文件的 `stat.dev` / `stat.ino`；路径字符串里没有这个信息。
- **TOCTOU**：守卫是"检查时"校验。第二个 `tool_call` 处理器、另一个会话或任何能改工作区的进程，都能在守卫放行后把链接目标换掉，工具打开时读到的已经是区外文件（测试 `a later tool_call handler can swap a symlink after the guard approves it (TOCTOU)`）。检查与使用之间必须用已打开的 fd（`open` 后 `fstat` / 读）或容器的路径解析，不能 check-then-open。
- **守卫之后还有人能改参数**：`tool_call` 处理器按注册顺序执行，后面的处理器可以直接改 `event.input`，改完不再校验（[E01](E01-tool-intercept.md)）。排在守卫后面的处理器把 `path` 换成目录外的绝对路径，守卫不会再看一眼，`read` 读出区外文件，`write` 在区外建文件（测试 `a tool_call handler that runs after the guard can rewrite the path it approved, for read and for write; ahead of the guard it cannot`）。所以路径守卫要最后一个改参数。"最后改参数"还不够：排在守卫**前面**的处理器可以给 `event.input.path` 装一个取值器，守卫读的时候得到区内路径，工具读的时候得到区外路径。上面的守卫因此只接受普通的数据属性：`path` 是取值器，或者来自原型而不是自有属性，就拒绝，`read` / `write` / `edit` 一视同仁（测试 `the documented guard refuses a path behind a getter or inherited from a prototype, for read, write and edit alike`）。这仍挡不住全部：前面的处理器还可以把 `event.input` 整个换成一个诱饵对象，守卫检查的是诱饵，而工具照旧用模型给出的原始参数执行（测试 `a handler ahead of the guard can point it at a decoy object while the tool still uses the original arguments: the tool_call layer cannot tell`）。`tool_call` 层分不出这种情形；同进程里的扩展本来就不是安全边界，要挡住它们，只能在 `operations` 层再查一次，或者把它们放进别的进程。

所以：`../`、绝对路径、符号链接、`file://` 与文件名变体可以在 `tool_call` 层做"尽量早拒绝"，但硬链接、TOCTOU、守卫之后的参数改写与 `bash` 只有进程 / 容器隔离能兜底。`operations` 层守卫发生在参数解析之后，不依赖复刻，也看不到守卫之后别的处理器改了什么，但同样挡不住硬链接与 TOCTOU，而且只约束被替换的那个工具。

边界：`find` / `grep` / `ls` 也有 `path` 参数（默认不启用），若在 `tools` 里开了它们，要一并加入判断；`bash` 与自定义工具不在这个列表里，见下。

## 手段二：`operations` 层拦截

内置工具最终通过 `operations` 读写绝对路径。替换 operations 后，检查发生在**参数已经解析完**的位置，不需要猜工具的解析规则，也不会被 `~` / `@` / `file://` / 交叉平台的写法绕过。它仍然要 `realpath`，也仍然分不清硬链接。

```ts
import { realpathSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { isAbsolute, relative, sep } from "node:path";
import { createReadToolDefinition, type ReadOperations } from "@earendil-works/pi-coding-agent";

export function guardedReadDefinition(cwd: string) {
  const root = realpathSync(cwd);
  const assertInside = (absolutePath: string): void => {
    const target = realpathSync(absolutePath);
    const rel = relative(root, target);
    if (rel !== "" && (rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel))) {
      // 固定理由，不把解析后的绝对路径回显给模型：模型只需要知道被拒绝了。
      throw new Error("path outside workspace");
    }
  };
  const operations: ReadOperations = {
    access: async (absolutePath) => {
      assertInside(absolutePath);
    },
    readFile: async (absolutePath) => {
      assertInside(absolutePath);
      return readFile(absolutePath);
    },
  };
  return createReadToolDefinition(cwd, { operations });
}
```

把它注册成 `read`（扩展同名覆盖）或单独的工具名：

```ts
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

declare const pi: ExtensionAPI;
declare const guardedReadDefinition: (cwd: string) => import("@earendil-works/pi-coding-agent").ToolDefinition;

pi.on("session_start", (_event, ctx) => {
  pi.registerTool({ ...guardedReadDefinition(ctx.cwd), name: "safe_read" });
});
```

测试 `an operations-level guard enforces the root below argument interpretation`：`safe_read` 对目录外的绝对路径和 `../` 都返回错误结果，目录内正常读取。`write` / `edit` 用同样的思路包 `writeFile` / `mkdir` / `access` / `readFile`；新建文件时目标不存在，要检查 `dirname` 的 realpath，而不是目标本身。

这一层只约束你替换或包装的那个工具。内置工具没被替换时不受影响；`bash` 更不受影响。

## bash：路径规则约束不了

`bash` 的参数是 `command: string`，里面可以出现重定向、管道、子 shell、变量、编码后的路径……按字符串解析路径不可靠。`powershell` 同理（它与 `bash` 共用同一套实现，据 `dist/core/tools/powershell.js`；本 skill 没有在 Windows 上实测）。测试 `bash can read outside the workspace: file path rules do not constrain it` 里，文件路径守卫处于激活状态，`bash` 依然读到了工作目录外的文件（`cat` 只是演示，没有执行危险命令）。

可选做法只有两类：

1. **不开 `bash`**，工具白名单只留文件工具与业务工具（[A04](A04-tool-whitelist.md)）。
2. 必须执行命令时，用**进程 / 容器 / 单独工具进程**限制它能看到的文件系统与凭据（[I04](I04-sandbox.md)）；`BashToolOptions.operations` / `spawnHook` 可以做审计或转发，但不要把它当安全边界。

## 关键规则

- **用 `realpath` 后再判断包含关系**。原因：路径字符串在符号链接面前没有意义，目录内一个链接可以指向任意位置；只比较 `resolve()` 字符串的守卫会放行指向目录外的链接（测试 `a realpath tool_call guard lets a file:// URL through and the built-in read returns the outside file` 是没复刻 `file://` 的反例，按 `realpath` 判断并复刻解析规则的守卫才挡住了它：测试 `the documented guard blocks absolute paths, file:// URLs, .., outside symlinks and the curly-quote fallback, and still allows workspace files`）。
- **解析相对路径时用工具的基准，判断包含时才用 `realpath`**。原因：内置工具按原始 `ctx.cwd` 解析，工作目录是符号链接时两边会落到不同位置（测试 `the documented guard resolves relative paths against the session directory exactly like the built-in tools, so a symlinked workspace cannot be left with ..`）。
- **悬空符号链接按拒绝处理**。原因：`existsSync` 看不到它，`write` 却会跟着它在链接目标处建文件，目标可以在工作区之外（测试 `the documented guard refuses a dangling symlink inside the workspace instead of letting write create its target outside`）。 指向自己的循环链接同样被这一步拒绝，模型拿到的是固定的 `cannot resolve path`，而不是工具自己的 `ELOOP` 报错（测试 `the documented guard blocks a symbolic link loop inside the workspace with its fixed reason`）。
- **`realpath` 只解符号链接，挡不住硬链接**。原因：硬链接与目标共享 inode，路径本身仍指向工作区内；要挡只能在容器 / 独立挂载层做，或按白名单比对 `dev` / `ino`（测试 `a hardlink inside the workspace passes a realpath guard and reads the outside file`、`a hardlink inside the workspace lets the built-in write modify the outside file`）。
- **守卫的检查与工具打开之间还有 TOCTOU**。原因：第二个 `tool_call` 处理器或另一个会话能在放行后换掉链接目标（测试 `a later tool_call handler can swap a symlink after the guard approves it (TOCTOU)`），排在守卫后面的处理器还能直接改参数（测试 `a tool_call handler that runs after the guard can rewrite the path it approved, for read and for write; ahead of the guard it cannot`），前面的处理器还能给 `path` 装取值器，或者把 `event.input` 换成诱饵（测试 `the documented guard refuses a path behind a getter or inherited from a prototype, for read, write and edit alike`、`a handler ahead of the guard can point it at a decoy object while the tool still uses the original arguments: the tool_call layer cannot tell`）；用 fd 或容器解析，不要 check-then-open，让守卫最后一个改参数，并且只认普通的数据属性。
- **用 `path.relative` 或路径分段比较，不要用 `startsWith(root)`**。原因：`/data/safe-evil` 以 `/data/safe` 开头，会被误放行。
- **解析失败要拒绝，新文件从最近的已存在祖先算起**。原因：断链、权限错误、工作目录消失都应 fail-closed，放行等于给未知路径开口；而内置 `write` 会自动创建父目录，只对 `dirname` 做 `realpath` 会误拦合法的多级新目录（测试 `the documented guard still lets write create nested directories inside the workspace`）。
- **`ctx.cwd` 是会话目录，不是 `process.cwd()`**。原因：服务端多租户下进程 cwd 通常不是某个租户的工作目录，拿错基准会让守卫与工具解析出不同结果。
- **文件工具守卫和 `operations` 守卫覆盖的范围不同**。前者能尽早拒绝并给出统一 reason，后者不依赖参数解析；两者叠加是纵深防御，不是重复劳动。
- **`bash` 开启就等于放弃路径边界**。原因见上；链接到容器隔离，而不是继续加正则。

## 踩坑

| 症状 | 根因 | 解法 |
|---|---|---|
| `read` / `write` 读写了工作目录外的文件 | 内置工具没有根目录限制；`cwd` 只管相对路径和发现 | 加 `tool_call` 守卫或替换 `operations` |
| 目录内放一个符号链接就绕过了守卫 | 只比较 `resolve()` 的字符串，没 `realpath` | 对存在的目标 `realpath`；新文件从最近的已存在祖先算起，像上面的守卫那样 |
| 工作目录是符号链接时，`../` 能读写出工作区 | 守卫按 `realpath` 后的目录解析，工具按原始 `ctx.cwd` 解析，两边落到不同位置 | 解析用 `ctx.cwd`，`realpath` 只用于包含判断 |
| 工作区内一个悬空符号链接让 `write` 在区外建了文件 | `existsSync` 看不到悬空链接，守卫把它当成普通的新文件名 | 用 `lstat` 识别并拒绝，像上面的守卫那样 |
| 请求 `file:///etc/passwd` 时守卫放行，工具读了 `/etc/passwd` | 守卫把 `file://` 当相对路径，内置工具却把它转成绝对路径 | 复刻 `normalizePath` 的 `file://` 处理，像上面的守卫那样先转换再判断 |
| 工作区内一个硬链接读到了区外文件 | `realpath` 只解符号链接 | 容器 / 独立挂载，或在 operations 层比对 `stat.dev` / `stat.ino` |
| 路径里带 `'` 的工作区请求一个不存在的文件，却读到同级 `’` 目录 | 内置 `read` 在字面路径不存在时尝试名字变体，守卫没复刻 | 按 `read` 的顺序复刻回退，像上面的守卫那样判断工具真正会打开的路径 |
| 守卫放行后文件被换成区外目标 | TOCTOU：检查与使用不是同一个动作 | 用已打开的 fd 做 `fstat` / 读，或把解析交给容器 |
| 守卫放行了 `inside.txt`，工具却读了目录外的文件 | 守卫之后运行的 `tool_call` 处理器把 `event.input.path` 改掉了，改后不再校验 | 让路径守卫最后一个改参数；在 `operations` 层再查一次，或把不可信的扩展放进别的进程 |
| `/data/safe-evil` 被当作在 `/data/safe` 内 | 用 `startsWith(root)` 做前缀比较 | 用 `path.relative` / 分段比较 |
| 守卫检查 `~/x` 时通过，工具却读了家目录 | 只 `resolve(root, raw)`，没复刻工具的 `~` 展开 | 先展开 `~`、去掉 `@`，再规范化 |
| 新建多级目录里的文件被守卫误杀 | 只对 `dirname` 做 `realpath`，父目录链上有不存在的目录就抛错 | 从最近的已存在祖先算起再拼回缺失的段；悬空符号链接仍然拒绝 |
| 工作目录被删除后，工具的错误里带出了服务器上的真实路径 | 守卫在 `try` 之外 `realpathSync(ctx.cwd)`，抛出的 `ENOENT` 原样进了模型上下文 | 把解析放进 `try`，失败时返回固定理由 |
| 开了 `bash` 后限制形同虚设 | 命令字符串无法可靠提取路径 | 关闭 `bash`，或用进程 / 容器隔离 |
| 自定义工具仍能读任意文件 | 路径守卫只列了 `read` / `write` / `edit` | 把自定义工具的参数路径加入同一守卫，或让它在 `operations` 层校验 |
| 多租户下守卫的根目录是进程启动目录 | 用了 `process.cwd()` 而不是 `ctx.cwd` | 每次调用用 `ctx.cwd`，或在工厂里按会话注入根目录 |
| 路径守卫生效但 `find` / `grep` / `ls` 仍列出目录外内容 | 这三个工具也有 `path` 参数，默认未启用，守卫表里漏了 | 若启用它们，一并校验 `path` |
| `protected-paths.ts` 看起来能保护 `.env`，换个名字的链接就绕过 | 该示例用 `path.includes(".env")` 做字符串包含，且只覆盖 write/edit | 当示例读，不当地基；按本文规范化路径 |
| 守卫日志写着"放行"，工具却打开了区外路径，而参数看起来是区内路径 | 守卫前面注册的处理器给 `path` 装了取值器，两次读到的不一样；或者把 `event.input` 整个换成了诱饵 | 取值器与继承来的 `path` 守卫会拒绝（测试 `the documented guard refuses a path behind a getter or inherited from a prototype, for read, write and edit alike`）；诱饵它分不出来，只能靠 `operations` 层或进程隔离（测试 `a handler ahead of the guard can point it at a decoy object while the tool still uses the original arguments: the tool_call layer cannot tell`） |

## 相关

- 关掉 `bash`、只留需要的工具：[A04](A04-tool-whitelist.md) ｜ 进程 / 容器隔离：[I04](I04-sandbox.md)
- 危险操作的人工审批：[D04](D04-confirm-destructive.md) ｜ 通用拦截与改写：[E01](E01-tool-intercept.md)
- 内置工具工厂与 `operations` 类型：[sdk_doc/06](../sdk_doc/06-tools.md)