// The rules of verify-docs.mjs that read a document, as pure functions so that the tests can hand them the documents
// that should pass and the ones that should not (35-verify-docs-rules.test.ts). verify-docs.mjs owns the files, the
// compiler and the output; this file owns what counts as a problem.
//
// What a reader is shown of a document comes from the Markdown parser that the installed pi package itself depends
// on and pins (marked). Rules 11 and 12 used to read the lines with regular expressions of their own, and each review
// round found one more form the expressions did not know: a comment opener inside a URL, a title inside an attribute,
// a fence under a nested list. A parser has no neighbouring forms left to miss.

import { marked } from "marked";

export interface FenceItem {
  /** 1-based line number: of the fence for a fenced block, of the line itself for a line of prose. */
  line: number;
  info: string;
  /** The whole block for a fenced one, the line as written for a line of prose. */
  body: string;
  inside: boolean;
  /** A line of prose: `body` with what a reader is not shown replaced by \u0000, at the same length: code, an HTML
   *  comment, a tag with its attributes, the inside of script and style, the target and title of a link, an image. */
  shown: string;
  /** A line of prose: `shown` with its code spans blanked out too, which leaves the text a reader reads. */
  prose: string;
  /** A line of prose: the target of each link the reader is shown on it, as the parser read it. The parser reports
   *  a link only where the page has one, so a link written inside a comment, an attribute, script or style is not
   *  listed; a reference-style link is, with the target its definition gives it. */
  links: string[];
}

/** What the parser reports; only the fields read here are named, so that a new version's extra fields do not matter. */
type Parsed = { type?: string; raw?: string; lang?: string; codeBlockStyle?: string; href?: string; text?: string; tokens?: Parsed[]; items?: Parsed[]; header?: Parsed[]; rows?: Parsed[][] };

const HIDDEN = "\u0000";
const SHOWN_AS_TEXT = 1;
const SHOWN_AS_CODE = 2;
/** Elements whose inside a page does not render. `pre` and `textarea` render their text, so theirs is read. */
const RAW_ELEMENTS = new Set(["script", "style"]);
const escapeRegExp = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** Text with line feeds only. A document saved with Windows line ends, or with the older Mac ones, says what a document
 *  saved with line feeds says, and it is read the same way: no line number moves. */
export function withLineFeeds(text: string): string {
  return /\r/.test(text) ? text.replace(/\r\n?/g, "\n") : text;
}

/** The document as a reader sees it: every code block in one item, every other line in one item with the text that
 *  is shown. A fence is recognised where Markdown recognises one, under a block quote or a list of any depth included,
 *  and its body is what a reader sees as code. An unterminated fence is an error: everything below it would silently
 *  be code. `problems`, when given, receives what could not be placed in the document; such a gap makes the reader's
 *  view incomplete and has to fail the run. */
export function splitFences(document: string, problems: string[] = []): FenceItem[] {
  const text = withLineFeeds(document);
  const shown = new Uint8Array(text.length).fill(SHOWN_AS_TEXT);
  const blocks: Array<{ start: number; end: number; lang: string; body: string }> = [];
  const linkTargets: Array<{ at: number; target: string }> = []; // each link the reader is shown: where it starts, where it leads
  const lineStarts = [0];
  for (let index = 0; index < text.length; index += 1) if (text[index] === "\n") lineStarts.push(index + 1);
  const lineOf = (index: number) => {
    let low = 0;
    let high = lineStarts.length - 1;
    while (low < high) {
      const middle = Math.ceil((low + high) / 2);
      if (lineStarts[middle] <= index) low = middle;
      else high = middle - 1;
    }
    return low;
  };
  let cursor = 0;
  const hide = (from: number, to: number) => shown.fill(0, from, to);
  /** Where what the parser kept for `node` lies in the document, from `cursor` on. The parser leaves out what it does
   *  not show, the marker of a block quote or of a list item's continuation lines and the backslash that escapes a pipe
   *  in a table cell, and may turn a tab into spaces; so the text is looked for tolerantly. `end` is where it ends in
   *  the document, which is not `start` plus the length of what the parser kept. */
  const place = (node: Parsed): { start: number; end: number } | undefined => {
    const raw = node.raw ?? "";
    const exact = text.indexOf(raw, cursor);
    if (exact >= 0) return { start: exact, end: exact + raw.length };
    let pattern = "";
    for (let i = 0; i < raw.length; ) {
      if (raw[i] === "\n") {
        // The marker and the indentation that follow a line feed are the token's own only when more of the token
        // follows on that line. After the line feed a token ends with nothing is taken: the next line is the next
        // block's, and it places itself.
        pattern += i + 1 < raw.length ? "\\n(?:[ \\t]*>[ \\t]?)*[ \\t]*" : "\\n";
        i += 1;
      } else if (raw[i] === " " || raw[i] === "\t") {
        while (raw[i] === " " || raw[i] === "\t") i += 1;
        pattern += "[ \\t]*";
      } else if (raw[i] === "|") {
        pattern += "\\\\?\\|";
        i += 1;
      } else {
        pattern += escapeRegExp(raw[i]);
        i += 1;
      }
    }
    const found = pattern === "" ? null : new RegExp(pattern).exec(text.slice(cursor));
    if (!found) {
      problems.push(`could not place a "${node.type}" token after line ${lineOf(cursor) + 1}, one that reads ${JSON.stringify(raw.slice(0, 60))}: the reader's view of the document is incomplete`);
      return undefined;
    }
    return { start: cursor + found.index, end: cursor + found.index + found[0].length };
  };

  const inline = (nodes: Parsed[], from: number): void => {
    let at = from;
    let rawElement: string | undefined; // set between <script>, <pre>, <style> or <textarea> and its closing tag
    for (const node of nodes) {
      const raw = node.raw ?? "";
      const placed = place(node);
      if (!placed || placed.start < at) continue;
      const { start, end } = placed;
      if (rawElement !== undefined) {
        // The inside of the element is not rendered, whatever is written in it.
        hide(start, end);
        cursor = end;
        if (node.type === "html" && new RegExp(`^</${rawElement}\\s*>`, "i").test(raw)) rawElement = undefined;
        at = end;
        continue;
      }
      // Shown as text unless it is one of the forms below: a link hides its whole span before its text is shown again.
      shown.fill(SHOWN_AS_TEXT, start, end);
      const tag = /^<([A-Za-z][\w-]*)(?=[\s/>])/.exec(raw);
      switch (node.type) {
        case "html":
          hide(start, end);
          if (tag && RAW_ELEMENTS.has(tag[1].toLowerCase()) && !/\/>\s*$/.test(raw)) rawElement = tag[1].toLowerCase();
          break;
        case "image":
          hide(start, end);
          break;
        case "codespan":
          shown.fill(SHOWN_AS_CODE, start, end);
          break;
        case "link": {
          // The text of the link is shown; its target and title are not. The reader can follow the link all the same
          // without being told its target, which rule 12 holds against the line, so the target is kept as the parser
          // read it. An image is no link.
          hide(start, end);
          if (!raw.startsWith("!")) linkTargets.push({ at: start, target: node.href ?? "" });
          if (raw.startsWith("[")) {
            inline(node.tokens ?? [], start);
            break;
          }
          // An automatic link is its target, written as text and not read as a sentence. The parser takes into it
          // whatever follows without a space, so what it took in beyond ASCII is shown as the text it is.
          for (let i = start; i < end; i += 1) if (text.charCodeAt(i) < 32 || text.charCodeAt(i) > 126) shown[i] = SHOWN_AS_TEXT;
          break;
        }
        case "strong":
        case "em":
        case "del":
          // Shown as emphasised text; the marks themselves are not shown.
          hide(start, end);
          if (node.tokens?.length) inline(node.tokens, start);
          break;
        case "text":
          if (node.tokens?.length) inline(node.tokens, start);
          break;
        default:
          break;
      }
      // Only now is the next token looked for after this one: the tokens nested in this one lie before its end.
      cursor = end;
      at = end;
    }
  };

  /** A block of raw HTML: its text is shown when rendered; its tags, its comments and the inside of script, pre, style
   *  and textarea are not. */
  const htmlBlock = (from: number, to: number): void => {
    let state: "text" | "comment" | "raw" = "text";
    let element = "";
    let at = from;
    for (const line of text.slice(from, to).split("\n")) {
      const stop = at + line.length;
      let i = 0;
      while (i < line.length) {
        if (state === "comment") {
          const close = line.indexOf("-->", i);
          if (close < 0) {
            hide(at + i, stop);
            break;
          }
          hide(at + i, at + close + 3);
          state = "text";
          i = close + 3;
          continue;
        }
        if (state === "raw") {
          const close = line.toLowerCase().indexOf(`</${element}`, i);
          if (close < 0) {
            hide(at + i, stop);
            break;
          }
          const end = line.indexOf(">", close);
          const tagEnd = end < 0 ? line.length : end + 1;
          hide(at + i, at + tagEnd);
          state = "text";
          i = tagEnd;
          continue;
        }
        const lt = line.indexOf("<", i);
        if (lt < 0) break;
        if (line.startsWith("<!--", lt)) {
          hide(at + lt, at + lt + 4);
          state = "comment";
          i = lt + 4;
          continue;
        }
        const tag = /^<(\/?)([A-Za-z][\w-]*)(?=[\s/>])/.exec(line.slice(lt));
        const declaration = /^<![!?]/.test(line.slice(lt, lt + 2));
        if (tag || declaration) {
          const gt = line.indexOf(">", lt);
          const tagEnd = gt < 0 ? line.length : gt + 1;
          hide(at + lt, at + tagEnd);
          if (tag && !tag[1] && RAW_ELEMENTS.has(tag[2].toLowerCase()) && !/\/>\s*$/.test(line.slice(lt, tagEnd))) {
            state = "raw";
            element = tag[2].toLowerCase();
          }
          i = tagEnd;
          continue;
        }
        i = lt + 1; // a `<` that opens nothing is text
      }
      at = stop + 1;
    }
  };

  const block = (node: Parsed): void => {
    const placed = place(node);
    if (!placed) return;
    const { start, end } = placed;
    const raw = node.raw ?? "";
    switch (node.type) {
      case "code": {
        hide(start, end);
        // The parser says which kind of block it is. An indented one may begin with three backticks all the same,
        // and is not a fence left open.
        const fenced = node.codeBlockStyle !== "indented";
        if (fenced) {
          const opening = /^(`{3,}|~{3,})/.exec(raw.trimStart())?.[1];
          const last = raw.trimEnd().split("\n").at(-1)?.trim() ?? "";
          if (!opening || !last.startsWith(opening[0]) || last.length < opening.length || /[^`~]/.test(last)) {
            throw new Error(`unterminated code fence opened at line ${lineOf(start) + 1}`);
          }
        }
        blocks.push({ start, end, lang: fenced ? ((node.lang ?? "").split(/\s+/)[0] ?? "").toLowerCase() : "", body: node.text ?? "" });
        cursor = end;
        return;
      }
      case "html":
        htmlBlock(start, end);
        cursor = end;
        return;
      case "def":
        // A link definition renders nothing. A footnote definition, which the parser reads as one, is rendered at the
        // foot of the page by the renderers that know it, so its text is read.
        if (!/^\s{0,3}\[\^[^\]]+\]:/.test(raw)) hide(start, end);
        cursor = end;
        return;
      case "hr":
        hide(start, end);
        cursor = end;
        return;
      case "list":
      case "blockquote":
        for (const child of node.items ?? node.tokens ?? []) block(child);
        cursor = end;
        return;
      case "list_item":
        for (const child of node.tokens ?? []) block(child);
        cursor = end;
        return;
      case "table":
        for (const cell of [...(node.header ?? []), ...(node.rows ?? []).flat()]) {
          const placed = place(cell);
          if (!placed) continue;
          inline(cell.tokens ?? [], placed.start);
          cursor = Math.max(cursor, placed.end);
        }
        cursor = end;
        return;
      case "paragraph":
      case "heading":
      case "text":
        inline(node.tokens ?? [], start);
        cursor = end;
        return;
      default:
        cursor = end;
    }
  };
  for (const node of marked.lexer(text) as Parsed[]) block(node);

  const covering = new Map<number, number>(); // the first line of a code block → its last line
  for (const item of blocks) {
    const firstLine = lineOf(item.start);
    covering.set(firstLine, Math.max(covering.get(firstLine) ?? -1, lineOf(Math.max(item.start, item.end - 1))));
  }
  const bounds = (line: number): [number, number] => {
    const from = lineStarts[line];
    const lineFeed = text.indexOf("\n", from);
    return [from, lineFeed === -1 ? text.length : lineFeed];
  };
  const view = (line: number, withCode: boolean): string => {
    const [from, to] = bounds(line);
    let out = "";
    for (let index = from; index < to; index += 1) {
      const state = shown[index];
      out += state === SHOWN_AS_TEXT || (withCode && state === SHOWN_AS_CODE) ? text[index] : HIDDEN;
    }
    return out;
  };
  const items: FenceItem[] = [];
  for (let line = 0; line < lineStarts.length; line += 1) {
    const found = blocks.find((item) => lineOf(item.start) === line);
    if (found) {
      items.push({ line: line + 1, info: found.lang, body: found.body, inside: true, shown: "", prose: "", links: [] });
      line = covering.get(line) ?? line;
      continue;
    }
    const [from, to] = bounds(line);
    items.push({ line: line + 1, info: "", body: text.slice(from, to), inside: false, shown: view(line, true), prose: view(line, false), links: linkTargets.filter((link) => from <= link.at && link.at < to).map((link) => link.target) });
  }
  return items;
}

// ---- test titles ----------------------------------------------------------------------------------------------------------

/** A test declaration in a test file: `test(`, `test.only(` or `test.skip(` at any indentation, with its title written
 *  as one string literal that is the whole first argument. A title that is put together from several pieces, or read
 *  from a variable, cannot be read from the file and is not matched. */
export const TEST_TITLE = /^\s*test(?:\.(?:only|skip))?\(\s*(["'`])((?:\\.|(?!\1).)*)\1(?=\s*[,)])/gm;

const SHORT_ESCAPES: Record<string, string> = { n: "\n", r: "\r", t: "\t", b: "\b", f: "\f", v: "\v" };

/** The title as node reports it, from the text between the quotes of its string literal: the escape sequences of a
 *  JavaScript string are decoded, and a line continuation is nothing. A backslash before anything else stands for the
 *  character that follows it. */
export function testTitle(literal: string): string {
  let out = "";
  for (let i = 0; i < literal.length; i += 1) {
    const char = literal[i];
    if (char !== "\\") {
      out += char;
      continue;
    }
    const next = literal[i + 1];
    if (next === undefined) {
      out += "\\";
      break;
    }
    // A line continuation: the backslash and the line terminator it escapes are both nothing.
    if (next === "\n") {
      i += 1;
      continue;
    }
    if (next === "\r") {
      i += literal[i + 2] === "\n" ? 2 : 1;
      continue;
    }
    const hex = (from: number, length: number) => literal.slice(i + from, i + from + length);
    if (next === "x" && /^[0-9a-fA-F]{2}$/.test(hex(2, 2))) {
      out += String.fromCharCode(parseInt(hex(2, 2), 16));
      i += 3;
    } else if (next === "u" && literal[i + 2] === "{" && /^[0-9a-fA-F]+$/.test(literal.slice(i + 3, literal.indexOf("}", i + 3)))) {
      out += String.fromCodePoint(parseInt(literal.slice(i + 3, literal.indexOf("}", i + 3)), 16));
      i = literal.indexOf("}", i + 3);
    } else if (next === "u" && /^[0-9a-fA-F]{4}$/.test(hex(2, 4))) {
      out += String.fromCharCode(parseInt(hex(2, 4), 16));
      i += 5;
    } else if (next === "0" && !/[0-9]/.test(literal[i + 2] ?? "")) {
      out += "\0";
      i += 1;
    } else if (SHORT_ESCAPES[next] !== undefined) {
      out += SHORT_ESCAPES[next];
      i += 1;
    } else {
      out += next;
      i += 1;
    }
  }
  return out;
}

// ---- citations ------------------------------------------------------------------------------------------------------------

/** A cited test: `测试 `<title>`` , the title in one or two backticks. */
export const CITATION = /测试[ \u00a0](`+)([^`\n]+)\1(?!`)/g;
/** More titles of the same citation, each after an enumeration comma or a conjunction that joins two titles:
 *  测试 `a`、`b`, `c`, 测试 `a` 与 `b`. */
const CITATION_MORE = /^[ \t]*(?:[、,，]| or |与|和|及|以及)[ \t]*(`+)([^`\n]+)\1(?!`)/;

/** Every citation of a text, the titles of a list included: a renamed test must be noticed wherever it is named.
 *  `index` is where a title starts. */
export function citations(text: string): Array<{ title: string; index: number }> {
  const found: Array<{ title: string; index: number }> = [];
  for (const match of text.matchAll(CITATION)) {
    found.push({ title: match[2], index: match.index + match[0].indexOf(match[2]) });
    let rest = text.slice(match.index + match[0].length);
    for (let more = CITATION_MORE.exec(rest); more; more = CITATION_MORE.exec(rest)) {
      found.push({ title: more[2], index: text.length - rest.length + more[0].indexOf(more[2]) });
      rest = rest.slice(more[0].length);
    }
  }
  return found;
}

/** Every test title a text cites. */
export function citedTitles(text: string): string[] {
  return citations(text).map((citation) => citation.title);
}

// ---- rule 11: a claim names its test in the same clause ---------------------------------------------------------------

const META_FILES = new Set(["references/skill-maintenance.md", "validation/README.md", "CHANGELOG.md"]);
/** Words with which a sentence says that a behaviour was tested. */
const CLAIM_WORDS = [
  "已由验证测试确认",
  "已验证",
  "已被验证",
  "已经验证",
  "已确认",
  "已测试",
  "实测确认",
  "验证过",
  "测试固定",
  "由测试固定",
  "已由测试",
  "已由测试证实",
  "已被测试证实",
  "测试确认",
  "钉住",
  "已核验",
  "核验过",
  "经测试验证",
  "经测试",
  "已通过测试",
  "测试已通过",
  "实测过",
  "测试证明",
  "测试验证",
  "测试覆盖",
  "测试已覆盖",
  "测试过了",
  "已经过测试",
  "验证了",
  "确认过",
  "有测试",
  "测试证实",
  "做过测试",
  "有单元测试",
];
// Two forms that would otherwise catch ordinary words: `测试过程` (the testing process) and `测试过后` (after the
// testing), and `预测` (to predict), read as `测过`.
const CLAIM_TEST_GUO = "测\\p{Default_Ignorable_Code_Point}*试\\p{Default_Ignorable_Code_Point}*过(?!程|后)";
/** What ends the text right before a claim word when the sentence takes the claim back: `未经测试`, `没有验证过`,
 *  `没测试`, `不经过测试`, `未有测试覆盖`. It is read off the text in front of the match, not as a lookbehind on the
 *  pattern: a lookbehind sees one character, and the match is not always the word the sentence negates (`没有实测过`
 *  negates the whole word, while `测过` inside it would start after an ordinary character). The leftmost match wins,
 *  so the negated word is the match, and what lies inside it is not read again. */
const NEGATION_BEFORE = /(?:尚未|从未|不曾|未经|并未|未必|无需|无须|未有|没有|没|未|不)$/;
// A default-ignorable character inside the word (a zero-width space, a joiner, a byte-order mark, a variation
// selector, a combining grapheme joiner) must not hide it from the rule, and the match must still report the line it
// is on, so the characters are allowed for rather than removed.
const joinTolerant = (word: string) => [...word].join("\\p{Default_Ignorable_Code_Point}*");
// The `u` flag is what makes a Unicode escape of a format character match; without it no claim would match.
const CLAIM = new RegExp(`(?:${[...CLAIM_WORDS.map(joinTolerant), CLAIM_TEST_GUO, `(?<!本主题的)${joinTolerant("验证测试")}`].join("|")})`, "gu");
/** A clause ends at one of these, or at the end of the line. */
const CLAUSE_MARKS = ["。", "；", "！", "？", "|", ";", "!", "?"];
export function isMetaFile(rel: string): boolean {
  return META_FILES.has(rel);
}

/** Every clause of the prose that says a behaviour was tested without naming a test in that clause. Only the text a
 *  reader is shown counts, on both sides: a claim hidden in a comment is no claim, and a title hidden in one is no
 *  evidence. A quoted passage is read like any other text, so a claim word between quotes is a claim; a word that is
 *  only mentioned belongs in a code span. */
export function claimProblems(items: FenceItem[], isMeta = false): Array<{ line: number; message: string }> {
  const problems: Array<{ line: number; message: string }> = [];
  if (isMeta) return problems; // the files that describe the test suite discuss the phrase itself
  for (const item of items) {
    if (item.inside) continue;
    for (const match of item.prose.matchAll(CLAIM)) {
      // A claim the sentence takes straight back is no claim.
      if (NEGATION_BEFORE.test(item.prose.slice(0, match.index))) continue;
      const bounds = CLAUSE_MARKS.map((mark) => [item.prose.lastIndexOf(mark, match.index), item.prose.indexOf(mark, match.index)]);
      const start = Math.max(-1, ...bounds.map(([before]) => before)) + 1;
      const end = Math.min(item.prose.length, ...bounds.map(([, after]) => (after === -1 ? item.prose.length : after)));
      if (citedTitles(item.shown.slice(start, end)).length > 0) continue;
      problems.push({ line: item.line, message: `says ${match[0]} without naming the test in the same clause` });
    }
  }
  return problems;
}

// ---- rule 12: a named test file comes with tests of that file -----------------------------------------------------------

/** A test file named in a code span, with whatever directory is written in front of it. */
const TEST_FILE_SPAN = /`([\w./\\-]*\.test\.ts)`/g;
/** A test file named as plain text. */
const TEST_FILE_BARE = /(?<![\w./\\-])[\w./\\-]*\.test\.ts(?![\w-])/g;
/** A test file that is only the target of a link: the reader reaches it without seeing its name. The target is the
 *  one the parser read, without the `#` part that follows it. A target with a scheme of its own, or one starting with
 *  `//`, leads somewhere else: a test file of another repository is not one of this suite. */
const TEST_FILE_TARGET = /^([^\s#)]*\.test\.ts)(?:[?#].*)?$/;
const REMOTE_TARGET = /^(?:[a-z][a-z0-9+.-]*:|\/\/)/i;
const TEST_DIR = "validation/src";

/** Where a written path to a test file leads, with `.` and `..` resolved and backslashes read as separators: the
 *  file name when it is a test file of this suite, written under validation/src or without a directory; undefined
 *  when the path leads elsewhere, and null when no test file of that name exists. Leading `../` is how a document
 *  links to the suite from its own directory and is not held against the path. */
function testFileAt(path: string, testFiles: ReadonlySet<string>): string | null | undefined {
  const segments: string[] = [];
  for (const segment of path.replaceAll("\\", "/").split("/")) {
    if (segment === "" || segment === ".") continue;
    if (segment === "..") segments.pop();
    else segments.push(segment);
  }
  const file = segments.pop() ?? "";
  while (segments[0] === "..") segments.shift();
  const directory = segments.join("/");
  if (directory !== "" && directory !== TEST_DIR) return undefined;
  return testFiles.has(file) ? file : null;
}

/** A test file named in the prose has to come with a test of that file: every cited title must belong to one of the
 *  files named on the same line, a path to a test file has to be the one under validation/src and name a file that
 *  exists, and a line that names a file and no test is a pointer the reader would have to follow by searching. A
 *  file is named by a code span, as plain text, or as the target of a link. What a reader is not shown (a comment,
 *  an attribute) names nothing, and a title whose only file is written there is reported as well. The template's
 *  header line (the first line of the document after its title) names its sources and is exempt. */
export function testFileProblems(
  items: FenceItem[],
  titleToFile: ReadonlyMap<string, string>,
  options: { isMeta: boolean; fileLevelAllowed: boolean; testFiles?: ReadonlySet<string> },
): Array<{ line: number; message: string }> {
  if (options.isMeta || options.fileLevelAllowed) return [];
  // The header exemption belongs to a document that has a title on its first line; a line that merely looks like the
  // header is body text everywhere else.
  const titled = items.some((item) => !item.inside && item.line === 1 && item.body.startsWith("# "));
  const header = titled ? items.find((item) => !item.inside && item.line > 1 && item.body.trim() !== "") : undefined;
  const problems: Array<{ line: number; message: string }> = [];
  for (const item of items) {
    if (item.inside) continue;
    if (item === header && /^>\s*适用/.test(item.body) && /核对来源/.test(item.body)) continue;
    const written = [
      ...[...item.shown.matchAll(TEST_FILE_SPAN)].map((match) => match[1]),
      ...[...item.prose.matchAll(TEST_FILE_BARE)].map((match) => match[0]),
      ...item.links.flatMap((target) => (REMOTE_TARGET.test(target) ? [] : TEST_FILE_TARGET.exec(target)?.slice(1) ?? [])),
    ];
    const titles = citedTitles(item.shown);
    if (written.length === 0) {
      // A file named only where the reader cannot see it leaves the reader a title and no file to find it in.
      const rawNames = [...new Set([...[...item.body.matchAll(TEST_FILE_SPAN)].map((match) => match[1]), ...[...item.body.replace(/`[^`\n]*`/g, "").matchAll(TEST_FILE_BARE)].map((match) => match[0])])];
      const hidden = rawNames.filter((path) => !written.includes(path));
      if (hidden.length > 0) for (const title of titles) problems.push({ line: item.line, message: `cites "${title}": the file named on this line (${hidden.join(", ")}) is not shown to the reader` });
      continue;
    }
    const named = new Set<string>();
    for (const path of written) {
      const file = testFileAt(path, options.testFiles ?? new Set(titleToFile.values()));
      if (file === undefined) problems.push({ line: item.line, message: `names ${path}: test files live under ${TEST_DIR}/` });
      else if (file === null) problems.push({ line: item.line, message: `names ${path}: there is no test file of that name under ${TEST_DIR}/` });
      else named.add(file);
    }
    if (titles.length === 0) {
      problems.push({ line: item.line, message: `names ${[...new Set(written)].join(", ")} without naming a test` });
      continue;
    }
    for (const title of titles) {
      if (!named.has(titleToFile.get(title) ?? "")) {
        problems.push({ line: item.line, message: named.size === 0 ? `cites "${title}": no test file named on this line holds it` : `cites "${title}", which is not in ${[...named].join(", ")}` });
      }
    }
  }
  return problems;
}

// ---- rule 1: a snippet may only miss what another block of the same document declares ---------------------------------

/** True when a `/` at this point of `code` starts a regular-expression literal rather than division: after an
 *  operator, an opening bracket, the start of the input, or one of the words after which no value can follow. */
function regexCanStart(code: string): boolean {
  const before = code.replace(/\s+$/, "");
  const last = before.at(-1);
  if (last === undefined) return true;
  if (last === ")") {
    // `if (cond) /re/`: the bracket closes the header of a control statement, not a call or a grouping.
    let depth = 0;
    for (let i = before.length - 1; i >= 0; i -= 1) {
      if (before[i] === ")") depth += 1;
      else if (before[i] === "(" && (depth -= 1) === 0) return /(?:^|[^\w$.])(?:if|while|for|with)$/.test(before.slice(0, i).replace(/\s+$/, ""));
    }
    return false;
  }
  // `x++ / 2`: a postfix operator leaves a value. A semicolon ends a statement, so after one a `/` starts a
  // regular expression, as it does at the start of the input.
  if (/[)\]},.]/.test(last) || before.endsWith("++") || before.endsWith("--")) return false;
  if (/[\w$]/.test(last)) {
    // `a.return / 2`: a property named like a keyword is still a value.
    return /(?:^|[^\w$.])(?:return|typeof|case|in|of|new|delete|void|throw|instanceof|do|else|yield|await|default)$/.test(before);
  }
  return true;
}

/** The code of `body` with comments and the inside of string literals, template-literal text and regular-expression
 *  literals blanked out (line breaks kept, `${…}` kept as code), so that a declaration mentioned in a comment or a
 *  string is not taken for one, and a brace or a comment mark inside a literal does not count as either. */
export function codeOnly(body: string): string {
  let out = "";
  const blank = (text: string) => text.replace(/[^\n]/g, " ");
  let i = 0;
  while (i < body.length) {
    if (body.startsWith("//", i)) {
      const end = body.indexOf("\n", i);
      const stop = end < 0 ? body.length : end;
      out += blank(body.slice(i, stop));
      i = stop;
    } else if (body.startsWith("/*", i)) {
      const end = body.indexOf("*/", i + 2);
      const stop = end < 0 ? body.length : end + 2;
      out += blank(body.slice(i, stop));
      i = stop;
    } else if (body[i] === "/" && regexCanStart(out)) {
      // A regular-expression literal: `//` and `/*` inside it are not comments, `}` inside it is not a brace.
      let j = i + 1;
      let inClass = false;
      while (j < body.length && body[j] !== "\n") {
        if (body[j] === "\\") {
          j += 2;
        } else if (body[j] === "[") {
          inClass = true;
          j += 1;
        } else if (body[j] === "]") {
          inClass = false;
          j += 1;
        } else if (body[j] === "/" && !inClass) {
          j += 1;
          while (j < body.length && /[\w$]/.test(body[j])) j += 1; // the flags
          break;
        } else {
          j += 1;
        }
      }
      const closed = j <= body.length && j > i + 1 && body[j - 1] !== "\n";
      out += closed ? "/" + blank(body.slice(i + 1, j - 1)) + body.slice(j - 1, j) + blank(body.slice(j, j)) : "/";
      i = closed ? j : i + 1;
    } else if (body[i] === '"' || body[i] === "'" || body[i] === "`") {
      const quote = body[i];
      let inner = "";
      let j = i + 1;
      while (j < body.length && body[j] !== quote) {
        if (body[j] === "\\") {
          inner += "  ";
          j += 2;
        } else if (quote === "`" && body.startsWith("${", j)) {
          let depth = 1;
          let k = j + 2;
          while (k < body.length && depth > 0) {
            if (body[k] === "{") depth += 1;
            else if (body[k] === "}") depth -= 1;
            k += 1;
          }
          inner += "${" + codeOnly(body.slice(j + 2, k - 1)) + "}";
          j = k;
        } else {
          inner += body[j] === "\n" ? "\n" : " ";
          j += 1;
        }
      }
      out += quote + inner + (j < body.length ? quote : "");
      i = j + 1;
    } else {
      out += body[i];
      i += 1;
    }
  }
  return out;
}

/** The identifiers a binding pattern binds: `a`, `{ left, right: r }`, `[first, ...rest]`. A key (`right: r`,
 *  `"k": r`, `[computed]: r`) and a default value (`{ timeout = 1000 }`) are not bindings. */
export function targetNames(target: string): string[] {
  const names: string[] = [];
  let i = 0;
  while (i < target.length) {
    const ch = target[i];
    if (ch === '"' || ch === "'" || ch === "`") {
      const end = target.indexOf(ch, i + 1);
      i = end < 0 ? target.length : end + 1;
    } else if (ch === "[") {
      let depth = 0;
      let close = i;
      for (; close < target.length; close += 1) {
        if (target[close] === "[") depth += 1;
        else if (target[close] === "]") {
          depth -= 1;
          if (depth === 0) break;
        }
      }
      // `[expr]: local` is a computed key; `[a, b]` is a nested pattern.
      i = /^\s*:/.test(target.slice(close + 1)) ? close + 1 : i + 1;
    } else if (ch === "=") {
      let depth = 0;
      let j = i + 1;
      for (; j < target.length; j += 1) {
        const c = target[j];
        if ("([{".includes(c)) depth += 1;
        else if (")]}".includes(c)) {
          if (depth === 0) break;
          depth -= 1;
        } else if (c === "," && depth === 0) break;
      }
      i = j;
    } else {
      const identifier = /^[A-Za-z_$][\w$]*/.exec(target.slice(i))?.[0];
      if (!identifier) {
        i += 1;
        continue;
      }
      // `key: local` binds `local`, not `key`.
      if (/^\s*:/.test(target.slice(i + identifier.length))) i += identifier.length;
      else {
        names.push(identifier);
        i += identifier.length;
      }
    }
  }
  return names;
}

/** The top-level statements of `code`: a statement ends at a semicolon, or at the closing brace that brings the depth
 *  back to zero, unless it is a binding statement or an import (an initializer may hold braces and more declarators). */
export function topLevelStatements(code: string): string[] {
  const out: string[] = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < code.length; i += 1) {
    const ch = code[i];
    if ("([{".includes(ch)) depth += 1;
    else if (")]}".includes(ch)) {
      depth -= 1;
      // A binding statement, and an import with its braces, ends at its semicolon, not at a closing brace.
      const binding = /^\s*(?:(?:export|declare)\s+)?(?:(?:const|let|var)\b|import\b)/.test(code.slice(start, i + 1));
      if (depth === 0 && ch === "}" && !binding) {
        out.push(code.slice(start, i + 1));
        start = i + 1;
      }
    } else if (depth === 0 && ch === ";") {
      out.push(code.slice(start, i));
      start = i + 1;
    }
  }
  out.push(code.slice(start));
  return out.map((statement) => statement.trim()).filter((statement) => statement !== "");
}

const DECLARATION_HEAD =
  /^(?:export\s+)?(?:declare\s+)?(?:default\s+)?(?:abstract\s+)?(async\s+function\s*\*?|function\s*\*?|class|interface|type|const|let|var|enum)\s+([\s\S]*)$/;

/** "hoists": a function declaration, a type, an interface or an import, usable wherever the block sits in the
 *  document. "value": const, let, var, class or enum, whose declaration has to come first. */
export type DeclarationKind = "hoists" | "value";

/** The target of a declarator: everything before the `=` that initializes it, the `=` inside a pattern's default
 *  value or a type's braces does not count. */
function targetOf(declarator: string): string {
  let depth = 0;
  for (let k = 0; k < declarator.length; k += 1) {
    const ch = declarator[k];
    if ("([{".includes(ch)) depth += 1;
    else if (")]}".includes(ch)) depth -= 1;
    else if (ch === "=" && depth === 0) return declarator.slice(0, k);
  }
  return declarator;
}

/** Every name a block brings into module scope, with what it is. Only top-level declarations count, and only those in
 *  code: a name declared inside a function body, a block, a comment, a string or a regular-expression literal is not
 *  in scope for another block. */
export function declaredNames(body: string): Map<string, DeclarationKind> {
  const names = new Map<string, DeclarationKind>();
  const add = (name: string | undefined, kind: DeclarationKind) => {
    // A malformed import gives a clause that is no identifier: nothing is declared then, and the name is never read.
    if (name && /^[\p{ID_Start}$_][\p{ID_Continue}$\u200C\u200D]*$/u.test(name) && !names.has(name)) names.set(name, kind);
  };
  for (const statement of topLevelStatements(codeOnly(body))) {
    const text = statement.trim();
    const imported = /^import\s+(type\s+)?([\s\S]*?)\sfrom\s*["'`]/.exec(text);
    if (imported) {
      const clause = imported[2];
      const braces = /\{([^}]*)\}/.exec(clause);
      if (braces) {
        for (const item of braces[1].split(",")) add(item.trim().replace(/^type\s+/, "").split(/\s+as\s+/).pop(), "hoists");
      }
      for (const part of clause.replace(/\{[^}]*\}/, "").split(",")) add(part.trim().replace(/^\*\s+as\s+/, ""), "hoists");
      continue;
    }
    const head = DECLARATION_HEAD.exec(text);
    if (!head) continue;
    const keyword = head[1].replace(/^async\s/, "").replace(/\s*\*$/, "");
    if (keyword === "const" || keyword === "let" || keyword === "var") {
      // const a = 1, { b } = o, c = fn(1, 2); the declarators are separated by commas outside every bracket.
      let nested = 0;
      let declarator = "";
      const take = () => {
        const target = targetOf(declarator).trim();
        // `name: Type = …` binds `name`; only a pattern needs its identifiers read one by one.
        if (target.startsWith("{") || target.startsWith("[")) for (const name of targetNames(target)) add(name, "value");
        else add(/^([A-Za-z_$][\w$]*)/.exec(target)?.[1], "value");
        declarator = "";
      };
      for (const ch of head[2]) {
        if ("([{".includes(ch)) nested += 1;
        else if (")]}".includes(ch)) nested -= 1;
        if (ch === "," && nested === 0) take();
        else declarator += ch;
      }
      take();
    } else {
      const name = /^([A-Za-z_$][\w$]*)/.exec(head[2])?.[1];
      add(name, keyword === "class" || keyword === "enum" ? "value" : "hoists");
    }
  }
  return names;
}

/** A compiler diagnostic of one code block; line and column are 1-based. */
export interface Diagnostic {
  code: number;
  message: string;
  line: number;
  column: number;
}

export interface BlockInfo {
  /** The document's path, the same string for the blocks of one document. */
  file: string;
  rel: string;
  /** The document line of the block's fence. */
  line: number;
  body: string;
}

export type BlockVerdict = "complete" | "snippet" | "error";

// Error codes of a snippet: TS2304 and TS2552 name the missing identifier. TS2448 / TS2454 (used before its
// declaration) are never a snippet: the code would throw at run time.
const MISSING_NAME_CODES = new Set([2304, 2552]);
/** The name as a whole word. `$` is a word character in JavaScript and the end-of-input anchor in a regex, so it is escaped. */
const word = (name: string) => new RegExp(`(?<![\\w$])${name.replaceAll("$", "\\$")}(?![\\w$])`);

/** What each block is, given the diagnostics the compiler reported for it. A block with no error is complete; one whose
 *  only errors are names another block of the same document declares is a snippet; anything else is an error. A value
 *  (const, let, var, class, enum) declared in a later block does not count: pasted in document order, the code would
 *  throw. A parameter without a type annotation is excused only when its own annotation names such a borrowed type. */
export function classifyBlocks(blocks: BlockInfo[], diagnosticsOf: (block: BlockInfo) => Diagnostic[]): Array<{ block: BlockInfo; verdict: BlockVerdict; problems: string[] }> {
  return blocks.map((block, index) => {
    const diagnostics = diagnosticsOf(block);
    const elsewhere = new Map<string, DeclarationKind>();
    const declaredBelow = new Map<string, number>();
    for (const [otherIndex, other] of blocks.entries()) {
      if (otherIndex === index || other.file !== block.file) continue;
      for (const [name, kind] of declaredNames(other.body)) {
        if (kind === "value" && otherIndex > index) declaredBelow.set(name, other.line);
        else if (!elsewhere.has(name)) elsewhere.set(name, kind);
      }
    }
    const real = diagnostics.filter((diagnostic) => {
      if (MISSING_NAME_CODES.has(diagnostic.code)) {
        const name = /^Cannot find name '([^']+)'/.exec(diagnostic.message)?.[1];
        if (name && elsewhere.has(name)) return false;
      }
      if (diagnostic.code === 7006) {
        // The annotation runs from the parameter's colon up to the comma or bracket that ends the parameter: a comma
        // between angle brackets, as in Map<string, Shape>, is inside it, so a `<` is taken as the start of a whole
        // bracket group rather than as one more character. The compiler reports the parameter at its name, and an
        // annotation on an earlier or a later parameter of the same line does not vouch for this one. The line is read
        // without its comments and string contents: `(value /*: Shape*/)` has no annotation.
        const from = codeOnly(block.body).split("\n")[diagnostic.line - 1]?.slice(diagnostic.column - 1) ?? "";
        const colon = /^[^,)=]*?:\s*/.exec(from)?.[0];
        const own = colon === undefined ? "" : (from.slice(colon.length).match(/^(?:<[^<>]*>|[^,)=])*/) ?? [""])[0];
        if ([...elsewhere.keys()].some((name) => word(name).test(own))) return false;
      }
      return true;
    });
    if (real.length === 0) return { block, verdict: diagnostics.length === 0 ? "complete" : "snippet", problems: [] };
    const problems = real.map((diagnostic) => {
      const name = /^Cannot find name '([^']+)'/.exec(diagnostic.message)?.[1];
      const below =
        name && declaredBelow.has(name)
          ? ` (it is declared in the block at line ${declaredBelow.get(name)}, below this one: move that block up, or make it a function)`
          : "";
      return `code block: TS${diagnostic.code} ${diagnostic.message}${below}`;
    });
    return { block, verdict: "error", problems };
  });
}
