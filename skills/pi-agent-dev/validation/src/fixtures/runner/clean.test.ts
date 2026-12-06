// Run through run-tests.mjs by 30-server-hardening.test.ts: a file that leaves nothing behind must pass.
import assert from "node:assert/strict";
import { test } from "node:test";

test("clean probe", () => {
  assert.equal(1 + 1, 2);
});
