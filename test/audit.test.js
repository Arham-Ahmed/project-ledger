import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";

const parseModule = new URL("../src/lib/parse.mjs", import.meta.url).href;

test("audit append serializes writers, fails closed on a held lock and preserves the hash chain", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "ledger-audit-lock-"));
  const auditDir = path.join(root, ".audit");
  fs.mkdirSync(auditDir, { recursive: true });
  const lock = path.join(auditDir, ".events.lock");
  const script = `import { appendAuditEvent } from ${JSON.stringify(parseModule)}; appendAuditEvent({ actor: { type: "human", id: "Test" }, action: "test.append", target: "fixture" });`;
  try {
    fs.writeFileSync(lock, JSON.stringify({ pid: 123 }));
    const blocked = spawnSync(process.execPath, ["--input-type=module", "-e", script], { cwd: root, encoding: "utf8" });
    assert.notEqual(blocked.status, 0);
    assert.match(blocked.stderr, /AUDIT_LOCKED/);
    fs.unlinkSync(lock);

    const first = spawnSync(process.execPath, ["--input-type=module", "-e", script], { cwd: root, encoding: "utf8" });
    const second = spawnSync(process.execPath, ["--input-type=module", "-e", script], { cwd: root, encoding: "utf8" });
    assert.equal(first.status, 0, first.stderr);
    assert.equal(second.status, 0, second.stderr);
    const events = fs.readFileSync(path.join(auditDir, "events.jsonl"), "utf8").trim().split("\n").map((line) => JSON.parse(line));
    assert.equal(events.length, 2);
    assert.equal(events[0].id, "EVT-000001");
    assert.equal(events[1].id, "EVT-000002");
    assert.equal(events[1].prev_hash, events[0].event_hash);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
