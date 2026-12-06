#!/usr/bin/env node
// Runs the test files with HOME pointed at a throwaway directory, fails when a test leaves anything there, and
// fails when, in any file, fewer top-level tests reported a result than the file declares.
//
// Any component built without an explicit path (a ModelRuntime without authPath, services without modelRuntime or
// agentDir) falls back to the default agent directory, which is ~/.pi/agent on a real machine: the user's own
// credentials, settings and sessions. Here that directory lives inside the throwaway HOME, so nothing reaches the
// user's files, and anything left behind at the end is listed. To find the test responsible, run the files one by one.
//
//   npm test                                      # every file, through this script
//   node run-tests.mjs src/04-sessions.test.ts [more…]   # only these files, same protection
//
// What this catches: anything created below the sandbox HOME, including empty directories and symbolic links; a
// PI_CODING_AGENT_DIR inherited from the parent shell; a requested test file that does not exist (node --test runs
// nothing for it and still exits 0); a file in which fewer top-level tests reported a result than the file declares
// (a file that declares none, a process.exit() inside a test, a file that ends early, a declared test that is never
// reached), compared file by file, so that another file's subtests cannot make up for it; a test marked todo in any
// form, which never runs and so verifies nothing; and, for a default run, a file in src/ that would never run because
// its name is neither a test nor one of the known helpers.
// What it reports without failing: tests skipped on this platform (test("...", { skip }), test.skip(...), t.skip()),
// listed by name and with their reason in every run, because the documents cite them and their citations were not
// exercised here.
// How it counts: a second reporter, test-accounting.mjs, runs in the process that runs the test files and reports over
// a pipe what it saw for each file. A test file cannot write to that pipe, and it cannot write to a report file,
// because there is none.
// What it cannot catch: a test that points HOME or PI_CODING_AGENT_DIR somewhere else itself and writes there, or a
// path that does not come from os.homedir() at all (os.userInfo().homedir, for one), which is outside this sandbox.
// Running `node --test` directly skips all of it.
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readlinkSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { testTitle, TEST_TITLE } from "./src/verify-docs-rules.ts";

const validationDir = dirname(fileURLToPath(import.meta.url));
const requested = process.argv.slice(2);
if (requested.length === 0) {
  // A test file whose name lost ".test" would be skipped by the default run without a word.
  const helpers = new Set(["kit.ts", "server-kit.ts", "verify-docs-rules.ts"]);
  // Test files that are run by one test only, through this script and by name: the default run must not take them.
  const fixtures = new Set(["fixtures/runner/clean.test.ts", "fixtures/runner/leaky.test.ts"]);
  const strays = readdirSync(join(validationDir, "src"), { recursive: true })
    .filter((name) => typeof name === "string" && name.endsWith(".ts"))
    .filter((name) => (name.includes("/") ? name.endsWith(".test.ts") && !fixtures.has(name) : !name.endsWith(".test.ts") && !helpers.has(name)));
  if (strays.length > 0) {
    console.error(`src/ has files that would never run: a test file in a directory below src/ (the default run takes src/*.test.ts only), or a TypeScript file in src/ that is neither a test nor a known helper: ${strays.join(", ")}`);
    process.exit(1);
  }
}
const files = requested.length > 0 ? requested : readdirSync(join(validationDir, "src")).filter((name) => name.endsWith(".test.ts")).sort().map((name) => join("src", name));
if (files.length === 0) {
  console.error("no test files to run");
  process.exit(1);
}
// A file that is asked for and does not exist: node --test neither runs nor reports it, and exits 0.
const missing = requested.filter((file) => !existsSync(resolve(validationDir, file)));
if (missing.length > 0) {
  console.error(`no such test file(s): ${missing.join(", ")}`);
  process.exit(1);
}
// What each file declares: how many tests start a line, and which titles are written out in full. Both are compared,
// file by file, with what the test runner reports for that file afterwards. The count alone can be made up: a
// declared test that never runs passes unnoticed when other tests of the same file, indented or made in a loop,
// report in its place. A title that reported no result cannot. Titles are read the way verify-docs.mjs reads them.
const declared = new Map(
  // resolve, not join: a file may be given as an absolute path.
  files.map((file) => {
    const text = readFileSync(resolve(validationDir, file), "utf8");
    // A title with an interpolation in it is not known until the file runs, so it is not looked for.
    const titles = [...text.matchAll(TEST_TITLE)].map((match) => testTitle(match[2])).filter((title) => !title.includes("${"));
    // A suite declared at the start of a line is work too: its tests are indented, and none of them starts a line.
    const suites = (text.match(/^describe\(/gm) ?? []).length;
    return [file, { count: (text.match(/^test\(/gm) ?? []).length, suites, titles }];
  }),
);
const empty = [...declared].filter(([, { count, suites }]) => count === 0 && suites === 0).map(([file]) => file);
if (empty.length > 0) {
  console.error(`no test declared (a line starting with test(…) or describe(…); test.skip(…), test.todo(…) and { todo: true } declare work that never runs), so nothing would be verified: ${empty.join(", ")}`);
  process.exit(1);
}

const sandboxHome = mkdtempSync(join(tmpdir(), "pi-agent-dev-sandbox-home-"));
/** A path as the file system spells it, so that a path through a symbolic link and the link itself compare equal. */
const realpathOf = (path) => (existsSync(path) ? realpathSync(path) : resolve(path));
// Every entry below `path`, directories included; a symbolic link is named together with its target.
const walk = (path) =>
  readdirSync(path, { withFileTypes: true }).flatMap((entry) => {
    const child = join(path, entry.name);
    if (entry.isSymbolicLink()) return [`${child} -> ${readlinkSync(child)}`];
    return entry.isDirectory() ? [child, ...walk(child)] : [child];
  });

let status = 1;
try {
  const env = { ...process.env, HOME: sandboxHome, USERPROFILE: sandboxHome };
  // The default agent directory follows PI_CODING_AGENT_DIR before HOME, so an inherited value would lead straight out of the sandbox.
  delete env.PI_CODING_AGENT_DIR;
  // Started from inside a test file (the regression test in 30-server-hardening.test.ts), node --test would otherwise
  // refuse to run anything and report success for zero tests.
  delete env.NODE_TEST_CONTEXT;
  let result;
  try {
    // The spec reporter stays on stdout for the reader. The exit code alone says nothing about how many tests ran, so
    // a second reporter accounts for each file; it writes to stderr, which this process holds as a pipe, so that what
    // a test file could write cannot stand for its report.
    result = spawnSync(
      process.execPath,
      [
        "--test",
        "--test-concurrency=1",
        "--test-timeout=60000",
        "--test-reporter=spec",
        "--test-reporter-destination=stdout",
        `--test-reporter=${join(validationDir, "test-accounting.mjs")}`,
        "--test-reporter-destination=stderr",
        ...files,
      ],
      {
        cwd: validationDir,
        stdio: ["inherit", "inherit", "pipe"],
        encoding: "utf8",
        maxBuffer: 256 * 1024 * 1024,
        env,
        // A run whose event loop never drains (a timer or a run loop a test left behind) fails instead of hanging.
        timeout: 15 * 60 * 1000,
        killSignal: "SIGKILL",
      },
    );
  } catch (error) {
    // spawnSync throws ETIMEDOUT instead of returning a signal when the timeout passes.
    status = 1;
    console.error(`\nThe test process was killed (timeout): a test left something running that never settled.\n${error instanceof Error ? error.message : error}`);
    throw error;
  }
  if (result.error) throw result.error;
  status = result.status ?? 1;
  if (result.signal !== null) {
    status = 1;
    console.error(`\nThe test process was killed (${result.signal}): a test left something running that never settled.`);
  }

  const MARK = "PI_AGENT_DEV_ACCOUNTING ";
  const reported = (result.stderr ?? "").split("\n").findLast((line) => line.startsWith(MARK));
  // Whatever else the test runner printed on stderr is the reader's to see (a file it could not run, a warning).
  for (const line of (result.stderr ?? "").split("\n")) if (line !== "" && !line.startsWith(MARK)) console.error(line);
  let accounting;
  try {
    accounting = JSON.parse(reported?.slice(MARK.length) ?? "");
  } catch {
    accounting = undefined;
  }
  if (!accounting?.summary || !Array.isArray(accounting.files)) {
    status = 1;
    console.error("\nThe test runner's accounting is missing or incomplete, so the exit code alone would have stood for success.");
  } else {
    const of = new Map(accounting.files.map(([file, record]) => [realpathOf(file), record]));
    const short = [];
    const silent = [];
    const todos = [];
    const skipped = [];
    for (const [file, { count, titles }] of declared) {
      const record = of.get(realpathOf(resolve(validationDir, file)));
      if (!record || record.top < count) short.push(`${file}: ${record?.top ?? 0} ran, for ${count} declared tests`);
      const reported = new Set(record?.names ?? []);
      for (const title of titles) if (!reported.has(title)) silent.push(`${file}: ${title}`);
      for (const { name, reason } of record?.todo ?? []) todos.push(`${name}${reason ? ` (todo: ${reason})` : ""}`);
      for (const { name, reason } of record?.skipped ?? []) skipped.push(`${name}${reason ? ` (${reason})` : ""}`);
    }
    if (short.length > 0) {
      status = 1;
      console.error(
        `\nIn ${short.length} file(s) fewer top-level tests reported a result than are declared: a test file ended early (process.exit() inside a test, or a crash that was swallowed), or a declared test never ran (a condition that is false on this platform, a test that is never reached). Subtests do not count towards a file's tests:`,
      );
      for (const line of short) console.error(`- ${line}`);
    }
    if (silent.length > 0) {
      status = 1;
      console.error(`\nIn ${silent.length} case(s) a test whose title is written out in its file reported no result: it never ran, whatever else that file reported (tests indented inside a block, or made in a loop, do not stand in for it):`);
      for (const line of silent) console.error(`- ${line}`);
    }
    // Whatever form it takes ({ todo: true }, test.todo(...), t.todo()), a todo test never runs: it is declared
    // work, not evidence, and it must not hide behind a real test in the same file.
    if (todos.length > 0) {
      status = 1;
      console.error(`\n${todos.length} test(s) are marked todo and so never ran; a todo test verifies nothing:`);
      for (const line of todos) console.error(`- ${line}`);
    }
    if (skipped.length > 0) {
      // A skipped test is not a failure (the suite has tests that only run on one platform), but it proved nothing, so
      // it is named in every run, whether or not something else failed.
      console.log(`\nnote: ${skipped.length} test(s) skipped on this platform, so the documents' citations of them were not exercised here:`);
      for (const line of skipped) console.log(`- ${line}`);
    }
  }

  const written = walk(sandboxHome).map((path) => relative(sandboxHome, path));
  if (written.length > 0) {
    status = 1;
    console.error("\nA test left something in the sandbox HOME instead of a path of its own:");
    for (const path of written) console.error(`- ${path}`);
    console.error("Pass agentDir / authPath / modelRuntime explicitly in that test, or set PI_CODING_AGENT_DIR to a temporary directory and restore it.");
  } else if (status === 0) {
    console.log("default agent directory check: nothing was written under the sandbox HOME");
  }
} finally {
  // Only the two directories this run created go, and only where this run created them: a path that is empty or
  // somewhere else is named and left alone. (On 2026-12-05 a cleanup step in a shell command removed a home
  // directory, because the variable in it did not hold what the command's author meant it to.)
  for (const [path, prefix] of [[sandboxHome, "pi-agent-dev-sandbox-home-"]]) {
    if (typeof path === "string" && dirname(path) === resolve(tmpdir()) && basename(path).startsWith(prefix)) {
      rmSync(path, { recursive: true, force: true });
    } else {
      console.error(`not removing ${JSON.stringify(path)}: it is not a ${prefix}* directory directly under the OS temporary directory`);
    }
  }
}
process.exit(status);
