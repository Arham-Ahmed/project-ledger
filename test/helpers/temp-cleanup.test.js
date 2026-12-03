import nodeTest from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";
import { registerTempRoot, testWithTempCleanup } from "./temp-cleanup.mjs";

const test = testWithTempCleanup(nodeTest);

function runFailureProbe(root, testOptions, callbackBody) {
  const marker = path.join(root, "created-root.txt");
  const helperUrl = pathToFileURL(
    path.resolve(path.dirname(fileURLToPath(import.meta.url)), "temp-cleanup.mjs"),
  ).href;
  const probe = path.join(root, "probe.test.mjs");
  fs.writeFileSync(
    probe,
    `import nodeTest from "node:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { testWithTempCleanup, registerTempRoot } from ${JSON.stringify(helperUrl)};
const test = testWithTempCleanup(nodeTest);
test("cleanup probe", ${JSON.stringify(testOptions)}, async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "ledger-cleanup-probe-"));
  registerTempRoot(root);
  fs.writeFileSync(${JSON.stringify(marker)}, root);
  ${callbackBody}
});
`,
  );
  const env = Object.fromEntries(
    Object.entries(process.env).filter(([key]) => key !== "NODE_TEST_CONTEXT"),
  );
  return {
    marker,
    result: spawnSync(process.execPath, ["--test", probe], {
      encoding: "utf8",
      timeout: 10_000,
      env,
    }),
  };
}

test("removes fixture directories when a test callback throws", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "ledger-cleanup-parent-"));
  registerTempRoot(root);
  const { marker, result } = runFailureProbe(root, {}, 'throw new Error("expected failure");');
  assert.notEqual(result.status, 0, `${result.stdout}\n${result.stderr}`);
  const created = fs.readFileSync(marker, "utf8");
  assert.equal(fs.existsSync(created), false, "throwing test fixture must be removed");
});

test("removes fixture directories when a test times out", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "ledger-cleanup-parent-"));
  registerTempRoot(root);
  const { marker, result } = runFailureProbe(root, { timeout: 100 }, "await new Promise(() => {});");
  assert.notEqual(result.status, 0, `${result.stdout}\n${result.stderr}`);
  const created = fs.readFileSync(marker, "utf8");
  assert.equal(fs.existsSync(created), false, "timed-out test fixture must be removed");
});
