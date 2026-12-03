import nodeTest from "node:test";
import {
  registerTempRoot,
  testWithTempCleanup,
} from "./helpers/temp-cleanup.mjs";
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
import {
  buildCodeGraph,
  persistCodeGraph,
  loadCodeGraph,
  explainCodeTarget,
  impactCodeTarget,
  investigateCodeIssue,
  generateCodeContext,
  generateOnboardingReport,
  syncCodeGraph,
  compareCodeGraphs,
  reviewCodeChanges,
  validateCodeGraph,
  redactSensitiveContent,
  exportSonarIssues,
  importRuntimeEvidence,
} from "../src/lib/intelligence.mjs";

function mkTemp(prefix) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  registerTempRoot(root);
  return root;
}

function fixture() {
  const root = mkTemp("ledger-intelligence-");
  fs.mkdirSync(path.join(root, "src"), { recursive: true });
  fs.mkdirSync(path.join(root, "docs", "architecture"), { recursive: true });
  fs.writeFileSync(
    path.join(root, "docs", "architecture", "math-domain.md"),
    "# Math domain\\n\\nAddition and arithmetic behavior.\\n",
  );
  fs.writeFileSync(
    path.join(root, "tsconfig.json"),
    JSON.stringify({
      compilerOptions: {
        target: "ES2022",
        module: "ESNext",
        moduleResolution: "Bundler",
        baseUrl: ".",
        paths: { "@/*": ["src/*"] },
      },
    }),
  );
  fs.writeFileSync(
    path.join(root, "src", "math.ts"),
    "export function add(a: number, b: number) { return a + b; }\n",
  );
  fs.writeFileSync(
    path.join(root, "src", "app.ts"),
    'import { add } from "./math.js";\nimport { add as aliasAdd } from "@/math";\nimport { readFile } from "node:fs";\nexport const total = () => add(2, 3);\n',
  );
  return root;
}

test("builds deterministic source graph with file hashes, symbols and resolved imports", () => {
  const root = fixture();
  const graph = buildCodeGraph(root);
  assert.equal(graph.schemaVersion, 3);
  assert.equal(graph.summary.files, 2);
  assert.ok(
    graph.symbols.some((s) => s.name === "add" && s.kind === "function"),
  );
  assert.ok(
    graph.edges.some(
      (e) =>
        e.kind === "IMPORTS" &&
        e.from === graph.files.find((f) => f.path === "src/app.ts").id,
    ),
  );
  assert.ok(
    graph.edges.some((e) => e.kind === "CALLS" && e.confidence === "high"),
    JSON.stringify({ extractor: graph.extractor, warnings: graph.warnings }),
  );
  assert.ok(graph.summary.resolvedCalls >= 1);
  assert.ok(
    graph.edges.some((e) => e.kind === "REFERENCES" && e.confidence === "high"),
  );
  const appImports = graph.files.find((f) => f.path === "src/app.ts").imports;
  assert.ok(
    appImports.some(
      (i) => i.target === "src/math.ts" && i.specifier === "./math.js",
    ),
  );
  assert.ok(
    appImports.some(
      (i) => i.target === "src/math.ts" && i.specifier === "@/math",
    ),
  );
  assert.ok(
    appImports.some((i) => i.specifier === "node:fs" && i.kind === "external"),
  );
  assert.equal(graph.summary.unresolvedImports, 0);
  assert.equal(buildCodeGraph(root).graphHash, graph.graphHash);
});

test("validates graph schema, provenance and edge endpoints before persistence", () => {
  const root = fixture();
  const graph = buildCodeGraph(root);
  assert.equal(validateCodeGraph(graph).valid, true);
  const invalid = structuredClone(graph);
  invalid.edges.push({
    id: "bad-edge",
    from: "missing",
    to: "also-missing",
    kind: "MAGIC",
    evidence: "",
    confidence: "certain",
  });
  const result = validateCodeGraph(invalid);
  assert.equal(result.valid, false);
  assert.ok(
    result.errors.some((error) => error.includes("unsupported edge kind")),
  );
  assert.ok(
    result.errors.some((error) => error.includes("edge endpoint missing")),
  );
  assert.throws(() => persistCodeGraph(root, invalid), /INVALID_CODE_GRAPH/);
});

test("persists atomically and explains indexed files and symbols", () => {
  const root = fixture();
  const graph = buildCodeGraph(root);
  persistCodeGraph(root, graph);
  const loaded = loadCodeGraph(root);
  assert.equal(loaded.graph.graphHash, graph.graphHash);
  const explanation = explainCodeTarget(root, "src/math.ts");
  assert.equal(explanation.found, true);
  assert.ok(explanation.file.hash);
  assert.ok(explanation.calledBy.some((item) => item.file === "src/app.ts"));
  assert.ok(Array.isArray(explanation.file.symbolIds));
});

test("impact follows reverse static import edges and labels limitations", () => {
  const root = fixture();
  persistCodeGraph(root, buildCodeGraph(root));
  const impact = impactCodeTarget(root, "src/math.ts");
  assert.equal(impact.found, true);
  assert.equal(impact.totalAffected, 1);
  assert.equal(impact.directDependents[0].path, "src/app.ts");
  assert.ok(impact.relationshipCounts.calls >= 1);
  assert.ok(impact.relationshipCounts.references >= 1);
  assert.equal(
    impact.confidence,
    "static_imports_typechecked_calls_references_and_framework_patterns",
  );
  const symbolImpact = impactCodeTarget(root, "add");
  assert.equal(symbolImpact.found, true);
  assert.equal(symbolImpact.targetSymbol.name, "add");
  assert.equal(symbolImpact.targetSymbol.name, "add");
});

test("impact recognizes Python test modules as static test dependents", () => {
  const root = fixture();
  fs.mkdirSync(path.join(root, "src"), { recursive: true });
  fs.mkdirSync(path.join(root, "tests"), { recursive: true });
  fs.writeFileSync(path.join(root, "src", "__init__.py"), "");
  fs.writeFileSync(
    path.join(root, "src", "math.py"),
    "def add(left, right):\n    return left + right\n",
  );
  fs.writeFileSync(
    path.join(root, "tests", "test_math.py"),
    "from src.math import add\n\ndef test_add():\n    assert add(1, 2) == 3\n",
  );
  persistCodeGraph(root, buildCodeGraph(root));
  const impact = impactCodeTarget(root, "src/math.py");
  assert.ok(
    impact.affectedTests.some((item) => item.path === "tests/test_math.py"),
  );
  const coverage = impact.testCoverage.find(
    (item) => item.path === "tests/test_math.py",
  );
  assert.ok(coverage);
  assert.ok(coverage.evidenceKinds.includes("IMPORTS"));
  assert.equal(coverage.assertionVerified, false);
});

test("impact exposes static test dependency paths without claiming behavioral coverage", () => {
  const root = fixture();
  fs.mkdirSync(path.join(root, "tests"), { recursive: true });
  fs.writeFileSync(
    path.join(root, "tests", "math.test.ts"),
    'import { add } from "../src/math.js";\\nexport const additionCase = () => add(1, 2);\\n',
  );
  persistCodeGraph(root, buildCodeGraph(root));
  const impact = impactCodeTarget(root, "src/math.ts");
  assert.ok(
    impact.affectedTests.some((item) => item.path === "tests/math.test.ts"),
  );
  const coverage = impact.testCoverage.find(
    (item) => item.path === "tests/math.test.ts",
  );
  assert.ok(coverage);
  assert.deepEqual(coverage.chain, ["src/math.ts", "tests/math.test.ts"]);
  assert.ok(coverage.evidenceKinds.includes("IMPORTS"));
  assert.ok(
    coverage.relationships.some(
      (item) => item.kind === "CALLS" && Number.isInteger(item.line),
    ),
  );
  assert.ok(
    coverage.relationships.some(
      (item) => item.kind === "IMPORTS" && Number.isInteger(item.line),
    ),
  );
  assert.equal(coverage.assertionVerified, false);
  assert.equal(
    coverage.assessment,
    "static_test_source_and_assertion_syntax_only_not_executed_or_behaviorally_verified",
  );
  assert.equal(impact.testCoverageSummary.assertionBehaviorVerified, false);
});

test("investigates natural-language issues into ranked source-linked candidates", () => {
  const root = fixture();
  persistCodeGraph(root, buildCodeGraph(root));
  const result = investigateCodeIssue(
    root,
    "Where is the add function in math?",
  );
  assert.equal(result.found, true);
  assert.ok(
    result.candidates.some((candidate) => candidate.file === "src/math.ts"),
  );
  assert.ok(
    result.candidates.every(
      (candidate) =>
        candidate.matchedTerms.length > 0 && candidate.evidence.length > 0,
    ),
  );
  assert.equal(result.freshness, "last_indexed_snapshot");
  assert.ok(result.limitations.some((item) => item.includes("not semantic")));
});

test("investigate CLI returns machine-readable candidate locations", () => {
  const root = fixture();
  persistCodeGraph(root, buildCodeGraph(root));
  const cli = path.resolve(
    path.dirname(fileURLToPath(import.meta.url)),
    "../bin/project-ledger.js",
  );
  const result = spawnSync(
    process.execPath,
    [
      cli,
      "investigate",
      "add function in math",
      "--max-results",
      "5",
      "--json",
    ],
    { cwd: root, encoding: "utf8" },
  );
  assert.equal(result.status, 0, result.stderr);
  const report = JSON.parse(result.stdout);
  assert.equal(report.found, true);
  assert.ok(
    report.candidates.some((candidate) => candidate.file === "src/math.ts"),
  );
});

test("impact refuses ambiguous symbol names and returns source candidates", () => {
  const root = fixture();
  fs.writeFileSync(
    path.join(root, "src", "other.ts"),
    "export function add(a: number, b: number) { return a - b; }\\n",
  );
  persistCodeGraph(root, buildCodeGraph(root));
  const result = impactCodeTarget(root, "add");
  assert.equal(result.found, false);
  assert.equal(result.ambiguous, true);
  assert.equal(result.candidates.length, 2);
});

test("redacts common credential assignments and bearer tokens from context excerpts", () => {
  const source = [
    'const API_TOKEN = "super-secret-token";',
    "const password = 'hunter2';",
    'const authorization = "Bearer abc.def.ghi";',
    "-----BEGIN " + "PRIVATE KEY-----",
    "private-key-material",
    "-----END " + "PRIVATE KEY-----",
  ].join("\\n");
  const redacted = redactSensitiveContent(source);
  for (const secret of [
    "super-secret-token",
    "hunter2",
    "abc.def.ghi",
    "private-key-material",
  ]) {
    assert.ok(!redacted.includes(secret), "secret value leaked: " + secret);
  }
  assert.ok(redacted.includes("[REDACTED]"));
});

test("context generation is bounded and excludes secrets", () => {
  const root = fixture();
  fs.writeFileSync(path.join(root, ".env"), "TOKEN=never-index-this");
  fs.mkdirSync(path.join(root, ".project"), { recursive: true });
  fs.writeFileSync(
    path.join(root, ".project", "context.yaml"),
    "current_task: TASK-0001\\nnotes: math domain behavior\\n",
  );
  persistCodeGraph(root, buildCodeGraph(root));
  const context = generateCodeContext(root, {
    task: "math add",
    maxChars: 3000,
    maxFiles: 5,
  });
  assert.ok(context.usedChars <= context.budgetChars);
  assert.equal(context.ledgerContext.length, 1);
  assert.ok(context.files.every((f) => !f.path.includes(".env")));
  assert.ok(
    context.files.some((file) => file.path === "src/app.ts" && file.depth > 0),
  );
  const mathContext = context.files.find((file) => file.path === "src/math.ts");
  assert.ok(mathContext?.matchedSymbols.includes("add"));
  assert.ok(
    mathContext.sourceRanges.some((range) => range.startLine === 1),
    JSON.stringify(mathContext),
  );
  for (const item of [
    ...context.ledgerContext,
    ...context.files,
    ...context.documents,
  ]) {
    assert.ok(
      Array.isArray(item.sourceRanges),
      "context excerpt must expose source line ranges",
    );
    assert.ok(
      item.sourceRanges.every(
        (range) =>
          Number.isInteger(range.startLine) &&
          Number.isInteger(range.endLine) &&
          range.startLine > 0 &&
          range.endLine >= range.startLine,
      ),
    );
  }
  assert.ok(
    context.documents.some(
      (doc) => doc.path === "docs/architecture/math-domain.md",
    ),
  );
  assert.ok(context.mandatoryGovernance.includes("authoritative"));
});

test("context prefers exact AST declaration slices and redacts secrets inside them", () => {
  const root = fixture();
  fs.writeFileSync(
    path.join(root, "src", "math.ts"),
    [
      "export function add(a: number, b: number) {",
      '  const API_TOKEN = "exact-slice-secret";',
      "  return a + b;",
      "}",
      "",
      "export function subtract(a: number, b: number) {",
      "  return a - b;",
      "}",
    ].join("\n"),
  );
  persistCodeGraph(root, buildCodeGraph(root));
  const context = generateCodeContext(root, {
    task: "add",
    maxChars: 3000,
    maxFiles: 5,
  });
  const mathContext = context.files.find((file) => file.path === "src/math.ts");
  assert.ok(mathContext);
  assert.equal(mathContext.excerptMode, "exact_ast_declaration_slices");
  assert.ok(mathContext.excerpt.includes("export function add"));
  assert.ok(!mathContext.excerpt.includes("export function subtract"));
  assert.ok(!mathContext.excerpt.includes("exact-slice-secret"));
  assert.deepEqual(mathContext.sourceRanges, [{ startLine: 1, endLine: 4 }]);
});

test("context expands Ledger record references beyond three hops and safely handles cycles", () => {
  const root = fixture();
  const recordsDir = path.join(root, "docs", "records");
  fs.mkdirSync(recordsDir, { recursive: true });
  const records = [
    ["TASK-0001", "REQ-0001"],
    ["REQ-0001", "SPEC-0001"],
    ["SPEC-0001", "ADR-0001"],
    ["ADR-0001", "PLAN-0001"],
    ["PLAN-0001", "EPIC-0001"],
    ["EPIC-0001", "TASK-0001"],
  ];
  for (const [id, reference] of records) {
    fs.writeFileSync(
      path.join(recordsDir, id + ".md"),
      [
        "---",
        "id: " + id,
        "---",
        "# " + id,
        "Related record: " + reference,
      ].join("\n"),
    );
  }
  persistCodeGraph(root, buildCodeGraph(root));
  const context = generateCodeContext(root, {
    task: "TASK-0001",
    maxChars: 12000,
    maxFiles: 5,
  });
  for (const [id] of records)
    assert.ok(
      context.ledgerRecordClosure.includes(id),
      id + " missing from closure",
    );
  assert.equal(context.ledgerRecordClosureTruncated, false);
  assert.equal(context.documents.filter((item) => item.recordId).length, 6);
});

test("onboarding report links project metadata to indexed source structure", () => {
  const root = fixture();
  fs.writeFileSync(
    path.join(root, "README.md"),
    "# Demo\n\nA small arithmetic service.\n",
  );
  fs.mkdirSync(path.join(root, "services", "api", "src"), { recursive: true });
  fs.mkdirSync(path.join(root, "packages", "shared", "src"), {
    recursive: true,
  });
  fs.writeFileSync(
    path.join(root, "services", "api", "package.json"),
    JSON.stringify({
      name: "@demo/api",
      scripts: { test: "vitest run", build: "tsc" },
      devDependencies: { vitest: "^1.0.0", typescript: "^5.9.0" },
      main: "src/index.ts",
    }),
  );
  fs.writeFileSync(
    path.join(root, "packages", "shared", "package.json"),
    JSON.stringify({ name: "@demo/shared" }),
  );
  fs.writeFileSync(
    path.join(root, "packages", "shared", "src", "index.ts"),
    "export const sharedValue = 1;\\n",
  );
  fs.writeFileSync(
    path.join(root, "services", "api", "src", "index.ts"),
    'import { sharedValue } from "../../../packages/shared/src/index.js"; export const apiValue = sharedValue;\\n',
  );
  persistCodeGraph(root, buildCodeGraph(root));
  const report = generateOnboardingReport(root);
  assert.equal(report.kind, "developer_onboarding");
  assert.equal(report.project.purpose, "A small arithmetic service.");
  assert.equal(report.architecture.indexedFiles, 4);
  assert.ok(
    report.architecture.components.some(
      (component) =>
        component.name === "@demo/api" &&
        component.type === "service_candidate",
    ),
  );
  assert.ok(
    report.architecture.tooling.testSystems.some(
      (system) =>
        system.component === "@demo/api" && system.tools.includes("vitest"),
    ),
  );
  assert.ok(
    report.architecture.tooling.buildSystems.some(
      (system) =>
        system.component === "@demo/api" && system.tools.includes("typescript"),
    ),
  );
  assert.ok(
    report.architecture.componentDependencies.some(
      (edge) => edge.from === "@demo/api" && edge.to === "@demo/shared",
    ),
  );
  assert.ok(
    report.documentation.some(
      (doc) => doc.path === "docs/architecture/math-domain.md",
    ),
  );
  assert.ok(
    report.evidencePolicy.includes("not compiler-verified") ||
      report.evidencePolicy.includes("type-checker"),
  );
});

test("CLI index and context-code honor explicit budgets", () => {
  const root = fixture();
  const cliPath = fileURLToPath(
    new URL("../bin/project-ledger.js", import.meta.url),
  );
  const index = spawnSync(process.execPath, [cliPath, "index", "--json"], {
    cwd: root,
    encoding: "utf8",
    timeout: 30_000,
  });
  assert.equal(index.status, 0, index.stderr);
  const context = spawnSync(
    process.execPath,
    [
      cliPath,
      "context-code",
      "math add",
      "--max-chars",
      "3000",
      "--max-tokens",
      "500",
      "--max-files",
      "1",
      "--json",
    ],
    { cwd: root, encoding: "utf8", timeout: 30_000 },
  );
  assert.equal(context.status, 0, context.stderr);
  const report = JSON.parse(context.stdout);
  assert.equal(report.budgetChars, 3000);
  assert.equal(report.tokenBudget, 500);
  assert.equal(report.maxFiles, 1);
  assert.ok(report.usedChars <= 3000);
  assert.ok(report.usedTokenUpperBound <= 500);
  assert.match(report.tokenEstimator, /UTF-8 byte upper bound/);
});

test("Git porcelain status detects dirty paths without trimming status columns", () => {
  const root = fixture();
  const run = (args) => {
    const result = spawnSync("git", args, { cwd: root, encoding: "utf8" });
    assert.equal(result.status, 0, result.stderr);
    return result;
  };
  run(["init", "-q"]);
  run(["config", "user.email", "ledger-test@example.invalid"]);
  run(["config", "user.name", "Ledger Test"]);
  run(["add", "."]);
  run(["commit", "-qm", "fixture"]);
  persistCodeGraph(root, buildCodeGraph(root));
  fs.appendFileSync(path.join(root, "src", "math.ts"), "// dirty\\n");
  const stale = loadCodeGraph(root).manifest;
  assert.equal(stale.stale, true);
  assert.ok(
    stale.staleReasons.some((reason) => reason.includes("src/math.ts")),
  );
  syncCodeGraph(root);
  assert.equal(loadCodeGraph(root).manifest.stale, false);
});

test("working-tree source edits mark graph reports stale", () => {
  const root = fixture();
  persistCodeGraph(root, buildCodeGraph(root));
  fs.appendFileSync(path.join(root, "src", "math.ts"), "// changed\\n");
  const explanation = explainCodeTarget(root, "src/math.ts");
  assert.equal(explanation.freshness, "stale");
  const staleContext = generateCodeContext(root, {
    task: "math",
    maxChars: 1000,
  });
  assert.equal(staleContext.freshness, "stale");
  assert.equal(staleContext.files.length, 0);
});

test("records pre-existing dirty paths separately from changes made after indexing", () => {
  const root = fixture();
  const runGit = (args) => {
    const result = spawnSync("git", args, { cwd: root, encoding: "utf8" });
    assert.equal(result.status, 0, result.stderr);
  };
  runGit(["init", "-q"]);
  runGit(["config", "user.name", "Project Ledger Test"]);
  runGit(["config", "user.email", "ledger-test@example.invalid"]);
  runGit(["add", "-A"]);
  runGit(["commit", "-m", "fixture baseline"]);
  fs.writeFileSync(
    path.join(root, "src", "math.ts"),
    "export function add(a: number, b: number) { return a + b + 1; }\\n",
  );
  fs.writeFileSync(path.join(root, "notes.todo"), "pre-existing note\\n");

  const indexedGraph = buildCodeGraph(root);
  persistCodeGraph(root, indexedGraph);
  persistCodeGraph(root, indexedGraph);
  const indexed = loadCodeGraph(root).manifest;
  assert.deepEqual(indexed.baselineDirtyPaths, ["notes.todo", "src/math.ts"]);
  assert.deepEqual(indexed.preexistingDirtyPaths, [
    "notes.todo",
    "src/math.ts",
  ]);
  assert.deepEqual(indexed.changedSinceIndexPaths, []);
  assert.equal(indexed.stale, false);

  fs.writeFileSync(
    path.join(root, "src", "math.ts"),
    "export function add(a: number, b: number) { return a + b + 2; }\\n",
  );
  fs.writeFileSync(path.join(root, "later.txt"), "added after index\\n");
  const changed = loadCodeGraph(root).manifest;
  assert.equal(changed.stale, true);
  assert.deepEqual(changed.changedSinceIndexPaths, [
    "later.txt",
    "src/math.ts",
  ]);
  assert.deepEqual(changed.preexistingDirtyPaths, ["notes.todo"]);
  assert.deepEqual(changed.unindexedDirtyPaths, ["later.txt", "notes.todo"]);
  const comparison = compareCodeGraphs(root);
  assert.deepEqual(comparison.workingTreeAttribution.changedSinceIndexPaths, [
    "later.txt",
    "src/math.ts",
  ]);
  assert.deepEqual(comparison.workingTreeAttribution.unindexedDirtyPaths, [
    "later.txt",
    "notes.todo",
  ]);
});

test("attributes deleted, renamed, untracked and ignored paths independently", () => {
  const root = fixture();
  const runGit = (args) => {
    const result = spawnSync("git", args, { cwd: root, encoding: "utf8" });
    assert.equal(result.status, 0, result.stderr);
  };
  fs.writeFileSync(path.join(root, ".gitignore"), "ignored.txt\n");
  runGit(["init", "-q"]);
  runGit(["config", "user.name", "Project Ledger Test"]);
  runGit(["config", "user.email", "ledger-test@example.invalid"]);
  runGit(["add", "-A"]);
  runGit(["commit", "-m", "fixture baseline"]);
  persistCodeGraph(root, buildCodeGraph(root));

  fs.rmSync(path.join(root, "src", "math.ts"));
  runGit(["mv", "src/app.ts", "src/renamed.ts"]);
  fs.writeFileSync(
    path.join(root, "src", "new.ts"),
    "export const added = true;\\n",
  );
  fs.writeFileSync(path.join(root, "ignored.txt"), "ignored content\\n");

  const manifest = loadCodeGraph(root).manifest;
  assert.equal(manifest.stale, true);
  assert.ok(manifest.changedSinceIndexPaths.includes("src/math.ts"));
  assert.ok(manifest.changedSinceIndexPaths.includes("src/renamed.ts"));
  assert.ok(manifest.changedSinceIndexPaths.includes("src/new.ts"));
  assert.ok(manifest.unindexedDirtyPaths.includes("src/renamed.ts"));
  assert.ok(manifest.unindexedDirtyPaths.includes("src/new.ts"));
  assert.equal(manifest.changedSinceIndexPaths.includes("ignored.txt"), false);
  assert.equal(manifest.unindexedDirtyPaths.includes("ignored.txt"), false);
});

test("resolves safe repository-local tsconfig extends and tracks inherited config freshness", () => {
  const root = fixture();
  fs.writeFileSync(
    path.join(root, "tsconfig.base.json"),
    JSON.stringify({
      compilerOptions: {
        baseUrl: ".",
        paths: { "@/*": ["src/*"] },
        strict: true,
      },
    }),
  );
  fs.writeFileSync(
    path.join(root, "tsconfig.json"),
    JSON.stringify({
      extends: "./tsconfig.base",
      compilerOptions: {
        target: "ES2022",
        module: "ESNext",
        moduleResolution: "Bundler",
      },
    }),
  );
  const graph = buildCodeGraph(root);
  assert.ok(
    graph.files
      .find((file) => file.path === "src/app.ts")
      .imports.some(
        (item) =>
          item.specifier === "@/math" &&
          item.target === "src/math.ts" &&
          item.resolved === true,
      ),
  );
  assert.ok(graph.repository.metadataHashes["tsconfig.base.json"]);
  assert.ok(
    !graph.warnings.some(
      (warning) => warning.code === "TSCONFIG_EXTENDS_UNSUPPORTED",
    ),
  );
  persistCodeGraph(root, graph);
  fs.appendFileSync(path.join(root, "tsconfig.base.json"), "\\n ");
  const staleContext = generateCodeContext(root, {
    task: "math",
    maxChars: 1000,
  });
  assert.equal(staleContext.freshness, "stale");
  assert.equal(staleContext.files.length, 0);
  const result = syncCodeGraph(root);
  assert.equal(result.semanticFilesAnalyzed, 2);
  assert.equal(result.semanticFilesReused, 0);
  assert.equal(
    result.semanticInvalidationReason,
    "compiler_or_package_metadata_changed",
  );
});

test("resolves package-based tsconfig extends and follows safe project references", () => {
  const root = fixture();
  const packageConfig = path.join(
    root,
    "node_modules",
    "@fixture",
    "shared-tsconfig",
  );
  fs.mkdirSync(packageConfig, { recursive: true });
  fs.writeFileSync(
    path.join(packageConfig, "package.json"),
    JSON.stringify({
      name: "@fixture/shared-tsconfig",
      version: "1.0.0",
      exports: { ".": "./tsconfig.json" },
    }),
  );
  fs.writeFileSync(
    path.join(packageConfig, "tsconfig.json"),
    JSON.stringify({
      compilerOptions: {
        baseUrl: ".",
        paths: { "@/*": ["../../../src/*"] },
        strict: true,
      },
    }),
  );
  fs.mkdirSync(path.join(root, "packages", "core", "src"), { recursive: true });
  fs.mkdirSync(path.join(root, "packages", "app", "src"), { recursive: true });
  fs.writeFileSync(
    path.join(root, "packages", "core", "tsconfig.json"),
    JSON.stringify({
      compilerOptions: { composite: true, declaration: true, outDir: "dist" },
      include: ["src"],
    }),
  );
  fs.writeFileSync(
    path.join(root, "packages", "core", "src", "index.ts"),
    "export const coreValue: string = 'core';\\n",
  );
  fs.writeFileSync(
    path.join(root, "packages", "app", "tsconfig.json"),
    JSON.stringify({
      compilerOptions: { composite: true, declaration: true, outDir: "dist" },
      references: [{ path: "../core" }],
      include: ["src"],
    }),
  );
  fs.writeFileSync(
    path.join(root, "packages", "app", "src", "index.ts"),
    "import { coreValue } from '../../core/src/index.js'; export const appValue = coreValue;\\n",
  );
  fs.writeFileSync(
    path.join(root, "tsconfig.json"),
    JSON.stringify({
      extends: "@fixture/shared-tsconfig",
      references: [{ path: "./packages/app" }],
    }),
  );
  const graph = buildCodeGraph(root);
  assert.ok(
    graph.files
      .find((file) => file.path === "src/app.ts")
      .imports.some(
        (item) =>
          item.specifier === "@/math" &&
          item.target === "src/math.ts" &&
          item.resolved,
      ),
  );
  assert.deepEqual(graph.repository.projectReferences, [
    "packages/app/tsconfig.json",
    "packages/core/tsconfig.json",
  ]);
  assert.ok(
    graph.repository.metadataHashes[
      "node_modules/@fixture/shared-tsconfig/tsconfig.json"
    ],
  );
  assert.ok(graph.repository.metadataHashes["packages/app/tsconfig.json"]);
  assert.ok(graph.repository.metadataHashes["packages/core/tsconfig.json"]);
  assert.ok(
    !graph.warnings.some((warning) =>
      warning.message?.includes("project references are not traversed"),
    ),
  );
  persistCodeGraph(root, graph);
  fs.appendFileSync(
    path.join(root, "packages", "core", "tsconfig.json"),
    "\n ",
  );
  assert.equal(
    generateCodeContext(root, { task: "core", maxChars: 1000 }).freshness,
    "stale",
  );
});

test("rejects project references that escape the repository root", () => {
  const root = fixture();
  fs.writeFileSync(
    path.join(root, "tsconfig.json"),
    JSON.stringify({
      references: [{ path: "../outside-project" }],
    }),
  );
  const graph = buildCodeGraph(root);
  assert.deepEqual(graph.repository.projectReferences, []);
  assert.ok(
    graph.warnings.some((warning) =>
      warning.message?.includes(
        "project reference escapes the repository boundary",
      ),
    ),
  );
});

test("resolves conditional and wildcard package exports through safe workspace symlinks", () => {
  const root = fixture();
  const packageRoot = path.join(root, "packages", "shared");
  fs.mkdirSync(path.join(packageRoot, "src", "features"), { recursive: true });
  fs.writeFileSync(
    path.join(packageRoot, "package.json"),
    JSON.stringify({
      name: "@fixture/shared",
      version: "1.0.0",
      exports: {
        ".": { import: "./src/index.ts", default: "./src/index.ts" },
        "./features/*": {
          import: "./src/features/*.ts",
          default: "./src/features/*.ts",
        },
        "./feature": ["./src/features/missing.ts", "./src/features/index.ts"],
        "./runtime": {
          import: "./src/index.ts",
          require: "./src/features/math.ts",
          default: "./src/index.ts",
        },
      },
    }),
  );
  fs.writeFileSync(
    path.join(packageRoot, "src", "index.ts"),
    "export const sharedValue = 'shared';\n",
  );
  fs.writeFileSync(
    path.join(packageRoot, "src", "features", "math.ts"),
    "export const featureValue = 42;\n",
  );
  fs.writeFileSync(
    path.join(packageRoot, "src", "features", "index.ts"),
    "export const featureIndex = true;\n",
  );
  fs.writeFileSync(
    path.join(packageRoot, "src", "internal.ts"),
    "export const privateValue = false;\n",
  );
  fs.mkdirSync(path.join(root, "node_modules", "@fixture"), {
    recursive: true,
  });
  fs.symlinkSync(
    "../../packages/shared",
    path.join(root, "node_modules", "@fixture", "shared"),
    "dir",
  );
  fs.appendFileSync(
    path.join(root, "src", "app.ts"),
    'import { sharedValue } from "@fixture/shared";\nimport { featureValue } from "@fixture/shared/features/math";\nimport { featureIndex } from "@fixture/shared/feature";\nconst runtimeValue = require("@fixture/shared/runtime");\nimport { privateValue } from "@fixture/shared/src/internal";\n',
  );
  const graph = buildCodeGraph(root);
  const imports = graph.files.find(
    (file) => file.path === "src/app.ts",
  ).imports;
  assert.ok(
    imports.some(
      (item) =>
        item.specifier === "@fixture/shared" &&
        item.target === "packages/shared/src/index.ts" &&
        item.resolved,
    ),
    JSON.stringify(imports),
  );
  assert.ok(
    imports.some(
      (item) =>
        item.specifier === "@fixture/shared/features/math" &&
        item.target === "packages/shared/src/features/math.ts" &&
        item.resolved,
    ),
    JSON.stringify(imports),
  );
  assert.ok(
    imports.some(
      (item) =>
        item.specifier === "@fixture/shared/feature" &&
        item.target === "packages/shared/src/features/index.ts" &&
        item.resolved,
    ),
    JSON.stringify(imports),
  );
  assert.ok(
    imports.some(
      (item) =>
        item.specifier === "@fixture/shared/runtime" &&
        item.target === "packages/shared/src/features/math.ts" &&
        item.resolved,
    ),
    JSON.stringify(imports),
  );
  assert.ok(
    imports.some(
      (item) =>
        item.specifier === "@fixture/shared/src/internal" &&
        item.target === null &&
        item.kind === "external",
    ),
    JSON.stringify(imports),
  );
  assert.ok(graph.repository.metadataHashes["packages/shared/package.json"]);
});

test("does not follow a symlinked tsconfig extends directory outside the repository", () => {
  const root = fixture();
  const outside = mkTemp("ledger-outside-extends-");
  fs.writeFileSync(
    path.join(outside, "tsconfig.base.json"),
    JSON.stringify({
      compilerOptions: { baseUrl: ".", paths: { "@/*": ["../../../../*"] } },
    }),
  );
  fs.symlinkSync(outside, path.join(root, "external-config"));
  fs.writeFileSync(
    path.join(root, "tsconfig.json"),
    JSON.stringify({ extends: "./external-config/tsconfig.base" }),
  );
  const graph = buildCodeGraph(root);
  assert.ok(
    graph.warnings.some((warning) =>
      warning.message?.includes(
        "Unable to resolve a safe repository-local tsconfig extends target",
      ),
    ),
  );
});

test("does not read a symlinked tsconfig outside the repository", () => {
  const root = fixture();
  const outside = path.join(mkTemp("ledger-outside-config-"), "tsconfig.json");
  fs.writeFileSync(
    outside,
    JSON.stringify({
      compilerOptions: { paths: { "@/*": ["../../../../*"] } },
    }),
  );
  fs.unlinkSync(path.join(root, "tsconfig.json"));
  fs.symlinkSync(outside, path.join(root, "tsconfig.json"));
  const graph = buildCodeGraph(root);
  assert.ok(
    graph.warnings.some((warning) =>
      warning.message?.includes("not a safe regular file"),
    ),
  );
});

test("refuses symlinked knowledge storage outside the repository", () => {
  const root = fixture();
  const outside = mkTemp("ledger-outside-");
  fs.symlinkSync(outside, path.join(root, ".project"));
  assert.throws(
    () => persistCodeGraph(root, buildCodeGraph(root)),
    /UNSAFE_KNOWLEDGE_PATH/,
  );
});

test("fails closed when another index writer holds the lock", () => {
  const root = fixture();
  const knowledge = path.join(root, ".project", "knowledge");
  fs.mkdirSync(knowledge, { recursive: true });
  fs.writeFileSync(
    path.join(knowledge, ".index.lock"),
    JSON.stringify({ pid: 123 }),
  );
  assert.throws(
    () => persistCodeGraph(root, buildCodeGraph(root)),
    /INTELLIGENCE_INDEX_LOCKED/,
  );
});

test("recovers an old same-host index lock only when its owner process is gone", () => {
  const root = fixture();
  const knowledge = path.join(root, ".project", "knowledge");
  fs.mkdirSync(knowledge, { recursive: true });
  const lockPath = path.join(knowledge, ".index.lock");
  fs.writeFileSync(
    lockPath,
    JSON.stringify({
      pid: 2147483647,
      hostname: os.hostname(),
      startedAt: new Date(Date.now() - 5 * 60 * 1000).toISOString(),
    }),
  );
  persistCodeGraph(root, buildCodeGraph(root));
  assert.equal(fs.existsSync(lockPath), false);
  assert.equal(fs.existsSync(lockPath + ".recovery"), false);
  assert.equal(fs.existsSync(path.join(knowledge, "graph.json")), true);
});

test("does not recover a lock owned by a live process even when its timestamp is old", () => {
  const root = fixture();
  const knowledge = path.join(root, ".project", "knowledge");
  fs.mkdirSync(knowledge, { recursive: true });
  const lockPath = path.join(knowledge, ".index.lock");
  fs.writeFileSync(
    lockPath,
    JSON.stringify({
      pid: process.pid,
      hostname: os.hostname(),
      startedAt: new Date(Date.now() - 10 * 60 * 1000).toISOString(),
    }),
  );
  assert.throws(
    () => persistCodeGraph(root, buildCodeGraph(root)),
    /INTELLIGENCE_INDEX_LOCKED/,
  );
  assert.equal(fs.existsSync(lockPath), true);
});

test("does not follow or unlink a symlinked index lock", () => {
  const root = fixture();
  const knowledge = path.join(root, ".project", "knowledge");
  fs.mkdirSync(knowledge, { recursive: true });
  const lockPath = path.join(knowledge, ".index.lock");
  const targetPath = path.join(knowledge, "external-lock-target");
  fs.writeFileSync(
    targetPath,
    JSON.stringify({
      pid: 2147483647,
      hostname: os.hostname(),
      startedAt: new Date(Date.now() - 5 * 60 * 1000).toISOString(),
    }),
  );
  fs.symlinkSync(targetPath, lockPath);
  assert.throws(
    () => persistCodeGraph(root, buildCodeGraph(root)),
    /UNSAFE_KNOWLEDGE_PATH/,
  );
  assert.equal(fs.lstatSync(lockPath).isSymbolicLink(), true);
  assert.equal(fs.existsSync(targetPath), true);
});

test("imports bounded LCOV line evidence and maps exact executed route lines without claiming behavior", () => {
  const root = fixture();
  fs.writeFileSync(
    path.join(root, "src", "api.ts"),
    `
import express from "express";
const app = express();
app.get("/health", (_request, response) => response.send("ok"));
`,
  );
  const graph = buildCodeGraph(root);
  persistCodeGraph(root, graph);
  fs.mkdirSync(path.join(root, "coverage"), { recursive: true });
  fs.writeFileSync(
    path.join(root, "coverage", "lcov.info"),
    ["TN:unit", "SF:src/api.ts", "DA:4,4", "DA:1,0", "end_of_record", ""].join(
      "\n",
    ),
  );
  const imported = importRuntimeEvidence(root, "coverage/lcov.info");
  assert.equal(imported.summary.coveredLines, 1);
  assert.equal(imported.summary.uncoveredLines, 1);
  assert.equal(imported.summary.routesWithExecutionEvidence, 1);
  assert.equal(
    imported.runtimeEvidence.routes.find((route) => route.path === "/health")
      .hits,
    4,
  );
  assert.ok(
    imported.runtimeEvidence.limitations.some((limitation) =>
      limitation.includes("not independently attested"),
    ),
  );
  const loaded = loadCodeGraph(root);
  assert.equal(
    loaded.graph.runtimeEvidence.reportHash,
    imported.summary.reportHash,
  );
  assert.equal(loaded.manifest.stale, false);
  const routeImpact = impactCodeTarget(root, "src/api.ts");
  assert.equal(
    routeImpact.impactCategories.runtimeEvidence.routes.find(
      (route) => route.path === "/health",
    ).hits,
    4,
  );
  const cliPath = path.resolve(
    path.dirname(fileURLToPath(import.meta.url)),
    "../src/ledger.mjs",
  );
  const cli = spawnSync(
    process.execPath,
    [cliPath, "runtime-evidence", "--coverage", "coverage/lcov.info", "--json"],
    {
      cwd: root,
      encoding: "utf8",
      env: { ...process.env, LEDGER_ROOT: root },
    },
  );
  assert.equal(cli.status, 0, cli.stderr);
  assert.ok(
    cli.stdout.includes('"routesWithExecutionEvidence": 1'),
    cli.stdout,
  );
  fs.appendFileSync(path.join(root, "coverage", "lcov.info"), "TN:changed\\n");
  assert.equal(loadCodeGraph(root).manifest.stale, true);
});

test("tracks bounded request-input aliases into SQL and shell sinks and distinguishes schema-validated values", () => {
  const root = fixture();
  fs.writeFileSync(
    path.join(root, "src", "data-flow.ts"),
    `
import { Body } from "@nestjs/common";
import { forwardQuery as importedQuery } from "./flow-helper";
declare const db: { query(value: unknown): unknown };
declare function exec(value: unknown): unknown;
declare const schema: { parse(value: unknown): { query: string } };
export function unsafe(@Body() payload: any, req: any) {
  const alias = payload;
  const sql = alias.id;
  runQuery(sql);
  const command = req.body.command;
  exec(command);
}
function runQuery(value: unknown) { db.query(value); }
export function guarded(@Body() payload: any) {
  const parsed = schema.parse(payload);
  db.query(parsed.query);
}
export function crossFile(@Body() payload: any) {
  importedQuery(payload);
}
export function branchJoin(req: any, flag: boolean) {
  let candidate: any = "safe";
  if (flag) candidate = req.body.query;
  db.query(candidate);
}
export function mixedValidation(@Body() payload: any, flag: boolean) {
  let candidate: any = "safe";
  if (flag) candidate = schema.parse(payload);
  else candidate = payload;
  db.query(candidate);
}
export function allBranchesValidated(@Body() payload: any, flag: boolean) {
  let candidate: any;
  if (flag) candidate = schema.parse(payload);
  else candidate = schema.parse(payload);
  db.query(candidate);
}
export function conditionalMixed(@Body() payload: any, flag: boolean) {
  const candidate = flag ? schema.parse(payload) : payload;
  db.query(candidate);
}
export function loopJoin(req: any, flag: boolean) {
  let candidate: any = "safe";
  while (flag) {
    candidate = req.body.query;
    break;
  }
  db.query(candidate);
}
export function tryJoin(req: any) {
  let candidate: any = "safe";
  try { candidate = req.body.query; } catch {}
  db.query(candidate);
}
export function switchJoin(req: any, flag: number) {
  let candidate: any = "safe";
  switch (flag) {
    case 1: candidate = req.body.query; break;
    default: break;
  }
  db.query(candidate);
}
export function heapProperty(req: any) {
  const payload = { query: req.body.query };
  db.query(payload.query);
}
export function callbackFlow(req: any) {
  const items = req.body.items;
  items.map((item: any) => db.query(item));
}
`,
  );
  fs.writeFileSync(
    path.join(root, "src", "flow-helper.ts"),
    `
declare const db: { query(value: unknown): unknown };
export function forwardQuery(value: unknown) {
  db.query(value);
}
`,
  );
  const graph = buildCodeGraph(root);
  const sqlFlow = graph.dataFlows.find(
    (flow) => flow.function === "runQuery" && flow.sink.name === "query",
  );
  const shellFlow = graph.dataFlows.find(
    (flow) => flow.function === "unsafe" && flow.sink.name === "exec",
  );
  const guardedFlow = graph.dataFlows.find(
    (flow) => flow.function === "guarded" && flow.sink.name === "query",
  );
  const branchFlow = graph.dataFlows.find(
    (flow) => flow.function === "branchJoin" && flow.sink.name === "query",
  );
  const mixedValidationFlow = graph.dataFlows.find(
    (flow) => flow.function === "mixedValidation" && flow.sink.name === "query",
  );
  const allBranchesValidatedFlow = graph.dataFlows.find(
    (flow) =>
      flow.function === "allBranchesValidated" && flow.sink.name === "query",
  );
  const conditionalMixedFlow = graph.dataFlows.find(
    (flow) =>
      flow.function === "conditionalMixed" && flow.sink.name === "query",
  );
  const crossFileFlow = graph.dataFlows.find(
    (flow) =>
      flow.file === "src/flow-helper.ts" &&
      flow.function === "forwardQuery" &&
      flow.sink.name === "query",
  );
  const loopFlow = graph.dataFlows.find(
    (flow) => flow.function === "loopJoin" && flow.sink.name === "query",
  );
  const tryFlow = graph.dataFlows.find(
    (flow) => flow.function === "tryJoin" && flow.sink.name === "query",
  );
  const switchFlow = graph.dataFlows.find(
    (flow) => flow.function === "switchJoin" && flow.sink.name === "query",
  );
  const heapFlow = graph.dataFlows.find(
    (flow) => flow.function === "heapProperty" && flow.sink.name === "query",
  );
  const callbackResult = graph.dataFlows.find(
    (flow) =>
      flow.sink.name === "query" &&
      flow.source.some((source) => source.expression === "req.body.items"),
  );
  assert.ok(sqlFlow, JSON.stringify(graph.dataFlows));
  assert.ok(shellFlow, JSON.stringify(graph.dataFlows));
  assert.equal(
    sqlFlow.validation.status,
    "no_recognized_validation_on_tracked_value",
  );
  assert.equal(
    sqlFlow.evidence,
    "same_file_interprocedural_argument_and_alias",
  );
  assert.equal(
    shellFlow.validation.status,
    "no_recognized_validation_on_tracked_value",
  );
  assert.equal(guardedFlow.validation.status, "validated_value_reaches_sink");
  assert.equal(guardedFlow.validation.evidence, "schema_parse_return_value");
  assert.equal(
    branchFlow.validation.status,
    "no_recognized_validation_on_tracked_value",
  );
  assert.equal(
    mixedValidationFlow.validation.status,
    "no_recognized_validation_on_tracked_value",
  );
  assert.equal(
    allBranchesValidatedFlow.validation.status,
    "validated_value_reaches_sink",
  );
  assert.equal(
    conditionalMixedFlow.validation.status,
    "no_recognized_validation_on_tracked_value",
  );
  assert.ok(crossFileFlow, JSON.stringify(graph.dataFlows));
  assert.equal(
    crossFileFlow.evidence,
    "cross_file_interprocedural_argument_and_alias",
  );
  assert.equal(
    crossFileFlow.validation.status,
    "no_recognized_validation_on_tracked_value",
  );
  assert.ok(
    crossFileFlow.source.some((source) => source.file === "src/data-flow.ts"),
  );
  assert.equal(
    loopFlow.validation.status,
    "no_recognized_validation_on_tracked_value",
  );
  assert.equal(
    tryFlow.validation.status,
    "no_recognized_validation_on_tracked_value",
  );
  assert.equal(
    switchFlow.validation.status,
    "no_recognized_validation_on_tracked_value",
  );
  assert.ok(heapFlow, JSON.stringify(graph.dataFlows));
  assert.ok(callbackResult, JSON.stringify(graph.dataFlows));
  assert.ok(
    graph.validationFacts.some((fact) => fact.validator === "schema.parse"),
  );
  assert.equal(graph.summary.dataFlows, graph.dataFlows.length);
  assert.ok(!JSON.stringify(graph.dataFlows).includes("SELECT *"));
  persistCodeGraph(root, graph);
  const flowImpact = impactCodeTarget(root, "src/data-flow.ts");
  assert.equal(
    flowImpact.impactCategories.dataFlows.length,
    graph.dataFlows.length,
  );
  assert.ok(
    flowImpact.riskFactors.some(
      (factor) =>
        factor.factor === "unvalidated_static_data_flows" && factor.value > 0,
    ),
  );
  assert.ok(
    flowImpact.limitations.some((limitation) =>
      limitation.includes("simple object-literal properties"),
    ),
  );
  assert.ok(
    !flowImpact.limitations.some((limitation) =>
      limitation.includes("same-file direct calls and lexical aliases"),
    ),
  );
});

test("extracts framework API, ORM, config and event facts without secret values", () => {
  const root = fixture();
  fs.writeFileSync(
    path.join(root, "src", "users.controller.ts"),
    `
import { Controller, Get, Post } from "@nestjs/common";
import { Entity, Column } from "typeorm";
import { OnEvent } from "@nestjs/event-emitter";
@Controller("/users")
export class UsersController {
  @Get(":id") getOne() { return process.env.DATABASE_URL; }
  @Post() create() { return process.env.API_TOKEN; }
  @OnEvent("user.created") onCreated() {}
}
@Entity("users")
export class UserEntity {
  @Column() id!: number;
  @Column() passwordHash!: string;
}
`,
  );
  fs.writeFileSync(
    path.join(root, "src", "user-events.ts"),
    `
export function publishUserCreated(emitter: any, user: any) {
  emitter.emit("user.created", user);
}
`,
  );
  fs.writeFileSync(
    path.join(root, "src", "users.client.ts"),
    `
import axios from "axios";
export async function loadUser() { return axios.get("/users/42"); }
export async function loadStripe() { return fetch("https://api.stripe.com/v1/customers?token=secret-value"); }
`,
  );
  fs.writeFileSync(
    path.join(root, "src", "contracts.dto.ts"),
    `
import { IsOptional, IsString, MinLength } from "class-validator";
export class CreateUserDto {
  @IsString() @MinLength(2) name!: string;
  @IsOptional() nickname?: string | null;
  status!: "active" | "disabled";
  @IsString({ each: true }) tags!: string[];
}
export class UserDto { id!: string; name!: string; passwordHash!: string; }
`,
  );
  fs.writeFileSync(
    path.join(root, "src", "contracts.controller.ts"),
    `
import { Body, Controller, Post } from "@nestjs/common";
import { CreateUserDto, UserDto } from "./contracts.dto";
@Controller("/contracts")
export class ContractsController {
  @Post("/users") create(@Body() body: CreateUserDto): Promise<UserDto> { return Promise.resolve({} as UserDto); }
}
`,
  );
  fs.writeFileSync(
    path.join(root, "src", "contracts.client.ts"),
    `
import axios from "axios";
import { CreateUserDto, UserDto } from "./contracts.dto";
export const createUser = (payload: CreateUserDto) => axios.post<UserDto, AxiosResponse<UserDto>, CreateUserDto>("/contracts/users", payload);
type IncompatibleCreateUserDto = { name: string; admin: boolean; tags: number[] };
export const createUserWithWrongShape = (payload: IncompatibleCreateUserDto) => axios.post<UserDto, AxiosResponse<UserDto>, IncompatibleCreateUserDto>("/contracts/users", payload);
`,
  );
  fs.mkdirSync(path.join(root, "test"), { recursive: true });
  fs.writeFileSync(
    path.join(root, "test", "contracts.test.ts"),
    `
import { createUser } from "../src/contracts.client";
export const contractTest = () => {
  expect(createUser({ name: "Ada" })).toBeDefined();
  expect(createUser({ name: "Ada" })).toMatchObject({ id: "u1" });
  expect("/contracts/users").toBe("/contracts/users");
};
`,
  );
  const tsconfigPath = path.join(root, "tsconfig.json");
  const tsconfig = JSON.parse(fs.readFileSync(tsconfigPath, "utf8"));
  tsconfig.compilerOptions.strictNullChecks = true;
  fs.writeFileSync(tsconfigPath, JSON.stringify(tsconfig));
  const graph = buildCodeGraph(root);
  persistCodeGraph(root, graph);
  assert.ok(
    graph.frameworkFacts.some(
      (item) =>
        item.kind === "route" &&
        item.value === "/users/:id" &&
        item.method === "GET",
    ),
  );
  assert.ok(
    graph.frameworkFacts.some(
      (item) =>
        item.kind === "route" &&
        item.value === "/users" &&
        item.method === "POST",
    ),
  );
  assert.ok(
    graph.frameworkFacts.some(
      (item) => item.kind === "api_client" && item.path === "/users/42",
    ),
  );
  assert.ok(
    graph.frameworkFacts.some(
      (item) =>
        item.kind === "integration" &&
        item.value === "api.stripe.com" &&
        item.path === "/v1/customers",
    ),
  );
  assert.ok(!JSON.stringify(graph.frameworkFacts).includes("secret-value"));
  assert.ok(
    graph.edges.some(
      (edge) =>
        edge.kind === "CONSUMES" &&
        edge.evidence === "static_http_client_path_and_method_match",
    ),
  );
  const contractEdge = graph.edges.find(
    (edge) =>
      edge.evidence === "static_http_client_path_and_method_match" &&
      graph.nodes.find((node) => node.id === edge.from)?.file ===
        "src/contracts.client.ts" &&
      edge.contractHints.clientRequestType === "CreateUserDto",
  );
  assert.equal(contractEdge.contractHints.clientRequestType, "CreateUserDto");
  assert.deepEqual(contractEdge.contractHints.serverRequestTypes, [
    "CreateUserDto",
  ]);
  assert.equal(contractEdge.contractHints.requestTypeNameMatch, true);
  assert.equal(contractEdge.contractHints.clientResponseType, "UserDto");
  assert.equal(
    contractEdge.contractHints.serverResponseType,
    "Promise<UserDto>",
  );
  assert.equal(contractEdge.contractHints.responseTypeNameMatch, true);
  assert.equal(
    contractEdge.contractHints.requestSchemaComparison,
    "equivalent",
  );
  assert.ok(
    contractEdge.contractHints.serverRequestValidation.properties.some(
      (property) =>
        property.name === "name" &&
        property.decorators.some((decorator) => decorator.name === "IsString"),
    ),
  );
  const nicknameSchema =
    contractEdge.contractHints.serverRequestSchema.properties.find(
      (property) => property.name === "nickname",
    );
  assert.equal(nicknameSchema.optional, true);
  assert.ok(
    nicknameSchema.type.variants.some((variant) => variant.kind === "null"),
  );
  const statusSchema =
    contractEdge.contractHints.serverRequestSchema.properties.find(
      (property) => property.name === "status",
    );
  assert.deepEqual(
    statusSchema.type.variants.map((variant) => variant.value).sort(),
    ["active", "disabled"],
  );
  assert.equal(
    contractEdge.contractHints.responseSchemaComparison,
    "equivalent",
  );
  assert.equal(contractEdge.contractHints.requestSchemaCompatibility, "compatible", JSON.stringify([contractEdge.contractHints.clientRequestSchema, contractEdge.contractHints.serverRequestSchema]));
  assert.equal(contractEdge.contractHints.responseSchemaCompatibility, "compatible");
  assert.equal(
    contractEdge.contractHints.assessment,
    "request_and_response_schemas_equivalent",
  );
  assert.ok(!JSON.stringify(graph.contractTypes).includes("passwordHash"));
  const incompatibleContract = graph.edges.find(
    (edge) =>
      edge.evidence === "static_http_client_path_and_method_match" &&
      graph.nodes.find((node) => node.id === edge.from)?.file ===
        "src/contracts.client.ts" &&
      edge.contractHints.clientRequestType === "IncompatibleCreateUserDto",
  );
  assert.equal(
    incompatibleContract.contractHints.requestSchemaComparison,
    "different",
  );
  assert.ok(
    incompatibleContract.contractHints.requestSchemaDifferences.some(
      (difference) =>
        difference.kind === "client_property_missing" ||
        difference.kind === "server_property_missing",
    ),
  );
  assert.ok(
    incompatibleContract.contractHints.requestSchemaDifferences.some(
      (difference) =>
        difference.path === "$.tags[]" &&
        difference.kind === "type_kind_mismatch",
    ),
  );
  assert.equal(
    incompatibleContract.contractHints.responseSchemaComparison,
    "equivalent",
  );
  assert.equal(incompatibleContract.contractHints.requestSchemaCompatibility, "incompatible");
  assert.equal(incompatibleContract.contractHints.responseSchemaCompatibility, "compatible");
  assert.equal(
    incompatibleContract.contractHints.assessment,
    "structural_schema_mismatch",
  );
  const routeImpact = impactCodeTarget(root, "src/contracts.controller.ts");
  const contractTestCoverage = routeImpact.testCoverage.find(
    (item) => item.path === "test/contracts.test.ts",
  );
  assert.ok(contractTestCoverage);
  assert.ok(
    contractTestCoverage.referencedContracts.some(
      (item) => item.path === "/contracts/users",
    ),
  );
  assert.equal(contractTestCoverage.assertionCallCount, 3);
  assert.equal(contractTestCoverage.assertionSemantics.shapeAssertions, 1);
  assert.equal(contractTestCoverage.assertionSemantics.syntaxOnly, true);
  assert.equal(
    contractTestCoverage.contractAssessment,
    "test_references_contract_and_contains_shape_assertion_syntax",
  );
  assert.equal(contractTestCoverage.assertionVerified, false);
  assert.equal(contractTestCoverage.assertionVerified, false);
  const dtoImpact = impactCodeTarget(root, "src/contracts.dto.ts");
  assert.ok(
    dtoImpact.directDependents.some(
      (item) => item.path === "src/contracts.controller.ts",
    ),
  );
  assert.ok(
    dtoImpact.directDependents.some(
      (item) => item.path === "src/contracts.client.ts",
    ),
  );
  assert.ok(
    graph.edges.some(
      (edge) =>
        edge.evidence === "api_contract_type_name_reference" &&
        edge.kind === "REFERENCES",
    ),
  );
  assert.ok(
    graph.frameworkFacts.some(
      (item) => item.kind === "entity" && item.value === "users",
    ),
  );
  assert.ok(
    graph.frameworkFacts.some(
      (item) => item.kind === "config" && item.value === "DATABASE_URL",
    ),
  );
  assert.ok(
    !graph.frameworkFacts.some(
      (item) => item.value === "API_TOKEN" || item.value === "passwordHash",
    ),
  );
  assert.ok(
    graph.frameworkFacts.some(
      (item) => item.kind === "event" && item.value === "user.created",
    ),
  );
  assert.ok(graph.nodes.some((node) => node.kind === "API"));
  assert.ok(graph.edges.some((edge) => edge.kind === "EXPOSES"));
  const eventProducer = graph.frameworkFacts.find(
    (item) =>
      item.kind === "event" &&
      item.value === "user.created" &&
      item.role === "producer",
  );
  const eventConsumer = graph.frameworkFacts.find(
    (item) =>
      item.kind === "event" &&
      item.value === "user.created" &&
      item.role === "handler",
  );
  assert.ok(eventProducer);
  assert.ok(eventConsumer);
  const producerNode = graph.nodes.find(
    (node) =>
      node.file === eventProducer.file &&
      node.kind === "Event" &&
      node.name === "user.created",
  );
  assert.ok(
    graph.edges.some(
      (edge) =>
        edge.kind === "DEPENDS_ON" &&
        edge.evidence ===
          "matching_event_or_queue_name_and_producer_consumer_roles",
    ),
  );
  assert.ok(graph.summary.apiRoutes >= 2);
  persistCodeGraph(root, graph);
  const cliPath = fileURLToPath(
    new URL("../bin/project-ledger.js", import.meta.url),
  );
  const crossProcessNoChange = spawnSync(
    process.execPath,
    [cliPath, "sync", "--json"],
    { cwd: root, encoding: "utf8", timeout: 30_000 },
  );
  assert.equal(crossProcessNoChange.status, 0, crossProcessNoChange.stderr);
  const noChangeReport = JSON.parse(crossProcessNoChange.stdout);
  assert.equal(noChangeReport.parsedFiles, 0);
  assert.equal(noChangeReport.semanticAnalysisReused, true);
  const impact = impactCodeTarget(root, "/users/:id");
  assert.equal(impact.found, true);
  assert.equal(impact.impactCategories.apiContracts.length, 3);
  assert.equal(impact.impactCategories.apiContractRelationships.length, 1);
  assert.equal(
    impact.impactCategories.externalIntegrations[0].value,
    "api.stripe.com",
  );
  const eventImpact = impactCodeTarget(root, producerNode.id);
  assert.ok(
    eventImpact.directDependents.some(
      (item) => item.path === eventConsumer.file,
    ),
  );
  assert.ok(
    eventImpact.impactCategories.eventQueueRelationships.some(
      (flow) => flow.name === "user.created",
    ),
  );
  const onboarding = generateOnboardingReport(root);
  assert.ok(
    onboarding.architecture.eventQueueFlows.some(
      (flow) =>
        flow.name === "user.created" &&
        flow.producer.file === eventProducer.file &&
        flow.consumer.file === eventConsumer.file,
    ),
  );
  assert.equal(onboarding.architecture.apiContractRelationships.length, 3);
  const contractHints = onboarding.architecture.apiContractRelationships.find(
    (item) =>
      item.client.file === "src/contracts.client.ts" &&
      item.contractHints.clientRequestType === "CreateUserDto",
  ).contractHints;
  assert.equal(contractHints.requestTypeNameMatch, true);
  assert.equal(contractHints.responseTypeNameMatch, true);
  assert.equal(
    onboarding.architecture.externalIntegrations[0].value,
    "api.stripe.com",
  );
  const explanation = explainCodeTarget(root, "/users/:id");
  assert.equal(explanation.fact.kind, "API");
  assert.equal(explanation.file.path, "src/users.controller.ts");
  fs.writeFileSync(
    path.join(root, "src", "contracts.dto.ts"),
    `
export class CreateUserDto { name!: number; }
export class UserDto { id!: string; name!: string; }
`,
  );
  const crossProcessSync = spawnSync(
    process.execPath,
    [cliPath, "sync", "--json"],
    { cwd: root, encoding: "utf8", timeout: 30_000 },
  );
  assert.equal(crossProcessSync.status, 0, crossProcessSync.stderr);
  const syncedGraph = JSON.parse(
    fs.readFileSync(
      path.join(root, ".project", "knowledge", "graph.json"),
      "utf8",
    ),
  );
  const syncedDto = syncedGraph.contractTypes.find(
    (item) => item.name === "CreateUserDto",
  );
  assert.equal(
    syncedDto.schema.properties.find((property) => property.name === "name")
      .type.kind,
    "number",
  );
  assert.notEqual(syncedGraph.graphHash, graph.graphHash);
});

test("escapes regular-expression metacharacters when linking API clients to routes", () => {
  const root = fixture();
  fs.writeFileSync(
    path.join(root, "src", "special.controller.ts"),
    `
import { Controller, Get } from "@nestjs/common";
@Controller("/api")
export class SpecialController {
  @Get("/search(test)+v1.0") search() {}
}
`,
  );
  fs.writeFileSync(
    path.join(root, "src", "special.client.ts"),
    `
import axios from "axios";
export const search = () => axios.get("/api/search(test)+v1.0");
`,
  );
  fs.writeFileSync(
    path.join(root, "src", "near-miss.client.ts"),
    `
import axios from "axios";
export const search = () => axios.get("/api/searchtestv1.0");
`,
  );
  const graph = buildCodeGraph(root);
  const route = graph.nodes.find(
    (node) => node.kind === "API" && node.file === "src/special.controller.ts",
  );
  const literalClient = graph.nodes.find(
    (node) => node.kind === "API" && node.file === "src/special.client.ts",
  );
  const nearMissClient = graph.nodes.find(
    (node) => node.kind === "API" && node.file === "src/near-miss.client.ts",
  );
  assert.ok(
    graph.frameworkFacts.some(
      (item) =>
        item.kind === "route" && item.value === "/api/search(test)+v1.0",
    ),
  );
  assert.ok(
    graph.edges.some(
      (edge) =>
        edge.evidence === "static_http_client_path_and_method_match" &&
        edge.from === literalClient?.id &&
        edge.to === route?.id,
    ),
  );
  assert.ok(
    !graph.edges.some(
      (edge) =>
        edge.evidence === "static_http_client_path_and_method_match" &&
        edge.from === nearMissClient?.id &&
        edge.to === route?.id,
    ),
  );
});

test("indexes SQL migration tables and follows explicit foreign-key impact", () => {
  const root = fixture();
  fs.mkdirSync(path.join(root, "migrations"), { recursive: true });
  fs.writeFileSync(
    path.join(root, "migrations", "001-users.sql"),
    `CREATE TABLE users (
    id INTEGER PRIMARY KEY,
    email TEXT NOT NULL
  );
`,
  );
  fs.writeFileSync(
    path.join(root, "migrations", "002-invoices.sql"),
    `CREATE TABLE invoices (
    id INTEGER PRIMARY KEY,
    user_id INTEGER REFERENCES users(id)
  );
`,
  );
  fs.mkdirSync(path.join(root, "prisma"), { recursive: true });
  fs.writeFileSync(
    path.join(root, "prisma", "schema.prisma"),
    'datasource db { provider = "postgresql" url = env("DATABASE_URL") }\\n',
  );
  const graph = buildCodeGraph(root);
  assert.equal(graph.summary.sqlFiles, 2);
  assert.ok(
    graph.frameworkFacts
      .filter((fact) => fact.framework === "sql")
      .every((fact) => fact.dialect === "Postgresql"),
  );
  assert.ok(
    graph.frameworkFacts
      .filter((fact) => fact.framework === "sql")
      .every((fact) =>
        ["parsed", "partial_or_unsupported"].includes(fact.dialectParseStatus),
      ),
  );
  assert.equal(graph.summary.sqlTables, 2);
  assert.ok(
    graph.frameworkFacts.some(
      (fact) =>
        fact.framework === "sql" &&
        fact.value === "users" &&
        fact.columns.includes("email"),
    ),
  );
  const invoiceSchema = graph.frameworkFacts.find(
    (fact) => fact.framework === "sql" && fact.value === "invoices",
  );
  assert.deepEqual(invoiceSchema.foreignKeys, [
    {
      fromColumns: ["user_id"],
      toTable: "users",
      toColumns: ["id"],
      line: 3,
      provenance: "file_statement_ast",
    },
  ]);
  const foreignKeyEdge = graph.edges.find(
    (edge) =>
      edge.kind === "REFERENCES" &&
      edge.confidence === "high" &&
      edge.evidence === "sql_foreign_key_references_declaration",
  );
  assert.deepEqual(foreignKeyEdge.foreignKey, {
    fromColumns: ["user_id"],
    toColumns: ["id"],
    line: 3,
  });
  persistCodeGraph(root, graph);
  const impact = impactCodeTarget(root, "users");
  assert.ok(
    impact.directDependents.some(
      (item) => item.path === "migrations/002-invoices.sql",
    ),
  );
  assert.equal(impact.impactCategories.databaseRelationships.length, 1);
  assert.deepEqual(
    impact.impactCategories.databaseRelationships[0].foreignKey,
    { fromColumns: ["user_id"], toColumns: ["id"], line: 3 },
  );
  const onboarding = generateOnboardingReport(root);
  assert.equal(onboarding.architecture.sqlRelationships.length, 1);
  assert.equal(onboarding.architecture.sqlRelationships[0].to.table, "users");
  assert.deepEqual(onboarding.architecture.sqlRelationships[0].foreignKey, {
    fromColumns: ["user_id"],
    toColumns: ["id"],
    line: 3,
  });
  fs.appendFileSync(
    path.join(root, "migrations", "001-users.sql"),
    "\\n-- migration changed\\n",
  );
  assert.equal(loadCodeGraph(root).manifest.stale, true);
});

test("extracts SQL entities across MySQL, SQLite and T-SQL dialect fixtures", () => {
  const cases = [
    {
      name: "mysql",
      provider: "mysql",
      dialect: "MySQL",
      sql: `CREATE TABLE users (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  email VARCHAR(255) NOT NULL UNIQUE
) ENGINE=InnoDB;
CREATE TABLE invoices (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  user_id BIGINT NOT NULL,
  CONSTRAINT fk_invoice_user FOREIGN KEY (user_id) REFERENCES users(id)
) ENGINE=InnoDB;`,
      table: "invoices",
      column: "user_id",
    },
    {
      name: "sqlite",
      provider: "sqlite",
      dialect: "Sqlite",
      sql: `CREATE TABLE users (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  email TEXT NOT NULL UNIQUE
);
CREATE TABLE invoices (
  id INTEGER PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id)
);`,
      table: "invoices",
      column: "user_id",
    },
    {
      name: "postgresql",
      provider: "postgresql",
      dialect: "Postgresql",
      sql: `CREATE TABLE public.users (
  id BIGSERIAL PRIMARY KEY,
  email TEXT NOT NULL UNIQUE
);
CREATE TABLE public.invoices (
  id BIGSERIAL PRIMARY KEY,
  user_id BIGINT NOT NULL,
  CONSTRAINT fk_invoice_user FOREIGN KEY (user_id) REFERENCES public.users(id)
);`,
      table: "invoices",
      column: "user_id",
    },
    {
      name: "sqlserver",
      provider: "sqlserver",
      dialect: "TransactSQL",
      sql: `CREATE TABLE [dbo].[users] (
  [id] BIGINT IDENTITY(1,1) PRIMARY KEY,
  [email] NVARCHAR(255) NOT NULL UNIQUE
);
CREATE TABLE [dbo].[invoices] (
  [id] BIGINT IDENTITY(1,1) PRIMARY KEY,
  [user_id] BIGINT NOT NULL,
  CONSTRAINT [fk_invoice_user] FOREIGN KEY ([user_id]) REFERENCES [dbo].[users]([id])
);`,
      table: "invoices",
      column: "user_id",
    },
    {
      name: "mysql-backtick-qualified-composite",
      provider: "mysql",
      dialect: "MySQL",
      sql: `CREATE TABLE \`sales\`.\`accounts\` (
  \`account_id\` BIGINT NOT NULL,
  \`region_id\` INT NOT NULL,
  PRIMARY KEY (\`account_id\`, \`region_id\`)
);
CREATE TABLE \`sales\`.\`orders\` (
  \`id\` BIGINT PRIMARY KEY,
  \`account_id\` BIGINT NOT NULL,
  \`region_id\` INT NOT NULL,
  CONSTRAINT \`fk_orders_account\` FOREIGN KEY (\`account_id\`, \`region_id\`)
    REFERENCES \`sales\`.\`accounts\` (\`account_id\`, \`region_id\`)
);`,
      table: "orders",
      column: "account_id",
      expectedForeignKeyColumns: ["account_id", "region_id"],
      expectedReferencedColumns: ["account_id", "region_id"],
    },
  ];

  for (const item of cases) {
    const root = fixture();
    fs.mkdirSync(path.join(root, "prisma"), { recursive: true });
    fs.mkdirSync(path.join(root, "migrations"), { recursive: true });
    fs.writeFileSync(
      path.join(root, "prisma", "schema.prisma"),
      `datasource db { provider = "${item.provider}" url = env("DATABASE_URL") }\\n`,
    );
    fs.writeFileSync(path.join(root, "migrations", "001-schema.sql"), item.sql);
    const graph = buildCodeGraph(root);
    const sqlFacts = graph.frameworkFacts.filter(
      (fact) => fact.framework === "sql",
    );
    assert.ok(
      sqlFacts.length >= 2,
      item.name + ": " + JSON.stringify(sqlFacts),
    );
    assert.ok(
      sqlFacts.every((fact) => fact.dialect === item.dialect),
      item.name + ": " + JSON.stringify(sqlFacts),
    );
    assert.ok(
      sqlFacts.every((fact) =>
        ["parsed", "partial_or_unsupported"].includes(fact.dialectParseStatus),
      ),
      item.name + ": " + JSON.stringify(sqlFacts),
    );
    const invoice = sqlFacts.find((fact) => fact.value === item.table);
    assert.ok(invoice, item.name + ": invoice table not extracted");
    assert.ok(
      invoice.columns.includes(item.column),
      item.name + ": invoice FK column not extracted",
    );
    const invoiceForeignKey = invoice.foreignKeys.find((foreignKey) =>
      foreignKey.fromColumns.includes(item.column),
    );
    assert.ok(
      invoiceForeignKey,
      item.name +
        ": invoice FK relationship not extracted: " +
        JSON.stringify(invoice),
    );
    if (item.expectedForeignKeyColumns)
      assert.deepEqual(invoiceForeignKey.fromColumns, item.expectedForeignKeyColumns);
    if (item.expectedReferencedColumns)
      assert.deepEqual(invoiceForeignKey.toColumns, item.expectedReferencedColumns);
  }
});

test("extracts SQL table-level and ALTER TABLE foreign-key column mappings", () => {
  const root = fixture();
  fs.mkdirSync(path.join(root, "migrations"), { recursive: true });
  fs.writeFileSync(
    path.join(root, "migrations", "001-schema.sql"),
    `CREATE TABLE teams (id INTEGER PRIMARY KEY, code TEXT);
CREATE TABLE users (id INTEGER PRIMARY KEY);
CREATE TABLE members (
  id INTEGER PRIMARY KEY,
  team_code TEXT,
  team_id INTEGER,
  obsolete TEXT,
  legacy_label TEXT, old_label TEXT,
  CONSTRAINT fk_team FOREIGN KEY (team_code, team_id) REFERENCES teams(code, id)
);
ALTER TABLE members ADD COLUMN owner_id INTEGER REFERENCES users(id);
ALTER TABLE members ADD COLUMN display_name TEXT;
ALTER TABLE members DROP COLUMN obsolete;
ALTER TABLE members RENAME COLUMN legacy_label TO label;
ALTER TABLE members CHANGE COLUMN old_label display_label TEXT;
ALTER TABLE members ADD CONSTRAINT fk_members_team FOREIGN KEY (team_code) REFERENCES teams(code);
CREATE INDEX idx_members_team ON members(team_code);
`,
  );
  const graph = buildCodeGraph(root);
  const members = graph.frameworkFacts.find(
    (fact) => fact.framework === "sql" && fact.value === "members",
  );
  assert.deepEqual(members.foreignKeys, [
    {
      fromColumns: ["team_code"],
      toTable: "teams",
      toColumns: ["code"],
      line: 16,
    },
    {
      fromColumns: ["team_code", "team_id"],
      toTable: "teams",
      toColumns: ["code", "id"],
      line: 9,
      provenance: "file_statement_ast",
    },
    { fromColumns: ["owner_id"], toTable: "users", toColumns: ["id"], line: 11 },
  ]);
  assert.deepEqual(members.indexes, [
    {
      name: "idx_members_team",
      columns: ["team_code"],
      unique: false,
      provenance: "file_statement_ast",
    },
  ]);
  assert.equal(members.extractionMode, "ast");
  assert.ok(members.columns.includes("display_name"));
  assert.ok(!members.columns.includes("obsolete"));
  assert.ok(!members.columns.includes("legacy_label"));
  assert.ok(members.columns.includes("label"));
  assert.ok(!members.columns.includes("old_label"));
  assert.ok(members.columns.includes("display_label"));
  const edges = graph.edges.filter(
    (edge) =>
      edge.evidence === "sql_foreign_key_references_declaration" &&
      graph.nodes.find((node) => node.id === edge.from)?.name === "members",
  );
  assert.equal(edges.length, 3);
  assert.ok(
    edges.some(
      (edge) =>
        edge.foreignKey.fromColumns[0] === "team_code" &&
        edge.foreignKey.toColumns[0] === "code",
    ),
  );
  assert.ok(
    edges.some(
      (edge) =>
        edge.foreignKey.fromColumns[0] === "owner_id" &&
        edge.foreignKey.toColumns[0] === "id",
    ),
  );
  assert.ok(
    edges.some(
      (edge) =>
        edge.foreignKey.fromColumns[0] === "team_code" &&
        edge.foreignKey.toColumns[0] === "code",
    ),
  );
});

test("links source files to Ledger REQ/SPEC records and resolves record impact", () => {
  const root = fixture();
  const requirementsDir = path.join(root, "docs", "product", "requirements");
  const specsDir = path.join(root, "docs", "product", "specs");
  fs.mkdirSync(requirementsDir, { recursive: true });
  fs.mkdirSync(specsDir, { recursive: true });
  fs.writeFileSync(
    path.join(requirementsDir, "REQ-0001.md"),
    `---
id: REQ-0001
title: Math behavior
status: approved
files: [src/math.ts]
---
# Math behavior

Specified by SPEC-0001.
`,
  );
  fs.writeFileSync(
    path.join(specsDir, "SPEC-0001.md"),
    `---
id: SPEC-0001
title: Arithmetic specification
---
# Arithmetic specification
`,
  );
  fs.appendFileSync(
    path.join(root, "src", "math.ts"),
    "// implements REQ-0001\\n",
  );
  const graph = buildCodeGraph(root);
  persistCodeGraph(root, graph);
  assert.ok(
    graph.nodes.some(
      (node) => node.kind === "LedgerRecord" && node.recordId === "REQ-0001",
    ),
  );
  assert.ok(graph.edges.some((edge) => edge.kind === "DOCUMENTS"));
  assert.ok(
    graph.edges.some((edge) => edge.kind === "REFERENCES_LEDGER_RECORD"),
  );
  assert.ok(graph.edges.some((edge) => edge.kind === "LINKS_TO"));
  const fileImpact = impactCodeTarget(root, "src/math.ts");
  assert.ok(
    fileImpact.impactCategories.governanceRecords.some(
      (record) => record.id === "REQ-0001",
    ),
  );
  const recordImpact = impactCodeTarget(root, "REQ-0001");
  assert.equal(recordImpact.found, true);
  assert.ok(recordImpact.relatedFiles.includes("src/math.ts"));
  const recordExplanation = explainCodeTarget(root, "REQ-0001");
  assert.equal(recordExplanation.documentation.recordId, "REQ-0001");
  const taskContext = generateCodeContext(root, { task: "Implement REQ-0001" });
  assert.ok(taskContext.ledgerRecordClosure.includes("REQ-0001"));
  assert.ok(taskContext.ledgerRecordClosure.includes("SPEC-0001"));
  assert.ok(taskContext.files.some((file) => file.path === "src/math.ts"));
  assert.ok(taskContext.documents.some((doc) => doc.recordId === "REQ-0001"));
});

test("exports a SonarQube Generic External Issues report without requiring a server", () => {
  const root = fixture();
  fs.writeFileSync(
    path.join(root, "src", "unresolved.ts"),
    'import { missing } from "./not-here";\nexport const result = missing;\n',
  );
  persistCodeGraph(root, buildCodeGraph(root));
  const exported = exportSonarIssues(root);
  assert.equal(exported.path, ".project/knowledge/sonar-external-issues.json");
  assert.ok(exported.issueCount >= 1);
  const report = JSON.parse(
    fs.readFileSync(path.join(root, exported.path), "utf8"),
  );
  assert.ok(
    report.rules.some(
      (rule) =>
        rule.id === "PL_UNRESOLVED_IMPORT" && Array.isArray(rule.impacts),
    ),
  );
  assert.ok(
    report.issues.some(
      (issue) =>
        issue.ruleId === "PL_UNRESOLVED_IMPORT" &&
        issue.primaryLocation.filePath === "src/unresolved.ts",
    ),
  );
  assert.equal("metadata" in report, false);
});

test("synthetic benchmark matrix covers small, medium and large repositories", () => {
  const packageRoot = path.resolve(
    path.dirname(fileURLToPath(import.meta.url)),
    "..",
  );
  const script = path.join(
    packageRoot,
    "scripts",
    "benchmark-intelligence-matrix.mjs",
  );
  const result = spawnSync(process.execPath, [script], {
    cwd: packageRoot,
    encoding: "utf8",
    timeout: 120000,
  });
  assert.equal(result.status, 0, result.stderr);
  const report = JSON.parse(result.stdout);
  assert.equal(typeof report.runtime.node, "string");
  assert.equal(typeof report.runtime.platform, "string");
  assert.equal(typeof report.runtime.arch, "string");
  assert.ok(report.runtime.cpuCount >= 1);
  assert.ok(report.runtime.totalMemoryBytes > 0);
  assert.deepEqual(
    report.profiles.map((profile) => profile.profile),
    ["small", "medium", "large"],
  );
  assert.ok(
    report.profiles.every(
      (profile) =>
        profile.repeats === 3 &&
        profile.correctness === "PASS" &&
        profile.distributions.warmNoChangeSyncMs.samples.length === 3,
    ),
  );
  assert.equal(report.samples.length, 9);
  assert.ok(
    report.samples.every(
      (sample) =>
        sample.correctness === "PASS" &&
        sample.warmParsedFiles === 0 &&
        sample.changedParsedFiles >= 1 &&
        sample.addParsedFiles >= 1,
    ),
  );
  assert.ok(
    report.caveats.some((item) =>
      item.includes("independent synthetic fixtures"),
    ),
  );
});

test("benchmark harness reports full-index and no-change sync metrics", () => {
  const root = fixture();
  const script = path.resolve(
    path.dirname(fileURLToPath(import.meta.url)),
    "../scripts/benchmark-intelligence.mjs",
  );
  const result = spawnSync(process.execPath, [script, root], {
    encoding: "utf8",
    timeout: 30000,
  });
  assert.equal(result.status, 0, result.stderr || result.stdout);
  const report = JSON.parse(result.stdout);
  assert.equal(report.benchmark, "project-ledger-intelligence");
  assert.ok(report.fullIndexMs >= 0);
  assert.ok(report.noChangeSyncMs >= 0);
  assert.equal(report.noChangeSyncParsedFiles, 0);
  assert.ok(report.noChangeSyncReusedFiles >= 1);
  assert.equal(report.semanticAnalysisRebuilt, false);
  assert.equal(report.sameProcessProgramCacheUsed, true);
  assert.ok(report.sameProcessProgramReusedFiles >= 1);
  assert.equal(report.thresholdStatus, "not_configured");
});

test("benchmark thresholds are opt-in, validate configuration, and fail on exceeded budgets", () => {
  const root = fixture();
  const script = path.resolve(
    path.dirname(fileURLToPath(import.meta.url)),
    "../scripts/benchmark-intelligence.mjs",
  );
  const env = {
    ...process.env,
    PROJECT_LEDGER_BENCHMARK_MAX_FULL_INDEX_MS: "1",
  };
  delete env.PROJECT_LEDGER_BENCHMARK_MAX_NO_CHANGE_SYNC_MS;
  delete env.PROJECT_LEDGER_BENCHMARK_MAX_SAME_PROCESS_BUILD_MS;
  const failed = spawnSync(process.execPath, [script, root], {
    encoding: "utf8",
    timeout: 30000,
    env,
  });
  assert.equal(failed.status, 1, failed.stderr || failed.stdout);
  const failedReport = JSON.parse(failed.stdout);
  assert.equal(failedReport.thresholdStatus, "failed");
  assert.ok(failedReport.exceededThresholds.includes("fullIndexMs"));

  env.PROJECT_LEDGER_BENCHMARK_MAX_FULL_INDEX_MS = "not-a-number";
  const invalid = spawnSync(process.execPath, [script, root], {
    encoding: "utf8",
    timeout: 30000,
    env,
  });
  assert.equal(invalid.status, 2, invalid.stderr || invalid.stdout);
  assert.equal(JSON.parse(invalid.stdout).thresholdStatus, "invalid_config");
});

test("local telemetry is disabled by default and opt-in records aggregate-only metrics", () => {
  const root = fixture();
  const prior = process.env.PROJECT_LEDGER_TELEMETRY;
  try {
    delete process.env.PROJECT_LEDGER_TELEMETRY;
    persistCodeGraph(root, buildCodeGraph(root));
    const metricsPath = path.join(
      root,
      ".project",
      "knowledge",
      "metrics.jsonl",
    );
    assert.equal(fs.existsSync(metricsPath), false);
    process.env.PROJECT_LEDGER_TELEMETRY = "1";
    persistCodeGraph(root, buildCodeGraph(root), { operation: "test-index" });
    const metrics = fs
      .readFileSync(metricsPath, "utf8")
      .trim()
      .split("\\n")
      .map((line) => JSON.parse(line));
    assert.equal(metrics.length, 1);
    assert.equal(metrics[0].operation, "test-index");
    assert.ok(metrics[0].durationMs >= 0);
    assert.equal("sourcePaths" in metrics[0], false);
    assert.equal("sourceContent" in metrics[0], false);
  } finally {
    if (prior === undefined) delete process.env.PROJECT_LEDGER_TELEMETRY;
    else process.env.PROJECT_LEDGER_TELEMETRY = prior;
  }
});

test("reuses unchanged TypeScript Program source files across same-process graph builds", () => {
  const root = fixture();
  const first = buildCodeGraph(root);
  assert.equal(first.summary.semanticProgramCacheUsed, false);
  const second = buildCodeGraph(root);
  assert.equal(second.summary.semanticProgramCacheUsed, true);
  assert.ok(second.summary.semanticProgramReusedFiles >= 1);
  assert.equal(second.graphHash, first.graphHash);

  fs.writeFileSync(
    path.join(root, "src", "math.ts"),
    "export function add(a: number, b: number): number { return a + b + 1; }\\n",
  );
  const third = buildCodeGraph(root);
  assert.equal(third.summary.semanticProgramCacheUsed, true);
  assert.ok(third.summary.semanticProgramReusedFiles >= 1);
  assert.ok(third.summary.semanticProgramReusedFiles < third.summary.files);
});

test("sync reparses unresolved importers when a new local module appears", () => {
  const root = fixture();
  fs.writeFileSync(
    path.join(root, "src", "unrelated.ts"),
    "export const untouched = 1;\\n",
  );
  fs.appendFileSync(
    path.join(root, "src", "app.ts"),
    'import { later } from "./later"; export const laterResult = later;\\n',
  );
  persistCodeGraph(root, buildCodeGraph(root));
  const before = loadCodeGraph(root)
    .graph.files.find((file) => file.path === "src/app.ts")
    .imports.find((item) => item.specifier === "./later");
  assert.equal(before.resolved, false);
  fs.writeFileSync(
    path.join(root, "src", "later.ts"),
    "export const later = 42;\\n",
  );
  const result = syncCodeGraph(root);
  assert.ok(result.dependencyReparsedFiles.includes("src/app.ts"));
  assert.equal(result.semanticAnalysisPartiallyReused, true);
  assert.equal(result.semanticFilesAnalyzed, 2);
  assert.equal(result.semanticFilesReused, 2);
  assert.equal(
    result.semanticInvalidationReason,
    "changed_sources_and_transitive_importers",
  );
  const app = loadCodeGraph(root).graph.files.find(
    (file) => file.path === "src/app.ts",
  );
  assert.ok(
    app.imports.some(
      (item) =>
        item.specifier === "./later" &&
        item.resolved &&
        item.target === "src/later.ts",
    ),
  );
  const incrementalGraph = loadCodeGraph(root).graph;
  const fullRebuildGraph = buildCodeGraph(root);
  assert.equal(
    incrementalGraph.graphHash,
    fullRebuildGraph.graphHash,
    "incremental graph must match a clean full rebuild",
  );
});

test("sync re-traverses changed modules and transitive importers while reusing unrelated semantic records", () => {
  const root = fixture();
  fs.writeFileSync(
    path.join(root, "src", "service.ts"),
    'import { total } from "./app"; export const serviceTotal = () => total();\\n',
  );
  fs.writeFileSync(
    path.join(root, "src", "unrelated.ts"),
    "export const untouched = 1;\\n",
  );
  persistCodeGraph(root, buildCodeGraph(root));
  fs.writeFileSync(
    path.join(root, "src", "math.ts"),
    "export function add(a: number, b: number): number { return a + b + 1; }\\n",
  );
  const result = syncCodeGraph(root);
  assert.equal(result.parsedFiles, 1);
  assert.equal(result.semanticAnalysisPartiallyReused, true);
  assert.equal(result.semanticFilesAnalyzed, 3);
  assert.equal(result.semanticFilesReused, 1);
  const incrementalGraph = loadCodeGraph(root).graph;
  const fullRebuildGraph = buildCodeGraph(root);
  assert.equal(
    incrementalGraph.graphHash,
    fullRebuildGraph.graphHash,
    "partial semantic reuse must remain equivalent to a clean full rebuild",
  );
});

test("sync fully re-traverses semantic records when ambient declarations change", () => {
  const root = fixture();
  fs.writeFileSync(
    path.join(root, "src", "globals.d.ts"),
    "declare global { interface Window { featureFlag: boolean } }\\nexport {};\\n",
  );
  persistCodeGraph(root, buildCodeGraph(root));
  fs.appendFileSync(
    path.join(root, "src", "globals.d.ts"),
    "declare global { interface Window { secondFlag: boolean } }\\n",
  );
  const result = syncCodeGraph(root);
  assert.equal(result.semanticAnalysisPartiallyReused, false);
  assert.equal(result.semanticFilesAnalyzed, 3);
  assert.equal(result.semanticFilesReused, 0);
  assert.equal(
    result.semanticInvalidationReason,
    "ambient_declaration_changed",
  );
});

test("sync records file-level changes and retains previous graph snapshot", () => {
  const root = fixture();
  const requirements = path.join(root, "docs", "product", "requirements");
  fs.writeFileSync(
    path.join(root, "src", "legacy.ts"),
    "export const legacy = true;\n",
  );
  fs.appendFileSync(path.join(root, "src", "app.ts"), 'import "./legacy";\n');
  fs.mkdirSync(requirements, { recursive: true });
  fs.writeFileSync(
    path.join(requirements, "REQ-0001.md"),
    "---\nid: REQ-0001\ntitle: App behavior\nfiles: [src/app.ts]\n---\n# REQ-0001\n",
  );
  const baselineGraph = buildCodeGraph(root);
  const legacyImport = baselineGraph.files
    .find((file) => file.path === "src/app.ts")
    .imports.find((item) => item.specifier === "./legacy");
  assert.ok(
    legacyImport,
    JSON.stringify(
      baselineGraph.files.find((file) => file.path === "src/app.ts").imports,
    ),
  );
  assert.equal(legacyImport.target, "src/legacy.ts");
  assert.equal(legacyImport.resolved, true);
  persistCodeGraph(root, baselineGraph);
  fs.writeFileSync(
    path.join(root, "src", "new.ts"),
    'import { add } from "./math"; export const fresh = add(1, 2);\n',
  );
  fs.appendFileSync(
    path.join(root, "src", "math.ts"),
    "export const subtract = 1;\n",
  );
  fs.appendFileSync(
    path.join(root, "docs", "architecture", "math-domain.md"),
    "\n## Subtraction\n",
  );
  fs.unlinkSync(path.join(root, "src", "legacy.ts"));
  const tsconfigPath = path.join(root, "tsconfig.json");
  const tsconfig = JSON.parse(fs.readFileSync(tsconfigPath, "utf8"));
  tsconfig.compilerOptions.strict = true;
  fs.writeFileSync(tsconfigPath, JSON.stringify(tsconfig));
  const result = syncCodeGraph(root);
  assert.deepEqual(result.added, ["src/new.ts"]);
  assert.deepEqual(result.removed, ["src/legacy.ts"]);
  assert.deepEqual(result.changed, ["src/math.ts"]);
  assert.deepEqual(result.metadataChanged, ["tsconfig.json"]);
  assert.deepEqual(result.documentationChanged, [
    "docs/architecture/math-domain.md",
  ]);
  assert.equal(result.previousGraphAvailable, true);
  assert.equal(result.parsedFiles, 3);
  assert.equal(result.reusedFiles, 0);
  assert.ok(result.dependencyReparsedFiles.includes("src/app.ts"));
  assert.equal(result.incrementalParse, true);
  assert.equal(result.parserFullRebuild, false);
  assert.equal(result.semanticAnalysisRebuilt, true);
  const syncedGraph = loadCodeGraph(root).graph;
  assert.equal(
    new Set(syncedGraph.edges.map((edge) => edge.id)).size,
    syncedGraph.edges.length,
  );
  assert.ok(syncedGraph.edges.some((edge) => edge.kind === "DOCUMENTS"));
  const comparison = compareCodeGraphs(root);
  assert.equal(comparison.comparable, true);
  assert.equal(comparison.stale, false);
  const changeReview = reviewCodeChanges(root);
  assert.ok(
    changeReview.removedPathImpacts.some(
      (item) =>
        item.target === "src/legacy.ts" &&
        item.directDependents.some(
          (dependent) => dependent.path === "src/app.ts",
        ),
    ),
  );
  assert.ok(comparison.added.includes("src/new.ts"));
  assert.deepEqual(comparison.metadataChanged, ["tsconfig.json"]);
  assert.deepEqual(comparison.documentationChanged, [
    "docs/architecture/math-domain.md",
  ]);
  assert.ok(comparison.graphChanges.addedNodes.length > 0);
  assert.ok(comparison.graphChanges.addedEdges.length > 0);
  const review = reviewCodeChanges(root);
  const scopedReview = reviewCodeChanges(root, {
    approvedScope: ["src/math.ts"],
  });
  assert.equal(scopedReview.scopeReview.evaluated, true);
  assert.equal(
    scopedReview.scopeReview.assessment,
    "scope_expansion_review_recommended",
  );
  assert.ok(
    scopedReview.scopeReview.changedPathsOutsideScope.includes("src/new.ts"),
  );
  assert.ok(
    scopedReview.scopeReview.changedPathsOutsideScope.includes(
      "docs/architecture/math-domain.md",
    ),
  );
  assert.ok(
    scopedReview.scopeReview.changedPathsOutsideScope.includes("tsconfig.json"),
  );
  assert.ok(
    scopedReview.scopeReview.impactedPathsOutsideScope.includes("src/app.ts"),
  );
  const directoryScopedReview = reviewCodeChanges(root, {
    approvedScope: ["src/**"],
  });
  assert.equal(
    directoryScopedReview.scopeReview.changedPathsOutsideScope.includes(
      "src/new.ts",
    ),
    false,
  );
  assert.ok(
    directoryScopedReview.scopeReview.changedPathsOutsideScope.includes(
      "docs/architecture/math-domain.md",
    ),
  );
  assert.ok(
    directoryScopedReview.scopeReview.impactedPathsOutsideScope.includes(
      "src/app.ts",
    ) === false,
  );
  assert.ok(
    scopedReview.recommendations.some((item) =>
      item.includes("update TASK scope"),
    ),
  );
  assert.ok(review.graphChangeCount > 0);
  assert.equal(review.reviewRequired, true);
  assert.ok(review.governance.includes("does not approve"));
});

test("impact-code CLI exposes traversal bounds and rejects invalid limits", () => {
  const root = fixture();
  fs.writeFileSync(
    path.join(root, "src", "b.ts"),
    'import { add } from "./math.js"; export const b = () => add(1, 2);\\n',
  );
  fs.writeFileSync(
    path.join(root, "src", "c.ts"),
    'import { b } from "./b.js"; export const c = () => b();\\n',
  );
  persistCodeGraph(root, buildCodeGraph(root));
  const cli = fileURLToPath(
    new URL("../bin/project-ledger.js", import.meta.url),
  );
  const bounded = spawnSync(
    process.execPath,
    [cli, "impact-code", "src/math.ts", "--max-nodes", "1", "--json"],
    { cwd: root, encoding: "utf8" },
  );
  assert.equal(bounded.status, 0, bounded.stderr);
  const report = JSON.parse(bounded.stdout);
  assert.equal(report.traversal.maxNodes, 1);
  assert.equal(report.traversal.truncated, true);
  const invalid = spawnSync(
    process.execPath,
    [cli, "impact-code", "src/math.ts", "--max-depth", "99", "--json"],
    { cwd: root, encoding: "utf8" },
  );
  assert.equal(invalid.status, 1);
  assert.match(invalid.stderr, /--max-depth must be an integer/);
});

test("impact traversal enforces node and depth budgets and pins its source snapshot", () => {
  const root = fixture();
  fs.writeFileSync(
    path.join(root, "src", "b.ts"),
    'import { add } from "./math.js"; export const b = () => add(1, 2);\n',
  );
  fs.writeFileSync(
    path.join(root, "src", "c.ts"),
    'import { b } from "./b.js"; export const c = () => b();\n',
  );
  fs.writeFileSync(
    path.join(root, "src", "d.ts"),
    'import { c } from "./c.js"; export const d = () => c();\n',
  );
  persistCodeGraph(root, buildCodeGraph(root));

  const bounded = impactCodeTarget(root, "src/math.ts", { maxNodes: 1 });
  assert.equal(bounded.totalAffected, 1);
  assert.equal(bounded.traversal.maxNodes, 1);
  assert.equal(bounded.traversal.truncated, true);
  assert.ok(
    bounded.knowledgeGaps.some((gap) => gap.includes("maxNodes limit")),
  );
  assert.equal(bounded.snapshot.graphHash, bounded.graphHash);
  assert.ok(bounded.snapshot.indexedAt);
  assert.equal(
    bounded.snapshot.revision,
    loadCodeGraph(root).graph.repository.revision,
  );

  const shallow = impactCodeTarget(root, "src/math.ts", { maxDepth: 1 });
  assert.equal(shallow.totalAffected, 2);
  assert.equal(shallow.traversal.truncated, false);
  assert.equal(shallow.traversal.maxDepth, 1);
});

import {
  detectGraphCommunities,
  analyzeGraphMetrics,
  findGraphImportCycles,
  findGraphPath,
  explainGraphNode,
  queryCodeGraph,
  findCrossCommunityConnections,
  diffCodeGraphs,
  exportGraphMermaid,
} from "../src/lib/graph-analysis.mjs";

test("native graph analysis clusters related modules and exposes deterministic graph intelligence", () => {
  const graph = {
    nodes: [
      { id: "a", kind: "File", path: "src/a.js", name: "alpha" },
      { id: "b", kind: "File", path: "src/b.js", name: "beta" },
      { id: "c", kind: "File", path: "src/c.js", name: "gamma" },
      { id: "d", kind: "File", path: "src/d.js", name: "delta" },
      { id: "e", kind: "File", path: "src/e.js", name: "epsilon" },
    ],
    edges: [
      {
        id: "ab",
        from: "a",
        to: "b",
        kind: "IMPORTS",
        confidence: "high",
        evidence: "import",
        weight: 3,
      },
      {
        id: "ba",
        from: "b",
        to: "a",
        kind: "IMPORTS",
        confidence: "high",
        evidence: "import",
        weight: 3,
      },
      {
        id: "cd",
        from: "c",
        to: "d",
        kind: "IMPORTS",
        confidence: "high",
        evidence: "import",
        weight: 3,
      },
      {
        id: "dc",
        from: "d",
        to: "c",
        kind: "IMPORTS",
        confidence: "high",
        evidence: "import",
        weight: 3,
      },
      {
        id: "bc",
        from: "b",
        to: "c",
        kind: "REFERENCES",
        confidence: "low",
        evidence: "weak",
        weight: 0.05,
      },
      {
        id: "de",
        from: "d",
        to: "e",
        kind: "CALLS",
        confidence: "high",
        evidence: "call",
        weight: 1,
      },
    ],
  };
  const first = detectGraphCommunities(graph);
  assert.deepEqual(first, detectGraphCommunities(graph));
  assert.equal(first.deterministic, true);
  assert.equal(Object.keys(first.assignments).length, 5);
  assert.equal(
    first.communities.flatMap((community) => community.nodes).length,
    5,
  );
  assert.equal(first.assignments.a, first.assignments.b);
  assert.ok(findCrossCommunityConnections(graph, first).total >= 1);
  assert.equal(first.assignments.c, first.assignments.d);
  assert.notEqual(first.assignments.a, first.assignments.c);
  const metrics = analyzeGraphMetrics(graph);
  assert.equal(metrics.metrics.length, 5);
  assert.ok(metrics.hubs[0].degree >= metrics.hubs.at(-1).degree);
  assert.ok(
    findGraphImportCycles(graph).some(
      (cycle) => cycle.nodes.includes("a") && cycle.nodes.includes("b"),
    ),
  );
  assert.deepEqual(findGraphPath(graph, "a", "e").path, [
    "a",
    "b",
    "c",
    "d",
    "e",
  ]);
  assert.equal(explainGraphNode(graph, "alpha").found, true);
  const ambiguousGraph = {
    ...graph,
    nodes: [...graph.nodes, { id: "f", name: "alpha" }],
  };
  assert.equal(explainGraphNode(ambiguousGraph, "alpha").ambiguous, true);
  assert.equal(findGraphPath(graph, "alpha", "epsilon").found, true);
  assert.equal(
    findGraphPath(ambiguousGraph, "alpha", "epsilon").ambiguous,
    true,
  );
  assert.equal(queryCodeGraph(graph, "gamma").nodes[0].id, "c");
  assert.equal(queryCodeGraph(graph, "src", { limit: 1 }).truncated, true);
  assert.match(exportGraphMermaid(graph), /flowchart LR/);
  const changed = diffCodeGraphs(graph, {
    ...graph,
    nodes: [...graph.nodes, { id: "f", name: "zeta" }],
  });
  assert.deepEqual(
    changed.addedNodes.map((node) => node.id),
    ["f"],
  );
});

test("ingests OpenAPI 3 JSON paths, parameters, request/response schemas and redacts secret properties", () => {
  const root = fixture();
  fs.writeFileSync(
    path.join(root, "openapi.json"),
    JSON.stringify({
      openapi: "3.1.0",
      info: { title: "Accounts API", version: "1.0.0" },
      paths: {
        "/external": {
          get: {
            responses: {
              200: {
                description: "External schema",
                content: {
                  "application/json": {
                    schema: {
                      $ref: "./schemas/account.json#/components/schemas/ExternalAccount",
                    },
                  },
                },
              },
            },
          },
        },
        "/accounts/{accountId}": {
          get: {
            operationId: "getAccount",
            parameters: [
              {
                name: "accountId",
                in: "path",
                required: true,
                schema: { type: "string", format: "uuid" },
              },
            ],
            responses: {
              200: {
                description: "Account",
                content: {
                  "application/json": {
                    schema: { $ref: "#/components/schemas/Account" },
                  },
                },
              },
            },
          },
          post: {
            summary: "Create account",
            requestBody: {
              content: {
                "application/json": {
                  schema: { $ref: "#/components/schemas/CreateAccount" },
                },
              },
            },
            responses: {
              201: {
                description: "Created",
                content: {
                  "application/json": {
                    schema: { $ref: "#/components/schemas/Account" },
                  },
                },
              },
            },
          },
        },
      },
      components: {
        schemas: {
          Account: {
            type: "object",
            required: ["id"],
            $defs: {
              internalCode: { type: "string", pattern: "^safe$" },
              payload: {
                $dynamicAnchor: "payload",
                type: "object",
                properties: { code: { type: "string", minLength: 2 } },
              },
            },
            properties: {
              id: { type: "string", minLength: 8, maxLength: 64 },
              email: { type: "string", format: "email", maxLength: 254 },
              retryCount: { type: "integer", minimum: 0, maximum: 8 },
              status: { const: "active" },
              acceptsAnything: true,
              rejectsAnything: false,
              conditionalLabel: {
                type: "string",
                if: { minLength: 1 },
                then: { maxLength: 10 },
                else: { maxLength: 0 },
                not: false,
              },
              contentDisabled: { type: "string", contentSchema: false },
              dynamicPayload: { $dynamicRef: "#payload" },
              metadata: {
                type: "object",
                patternProperties: { "^x-": { type: "string" } },
                dependentRequired: { email: ["status"] },
                propertyNames: { pattern: "^[a-z]+$" },
                contentEncoding: "base64",
                contentMediaType: "application/json",
                contentSchema: {
                  type: "object",
                  required: ["id"],
                  properties: { id: { type: "string", minLength: 4 } },
                },
                if: { required: ["email"] },
                then: { properties: { status: { const: "active" } } },
              },
              tags: {
                type: "array",
                prefixItems: [{ type: "string" }, { type: "integer" }],
                contains: { type: "string", minLength: 2 },
                minContains: 1,
                maxContains: 3,
              },
              passwordHash: { type: "string" },
            },
            additionalProperties: false,
          },
          CreateAccount: {
            type: "object",
            required: ["email"],
            properties: {
              email: { type: "string" },
              apiToken: { type: "string" },
            },
          },
        },
      },
    }),
  );
  fs.mkdirSync(path.join(root, "schemas"), { recursive: true });
  fs.writeFileSync(
    path.join(root, "schemas", "account.json"),
    JSON.stringify({
      components: {
        schemas: {
          ExternalAccount: {
            type: "object",
            properties: {
              displayName: { type: "string" },
              accessToken: { type: "string" },
            },
          },
        },
      },
    }),
  );
  const graph = buildCodeGraph(root);
  assert.ok(
    graph.frameworkFacts.some(
      (fact) =>
        fact.framework === "openapi" &&
        fact.method === "GET" &&
        fact.value === "/accounts/{accountId}" &&
        fact.operationId === "getAccount",
    ),
  );
  const externalRoute = graph.frameworkFacts.find(
    (fact) => fact.framework === "openapi" && fact.value === "/external",
  );
  assert.equal(externalRoute.schemaDialect, "2020-12-openapi-subset");
  assert.equal(externalRoute.schemaDialectSupport.fullyCompliant, false);
  assert.equal(externalRoute.responseSchema.resolved, true);
  assert.equal(externalRoute.responseSchema.targetFile, "schemas/account.json");
  assert.equal(
    externalRoute.responseSchema.schema.properties[0].name,
    "displayName",
  );
  assert.ok(!JSON.stringify(externalRoute).includes("accessToken"));
  const post = graph.frameworkFacts.find(
    (fact) => fact.framework === "openapi" && fact.method === "POST",
  );
  assert.equal(post.requestSchema.name, "CreateAccount");
  assert.equal(post.responseSchema.name, "Account");
  assert.equal(
    graph.frameworkFacts.find(
      (fact) =>
        fact.framework === "openapi" &&
        fact.method === "GET" &&
        fact.value === "/accounts/{accountId}",
    ).parameterTypes.length,
    1,
  );
  const account = graph.contractTypes.find(
    (item) => item.framework === "openapi" && item.name === "Account",
  );
  const emailProperty = account.schema.properties.find(
    (property) => property.name === "email",
  );
  const retryProperty = account.schema.properties.find(
    (property) => property.name === "retryCount",
  );
  assert.equal(emailProperty.type.format, "email");
  assert.equal(emailProperty.type.maxLength, 254);
  assert.equal(retryProperty.type.minimum, 0);
  assert.equal(retryProperty.type.maximum, 8);
  assert.equal(account.schema.additionalProperties, false);
  const statusProperty = account.schema.properties.find(
    (property) => property.name === "status",
  );
  assert.equal(statusProperty.type.kind, "const");
  assert.equal(statusProperty.type.value, "active");
  const acceptsAnything = account.schema.properties.find(
    (property) => property.name === "acceptsAnything",
  );
  const rejectsAnything = account.schema.properties.find(
    (property) => property.name === "rejectsAnything",
  );
  assert.deepEqual(acceptsAnything.type, { kind: "boolean_schema", value: true });
  assert.deepEqual(rejectsAnything.type, { kind: "boolean_schema", value: false });
  const conditionalLabel = account.schema.properties.find(
    (property) => property.name === "conditionalLabel",
  );
  assert.equal(conditionalLabel.type.kind, "string");
  assert.equal(conditionalLabel.type.if.minLength, 1);
  assert.equal(conditionalLabel.type.then.maxLength, 10);
  assert.equal(conditionalLabel.type.else.maxLength, 0);
  assert.deepEqual(conditionalLabel.type.not, { kind: "boolean_schema", value: false });
  const contentDisabled = account.schema.properties.find(
    (property) => property.name === "contentDisabled",
  );
  assert.deepEqual(contentDisabled.type.contentSchema, {
    kind: "boolean_schema",
    value: false,
  });
  assert.equal(account.schema.defs.internalCode.kind, "string");
  assert.equal(account.schema.defs.internalCode.pattern, "^safe$");
  const dynamicPayload = account.schema.properties.find(
    (property) => property.name === "dynamicPayload",
  );
  assert.equal(dynamicPayload.type.kind, "reference");
  assert.equal(dynamicPayload.type.referenceType, "$dynamicRef");
  assert.equal(dynamicPayload.type.resolved, true);
  assert.equal(
    dynamicPayload.type.resolution,
    "unique_document_dynamic_anchor",
  );
  assert.equal(dynamicPayload.type.schema.kind, "object");
  assert.equal(
    dynamicPayload.type.schema.properties[0].type.minLength,
    2,
  );
  const metadataProperty = account.schema.properties.find(
    (property) => property.name === "metadata",
  );
  assert.equal(metadataProperty.type.patternProperties[0].pattern, "^x-");
  assert.deepEqual(metadataProperty.type.dependentRequired.email, ["status"]);
  assert.equal(metadataProperty.type.propertyNames.pattern, "^[a-z]+$");
  assert.equal(metadataProperty.type.contentEncoding, "base64");
  assert.equal(metadataProperty.type.contentMediaType, "application/json");
  assert.equal(metadataProperty.type.contentSchema.kind, "object");
  assert.deepEqual(metadataProperty.type.contentSchema.required, ["id"]);
  assert.equal(
    metadataProperty.type.contentSchema.properties[0].type.minLength,
    4,
  );
  assert.ok(metadataProperty.type.if);
  assert.ok(metadataProperty.type.then);
  const tagsProperty = account.schema.properties.find(
    (property) => property.name === "tags",
  );
  assert.equal(tagsProperty.type.prefixItems.length, 2);
  assert.equal(tagsProperty.type.contains.kind, "string");
  assert.equal(tagsProperty.type.minContains, 1);
  assert.equal(tagsProperty.type.maxContains, 3);
  assert.ok(
    account.schema.properties.some((property) => property.name === "email"),
  );
  assert.ok(!JSON.stringify(graph.contractTypes).includes("passwordHash"));
  assert.ok(!JSON.stringify(graph.contractTypes).includes("apiToken"));
  assert.ok(
    graph.nodes.some(
      (node) => node.kind === "API" && node.file === "openapi.json",
    ),
  );
  assert.equal(
    validateCodeGraph(graph).valid,
    true,
    JSON.stringify(validateCodeGraph(graph)),
  );
  persistCodeGraph(root, graph);
  assert.equal(loadCodeGraph(root).graph.graphHash, graph.graphHash);
  fs.writeFileSync(
    path.join(root, "ambiguous-dynamic-anchor.json"),
    JSON.stringify({
      openapi: "3.1.0",
      info: { title: "Ambiguous anchors", version: "1.0.0" },
      paths: {
        "/ambiguous": {
          get: {
            responses: {
              200: {
                description: "Ambiguous",
                content: {
                  "application/json": { schema: { $dynamicRef: "#node" } },
                },
              },
            },
          },
        },
      },
      components: {
        schemas: {
          First: { $dynamicAnchor: "node", type: "string" },
          Second: { $dynamicAnchor: "node", type: "integer" },
        },
      },
    }),
  );
  const ambiguousGraph = buildCodeGraph(root);
  const ambiguousRoute = ambiguousGraph.frameworkFacts.find(
    (fact) => fact.framework === "openapi" && fact.value === "/ambiguous",
  );
  assert.equal(ambiguousRoute.responseSchema.resolved, false);
  assert.equal(
    ambiguousRoute.responseSchema.reason,
    "ambiguous_dynamic_anchor",
  );
  fs.writeFileSync(
    path.join(root, "dynamic-edge-cases.json"),
    JSON.stringify({
      openapi: "3.1.0",
      info: { title: "Dynamic reference edge cases", version: "1.0.0" },
      paths: {
        "/missing": {
          get: {
            responses: {
              200: {
                description: "Missing anchor",
                content: { "application/json": { schema: { $dynamicRef: "#missing" } } },
              },
            },
          },
        },
        "/cycle": {
          get: {
            responses: {
              200: {
                description: "Recursive anchor",
                content: { "application/json": { schema: { $dynamicRef: "#node" } } },
              },
            },
          },
        },
      },
      components: {
        schemas: {
          Node: {
            $dynamicAnchor: "node",
            type: "object",
            properties: { next: { $dynamicRef: "#node" } },
          },
        },
      },
    }),
  );
  const dynamicEdgeGraph = buildCodeGraph(root);
  const missingDynamicRoute = dynamicEdgeGraph.frameworkFacts.find(
    (fact) => fact.framework === "openapi" && fact.value === "/missing",
  );
  assert.equal(missingDynamicRoute.responseSchema.resolved, false);
  assert.equal(missingDynamicRoute.responseSchema.reason, "dynamic_anchor_not_found");
  const cycleDynamicRoute = dynamicEdgeGraph.frameworkFacts.find(
    (fact) => fact.framework === "openapi" && fact.value === "/cycle",
  );
  assert.equal(cycleDynamicRoute.responseSchema.resolved, true);
  assert.equal(
    cycleDynamicRoute.responseSchema.schema.properties[0].type.resolved,
    false,
  );
  assert.equal(
    cycleDynamicRoute.responseSchema.schema.properties[0].type.reason,
    "dynamic_anchor_cycle",
  );
  fs.writeFileSync(
    path.join(root, "swagger.json"),
    JSON.stringify({
      swagger: "2.0",
      info: { title: "Legacy API", version: "1.0.0" },
      paths: {
        "/legacy": {
          post: {
            parameters: [
              {
                name: "payload",
                in: "body",
                required: true,
                schema: { $ref: "#/definitions/LegacyInput" },
              },
            ],
            responses: {
              200: {
                description: "OK",
                schema: { $ref: "#/definitions/LegacyOutput" },
              },
            },
          },
        },
      },
      definitions: {
        LegacyInput: {
          type: "object",
          properties: { label: { type: "string" } },
        },
        LegacyOutput: {
          type: "object",
          properties: { id: { type: "integer" } },
        },
      },
    }),
  );
  const swaggerGraph = buildCodeGraph(root);
  const legacyRoute = swaggerGraph.frameworkFacts.find(
    (fact) => fact.framework === "openapi" && fact.value === "/legacy",
  );
  assert.equal(legacyRoute.requestSchema.name, "LegacyInput");
  assert.equal(legacyRoute.responseSchema.name, "LegacyOutput");
  assert.equal(legacyRoute.schemaDialect, "draft-04-swagger-subset");
  assert.equal(legacyRoute.schemaDialectSupport.fullyCompliant, false);

  fs.writeFileSync(
    path.join(root, "custom-schema.json"),
    JSON.stringify({
      openapi: "3.1.0",
      jsonSchemaDialect: "https://schemas.example.invalid/custom",
      info: { title: "Custom dialect", version: "1.0.0" },
      components: { schemas: { Item: { type: "object" } } },
    }),
  );
  const customDialectGraph = buildCodeGraph(root);
  const customType = customDialectGraph.contractTypes.find(
    (item) => item.name === "Item",
  );
  assert.equal(customType.schemaDialect, "custom_or_unknown");
  assert.equal(customType.schemaDialectSupport.unsupportedDialect, true);
  assert.equal(customType.schemaDialectSupport.fullyCompliant, false);

  fs.writeFileSync(
    path.join(root, "draft4-bounds.json"),
    JSON.stringify({
      swagger: "2.0",
      info: { title: "Draft 4 bounds", version: "1.0.0" },
      paths: {},
      definitions: {
        Price: {
          type: "number",
          minimum: 10,
          exclusiveMinimum: true,
          maximum: 50,
          exclusiveMaximum: false,
        },
      },
    }),
  );
  fs.writeFileSync(
    path.join(root, "modern-bounds.json"),
    JSON.stringify({
      openapi: "3.1.0",
      info: { title: "Modern bounds", version: "1.0.0" },
      components: {
        schemas: {
          Price: {
            type: "number",
            minimum: 10,
            exclusiveMinimum: 12,
            maximum: 50,
            exclusiveMaximum: 48,
          },
        },
      },
    }),
  );
  const boundsGraph = buildCodeGraph(root);
  const draft4Price = boundsGraph.contractTypes.find(
    (item) => item.name === "Price" && item.file.endsWith("draft4-bounds.json"),
  );
  const modernPrice = boundsGraph.contractTypes.find(
    (item) => item.name === "Price" && item.file.endsWith("modern-bounds.json"),
  );
  assert.deepEqual(draft4Price.schema.numericBounds, {
    minimum: { value: 10, exclusive: true },
    maximum: { value: 50, exclusive: false },
  });
  assert.deepEqual(modernPrice.schema.numericBounds, {
    minimum: { value: 12, exclusive: true },
    maximum: { value: 48, exclusive: true },
  });

  fs.writeFileSync(
    path.join(root, "openapi.yaml"),
    [
      "openapi: 3.1.0",
      "info:",
      "  title: YAML API",
      "  version: '1.0.0'",
      "paths:",
      "  /yaml-account:",
      "    get:",
      "      operationId: getYamlAccount",
      "      responses:",
      "        '200':",
      "          description: OK",
      "          content:",
      "            application/json:",
      "              schema:",
      "                $ref: '#/components/schemas/YamlAccount'",
      "components:",
      "  schemas:",
      "    YamlAccount:",
      "      type: object",
      "      required: [id]",
      "      properties:",
      "        id:",
      "          type: string",
      "        password:",
      "          type: string",
      "",
    ].join("\n"),
  );
  const yamlGraph = buildCodeGraph(root);
  const yamlRoute = yamlGraph.frameworkFacts.find(
    (fact) => fact.framework === "openapi" && fact.value === "/yaml-account",
  );
  assert.equal(yamlRoute.method, "GET");
  assert.equal(yamlRoute.operationId, "getYamlAccount");
  assert.equal(yamlRoute.responseSchema.resolved, true);
  assert.equal(
    yamlGraph.files.find((file) => file.path === "openapi.yaml").language,
    "yaml",
  );
  const yamlContract = yamlGraph.contractTypes.find(
    (item) => item.framework === "openapi" && item.name === "YamlAccount",
  );
  assert.ok(
    yamlContract.schema.properties.some((property) => property.name === "id"),
  );
  assert.ok(!JSON.stringify(yamlGraph.contractTypes).includes("password"));
  fs.writeFileSync(
    path.join(root, "src", "zod-contract.ts"),
    `declare const z: any;
export const UserContract = z.object({
  id: z.string().uuid(),
  email: z.string().email(),
  nickname: z.string().optional(),
  active: z.boolean(),
  password: z.string(),
}).strict().partial().extend({ enabled: z.coerce.boolean() });
export const UserRecord = z.record(z.string(), z.number());
export const UserChoice = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("email"), address: z.string() }),
  z.object({ kind: z.literal("phone"), number: z.string() }),
]);
export const UserIntersection = z.intersection(
  z.object({ id: z.string() }),
  z.object({ active: z.boolean() }),
);
enum AccountStatus { Active = "active", Disabled = "disabled" }
export const AccountStatusContract = z.nativeEnum(AccountStatus);
export const LazyContract = z.lazy(() => UserContract);
`,
  );
  const zodGraph = buildCodeGraph(root);
  const userContract = zodGraph.contractTypes.find(
    (item) => item.framework === "zod" && item.name === "UserContract",
  );
  assert.ok(userContract);
  assert.equal(userContract.validation.framework, "zod");
  assert.ok(
    userContract.schema.properties.some(
      (property) => property.name === "email",
    ),
  );
  assert.ok(
    userContract.schema.properties.find(
      (property) => property.name === "nickname",
    ).schema.optional,
  );
  assert.ok(!JSON.stringify(userContract).includes("password"));
  assert.equal(userContract.schema.unknownKeys, "strict");
  assert.equal(
    userContract.schema.properties.find((property) => property.name === "id")
      .optional,
    true,
  );
  assert.equal(
    userContract.schema.properties.find(
      (property) => property.name === "enabled",
    ).schema.coerced,
    true,
  );
  const userRecord = zodGraph.contractTypes.find(
    (item) => item.name === "UserRecord",
  );
  assert.equal(userRecord.schema.kind, "record");
  assert.equal(userRecord.schema.key.kind, "string");
  assert.equal(userRecord.schema.element.kind, "number");
  const userChoice = zodGraph.contractTypes.find(
    (item) => item.name === "UserChoice",
  );
  assert.equal(userChoice.schema.kind, "discriminated_union");
  assert.equal(userChoice.schema.discriminator, "kind");
  assert.equal(userChoice.schema.variants.length, 2);
  const intersection = zodGraph.contractTypes.find(
    (item) => item.name === "UserIntersection",
  );
  assert.equal(intersection.schema.kind, "intersection");
  assert.equal(intersection.schema.variants.length, 2);
  const nativeEnum = zodGraph.contractTypes.find(
    (item) => item.name === "AccountStatusContract",
  );
  assert.deepEqual(nativeEnum.schema.values, ["active", "disabled"]);
  const lazy = zodGraph.contractTypes.find(
    (item) => item.name === "LazyContract",
  );
  assert.equal(lazy.schema.deferred, true);
  assert.equal(lazy.schema.resolved, false);
});

test("graph CLI exposes native analysis and directed dependency paths", () => {
  const root = fixture();
  const graph = buildCodeGraph(root);
  persistCodeGraph(root, graph);
  const cli = path.resolve(
    path.dirname(fileURLToPath(import.meta.url)),
    "../bin/project-ledger.js",
  );
  const analyze = spawnSync(
    process.execPath,
    [cli, "graph", "analyze", "--json"],
    { cwd: root, encoding: "utf8" },
  );
  assert.equal(analyze.status, 0, analyze.stderr);
  const report = JSON.parse(analyze.stdout);
  assert.equal(report.graphHash, graph.graphHash);
  assert.ok(Array.isArray(report.communities.communities));
  assert.ok(Array.isArray(report.metrics.hubs));
  const from = graph.files.find((file) => file.path === "src/app.ts").id;
  const to = graph.files.find((file) => file.path === "src/math.ts").id;
  const route = spawnSync(
    process.execPath,
    [cli, "graph", "path", from, to, "--json"],
    { cwd: root, encoding: "utf8" },
  );
  assert.equal(route.status, 0, route.stderr);
  assert.equal(JSON.parse(route.stdout).found, true);
});

test("extracts Python, Go and Java declarations, imports and uniquely-resolved calls with Tree-sitter", () => {
  const root = mkTemp("ledger-multilang-");
  fs.mkdirSync(path.join(root, "src"), { recursive: true });
  fs.mkdirSync(path.join(root, "internal", "greeter"), { recursive: true });
  fs.mkdirSync(path.join(root, "com", "acme", "util"), { recursive: true });
  fs.writeFileSync(
    path.join(root, "go.mod"),
    `module example.com/ledger

go 1.23
`,
  );
  fs.writeFileSync(
    path.join(root, "src", "utils.py"),
    `def greet():
    return 'hello'
`,
  );
  fs.writeFileSync(
    path.join(root, "src", "app.py"),
    `from .utils import greet

def main():
    return greet()
`,
  );
  fs.writeFileSync(
    path.join(root, "internal", "greeter", "greet.go"),
    `package greeter

func Greet() string { return "hello" }
`,
  );
  fs.writeFileSync(
    path.join(root, "main.go"),
    `package main

import "example.com/ledger/internal/greeter"

func main() { greeter.Greet() }
`,
  );
  fs.writeFileSync(
    path.join(root, "com", "acme", "util", "Helper.java"),
    `package com.acme.util;
public class Helper { public void run() {} }
`,
  );
  fs.writeFileSync(
    path.join(root, "Main.java"),
    `import com.acme.util.Helper;
public class Main { public void main() { new Helper().run(); } }
`,
  );

  const graph = buildCodeGraph(root);
  const byPath = new Map(graph.files.map((file) => [file.path, file]));
  const python = byPath.get("src/app.py");
  const go = byPath.get("main.go");
  const java = byPath.get("Main.java");
  assert.equal(python.language, "python");
  assert.equal(go.language, "go");
  assert.equal(java.language, "java");
  assert.equal(
    python.imports.some(
      (item) => item.target === "src/utils.py" && item.resolved,
    ),
    true,
  );
  assert.ok(
    graph.edges.some(
      (edge) =>
        edge.kind === "IMPORTS" &&
        edge.from === go.id &&
        edge.to === byPath.get("internal/greeter/greet.go").id,
    ),
  );
  assert.equal(
    java.imports.some(
      (item) => item.target === "com/acme/util/Helper.java" && item.resolved,
    ),
    true,
  );
  assert.ok(
    graph.symbols.some(
      (symbol) => symbol.name === "greet" && symbol.file === "src/utils.py",
    ),
  );
  assert.ok(
    graph.symbols.some(
      (symbol) =>
        symbol.name === "Greet" && symbol.file === "internal/greeter/greet.go",
    ),
  );
  assert.ok(
    graph.symbols.some(
      (symbol) =>
        symbol.name === "Helper" && symbol.file === "com/acme/util/Helper.java",
    ),
  );
  assert.ok(
    graph.edges.some(
      (edge) =>
        edge.kind === "CALLS" &&
        edge.from ===
          graph.symbols.find(
            (symbol) => symbol.name === "main" && symbol.file === "src/app.py",
          ).id &&
        edge.to === graph.symbols.find((symbol) => symbol.name === "greet").id,
    ),
  );
  assert.ok(
    graph.edges.some(
      (edge) =>
        edge.kind === "CALLS" &&
        edge.from ===
          graph.symbols.find(
            (symbol) => symbol.name === "main" && symbol.file === "main.go",
          ).id &&
        edge.to === graph.symbols.find((symbol) => symbol.name === "Greet").id,
    ),
  );
  assert.ok(
    graph.edges.some(
      (edge) =>
        edge.kind === "CALLS" &&
        edge.to === graph.symbols.find((symbol) => symbol.name === "run").id,
    ),
  );
  assert.equal(
    graph.warnings.some((warning) => warning.code === "READ_FAILED"),
    false,
  );
});
