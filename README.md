# project-ledger

[![npm version](https://img.shields.io/npm/v/project-ledger.svg)](https://www.npmjs.com/package/project-ledger)
[![node](https://img.shields.io/node/v/project-ledger.svg)](https://nodejs.org)
[![license](https://img.shields.io/npm/l/project-ledger.svg)](./LICENSE)

**Git-native Project Ledger** — durable SDLC source of truth in any repo, with production gates (CI, pre-commit, audit chain).

Track epics, requirements, SOW/spec revisions, ADRs, plans, tasks, agent runs, and evidence in Git — plus an **active context** file so a new chat can resume work without re-reading every task. Ships a CLI plus agent adapters for **Cursor**, **Claude Code**, **GitHub Copilot**, **Codex**, and anything that reads `AGENTS.md`.

> Not another SDLC SaaS. A thin protocol + tools around your repo. See [CHANGELOG.md](./CHANGELOG.md).

---

## Install

```bash
npm install --save-dev project-ledger
# or
pnpm add -D project-ledger
# or
yarn add -D project-ledger
```

Requires **Node.js ≥ 18**.

### Initialize a new project

```bash
cd /path/to/your-app
npx project-ledger init --name your-app
npx project-ledger doctor
npx project-ledger validate
```

### Adopt an existing / mid-build project

Already have code (and maybe docs)? Use **adopt** — it fills missing ledger files without overwriting yours, copies existing docs into `docs/product/sources/`, writes an adoption checklist, and inventories untraced code dirs:

```bash
cd /path/to/existing-app
npm i -D /path/to/project-ledger   # or published package
npx project-ledger adopt --name your-app
npx project-ledger inventory
npx project-ledger hooks install
npx project-ledger doctor
```

Then: formalize SOW/SPEC from `docs/product/sources/`, create tasks with `files:` for areas you still change.

### Upgrade an already-ledgered project

```bash
npx project-ledger upgrade
```

`init` will:

- Scaffold `.project/`, `docs/`, `.engineering/`, `.audit/`
- Install harness adapters (`AGENTS.md`, Cursor rules, Claude Code config, Copilot instructions)
- Vendor a local CLI at `scripts/ledger.mjs` (hooks work even if `npx` is offline)
- Add npm scripts: `ledger`, `ledger:validate`, `ledger:status`, …

---

## Repository analysis

`analyze` is a read-only structural inventory for understanding an existing codebase. It reports tracked and non-ignored untracked files, file categories, language counts, package manifests, declared frameworks, scripts, likely entry points, symlinks skipped, and safety-related exclusions. It does not execute project scripts, install dependencies, load application modules, or read secret-sensitive files. Use `index` to build the semantic source/dependency graph; `graph` runs native graph analysis over that persisted snapshot.

```bash
npx project-ledger analyze
npx project-ledger analyze --json
npx project-ledger analyze --max-files 5000
npx project-ledger index --max-files 20000 --json
npx project-ledger explain src/path/to/file.ts --json
npx project-ledger impact-code src/path/to/file.ts --max-depth 8 --max-nodes 2000 --json
npx project-ledger graph analyze --json
npx project-ledger graph query "payment refund webhook" --json
npx project-ledger graph explain <node-id-or-name> --json
npx project-ledger graph path <source-node-id> <target-node-id> --json
npx project-ledger graph cycles --json
npx project-ledger graph export
npx project-ledger investigate "payment refund fails after webhook" --max-results 10 --json
npx project-ledger onboard-code --json
npx project-ledger context-code "task description" --max-chars 12000 --max-tokens 8000 --max-files 12 --json
npx project-ledger sync --json
npx project-ledger compare-code --json
npx project-ledger review-code --scope 'src/**,tests/**' --json
npx project-ledger sonar-export --json
npx project-ledger runtime-evidence --coverage coverage/lcov.info --json
bun run benchmark-intelligence -- /path/to/repository
bun run benchmark-intelligence-matrix
npx project-ledger approve PLAN-0001 --reason "Scope and risk reviewed"
```

`graph analyze` reports connected communities, high-degree/PageRank hubs, cross-community links and import cycles. `graph query` returns a bounded lexical subgraph with source evidence; `graph path` traces directed relationships by node ID or unique name; `graph explain` shows a node's immediate relationships; and `graph export` emits Mermaid source. These are deterministic snapshot analyses, not runtime proof or embedding-based semantic search. Ambiguous names are reported rather than silently resolved.

`context-code --max-tokens N` applies a conservative hard budget using UTF-8 byte length as an upper bound on tokenizer tokens. It prevents exceeding the requested cap, but it is not an exact count for any specific model tokenizer; the `chars/4` estimate is informational only.

Run `index` once to create `.project/knowledge/graph.json`. JavaScript/TypeScript use the TypeScript Compiler API syntax tree, module resolver and bounded type checker. Python, Go and Java use Tree-sitter WASM grammars to extract declarations, imports and call sites; local Python/Java imports and Go module-package imports are resolved within the indexed repository, while uniquely named call targets are linked conservatively. Tree-sitter call links are name-based static evidence, not type-checked dispatch or runtime proof. It extracts declarations, imports, resolved calls/references, plus conservative medium-confidence patterns for NestJS/Express routes, TypeORM entities, environment/config keys, and Bull/BullMQ/EventEmitter-style events and queues. These framework facts are static patterns, not proof of runtime registration. Static TypeScript Zod extraction also covers bounded primitive coercion, two-argument records, discriminated unions, intersections, native enum declarations, deferred lazy-schema placeholders, object unknown-key modes and common object composition/modifier methods (`partial`, `required`, `pick`, `omit`, `extend`, `merge`). Refinement and transform callbacks are recorded as unevaluated; lazy schemas are not recursively executed or resolved. Discovered Markdown is hashed and made available to onboarding/context; task context expands explicit Ledger record IDs through linked records and prioritizes source files linked to those records. Context excerpts include explicit source line ranges, visibly separate disjoint windows and heuristically redact common credentials; matched TypeScript symbols use exact AST declaration slices where available, while non-symbol matches use bounded line windows. Ledger record references expand through a bounded bidirectional closure and report if the safety limit truncates results; inspect source directly before acting. Relative and installed-package `tsconfig` extends are followed with bounded depth, package `exports`/`main`/`tsconfig` entry handling, repository-boundary checks and safe in-repository symlink resolution. Project references are recursively discovered, validated, passed to the TypeScript Program, recorded in graph metadata and included in config freshness checks. Workspace package exports resolve conditional `import`/`require` targets, exact and wildcard subpaths, fallback arrays and source-file extension substitutions through safe in-repository workspace symlinks; private subpaths remain unresolved. This does not build or emit referenced projects, index external package internals, support Yarn PnP or arbitrary custom export conditions, or prove runtime module loading. `sync` reuses unchanged parser records and reuses semantic call/reference edges on a verified no-change sync; source/compiler-config changes rebuild semantic traversal; repeated builds in the same process can reuse unchanged TypeScript SourceFile ASTs through a bounded, compiler-version/options-guarded Program cache (Program/AST cache is process-local; unchanged semantic graph snapshots are persisted and reused across CLI invocations). Cross-file API matching now compares bounded TypeScript-checker-derived request/response object shapes when declarations resolve uniquely, and labels equivalent, mismatched, partial or unknown evidence; a type-name match alone is never treated as schema proof. Test impact includes static references to route paths, handlers and contract type names plus assertion-call counts, but it explicitly does not claim assertion semantics or behavioral coverage. Cross-file event/queue producer-consumer and same-name config/entity links are medium-confidence static heuristics. `compare-code` compares file hashes and graph node/edge changes. `review-code` is advisory and never replaces Project Ledger approval, scope, evidence, or verification gates. `sonar-export` writes a SonarQube Generic External Issues report; it does not require a running SonarQube server. Index locks recover only when a same-host owner PID is confirmed dead and the lock is older than two minutes; malformed, remote-host, active and symlinked locks fail closed. The graph manifest records which indexed source/documentation/config paths were already dirty at indexing time, so review can distinguish those from files changed after the graph baseline.

`investigate` ranks source-linked file, symbol, framework-fact, and Ledger-document candidates for an issue description. It uses deterministic lexical matching. It does not use an AI model. `impact-code` reports test candidate dependency paths and the supporting static import/call/reference edges with source line numbers; this is not proof that assertions execute or cover the changed behavior. If symbol names are ambiguous, `impact-code` returns the candidate locations instead of selecting one. Impact traversal accepts `--max-depth` (1–32) and `--max-nodes` (1–20,000); bounded reports state when traversal was truncated and include the graph hash, indexed timestamp and Git revision for reproducibility. SQL migration files are indexed with `node-sql-parser` AST extraction for supported `CREATE TABLE` columns/primary keys/table constraints, `ALTER TABLE` add/modify/drop columns and foreign keys, and `CREATE INDEX` metadata; statement-aware extraction supplements source-line provenance and parser-unsupported cases, including bracket-qualified SQL Server identifiers. Regression fixtures cover MySQL, SQLite and T-SQL syntax and foreign-key relationships. Foreign-key edges retain source/target column mappings. This is not exhaustive dialect coverage or a schema-equivalence engine. HTTP client calls can be linked to server routes by static method and path matching. For supported NestJS handlers, the graph also records annotated request-body/parameter and return-type hints, and compares them with Axios generic request/response type hints when present. Where TypeScript declarations resolve uniquely, request/response object shapes are compared with bounded depth, property limits and a 5,000-declaration repository cap; truncation is reported and unresolved schemas remain unknown. Outcomes are labeled equivalent, mismatched, partial or unknown. This is static TypeScript shape evidence, not OpenAPI or runtime validation. Shape comparisons now preserve literal/enum-like values, optionality, nullable unions, readonly metadata, class-validator decorator declarations and bounded property-level difference paths; validator decorators are annotations, not proof that a validation pipe is configured or executed. Static data-flow analysis tracks selected HTTP request inputs through lexical aliases and bounded direct calls into SQL and shell sinks. Same-file calls and uniquely resolved local imported function declarations are followed to depth four using TypeScript symbol resolution; cross-file findings retain source-file provenance. Conservative may-taint joins preserve flows across `if`/`else` and conditional-expression branches; validation is retained only when every tracked branch is recognized as validated. Control-flow handling uses conservative joins for `if`/`else`, conditional expressions and `try`/`catch`; loop bodies are analyzed once with a zero-iteration join, and switch clauses are explored with conservative fall-through. Precise iteration, break/return/throw and exception semantics are not modeled. Simple object-literal property assignments and direct property reads/writes are tracked, as are direct inline callback parameters when a tainted receiver or argument is passed; general heap aliasing, nested/computed property resolution, other callback patterns, reflection, method dispatch and unresolved/ambiguous imports remain unsupported. `runtime-evidence --coverage coverage/lcov.info` imports bounded LCOV line-hit records, maps exact route declaration lines to reported execution hits and includes report hash/freshness metadata in the graph. LCOV is externally generated and its claims are not independently attested; line execution does not prove successful behavior, assertion quality or production execution. Unique in-repository DTO type names also create source-linked REFERENCES edges, allowing impact analysis to trace a DTO to the matching API client and server files; ambiguous type names are not linked. External HTTP hostnames are recorded without URL credentials or query strings. These links are medium-confidence static evidence, not proof of runtime traffic. Onboarding reports package manifests, likely service/package boundaries, build/test tool candidates from dependency names and script names, resolved local imports between components, and source-evidenced event/queue flows. Project scripts are not executed. `review-code` uses the retained pre-change graph to report dependents of deleted files. Its optional comma-separated `--scope` accepts exact paths, directory prefixes and `*`/`**` glob patterns; changed documentation/configuration paths and impacted tests/contracts are included, and the scope assessment is retained in the audit chain. OpenAPI/Swagger JSON contracts resolve bounded repository-local external `$ref` documents and JSON Pointers; remote HTTPS references remain offline by default and resolve only from an explicitly prefetched, allowlisted, hash-verified local cache. On sync, unchanged semantic records are reused; changed files and their transitive reverse importers are re-traversed, while declaration-file and compiler/package metadata changes force a full semantic traversal. The TypeScript Program is recreated when source changes, but the in-process cache can reuse unchanged SourceFile AST objects when compiler version/options and file contents match; Program/AST objects are not shared across CLI processes, although persisted semantic graph records can be reused by no-change sync. Context packets include explicit source line ranges and use exact AST declaration slices when task terms match TypeScript symbols; non-symbol matches use bounded line windows. Excerpts remain redacted heuristically and are not guaranteed to represent complete runtime behavior. These reports are static evidence and remain advisory.

Remote OpenAPI `$ref` resolution remains **offline by default**. To opt in, set an exact host allowlist and explicitly prefetch each approved HTTPS document; redirects, non-public DNS answers, non-allowlisted hosts, credentials, oversized responses and unsafe content types are rejected. Prefetched documents are stored in a hash-verified local cache with a 30-day default freshness window. Passive indexing only reads that cache and never makes network requests.

```bash
PROJECT_LEDGER_REMOTE_REF_HOSTS=contracts.example.com \
  bun run prefetch-remote-refs -- https://contracts.example.com/schemas/account.json
PROJECT_LEDGER_REMOTE_REFS=1 \
PROJECT_LEDGER_REMOTE_REF_HOSTS=contracts.example.com \
  npx project-ledger index
```

Set `PROJECT_LEDGER_REMOTE_REF_MAX_AGE_DAYS` to a value from 1 to 365 to adjust cache freshness. The prefetch command accepts at most 24 URLs, enforces a 1 MiB per-document limit, a 5-second request timeout and a 30-second total network budget. It pins a validated public DNS answer for each TLS connection and rejects DNS answer changes. The allowlist must contain exact hostnames; wildcards are not supported.

The implementation status, persistence contract, phase-by-phase coverage, and remaining limitations are documented in [Project Intelligence Implementation Status](docs/architecture/PROJECT_INTELLIGENCE_IMPLEMENTATION_STATUS.md).

The benchmark budgets are disabled when their environment variables are unset; configured limits make `benchmark-intelligence` exit non-zero when exceeded, and invalid values are rejected. They are local, user-supplied budgets rather than universal performance defaults.

The existing `inventory` command remains the separate TASK/CHG traceability inventory; `analyze` does not replace it.

## Quick start

```bash
npx project-ledger status
npx project-ledger context          # resume active epic/plan/task in a new chat
npx project-ledger validate
npx project-ledger drift
npx project-ledger why src/payments/refund.ts
npx project-ledger impact EPIC-0001
npx project-ledger new epic "Checkout hardening"
npx project-ledger new task "Wire refund API" --plan PLAN-0001
npx project-ledger focus TASK-0001 --notes "edge cases"
npx project-ledger ui
```

After init you can also use the vendored CLI (recommended in CI / hooks):

```bash
node scripts/ledger.mjs validate
pnpm ledger validate   # if package.json scripts were merged
```

### Lifecycle (v0.12+)

Not thirteen mandatory steps for every task:

| Mode                   | Flow                                                                                               |
| ---------------------- | -------------------------------------------------------------------------------------------------- |
| Setup / product change | `sources` → `auto [--yes]` → review formal docs → plans/tasks                                      |
| Normal task            | `context` → focus/next → `preflight` → implement → verify (`evd`) → `postflight`/`done` → `review` |
| Safeguards             | hooks/CI → `validate` / `check` (strict by default; `LEDGER_STRICT=0` softens stop hooks)          |

`preflight` / `postflight` / `done` respect plan approval (`implementation_requires_approval`). A SPEC pin is not approval. Evidence must be `result=pass` with a fresh `code_state` of the task’s `files:`. `postflight` fails on implementation drift (changed code outside `task.files`).

---

## CLI reference

| Command                                        | Description                                                                |
| ---------------------------------------------- | -------------------------------------------------------------------------- |
| `project-ledger init [--name <app>] [--force]` | Scaffold ledger + harness files; vendor `scripts/ledger.mjs`               |
| `project-ledger upgrade`                       | Refresh missing scaffold files, vendor CLI, bump `ledger_version`          |
| `project-ledger doctor`                        | Check setup + run validate                                                 |
| `project-ledger status`                        | Focus + entity counts + drift summary                                      |
| `project-ledger context`                       | Print active epic/plan/task paths for a new chat                           |
| `project-ledger onboard`                       | Phase diagnosis when setup/focus is unclear                                |
| `project-ledger auto [--yes]`                  | Dry-run (default) or apply next formalize steps from phase                 |
| `project-ledger preflight [TASK]`              | Readiness before coding (SPEC, approval, deps, scope print)                |
| `project-ledger postflight [TASK]`             | After coding: no drift + fresh evidence (same gates as done)               |
| `project-ledger next [--focus]`                | Next ready task                                                            |
| `project-ledger done <TASK-*>`                 | Complete if postflight gates pass                                          |
| `project-ledger review`                        | validate + check (+ preflight/postflight if focused) before PR             |
| `project-ledger focus <id>`                    | Set active context (`EPIC`/`PLAN`/`TASK`/`SPEC`/`REQ`); `--clear` to reset |
| `project-ledger new <kind> <title>`            | Create epic/req/spec/sow/plan/task/adr/run/chg/evd/test/rel                |
| `project-ledger revise <SPEC-\|SOW-*>`         | New immutable revision + `content_hash`                                    |
| `project-ledger validate`                      | Ledger structure + reference integrity (not “software works”)              |
| `project-ledger check`                         | Git diff vs TASK/CHG `files:` (CI / pre-commit)                            |
| `project-ledger hooks install`                 | Install `.git/hooks/pre-commit` (validate + check)                         |
| `project-ledger trace <note>`                  | Append `.agent-trace/traces.jsonl`                                         |
| `project-ledger history <id>`                  | Audit events for an entity                                                 |
| `project-ledger why <path>`                    | Trace file → EPIC / REQ / SPEC / ADR / PLAN / RUN                          |
| `project-ledger who <path>`                    | Actors linked to a file                                                    |
| `project-ledger drift`                         | Stale runs, broken links, unresolved decisions, rule violations            |
| `project-ledger impact <id>`                   | Impact for `EPIC-*` / `ADR-*` / `REQ-*` / `SPEC-*` / `SOW-*`               |
| `project-ledger timeline [n]`                  | Recent audit events                                                        |
| `project-ledger decisions`                     | List ADRs                                                                  |
| `project-ledger event <action> <target>`       | Append audit event                                                         |
| `project-ledger hash <path>`                   | Content hash (spec body)                                                   |
| `project-ledger ui [--port 3847]`              | Local dashboard                                                            |

Binary aliases: `project-ledger` and `ledger`.

---

## What you get

| Area          | Details                                                                                |
| ------------- | -------------------------------------------------------------------------------------- |
| **Intent**    | Epics, versioned SOW / REQ / ProductSpec-compatible SPEC revisions (immutable history) |
| **Decisions** | ADRs (supersede, never rewrite)                                                        |
| **Execution** | Plans, tasks, agent runs, change records, evidence                                     |
| **Context**   | `.project/context.yaml` + `ledger context` / `ledger focus` for chat handoff           |
| **Gates**     | CI workflow, `ledger check`, optional `hooks install`, `LEDGER_STRICT=1`               |
| **Audit**     | Append-only `.audit/events.jsonl` + `.agent-trace/traces.jsonl`                        |
| **Agents**    | Skills / find-skills, MCP, hooks, security review, host codebase style                 |
| **Harnesses** | Cursor · Claude Code · Copilot · generic `AGENTS.md`                                   |

Canonical agent policy (all tools): `docs/agent-protocol.md`

---

## Agent harness support

| Harness        | Installed by `init`                                     |
| -------------- | ------------------------------------------------------- |
| Any / Codex    | `AGENTS.md`, `docs/agent-protocol.md`                   |
| Claude Code    | `CLAUDE.md`, `.claude/settings.json`, `.claude/rules/*` |
| Cursor         | `.cursor/rules/*.mdc`, `.cursor/hooks.json`             |
| GitHub Copilot | `.github/copilot-instructions.md`                       |
| Shared hooks   | `.project/harness/*`                                    |

---

## Usage in package.json

After `init`, scripts typically look like:

```json
{
  "scripts": {
    "ledger": "node scripts/ledger.mjs",
    "ledger:status": "node scripts/ledger.mjs status",
    "ledger:context": "node scripts/ledger.mjs context",
    "ledger:validate": "node scripts/ledger.mjs validate",
    "ledger:check": "node scripts/ledger.mjs check",
    "ledger:doctor": "node scripts/ledger.mjs doctor",
    "ledger:drift": "node scripts/ledger.mjs drift",
    "ledger:upgrade": "node scripts/ledger.mjs upgrade",
    "ledger:ui": "node scripts/ledger.mjs ui"
  }
}
```

---

## Environment

| Variable            | Purpose                                                    |
| ------------------- | ---------------------------------------------------------- |
| `LEDGER_ROOT`       | Override project root (default: `cwd`)                     |
| `LEDGER_PKG_ROOT`   | Override package root when resolving `scaffold/`           |
| `LEDGER_PORT`       | Dashboard port (default: `3847`)                           |
| `LEDGER_ALLOW_NPX`  | Set to `1` only if you want hooks to fall back to `npx`    |
| `LEDGER_STRICT`     | Set to `1` so stop hooks exit non-zero on validate failure |
| `LEDGER_DIFF_RANGE` | Git range for `check` (e.g. `main...HEAD` in CI)           |
| `PROJECT_LEDGER_BENCHMARK_MAX_FULL_INDEX_MS` | Optional full-index benchmark budget (positive milliseconds) |
| `PROJECT_LEDGER_BENCHMARK_MAX_NO_CHANGE_SYNC_MS` | Optional no-change sync benchmark budget (positive milliseconds) |
| `PROJECT_LEDGER_BENCHMARK_MAX_SAME_PROCESS_BUILD_MS` | Optional same-process build budget (positive milliseconds) |

---

## Install from path / tarball

Useful before or instead of the public registry:

```bash
npm install --save-dev /path/to/project-ledger
npm install --save-dev ./project-ledger-0.5.0.tgz
```

---

## Development

```bash
git clone <this-repo>
cd project-ledger
npm test
npm run verify-release          # dry-run package contents and secret-file checks
npm run verify-package-install  # pack, install in isolation, and smoke-test the CLI
npm pack
```

---

## License

MIT © Project Ledger contributors
