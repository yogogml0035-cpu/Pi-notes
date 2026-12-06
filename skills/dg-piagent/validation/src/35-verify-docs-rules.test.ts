// The rules of verify-docs.mjs, as pure functions (verify-docs-rules.ts, next to this file): the documents that must be
// rejected and the ones that must not. Each "must reject" case is a way past the rule that a review found; each "must
// accept" case is an honest document the tightened rule could have caught by mistake.
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  citations,
  citedTitles,
  claimProblems,
  classifyBlocks,
  codeOnly,
  declaredNames,
  type Diagnostic,
  type FenceItem,
  splitFences,
  targetNames,
  testFileProblems,
  testTitle,
  topLevelStatements,
  TEST_TITLE,
  withLineFeeds,
} from "./verify-docs-rules.ts";

const TITLE_05 = "event sets: 12 shared, 11 subscribe-only, 29 extension-only";
const TITLE_20 = "createAgentSession reports no fallback message when it selects a model on its own";
const titleToFile = new Map([
  [TITLE_05, "05-events.test.ts"],
  [TITLE_20, "20-sdk-session.test.ts"],
]);
const TEST_FILES = new Set(["01-session.test.ts", "02-tools.test.ts", "05-events.test.ts", "06-tool-selection.test.ts", "20-sdk-session.test.ts"]);
const CLAIMED = "says 已验证 without naming the test in the same clause";

const problemsOf = (text: string, check: (items: FenceItem[]) => Array<{ line: number; message: string }>) => check(splitFences(text)).map((problem) => problem.message);
const files = (text: string, options: { isMeta?: boolean; fileLevelAllowed?: boolean } = {}) =>
  problemsOf(text, (items) => testFileProblems(items, titleToFile, { isMeta: options.isMeta ?? false, fileLevelAllowed: options.fileLevelAllowed ?? false, testFiles: TEST_FILES }));
/** The blocks and lines of a document, without the reader's view of each line. */
const shape = (items: FenceItem[]) => items.map(({ line, info, body, inside }) => ({ line, info, body, inside }));
/** Each line as a reader sees it: what is not shown is a dot, runs of it collapsed into one. */
const shown = (text: string): string[] => splitFences(text).filter((item) => !item.inside).map((item) => item.shown.replace(/\u0000+/g, "·"));
/** Each line as a reader reads it: the same with the code spans left out too. */
const read = (text: string): string[] => splitFences(text).filter((item) => !item.inside).map((item) => item.prose.replace(/\u0000+/g, "·"));

// ---- citations ------------------------------------------------------------------------------------------------------------

test("testTitle decodes the escape sequences of a test's title the way node reports it, and TEST_TITLE reads only a title written as one string", () => {
  assert.equal(testTitle("line\\nbreak"), "line\nbreak");
  assert.equal(testTitle("tab\\there"), "tab\there");
  assert.equal(testTitle("caf\\u00e9"), "café");
  assert.equal(testTitle("a\\u{1F600}b"), "a😀b");
  assert.equal(testTitle("x\\x41y"), "xAy");
  assert.equal(testTitle("it\\'s"), "it's");
  assert.equal(testTitle("one\\\ntwo"), "onetwo", "a line continuation is nothing");
  assert.equal(testTitle("back\\\\slash"), "back\\slash");
  assert.equal(testTitle("a\\qb"), "aqb", "a backslash before anything else stands for the character that follows");
  assert.equal(testTitle("dangling\\"), "dangling\\");
  const file = 'import { test } from "node:test";\ntest("plain", () => {});\n  test("indented", { skip: true }, () => {});\n  test.only("focused", () => {});\n  test.skip("later", () => {});\nit("not a test call", () => {});\n  test("made " + "of parts", () => {});\n  test(name, () => {});\n  test(`an ${name} interpolation`, () => {});\n';
  const read = [...file.matchAll(TEST_TITLE)].map((match) => testTitle(match[2]));
  assert.deepEqual(read, ["plain", "indented", "focused", "later", "an ${name} interpolation"], "a title that is one string literal is read, an indented one too");
  // A title with an interpolation in it is not known until the file runs: the runner and the verifier leave it out.
  assert.deepEqual(read.filter((title) => !title.includes("${")), ["plain", "indented", "focused", "later"]);
});

test("citedTitles reads a title in one or two backticks, and nothing that is not preceded by 测试", () => {
  assert.deepEqual(citedTitles(`A（测试 \`${TITLE_05}\`）与测试 \`\`${TITLE_20}\`\`；\`not a citation\``), [TITLE_05, TITLE_20]);
});

test("every title of a citation list is read, each with the place it starts", () => {
  assert.deepEqual(citedTitles(`见测试 \`${TITLE_05}\`、\`${TITLE_20}\`。`), [TITLE_05, TITLE_20]);
  assert.deepEqual(citedTitles(`测试 \`${TITLE_05}\`, \`${TITLE_20}\`，\`${TITLE_05}\`；其后是正文。`), [TITLE_05, TITLE_20, TITLE_05]);
  assert.deepEqual(citedTitles(`测试 \`${TITLE_05}\` or \`${TITLE_20}\`.`), [TITLE_05, TITLE_20]);
  // Joined by a conjunction, as the documents write it: the second title is a citation too, and is checked as one.
  for (const joiner of ["与", "和", "及", "以及"]) {
    assert.deepEqual(citedTitles(`测试 \`${TITLE_05}\` ${joiner} \`${TITLE_20}\``), [TITLE_05, TITLE_20], joiner);
  }
  assert.deepEqual(citedTitles(`测试 \`${TITLE_05}\` 与测试 \`${TITLE_20}\``), [TITLE_05, TITLE_20], "a second 测试 makes a citation of its own");
  assert.deepEqual(citedTitles(`测试 \`${TITLE_05}\` 与 \`x.y\``), [TITLE_05, "x.y"], "what follows is read as a title, so that a name that is not one is reported");
  assert.deepEqual(citations(`一行。\n见测试 \`${TITLE_05}\`、\`${TITLE_20}\`。`).map((citation) => [citation.title, citation.index]), [
    [TITLE_05, 9],
    [TITLE_20, TITLE_05.length + 12],
  ]);
});

test("rule 12 checks every title of a citation list against the files named on the line", () => {
  assert.deepEqual(files("见 `05-events.test.ts`、`20-sdk-session.test.ts`，测试 `" + TITLE_05 + "`、`" + TITLE_20 + "`。"), []);
  assert.deepEqual(files("见 `01-session.test.ts`，测试 `" + TITLE_05 + "`、`" + TITLE_20 + "`。"), [
    `cites "${TITLE_05}", which is not in 01-session.test.ts`,
    `cites "${TITLE_20}", which is not in 01-session.test.ts`,
  ]);
  assert.deepEqual(files("见 `01-session.test.ts`，测试 `" + TITLE_05 + "` 与 `" + TITLE_20 + "`。"), [
    `cites "${TITLE_05}", which is not in 01-session.test.ts`,
    `cites "${TITLE_20}", which is not in 01-session.test.ts`,
  ]);
  assert.deepEqual(problemsOf(`A 已验证（测试 \`${TITLE_05}\`、\`${TITLE_20}\`）。`, claimProblems), [], "one title in the clause is enough for rule 11");
});

// ---- rule 11 ------------------------------------------------------------------------------------------------------------

test("rule 11 rejects a claim whose test title sits in another clause, whatever ends that clause", () => {
  for (const mark of ["。", "；", "！", "？", "|", ";", "! ", "? "]) {
    const problems = problemsOf(`A 成立（测试 \`${TITLE_05}\`）${mark} B 已验证。`, claimProblems);
    assert.deepEqual(problems, [CLAIMED], `clause ended by ${mark}`);
  }
});

test("rule 11 rejects the synonyms of a tested-behaviour claim", () => {
  for (const sentence of [
    "这个行为已核验。",
    "这条结论经测试验证。",
    "结果经测试。",
    "实测过，没问题。",
    "结论测试证明。",
    "测试覆盖了。",
    "这个行为测试已覆盖。",
    "这个行为已被验证。",
    "这个行为已经验证。",
    "这个行为测试已通过。",
    "这个行为测试过了。",
    "这个行为已经过测试。",
    "这个行为已被测试证实。",
    "这个行为验证了。",
    "这个行为确认过。",
    "这个行为有测试。",
    "这个行为测试过。",
    "这个行为测试证实。",
    "这个行为做过测试。",
    "这个行为有单元测试。",
  ]) {
    assert.equal(problemsOf(sentence, claimProblems).length, 1, sentence);
  }
  // The opposite is not a claim, whatever word says it: a negation right in front of the claim word takes it back.
  for (const sentence of [
    "这一支没有测试，据类型声明。",
    "这一点未经测试，据源码。",
    "这个行为没有测试覆盖，据源码。",
    "这个行为没有验证过。",
    "这个行为没有确认过。",
    "这个行为未验证过。",
    "这个行为尚未核验过。",
    "这个行为没有实测过。",
    "这个行为未有测试覆盖。",
    "这个行为没测试。",
    "这个行为不经过测试。",
  ]) {
    assert.deepEqual(problemsOf(sentence, claimProblems), [], sentence);
  }
  // Words that merely hold the same characters are not claims.
  for (const sentence of ["在测试过程中记录每一步。", "测试过后再上线。", "预测过期时间。", "模块检测过压。"]) {
    assert.deepEqual(problemsOf(sentence, claimProblems), [], sentence);
  }
});

test("rule 11 rejects a claim word with a format character inside it", () => {
  for (const word of ["已\u200B验证", "已\u200D确认", "已\u2060确认", "已\uFEFF验证", "经\u200B测试", "已\uFE0F验证", "已\u034F验证", "验\uFE0F证\u200D测\u2060试"]) {
    assert.equal(problemsOf(`这个行为${word}。`, claimProblems).length, 1, JSON.stringify(word));
  }
});

test("rule 11 accepts a claim with its title in the same clause, a word that is only mentioned, and a claim inside a comment or code", () => {
  assert.deepEqual(problemsOf(`B 已验证（测试 \`${TITLE_05}\`）。`, claimProblems), []);
  assert.deepEqual(problemsOf(`B 已验证（测试 \`\`${TITLE_20}\`\`）。`, claimProblems), [], "a title in double backticks counts");
  assert.deepEqual(problemsOf("这句话的标记是 `已验证`，只是一个词。", claimProblems), [], "a claim word inside a code span is not a claim");
  assert.deepEqual(problemsOf("<!-- 已确认 -->\n\n正文。", claimProblems), [], "nor one inside an HTML comment");
  assert.deepEqual(problemsOf("```text\n// 已验证\n```", claimProblems), [], "nor one inside a code block");
  // A claim word that only appears inside a code span does not count; the real claim carries its title.
  assert.deepEqual(problemsOf("`a !== b` 这个写法已验证（测试 `" + TITLE_05 + "`）。", claimProblems), []);
});

test("rule 11 is not switched off by a comment opener that a reader sees as text, and it hides only what a comment hides", () => {
  // Until the seventh round a `<!--` inside a URL, a link target or a pair of quotes opened a comment for the rule,
  // and every claim below it went unchecked. For a reader none of these is a comment.
  for (const opener of ["见 https://example.invalid/a?q=<!-- 的说明。", "见 [说明](https://example.invalid/a?q=<!--) 的说明。", "写作要点：“<!--”只是例子。"]) {
    assert.deepEqual(problemsOf(`${opener}\n\n这个行为已验证。`, claimProblems), [CLAIMED], opener);
  }
  // A block comment ends on the line that holds `-->`, whether or not that sits in a code span: the claim on that
  // line is shown, the one two lines below is shown.
  assert.deepEqual(problemsOf("<!--\n`-->`\n这个行为已验证。\n-->", claimProblems), [CLAIMED]);
  // An ordinary block comment, and an inline one that runs over a line break, hide what is inside them and nothing else.
  assert.deepEqual(problemsOf("第一行。\n<!--\n已确认\n-->\n最后一行。", claimProblems), []);
  assert.deepEqual(problemsOf("<!--\n已确认\n-->\n\n这个行为已验证。", claimProblems), [CLAIMED]);
  assert.deepEqual(problemsOf("开头 <!-- 已确认\n已测试 --> 结尾。", claimProblems), []);
});

test("rule 11 takes a title for evidence only where a reader sees it", () => {
  // A browser shows none of these titles: they sit in an attribute, in script, in the title of a link or of an image.
  for (const line of [
    `这个行为已验证 <span title="测试 \`${TITLE_05}\`"></span>。`,
    `这个行为已确认 <script>测试 \`${TITLE_05}\`</script>。`,
    `这个行为已验证 [说明](../references/pitfalls.md "测试 \`${TITLE_05}\`")。`,
    `这个行为已验证 ![图](x.png "测试 \`${TITLE_05}\`")。`,
  ]) {
    assert.equal(problemsOf(line, claimProblems).length, 1, line);
  }
  // The same title in the text of a link is shown, and is evidence.
  assert.deepEqual(problemsOf(`这个行为已验证（[测试 \`${TITLE_05}\`](../references/pitfalls.md)）。`, claimProblems), []);
});

test("rule 11 reads the text of pre, of textarea and of a footnote, and not the inside of script or of style", () => {
  // A page renders pre and textarea with their text, and renders a footnote definition at the foot. script and
  // style it does not render.
  const linesOf = (text: string) => splitFences(text).flatMap((item) => claimProblems([item], false).map((problem) => problem.line));
  assert.deepEqual(linesOf("<pre>\n这个行为已验证。\n</pre>"), [2]);
  assert.deepEqual(linesOf("<textarea>\n这个行为已确认。\n</textarea>"), [2]);
  assert.deepEqual(linesOf("正文[^1]\n\n[^1]: 这个行为已验证。"), [3]);
  assert.deepEqual(linesOf("正文[^1]\n\n[^1]: 这个行为已验证，\n    接着写。"), [3], "a footnote that runs over two lines is read on its first");
  assert.deepEqual(linesOf("<script>\n这个行为已验证。\n</script>"), []);
  assert.deepEqual(linesOf("<style>\n这个行为已验证。\n</style>"), []);
  assert.deepEqual(linesOf("见 [说明](b.md)。\n\n[说明]: b.md\n\n[^注]: 这个行为已验证。"), [5], "an ordinary link definition is still not read");
  assert.deepEqual(linesOf("见 [说明](b.md)。\n\n[说明]: b.md \"已确认\"\n\n[另一个]: c.md \"已验证\""), [], "not the title of one either");
  // The same places take a title for evidence, and rule 12 reads a file named there.
  assert.deepEqual(problemsOf("<pre>\n这个行为已验证（测试 `" + TITLE_05 + "`）。\n</pre>", claimProblems), []);
  assert.deepEqual(problemsOf("正文[^1]\n\n[^1]: 这个行为已验证（测试 `" + TITLE_05 + "`）。", claimProblems), []);
  assert.deepEqual(files("<pre>\n见 01-session.test.ts。\n</pre>"), ["names 01-session.test.ts without naming a test"]);
  assert.deepEqual(files("正文[^1]\n\n[^1]: 见 01-session.test.ts。"), ["names 01-session.test.ts without naming a test"]);
});

test("rule 11 reads a quoted passage as text: two apostrophes quote nothing, and a claim between quotes is a claim", () => {
  assert.equal(problemsOf("结果是’已验证 的说法。", claimProblems).length, 1, "a single quote in front of the word is not a pair");
  assert.equal(problemsOf("所谓'已验证 只是文案。", claimProblems).length, 1);
  assert.equal(problemsOf("readFile’s 结果已验证 owner’s 说明。", claimProblems).length, 1, "two apostrophes do not quote what lies between them");
  assert.equal(problemsOf('a 2" screen means this behaviour 已确认 on the 3" model.', claimProblems).length, 1, "nor do two inch marks");
  // An apostrophe right after a Chinese character used to open a quotation that ran to the next one.
  assert.equal(problemsOf("读者'的 这个行为已验证 作者'的 说明。", claimProblems).length, 1, "what lies between two apostrophes is text");
  assert.equal(problemsOf("“这个行为已验证”这句话只是一个例子。", claimProblems).length, 1, "a claim in quotes is still a claim: the title belongs next to it, or the word goes in a code span");
  assert.equal(problemsOf("the '已验证' mark is only a word here.", claimProblems).length, 1);
  assert.equal(problemsOf("结果是’已验证’这个词。", claimProblems).length, 1);
});

test("rule 11 reads a link target, a link title and a URL as no text, and the text around them as text", () => {
  assert.deepEqual(problemsOf("见 [说明](b.md#已验证)。", claimProblems), []);
  assert.deepEqual(problemsOf('见 [说明](b.md "已确认")。', claimProblems), [], "the title of a link is not shown either");
  assert.deepEqual(problemsOf("见 https://example.invalid/a?q=1 的说明。", claimProblems), [], "a URL is not a sentence");
  // A claim word in the text of a link is shown, and is a claim.
  assert.deepEqual(problemsOf("见 [已验证的说明](b.md)。", claimProblems), [CLAIMED]);
  // A URL that runs straight into text is taken up to that text by the parser. The text is still shown and read,
  // claim words included: hiding it would hide them. So a claim word glued to a URL is a claim, and a URL that
  // carries one right behind it is read as making it.
  assert.deepEqual(problemsOf("见https://example.invalid/a?q=1的说明，该行为已验证。", claimProblems), [CLAIMED]);
  assert.deepEqual(problemsOf("见 https://example.invalid/a?q=已验证 的说明。", claimProblems), [CLAIMED]);
});

test("rule 11 checks every document but the ones that describe the test suite", () => {
  const sentence = "写已验证的句子必须带测试名。";
  assert.equal(claimProblems(splitFences(sentence), false).length, 1, "an ordinary document is checked");
  assert.equal(claimProblems(splitFences(sentence), true).length, 0, "a file that describes the rule is not");
});

// ---- rule 12 ------------------------------------------------------------------------------------------------------------

test("rule 12 rejects a named test file without a test of that file, however the line is phrased", () => {
  assert.deepEqual(files("见 `01-session.test.ts` 的测试：略。所有断言都成立。"), ["names 01-session.test.ts without naming a test"]);
  assert.deepEqual(files("所有断言都成立的测试在 `validation/src/01-session.test.ts`。"), ["names validation/src/01-session.test.ts without naming a test"]);
  assert.deepEqual(files("相关行为见 `01-session.test.ts`。"), ["names 01-session.test.ts without naming a test"]);
  assert.deepEqual(files("- 工具行为的测试在 `validation/src/02-tools.test.ts` 与 `validation/src/06-tool-selection.test.ts`"), [
    "names validation/src/02-tools.test.ts, validation/src/06-tool-selection.test.ts without naming a test",
  ]);
  assert.deepEqual(files("`01-session.test.ts` 里的行为由测试 `" + TITLE_05 + "` 固定。"), [`cites "${TITLE_05}", which is not in 01-session.test.ts`]);
  assert.deepEqual(files("见 `02-tools.test.ts` 与 `06-tool-selection.test.ts` 的测试 `" + TITLE_05 + "`"), [
    `cites "${TITLE_05}", which is not in 02-tools.test.ts, 06-tool-selection.test.ts`,
  ]);
  assert.deepEqual(files("完整的测试在 `references/no-such-dir/01-session.test.ts`。"), [
    "names references/no-such-dir/01-session.test.ts: test files live under validation/src/",
    "names references/no-such-dir/01-session.test.ts without naming a test",
  ]);
});

test("rule 12 checks where a written path leads, with or without backticks, and whether the file exists", () => {
  // A path written without backticks used to be read as its file name alone: any directory passed.
  assert.deepEqual(files("见 any-dir/src/05-events.test.ts 的测试 `" + TITLE_05 + "`。"), [
    "names any-dir/src/05-events.test.ts: test files live under validation/src/",
    `cites "${TITLE_05}": no test file named on this line holds it`,
  ]);
  assert.deepEqual(files("见 validation/src/no-such.test.ts 的测试 `" + TITLE_05 + "`。"), [
    "names validation/src/no-such.test.ts: there is no test file of that name under validation/src/",
    `cites "${TITLE_05}": no test file named on this line holds it`,
  ]);
  assert.deepEqual(files("见 no-such.test.ts 的测试 `" + TITLE_05 + "`。"), ["names no-such.test.ts: there is no test file of that name under validation/src/", `cites "${TITLE_05}": no test file named on this line holds it`]);
  // The same file spelled honestly: with ./, with ../ in front as a link has it from a document's own directory, or
  // with backslashes.
  assert.deepEqual(files("见 ./validation/src/05-events.test.ts，例如测试 `" + TITLE_05 + "`。"), []);
  assert.deepEqual(files("见 ../validation/src/05-events.test.ts，例如测试 `" + TITLE_05 + "`。"), []);
  assert.deepEqual(files("见 validation\\src\\05-events.test.ts，例如测试 `" + TITLE_05 + "`。"), []);
  assert.deepEqual(files("见“validation/src/05-events.test.ts”，测试 `" + TITLE_05 + "`。"), [], "a file name between quotes is named all the same");
  assert.deepEqual(files("见 [05-events.test.ts](../validation/src/05-events.test.ts) 的测试 `" + TITLE_05 + "`。"), [], "named twice, as the text and as the target of a link");
});

test("rule 12 counts a file as named only where a reader sees it named", () => {
  // The file is written in a comment or an attribute, the title is shown: the reader has a title and no file.
  assert.deepEqual(files("见 <!-- `05-events.test.ts` --> 测试 `" + TITLE_05 + "`。"), [`cites "${TITLE_05}": the file named on this line (05-events.test.ts) is not shown to the reader`]);
  assert.deepEqual(files("见 `05-events.test.ts` <span title=\"测试 `" + TITLE_05 + "`\"></span>。"), ["names 05-events.test.ts without naming a test"]);
  // A block comment runs to the end of the line that closes it; the file name after that is shown, the title before is not.
  assert.deepEqual(files("# 标题\n\n<!--\n注释\n测试 `" + TITLE_05 + "` --> 见 `05-events.test.ts`"), ["names 05-events.test.ts without naming a test"]);
  // A link whose text says only "here": the reader follows it without being told the file or the test.
  assert.deepEqual(files("详见 [这里](../validation/src/05-events.test.ts)。"), ["names ../validation/src/05-events.test.ts without naming a test"]);
  // A link inside a comment or inside an attribute is not on the page, so its target names nothing. The same
  // characters inside a code span are shown as text and are no link: like a command that names a test file, they
  // are not a pointer.
  assert.deepEqual(files("<!-- 旧稿：见 [说明](05-events.test.ts) -->"), []);
  assert.deepEqual(files('<span data-href="[说明](05-events.test.ts)">见</span>。'), []);
  assert.deepEqual(files("命令写作 `[说明](05-events.test.ts)`。"), []);
});

test("rule 12 reads the target of a link on any line, of a badge and of a reference-style link", () => {
  // The target of a link is the parser's own reading of it, and it belongs to the line the link starts on. A target
  // read as an offset into the whole document was missed on every line but the first.
  assert.deepEqual(files("# 标题\n\n第二行。\n\n详见 [这里](../validation/src/01-session.test.ts)。"), ["names ../validation/src/01-session.test.ts without naming a test"]);
  assert.deepEqual(files("# 标题\n\n第二行。\n\n详见 [这里](../validation/src/05-events.test.ts)，测试 `" + TITLE_05 + "`。"), []);
  // A title on the first line is no evidence for a pointer on the fifth.
  assert.deepEqual(files("# 标题 测试 `" + TITLE_05 + "`\n\n第二行。\n\n详见 [这里](../validation/src/05-events.test.ts)。"), ["names ../validation/src/05-events.test.ts without naming a test"]);
  // A link whose text holds an image: the outer link is the one that leads somewhere.
  assert.deepEqual(files("见 [![图](x.png) 说明](../../validation/src/01-session.test.ts)。"), ["names ../../validation/src/01-session.test.ts without naming a test"]);
  assert.deepEqual(files("见 [![图](x.png) 说明](../../validation/src/05-events.test.ts)，测试 `" + TITLE_05 + "`。"), []);
  // A reference-style link carries its target in a definition elsewhere; the reader follows it all the same.
  assert.deepEqual(files("详见 [这里][a]。\n\n[a]: ../validation/src/01-session.test.ts"), ["names ../validation/src/01-session.test.ts without naming a test"]);
  assert.deepEqual(files("详见 [这里][a]，测试 `" + TITLE_05 + "`。\n\n[a]: ../validation/src/05-events.test.ts"), []);
  assert.deepEqual(files("详见 [这里](../validation/src/05-events.test.ts#小节)，测试 `" + TITLE_05 + "`。"), [], "the part after # is not part of the path");
  // A link that leads somewhere else is not a pointer into this suite, whoever's test file it names.
  assert.deepEqual(files("上游的测试见 <https://example.com/01-session.test.ts>。"), []);
  assert.deepEqual(files("上游的测试见 [这里](https://example.com/01-session.test.ts)。"), []);
  assert.deepEqual(files("上游的测试见 [这里](//example.com/01-session.test.ts)。"), []);
});

test("rules 11 and 12 read every line after a fenced block inside a list item or a block quote, and a second fenced block in the same item", () => {
  // A fenced block ends with its closing fence. What follows on the next line, the indentation of a list item or the
  // marker of a block quote included, is the next block: the code block must not take it with it.
  const claim = "这个行为已验证。";
  const honest = "这个行为已验证（测试 `" + TITLE_05 + "`）。";
  const pointer = "见 validation/src/01-session.test.ts。";
  const forms: Record<string, string> = {
    tight: "- 项目清单：\n  ```ts\n  const a = 1;\n  ```\n  %s\n",
    loose: "- 项目清单：\n  ```ts\n  const a = 1;\n  ```\n\n  %s\n",
    twoFences: "- 项目清单：\n  ```ts\n  const a = 1;\n  ```\n  ```ts\n  const b = 2;\n  ```\n  %s\n",
    heading: "- 项目清单：\n  ```ts\n  const a = 1;\n  ```\n  ## 小标题\n\n  %s\n",
    column0: "- 项目清单：\n```ts\nconst a = 1;\n```\n%s\n",
    quote: "> 引用：\n> ```ts\n> const a = 1;\n> ```\n> %s\n",
    nested: "- 外层\n  - 内层：\n\n    ```ts\n    const a = 1;\n    ```\n\n    %s\n",
  };
  for (const [name, form] of Object.entries(forms)) {
    const placement: string[] = [];
    const items = splitFences(form.replace("%s", claim), placement);
    assert.deepEqual(placement, [], `${name}: every token is placed`);
    assert.deepEqual(items.filter((item) => item.inside).map((item) => item.info), name === "twoFences" ? ["ts", "ts"] : ["ts"], `${name}: the fence, and only the fence, is code`);
    const line = form.slice(0, form.indexOf("%s")).split("\n").length; // the 1-based line the claim is written on
    assert.deepEqual(claimProblems(items), [{ line, message: CLAIMED }], `${name}: the claim after the fence is read`);
    assert.deepEqual(files(form.replace("%s", pointer)), ["names validation/src/01-session.test.ts without naming a test"], `${name}: and so is a file named there`);
    assert.deepEqual(problemsOf(form.replace("%s", honest), claimProblems), [], `${name}: the same line with its test passes`);
  }
});

test("rule 12 exempts the template's header line only where it belongs: the first line after the title", () => {
  const header = "> 适用 9.9.9 ｜ 何时读：探针 ｜ 核对来源：`validation/src/01-session.test.ts`";
  assert.deepEqual(files(`# 标题\n\n${header}\n\n正文\n`), []);
  assert.deepEqual(files(`# 标题\n\n正文\n\n${header}\n`), ["names validation/src/01-session.test.ts without naming a test"], "the same line further down is body text");
  assert.deepEqual(files(`正文。\n${header}\n`), ["names validation/src/01-session.test.ts without naming a test"], "no title on line 1: the second line is body text");
});

test("rule 12 accepts a file with tests of that file, several files with their own tests, a fence, and the exempt files", () => {
  assert.deepEqual(files("`05-events.test.ts` 里的行为由测试 `" + TITLE_05 + "` 固定。"), []);
  assert.deepEqual(files("`05-events.test.ts` 与 `20-sdk-session.test.ts`：测试 `" + TITLE_05 + "`、`" + TITLE_20 + "`"), []);
  assert.deepEqual(files("见 validation/src/05-events.test.ts，例如测试 `" + TITLE_05 + "`。"), []);
  assert.deepEqual(files("见 [01-session.test.ts](../validation/src/01-session.test.ts)。"), ["names 01-session.test.ts, ../validation/src/01-session.test.ts without naming a test"], "the text and the target of a link each name the file");
  assert.deepEqual(files("见 [01-session.test.ts](../references/pitfalls.md)。"), ["names 01-session.test.ts without naming a test"], "the text of a link alone names it too");
  assert.deepEqual(files("```text\n见 validation/src/01-session.test.ts\n```"), [], "a code block is not prose");
  assert.deepEqual(files("见 `01-session.test.ts`", { isMeta: true }), []);
  assert.deepEqual(files("见 `01-session.test.ts`", { fileLevelAllowed: true }), []);
});

// ---- fences: the document as a reader sees it ----------------------------------------------------------------------------

test("splitFences collects a fenced block into one item and refuses an unterminated fence", () => {
  assert.deepEqual(shape(splitFences("prose\n```ts\nconst a = 1;\nconst b = 2;\n```\nafter")), [
    { line: 1, info: "", body: "prose", inside: false },
    { line: 2, info: "ts", body: "const a = 1;\nconst b = 2;", inside: true },
    { line: 6, info: "", body: "after", inside: false },
  ]);
  assert.throws(() => splitFences("```ts\nconst a = 1;\n"), /unterminated code fence opened at line 1/);
  // A fence that opens inside a comment is not closed by the comment's last line: it runs on, and is reported.
  assert.throws(() => splitFences("<!--\n```text\n-->\n```\n这个行为已验证。"), /unterminated code fence opened at line 4/);
  // Inside the comment the fence mark is nothing: the lines of the comment are not code, and the text after it is prose.
  assert.deepEqual(shape(splitFences("<!--\n```text\n-->\n这个行为已验证。")).slice(0, 2), [
    { line: 1, info: "", body: "<!--", inside: false },
    { line: 2, info: "", body: "```text", inside: false },
  ]);
});

test("splitFences sees a fence inside a block quote, on a list item's first line, and under a nested list", () => {
  // Code a reader sees as a block must be compiled as a block, where Markdown puts it.
  const quoted = splitFences("> 前言\n> ```ts\n> const a: number = 1;\n> ```\n> 后记").filter((item) => item.inside);
  assert.deepEqual(shape(quoted), [{ line: 2, info: "ts", body: "const a: number = 1;", inside: true }]);

  const listed = splitFences("- 例子：\n  ```ts\n  const b: number = 2;\n  ```\n- 下一条").filter((item) => item.inside);
  assert.deepEqual(shape(listed), [{ line: 2, info: "ts", body: "const b: number = 2;", inside: true }], "a fence indented under a list item is a block");

  const onItem = splitFences("- ```ts\n  const c: number = 3;\n  ```\n- 下一条").filter((item) => item.inside);
  assert.deepEqual(shape(onItem), [{ line: 1, info: "ts", body: "const c: number = 3;", inside: true }], "a fence on the item's first line is a block");

  // Two levels down the hand-written reader lost the fence, and the compiler was never shown the block.
  const nested = splitFences("- - ```ts\n    const g: number = \"x\";\n    ```\n  ```").filter((item) => item.inside);
  assert.deepEqual(shape(nested), [
    { line: 1, info: "ts", body: 'const g: number = "x";', inside: true },
    { line: 4, info: "", body: "", inside: true },
  ]);
});

test("splitFences reads the info string as Markdown does: a tilde fence may carry a backtick in it", () => {
  assert.deepEqual(shape(splitFences("```ts title=example\nconst a: number = 1;\n```")), [{ line: 1, info: "ts", body: "const a: number = 1;", inside: true }]);
  // The first word of the info string names the language; what follows is for the reader.
  assert.deepEqual(shape(splitFences("~~~ts a`b\nconst a: number = 1;\n~~~")), [{ line: 1, info: "ts", body: "const a: number = 1;", inside: true }]);
  assert.deepEqual(shape(splitFences("```TS\nconst a = 1;\n```")), [{ line: 1, info: "ts", body: "const a = 1;", inside: true }], "the language is matched without regard to case");
  assert.deepEqual(shape(splitFences("    indented code\n    second line")), [{ line: 1, info: "", body: "indented code\nsecond line", inside: true }], "indented code is code, and not prose");
});

test("each line comes with what a reader is shown and with what a reader reads", () => {
  const text = [
    "见 <!-- `01-session.test.ts` --> 测试 `a`。",
    '标题 <span title="测试 `b`">在这里</span> 属性里。',
    "正文 <script>测试 `c`</script> 之后。",
    '见 [说明](b.md "测试 `d`") 和 ![图](x.png)。',
    "<!--",
    "第二行 已验证",
    "--> 之后 已确认",
    "> 引用里的 `代码` 与 **强调**",
    "地址 https://example.invalid/a?q=1，其后已确认。",
  ].join("\n");
  assert.deepEqual(shown(text), [
    "见 · 测试 `a`。",
    "标题 ·在这里· 属性里。",
    "正文 · 之后。",
    "见 ·说明· 和 ·。",
    "·",
    "·",
    "· 之后 已确认",
    "> 引用里的 `代码` 与 ·强调·",
    "地址 ·，其后已确认。",
  ]);
  assert.deepEqual(read(text), [
    "见 · 测试 ·。",
    "标题 ·在这里· 属性里。",
    "正文 · 之后。",
    "见 ·说明· 和 ·。",
    "·",
    "·",
    "· 之后 已确认",
    "> 引用里的 · 与 ·强调·",
    "地址 ·，其后已确认。",
  ]);
  // A line is reported as it is written, for the checks that read the text itself.
  assert.equal(splitFences(text)[1].body, '标题 <span title="测试 `b`">在这里</span> 属性里。');
});

test("splitFences reads a document with Windows line endings, or with old Mac ones, as the same document", () => {
  const text = "# 标题\r\n\r\n> 引用里的 `代码`\r\n\r\n```ts\r\nconst x = 1;\r\n```\r\n";
  const problems: string[] = [];
  const items = splitFences(text, problems);
  assert.deepEqual(problems, [], "every token is placed");
  assert.deepEqual(shape(items).filter((item) => item.inside), [{ line: 5, info: "ts", body: "const x = 1;", inside: true }]);
  assert.equal(items[2].shown.replace(/\u0000+/g, "·"), "> 引用里的 `代码`");
  assert.deepEqual(items, splitFences(text.replace(/\r/g, "")), "line for line what the same document with line feeds alone gives");
  assert.deepEqual(splitFences("> 甲\r> 乙\r"), splitFences("> 甲\n> 乙\n"), "a carriage return that stands alone is a line end");
});

test("withLineFeeds leaves a line feed before a carriage return out and keeps the line numbers", () => {
  assert.equal(withLineFeeds("甲\r\n乙\r丙\n丁"), "甲\n乙\n丙\n丁");
  assert.equal(withLineFeeds("甲\n乙"), "甲\n乙");
});

test("splitFences leaves the marker of the next block where it is when a token ends with a line feed", () => {
  // An indented block inside a block quote, every line behind a tab. The parser keeps it without the quote markers,
  // so it is looked for tolerantly; taking the next line's marker with it would hand that line, which the reader does
  // see, to the block and read no more.
  const problems: string[] = [];
  const items = splitFences("> \t<!-- 一条注释 -->\n> \t被注释掉的行\n> 读者看得到的行\n", problems);
  assert.deepEqual(problems, [], "every token is placed");
  assert.deepEqual(
    items.map((item) => [item.line, item.inside, item.prose]),
    [
      [1, true, ""],
      [3, false, "> 读者看得到的行"],
      [4, false, ""],
    ],
    "the block is the two indented lines and the line after it is read on its own",
  );
});

test("splitFences reads an indented code block that begins with three backticks as code, not as a fence left open", () => {
  const problems: string[] = [];
  const items = splitFences("    ```\n    甲\n\n正文\n> \t```\n> 乙\n", problems);
  assert.deepEqual(problems, [], "every token is placed");
  assert.deepEqual(
    items.map((item) => [item.line, item.inside, item.prose]),
    [
      [1, true, ""],
      [3, false, ""],
      [4, false, "正文"],
      [5, true, ""],
      [6, false, "> 乙"],
      [7, false, ""],
    ],
    "the indented block covers its own lines, at the top and inside a block quote, and the lines after it are prose",
  );
  assert.deepEqual(shape(items).filter((item) => item.inside).map((item) => item.info), ["", ""], "an indented block has no language");
  assert.throws(() => splitFences("```ts\nconst a = 1;"), /unterminated code fence opened at line 1/);
  assert.throws(() => splitFences("> ```ts\n> const a = 1;"), /unterminated code fence opened at line 1/, "a fence left open inside a block quote is still one");
});

test("splitFences names what it could not place in the document", () => {
  const problems: string[] = [];
  const items = splitFences("# 标题\n\n正文。", problems);
  assert.deepEqual(problems, [], "an ordinary document is placed without a gap");
  assert.deepEqual(shape(items), [
    { line: 1, info: "", body: "# 标题", inside: false },
    { line: 2, info: "", body: "", inside: false },
    { line: 3, info: "", body: "正文。", inside: false },
  ]);
});

// ---- rule 1: declarations ------------------------------------------------------------------------------------------

test("codeOnly blanks comments and string contents and keeps code, line breaks and template expressions", () => {
  const cleaned = codeOnly('const a = 1; // const fake = 2;\n/* const\n other = 3; */ const b = "const inside = 4;";\nconst c = `x ${deep + 1} y`;');
  assert.equal(cleaned.includes("fake"), false);
  assert.equal(cleaned.includes("other"), false);
  assert.equal(cleaned.includes("inside"), false);
  assert.equal(cleaned.includes("x ${"), false, "the text of a template literal is blanked");
  assert.equal(cleaned.includes("${deep + 1}"), true, "its expression stays code");
  assert.equal(cleaned.split("\n").length, 4, "line breaks are kept, the one inside the comment included");
});

test("codeOnly treats a regular-expression literal as opaque: its comment marks and braces are neither", () => {
  const cleaned = codeOnly('const a = /}/;\nconst b = /[//]/;\nconst c = /[/*]/;\nconst d = /a\\/b/g;\nconst e = (x + y) / 2;\nconst f = x / y;\nconst g = text.replace(/[^\\d]/g, "");');
  assert.equal(cleaned.includes("const b"), true, "`//` inside a regex did not start a comment");
  assert.equal(cleaned.includes("const c"), true, "`/*` inside a regex did not start a comment");
  assert.equal(cleaned.includes("const e"), true);
  assert.equal(cleaned.includes("const f"), true);
  assert.equal(cleaned.includes("x + y) / 2"), true, "division is left as it is");
  assert.equal(cleaned.includes("x / y"), true);
  // The brace inside the first regex is gone, so it cannot bring the depth of the statements back to zero.
  assert.deepEqual(topLevelStatements(cleaned).length, 7);
});

test("codeOnly tells a regular expression after the header of a control statement from a division", () => {
  // A `/` after `)` used to be read as division whatever came before the bracket, so the text of a regular expression
  // stayed code, and a declaration written in it counted.
  assert.equal(codeOnly("if (Math.random() > 0.5) /;const shape = 1;/.test(x);").includes("const shape"), false, "a regular expression after if (…) is opaque");
  assert.equal(codeOnly("while (done) /const fake = 1;/.test(s);").includes("const fake"), false);
  assert.equal(codeOnly("const ratio = (a + b) / 2;").includes("(a + b) / 2"), true, "after a grouping it is division");
  assert.equal(codeOnly("const half = total() / 2;").includes("total() / 2"), true, "after a call too");
  assert.equal(codeOnly("const a = foo.return / 2;").includes("foo.return / 2"), true, "a property named like a keyword is still a value");
  assert.equal(codeOnly("const b = x / y / 2;").includes("x / y / 2"), true);
  assert.equal(codeOnly("const c = /[/*]/;\nconst d = a / b;").split("\n")[1], "const d = a / b;", "a comment mark inside a regular expression is not a comment");
  assert.equal(codeOnly("const n = count++ / 2;").includes("count++ / 2"), true, "after a postfix operator it is division");
  // A semicolon ends a statement: the `/` after it starts a regular expression, in which a declaration is no declaration.
  for (const literal of ["/;const borrowed = 2;/", "/'`;const borrowed = 2;/"]) {
    const code = codeOnly(`export const a = 1;\n${literal}.test(s);`);
    assert.equal(code.includes("const borrowed"), false, `${literal}: a regular expression after a semicolon is opaque`);
  }
  assert.equal(codeOnly("export default /const fake = 1;/;").includes("const fake"), false, "and after export default");
  assert.equal(codeOnly("for (let i = 0; i < n / 2; i += 1) use(i);").includes("n / 2"), true, "a division inside the header of a for loop is still a division");
});

test("targetNames reads a plain name, object and array patterns, and leaves keys and default values out", () => {
  assert.deepEqual(targetNames("a"), ["a"]);
  assert.deepEqual(targetNames("{ left, right: r }"), ["left", "r"]);
  assert.deepEqual(targetNames("[first, , ...rest]"), ["first", "rest"]);
  assert.deepEqual(targetNames("{ [Symbol.iterator]: first }"), ["first"], "a computed key binds only its target");
  assert.deepEqual(targetNames('{ "k": r }'), ["r"], "a string key binds only its target");
  assert.deepEqual(targetNames("{ timeout = 1000, signal }"), ["timeout", "signal"], "a default value is not a binding and does not hide the next one");
  assert.deepEqual(targetNames("{ a: { b }, c = fn(1, { d: 2 }) }"), ["b", "c"]);
});

test("topLevelStatements cuts at semicolons and at braces that close a function, a class or a block", () => {
  assert.deepEqual(topLevelStatements(codeOnly('import { a } from "x";\nconst one = {\n  n: 1,\n};\nfunction two() {\n  return 2;\n}\nexport const three = 3, four = four;\nclass Five {\n  m() {}\n}\nif (a) {\n  b();\n}\nconst six = { m() {} }, seven = 7;')), [
    'import { a } from " "',
    "const one = {\n  n: 1,\n}",
    "function two() {\n  return 2;\n}",
    "export const three = 3, four = four",
    "class Five {\n  m() {}\n}",
    "if (a) {\n  b();\n}",
    "const six = { m() {} }, seven = 7",
  ]);
});

test("declaredNames lists top-level declarations with their kind and nothing from comments, strings or nested scopes", () => {
  const body = [
    "// const commented = 1;",
    "/* const blockCommented = 2; */",
    'const text = `const inString = 3;`;',
    "function outer() {",
    "  const nested = 4;",
    "}",
    "export default async function* generate() {}",
    "export interface Shape {",
    "  side: number;",
    "}",
    "type Alias = string;",
    "declare const ambient: number;",
    "export const { left, right: r } = pair as { left: number; right: number }, second = 2, third = fn(1, 2);",
    "class Widget {}",
    "enum Color { Red }",
    'import fs, { readFileSync, rename as renamed, type OnlyType } from "node:fs";',
    'import * as path from "node:path";',
  ].join("\n");
  assert.deepEqual([...declaredNames(body)], [
    ["text", "value"],
    ["outer", "hoists"],
    ["generate", "hoists"],
    ["Shape", "hoists"],
    ["Alias", "hoists"],
    ["ambient", "value"],
    ["left", "value"],
    ["r", "value"],
    ["second", "value"],
    ["third", "value"],
    ["Widget", "value"],
    ["Color", "value"],
    ["readFileSync", "hoists"],
    ["renamed", "hoists"],
    ["OnlyType", "hoists"],
    ["fs", "hoists"],
    ["path", "hoists"],
  ]);
});

test("declaredNames follows a pattern with defaults and computed keys, and ignores names inside a regex literal", () => {
  assert.deepEqual([...declaredNames("declare const options: { timeout?: number; signal?: AbortSignal };\nexport const { timeout = 1000, signal } = options;").keys()], ["options", "timeout", "signal"]);
  assert.deepEqual([...declaredNames("export const { [Symbol.iterator]: first } = { [Symbol.iterator]: 1 };").keys()], ["first"], "the names of a computed key are not bindings");
  assert.deepEqual([...declaredNames("const x = 1, { a = 2, b } = o, y = 3;").keys()], ["x", "a", "b", "y"]);
  assert.deepEqual([...declaredNames("const re = /}/;\nfunction f() {\n  const inner = 1;\n  return inner;\n}")], [
    ["re", "value"],
    ["f", "hoists"],
  ], "a brace inside a regex does not let a nested declaration count as top-level");
  assert.deepEqual([...declaredNames("const re = /[//]/;\nconst after = 1;")], [
    ["re", "value"],
    ["after", "value"],
  ]);
  assert.deepEqual([...declaredNames("if (Math.random() > 0.5) /;const shape = 1;/;\nexport {};").keys()], [], "a declaration written inside a regular expression after if (…) declares nothing");
  // A malformed import gives a clause that is no identifier: nothing is declared, and nothing crashes.
  assert.deepEqual([...declaredNames('import ( from "x";\nexport {};').keys()], []);
});

// ---- rule 1: what a block is, given its diagnostics -----------------------------------------------------------------

/** One block per entry, as they stand in a document; no diagnostics unless given. */
function classify(bodies: Array<[body: string, diagnostics?: Array<[code: number, message: string, line: number, column: number]>]>) {
  const blocks = bodies.map(([body], index) => ({ file: "doc.md", rel: "references/doc.md", line: 10 * (index + 1), body }));
  const table = new Map(blocks.map((block, index) => [block, (bodies[index][1] ?? []).map(([code, message, line, column]): Diagnostic => ({ code, message, line, column }))]));
  return classifyBlocks(blocks, (block) => table.get(block) ?? []).map((result) => `${result.verdict}: ${result.problems.join(" | ")}`);
}

const missing = (name: string): Array<[number, string, number, number]> => [[2304, `Cannot find name '${name}'`, 1, 18]];
const any = (parameter: string, column: number): Array<[number, string, number, number]> => [[7006, `Parameter '${parameter}' implicitly has an 'any' type`, 1, column]];

test("a block with no error is complete; one that only misses what another block declares is a snippet", () => {
  assert.deepEqual(classify([["export const a = 1 + 1;"]]), ["complete: "]);
  assert.deepEqual(classify([["export const area = Shape.side;", missing("Shape")], ["export interface Shape {\n  side: number;\n}"]]), ["snippet: ", "complete: "]);
  // A function can be used before its declaration wherever the blocks sit.
  assert.deepEqual(classify([["export const run = later();", missing("later")], ["export function later(): number {\n  return 1;\n}"]]), ["snippet: ", "complete: "]);
});

test("a value declared in a later block does not make the block a snippet", () => {
  assert.deepEqual(classify([["export const probeUse = probeLaterValue;", missing("probeLaterValue")], ["const probeLaterValue = 1;\nexport {};"]]), [
    "error: code block: TS2304 Cannot find name 'probeLaterValue' (it is declared in the block at line 20, below this one: move that block up, or make it a function)",
    "complete: ",
  ]);
});

test("a name declared only in a comment, a string, a nested scope or a regular expression of another block stays missing", () => {
  for (const other of [
    "/*\nconst shape = 1;\n*/\nexport {};",
    "export const text = `\nconst shape = 1;\n`;",
    "export function outer() {\n  const shape = 1;\n  return shape;\n}",
    "if (Math.random() > 0.5) /;const shape = 1;/;\nexport {};",
  ]) {
    assert.equal(classify([["export const area = shape;", missing("shape")], [other]])[0].startsWith("error:"), true, other);
  }
});

test("an implicit any is a snippet only when its own annotation names a type another block declares", () => {
  const shape = "export interface Shape {\n  side: number;\n}";
  assert.deepEqual(classify([["export const id = (value) => value;", any("value", 18)]]), ["error: code block: TS7006 Parameter 'value' implicitly has an 'any' type"]);
  assert.deepEqual(classify([["export const area = (shape: Shape) => 1;", any("shape", 22)], [shape]]), ["snippet: ", "complete: "]);
  // Two parameters on one line: only the one with the borrowed type is excused.
  assert.deepEqual(classify([["export const pick = (shape: Shape, other) => other;", [...any("shape", 22), ...any("other", 37)]], [shape]]), [
    "error: code block: TS7006 Parameter 'other' implicitly has an 'any' type",
    "complete: ",
  ]);
  assert.deepEqual(classify([["export const pick = (value, other: Shape) => other;", [...any("value", 22), ...any("other", 29)]], [shape]]), [
    "error: code block: TS7006 Parameter 'value' implicitly has an 'any' type",
    "complete: ",
  ], "a later parameter's annotation does not vouch for an earlier one");
  // An annotation that exists only in a comment is none: the line is read without its comments.
  assert.deepEqual(classify([["export const f = (value /*: Shape*/) => value;", any("value", 19)], [shape]]), [
    "error: code block: TS7006 Parameter 'value' implicitly has an 'any' type",
    "complete: ",
  ]);
  assert.deepEqual(classify([["export const f = (value: /* the shape */ Shape) => value;", any("value", 19)], [shape]]), ["snippet: ", "complete: "], "a comment next to a real annotation does not hide it");
  // An annotation that runs over two lines is read whole.
  assert.deepEqual(classify([["export const g = (\n  value: Shape,\n) => value;", [[7006, "Parameter 'value' implicitly has an 'any' type", 2, 3]]], [shape]]), ["snippet: ", "complete: "]);
});

test("the order of the diagnostics does not matter, and a real error next to a missing name is still an error", () => {
  const shape = "export interface Shape {\n  side: number;\n}";
  assert.deepEqual(classify([["export const area = (shape: Shape) => 1;", [[7006, "Parameter 'shape' implicitly has an 'any' type", 1, 22]]], [shape]]), ["snippet: ", "complete: "]);
  assert.deepEqual(classify([["export const area = (shape: Shape) => 1;", [[2304, "Cannot find name 'Shape'", 1, 22], [7006, "Parameter 'shape' implicitly has an 'any' type", 1, 22]]], [shape]]), ["snippet: ", "complete: "]);
  assert.deepEqual(
    classify([["export const area: Shape = 1;\nexport const bad: number = 'text';", [[2304, "Cannot find name 'Shape'", 1, 20], [2322, "Type 'string' is not assignable to type 'number'", 2, 26]]], [shape]]),
    ["error: code block: TS2322 Type 'string' is not assignable to type 'number'", "complete: "],
  );
});

test("a diagnostic that points outside the block is an error, not a crash", () => {
  assert.equal(classify([["export const id = (value) => value;", [[7006, "Parameter 'value' implicitly has an 'any' type", 99, 400]]]])[0].startsWith("error:"), true);
});

test("a borrowed name may contain a dollar, and a generic annotation of one parameter does not excuse the next", () => {
  assert.equal(classify([["export const f = (v: $Shape) => v;", any("v", 19)], ["export interface $Shape {}\nexport {};"]])[0], "snippet: ", "the dollar is matched literally");
  assert.equal(classify([["export const g = (value: Map<string, Shape>) => value;", any("value", 19)], ["export interface Shape {}\nexport {};"]])[0], "snippet: ", "a comma inside angle brackets is part of the annotation");
  assert.equal(
    classify([["export const h = (first: Map<string, Shape>, second) => second;", [...any("first", 19), ...any("second", 44)]], ["export interface Shape {}\nexport {};"]])[0],
    "error: code block: TS7006 Parameter 'second' implicitly has an 'any' type",
  );
});
