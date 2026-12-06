// The test runner's accountant. run-tests.mjs starts `node --test` with this file as a second reporter, and it runs in
// the process that runs the test files, not in a test file: nothing a test writes can change what it reports (the
// report used to be a file in the temporary directory, which a test could overwrite).
//
// It says, for each test file, how many of its top-level tests reported a result and under which titles, and which
// tests were skipped or marked todo. Subtests are not counted: they are a test's own, and until the seventh review a file whose tests never
// ran passed whenever another file had subtests to spare.
//
// A file that ends without having run one test is reported by node as a single passed test whose name is the file
// itself. That entry stands for the file, not for a test, and is left out; if a later version of node reports it
// differently, the regression in 30-server-hardening.test.ts (a file that exits before its first test) fails.
//
// A suite (describe(…)) is reported like a test that passed, with `details.type` set to "suite". It is not a test:
// it is not counted, and the tests inside it, which nest one level down, are not top-level tests either, so they
// are not counted; their names are kept, because a title declared inside a suite is looked for like any other.

import { realpathSync } from "node:fs";
import { resolve } from "node:path";

const standsForTheFile = (test) => {
  try {
    return realpathSync(resolve(test.name)) === realpathSync(test.file);
  } catch {
    return false;
  }
};

export default async function* accounting(source) {
  const files = new Map(); // the file a test was declared in → what was reported for it: { top, names, skipped, todo }
  let summary = false;
  for await (const event of source) {
    if (event.type === "test:summary") summary = true;
    if (event.type !== "test:pass" && event.type !== "test:fail") continue;
    const test = event.data;
    // The entry that stands for a file that could not be loaded names no file of its own.
    if (typeof test?.file !== "string") continue;
    const record = files.get(test.file) ?? { top: 0, names: [], skipped: [], todo: [] };
    const suite = test.details?.type === "suite";
    if (!suite && !standsForTheFile(test)) record.names.push(test.name);
    if (test.nesting === 0 && !suite && !standsForTheFile(test)) record.top += 1;
    if (test.todo) record.todo.push({ name: test.name, reason: typeof test.todo === "string" ? test.todo : "" });
    else if (test.skip) record.skipped.push({ name: test.name, reason: typeof test.skip === "string" ? test.skip : "" });
    files.set(test.file, record);
  }
  yield `PI_AGENT_DEV_ACCOUNTING ${JSON.stringify({ summary, files: [...files] })}\n`;
}
