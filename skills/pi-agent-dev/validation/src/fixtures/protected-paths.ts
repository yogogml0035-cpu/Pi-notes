// The path guard printed in references/scenarios/D06-protected-paths.md (手段一). Keep this file identical to the
// document: the tests import the same code the reader copies, and verify-docs.mjs compares the two.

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
