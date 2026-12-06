// Only ever run through run-tests.mjs (see 30-server-hardening.test.ts): this file writes into the default agent
// directory and out of the sandbox through a symbolic link on purpose, to prove that the runner notices.
import assert from "node:assert/strict";
import { rmSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";

test("leaky probe: default agent directory, plus a write out of the sandbox through a symlink", async () => {
  const runtime = await ModelRuntime.create(); // no authPath: the default agent directory
  await runtime.settleCredentialWrites();
  const link = join(homedir(), "escape");
  symlinkSync(tmpdir(), link, "dir");
  const through = join(link, "dg-runner-probe.txt");
  writeFileSync(through, "written through a symlink");
  rmSync(through);
  assert.ok(true);
});
