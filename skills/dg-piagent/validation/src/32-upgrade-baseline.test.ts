// The hand-written numbers in SKILL.md's 版本协议 must match the installed package: the baseline version and the
// 1.x changelog counts. The other two packages ship no CHANGELOG in their npm tarballs, so their counts cannot be
// checked here. The export map is pinned too, because several documents tell CommonJS hosts what fails.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const entry = fileURLToPath(import.meta.resolve("@earendil-works/pi-coding-agent"));
const packageDir = dirname(dirname(entry));
const packageJson = JSON.parse(readFileSync(join(packageDir, "package.json"), "utf8")) as {
  name: string;
  version: string;
  exports?: Record<string, unknown>;
  engines?: { node?: string };
  dependencies?: Record<string, string>;
};

/** 1.x versions in the package CHANGELOG, in file order, with the date line and whether they list breaking changes. */
function changelogVersions(): Array<{ version: string; date: string; breaking: boolean }> {
  const lines = readFileSync(join(packageDir, "CHANGELOG.md"), "utf8").split("\n");
  const versions: Array<{ version: string; date: string; breaking: boolean }> = [];
  let current: (typeof versions)[number] | undefined;
  for (const line of lines) {
    const header = line.match(/^## \[([^\]]+)\]\s*-\s*(\S+)/);
    if (header) {
      current = { version: header[1], date: header[2], breaking: false };
      versions.push(current);
    } else if (current && /^###\s+Breaking Changes\s*$/.test(line)) {
      current.breaking = true;
    }
  }
  return versions;
}

test("the package is import-only: require() fails with ERR_PACKAGE_PATH_NOT_EXPORTED", () => {
  const require = createRequire(import.meta.url);
  assert.throws(
    () => require.resolve("@earendil-works/pi-coding-agent"),
    (error: NodeJS.ErrnoException) => error.code === "ERR_PACKAGE_PATH_NOT_EXPORTED",
  );
  assert.deepEqual(Object.keys(packageJson.exports ?? {}), [".", "./rpc-entry"]);
});

test("the installed baseline is 1.8.0 with typebox 1.3.27 and Node >= 22.19.0", () => {
  assert.equal(packageJson.name, "@earendil-works/pi-coding-agent");
  assert.equal(packageJson.version, "1.8.0");
  assert.equal(packageJson.dependencies?.typebox, "1.3.27");
  assert.equal(packageJson.engines?.node, ">=22.19.0");
});

test("the 1.x version and breaking-change counts printed in SKILL.md match the installed pi-coding-agent CHANGELOG", () => {
  const oneX = changelogVersions().filter((entry) => entry.version.startsWith("1."));
  assert.equal(oneX.length, 16);
  assert.equal(oneX.at(-1)?.version, "1.0.0");
  assert.equal(oneX.at(-1)?.date, "2026-10-01");
  assert.equal(oneX.filter((entry) => entry.breaking).length, 8);

  const skill = readFileSync(new URL("../../SKILL.md", import.meta.url), "utf8");
  assert.match(skill, /1\.x 从 2026-10-01 的 1\.0\.0 到基线发了 16 个版本/);
  assert.match(skill, /`pi-coding-agent` 自己的变更记录里有 8 个带 `Breaking Changes`/);
  // The three-package total cannot be counted here: the other two packages ship no CHANGELOG. SKILL.md says where
  // the number comes from, and this only checks that it keeps saying so.
  assert.match(skill, /三个包合起来是 12 个/);
});
