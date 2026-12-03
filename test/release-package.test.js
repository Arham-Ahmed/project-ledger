import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

test("release package dry-run includes required artifacts and excludes sensitive files", () => {
  const result = spawnSync(
    process.execPath,
    [path.join(root, "scripts", "verify-release-package.mjs")],
    {
      cwd: root,
      encoding: "utf8",
      timeout: 90_000,
      maxBuffer: 4 * 1024 * 1024,
    },
  );
  assert.equal(result.status, 0, result.stderr || result.stdout);
  const report = JSON.parse(result.stdout);
  assert.equal(report.result, "PASS");
  assert.equal(report.dryRun, true);
  assert.equal(report.lifecycleScriptsDisabled, true);
  assert.deepEqual(report.missingRequiredFiles, []);
  assert.deepEqual(report.sensitiveFiles, []);
  assert.ok(report.fileCount > 0);
  assert.ok(report.unpackedSizeBytes > 0);
});
