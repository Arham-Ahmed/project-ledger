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
import { spawnSync as nodeSpawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const PKG = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const BIN = path.join(PKG, "bin/project-ledger.js");

function mkTemp(prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  registerTempRoot(dir);
  return dir;
}

function run(args, cwd, { linkDeps = true } = {}) {
  return spawnSync(process.execPath, [BIN, ...args], {
    cwd,
    encoding: "utf8",
    env: {
      ...process.env,
      LEDGER_PKG_ROOT: PKG,
      LEDGER_TEST_LINK_DEPS: linkDeps ? "1" : "0",
    },
    timeout: 30_000,
  });
}

test("init scaffolds, vendors CLI, validate + doctor pass", () => {
  const dir = mkTemp("ledger-");
  const init = run(["init", "--name", "demo"], dir, { linkDeps: false });
  assert.equal(init.status, 0, init.stderr || init.stdout);
  assert.ok(fs.existsSync(path.join(dir, ".project/project.yaml")));
  assert.ok(
    fs.existsSync(path.join(dir, ".project/context.yaml")),
    "context.yaml",
  );
  assert.ok(
    fs.existsSync(path.join(dir, "docs/plans/epics/README.md")),
    "epics dir",
  );
  assert.ok(
    fs.existsSync(path.join(dir, "scripts/ledger.mjs")),
    "CLI should be vendored",
  );
  assert.ok(
    fs.existsSync(path.join(dir, "scripts/.project-ledger/ledger.mjs")),
    "vendored CLI body should exist",
  );
  for (const dependency of ["yaml", "node-sql-parser", "big-integer"]) {
    assert.ok(
      fs.existsSync(
        path.join(dir, "scripts/.project-ledger/node_modules", dependency),
      ),
      `vendored dependency should exist: ${dependency}`,
    );
  }
  assert.ok(fs.existsSync(path.join(dir, "docs/agent-protocol.md")));
  assert.ok(fs.existsSync(path.join(dir, "AGENTS.md")));
  assert.ok(fs.existsSync(path.join(dir, ".cursor/rules/security-review.mdc")));
  assert.ok(fs.existsSync(path.join(dir, ".engineering/agent-runs/README.md")));
  assert.ok(fs.existsSync(path.join(dir, ".project/schemas/EPIC.json")));
  assert.ok(
    fs.existsSync(path.join(dir, ".cursor/skills/find-skills/SKILL.md")),
    "find-skills Cursor",
  );
  assert.ok(
    fs.existsSync(path.join(dir, ".claude/skills/find-skills/SKILL.md")),
    "find-skills Claude",
  );
  assert.ok(
    fs.existsSync(path.join(dir, "docs/product/sources/sow/README.md")),
    "product sources",
  );
  assert.ok(
    fs.existsSync(path.join(dir, "docs/product/sources/specs/README.md")),
  );
  assert.ok(
    fs.existsSync(path.join(dir, ".project/conventions.yaml")),
    "conventions.yaml",
  );
  assert.ok(
    fs.existsSync(path.join(dir, "docs/conventions/code-style.md")),
    "code-style doc",
  );

  const local = spawnSync(
    process.execPath,
    [path.join(dir, "scripts/ledger.mjs"), "validate"],
    {
      cwd: dir,
      encoding: "utf8",
    },
  );
  assert.equal(local.status, 0, local.stderr || local.stdout);
  assert.match(local.stdout, /VALIDATE OK/);

  const doc = spawnSync(
    process.execPath,
    [path.join(dir, "scripts/ledger.mjs"), "doctor"],
    {
      cwd: dir,
      encoding: "utf8",
      env: { ...process.env, LEDGER_PKG_ROOT: PKG },
    },
  );
  assert.equal(doc.status, 0, doc.stderr || doc.stdout);
  assert.match(doc.stdout, /OK/);
});

test("new epic/plan/task + focus/context handoff", () => {
  const dir = mkTemp("ledger-");
  assert.equal(run(["init", "--name", "ctx"], dir).status, 0);
  const bin = path.join(dir, "scripts/ledger.mjs");
  const runLocal = (args) =>
    spawnSync(process.execPath, [bin, ...args], {
      cwd: dir,
      encoding: "utf8",
      env: { ...process.env, LEDGER_PKG_ROOT: PKG },
    });

  const epic = runLocal(["new", "epic", "Checkout hardening"]);
  assert.equal(epic.status, 0, epic.stderr || epic.stdout);
  assert.match(epic.stdout, /EPIC-0001/);

  const plan = runLocal([
    "new",
    "plan",
    "Refund flow",
    "--epic",
    "EPIC-0001",
    "--spec",
    "SPEC-0001@1",
  ]);
  assert.equal(plan.status, 0, plan.stderr || plan.stdout);
  assert.ok(fs.existsSync(path.join(dir, "docs/plans/features/PLAN-0001.md")));

  const task = runLocal([
    "new",
    "task",
    "Wire refund API",
    "--plan",
    "PLAN-0001",
    "--epic",
    "EPIC-0001",
  ]);
  assert.equal(task.status, 0, task.stderr || task.stdout);
  assert.match(task.stdout, /focused TASK-0001|TASK-0001/);
  fs.mkdirSync(path.join(dir, "src"), { recursive: true });
  fs.writeFileSync(
    path.join(dir, "src/refund.ts"),
    "export function refundOrder() { return true; }\n",
  );
  const indexed = runLocal(["index", "--json"]);
  assert.equal(indexed.status, 0, indexed.stderr || indexed.stdout);

  const ctx = runLocal(["context"]);
  assert.equal(ctx.status, 0, ctx.stderr || ctx.stdout);
  assert.match(ctx.stdout, /TASK-0001/);
  assert.match(ctx.stdout, /PLAN-0001/);
  assert.match(ctx.stdout, /EPIC-0001/);
  assert.match(ctx.stdout, /PROJECT INTELLIGENCE/);
  assert.match(ctx.stdout, /src\/refund.ts/);

  const focus = runLocal(["focus", "EPIC-0001", "--notes", "resume later"]);
  assert.equal(focus.status, 0, focus.stderr || focus.stdout);
  const yaml = fs.readFileSync(path.join(dir, ".project/context.yaml"), "utf8");
  assert.match(yaml, /current_epic: EPIC-0001/);
  assert.match(yaml, /resume later/);

  const impact = runLocal(["impact", "EPIC-0001"]);
  assert.equal(impact.status, 0, impact.stderr || impact.stdout);
  assert.match(impact.stdout, /PLAN-0001/);
  assert.match(impact.stdout, /TASK-0001/);

  assert.ok(fs.existsSync(path.join(dir, ".agent-trace/traces.jsonl")));
});

test("new req/spec/sow + revise + content_hash validate", () => {
  const dir = mkTemp("ledger-");
  assert.equal(run(["init", "--name", "spec"], dir).status, 0);
  const bin = path.join(dir, "scripts/ledger.mjs");
  const runLocal = (args) =>
    spawnSync(process.execPath, [bin, ...args], { cwd: dir, encoding: "utf8" });

  spawnSync("git", ["init", "-q"], { cwd: dir, encoding: "utf8" });
  spawnSync("git", ["config", "user.name", "Git Configured Author"], {
    cwd: dir,
    encoding: "utf8",
  });
  spawnSync(
    "git",
    ["config", "user.email", "must-not-be-used@example.invalid"],
    { cwd: dir, encoding: "utf8" },
  );

  const req = runLocal(["new", "req", "Must refund", "--epic", "null"]);
  assert.equal(req.status, 0, req.stderr || req.stdout);
  const reqText = fs.readFileSync(
    path.join(dir, "docs/product/requirements/REQ-0001.md"),
    "utf8",
  );
  assert.match(reqText, /changed_by: "Git Configured Author"/);
  assert.doesNotMatch(reqText, /must-not-be-used@example\.invalid/);
  const who = runLocal(["who", "docs/product/requirements/REQ-0001.md"]);
  assert.equal(who.status, 0, who.stderr || who.stdout);
  assert.match(who.stdout, /Git Configured Author/);
  const spec = runLocal([
    "new",
    "spec",
    "Refund productspec",
    "--req",
    "REQ-0001",
  ]);
  assert.equal(spec.status, 0, spec.stderr || spec.stdout);
  assert.ok(
    fs.existsSync(path.join(dir, "docs/product/specs/SPEC-0001/v1.md")),
  );
  const v1 = fs.readFileSync(
    path.join(dir, "docs/product/specs/SPEC-0001/v1.md"),
    "utf8",
  );
  assert.match(v1, /content_hash: [a-f0-9]{16}/);
  assert.match(v1, /created_by: "Git Configured Author"/);

  const sow = runLocal(["new", "sow", "Engagement"]);
  assert.equal(sow.status, 0, sow.stderr || sow.stdout);
  const sowText = fs.readFileSync(
    path.join(dir, "docs/product/sow/v1.md"),
    "utf8",
  );
  assert.match(sowText, /created_by: "Git Configured Author"/);

  // plan must pin real spec for validate
  assert.equal(
    runLocal([
      "new",
      "plan",
      "Impl",
      "--spec",
      "SPEC-0001@1",
      "--status",
      "draft",
    ]).status,
    0,
  );

  let val = runLocal(["validate"]);
  assert.equal(val.status, 0, val.stderr || val.stdout);

  const rev = runLocal(["revise", "SPEC-0001"]);
  assert.equal(rev.status, 0, rev.stderr || rev.stdout);
  assert.ok(
    fs.existsSync(path.join(dir, "docs/product/specs/SPEC-0001/v2.md")),
  );
  const v2 = fs.readFileSync(
    path.join(dir, "docs/product/specs/SPEC-0001/v2.md"),
    "utf8",
  );
  assert.match(v2, /created_by: "Git Configured Author"/);

  val = runLocal(["validate"]);
  assert.equal(val.status, 0, val.stderr || val.stdout);

  // corrupt hash → fail
  const v2path = path.join(dir, "docs/product/specs/SPEC-0001/v2.md");
  let bad = fs.readFileSync(v2path, "utf8");
  bad = bad.replace(
    /content_hash: [a-f0-9]+/,
    "content_hash: deadbeefdeadbeef",
  );
  fs.writeFileSync(v2path, bad);
  val = runLocal(["validate"]);
  assert.notEqual(val.status, 0);
  assert.match(val.stderr + val.stdout, /SPEC_HASH_MISMATCH|VALIDATE FAIL/);
});

test("RUN records Git and task-file baselines for postflight actual-change comparison", () => {
  const dir = mkTemp("ledger-run-baseline-");
  spawnSync("git", ["init", "-q"], { cwd: dir, encoding: "utf8" });
  spawnSync("git", ["config", "user.name", "Baseline Author"], {
    cwd: dir,
    encoding: "utf8",
  });
  spawnSync("git", ["config", "user.email", "baseline@example.invalid"], {
    cwd: dir,
    encoding: "utf8",
  });
  fs.mkdirSync(path.join(dir, "src"), { recursive: true });
  fs.writeFileSync(
    path.join(dir, "src/example.js"),
    "export const value = 1;\\n",
  );
  spawnSync("git", ["add", "."], { cwd: dir, encoding: "utf8" });
  const commit = spawnSync("git", ["commit", "-m", "baseline"], {
    cwd: dir,
    encoding: "utf8",
  });
  assert.equal(commit.status, 0, commit.stderr);
  assert.equal(run(["init", "--name", "baseline"], dir).status, 0);
  const taskPath = path.join(dir, "docs/plans/tasks/TASK-0001.md");
  fs.mkdirSync(path.dirname(taskPath), { recursive: true });
  fs.writeFileSync(
    taskPath,
    `---
id: TASK-0001
title: Baseline fixture
status: in_progress
files: [src/example.js]
agent_runs: []
---
# TASK-0001
`,
  );
  const created = run(
    ["new", "run", "Baseline run", "--task", "TASK-0001"],
    dir,
  );
  assert.equal(created.status, 0, created.stderr || created.stdout);
  const runPath = path.join(dir, ".engineering/agent-runs/RUN-0001.md");
  const runText = fs.readFileSync(runPath, "utf8");
  assert.match(runText, /base_sha: [a-f0-9]{40}/);
  assert.ok(runText.includes('"path":"src/example.js"'));
  fs.writeFileSync(
    path.join(dir, "src/example.js"),
    "export const value = 2;\\n",
  );
  const evidence = run(
    [
      "new",
      "evd",
      "Verify baseline",
      "--run",
      "RUN-0001",
      "--task",
      "TASK-0001",
      "--result",
      "pass",
    ],
    dir,
  );
  assert.equal(evidence.status, 0, evidence.stderr || evidence.stdout);
  const postflight = run(["postflight", "TASK-0001"], dir);
  assert.match(postflight.stdout, /RUN BASELINE VS ACTUAL CHANGES/);
  assert.match(
    postflight.stdout,
    /RUN-0001: 1 changed \| 1 in scope \| 0 outside scope/,
  );
});

test("plan approvals and evidence waivers require reasons and create auditable human events", () => {
  const dir = mkTemp("ledger-governance-audit-");
  assert.equal(run(["init", "--name", "governance"], dir).status, 0);
  spawnSync("git", ["init", "-q"], { cwd: dir, encoding: "utf8" });
  spawnSync("git", ["config", "user.name", "Approval Author"], {
    cwd: dir,
    encoding: "utf8",
  });
  spawnSync("git", ["config", "user.email", "not-used@example.invalid"], {
    cwd: dir,
    encoding: "utf8",
  });
  const planPath = path.join(dir, "docs/plans/features/PLAN-0001.md");
  fs.mkdirSync(path.dirname(planPath), { recursive: true });
  fs.writeFileSync(
    planPath,
    `---
id: PLAN-0001
title: Approval fixture
status: draft
spec: SPEC-0001@1
files: [src/example.js]
---
# PLAN-0001
`,
  );

  const missingReason = run(["approve", "PLAN-0001"], dir);
  assert.equal(missingReason.status, 2);
  const approved = run(
    ["approve", "PLAN-0001", "--reason", "Scope and risk reviewed"],
    dir,
  );
  assert.equal(approved.status, 0, approved.stderr || approved.stdout);
  const planText = fs.readFileSync(planPath, "utf8");
  assert.match(planText, /status: approved/);
  assert.match(planText, /approved_by: "Approval Author"/);
  assert.match(planText, /approval_reason: "Scope and risk reviewed"/);
  fs.writeFileSync(
    planPath,
    planText.replace(
      "title: Approval fixture",
      "title: Approval fixture" +
        String.fromCharCode(10) +
        "created_by: not-used@example.invalid",
    ),
  );

  const missingWaiverReason = run(
    ["new", "evd", "External test unavailable", "--result", "waived"],
    dir,
  );
  assert.equal(missingWaiverReason.status, 2);
  const waiver = run(
    [
      "new",
      "evd",
      "External test unavailable",
      "--result",
      "waived",
      "--reason",
      "Third-party sandbox was offline",
    ],
    dir,
  );
  assert.equal(waiver.status, 0, waiver.stderr || waiver.stdout);
  const evidencePath = path.join(
    dir,
    "docs/../.engineering/evidence/EVD-0001.md",
  );
  const evidenceText = fs.readFileSync(evidencePath, "utf8");
  assert.match(evidenceText, /result: waived/);
  assert.match(
    evidenceText,
    /waiver_reason: "Third-party sandbox was offline"/,
  );
  assert.match(evidenceText, /recorded_by: "Approval Author"/);

  const planWho = run(["who", "docs/plans/features/PLAN-0001.md"], dir);
  assert.equal(planWho.status, 0, planWho.stderr || planWho.stdout);
  assert.match(planWho.stdout, /Approval Author/);
  assert.doesNotMatch(planWho.stdout, /not-used@example.invalid/);
  const evidenceWho = run(["who", ".engineering/evidence/EVD-0001.md"], dir);
  assert.equal(evidenceWho.status, 0, evidenceWho.stderr || evidenceWho.stdout);
  assert.match(evidenceWho.stdout, /Approval Author/);

  const events = fs
    .readFileSync(path.join(dir, ".audit/events.jsonl"), "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
  assert.ok(
    events.some(
      (event) =>
        event.action === "plan.approved" &&
        event.target === "PLAN-0001" &&
        event.actor.id === "Approval Author",
    ),
  );
  assert.ok(
    events.some(
      (event) =>
        event.action === "evidence.waived" &&
        event.target === "EVD-0001" &&
        event.actor.id === "Approval Author",
    ),
  );
});

test("upgrade refreshes CLI and context", () => {
  const dir = mkTemp("ledger-");
  assert.equal(run(["init", "--name", "up"], dir).status, 0);
  fs.unlinkSync(path.join(dir, ".project/context.yaml"));
  const up = spawnSync(process.execPath, [BIN, "upgrade"], {
    cwd: dir,
    encoding: "utf8",
    env: { ...process.env, LEDGER_PKG_ROOT: PKG },
  });
  assert.equal(up.status, 0, up.stderr || up.stdout);
  assert.ok(fs.existsSync(path.join(dir, ".project/context.yaml")));
  assert.ok(
    fs.existsSync(path.join(dir, ".github/workflows/project-ledger.yml")),
  );
});

test("check fails on untraced code file", () => {
  const dir = mkTemp("ledger-");
  assert.equal(run(["init", "--name", "chk"], dir).status, 0);
  spawnSync("git", ["init"], { cwd: dir, encoding: "utf8" });
  spawnSync("git", ["config", "user.email", "t@example.com"], { cwd: dir });
  spawnSync("git", ["config", "user.name", "t"], { cwd: dir });
  spawnSync("git", ["add", "-A"], { cwd: dir });
  spawnSync("git", ["commit", "-m", "init"], { cwd: dir });
  fs.mkdirSync(path.join(dir, "src"), { recursive: true });
  fs.writeFileSync(path.join(dir, "src/app.js"), "console.log(1)\n");
  const bin = path.join(dir, "scripts/ledger.mjs");
  const chk = spawnSync(process.execPath, [bin, "check"], {
    cwd: dir,
    encoding: "utf8",
  });
  assert.notEqual(chk.status, 0);
  assert.match(chk.stderr + chk.stdout, /UNTRACED_FILE|CHECK FAIL/);
});

test("validate-on-stop uses local CLI not npm registry", () => {
  const dir = mkTemp("ledger-");
  assert.equal(run(["init", "--name", "hook"], dir).status, 0);
  const hook = path.join(dir, ".project/harness/validate-on-stop.sh");
  assert.ok(fs.existsSync(hook));
  const out = spawnSync("bash", [hook], { cwd: dir, encoding: "utf8" });
  assert.equal(out.status, 0, out.stderr || out.stdout);
  assert.match(out.stdout.trim(), /^\{\}$/);
  assert.doesNotMatch(out.stdout + out.stderr, /E404|registry\.npmjs/);
});

test("audit chain detects tampering", () => {
  const dir = mkTemp("ledger-");
  assert.equal(run(["init", "--name", "audit"], dir).status, 0);
  const bin = path.join(dir, "scripts/ledger.mjs");
  const runLocal = (args) =>
    spawnSync(process.execPath, [bin, ...args], { cwd: dir, encoding: "utf8" });
  assert.equal(runLocal(["event", "test.ping", "PROJECT-001"]).status, 0);
  assert.equal(runLocal(["validate"]).status, 0);

  const auditPath = path.join(dir, ".audit/events.jsonl");
  const lines = fs.readFileSync(auditPath, "utf8").trim().split("\n");
  const last = JSON.parse(lines[lines.length - 1]);
  last.event_hash = "0000000000000000";
  lines[lines.length - 1] = JSON.stringify(last);
  fs.writeFileSync(auditPath, lines.join("\n") + "\n");

  const val = runLocal(["validate"]);
  assert.notEqual(val.status, 0);
  assert.match(val.stderr + val.stdout, /AUDIT_HASH_MISMATCH|VALIDATE FAIL/);
});

test("new task without plan fails; revise unknown fails", () => {
  const dir = mkTemp("ledger-");
  assert.equal(run(["init", "--name", "fail"], dir).status, 0);
  const bin = path.join(dir, "scripts/ledger.mjs");
  const runLocal = (args) =>
    spawnSync(process.execPath, [bin, ...args], { cwd: dir, encoding: "utf8" });

  const task = runLocal(["new", "task", "Nope"]);
  assert.notEqual(task.status, 0);
  assert.match(task.stderr + task.stdout, /requires --plan/);

  const rev = runLocal(["revise", "SPEC-9999"]);
  assert.notEqual(rev.status, 0);
});

test("hooks install writes pre-commit", () => {
  const dir = mkTemp("ledger-");
  assert.equal(run(["init", "--name", "hooks"], dir).status, 0);
  spawnSync("git", ["init"], { cwd: dir, encoding: "utf8" });
  const bin = path.join(dir, "scripts/ledger.mjs");
  const out = spawnSync(process.execPath, [bin, "hooks", "install"], {
    cwd: dir,
    encoding: "utf8",
  });
  assert.equal(out.status, 0, out.stderr || out.stdout);
  const hook = path.join(dir, ".git/hooks/pre-commit");
  assert.ok(fs.existsSync(hook));
  assert.match(fs.readFileSync(hook, "utf8"), /ledger\.mjs validate/);
});

test("init installs CI workflow", () => {
  const dir = mkTemp("ledger-");
  assert.equal(run(["init", "--name", "ci"], dir).status, 0);
  assert.ok(
    fs.existsSync(path.join(dir, ".github/workflows/project-ledger.yml")),
  );
});

test("doctor fails when .cursorignore hides ledger (WRONG)", () => {
  const dir = mkTemp("ledger-");
  assert.equal(run(["init", "--name", "ign"], dir).status, 0);
  fs.writeFileSync(
    path.join(dir, ".cursorignore"),
    ".cursor/\ndocs/\nAGENTS.md\n",
  );
  const bin = path.join(dir, "scripts/ledger.mjs");
  // init/upgrade patches cursorignore; rewrite after to simulate broken project
  fs.writeFileSync(path.join(dir, ".cursorignore"), ".cursor/\ndocs/\n");
  const doc = spawnSync(process.execPath, [bin, "doctor"], {
    cwd: dir,
    encoding: "utf8",
    env: { ...process.env, LEDGER_PKG_ROOT: PKG },
  });
  assert.notEqual(doc.status, 0);
  assert.match(doc.stderr + doc.stdout, /WRONG|cursorignore|FAIL/);
});

test("only one alwaysApply Cursor rule after init", () => {
  const dir = mkTemp("ledger-");
  assert.equal(run(["init", "--name", "rules"], dir).status, 0);
  const rulesDir = path.join(dir, ".cursor/rules");
  const always = fs
    .readdirSync(rulesDir)
    .filter((n) => n.endsWith(".mdc"))
    .filter((n) =>
      /alwaysApply:\s*true/.test(
        fs.readFileSync(path.join(rulesDir, n), "utf8"),
      ),
    );
  assert.equal(
    always.length,
    1,
    `expected 1 alwaysApply, got ${always.join(",")}`,
  );
  assert.equal(always[0], "project-ledger.mdc");
});

test("sources lists user originals", () => {
  const dir = mkTemp("ledger-");
  assert.equal(run(["init", "--name", "src"], dir).status, 0);
  fs.writeFileSync(
    path.join(dir, "docs/product/sources/sow/client-sow.md"),
    "# Original SOW\n",
  );
  fs.writeFileSync(
    path.join(dir, "docs/product/sources/specs/prd.md"),
    "# PRD\n",
  );
  const bin = path.join(dir, "scripts/ledger.mjs");
  const out = spawnSync(process.execPath, [bin, "sources"], {
    cwd: dir,
    encoding: "utf8",
  });
  assert.equal(out.status, 0, out.stderr || out.stdout);
  assert.match(out.stdout, /client-sow\.md/);
  assert.match(out.stdout, /prd\.md/);
  assert.match(out.stdout, /2 source file/);
});

test("preflight fails without SPEC pin; passes with scope", () => {
  const dir = mkTemp("ledger-");
  assert.equal(run(["init", "--name", "pf"], dir).status, 0);
  const bin = path.join(dir, "scripts/ledger.mjs");
  const runLocal = (args) =>
    spawnSync(process.execPath, [bin, ...args], { cwd: dir, encoding: "utf8" });

  assert.equal(runLocal(["new", "req", "Need refund"]).status, 0);
  assert.equal(
    runLocal(["new", "spec", "Refunds", "--req", "REQ-0001"]).status,
    0,
  );
  assert.equal(
    runLocal([
      "new",
      "plan",
      "Impl",
      "--spec",
      "SPEC-0001@1",
      "--status",
      "approved",
    ]).status,
    0,
  );
  assert.equal(
    runLocal(["new", "task", "Do it", "--plan", "PLAN-0001"]).status,
    0,
  );

  let pf = runLocal(["preflight", "TASK-0001"]);
  assert.equal(pf.status, 0, pf.stderr || pf.stdout);
  assert.match(pf.stdout, /PREFLIGHT OK|OUT OF SCOPE|IN SCOPE/);
  assert.match(pf.stdout, /CODE STYLE \(mandatory before editing/);
  assert.match(pf.stdout, /camelCase/);
  assert.match(pf.stdout, /SPEC existence alone is not approval|plan approval/);

  // draft plan must not pass when approval required
  assert.equal(
    runLocal([
      "new",
      "plan",
      "Drafty",
      "--spec",
      "SPEC-0001@1",
      "--status",
      "draft",
    ]).status,
    0,
  );
  assert.equal(
    runLocal(["new", "task", "Blocked by draft", "--plan", "PLAN-0002"]).status,
    0,
  );
  const pfDraft = runLocal(["preflight", "TASK-0002"]);
  assert.notEqual(pfDraft.status, 0);
  assert.match(pfDraft.stderr + pfDraft.stdout, /PLAN_NOT_APPROVED/);
  assert.match(pfDraft.stderr + pfDraft.stdout, /fix:/);

  assert.equal(
    runLocal(["new", "task", "First", "--plan", "PLAN-0001"]).status,
    0,
  );
  const t3 = path.join(dir, "docs/plans/tasks/TASK-0003.md");
  let body = fs.readFileSync(t3, "utf8");
  body = body.replace("depends_on: []", "depends_on: [TASK-9999]");
  fs.writeFileSync(t3, body);
  pf = runLocal(["preflight", "TASK-0003"]);
  assert.notEqual(pf.status, 0);
  assert.match(pf.stderr + pf.stdout, /DEP_MISSING|PREFLIGHT FAIL/);
});

test("next handoff board note done review", () => {
  const dir = mkTemp("ledger-");
  assert.equal(run(["init", "--name", "pack"], dir).status, 0);
  const bin = path.join(dir, "scripts/ledger.mjs");
  const runLocal = (args) =>
    spawnSync(process.execPath, [bin, ...args], { cwd: dir, encoding: "utf8" });

  assert.equal(runLocal(["new", "ms", "Sprint 1"]).status, 0);
  assert.ok(fs.existsSync(path.join(dir, "docs/plans/milestones/MS-0001.md")));
  assert.equal(runLocal(["new", "req", "R"]).status, 0);
  assert.equal(runLocal(["new", "spec", "S", "--req", "REQ-0001"]).status, 0);
  assert.equal(
    runLocal([
      "new",
      "plan",
      "P",
      "--spec",
      "SPEC-0001@1",
      "--status",
      "approved",
    ]).status,
    0,
  );
  assert.equal(
    runLocal(["new", "task", "Ready", "--plan", "PLAN-0001", "--ms", "MS-0001"])
      .status,
    0,
  );

  const next = runLocal(["next"]);
  assert.equal(next.status, 0, next.stderr || next.stdout);
  assert.match(next.stdout, /TASK-0001/);

  const hand = runLocal(["handoff"]);
  assert.equal(hand.status, 0);
  assert.match(hand.stdout, /HANDOFF/);

  const board = runLocal(["board"]);
  assert.equal(board.status, 0);
  assert.match(board.stdout, /MS-0001/);
  assert.match(board.stdout, /TASK-0001/);

  assert.equal(runLocal(["focus", "TASK-0001"]).status, 0);
  const note = runLocal(["note", "edge case noted"]);
  assert.equal(note.status, 0, note.stderr || note.stdout);
  assert.match(
    fs.readFileSync(path.join(dir, "docs/plans/tasks/TASK-0001.md"), "utf8"),
    /edge case noted/,
  );

  // done should fail without run/evidence/tests under default rules
  const doneFail = runLocal(["done", "TASK-0001"]);
  assert.notEqual(doneFail.status, 0);

  // relax rules for done success path
  let py = fs.readFileSync(path.join(dir, ".project/project.yaml"), "utf8");
  py = py
    .replace(/agent_runs_required:\s*true/, "agent_runs_required: false")
    .replace(/evidence_required:\s*true/, "evidence_required: false")
    .replace(/tests_required:\s*true/, "tests_required: false");
  fs.writeFileSync(path.join(dir, ".project/project.yaml"), py);
  const doneOk = runLocal(["done", "TASK-0001"]);
  assert.equal(doneOk.status, 0, doneOk.stderr || doneOk.stdout);
  assert.match(
    fs.readFileSync(path.join(dir, "docs/plans/tasks/TASK-0001.md"), "utf8"),
    /status: done/,
  );

  spawnSync("git", ["init"], { cwd: dir, encoding: "utf8" });
  const rev = runLocal(["review"]);
  // review may fail check if untracked code — should still run validate
  assert.match(rev.stdout + rev.stderr, /REVIEW/);
});

test("onboard detects sources-only phase after init", () => {
  const dir = mkTemp("ledger-");
  assert.equal(run(["init", "--name", "basket"], dir).status, 0);
  const sowDir = path.join(dir, "docs/product/sources/sow");
  fs.mkdirSync(sowDir, { recursive: true });
  fs.writeFileSync(path.join(sowDir, "Smart Basket App - SOW.md"), "# SOW\n");

  const bin = path.join(dir, "scripts/ledger.mjs");
  const onboard = spawnSync(process.execPath, [bin, "onboard"], {
    cwd: dir,
    encoding: "utf8",
  });
  assert.equal(onboard.status, 0, onboard.stderr || onboard.stdout);
  assert.match(onboard.stdout, /phase: sources_only/);
  assert.match(onboard.stdout, /very start/);
  assert.match(onboard.stdout, /Smart Basket App - SOW\.md/);
  assert.match(onboard.stdout, /new sow/);
  assert.match(onboard.stdout, /0 epics \/ 0 milestones \/ 0 plans \/ 0 tasks/);
});

test("adopt seeds sources and inventory for mid-build repo", () => {
  const dir = mkTemp("ledger-");
  fs.writeFileSync(
    path.join(dir, "README.md"),
    "# Existing App\n\nProduct notes.\n",
  );
  fs.mkdirSync(path.join(dir, "docs"), { recursive: true });
  fs.writeFileSync(path.join(dir, "docs/prd.md"), "# PRD\nCheckout flow\n");
  fs.mkdirSync(path.join(dir, "src"), { recursive: true });
  fs.writeFileSync(path.join(dir, "src/app.js"), "console.log(1)\n");

  const ad = spawnSync(process.execPath, [BIN, "adopt", "--name", "existing"], {
    cwd: dir,
    encoding: "utf8",
    env: { ...process.env, LEDGER_PKG_ROOT: PKG },
  });
  assert.equal(ad.status, 0, ad.stderr || ad.stdout);
  assert.ok(fs.existsSync(path.join(dir, ".project/project.yaml")));
  assert.ok(
    fs.existsSync(
      path.join(dir, "docs/product/sources/briefs/imported-README.md"),
    ),
  );
  assert.ok(
    fs.existsSync(path.join(dir, "docs/product/sources/specs/imported-prd.md")),
  );
  assert.ok(
    fs.existsSync(
      path.join(dir, "docs/product/sources/briefs/ADOPTION-CHECKLIST.md"),
    ),
  );
  assert.match(ad.stdout, /INVENTORY|untraced|ADOPT/i);

  const inv = spawnSync(
    process.execPath,
    [path.join(dir, "scripts/ledger.mjs"), "inventory"],
    {
      cwd: dir,
      encoding: "utf8",
    },
  );
  assert.equal(inv.status, 0, inv.stderr || inv.stdout);
  assert.match(inv.stdout, /src\//);
});
