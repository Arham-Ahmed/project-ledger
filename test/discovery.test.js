import nodeTest from "node:test";
import { registerTempRoot, testWithTempCleanup } from "./helpers/temp-cleanup.mjs";
const test = testWithTempCleanup(nodeTest);
function spawnSync(command, args, options = {}) {
  return nodeSpawnSync(command, args, { timeout: 30_000, ...options });
}
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync as nodeSpawnSync } from "node:child_process";
import { buildRepositoryInventory, formatRepositoryInventory } from "../src/lib/discovery.mjs";

function tempDir(prefix = "ledger-discovery-") {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  registerTempRoot(dir);
  return dir;
}



function git(cwd, args) {
  const result = spawnSync("git", args, { cwd, encoding: "utf8" });
  assert.equal(result.status, 0, result.stderr || result.stdout);
}

function initGit(dir) {
  git(dir, ["init", "-q"]);
  git(dir, ["config", "user.name", "Project Ledger Tests"]);
  git(dir, ["config", "user.email", "ledger-tests@example.invalid"]);
}

test("Git discovery is deterministic and classifies project metadata without executing scripts", () => {
  const dir = tempDir();
  initGit(dir);
  fs.mkdirSync(path.join(dir, "src"), { recursive: true });
  fs.mkdirSync(path.join(dir, "node_modules/pkg"), { recursive: true });
  fs.writeFileSync(path.join(dir, "package.json"), JSON.stringify({
    name: "fixture-app",
    version: "1.2.3",
    scripts: { test: "touch SHOULD_NOT_EXIST", build: "node build.js" },
    dependencies: { "@nestjs/core": "^10.0.0", express: "^4.0.0" }
  }));
  fs.writeFileSync(path.join(dir, "src/index.ts"), "export const main = true;\n");
  fs.writeFileSync(path.join(dir, "src/user.test.ts"), "test fixture\n");
  fs.writeFileSync(path.join(dir, ".env"), "TOKEN=must-never-be-read\n");
  fs.writeFileSync(path.join(dir, ".gitignore"), "ignored.txt\n");
  fs.writeFileSync(path.join(dir, "ignored.txt"), "ignore me");
  fs.writeFileSync(path.join(dir, "node_modules/pkg/index.js"), "module.exports = 1");
  fs.symlinkSync(path.join(dir, "src/index.ts"), path.join(dir, "src/linked.ts"));
  fs.writeFileSync(path.join(dir, "untracked.py"), "print('ok')\n");
  git(dir, ["add", "-A"]);
  git(dir, ["commit", "-m", "fixture"]);

  const first = buildRepositoryInventory(dir);
  const second = buildRepositoryInventory(dir);
  assert.deepEqual(first, second);
  assert.equal(first.repository.source, "git");
  assert.equal(first.packages[0].name, "fixture-app");
  assert.deepEqual(first.packages[0].scripts, ["build", "test"]);
  assert.deepEqual(first.packages[0].frameworks, ["Express", "NestJS"]);
  assert.equal(first.summary.byLanguage.TypeScript, 2);
  assert.ok(first.testFiles.includes("src/user.test.ts"));
  assert.ok(first.entryPointCandidates.includes("src/index.ts"));
  assert.ok(first.skipped.some((item) => item.path === ".env" && item.reason === "secret_sensitive_path"));
  assert.ok(first.skipped.some((item) => item.path === "src/linked.ts" && item.reason === "symlink_not_followed"));
  assert.ok(!first.files.some((item) => item.path.startsWith("node_modules/")));
  assert.ok(!first.files.some((item) => item.path === "ignored.txt"));
  assert.ok(!JSON.stringify(first).includes("must-never-be-read"));
  assert.ok(!fs.existsSync(path.join(dir, "SHOULD_NOT_EXIST")));
  assert.match(formatRepositoryInventory(first), /REPOSITORY ANALYSIS/);
});

test("malformed manifests produce warnings and do not abort discovery", () => {
  const dir = tempDir();
  fs.writeFileSync(path.join(dir, "package.json"), "{ invalid json");
  fs.writeFileSync(path.join(dir, "app.js"), "export default 1;\n");
  const report = buildRepositoryInventory(dir);
  assert.equal(report.repository.source, "filesystem_fallback");
  assert.equal(report.summary.indexed, 2);
  assert.equal(report.warnings[0].code, "MANIFEST_PARSE_FAILED");
  assert.ok(report.files.some((item) => item.path === "app.js"));
});

test("file limit is enforced and reported", () => {
  const dir = tempDir();
  fs.writeFileSync(path.join(dir, "a.js"), "a");
  fs.writeFileSync(path.join(dir, "b.py"), "b");
  fs.writeFileSync(path.join(dir, "c.go"), "c");
  const report = buildRepositoryInventory(dir, { maxFiles: 2 });
  assert.equal(report.summary.indexed, 2);
  assert.ok(report.skipped.some((item) => item.reason === "max_files_limit"));
});

test("analyze CLI emits a machine-readable repository report", () => {
  const dir = tempDir();
  fs.writeFileSync(path.join(dir, "app.js"), "export default true;\\n");
  const cliPath = fileURLToPath(new URL("../bin/project-ledger.js", import.meta.url));
  const result = spawnSync(process.execPath, [cliPath, "analyze", "--json"], {
    cwd: dir,
    encoding: "utf8",
    timeout: 10_000
  });
  assert.equal(result.error, undefined, result.error?.message);
  assert.equal(result.status, 0, result.stderr);
  const report = JSON.parse(result.stdout);
  assert.equal(report.repository.rootName, path.basename(dir));
  assert.equal(report.summary.indexed, 1);
  assert.equal(report.files[0].path, "app.js");
});

test("invalid roots and limits fail with stable errors", () => {
  assert.throws(() => buildRepositoryInventory(path.join(os.tmpdir(), "missing-ledger-root")), /existing_directory/);
  const dir = tempDir();
  assert.throws(() => buildRepositoryInventory(dir, { maxFiles: 0 }), /positive_integer/);
});
