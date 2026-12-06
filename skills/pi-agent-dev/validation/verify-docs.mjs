#!/usr/bin/env node
// Verifies that every claim in this skill's documents still type-checks against the installed pi packages,
// and that the documents link only to files that exist.
//
//   cd validation && npm install && node verify-docs.mjs                       # every document
//   cd validation && node verify-docs.mjs ../references/pitfalls.md [more.md]   # only these documents
//
// Checks
//   1. fenced ```ts blocks compile against the packages in validation/node_modules
//        - a block with no errors is a complete example
//        - a block whose only errors are names that another block of the same document declares is a snippet and
//          is still checked for imports, exports and property access on typed values. What counts as declared is
//          read from the code only (not from comments or strings) at the top level: a function, a type, an interface
//          or an import wherever its block sits; a const, let, var, class or enum only from a block above. A name
//          declared nowhere, a value declared below, and a use before its declaration are errors
//        - a block whose first line is a comment containing 反例 or ✗/❌ shows a mistake on purpose.
//          Without error codes in that comment the mistake must compile: the compiler cannot catch it, so only
//          the document can. With codes, as in "反例 TS2367 TS2339", the block must produce exactly those errors
//   2. relative links resolve to files, and #anchors to headings
//   3. ```json blocks parse
//   4. every versioned `@earendil-works/<pkg>@<spec>` equals the baseline; ranges, tags and prereleases fail.
//      validation/package.json, the installed pi-coding-agent and its typebox dependency must agree too
//   5. scenario and reference documents follow the template in references/skill-maintenance.md
//        (header line, required sections, a table of contents when longer than 300 lines)
//   6. SKILL.md has a frontmatter with name and description, and both state the baseline
//   7. the baseline version is written only where an upgrade has to edit it
//   8. cited tests exist: every title that follows 测试 is a test name in validation/src/*.test.ts, each title of a
//      list included (测试 `a`、`b`, 测试 `a` 与 `b`), so a renamed test is noticed wherever it is named; a test file
//      named where a title is needed is an error
//   9. code that a document prints and a test fixture runs is the same code (PRINTED_FIXTURES below)
//  10. a complete example that creates a session shows agentDir and settingsManager/resourceLoader unless the line
//      above calls it a 本机 experiment, and a block with three or four of the five no* switches names the rest
//  11. a clause that says a behaviour was tested (已由验证测试确认, 已验证, 已确认, 已核验, 经测试, 实测过, …) names the
//      test it means, by exact title, in the same clause. A clause ends at 。；！？| ; ! ?. Only what a reader is shown
//      counts, on both sides: code, an HTML comment, the attributes of a tag, the inside of script and style, the
//      target and title of a link and an image are not prose, and a title written there is no evidence. The text of
//      pre and of a footnote definition is prose, like any other.
//      What a reader is shown is read off the document with the Markdown parser that the installed pi package pins
//      (marked); a default-ignorable character inside a word does not hide it; a quoted passage is a claim like any other text,
//      unless the sentence calls it a mention of the phrase (「已验证」这个词). This proves the test exists, not that
//      it proves the sentence: that stays a review task
//  12. a line that names a test file also names tests by exact title, and every cited title belongs to one of the
//      files named on that line, so the reader never has to search. A file is named with or without backticks, as the
//      text of a link, or as the target of a link; a path to a test file has to lead to validation/src (leading ../
//      allowed) and to name a file that exists; a title whose only file is written where the reader cannot see it is
//      reported. Exempt: the template's header line (the first line after the title, in a document that starts with a
//      title), the three meta files, and the migration document, which may cite a file on its own
//  The rules that read a document (1's notion of a snippet, 11 and 12) are pure functions in src/verify-docs-rules.ts,
//  and src/35-verify-docs-rules.test.ts hands them the documents that must be rejected and the ones that must not.
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { citations, claimProblems, classifyBlocks, isMetaFile, splitFences, testFileProblems, testTitle, TEST_TITLE, withLineFeeds } from "./src/verify-docs-rules.ts";

const validationDir = dirname(fileURLToPath(import.meta.url));
/** A file as text, with line feeds only: a document checked out with Windows line ends is checked like any other. */
const readText = (path) => withLineFeeds(readFileSync(path, "utf8"));
const skillRoot = resolve(validationDir, "..");

const problems = [];
const fail = (message) => problems.push(message);
/** The document as a reader sees it. An unterminated fence, or a stretch of it that could not be placed, is a
 *  problem of that document, not a crash of the run; in both cases the rules would read less than the reader sees. */
const fencesOf = (text, rel) => {
  const problems = [];
  try {
    const items = splitFences(text, problems);
    for (const problem of problems) fail(`${rel}: ${problem}`);
    return items;
  } catch (error) {
    fail(`${rel}: ${error.message}`);
    return [];
  }
};

function walk(dir, skip, out = []) {
  for (const entry of readdirSync(dir)) {
    const path = join(dir, entry);
    if (skip.has(entry)) continue;
    if (statSync(path).isDirectory()) walk(path, skip, out);
    else out.push(path);
  }
  return out;
}

// ---- 0. baseline: the manifest declares it, the installed package must match it ------------------------------------
const manifest = JSON.parse(readText(join(validationDir, "package.json")));
const baseline = manifest.dependencies["@earendil-works/pi-coding-agent"];
if (typeof baseline !== "string" || !/^\d+\.\d+\.\d+$/.test(baseline)) fail(`validation/package.json: @earendil-works/pi-coding-agent must be pinned to an exact version, found ${baseline}`);
for (const [name, version] of Object.entries(manifest.dependencies)) {
  if (name.startsWith("@earendil-works/") && version !== baseline) fail(`validation/package.json: ${name} is pinned to ${version}, not to the baseline ${baseline}`);
}
const installedPackageDir = join(validationDir, "node_modules", "@earendil-works", "pi-coding-agent");
if (!existsSync(join(installedPackageDir, "package.json"))) {
  console.log("validation/node_modules is missing or incomplete: run `npm install` in validation/ first");
  process.exit(1);
}
const installed = JSON.parse(readText(join(installedPackageDir, "package.json")));
if (installed.version !== baseline) fail(`installed @earendil-works/pi-coding-agent is ${installed.version}; the documents are written for ${baseline}`);
if (installed.dependencies?.typebox !== manifest.dependencies.typebox) {
  fail(`validation/package.json pins typebox@${manifest.dependencies.typebox}, but pi-coding-agent@${installed.version} depends on typebox@${installed.dependencies?.typebox}`);
}
const escapeRegExp = (text) => text.replaceAll(".", "\\.");

// ---- tests the documents cite ----------------------------------------------------------------------------------------
const testFiles = new Set();
const testNames = new Set();
const titleToFile = new Map();
for (const name of readdirSync(join(validationDir, "src"))) {
  if (!name.endsWith(".test.ts")) continue;
  testFiles.add(name);
  for (const match of readText(join(validationDir, "src", name)).matchAll(TEST_TITLE)) {
    const title = testTitle(match[2]);
    testNames.add(title);
    if (!titleToFile.has(title)) titleToFile.set(title, name);
  }
}

const DECLARATION_START = /^(?:export\s+)?(?:default\s+)?(?:async\s+)?(?:function|class|interface|type|const|let|enum)\s+([A-Za-z_$][\w$]*)/;
const TS_LANGUAGES = new Set(["ts", "typescript"]);
// A counter-example starts with a comment that says so; the same comment may list the error codes it must produce.
const NEGATIVE_MARKER = /^\s*(\/\/|\/\*| \*)\s*.*(反例|✗|❌)/u;

function slugify(heading) {
  return heading
    .trim()
    .toLowerCase()
    .replace(/`/g, "")
    .replace(/[^\p{L}\p{N}\s_-]/gu, "")
    .replace(/\s/g, "-");
}

function headings(text) {
  // This document is not the one being checked; its own pass reports an unterminated fence.
  const itemsOf = () => {
    try {
      return splitFences(text);
    } catch {
      return [];
    }
  };
  const slugs = new Set();
  const seen = new Map();
  for (const item of itemsOf()) {
    if (item.inside) continue;
    const match = /^\s{0,3}#{1,6}\s+(.+?)\s*#*\s*$/.exec(item.body);
    if (!match) continue;
    const base = slugify(match[1]);
    const count = seen.get(base) ?? 0;
    seen.set(base, count + 1);
    slugs.add(count === 0 ? base : `${base}-${count}`);
  }
  return slugs;
}

// Without arguments every document is checked. With arguments, only the named ones, resolved from the current directory.
const requested = new Set(process.argv.slice(2).map((argument) => resolve(argument)));
const allMarkdownFiles = walk(skillRoot, new Set(["node_modules", ".git"])).filter((path) => path.endsWith(".md") && !path.includes("/validation/node_modules/"));
const markdownFiles = requested.size === 0 ? allMarkdownFiles : allMarkdownFiles.filter((path) => requested.has(path));
for (const path of requested) {
  if (!markdownFiles.includes(path)) fail(`not a markdown file in this skill: ${relative(skillRoot, path)}`);
}
const anchorCache = new Map();
const anchorsOf = (path) => {
  if (!anchorCache.has(path)) anchorCache.set(path, headings(readText(path)));
  return anchorCache.get(path);
};
const lineOf = (text, index) => text.slice(0, index).split("\n").length;

// ---- 1. collect code blocks ---------------------------------------------------------------------------------------------
const workDir = mkdtempSync(join(tmpdir(), "pi-agent-dev-docs-"));
symlinkSync(join(validationDir, "node_modules"), join(workDir, "node_modules"), "dir");
writeFileSync(join(workDir, "package.json"), '{ "type": "module" }');
writeFileSync(
  join(workDir, "tsconfig.json"),
  JSON.stringify({
    compilerOptions: {
      target: "ES2024",
      lib: ["ES2024"],
      module: "NodeNext",
      moduleResolution: "NodeNext",
      strict: true,
      verbatimModuleSyntax: true,
      esModuleInterop: true,
      skipLibCheck: true,
      noEmit: true,
      allowImportingTsExtensions: true,
      types: [],
    },
    include: ["**/*.ts"],
  }),
);

const stats = { files: markdownFiles.length, tsBlocks: 0, complete: 0, fragments: 0, negativeCompiles: 0, negativeFails: 0, jsonBlocks: 0, links: 0 };
const blocks = []; // { file, rel, line, name, body, prose }
const negatives = []; // { rel, line, name, expected: number[] }
let blockIndex = 0;
for (const file of markdownFiles) {
  const text = readText(file);
  const rel = relative(skillRoot, file);
  let prose = ""; // the nearest line of prose above the current fence
  for (const item of fencesOf(text, rel)) {
    if (!item.inside) {
      if (item.body.trim() !== "") prose = item.body;
      continue;
    }
    if (TS_LANGUAGES.has(item.info)) {
      stats.tsBlocks += 1;
      const firstLine = item.body.split("\n")[0] ?? "";
      if (NEGATIVE_MARKER.test(firstLine)) {
        const expected = [...new Set((firstLine.match(/TS\d{4,5}/g) ?? []).map((code) => Number(code.slice(2))))].sort((a, b) => a - b);
        const name = `negative-${String(negatives.length).padStart(4, "0")}.ts`;
        writeFileSync(join(workDir, name), `${item.body}\nexport {};\n`);
        negatives.push({ rel, line: item.line, name, expected });
        if (expected.length === 0) stats.negativeCompiles += 1;
        else stats.negativeFails += 1;
        continue;
      }
      const name = `block-${String(blockIndex++).padStart(4, "0")}.ts`;
      // `export {}` keeps every block a module, so declarations in different blocks never collide.
      writeFileSync(join(workDir, name), `${item.body}\nexport {};\n`);
      blocks.push({ file, rel, line: item.line, name, body: item.body, prose });
    } else if (item.info === "json") {
      stats.jsonBlocks += 1;
      try {
        JSON.parse(item.body);
      } catch (error) {
        fail(`${rel}:${item.line} invalid JSON block: ${error.message}`);
      }
    }
  }
}

// Run from inside workDir so tsc prints paths relative to it, whatever the compiler version. tsc rejects a project
// without input files (TS18003), and when the requested documents hold no ts block there is nothing to compile.
const toCompile = blocks.length + negatives.length > 0;
const tsc = toCompile
  ? spawnSync(process.execPath, [join(validationDir, "node_modules", "typescript", "bin", "tsc"), "--pretty", "false", "-p", "tsconfig.json"], {
      cwd: workDir,
      encoding: "utf8",
      maxBuffer: 256 * 1024 * 1024,
    })
  : { error: undefined, status: 0, stdout: "", stderr: "" };
if (tsc.error) throw tsc.error;
const diagnosticsByFile = new Map();
for (const line of `${tsc.stdout}\n${tsc.stderr}`.split("\n")) {
  // Blank lines, the closing "Found N errors" summary and the indented continuation lines of a message carry no new diagnostic.
  if (line.trim() === "" || /^\s/.test(line) || /^Found \d+ error/.test(line)) continue;
  const match = /^(.*?)\((\d+),(\d+)\): error (TS\d+): (.*)$/.exec(line);
  // A line the parser does not recognise must fail the run: treating it as "no error" would let every block pass.
  if (!match) {
    fail(`could not read a compiler message (tsc exited with ${tsc.status}): ${line}`);
    continue;
  }
  const [, path, lineNumber, columnNumber, code, message] = match;
  const key = resolve(workDir, path);
  if (!diagnosticsByFile.has(key)) diagnosticsByFile.set(key, []);
  diagnosticsByFile.get(key).push({ code: Number(code.slice(2)), message, line: Number(lineNumber), column: Number(columnNumber) });
}
if (tsc.status !== 0 && diagnosticsByFile.size === 0) fail(`tsc exited with ${tsc.status} but no diagnostic could be read; the results below are not trustworthy`);
for (const { block, verdict, problems } of classifyBlocks(blocks, (block) => diagnosticsByFile.get(join(workDir, block.name)) ?? [])) {
  if (verdict === "error") for (const problem of problems) fail(`${block.rel}:${block.line} ${problem}`);
  else if (verdict === "complete") stats.complete += 1;
  else stats.fragments += 1;
}
for (const negative of negatives) {
  const diagnostics = diagnosticsByFile.get(join(workDir, negative.name)) ?? [];
  const actual = [...new Set(diagnostics.map((diagnostic) => diagnostic.code))].sort((a, b) => a - b);
  const detail = diagnostics.map((diagnostic) => `TS${diagnostic.code} ${diagnostic.message}`).join("; ");
  if (negative.expected.length === 0 && actual.length > 0) {
    fail(`${negative.rel}:${negative.line} counter-example is presented as a mistake the compiler does not catch, but it does not compile: ${detail}`);
  } else if (negative.expected.length > 0 && actual.join() !== negative.expected.join()) {
    fail(`${negative.rel}:${negative.line} counter-example must fail with exactly ${negative.expected.map((code) => `TS${code}`).join(", ")}, got ${actual.length === 0 ? "no errors" : detail}`);
  }
}

// ---- 1b. printed code that the tests run --------------------------------------------------------------------------------
// Some documents print code that a fixture imports in the tests, and tell the reader to copy it. Every top-level
// declaration of such a fixture must appear in that document exactly once and unchanged; imports, `export` and
// comment-only lines are left out of the comparison.
const PRINTED_FIXTURES = [
  ["references/server-integration.md", "src/server-kit.ts"],
  ["references/scenarios/D06-protected-paths.md", "src/fixtures/protected-paths.ts"],
  ["references/scenarios/E01-tool-intercept.md", "src/fixtures/redact-tool-result.ts"],
  ["references/scenarios/E06-streaming-events.md", "src/fixtures/stream-bridge.ts"],
];
function printedDeclarations(code) {
  const declarations = [];
  let current = null;
  for (const raw of code.split("\n")) {
    const named = DECLARATION_START.exec(raw);
    // An anonymous `export default function (pi) {…}` is known by its position alone.
    const anonymous = /^(?:export\s+)?default\s+function\b/.test(raw) ? "default" : null;
    if (named || anonymous) {
      current = { name: named ? named[1] : anonymous, lines: [] };
      declarations.push(current);
    }
    if (!current) continue;
    const line = raw.trimEnd();
    if (line.trim() === "" || /^(?:\/\/|\/\*|\*)/.test(line.trimStart())) continue;
    current.lines.push(line.replace(/^export\s+/, ""));
  }
  return declarations;
}
for (const [document, fixture] of PRINTED_FIXTURES) {
  const documentPath = join(skillRoot, document);
  if (!markdownFiles.includes(documentPath)) continue;
  const printed = [];
  for (const item of fencesOf(readText(documentPath), document)) {
    if (item.inside && TS_LANGUAGES.has(item.info) && !NEGATIVE_MARKER.test(item.body.split("\n")[0] ?? "")) printed.push(...printedDeclarations(item.body));
  }
  for (const declaration of printedDeclarations(readText(join(validationDir, fixture)))) {
    const text = declaration.lines.join("\n");
    const sameName = printed.filter((candidate) => candidate.name === declaration.name);
    const sameCode = sameName.filter((candidate) => candidate.lines.join("\n") === text);
    if (sameCode.length === 1) continue;
    let where = `is printed there ${sameCode.length} times`;
    if (sameName.length === 0) where = "is not printed there";
    else if (sameCode.length === 0) {
      const other = sameName[0].lines;
      let index = 0;
      while (other[index] !== undefined && declaration.lines[index] !== undefined && other[index] === declaration.lines[index]) index += 1;
      where = `differs from the copy printed there at line ${index + 1}: document "${other[index] ?? "(end)"}" versus fixture "${declaration.lines[index] ?? "(end)"}"`;
    }
    fail(`${document} and ${fixture} disagree: top-level "${declaration.name}" ${where}; the document must print the code the tests run`);
  }
}

// ---- 1c. examples that create a session ---------------------------------------------------------------------------------
// A complete example that calls createAgentSession() without agentDir and an explicit SettingsManager (or its own
// ResourceLoader) reads ~/.pi and trusts cwd. It may be shown only as a local experiment, which the nearest line of
// prose above it must say (本机). Three or four of the five discovery switches in one block are a forgotten switch,
// unless a comment in the block names the ones that are left out on purpose.
const DISCOVERY_SWITCHES = ["noExtensions", "noSkills", "noPromptTemplates", "noThemes", "noContextFiles"];
for (const block of blocks) {
  if ((diagnosticsByFile.get(join(workDir, block.name)) ?? []).length === 0 && /\bcreateAgentSession(Services)?\(/.test(block.body)) {
    const isolated = /\bagentDir\b/.test(block.body) && /\bsettingsManager\b|\bresourceLoader\b/.test(block.body);
    if (!isolated && !/本机/.test(block.prose)) {
      fail(`${block.rel}:${block.line} code block creates a session without agentDir and settingsManager/resourceLoader; add them, or say 本机 in the line above`);
    }
  }
  const switches = DISCOVERY_SWITCHES.filter((name) => new RegExp(`\\b${name}\\s*:`).test(block.body));
  const missing = DISCOVERY_SWITCHES.filter((name) => !switches.includes(name) && !block.body.includes(name));
  if (switches.length >= 3 && missing.length > 0) {
    fail(`${block.rel}:${block.line} code block sets ${switches.length} of the 5 discovery switches; missing ${missing.join(", ")}`);
  }
}

// ---- 2. links -----------------------------------------------------------------------------------------------------------
for (const file of markdownFiles) {
  const text = readText(file);
  const rel = relative(skillRoot, file);
  let line = 0;
  for (const item of fencesOf(text, rel)) {
    const body = item.inside ? "" : item.body;
    // Fence markers are not part of `body`, so add them back to keep line numbers exact.
    line += item.inside ? body.split("\n").length + 2 : body.split("\n").length;
    const withoutInlineCode = body.replace(/`[^`]*`/g, "");
    // A link's destination, with its title left off when it has one: [文字](目标 "标题"). The angle brackets around a
    // destination and the backslashes that escape characters in it are not part of it.
    for (const match of withoutInlineCode.matchAll(/\[[^\]]*\]\((<[^>\n]*>|[^)\s]+)(?:\s+(?:"[^"\n]*"|'[^'\n]*'|\([^)\n]*\)))?\)/g)) {
      const target = match[1].replace(/^<|>$/g, "").replace(/\\(.)/g, "$1");
      if (/^(https?:|mailto:)/.test(target)) continue;
      stats.links += 1;
      const linkLine = line - body.split("\n").length + body.slice(0, match.index).split("\n").length;
      const [pathPart, anchor] = target.split("#");
      // A malformed escape is reported like any other problem; it must not crash the run before its summary.
      let decoded;
      try {
        decoded = decodeURIComponent(pathPart);
      } catch {
        fail(`${rel}:${linkLine} link target is not a valid URL: ${target}`);
        continue;
      }
      const resolved = decoded ? resolve(dirname(file), decoded) : file;
      if (!existsSync(resolved)) {
        fail(`${rel}:${linkLine} link target does not exist: ${target}`);
        continue;
      }
      let anchorDecoded;
      try {
        anchorDecoded = anchor === undefined ? undefined : decodeURIComponent(anchor);
      } catch {
        fail(`${rel}:${linkLine} link anchor is not a valid URL fragment: ${target}`);
        continue;
      }
      if (anchorDecoded && statSync(resolved).isFile() && resolved.endsWith(".md") && !anchorsOf(resolved).has(anchorDecoded)) {
        fail(`${rel}:${linkLine} link anchor not found: ${target}`);
      }
    }
  }
}

// ---- 3-8. per-document checks -------------------------------------------------------------------------------------------
// A versioned package reference is pinned only when the spec is the bare baseline; `^1.8.0`, `v1.8.0`, `1.8.0-beta.1`
// and `latest` all differ from it. An unversioned name, as in prose or a subpath import, carries no claim.
const versionedPackage = /@earendil-works\/[a-z0-9-]+@([^\s`"'()|{},;]+)/g;
const headerLinePattern = new RegExp(`^> 适用 ${escapeRegExp(baseline)} ｜ 何时读：.+ ｜ 核对来源：.+`);
// An upgrade edits the baseline in these files and in the header line of every other reference file.
const baselineMayAppearIn = new Set(["SKILL.md", "CHANGELOG.md", "references/skill-maintenance.md", "references/scenarios/A01-minimal-startup.md"]);
const REFERENCE_SECTIONS = ["目标与常见误区", "踩坑", "相关"];
const SCENARIO_SECTIONS = ["目标与常见误区", "关键规则", "踩坑", "相关"];
for (const file of markdownFiles) {
  const rel = relative(skillRoot, file);
  const text = readText(file);

  for (const match of text.matchAll(versionedPackage)) {
    if (match[1] !== baseline) fail(`${rel}:${lineOf(text, match.index)} version pin ${match[0]} is not the bare baseline ${baseline}`);
  }

  if (!baselineMayAppearIn.has(rel)) {
    for (const [index, line] of text.split("\n").entries()) {
      if (line.includes(baseline) && !headerLinePattern.test(line.trim())) {
        fail(`${rel}:${index + 1} writes the baseline ${baseline} in prose; say "基线版本" and keep the number in the header line`);
      }
    }
  }

  for (const match of text.matchAll(/`((?:[\w.-]+\/)*([\w.-]+\.test\.ts))`/g)) {
    if (!testFiles.has(match[2])) fail(`${rel}:${lineOf(text, match.index)} cites a test file that does not exist: ${match[1]}`);
  }
  // One or two backticks around the title; a title in double backticks is a citation too, and so is each further
  // title of a list (测试 `a`、`b`), and every one of them is checked.
  for (const { title: cited, index } of citations(text)) {
    if (testNames.has(cited)) continue;
    // A file name or an abbreviated title cannot be followed to one test: the reader would have to search the file.
    if (testFiles.has(cited)) {
      fail(`${rel}:${lineOf(text, index)} cites the test file "${cited}" where a test title is needed`);
      continue;
    }
    fail(`${rel}:${lineOf(text, index)} cites a test that does not exist: "${cited}"`);
  }
  // 11. and 12. a tested behaviour names its test, and a named test file comes with a test of that file; the rules
  // themselves are in src/verify-docs-rules.ts, with their tests.
  const items = fencesOf(text, rel);
  for (const problem of claimProblems(items, isMetaFile(rel))) fail(`${rel}:${problem.line} ${problem.message}`);
  for (const problem of testFileProblems(items, titleToFile, { isMeta: isMetaFile(rel), fileLevelAllowed: rel.endsWith("migration-0x-to-1x.md"), testFiles })) {
    fail(`${rel}:${problem.line} ${problem.message}`);
  }

  // Scenario and reference files follow the template in references/skill-maintenance.md, so a reader can navigate any of them the same way.
  const isScenario = /^references\/(scenarios|sdk_doc)\/[^/]+\.md$/.test(rel);
  const isProcess = rel === "references/skill-maintenance.md"; // written for maintainers: header line only
  const isReference = /^references\/[^/]+\.md$/.test(rel) && !isProcess;
  if (!isScenario && !isReference && !isProcess) continue;
  const lines = text.split("\n");
  if (!/^# \S/.test(lines[0] ?? "")) fail(`${rel}: first line must be a level-1 heading`);
  const headerLine = lines.slice(1).find((line) => line.trim() !== "");
  if (!headerLine || !headerLinePattern.test(headerLine)) {
    fail(`${rel}: first paragraph must be the header line "> 适用 ${baseline} ｜ 何时读：… ｜ 核对来源：…"`);
  }
  if (isProcess) {
    if (!text.includes(`> 适用 ${baseline} ｜ 何时读：<`)) fail(`${rel}: the template's sample header line must carry the baseline ${baseline}`);
    continue;
  }
  const found = anchorsOf(file);
  for (const section of isScenario ? SCENARIO_SECTIONS : REFERENCE_SECTIONS) {
    if (!found.has(slugify(section))) fail(`${rel}: missing "## ${section}" section`);
  }
  if (lines.length > 300 && !found.has("目录")) fail(`${rel}: longer than 300 lines, so it needs a "## 目录" at the top`);
}

const skill = readText(join(skillRoot, "SKILL.md"));
const frontmatter = /^---\n([\s\S]*?)\n---/.exec(skill);
if (!frontmatter) fail("SKILL.md: missing YAML frontmatter");
else {
  if (!/^name:\s*pi-agent-dev\s*$/m.test(frontmatter[1])) fail("SKILL.md: frontmatter name must be pi-agent-dev");
  if (!/^description:\s*\|?/m.test(frontmatter[1])) fail("SKILL.md: frontmatter is missing description");
  else if (!frontmatter[1].includes(`pi SDK ${baseline}`)) fail(`SKILL.md: frontmatter description must state the baseline as "pi SDK ${baseline}"`);
}
if (!skill.includes(`版本基线 ${baseline}`)) fail(`SKILL.md: must declare "版本基线 ${baseline}"`);

// Only the directory this run made goes, and only where this run made it. (On 2026-12-05 a cleanup step in a shell
// command removed a home directory, because the variable in it did not hold what the command's author meant it to.)
if (typeof workDir === "string" && dirname(workDir) === resolve(tmpdir()) && basename(workDir).startsWith("pi-agent-dev-docs-")) {
  rmSync(workDir, { recursive: true, force: true });
} else {
  fail(`the work directory ${JSON.stringify(workDir)} was not removed: it is not a pi-agent-dev-docs-* directory directly under the OS temporary directory`);
}

console.log(
  `baseline ${baseline}; ${stats.files} of ${allMarkdownFiles.length} markdown files; ${stats.tsBlocks} ts blocks (${stats.complete} complete, ${stats.fragments} snippets, ` +
    `${stats.negativeCompiles} counter-examples that must compile, ${stats.negativeFails} that must fail with the listed errors); ` +
    `${stats.jsonBlocks} json blocks; ${stats.links} local links checked; ${testNames.size} tests available for citation`,
);
if (problems.length > 0) {
  console.log(`\n${problems.length} problem(s):`);
  for (const problem of problems) console.log(`- ${problem}`);
  process.exit(1);
}
console.log("all checks passed");
