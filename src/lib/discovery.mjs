import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";

const DEFAULT_MAX_FILES = 20_000;
const MAX_MANIFEST_BYTES = 1_000_000;
const EXCLUDED_DIRS = new Set([
  ".git", "node_modules", "dist", "build", "coverage", ".next", ".nuxt",
  ".turbo", ".cache", ".venv", "venv", "__pycache__", "vendor",
  "target", "out", "tmp", "temp"
]);
const SECRET_FILE = /(^|\/)(\.env(?:\..*)?|\.npmrc|\.pypirc|credentials?(?:\.[^/]*)?|secrets?(?:\.[^/]*)?|id_(?:rsa|ed25519)|.*\.(?:pem|key|p12|pfx|keystore|jks))$/i;
const BINARY_EXTENSIONS = new Set([
  ".png", ".jpg", ".jpeg", ".gif", ".webp", ".ico", ".pdf", ".zip", ".gz",
  ".tar", ".mp4", ".mov", ".mp3", ".wav", ".woff", ".woff2", ".ttf", ".otf",
  ".so", ".dll", ".dylib", ".exe", ".bin", ".db", ".sqlite", ".wasm"
]);
const LANGUAGE_BY_EXTENSION = {
  ".js": "JavaScript", ".mjs": "JavaScript", ".cjs": "JavaScript",
  ".jsx": "JavaScript", ".ts": "TypeScript", ".mts": "TypeScript",
  ".cts": "TypeScript", ".tsx": "TypeScript", ".py": "Python",
  ".pyi": "Python", ".go": "Go", ".rs": "Rust", ".java": "Java",
  ".kt": "Kotlin", ".kts": "Kotlin", ".scala": "Scala", ".rb": "Ruby",
  ".php": "PHP", ".cs": "C#", ".fs": "F#", ".swift": "Swift",
  ".c": "C", ".h": "C/C++", ".cc": "C++", ".cpp": "C++",
  ".hpp": "C++", ".html": "HTML", ".htm": "HTML", ".css": "CSS",
  ".scss": "SCSS", ".sass": "Sass", ".less": "Less", ".vue": "Vue",
  ".svelte": "Svelte", ".sql": "SQL", ".sh": "Shell", ".bash": "Shell",
  ".zsh": "Shell", ".ps1": "PowerShell", ".yaml": "YAML",
  ".yml": "YAML", ".toml": "TOML", ".xml": "XML", ".graphql": "GraphQL",
  ".gql": "GraphQL", ".md": "Markdown", ".mdx": "MDX", ".json": "JSON"
};
const MANIFEST_NAMES = new Set([
  "package.json", "pyproject.toml", "requirements.txt", "Pipfile",
  "Cargo.toml", "go.mod", "pom.xml", "build.gradle", "build.gradle.kts",
  "composer.json", "Gemfile", "mix.exs"
]);
const CONFIG_NAMES = new Set([
  "tsconfig.json", "jsconfig.json", "webpack.config.js", "vite.config.js",
  "vite.config.ts", "next.config.js", "next.config.mjs", "next.config.ts",
  "nest-cli.json", "eslint.config.js", ".eslintrc", ".prettierrc",
  "dockerfile", "docker-compose.yml", "compose.yml", "Makefile",
  "justfile", "wrangler.toml", "serverless.yml", "vercel.json"
]);
const TEST_PATH = /(^|\/)(__tests__|tests?|specs?)(\/|$)|\.(?:test|spec)\.[^.]+$/i;

function runGit(root, args) {
  const result = spawnSync("git", args, {
    cwd: root,
    encoding: "utf8",
    maxBuffer: 16 * 1024 * 1024,
    windowsHide: true
  });
  if (result.error) return { ok: false, error: result.error.message, stdout: "" };
  return {
    ok: result.status === 0,
    error: result.status === 0 ? null : String(result.stderr || "").trim() || "git command failed",
    stdout: String(result.stdout || "")
  };
}

function normalizeRepoPath(value) {
  const normalized = String(value).replace(/\\/g, "/").replace(/^\.\//, "");
  if (!normalized || normalized.startsWith("/") || normalized.split("/").some((part) => part === "..")) return null;
  return normalized;
}

function isExcluded(rel) {
  return rel.split("/").some((part) => EXCLUDED_DIRS.has(part));
}

function walkFallback(root, maxFiles) {
  const found = [];
  const skipped = [];
  const visit = (dir, prefix = "") => {
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
    } catch (error) {
      skipped.push({ path: prefix || ".", reason: `unreadable_directory: ${error.code || "error"}` });
      return;
    }
    for (const entry of entries) {
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (entry.isSymbolicLink()) {
        skipped.push({ path: rel, reason: "symlink_not_followed" });
      } else if (entry.isDirectory()) {
        if (!isExcluded(rel)) visit(path.join(dir, entry.name), rel);
      } else if (entry.isFile()) {
        if (SECRET_FILE.test(rel)) skipped.push({ path: rel, reason: "secret_sensitive_path" });
        else if (found.length < maxFiles) found.push(rel);
        else skipped.push({ path: rel, reason: "max_files_limit" });
      }
    }
  };
  visit(root);
  return { files: found, skipped, source: "filesystem_fallback" };
}

function collectPaths(root, maxFiles) {
  const trackedResult = runGit(root, ["ls-files", "--cached", "-z"]);
  const untrackedResult = runGit(root, ["ls-files", "--others", "--exclude-standard", "-z"]);
  const revisionResult = runGit(root, ["rev-parse", "HEAD"]);
  const gitAvailable = trackedResult.ok && untrackedResult.ok;
  if (!gitAvailable) {
    const fallback = walkFallback(root, maxFiles);
    return {
      ...fallback,
      tracked: [],
      untracked: fallback.files,
      git: { available: false, revision: null, error: trackedResult.error || untrackedResult.error }
    };
  }

  const tracked = new Set(trackedResult.stdout.split("\0").map(normalizeRepoPath).filter(Boolean));
  const untracked = new Set(untrackedResult.stdout.split("\0").map(normalizeRepoPath).filter(Boolean));
  const all = [...new Set([...tracked, ...untracked])].sort();
  const files = [];
  const skipped = [];
  for (const rel of all) {
    if (isExcluded(rel)) {
      skipped.push({ path: rel, reason: "excluded_directory" });
      continue;
    }
    if (SECRET_FILE.test(rel)) {
      skipped.push({ path: rel, reason: "secret_sensitive_path" });
      continue;
    }
    if (files.length >= maxFiles) {
      skipped.push({ path: rel, reason: "max_files_limit" });
      continue;
    }
    files.push(rel);
  }
  return {
    files,
    skipped,
    source: "git",
    tracked: [...tracked].sort(),
    untracked: [...untracked].sort(),
    git: {
      available: true,
      revision: revisionResult.ok ? revisionResult.stdout.trim() || null : null,
      error: null
    }
  };
}

function classifyFile(rel) {
  const base = path.posix.basename(rel);
  const lower = base.toLowerCase();
  const ext = path.posix.extname(base).toLowerCase();
  if (MANIFEST_NAMES.has(base)) return "manifest";
  if (CONFIG_NAMES.has(lower) || lower.startsWith(".env.example")) return "configuration";
  if (TEST_PATH.test(rel)) return "test";
  if ([".sql", ".prisma", ".graphql", ".gql"].includes(ext) || /(^|\/)(migrations?|schemas?)(\/|$)/i.test(rel)) return "schema";
  if ([".md", ".mdx", ".rst", ".adoc"].includes(ext) || ["readme", "changelog", "license"].includes(lower)) return "documentation";
  if ([".yml", ".yaml", ".toml", ".ini", ".conf", ".config", ".xml", ".json"].includes(ext)) return "configuration";
  if ([".tf", ".hcl", ".dockerfile"].includes(ext) || ["dockerfile", "makefile", "justfile"].includes(lower) || /(^|\/)(infra|infrastructure|deploy|deployment|terraform)(\/|$)/i.test(rel)) return "infrastructure";
  if (BINARY_EXTENSIONS.has(ext)) return "binary";
  if (LANGUAGE_BY_EXTENSION[ext]) return "source";
  return "unsupported";
}

function readJsonManifest(root, rel) {
  const full = path.resolve(root, rel);
  const rootReal = fs.realpathSync(root);
  const fullReal = fs.realpathSync(full);
  const relative = path.relative(rootReal, fullReal);
  if (relative.startsWith("..") || path.isAbsolute(relative)) throw new Error("manifest_resolves_outside_repository");
  const stat = fs.lstatSync(full);
  if (!stat.isFile() || stat.isSymbolicLink()) throw new Error("manifest_not_regular_file");
  if (stat.size > MAX_MANIFEST_BYTES) throw new Error("manifest_too_large");
  return JSON.parse(fs.readFileSync(full, "utf8"));
}

function packageMetadata(root, manifestPaths, warnings) {
  const packages = [];
  const frameworks = new Set();
  for (const rel of manifestPaths) {
    if (path.posix.basename(rel) !== "package.json") continue;
    try {
      const json = readJsonManifest(root, rel);
      const deps = {
        ...(json.dependencies || {}),
        ...(json.devDependencies || {}),
        ...(json.peerDependencies || {}),
        ...(json.optionalDependencies || {})
      };
      const declared = Object.keys(deps).sort();
      const detected = [];
      const known = [
        ["@nestjs/core", "NestJS"], ["express", "Express"], ["fastify", "Fastify"],
        ["next", "Next.js"], ["react", "React"], ["vue", "Vue"],
        ["svelte", "Svelte"], ["hono", "Hono"], ["koa", "Koa"],
        ["@angular/core", "Angular"], ["electron", "Electron"]
      ];
      for (const [dependency, framework] of known) {
        if (Object.hasOwn(deps, dependency)) {
          detected.push(framework);
          frameworks.add(framework);
        }
      }
      packages.push({
        path: rel,
        name: typeof json.name === "string" ? json.name : null,
        version: typeof json.version === "string" ? json.version : null,
        packageManager: typeof json.packageManager === "string" ? json.packageManager : null,
        scripts: Object.keys(json.scripts || {}).sort(),
        dependencies: declared,
        frameworks: detected.sort(),
        entryPoints: [json.main, json.module, json.types, json.bin]
          .flatMap((value) => typeof value === "string" ? [value] : value && typeof value === "object" ? Object.values(value) : [])
          .filter((value) => typeof value === "string")
          .map((value) => path.posix.normalize(path.posix.join(path.posix.dirname(rel), value)))
          .sort()
      });
    } catch (error) {
      warnings.push({ path: rel, code: "MANIFEST_PARSE_FAILED", message: error.message });
    }
  }
  return { packages, frameworks: [...frameworks].sort() };
}

function countBy(items, keyFn) {
  const counts = {};
  for (const item of items) {
    const key = keyFn(item);
    counts[key] = (counts[key] || 0) + 1;
  }
  return Object.fromEntries(Object.entries(counts).sort(([a], [b]) => a.localeCompare(b)));
}

/**
 * Build a deterministic, read-only inventory of a repository.
 * Project scripts are never executed and secret-sensitive files are never read.
 */
export function buildRepositoryInventory(repositoryRoot = process.cwd(), options = {}) {
  const root = path.resolve(repositoryRoot);
  if (!fs.existsSync(root) || !fs.statSync(root).isDirectory()) throw new Error("repository_root_must_be_an_existing_directory");
  const requestedLimit = Number(options.maxFiles ?? DEFAULT_MAX_FILES);
  if (!Number.isInteger(requestedLimit) || requestedLimit < 1) throw new Error("maxFiles_must_be_a_positive_integer");
  const maxFiles = Math.min(requestedLimit, 100_000);
  const collected = collectPaths(root, maxFiles);
  const fileRecords = [];
  const warnings = [];
  const languageFiles = [];
  const manifestPaths = [];
  const configFiles = [];
  const testFiles = [];
  const buildFiles = [];
  const entryCandidates = new Set();

  for (const rel of collected.files) {
    let stat;
    try {
      stat = fs.lstatSync(path.join(root, rel));
    } catch (error) {
      warnings.push({ path: rel, code: "STAT_FAILED", message: error.code || error.message });
      continue;
    }
    if (stat.isSymbolicLink()) {
      collected.skipped.push({ path: rel, reason: "symlink_not_followed" });
      continue;
    }
    if (!stat.isFile()) {
      collected.skipped.push({ path: rel, reason: "not_regular_file" });
      continue;
    }
    const category = classifyFile(rel);
    const ext = path.posix.extname(rel).toLowerCase();
    const language = LANGUAGE_BY_EXTENSION[ext] || null;
    fileRecords.push({ path: rel, category, extension: ext || null, language, sizeBytes: stat.size });
    if (language && ["source", "test"].includes(category)) languageFiles.push({ path: rel, language });
    if (category === "manifest") manifestPaths.push(rel);
    if (category === "configuration") configFiles.push(rel);
    if (category === "test") testFiles.push(rel);
    if (/^(package\.json|pyproject\.toml|Cargo\.toml|go\.mod|pom\.xml|build\.gradle(?:\.kts)?)$/.test(path.posix.basename(rel))) buildFiles.push(rel);
    if (/(^|\/)(src\/)?(index|main|app|server)\.(?:[cm]?[jt]sx?|py|go|rs)$/.test(rel)) entryCandidates.add(rel);
  }

  const packageInfo = packageMetadata(root, manifestPaths, warnings);
  for (const pkg of packageInfo.packages) {
    for (const entry of pkg.entryPoints) {
      if (fileRecords.some((file) => file.path === entry)) entryCandidates.add(entry);
      else warnings.push({ path: pkg.path, code: "DECLARED_ENTRYPOINT_NOT_FOUND", message: entry });
    }
  }

  const sortedFiles = fileRecords.sort((a, b) => a.path.localeCompare(b.path));
  const skipped = collected.skipped.sort((a, b) => a.path.localeCompare(b.path) || a.reason.localeCompare(b.reason));
  const indexedCount = sortedFiles.length;
  const skippedCount = skipped.length;
  return {
    schemaVersion: 1,
    repository: {
      rootName: path.basename(root),
      revision: collected.git.revision,
      source: collected.source,
      gitAvailable: collected.git.available
    },
    summary: {
      discovered: collected.files.length + skippedCount,
      indexed: indexedCount,
      skipped: skippedCount,
      warnings: warnings.length,
      byCategory: countBy(sortedFiles, (file) => file.category),
      byLanguage: countBy(languageFiles, (file) => file.language),
      trackedFiles: collected.tracked.length,
      untrackedFiles: collected.untracked.length
    },
    packages: packageInfo.packages.sort((a, b) => a.path.localeCompare(b.path)),
    frameworks: packageInfo.frameworks,
    configurationFiles: configFiles.sort(),
    testFiles: testFiles.sort(),
    buildManifests: buildFiles.sort(),
    entryPointCandidates: [...entryCandidates].sort(),
    files: sortedFiles,
    skipped,
    warnings: warnings.sort((a, b) => a.path.localeCompare(b.path) || a.code.localeCompare(b.code)),
    limitations: [
      "Inventory is structural discovery, not semantic parsing or a dependency/call graph.",
      "Entry points are candidates based on manifests and conventional names, not proof of runtime execution.",
      "Frameworks are detected only from declared package.json dependencies.",
      "Project scripts, builds, tests, generators and application modules are never executed."
    ]
  };
}

export function formatRepositoryInventory(report) {
  const lines = [
    `REPOSITORY ANALYSIS — ${report.repository.rootName}`,
    `revision: ${report.repository.revision || "unavailable"}`,
    `source: ${report.repository.source}`,
    "",
    "SUMMARY",
    `  discovered: ${report.summary.discovered}`,
    `  indexed:    ${report.summary.indexed}`,
    `  skipped:    ${report.summary.skipped}`,
    `  warnings:   ${report.summary.warnings}`,
    "",
    "LANGUAGES"
  ];
  for (const [name, count] of Object.entries(report.summary.byLanguage)) lines.push(`  ${name}: ${count}`);
  if (!Object.keys(report.summary.byLanguage).length) lines.push("  (none detected)");
  lines.push("", "PACKAGES");
  for (const pkg of report.packages) {
    lines.push(`  ${pkg.path}: ${pkg.name || "(unnamed)"}${pkg.version ? `@${pkg.version}` : ""}`);
    if (pkg.frameworks.length) lines.push(`    frameworks: ${pkg.frameworks.join(", ")}`);
    if (pkg.scripts.length) lines.push(`    scripts: ${pkg.scripts.join(", ")}`);
  }
  if (!report.packages.length) lines.push("  (no package.json manifests)");
  lines.push("", "ENTRY POINT CANDIDATES");
  for (const entry of report.entryPointCandidates) lines.push(`  ${entry}`);
  if (!report.entryPointCandidates.length) lines.push("  (none detected)");
  lines.push("", "SKIPPED / UNSUPPORTED");
  for (const item of report.skipped.slice(0, 30)) lines.push(`  ${item.path}: ${item.reason}`);
  if (report.skipped.length > 30) lines.push(`  … ${report.skipped.length - 30} more`);
  for (const warning of report.warnings.slice(0, 20)) lines.push(`  WARNING ${warning.path}: ${warning.code} — ${warning.message}`);
  lines.push("", "LIMITATIONS", ...report.limitations.map((item) => `  - ${item}`));
  return lines.join("\n");
}
