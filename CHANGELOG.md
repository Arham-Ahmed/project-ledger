# Changelog

All notable changes to **project-ledger** are documented here.

## 1.0.0 — 2026-12-04

- Add `ledger verify-release`: an `npm pack --dry-run --json --ignore-scripts` check verifies required CLI/scaffold/docs artifacts and rejects credential/private-key files without creating a tarball; add `verify-package-install` to pack the actual archive, install it into an isolated temporary prefix with lifecycle scripts disabled, and smoke-test the installed CLI. The install check supports network-enabled mode and an explicit offline-cache mode; temporary artifacts are removed in `finally`.
- Extract directional contract assignability into `src/lib/schema-compatibility.mjs` with dedicated regression tests. Request payloads are checked client-to-server and responses server-to-client; compatibility covers union branches, enum/literal subsets, nullable/required object properties, closed-object/additional-property behavior, numeric inclusive/exclusive bounds, multiples and array constraints. `oneOf`, unsupported applicators and ambiguous constraints remain unknown rather than receiving an unjustified compatibility claim.
- Extend SQL migration regression coverage for `ALTER TABLE ADD COLUMN`, `DROP COLUMN` and `RENAME COLUMN`; make the statement-aware fallback add, remove and rename columns when parser AST extraction omits the operation, including MySQL `CHANGE COLUMN` syntax. Add MySQL backtick-quoted schema-qualified composite foreign-key and PostgreSQL schema-qualified foreign-key fixtures, asserting source and referenced column mappings.
- Preserve JSON Schema boolean schemas (`true`/`false`), apply conditional `if`/`then`/`else`/`not` keywords to primitive schemas as well as objects, and recursively expose nested `$defs`/legacy `definitions` with secret-name filtering; add regression coverage.
- Normalize cross-framework API contract comparisons against structural schema shape, ignoring extractor provenance and dialect metadata while retaining property, requiredness and type mismatches; compare union/intersection members using the same normalized representation.
- Preserve JSON Schema `minContains` and `maxContains` array constraints in the bounded contract snapshot.
- Preserve JSON Schema `contentEncoding`/`contentMediaType` annotations and recursively extract `contentSchema`, including nested required properties and constraints.
- Resolve the same-document base target for `$dynamicRef` when a `$dynamicAnchor` is unique under 2019-09/2020-12 dialects; add explicit regression coverage for missing anchors, recursive cycles and ambiguous anchors. Runtime dynamic-scope overrides, pointer-style/external dynamic refs and `$recursiveRef` remain unresolved rather than being mis-resolved as static `$ref`s.
- Extend SQL fallback extraction to bracket-qualified SQL Server table and foreign-key identifiers; add MySQL, SQLite and T-SQL end-to-end dialect fixtures.
- Interpret JSON Schema exclusive numeric bounds according to Draft 4/OpenAPI 3.0 boolean semantics versus Draft 6/7 and 2019-09/2020-12 numeric semantics, preserving raw keywords and warning on unsupported forms.
- Re-run the full suite (108/108), independent synthetic benchmark matrix (9/9 correctness oracles), release-package dry-run (118 files, 780,350 unpacked bytes), isolated packed-package installation/CLI smoke, read-only current-repository baseline, repository discovery (124/124 files, zero warnings) and dependency audit (zero vulnerabilities).

- Extend impact test-candidate discovery to conventional Python, Go and Java test-file names while retaining static-dependency-only and no-behavioral-proof semantics.
- Resolve bounded repository-local JSON/YAML `$ref` documents and JSON Pointers in OpenAPI/Swagger contracts with file-count, path-boundary, cycle and depth limits. Remote HTTPS `$ref` documents can be explicitly prefetched through an exact-host allowlist, public-DNS pinning, redirect denial, request/size/document budgets and a hash-verified, freshness-bounded local cache; passive indexing remains offline by default. Secret-like schema properties remain excluded.
- Expand advisory review scope matching to exact paths, directory prefixes and `*`/`**` globs; include changed documentation/configuration paths, affected test/contract files and dependents from the retained pre-change graph when files are deleted.
- Record the approved scope, scope assessment and suggested expansion in the `intelligence.reviewed` audit event without changing TASK scope or bypassing approval gates.

- Add Ledger-native deterministic graph analysis inspired by Graphify: Louvain-style community detection, degree/PageRank metrics, import-cycle detection, directed shortest paths, node explanations, evidence-backed keyword subgraph queries, cross-community relationship ranking, graph diffs and Mermaid export; expose through `ledger graph` without a Python sidecar or new runtime dependency.
- Ingest OpenAPI 3.x and Swagger 2.0 JSON/YAML documents as source-linked API route facts and bounded contract snapshots, including parameters, request/response schemas, local JSON/YAML `$ref` resolution, component/definition schemas and secret-property filtering; extend the bounded JSON Schema subset with `const`, `not`, conditional schemas, `dependentRequired`/`dependentSchemas`, `patternProperties`, `propertyNames`, `prefixItems`, `contains`, `unevaluatedItems` and `unevaluatedProperties`, while retaining explicit non-claims about full dialect or runtime contract proof.
- Compare resolved TypeScript API request/response object shapes across matched HTTP client/server routes, with explicit equivalent, mismatched, partial and unknown outcomes and a 5,000-declaration safety cap that reports truncation; retain type-name hints as non-proof evidence.
- Record declared/inferred OpenAPI and JSON Schema dialect metadata (OpenAPI 3.0, OpenAPI 3.1/2020-12 subset, Swagger 2/Draft 4 subset and known Draft 4/6/7/2019-09/2020-12 URIs); custom/unknown dialects are explicitly marked unsupported and no full conformance claim is made.
- Expand production validation to independent small/medium/large repository roots and repeated cold index, no-change sync, changed-file sync, dependency add/remove, impact traversal, graph-size and peak-RSS measurements, each guarded by correctness oracles.
- Extend test impact with static test-source references to API route paths, handlers and contract type names, plus assertion-call counts and explicit non-claims about assertion semantics.
- Add `context-code --max-tokens N` with a conservative UTF-8 byte upper-bound enforcement path; report that this is not an exact model-tokenizer count.
- Preserve SQL foreign-key source/target column mappings in the project graph, including supported inline constraints, table-level constraints, `ALTER TABLE ... ADD COLUMN ... REFERENCES`, and `ALTER TABLE ... ADD CONSTRAINT ... FOREIGN KEY` declarations.
- Detect SQL dialect from explicit configuration, package dependencies, Prisma providers and syntax evidence; retain `node-sql-parser` ASTs for supported CREATE TABLE/ALTER TABLE/CREATE INDEX extraction and preserve statement-aware regex fallback/source-line provenance. Vendor parser runtime dependencies in generated local CLIs; dialect coverage is bounded, not exhaustive.
- Expand bounded static Zod AST extraction for primitive coercion, two-argument records, discriminated unions, intersections, native enums, lazy placeholders and object composition/modifiers (`partial`, `required`, `pick`, `omit`, `extend`, `merge`); mark transform/refine callbacks unevaluated and exclude secret-like schema fields.
- Surface the column mappings in code-impact and developer-onboarding SQL relationship reports.
- Add regression coverage for inline, composite table-level, and ALTER TABLE foreign-key mappings.
- Add source-linked test dependency paths to impact reports, including relationship kinds, source line numbers, evidence, confidence, and an explicit warning that static dependency does not prove assertion coverage.
- Use exact TypeScript AST declaration slices for matched symbols in task context, retaining line-window fallback for other matches and heuristic secret redaction.
- Expand explicit Ledger record references through a bounded bidirectional closure (up to 5,000 IDs), report truncation, and cover long chains/cycles with regression tests.
- Reuse unchanged TypeScript SourceFile AST objects across repeated builds in the same process using a bounded four-root Program cache guarded by TypeScript version and compiler options; benchmark output now reports cache reuse.
- Recover stale index locks only after a two-minute age threshold, same-host PID-death verification, and inode-safe hard-link confirmation; active, remote-host, malformed, and symlinked locks remain fail-closed.
- Snapshot Git dirty paths in the graph manifest, including tracked and untracked non-artifact paths outside the source index; distinguish pre-existing dirt from later changes and report unindexed dirty paths in compare/review output.
- Bound reverse impact traversal with configurable CLI/API depth and node budgets, explicit truncation and knowledge-gap reporting, a traversal risk factor, and graph-hash/revision/index-time snapshot metadata.
- Resolve installed-package TypeScript config inheritance with package entry points and safe repository boundaries; recursively discover project references, pass them to the TypeScript Program, and include every referenced config in graph freshness metadata.
- Resolve workspace package `exports` with conditional import/require targets, exact and wildcard subpaths, fallback arrays, TypeScript source-extension substitutions and in-repository workspace symlinks; reject unexported subpaths and symlink targets outside the repository.
- Extend bounded request-input data-flow tracking into SQL/shell sinks with simple object-literal property propagation, direct property reads/writes, and tainted receiver/argument propagation into direct inline callback parameters; retain depth-four bounds and explicit limitations for general heap aliasing, computed properties, other callback patterns, precise control flow and runtime behavior.
- Enrich TypeScript API contract snapshots with literal/enum-like values, nullable unions, readonly and optional property metadata, class-validator decorator declarations, and bounded property-path differences for client/server mismatches.
- Parse test assertion syntax into shape/status/value assertion categories without claiming execution or behavioral proof.
- Add `runtime-evidence --coverage <lcov.info>` to import bounded external LCOV line hits, map exact route declaration lines, hash and freshness-track the report, and surface its provenance/limitations in impact analysis.
- Add opt-in benchmark budgets for full index, no-change sync, and same-process build via environment variables; exceedances fail the benchmark command and invalid values are rejected.
- Add AsyncLocalStorage-scoped per-test temporary fixture cleanup with teardown/finally/process-exit safeguards, failure/timeout regression tests, bounded child processes and shared test-only dependency symlinks to avoid repeated large fixture copies.
- Add independent repeated synthetic repository benchmark profiles and a read-only in-memory benchmark for the current repository; record correctness oracles, timings, graph sizes and process peak RSS.
- Add optional `review-code --scope path1,path2` comparison that flags changed and transitively impacted files outside a supplied TASK scope and recommends explicit scope review without mutating TASK files or granting approval.

## 0.14.0 — 2026-09-11

### Best-path pack (UX + maintain + auto)

- **A — Agent UX:** primary vs secondary CLI in usage; slim `AGENTS.md`; host style tooling advisory in `doctor`/`preflight` (eslint/prettier/ruff/biome); `style_tooling_required` opt-in hard fail
- **B — Maintainability:** `src/lib/auto.mjs`, `src/lib/style.mjs` extracted; adversarial auto/style tests
- **C — Autonomy:** `ledger auto` dry-run by default; `ledger auto --yes` applies phase-driven `new sow/req/spec/epic/plan/task` (or `next --focus`) without rewriting sources; SOW annotated with source excerpt

## 0.13.0 — 2026-09-11

### Postflight (after coding)

- `ledger postflight [TASK]` — current tree vs task: readiness still true, no `POSTFLIGHT_DRIFT`, fresh passing evidence
- `done` and `review` use the same shared evaluator (`src/lib/gates.mjs`)
- Preflight remains readiness-only; postflight/done prove the **current** tree against the task contract

### Strict safeguards by default

- Stop hooks hard-fail by default (`LEDGER_STRICT` defaults to on; set `LEDGER_STRICT=0` to soften)
- Stop hooks run `validate` **and** `check`
- `doctor` **FAIL**s in git repos without ledger pre-commit hook; CI workflow already required
- `init` installs pre-commit when `.git` exists unless `--no-hooks`
- CI workflow runs `check` on push and PR (not validate-only on push)

## 0.12.0 — 2026-09-10

### Workflow reliability (no redesign)

- Clarify lifecycle in CLI/docs: setup vs normal task vs hooks/CI — not 13 steps every time
- Enforce existing `implementation_requires_approval`: plan must be `approved`/`in_progress`/`done` (SPEC pin ≠ approval); proposed ADRs on a plan block preflight when approval is required
- `done` requires **passing, fresh** evidence (`result=pass` + matching `code_state` of task `files:`); `fail`/`not_run`/`blocked` never count as pass; legacy EVD without `code_state` is insufficient
- `ledger new evd` records `code_state` / `result` / `command` / `task`, links RUN + task `agent_runs`; evidence file itself does not invalidate code_state
- Gate failures print actionable `fix:` recovery lines; docs state honest limits of preflight/validate/check/hooks/CI
- Scope-change process documented: revise (new revision), preserve history, follow-up tasks for new pins
- Empty `task.files` blocks `done` when evidence is required (`TASK_FILES_EMPTY`); preflight warns
- Claude / Copilot harness docs aligned with lifecycle + evidence rules

## 0.11.0 — 2026-09-09

### Fully autonomous agent startup

- Cursor `beforeSubmitPrompt` and Claude `SessionStart` hooks auto-run `ledger context` + `ledger onboard` (no user prompt required)
- AGENTS.md / protocol / always-apply rules: agents **must** self-run context → onboard → preflight before coding
- Toolkit reminder updated for autonomous flow

### Agent onboarding (from 0.10.2)

- `ledger onboard` — SDLC phase (`sources_only`, `specification`, `planning`, `implementation`, `active`) + Done / Not started narrative
- Empty `context` and `adopt` completion point to `onboard`

### Code style enforcement (agent-facing)

- `docs/conventions/code-style.md` + `structure.md` — naming (camelCase, PascalCase, kebab-case files, etc.)
- `.project/conventions.yaml` — machine-readable naming; customize per host repo
- `preflight` prints **CODE STYLE (mandatory)** when `follow_existing_codebase_style: true`
- `validate` / `doctor` require conventions files

## 0.10.2 — 2026-09-09

### Agent onboarding

- `ledger onboard` — single command for SDLC phase (`sources_only`, `specification`, `planning`, `implementation`, `active`) plus Done / Not started narrative (what agents inferred from `status`+`board`+`sources` in 0.10.0)
- Empty `context` and `adopt` completion point to `onboard`

### Code style enforcement (agent-facing)

- `docs/conventions/code-style.md` + `structure.md` — explicit naming (camelCase, PascalCase, kebab-case files, etc.)
- `.project/conventions.yaml` — machine-readable naming; customize per host repo
- `preflight` prints **CODE STYLE (mandatory)** block when `follow_existing_codebase_style: true`
- `validate` / `doctor` require conventions files; Cursor/Claude rules + AGENTS.md updated

## 0.10.1 — 2026-09-09

### Existing / mid-build projects

- `ledger adopt [--name]` — onboard a repo that already has code: init/upgrade without clobbering, seed `docs/product/sources/` from README/docs, write `ADOPTION-CHECKLIST.md`, bootstrap epic, run inventory
- `ledger inventory` — list top-level dirs not covered by any TASK/CHG `files:`
- `init` when already present points to `adopt` / `upgrade` / `inventory`

## 0.10.0 — 2026-09-09

### Agent UX

- `ledger next [--focus]` — next ready task (deps satisfied)
- `ledger handoff` — paste block for a new chat
- `ledger note <text>` — append note to focused task + context

### Delivery

- Milestone entity `MS-*` under `docs/plans/milestones/`
- `ledger new ms "Sprint 1"`; task/release can link `--ms` / `--release`
- `ledger board` — milestones / epics / plans / tasks / releases

### Quality

- `ledger done TASK-####` — enforces `agent_runs` / evidence / tests rules from `project.yaml`
- `ledger review` — validate + check + preflight before PR

## 0.9.3 — 2026-09-09

### Preflight before coding

- New command: `ledger preflight [TASK-id]` — fail-closed gate for SPEC pin, out-of-scope printout, `depends_on`, blocked/cancelled, stale pins, unresolved ADRs
- TASK template/schema: `depends_on`, `blocks`, `out_of_scope_risk` + checklist
- AGENTS.md / agent-protocol / Cursor rule / hooks reminder require preflight before coding
- Edge cases: out-of-scope prompts and missing deps → stop and ask the user

## 0.9.2 — 2026-09-09

### User product sources

- Added `docs/product/sources/{sow,specs,briefs,misc}/` for **user-provided** originals (full SOW/spec knowledge)
- Agents must read sources before formal `ledger new sow|spec`; must **not** rewrite originals
- New command: `ledger sources`
- Wired into AGENTS.md, agent-protocol, Cursor rule, validate/doctor/status/upgrade

## 0.9.1 — 2026-09-09

### Cursor ignore / rules loading

- **Wrong:** many projects had `.cursorignore` hiding `.cursor/`, `docs/`, or `AGENTS.md` — Cursor then silently ignores Project Ledger
- `doctor` now **FAIL**s and prints `WRONG: …` with the blocking patterns
- `init` patches `.cursorignore` with un-ignore rescue rules when conflicts exist
- Only **one** `alwaysApply: true` Cursor rule (`project-ledger.mdc`) — extra alwaysApply rules are often silently downgraded/ignored by Cursor

## 0.9.0 — 2026-09-09

### Production hardening

- Modular CLI: `src/lib/{paths,parse,model}.mjs`; vendored as `scripts/.project-ledger/` + thin `scripts/ledger.mjs`
- Audit chain: `event_hash` / `prev_hash` on new events; `validate` detects tampering / breaks
- Hard-gate defaults: `init` recommends + auto-installs git pre-commit when in a git repo; CI workflow ships in scaffold
- `upgrade` prints migration notes; doctor checks vendored modules + CI workflow
- Broader failure-path tests (hash mismatch, untraced check, audit chain)

### Migration (0.8 → 0.9)

1. `node path/to/project-ledger/bin/project-ledger.js upgrade` (set `LEDGER_PKG_ROOT` if needed)
2. Commit `scripts/ledger.mjs` **and** `scripts/.project-ledger/`
3. `node scripts/ledger.mjs hooks install`
4. Confirm `.github/workflows/project-ledger.yml` is present
5. `node scripts/ledger.mjs doctor && node scripts/ledger.mjs validate`

Legacy audit lines without `event_hash` remain valid; new events extend the chain from the last line.

## 0.8.0 — 2026-09-09

- Epics, active context (`context` / `focus`), `ledger new` / `revise`
- `check` (git diff vs TASK/CHG), CI workflow, hooks install, agent-trace
- `rules:` enforcement in validate/drift; SPEC/SOW content_hash checks
- find-skills scaffold for Cursor + Claude

## 0.7.0 — 2026-09-09

- Epic + context handoff + entity create + rules checks (interim)

## 0.6.0

- Harness-agnostic init, vendored CLI, validate/drift/why/impact/ui
