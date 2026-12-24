import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { isMainModule } from "../src/cli.ts";

test("isMainModule is true for the script itself", () => {
  const file = new URL("../src/cli.ts", import.meta.url);
  assert.equal(isMainModule(file.pathname, file.href), true);
});

test("isMainModule is true when the script is started through a symlink", () => {
  const dir = mkdtempSync(join(tmpdir(), "pitube-cli-"));
  const link = join(dir, "pitube");
  const target = new URL("../src/cli.ts", import.meta.url);
  symlinkSync(target.pathname, link);
  assert.equal(isMainModule(link, target.href), true);
});

test("isMainModule is false for another script or a missing argv", () => {
  const dir = mkdtempSync(join(tmpdir(), "pitube-cli-"));
  const other = join(dir, "other.js");
  writeFileSync(other, "");
  const target = new URL("../src/cli.ts", import.meta.url);
  assert.equal(isMainModule(other, target.href), false);
  assert.equal(isMainModule(undefined, target.href), false);
  assert.equal(isMainModule(join(dir, "missing.js"), pathToFileURL(target.pathname).href), false);
});
