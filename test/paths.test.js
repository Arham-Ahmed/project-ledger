import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { ROOT, abs, read, write, append, listFiles } from "../src/lib/paths.mjs";

test("repository path helpers reject traversal and symlink escapes", () => {
  const base = fs.mkdtempSync(path.join(ROOT, ".ledger-path-test-"));
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), "ledger-path-outside-"));
  const rel = path.relative(ROOT, base);
  try {
    assert.throws(() => abs("../outside-project-ledger"), /UNSAFE_PATH/);
    write(path.posix.join(rel.split(path.sep).join("/"), "record.md"), "first");
    append(path.posix.join(rel.split(path.sep).join("/"), "record.md"), "second");
    assert.equal(read(path.posix.join(rel.split(path.sep).join("/"), "record.md")), "firstsecond\n");
    assert.deepEqual(listFiles(rel), [path.posix.join(rel, "record.md")]);
    fs.symlinkSync(outside, path.join(base, "escape"), "dir");
    assert.throws(() => abs(path.posix.join(rel.split(path.sep).join("/"), "escape", "secret.txt")), /UNSAFE_PATH/);
    assert.throws(() => write(path.posix.join(rel.split(path.sep).join("/"), "escape", "secret.txt"), "nope"), /UNSAFE_PATH/);
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
    fs.rmSync(outside, { recursive: true, force: true });
  }
});
