import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import crypto from "node:crypto";
import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import { performance } from "node:perf_hooks";
import { buildRepositoryInventory } from "./discovery.mjs";
import {
  extractFrameworkFacts,
  extractStaticDataFlows,
} from "./framework-extractors.mjs";
import { parseContractSpecRecord } from "./contract-spec-extractor.mjs";
import { compareSchemaCompatibility } from "./schema-compatibility.mjs";
import {
  parseTreeSitterSource,
  treeSitterLanguageForPath,
} from "./tree-sitter-extractor.mjs";
export {
  buildGraphIndex,
  detectGraphCommunities,
  analyzeGraphMetrics,
  findGraphImportCycles,
  findGraphPath,
  explainGraphNode,
  queryCodeGraph,
  findCrossCommunityConnections,
  diffCodeGraphs,
  exportGraphMermaid,
} from "./graph-analysis.mjs";
import { PKG_ROOT } from "./paths.mjs";
const require = createRequire(path.join(PKG_ROOT, "package.json"));
const requireLocal = createRequire(import.meta.url);
const SqlParser = requireLocal("node-sql-parser").Parser;
let ts = null;
try {
  ts = require("typescript");
} catch {
  /* Governance-only vendored installs remain usable without the optional parser. */
}

const SCHEMA_VERSION = 3;
const SOURCE_EXT = new Set([
  ".js",
  ".jsx",
  ".mjs",
  ".cjs",
  ".ts",
  ".tsx",
  ".mts",
  ".cts",
  ".py",
  ".pyi",
  ".go",
  ".java",
]);
const SCHEMA_EXT = new Set([".sql"]);
const INDEXED_CODE_EXT = new Set([...SOURCE_EXT, ...SCHEMA_EXT]);
const SECRET_PATH =
  /(^|\/)(\.env(?:\..*)?|\.npmrc|\.pypirc|credentials?|secrets?)(\/|$)|\.(pem|key|p12|pfx)$/i;
const EXCLUDED = new Set([
  ".git",
  "node_modules",
  "dist",
  "build",
  "coverage",
  ".next",
  ".nuxt",
  ".turbo",
  ".cache",
  "vendor",
  "target",
]);
const sha = (value) => crypto.createHash("sha256").update(value).digest("hex");
const typeProgramCache = new Map();
const TYPE_PROGRAM_CACHE_LIMIT = 4;
const id = (kind, value) => `${kind}:${sha(value).slice(0, 20)}`;
const safeRel = (value) => value.split(path.sep).join("/");

export function redactSensitiveContent(value) {
  return String(value)
    .replace(
      /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g,
      "[REDACTED PRIVATE KEY]",
    )
    .replace(
      /(\b(?:api[_-]?key|api[_-]?token|client[_-]?secret|password|passwd|secret|token|access[_-]?token|refresh[_-]?token|authorization)\b\s*[:=]\s*)(["'])(.*?)\2/gi,
      "$1$2[REDACTED]$2",
    )
    .replace(
      /(\b(?:api[_-]?key|api[_-]?token|client[_-]?secret|password|passwd|secret|token|access[_-]?token|refresh[_-]?token|authorization)\b\s*[:=]\s*)[^\s"',;)}]+/gi,
      "$1[REDACTED]",
    )
    .replace(/\bBearer\s+[A-Za-z0-9._~+/-]+=*/gi, "Bearer [REDACTED]")
    .replace(/\bAKIA[0-9A-Z]{16}\b/g, "[REDACTED AWS KEY]");
}

function relevantExcerpt(source, terms, maxChars, preferredRanges = []) {
  const exactRanges = preferredRanges
    .filter(
      (range) =>
        Number.isInteger(range.startOffset) &&
        Number.isInteger(range.endOffset) &&
        range.startOffset >= 0 &&
        range.endOffset > range.startOffset &&
        range.endOffset <= source.length,
    )
    .slice(0, 5);
  if (exactRanges.length) {
    let excerpt = "";
    const sourceRanges = [];
    for (const range of exactRanges) {
      const snippet = redactSensitiveContent(
        source.slice(range.startOffset, range.endOffset),
      );
      const separator = excerpt ? "\n…\n" : "";
      if (
        !snippet ||
        excerpt.length + separator.length + snippet.length > maxChars
      )
        continue;
      excerpt += separator + snippet;
      sourceRanges.push({
        startLine: source.slice(0, range.startOffset).split("\n").length,
        endLine: source.slice(0, range.endOffset).split("\n").length,
      });
    }
    if (excerpt)
      return {
        text: excerpt,
        sourceRanges,
        selectionMode: "exact_ast_declaration_slices",
      };
  }
  const safe = redactSensitiveContent(source);
  const lines = safe.split("\n");
  const matches = [];
  for (let index = 0; index < lines.length; index++) {
    const lower = lines[index].toLowerCase();
    if (terms.some((term) => lower.includes(term))) matches.push(index);
  }
  const chosen = new Set();
  for (const range of preferredRanges.slice(0, 5)) {
    const start = Math.max(0, Number(range.startLine || 1) - 2);
    const end = Math.min(
      lines.length - 1,
      Number(range.endLine || range.startLine || 1),
    );
    for (let line = start; line <= end; line++) chosen.add(line);
  }
  for (const index of matches.slice(0, 40)) {
    for (
      let line = Math.max(0, index - 2);
      line <= Math.min(lines.length - 1, index + 2);
      line++
    )
      chosen.add(line);
  }
  if (!chosen.size)
    for (let line = 0; line < Math.min(lines.length, 30); line++)
      chosen.add(line);
  const ordered = [...chosen].sort((a, b) => a - b);
  let excerpt = "";
  let previous = -2;
  const sourceRanges = [];
  for (const index of ordered) {
    const separator = excerpt ? (index === previous + 1 ? "\n" : "\n…\n") : "";
    const next = separator + lines[index];
    if (excerpt.length + next.length > maxChars) break;
    excerpt += next;
    const lineNumber = index + 1;
    const lastRange = sourceRanges[sourceRanges.length - 1];
    if (lastRange && lastRange.endLine === lineNumber - 1)
      lastRange.endLine = lineNumber;
    else sourceRanges.push({ startLine: lineNumber, endLine: lineNumber });
    previous = index;
  }
  return { text: excerpt, sourceRanges, selectionMode: "keyword_line_windows" };
}

function atomicWrite(file, content) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temp = `${file}.${process.pid}.${crypto.randomBytes(5).toString("hex")}.tmp`;
  const fd = fs.openSync(temp, "wx", 0o600);
  try {
    fs.writeFileSync(fd, content, "utf8");
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  try {
    fs.renameSync(temp, file);
    try {
      const dirFd = fs.openSync(path.dirname(file), "r");
      try {
        fs.fsyncSync(dirFd);
      } finally {
        fs.closeSync(dirFd);
      }
    } catch {}
  } finally {
    try {
      if (fs.existsSync(temp)) fs.unlinkSync(temp);
    } catch {}
  }
}

const LOCK_STALE_MIN_AGE_MS = 2 * 60 * 1000;

function inspectLockFile(file) {
  let fd;
  try {
    const before = fs.lstatSync(file);
    if (!before.isFile() || before.isSymbolicLink()) return null;
    fd = fs.openSync(
      file,
      fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0),
    );
    const opened = fs.fstatSync(fd);
    if (
      !opened.isFile() ||
      opened.dev !== before.dev ||
      opened.ino !== before.ino
    )
      return null;
    const metadata = JSON.parse(fs.readFileSync(fd, "utf8"));
    return {
      metadata,
      dev: opened.dev,
      ino: opened.ino,
      mtimeMs: opened.mtimeMs,
    };
  } catch {
    return null;
  } finally {
    if (fd !== undefined)
      try {
        fs.closeSync(fd);
      } catch {}
  }
}

function sameLockFile(left, right) {
  return Boolean(
    left && right && left.dev === right.dev && left.ino === right.ino,
  );
}

function isRecoverableStaleLock(lock) {
  if (!lock || lock.metadata?.hostname !== os.hostname()) return false;
  const pid = Number(lock.metadata.pid);
  const startedAt = Date.parse(lock.metadata.startedAt || "");
  if (!Number.isSafeInteger(pid) || pid < 1 || !Number.isFinite(startedAt))
    return false;
  if (Date.now() - startedAt < LOCK_STALE_MIN_AGE_MS) return false;
  try {
    process.kill(pid, 0);
    return false;
  } catch (error) {
    return error.code === "ESRCH";
  }
}

function recoverStaleLock(lockPath) {
  const recoveryPath = lockPath + ".recovery";
  const original = inspectLockFile(lockPath);
  if (!original) {
    const abandonedRecovery = inspectLockFile(recoveryPath);
    if (isRecoverableStaleLock(abandonedRecovery))
      try {
        fs.unlinkSync(recoveryPath);
      } catch {}
    return false;
  }
  if (!isRecoverableStaleLock(original)) return false;
  try {
    fs.linkSync(lockPath, recoveryPath);
  } catch (error) {
    if (error.code !== "EEXIST") return false;
    const recovery = inspectLockFile(recoveryPath);
    const current = inspectLockFile(lockPath);
    if (!isRecoverableStaleLock(recovery)) return false;
    if (sameLockFile(recovery, current)) {
      fs.unlinkSync(lockPath);
      fs.unlinkSync(recoveryPath);
      return true;
    }
    try {
      fs.unlinkSync(recoveryPath);
    } catch {}
    return false;
  }

  const linked = inspectLockFile(recoveryPath);
  const current = inspectLockFile(lockPath);
  if (
    !sameLockFile(original, linked) ||
    !sameLockFile(original, current) ||
    !isRecoverableStaleLock(current)
  ) {
    if (sameLockFile(original, linked))
      try {
        fs.unlinkSync(recoveryPath);
      } catch {}
    return false;
  }
  try {
    fs.unlinkSync(lockPath);
    fs.unlinkSync(recoveryPath);
    return true;
  } catch {
    if (sameLockFile(original, inspectLockFile(recoveryPath)))
      try {
        fs.unlinkSync(recoveryPath);
      } catch {}
    return false;
  }
}

function withLock(lockPath, fn) {
  fs.mkdirSync(path.dirname(lockPath), { recursive: true });
  let fd;
  try {
    fd = fs.openSync(lockPath, "wx", 0o600);
  } catch (error) {
    if (error.code !== "EEXIST") throw error;
    recoverStaleLock(lockPath);
    try {
      fd = fs.openSync(lockPath, "wx", 0o600);
    } catch (retryError) {
      if (retryError.code === "EEXIST")
        throw new Error(
          "INTELLIGENCE_INDEX_LOCKED: another index operation may be active or the lock is not safely recoverable",
        );
      throw retryError;
    }
  }
  const ownedStat = fs.fstatSync(fd);
  try {
    fs.writeSync(
      fd,
      JSON.stringify({
        pid: process.pid,
        hostname: os.hostname(),
        startedAt: new Date().toISOString(),
      }),
    );
    fs.fsyncSync(fd);
    return fn();
  } finally {
    try {
      fs.closeSync(fd);
    } finally {
      try {
        const current = fs.lstatSync(lockPath);
        if (
          current.isFile() &&
          !current.isSymbolicLink() &&
          current.dev === ownedStat.dev &&
          current.ino === ownedStat.ino
        )
          fs.unlinkSync(lockPath);
      } catch {}
    }
  }
}

function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return null;
  }
}

const EDGE_KINDS = new Set([
  "DECLARES",
  "IMPORTS",
  "CALLS",
  "REFERENCES",
  "EXPOSES",
  "CONFIGURED_BY",
  "DEFINES",
  "PUBLISHES",
  "CONSUMES",
  "DEPENDS_ON",
  "DOCUMENTS",
  "LINKS_TO",
  "REFERENCES_LEDGER_RECORD",
]);
const escapeRegexSegment = (value) =>
  [...value]
    .map((character) =>
      "\\.^$|?*+()[]{}".includes(character) ? "\\" + character : character,
    )
    .join("");
const normalizeContractType = (value) =>
  String(value || "")
    .trim()
    .replace(
      /^(?:Promise|PromiseLike|Observable|Array|ReadonlyArray)\s*<([\s\S]+)>$/,
      "$1",
    )
    .trim();
const CONFIDENCE_LEVELS = new Set(["high", "medium", "low", "unknown"]);

export function validateCodeGraph(graph) {
  const errors = [];
  if (
    !graph ||
    typeof graph !== "object" ||
    graph.schemaVersion !== SCHEMA_VERSION
  )
    errors.push("unsupported schema version");
  for (const field of [
    "nodes",
    "edges",
    "files",
    "symbols",
    "frameworkFacts",
    "documentationFiles",
    "warnings",
    "dataFlows",
    "validationFacts",
  ]) {
    if (!Array.isArray(graph?.[field]))
      errors.push(field + " must be an array");
  }
  if (errors.length) return { valid: false, errors };
  if (
    graph.runtimeEvidence &&
    (!Array.isArray(graph.runtimeEvidence.files) ||
      !Array.isArray(graph.runtimeEvidence.routes) ||
      typeof graph.runtimeEvidence.reportHash !== "string" ||
      !graph.runtimeEvidence.reportPath ||
      path.isAbsolute(graph.runtimeEvidence.reportPath) ||
      graph.runtimeEvidence.reportPath.split(/[\\\\/]/).includes(".."))
  )
    errors.push("runtime evidence has an invalid shape or unsafe report path");
  for (const flow of graph.dataFlows || []) {
    if (
      !flow ||
      typeof flow.file !== "string" ||
      path.isAbsolute(flow.file) ||
      flow.file.split(/[\\\\/]/).includes("..") ||
      !flow.sink ||
      !Array.isArray(flow.source)
    )
      errors.push("invalid static data-flow record");
  }
  const nodeIds = new Set();
  for (const node of graph.nodes) {
    if (!node || typeof node.id !== "string" || !node.id) {
      errors.push("node has no stable id");
      continue;
    }
    if (nodeIds.has(node.id)) errors.push("duplicate node id: " + node.id);
    nodeIds.add(node.id);
    if (
      node.file &&
      (path.isAbsolute(node.file) || node.file.split(/[\\\\/]/).includes(".."))
    )
      errors.push("unsafe node file path: " + node.file);
  }
  const edgeIds = new Set();
  for (const edge of graph.edges) {
    if (!edge || typeof edge.id !== "string" || !edge.id) {
      errors.push("edge has no stable id");
      continue;
    }
    if (edgeIds.has(edge.id))
      errors.push(
        "duplicate edge id: " +
          edge.id +
          " (" +
          JSON.stringify({
            from: edge.from,
            to: edge.to,
            kind: edge.kind,
            evidence: edge.evidence,
          }) +
          ")",
      );
    edgeIds.add(edge.id);
    if (!EDGE_KINDS.has(edge.kind))
      errors.push("unsupported edge kind: " + edge.kind);
    if (!nodeIds.has(edge.from) || !nodeIds.has(edge.to))
      errors.push("edge endpoint missing: " + edge.id);
    if (!CONFIDENCE_LEVELS.has(edge.confidence))
      errors.push("invalid edge confidence: " + edge.id);
    if (typeof edge.evidence !== "string" || !edge.evidence)
      errors.push("edge evidence missing: " + edge.id);
  }
  for (const file of graph.files) {
    if (
      !file.path ||
      path.isAbsolute(file.path) ||
      file.path.split(/[\\\\/]/).includes("..")
    )
      errors.push("unsafe source file path");
    if (!/^[a-f0-9]{64}$/i.test(file.hash || ""))
      errors.push("invalid source hash: " + file.path);
  }
  for (const doc of graph.documentationFiles) {
    if (
      !doc.path ||
      path.isAbsolute(doc.path) ||
      doc.path.split(/[\\\\/]/).includes("..")
    )
      errors.push("unsafe documentation path");
    if (!/^[a-f0-9]{64}$/i.test(doc.hash || ""))
      errors.push("invalid documentation hash: " + doc.path);
  }
  return { valid: errors.length === 0, errors };
}

function git(root, args) {
  const result = spawnSync("git", args, {
    cwd: root,
    encoding: "utf8",
    windowsHide: true,
    maxBuffer: 8 * 1024 * 1024,
  });
  return result.error || result.status !== 0
    ? null
    : String(result.stdout || "").trimEnd();
}

function gitStatusPaths(output) {
  return String(output || "")
    .split(/\r?\n/)
    .filter(Boolean)
    .map((line) => {
      let rel = line.slice(3).trim();
      const renameIndex = rel.lastIndexOf(" -> ");
      if (renameIndex >= 0) rel = rel.slice(renameIndex + 4);
      if (rel.startsWith('"') && rel.endsWith('"')) {
        try {
          rel = JSON.parse(rel);
        } catch {}
      }
      return safeRel(rel);
    })
    .filter((rel) => rel && !rel.startsWith("../") && !SECRET_PATH.test(rel));
}

function isInsideRoot(root, candidate) {
  const rel = path.relative(root, path.resolve(candidate));
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

function readSafeRepoFile(root, rel, maxBytes = 1024 * 1024) {
  if (SECRET_PATH.test(rel)) return null;
  const absolute = path.resolve(root, rel);
  if (!isInsideRoot(root, absolute)) return null;
  try {
    const stat = fs.lstatSync(absolute);
    if (!stat.isFile() || stat.isSymbolicLink() || stat.size > maxBytes)
      return null;
    return fs.readFileSync(absolute, "utf8");
  } catch {
    return null;
  }
}

function loadCompilerOptions(root) {
  const defaults = {
    allowJs: true,
    moduleResolution: ts.ModuleResolutionKind.Bundler,
    target: ts.ScriptTarget.Latest,
  };
  const warnings = [];
  const cache = new Map();
  const active = new Set();
  const projectReferenceCache = new Set();
  const extendsHost = createSafeResolutionHost(root);
  const isSafeConfigPath = (candidate) => {
    const relative = path.relative(root, candidate);
    if (!relative || relative.startsWith("..") || path.isAbsolute(relative))
      return false;
    let current = root;
    const parts = relative.split(path.sep);
    try {
      for (let index = 0; index < parts.length; index++) {
        current = path.join(current, parts[index]);
        const stat = fs.lstatSync(current);
        if (stat.isSymbolicLink()) return false;
        if (index < parts.length - 1 && !stat.isDirectory()) return false;
        if (index === parts.length - 1 && !stat.isFile()) return false;
      }
      return true;
    } catch {
      return false;
    }
  };
  const resolvePackageConfig = (fromAbsolute, specifier) => {
    const parts = specifier.split("/");
    const packageName = specifier.startsWith("@")
      ? parts.slice(0, 2).join("/")
      : parts[0];
    if (!packageName || (specifier.startsWith("@") && parts.length < 2))
      return null;
    const subpath = parts.slice(packageName.split("/").length).join("/");
    let directory = path.dirname(fromAbsolute);
    let packageRoot = null;
    while (isInsideRoot(root, directory)) {
      try {
        const real = fs.realpathSync(
          path.join(directory, "node_modules", ...packageName.split("/")),
        );
        if (isInsideRoot(root, real) && fs.statSync(real).isDirectory()) {
          packageRoot = real;
          break;
        }
      } catch {}
      const parent = path.dirname(directory);
      if (parent === directory || !isInsideRoot(root, parent)) break;
      directory = parent;
    }
    if (!packageRoot) return null;
    const manifestRel = safeRel(
      path.relative(root, path.join(packageRoot, "package.json")),
    );
    const manifestSource = readSafeRepoFile(root, manifestRel, 256 * 1024);
    if (manifestSource === null) return null;
    let manifest;
    try {
      manifest = JSON.parse(manifestSource);
    } catch {
      return null;
    }
    let targets = [];
    if (subpath) {
      const exportKey = "./" + subpath;
      if (manifest.exports !== undefined) {
        if (
          !manifest.exports ||
          typeof manifest.exports !== "object" ||
          !Object.hasOwn(manifest.exports, exportKey)
        )
          return null;
        targets = selectPackageExportTargets(
          manifest.exports[exportKey],
          null,
          "import",
        );
      } else targets = ["./" + subpath];
    } else {
      const exportsField = manifest.exports;
      if (
        exportsField &&
        typeof exportsField === "object" &&
        Object.hasOwn(exportsField, ".")
      ) {
        targets = selectPackageExportTargets(exportsField["."], null, "import");
      } else if (typeof exportsField === "string") targets = [exportsField];
      if (!targets.length && typeof manifest.tsconfig === "string")
        targets = [manifest.tsconfig];
      if (
        !targets.length &&
        typeof manifest.main === "string" &&
        path.extname(manifest.main).toLowerCase() === ".json"
      )
        targets = [manifest.main];
      if (!targets.length) targets = ["./tsconfig.json"];
    }
    for (const target of targets) {
      if (typeof target !== "string" || !target.startsWith("./")) continue;
      const candidate = path.resolve(packageRoot, target);
      if (
        !isInsideRoot(packageRoot, candidate) ||
        path.extname(candidate).toLowerCase() !== ".json" ||
        !isSafeConfigPath(candidate)
      )
        continue;
      const rel = safeRel(path.relative(root, candidate));
      if (readSafeRepoFile(root, rel, 256 * 1024) !== null)
        return { path: rel };
    }
    return null;
  };
  const resolveExtends = (fromPath, value) => {
    if (typeof value !== "string" || !value.trim())
      return { error: "tsconfig extends entries must be non-empty strings." };
    const fromAbsolute = path.join(root, fromPath);
    let candidates = [];
    if (value.startsWith(".") || path.isAbsolute(value)) {
      const base = path.resolve(path.dirname(fromAbsolute), value);
      if (!isInsideRoot(root, base))
        return {
          error: "tsconfig extends escapes the repository boundary: " + value,
        };
      candidates =
        path.extname(base).toLowerCase() === ".json"
          ? [base]
          : [base + ".json", path.join(base, "tsconfig.json")];
    } else {
      const resolved = ts.resolveModuleName(
        value,
        fromAbsolute,
        {
          moduleResolution: ts.ModuleResolutionKind.Node10,
          resolveJsonModule: true,
          allowJs: false,
        },
        extendsHost,
      ).resolvedModule?.resolvedFileName;
      if (resolved) candidates = [path.resolve(resolved)];
      const packageConfig = resolvePackageConfig(fromAbsolute, value);
      if (packageConfig) candidates.push(path.join(root, packageConfig.path));
    }
    for (const candidate of candidates) {
      if (!isInsideRoot(root, candidate)) continue;
      const rel = safeRel(path.relative(root, candidate));
      if (
        path.extname(candidate).toLowerCase() !== ".json" ||
        !isSafeConfigPath(candidate)
      )
        continue;
      const source = readSafeRepoFile(root, rel, 256 * 1024);
      if (source !== null) return { path: rel };
    }
    return {
      error:
        "Unable to resolve a safe repository-local tsconfig extends target (relative or installed package): " +
        value,
    };
  };
  const load = (rel, depth = 0) => {
    if (cache.has(rel)) return cache.get(rel);
    if (depth > 8) {
      warnings.push(rel + ": tsconfig extends depth exceeds the limit of 8.");
      return { options: {}, configFiles: [] };
    }
    if (active.has(rel)) {
      warnings.push(rel + ": circular tsconfig extends reference detected.");
      return { options: {}, configFiles: [] };
    }
    const absolute = path.join(root, rel);
    const source = isSafeConfigPath(absolute)
      ? readSafeRepoFile(root, rel, 256 * 1024)
      : null;
    if (source === null) {
      warnings.push(
        rel + ": config is missing, unsafe, or exceeds the 256 KiB limit.",
      );
      return { options: {}, configFiles: [] };
    }
    active.add(rel);
    try {
      const absolute = path.join(root, rel);
      const parsed = ts.parseConfigFileTextToJson(absolute, source);
      if (parsed.error) {
        warnings.push(
          rel +
            ": " +
            ts.flattenDiagnosticMessageText(parsed.error.messageText, " "),
        );
        return { options: {}, configFiles: [rel] };
      }
      const config = parsed.config || {};
      const inherited = {};
      const extendsEntries =
        config.extends === undefined
          ? []
          : Array.isArray(config.extends)
            ? config.extends
            : [config.extends];
      const configFiles = [];
      for (const entry of extendsEntries) {
        const target = resolveExtends(rel, entry);
        if (target.error) {
          warnings.push(rel + ": " + target.error);
          continue;
        }
        const parent = load(target.path, depth + 1);
        Object.assign(inherited, parent.options);
        configFiles.push(...parent.configFiles);
      }
      const converted = ts.convertCompilerOptionsFromJson(
        config.compilerOptions || {},
        path.dirname(absolute),
        absolute,
      );
      warnings.push(
        ...converted.errors.map(
          (diagnostic) =>
            rel +
            ": " +
            ts.flattenDiagnosticMessageText(diagnostic.messageText, " "),
        ),
      );
      Object.assign(inherited, converted.options);
      const projectReferences = [];
      for (const reference of Array.isArray(config.references)
        ? config.references
        : []) {
        if (
          !reference ||
          typeof reference.path !== "string" ||
          !reference.path.trim()
        ) {
          warnings.push(
            rel + ": ignored a project reference without a valid path.",
          );
          continue;
        }
        const referenceBase = path.resolve(
          path.dirname(absolute),
          reference.path,
        );
        if (!isInsideRoot(root, referenceBase)) {
          warnings.push(
            rel +
              ": project reference escapes the repository boundary: " +
              reference.path,
          );
          continue;
        }
        let referenceConfig = referenceBase;
        try {
          const stat = fs.lstatSync(referenceBase);
          if (stat.isSymbolicLink()) throw new Error("symlink");
          if (stat.isDirectory())
            referenceConfig = path.join(referenceBase, "tsconfig.json");
        } catch {
          if (path.extname(referenceBase).toLowerCase() !== ".json")
            referenceConfig = path.join(referenceBase, "tsconfig.json");
        }
        const referenceRel = safeRel(path.relative(root, referenceConfig));
        if (
          !isSafeConfigPath(referenceConfig) ||
          !readSafeRepoFile(root, referenceRel, 256 * 1024)
        ) {
          warnings.push(
            rel +
              ": project reference is missing, unsafe, or unreadable: " +
              reference.path,
          );
          continue;
        }
        projectReferenceCache.add(referenceConfig);
        const referenced = load(referenceRel, depth + 1);
        configFiles.push(...referenced.configFiles);
        projectReferences.push({
          path: referenceConfig,
          ...(reference.prepend === true ? { prepend: true } : {}),
          ...(reference.circular === true ? { circular: true } : {}),
        });
      }
      const result = {
        options: inherited,
        configFiles: [...new Set([...configFiles, rel])],
        projectReferences,
      };
      cache.set(rel, result);
      return result;
    } finally {
      active.delete(rel);
    }
  };
  const configPath = path.join(root, "tsconfig.json");
  const source = readSafeRepoFile(root, "tsconfig.json", 256 * 1024);
  if (source === null) {
    try {
      fs.lstatSync(configPath);
      return {
        options: defaults,
        warnings: [
          "tsconfig.json exists but is not a safe regular file within the repository.",
        ],
        configFiles: [],
      };
    } catch {
      return { options: defaults, warnings, configFiles: [] };
    }
  }
  const loaded = load("tsconfig.json");
  return {
    options: { ...defaults, ...loaded.options },
    warnings,
    configFiles: loaded.configFiles,
    projectReferences: loaded.projectReferences || [],
    allProjectReferences: [...projectReferenceCache]
      .map((reference) => safeRel(path.relative(root, reference)))
      .sort(),
  };
}

function createSafeResolutionHost(root) {
  const safeStat = (candidate) => {
    if (!isInsideRoot(root, candidate)) return null;
    try {
      const stat = fs.lstatSync(candidate);
      if (stat.isSymbolicLink()) {
        const real = fs.realpathSync(candidate);
        if (!isInsideRoot(root, real)) return null;
        return fs.statSync(real);
      }
      return stat;
    } catch {
      return null;
    }
  };
  return {
    fileExists(candidate) {
      const stat = safeStat(candidate);
      return Boolean(stat?.isFile());
    },
    readFile(candidate) {
      const stat = safeStat(candidate);
      if (!stat?.isFile() || stat.size > 1024 * 1024) return undefined;
      try {
        return fs.readFileSync(candidate, "utf8");
      } catch {
        return undefined;
      }
    },
    directoryExists(candidate) {
      const stat = safeStat(candidate);
      return Boolean(stat?.isDirectory());
    },
    getDirectories(candidate) {
      const stat = safeStat(candidate);
      if (!stat?.isDirectory()) return [];
      try {
        return fs
          .readdirSync(candidate, { withFileTypes: true })
          .filter((entry) => entry.isDirectory() && !entry.isSymbolicLink())
          .map((entry) => path.join(candidate, entry.name));
      } catch {
        return [];
      }
    },
    realpath(candidate) {
      if (!isInsideRoot(root, candidate)) return candidate;
      try {
        const real = fs.realpathSync(candidate);
        return isInsideRoot(root, real) ? real : candidate;
      } catch {
        return candidate;
      }
    },
    getCurrentDirectory() {
      return root;
    },
    useCaseSensitiveFileNames: true,
  };
}

function selectPackageExportTargets(value, wildcard, mode) {
  if (typeof value === "string")
    return [wildcard === null ? value : value.replaceAll("*", wildcard)];
  if (Array.isArray(value))
    return value.flatMap((entry) =>
      selectPackageExportTargets(entry, wildcard, mode),
    );
  if (!value || typeof value !== "object") return [];
  const subpathKeys = Object.keys(value).filter((key) => key.startsWith("."));
  if (subpathKeys.length) {
    if (wildcard === null && value["."] !== undefined)
      return selectPackageExportTargets(value["."], null, mode);
    const matches = subpathKeys
      .filter((key) => key.includes("*"))
      .map((key) => {
        const star = key.indexOf("*");
        const prefix = key.slice(0, star);
        const suffix = key.slice(star + 1);
        return wildcard !== null &&
          wildcard.startsWith(prefix) &&
          wildcard.endsWith(suffix)
          ? {
              key,
              wildcard: wildcard.slice(
                prefix.length,
                wildcard.length - suffix.length || undefined,
              ),
              specificity: prefix.length + suffix.length,
            }
          : null;
      })
      .filter(Boolean)
      .sort(
        (a, b) => b.specificity - a.specificity || b.key.length - a.key.length,
      );
    if (!matches.length) return [];
    return selectPackageExportTargets(
      value[matches[0].key],
      matches[0].wildcard,
      mode,
    );
  }
  const conditions =
    mode === "require"
      ? ["require", "node", "default", "import"]
      : ["import", "node", "default", "require"];
  for (const condition of conditions) {
    if (Object.hasOwn(value, condition)) {
      const selected = selectPackageExportTargets(
        value[condition],
        wildcard,
        mode,
      );
      if (selected.length) return selected;
    }
  }
  return [];
}

function resolveWorkspacePackageExport(
  root,
  containingFile,
  specifier,
  sourcePaths,
  mode = "import",
) {
  if (
    !specifier ||
    specifier.startsWith(".") ||
    specifier.startsWith("/") ||
    specifier.startsWith("#")
  )
    return null;
  const parts = specifier.split("/");
  const packageName = specifier.startsWith("@")
    ? parts.slice(0, 2).join("/")
    : parts[0];
  if (!packageName || (specifier.startsWith("@") && parts.length < 2))
    return null;
  const subpathParts = parts.slice(packageName.split("/").length);
  const subpath = subpathParts.length ? "./" + subpathParts.join("/") : ".";
  let directory = path.dirname(containingFile);
  let packageRoot = null;
  while (isInsideRoot(root, directory)) {
    const candidate = path.join(
      directory,
      "node_modules",
      ...packageName.split("/"),
    );
    try {
      const real = fs.realpathSync(candidate);
      const stat = fs.statSync(real);
      if (isInsideRoot(root, real) && stat.isDirectory()) {
        packageRoot = real;
        break;
      }
    } catch {}
    const parent = path.dirname(directory);
    if (parent === directory || !isInsideRoot(root, parent)) break;
    directory = parent;
  }
  if (!packageRoot) return null;
  const manifestPath = path.join(packageRoot, "package.json");
  const manifestRel = safeRel(path.relative(root, manifestPath));
  const manifestSource = readSafeRepoFile(root, manifestRel, 256 * 1024);
  if (manifestSource === null) return null;
  let manifest;
  try {
    manifest = JSON.parse(manifestSource);
  } catch {
    return null;
  }
  const exportsField = manifest.exports;
  if (exportsField === undefined) return null;
  let exportValue = exportsField;
  let wildcard = null;
  if (
    exportsField &&
    typeof exportsField === "object" &&
    !Array.isArray(exportsField)
  ) {
    const keys = Object.keys(exportsField);
    if (keys.some((key) => key.startsWith("."))) {
      if (Object.hasOwn(exportsField, subpath))
        exportValue = exportsField[subpath];
      else {
        const patterns = keys
          .filter((key) => key.includes("*"))
          .map((key) => {
            const star = key.indexOf("*");
            const prefix = key.slice(0, star);
            const suffix = key.slice(star + 1);
            if (!subpath.startsWith(prefix) || !subpath.endsWith(suffix))
              return null;
            const value = subpath.slice(
              prefix.length,
              subpath.length - suffix.length || undefined,
            );
            return { key, value, specificity: prefix.length + suffix.length };
          })
          .filter(Boolean)
          .sort(
            (a, b) =>
              b.specificity - a.specificity || b.key.length - a.key.length,
          );
        if (!patterns.length) return null;
        exportValue = exportsField[patterns[0].key];
        wildcard = patterns[0].value;
      }
    } else if (subpath !== ".") return null;
  } else if (subpath !== ".") return null;
  const targets = selectPackageExportTargets(exportValue, wildcard, mode);
  for (const target of targets) {
    if (!target || !target.startsWith("./")) continue;
    const absolute = path.resolve(packageRoot, target);
    if (!isInsideRoot(packageRoot, absolute) || !isInsideRoot(root, absolute))
      continue;
    const extension = path.extname(absolute).toLowerCase();
    const candidates = [absolute];
    if (extension === ".js")
      candidates.push(
        absolute.slice(0, -3) + ".ts",
        absolute.slice(0, -3) + ".tsx",
        absolute.slice(0, -3) + ".d.ts",
      );
    else if (extension === ".mjs")
      candidates.push(absolute.slice(0, -4) + ".mts");
    else if (extension === ".cjs")
      candidates.push(absolute.slice(0, -4) + ".cts");
    else if (!extension)
      candidates.push(
        ...[
          ".ts",
          ".tsx",
          ".mts",
          ".cts",
          ".js",
          "/index.ts",
          "/index.tsx",
          "/index.js",
        ].map((suffix) => absolute + suffix),
      );
    for (const candidate of candidates) {
      const rel = safeRel(path.relative(root, candidate));
      if (!sourcePaths.has(rel) || !isInsideRoot(packageRoot, candidate))
        continue;
      const content = readSafeRepoFile(root, rel, 2 * 1024 * 1024);
      if (content !== null) return rel;
    }
  }
  return null;
}

function resolveImport(
  root,
  from,
  specifier,
  compilerOptions,
  resolutionHost,
  sourcePaths,
  mode = "import",
) {
  const containingFile = path.resolve(root, from);
  const workspaceExport = resolveWorkspacePackageExport(
    root,
    containingFile,
    specifier,
    sourcePaths,
    mode,
  );
  if (workspaceExport) return workspaceExport;
  const result = ts.resolveModuleName(
    specifier,
    containingFile,
    compilerOptions,
    resolutionHost,
  ).resolvedModule;
  if (result) {
    const resolved = path.resolve(result.resolvedFileName);
    if (isInsideRoot(root, resolved)) {
      const rel = safeRel(path.relative(root, resolved));
      if (
        !rel.startsWith("../") &&
        !path.isAbsolute(rel) &&
        !SECRET_PATH.test(rel) &&
        sourcePaths.has(rel)
      )
        return rel;
    }
  }
  return null;
}

function lineAt(source, offset) {
  return source.slice(0, offset).split("\n").length;
}

function isPathAlias(specifier, compilerOptions) {
  return Object.keys(compilerOptions.paths || {}).some((pattern) => {
    const wildcard = pattern.indexOf("*");
    if (wildcard < 0) return specifier === pattern;
    return (
      specifier.startsWith(pattern.slice(0, wildcard)) &&
      specifier.endsWith(pattern.slice(wildcard + 1))
    );
  });
}

function parseSource(
  root,
  rel,
  source,
  compilerOptions,
  resolutionHost,
  sourcePaths,
) {
  const scriptKind = /\.tsx$/i.test(rel)
    ? ts.ScriptKind.TSX
    : /\.jsx$/i.test(rel)
      ? ts.ScriptKind.JSX
      : /\.tsx?$/.test(rel)
        ? ts.ScriptKind.TS
        : ts.ScriptKind.JS;
  const sourceFile = ts.createSourceFile(
    rel,
    source,
    ts.ScriptTarget.Latest,
    true,
    scriptKind,
  );
  const fileId = id("file", rel);
  const symbols = [];
  const edges = [];
  const imports = [];
  const frameworkFacts = extractFrameworkFacts(ts, sourceFile, rel);
  const calls = [];
  const seenImports = new Set();
  const addSymbol = (node, nameNode, kind) => {
    if (!nameNode) return;
    const name = nameNode.getText(sourceFile);
    if (!name || name === "default") return;
    const start = node.getStart(sourceFile);
    const symbolId = id("symbol", rel + "#" + kind + "#" + name + "#" + start);
    const position = sourceFile.getLineAndCharacterOfPosition(start);
    const endLine =
      sourceFile.getLineAndCharacterOfPosition(node.getEnd()).line + 1;
    symbols.push({
      id: symbolId,
      kind,
      name,
      file: rel,
      line: position.line + 1,
      endLine,
      start,
      end: node.getEnd(),
      evidence: "typescript_ast",
      confidence: "high",
    });
    edges.push({
      id: id("edge", fileId + "|DECLARES|" + symbolId),
      from: fileId,
      to: symbolId,
      kind: "DECLARES",
      evidence: "typescript_ast",
      confidence: "high",
    });
  };
  const addImport = (specifierNode, node) => {
    if (!specifierNode || !ts.isStringLiteralLike(specifierNode)) return;
    const specifier = specifierNode.text;
    if (!specifier || SECRET_PATH.test(specifier)) return;
    const line =
      sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile)).line +
      1;
    const key = specifier + ":" + line;
    if (seenImports.has(key)) return;
    seenImports.add(key);
    const mode =
      ts.isCallExpression(node) &&
      ts.isIdentifier(node.expression) &&
      node.expression.text === "require"
        ? "require"
        : "import";
    const target = resolveImport(
      root,
      rel,
      specifier,
      compilerOptions,
      resolutionHost,
      sourcePaths,
      mode,
    );
    const localImport =
      specifier.startsWith(".") ||
      isPathAlias(specifier, compilerOptions) ||
      Boolean(target);
    imports.push({
      specifier,
      target,
      line,
      kind: localImport ? "relative" : "external",
      resolved: localImport ? Boolean(target) : null,
    });
    if (target) {
      const targetId = id("file", target);
      edges.push({
        id: id("edge", fileId + "|IMPORTS|" + targetId),
        from: fileId,
        to: targetId,
        kind: "IMPORTS",
        line,
        evidence: "typescript_module_resolution",
        confidence: "high",
      });
    }
  };
  const visit = (node) => {
    if (ts.isFunctionDeclaration(node)) addSymbol(node, node.name, "function");
    else if (ts.isClassDeclaration(node)) addSymbol(node, node.name, "class");
    else if (ts.isInterfaceDeclaration(node))
      addSymbol(node, node.name, "interface");
    else if (ts.isTypeAliasDeclaration(node))
      addSymbol(node, node.name, "type");
    else if (ts.isEnumDeclaration(node)) addSymbol(node, node.name, "enum");
    else if (ts.isMethodDeclaration(node)) addSymbol(node, node.name, "method");
    else if (
      ts.isVariableDeclaration(node) &&
      node.initializer &&
      (ts.isArrowFunction(node.initializer) ||
        ts.isFunctionExpression(node.initializer))
    ) {
      addSymbol(node, node.name, "function");
    }

    if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node))
      addImport(node.moduleSpecifier, node);
    if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument))
      addImport(node.argument.literal, node);
    if (ts.isCallExpression(node)) {
      const expression = node.expression;
      if (expression.kind === ts.SyntaxKind.ImportKeyword && node.arguments[0])
        addImport(node.arguments[0], node);
      else if (
        ts.isIdentifier(expression) &&
        expression.text === "require" &&
        node.arguments[0]
      )
        addImport(node.arguments[0], node);
      let name = null;
      if (ts.isIdentifier(expression)) name = expression.text;
      else if (ts.isPropertyAccessExpression(expression))
        name = expression.name.text;
      if (name && !new Set(["require", "eval"]).has(name)) {
        const position = sourceFile.getLineAndCharacterOfPosition(
          node.getStart(sourceFile),
        );
        calls.push({
          name,
          line: position.line + 1,
          evidence: "typescript_ast_call_expression",
          confidence: "medium",
        });
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);
  const diagnostics = (sourceFile.parseDiagnostics || []).map((diagnostic) => ({
    code: diagnostic.code,
    line:
      diagnostic.file?.getLineAndCharacterOfPosition(diagnostic.start || 0)
        .line + 1 || null,
    message: ts.flattenDiagnosticMessageText(diagnostic.messageText, " "),
  }));
  return {
    file: {
      id: fileId,
      path: rel,
      hash: sha(source),
      bytes: Buffer.byteLength(source),
      language: /\\.tsx?$/.test(rel) ? "typescript" : "javascript",
    },
    symbols,
    imports,
    calls,
    edges,
    diagnostics,
    frameworkFacts,
  };
}

function sourceRecords(
  root,
  inventory,
  previousGraph = null,
  compilerOptions = {},
  resolutionHost = createSafeResolutionHost(root),
  configWarnings = [],
  forceReparseAll = false,
  modulePath = "",
) {
  const records = [];
  const warnings = [...configWarnings];
  const sourcePaths = new Set(
    inventory.files
      .filter((item) => SOURCE_EXT.has(path.extname(item.path).toLowerCase()))
      .map((item) => item.path),
  );
  const previousFiles = new Map(
    (previousGraph?.files || []).map((file) => [file.path, file]),
  );
  const previousSymbols = previousGraph?.symbols || [];
  const previousEdges = previousGraph?.edges || [];
  const currentSourcePaths = new Set(
    inventory.files
      .filter((item) => SOURCE_EXT.has(path.extname(item.path).toLowerCase()))
      .map((item) => item.path),
  );
  const previousSourcePaths = new Set(
    (previousGraph?.files || [])
      .filter((file) => SOURCE_EXT.has(path.extname(file.path).toLowerCase()))
      .map((file) => file.path),
  );
  const addedSourcePaths = [...currentSourcePaths].filter(
    (rel) => !previousSourcePaths.has(rel),
  );
  const removedSourcePaths = [...previousSourcePaths].filter(
    (rel) => !currentSourcePaths.has(rel),
  );
  const changedTargetPaths = new Set([
    ...addedSourcePaths,
    ...removedSourcePaths,
  ]);
  const dependencyInvalidated = new Set();
  if (changedTargetPaths.size) {
    for (const file of previousGraph?.files || []) {
      if (!currentSourcePaths.has(file.path)) continue;
      const imports = file.imports || [];
      const removedTargetDependency = imports.some(
        (item) =>
          item.resolved &&
          changedTargetPaths.has(item.target) &&
          removedSourcePaths.includes(item.target),
      );
      const newlyResolvableImport =
        addedSourcePaths.length > 0 &&
        imports.some(
          (item) => !item.resolved && ["local", "relative"].includes(item.kind),
        );
      if (removedTargetDependency || newlyResolvableImport)
        dependencyInvalidated.add(file.path);
    }
  }
  let parsedFiles = 0;
  let reusedFiles = 0;
  const dependencyReparsedFiles = [];
  for (const item of inventory.files) {
    const rel = item.path;
    if (
      !SOURCE_EXT.has(path.extname(rel).toLowerCase()) ||
      SECRET_PATH.test(rel)
    )
      continue;
    const absolute = path.resolve(root, rel);
    const resolved = path.relative(root, absolute);
    if (resolved.startsWith("../") || path.isAbsolute(resolved)) {
      warnings.push({ path: rel, code: "PATH_ESCAPE" });
      continue;
    }
    try {
      const stat = fs.lstatSync(absolute);
      if (
        !stat.isFile() ||
        stat.isSymbolicLink() ||
        stat.size > 2 * 1024 * 1024
      ) {
        warnings.push({ path: rel, code: "UNSUPPORTED_FILE" });
        continue;
      }
      const source = fs.readFileSync(absolute, "utf8");
      if (source.includes("\0")) {
        warnings.push({ path: rel, code: "BINARY_SOURCE" });
        continue;
      }
      const hash = sha(source);
      const old = previousFiles.get(rel);
      if (
        old?.hash === hash &&
        previousGraph?.schemaVersion === SCHEMA_VERSION &&
        !forceReparseAll &&
        !dependencyInvalidated.has(rel)
      ) {
        records.push({
          file: {
            id: old.id,
            path: rel,
            hash,
            bytes: Buffer.byteLength(source),
            language: old.language,
          },
          symbols: previousSymbols.filter((symbol) => symbol.file === rel),
          imports: old.imports || [],
          calls: old.calls || [],
          frameworkFacts: old.frameworkFacts || {
            routes: [],
            config: [],
            dataObjects: [],
            events: [],
            frameworks: [],
          },
          edges: previousEdges.filter(
            (edge) =>
              edge.from === old.id &&
              ["DECLARES", "IMPORTS"].includes(edge.kind),
          ),
        });
        reusedFiles++;
      } else {
        const treeSitterLanguage = treeSitterLanguageForPath(rel);
        records.push(
          treeSitterLanguage
            ? parseTreeSitterSource({
                root,
                rel,
                source,
                id,
                sha,
                sourcePaths,
                modulePath,
              })
            : parseSource(
                root,
                rel,
                source,
                compilerOptions,
                resolutionHost,
                sourcePaths,
              ),
        );
        if (records.at(-1).diagnostics.length)
          warnings.push(
            ...records.at(-1).diagnostics.map((diagnostic) => ({
              path: rel,
              code: "PARSE_DIAGNOSTIC",
              ...diagnostic,
            })),
          );
        parsedFiles++;
        if (dependencyInvalidated.has(rel)) dependencyReparsedFiles.push(rel);
      }
    } catch (error) {
      warnings.push({ path: rel, code: "READ_FAILED", message: error.message });
    }
  }
  return {
    records,
    warnings,
    parsedFiles,
    reusedFiles,
    dependencyReparsedFiles,
  };
}

function computeSemanticInvalidation(
  previousGraph,
  records,
  metadataUnchanged,
  compilerVersion,
) {
  const currentFiles = new Map(
    records.map((record) => [record.file.path, record.file]),
  );
  const previousFiles = (previousGraph?.files || []).filter((file) =>
    ["javascript", "typescript"].includes(file.language),
  );
  const allCurrentPaths = new Set(currentFiles.keys());
  const analyzeAll = (reason) => ({ paths: allCurrentPaths, reason });
  if (!previousGraph?.extractor?.typeChecker)
    return analyzeAll("no_previous_semantic_snapshot");
  if (previousGraph.extractor.version !== compilerVersion)
    return analyzeAll("typescript_version_changed");
  if (!metadataUnchanged)
    return analyzeAll("compiler_or_package_metadata_changed");

  const previousByPath = new Map(
    previousFiles.map((file) => [file.path, file]),
  );
  const changedPaths = new Set();
  for (const [rel, file] of currentFiles) {
    if (previousByPath.get(rel)?.hash !== file.hash) changedPaths.add(rel);
  }
  for (const rel of previousByPath.keys())
    if (!currentFiles.has(rel)) changedPaths.add(rel);
  if (!changedPaths.size)
    return { paths: new Set(), reason: "no_source_changes" };

  if ([...changedPaths].some((rel) => /\.d\.(?:ts|mts|cts)$/i.test(rel))) {
    return analyzeAll("ambient_declaration_changed");
  }

  const reverseImports = new Map();
  const addImports = (file) => {
    for (const item of file.imports || []) {
      if (!item.resolved || !item.target) continue;
      if (!reverseImports.has(item.target))
        reverseImports.set(item.target, new Set());
      reverseImports.get(item.target).add(file.path);
    }
  };
  for (const file of previousFiles) addImports(file);
  for (const record of records)
    addImports({ ...record.file, imports: record.imports });

  const paths = new Set(
    [...changedPaths].filter((rel) => allCurrentPaths.has(rel)),
  );
  const queue = [...changedPaths];
  const visited = new Set(queue);
  while (queue.length) {
    const target = queue.shift();
    for (const importer of reverseImports.get(target) || []) {
      if (visited.has(importer)) continue;
      visited.add(importer);
      if (allCurrentPaths.has(importer)) paths.add(importer);
      queue.push(importer);
    }
  }
  if ([...changedPaths].some((rel) => !previousByPath.has(rel))) {
    for (const record of records) {
      if (
        (record.imports || []).some(
          (item) => !item.resolved && ["local", "relative"].includes(item.kind),
        )
      )
        paths.add(record.file.path);
    }
  }
  return { paths, reason: "changed_sources_and_transitive_importers" };
}

function enrichWithTypeChecker(root, records, compilerOptions, options = {}) {
  const byPath = new Map(records.map((record) => [record.file.path, record]));
  const edges = [];
  const resolvedCalls = [];
  const warnings = [];
  const previousFileByPath = new Map(
    (options.previousGraph?.files || []).map((file) => [file.path, file]),
  );
  let analyzedFiles = 0;
  let reusedFiles = 0;
  const libDirectory = path.dirname(ts.getDefaultLibFilePath(compilerOptions));
  const compilerOptionsHash = sha(JSON.stringify(compilerOptions));
  const cachedProgram = typeProgramCache.get(root);
  const oldProgram =
    cachedProgram?.typescriptVersion === ts.version &&
    cachedProgram.compilerOptionsHash === compilerOptionsHash
      ? cachedProgram.program
      : undefined;
  const inTypeScriptLib = (candidate) => {
    const rel = path.relative(libDirectory, path.resolve(candidate));
    return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
  };
  const safeRead = (candidate) => {
    if (isInsideRoot(root, candidate)) {
      const rel = safeRel(path.relative(root, path.resolve(candidate)));
      const content = readSafeRepoFile(root, rel, 2 * 1024 * 1024);
      return content === null ? undefined : content;
    }
    if (inTypeScriptLib(candidate)) {
      try {
        const stat = fs.lstatSync(candidate);
        if (
          stat.isFile() &&
          !stat.isSymbolicLink() &&
          stat.size <= 4 * 1024 * 1024
        )
          return fs.readFileSync(candidate, "utf8");
      } catch {}
    }
    return undefined;
  };
  const host = ts.createCompilerHost(compilerOptions, true);
  host.fileExists = (candidate) => safeRead(candidate) !== undefined;
  host.readFile = safeRead;
  host.directoryExists = (candidate) => {
    if (!isInsideRoot(root, candidate) && !inTypeScriptLib(candidate))
      return false;
    try {
      const stat = fs.lstatSync(candidate);
      return stat.isDirectory() && !stat.isSymbolicLink();
    } catch {
      return false;
    }
  };
  host.getDirectories = (candidate) => {
    if (!isInsideRoot(root, candidate) && !inTypeScriptLib(candidate))
      return [];
    try {
      return fs
        .readdirSync(candidate, { withFileTypes: true })
        .map((entry) => path.join(candidate, entry.name))
        .filter((entryPath) => safeStat(entryPath)?.isDirectory());
    } catch {
      return [];
    }
  };
  host.realpath = (candidate) => {
    if (!isInsideRoot(root, candidate) && !inTypeScriptLib(candidate))
      return candidate;
    try {
      const real = fs.realpathSync(candidate);
      return isInsideRoot(root, real) || inTypeScriptLib(real)
        ? real
        : candidate;
    } catch {
      return candidate;
    }
  };
  host.getCurrentDirectory = () => root;
  host.resolveModuleNames = (moduleNames, containingFile) =>
    moduleNames.map(
      (name) =>
        ts.resolveModuleName(name, containingFile, compilerOptions, host)
          .resolvedModule,
    );
  host.getSourceFile = (
    fileName,
    languageVersion,
    onError,
    shouldCreateNewSourceFile,
  ) => {
    const source = safeRead(fileName);
    if (source === undefined) {
      if (onError)
        onError(
          "File is outside the permitted repository or TypeScript library boundary.",
        );
      return undefined;
    }
    const previousSourceFile = oldProgram?.getSourceFile(
      path.resolve(fileName),
    );
    if (
      !shouldCreateNewSourceFile &&
      previousSourceFile &&
      previousSourceFile.text === source
    )
      return previousSourceFile;
    return ts.createSourceFile(fileName, source, languageVersion, true);
  };
  host.getSourceFileVersion = (fileName) => {
    const source = safeRead(fileName);
    return source === undefined ? "" : sha(source);
  };

  try {
    const rootNames = records.map((record) =>
      path.resolve(root, record.file.path),
    );
    const program = ts.createProgram({
      rootNames,
      options: compilerOptions,
      host,
      oldProgram,
      projectReferences: options.projectReferences || [],
    });
    const oldSourceFiles = new Map(
      (oldProgram?.getSourceFiles() || []).map((sourceFile) => [
        path.resolve(sourceFile.fileName),
        sourceFile,
      ]),
    );
    const programReusedFiles = rootNames.filter(
      (fileName) =>
        program.getSourceFile(fileName) === oldSourceFiles.get(fileName),
    ).length;
    typeProgramCache.delete(root);
    typeProgramCache.set(root, {
      program,
      compilerOptionsHash,
      typescriptVersion: ts.version,
    });
    while (typeProgramCache.size > TYPE_PROGRAM_CACHE_LIMIT)
      typeProgramCache.delete(typeProgramCache.keys().next().value);
    const checker = program.getTypeChecker();
    const functionDeclarationKinds = new Set([
      ts.SyntaxKind.FunctionDeclaration,
      ts.SyntaxKind.FunctionExpression,
      ts.SyntaxKind.ArrowFunction,
      ts.SyntaxKind.MethodDeclaration,
      ts.SyntaxKind.Constructor,
      ts.SyntaxKind.GetAccessor,
      ts.SyntaxKind.SetAccessor,
    ]);
    const resolveFlowFunction = (callNode) => {
      let symbol = checker.getSymbolAtLocation(callNode.expression);
      if (symbol && symbol.flags & ts.SymbolFlags.Alias) {
        try {
          symbol = checker.getAliasedSymbol(symbol);
        } catch {
          return null;
        }
      }
      const candidates = (symbol?.declarations || []).filter(
        (declaration) =>
          functionDeclarationKinds.has(declaration.kind) && declaration.body,
      );
      return candidates.length === 1 ? candidates[0] : null;
    };
    const analyzeFlowFunction = (fn, propagated, depth, callStack) => {
      const targetSource = fn.getSourceFile();
      const targetRel = safeRel(path.relative(root, targetSource.fileName));
      if (!targetRel || !byPath.has(targetRel)) return [];
      return extractStaticDataFlows(ts, targetSource, targetRel, {
        seedFunction: fn,
        seedParameters: propagated,
        depth,
        callStack,
        crossFile: true,
        resolveFunction: resolveFlowFunction,
        analyzeFunction: analyzeFlowFunction,
      }).dataFlows;
    };
    for (const record of records) {
      const sourceFile = program.getSourceFile(
        path.resolve(root, record.file.path),
      );
      if (!sourceFile || !record.frameworkFacts) continue;
      const flowResult = extractStaticDataFlows(
        ts,
        sourceFile,
        record.file.path,
        {
          resolveFunction: resolveFlowFunction,
          analyzeFunction: analyzeFlowFunction,
        },
      );
      record.frameworkFacts.dataFlows = flowResult.dataFlows;
      record.frameworkFacts.validationFacts = flowResult.validationFacts;
      record.frameworkFacts.dataFlowTruncated = flowResult.truncated;
    }
    const contractTypes = [];
    let contractTypesTruncated = false;
    const contractTypeName = (declaration) =>
      declaration.name &&
      (ts.isIdentifier(declaration.name) ||
        ts.isStringLiteral(declaration.name))
        ? declaration.name.text
        : null;
    const serializeContractType = (type, depth = 0, seen = new Set()) => {
      if (!type) return { kind: "unknown" };
      if (depth >= 4) return { kind: "depth_limit" };
      if (type.flags & ts.TypeFlags.Any) return { kind: "any" };
      if (
        type.flags &
        (ts.TypeFlags.StringLiteral | ts.TypeFlags.NumberLiteral)
      )
        return { kind: "literal", value: type.value };
      if (type.flags & ts.TypeFlags.BooleanLiteral)
        return {
          kind: "literal",
          value: checker.typeToString(type) === "true",
        };
      if (type.flags & ts.TypeFlags.EnumLiteral)
        return {
          kind: "enum_literal",
          value: checker.typeToString(type).slice(0, 120),
        };
      if (type.flags & ts.TypeFlags.Unknown) return { kind: "unknown" };
      if (type.flags & ts.TypeFlags.StringLike) return { kind: "string" };
      if (type.flags & ts.TypeFlags.NumberLike) return { kind: "number" };
      if (type.flags & ts.TypeFlags.BooleanLike) return { kind: "boolean" };
      if (type.flags & ts.TypeFlags.BigIntLike) return { kind: "bigint" };
      if (type.flags & ts.TypeFlags.Null) return { kind: "null" };
      if (type.flags & ts.TypeFlags.Undefined) return { kind: "undefined" };
      if (type.flags & ts.TypeFlags.Union)
        return {
          kind: "union",
          variants: type.types
            .slice(0, 12)
            .map((item) => serializeContractType(item, depth + 1, seen)),
        };
      if (type.flags & ts.TypeFlags.Intersection)
        return {
          kind: "intersection",
          variants: type.types
            .slice(0, 12)
            .map((item) => serializeContractType(item, depth + 1, seen)),
        };
      if (checker.isArrayType(type) || checker.isTupleType(type)) {
        const args = checker.getTypeArguments(type);
        return {
          kind: "array",
          element: serializeContractType(args[0], depth + 1, seen),
        };
      }
      const symbol = type.aliasSymbol || type.getSymbol?.();
      const symbolName = symbol?.getName?.() || null;
      if (symbolName && seen.has(symbol))
        return { kind: "recursive", name: symbolName };
      const nextSeen = new Set(seen);
      if (symbol) nextSeen.add(symbol);
      const properties = checker
        .getPropertiesOfType(type)
        .filter(
          (property) =>
            property.getName() &&
            !/(secret|password|passwd|token|api[_-]?key|credential|private[_-]?key)/i.test(
              property.getName(),
            ),
        )
        .slice(0, 80)
        .map((property) => {
          const declaration =
            property.valueDeclaration || property.declarations?.[0];
          const propertyType = checker.getTypeOfSymbolAtLocation(
            property,
            declaration ||
              type.symbol?.valueDeclaration ||
              program.getSourceFiles()[0],
          );
          return {
            name: property.getName(),
            optional: Boolean(property.flags & ts.SymbolFlags.Optional),
            readonly: Boolean(
              declaration?.modifiers?.some(
                (modifier) => modifier.kind === ts.SyntaxKind.ReadonlyKeyword,
              ),
            ),
            type: serializeContractType(propertyType, depth + 1, nextSeen),
          };
        })
        .sort((a, b) => a.name.localeCompare(b.name));
      if (!properties.length)
        return {
          kind: "named",
          name: checker.typeToString(type).slice(0, 120),
        };
      return {
        kind: "object",
        properties,
        truncated: checker.getPropertiesOfType(type).length > 80,
      };
    };
    const serializeZodExpression = (expression, depth = 0) => {
      if (!expression || depth >= 6 || !ts.isCallExpression(expression))
        return { kind: "unknown" };
      const callee = expression.expression;
      const method = ts.isPropertyAccessExpression(callee)
        ? callee.name.text
        : ts.isIdentifier(callee)
          ? callee.text
          : "";
      const args = expression.arguments || [];
      const first = args[0];
      if (
        ts.isPropertyAccessExpression(callee) &&
        [
          "optional",
          "nullable",
          "nullish",
          "default",
          "array",
          "min",
          "max",
          "length",
          "email",
          "uuid",
          "url",
          "int",
          "positive",
          "nonnegative",
          "strict",
          "passthrough",
          "strip",
          "partial",
          "required",
          "readonly",
          "brand",
          "describe",
          "refine",
          "superRefine",
          "transform",
          "pipe",
          "catch",
          "extend",
          "merge",
          "pick",
          "omit",
        ].includes(method)
      ) {
        const base = serializeZodExpression(callee.expression, depth + 1);
        if (["strict", "passthrough", "strip"].includes(method))
          return { ...base, unknownKeys: method };
        if (
          ["partial", "required"].includes(method) &&
          base.kind === "object"
        ) {
          const selected =
            first && ts.isObjectLiteralExpression(first)
              ? new Set(
                  first.properties
                    .filter(ts.isPropertyAssignment)
                    .map((property) =>
                      property.name.getText().replace(/^['"]|['"]$/g, ""),
                    ),
                )
              : null;
          return {
            ...base,
            properties: base.properties.map((property) => ({
              ...property,
              optional:
                selected && !selected.has(property.name)
                  ? property.optional
                  : method === "partial",
            })),
          };
        }
        if (["readonly", "brand"].includes(method))
          return { ...base, [method]: true };
        if (method === "describe")
          return {
            ...base,
            description:
              first && ts.isStringLiteral(first)
                ? first.text.slice(0, 200)
                : null,
          };
        if (["refine", "superRefine"].includes(method))
          return {
            ...base,
            refinements: [
              ...(base.refinements || []),
              {
                kind: method,
                staticallyEvaluated: false,
              },
            ],
          };
        if (["transform", "pipe"].includes(method))
          return {
            kind: "transformed",
            input: base,
            output: "unknown_after_transform",
            staticallyEvaluated: false,
          };
        if (method === "catch") return { ...base, hasCatchFallback: true };
        if (
          ["extend", "merge", "pick", "omit"].includes(method) &&
          base.kind === "object"
        ) {
          const extra =
            method === "merge" && first
              ? serializeZodExpression(first, depth + 1)
              : null;
          const selected =
            first && ts.isObjectLiteralExpression(first)
              ? new Map(
                  first.properties
                    .filter(ts.isPropertyAssignment)
                    .map((property) => [
                      property.name.getText().replace(/^['"]|['"]$/g, ""),
                      property.initializer.kind === ts.SyntaxKind.TrueKeyword,
                    ]),
                )
              : null;
          let properties = [...base.properties];
          if (
            method === "extend" &&
            first &&
            ts.isObjectLiteralExpression(first)
          ) {
            const additions = first.properties
              .filter(
                (property) =>
                  ts.isPropertyAssignment(property) && property.name,
              )
              .map((property) => ({
                name: property.name.getText().replace(/^['"]|['"]$/g, ""),
                schema: serializeZodExpression(property.initializer, depth + 1),
              }))
              .filter(
                (property) =>
                  !/(secret|password|passwd|token|api[_-]?key|credential|private[_-]?key)/i.test(
                    property.name,
                  ),
              );
            properties = [
              ...properties.filter(
                (property) =>
                  !additions.some((item) => item.name === property.name),
              ),
              ...additions,
            ];
          } else if (method === "merge" && extra?.kind === "object") {
            properties = [
              ...properties.filter(
                (property) =>
                  !extra.properties.some((item) => item.name === property.name),
              ),
              ...extra.properties,
            ];
          } else if (selected && method === "pick") {
            properties = properties.filter(
              (property) => selected.get(property.name) === true,
            );
          } else if (selected && method === "omit") {
            properties = properties.filter(
              (property) => selected.get(property.name) !== true,
            );
          }
          return { ...base, properties };
        }
        if (method === "optional") return { ...base, optional: true };
        if (method === "nullable" || method === "nullish")
          return {
            kind: "nullable",
            schema: base,
            optional: method === "nullish",
          };
        if (method === "default")
          return {
            ...base,
            hasDefault: true,
            defaultValue:
              first &&
              (ts.isStringLiteral(first) ||
                ts.isNumericLiteral(first) ||
                first.kind === ts.SyntaxKind.TrueKeyword ||
                first.kind === ts.SyntaxKind.FalseKeyword)
                ? first.text
                : undefined,
          };
        if (method === "array") return { kind: "array", element: base };
        return { ...base, checks: [...(base.checks || []), method] };
      }
      if (method === "nativeEnum" && first) {
        let symbol = checker.getSymbolAtLocation(first);
        if (symbol && symbol.flags & ts.SymbolFlags.Alias)
          symbol = checker.getAliasedSymbol(symbol);
        const declaration = symbol?.valueDeclaration;
        if (declaration && ts.isEnumDeclaration(declaration)) {
          const values = declaration.members
            .slice(0, 50)
            .map((member) => checker.getConstantValue(member))
            .filter(
              (value) => typeof value === "string" || typeof value === "number",
            );
          return {
            kind: "enum",
            values,
            source: "typescript_enum_declaration",
          };
        }
        return { kind: "enum", values: [], source: "native_enum_unresolved" };
      }
      if (
        method === "discriminatedUnion" &&
        args[1] &&
        ts.isArrayLiteralExpression(args[1])
      ) {
        return {
          kind: "discriminated_union",
          discriminator: first && ts.isStringLiteral(first) ? first.text : null,
          variants: args[1].elements
            .slice(0, 12)
            .map((entry) => serializeZodExpression(entry, depth + 1)),
        };
      }
      if (method === "intersection" && args.length >= 2) {
        return {
          kind: "intersection",
          variants: args
            .slice(0, 8)
            .map((entry) => serializeZodExpression(entry, depth + 1)),
        };
      }
      if (method === "lazy")
        return { kind: "lazy", deferred: true, resolved: false };
      if (method === "object" && first && ts.isObjectLiteralExpression(first)) {
        const properties = first.properties
          .filter(
            (property) => ts.isPropertyAssignment(property) && property.name,
          )
          .map((property) => {
            const name = property.name.getText().replace(/^['"]|['"]$/g, "");
            if (
              /(secret|password|passwd|token|api[_-]?key|credential|private[_-]?key)/i.test(
                name,
              )
            )
              return null;
            return {
              name,
              schema: serializeZodExpression(property.initializer, depth + 1),
            };
          })
          .filter(Boolean)
          .slice(0, 80);
        return {
          kind: "object",
          properties,
          truncated: first.properties.length > 80,
        };
      }
      if (
        [
          "string",
          "number",
          "boolean",
          "date",
          "bigint",
          "unknown",
          "any",
          "void",
          "null",
        ].includes(method)
      )
        return {
          kind: method,
          coerced: Boolean(
            ts.isPropertyAccessExpression(callee) &&
            ts.isPropertyAccessExpression(callee.expression) &&
            callee.expression.name.text === "coerce",
          ),
        };
      if (method === "literal" && first)
        return {
          kind: "literal",
          value: ts.isStringLiteral(first)
            ? first.text
            : ts.isNumericLiteral(first)
              ? Number(first.text)
              : first.kind === ts.SyntaxKind.TrueKeyword
                ? true
                : first.kind === ts.SyntaxKind.FalseKeyword
                  ? false
                  : undefined,
        };
      if (method === "enum" && first && ts.isArrayLiteralExpression(first))
        return {
          kind: "enum",
          values: first.elements
            .slice(0, 50)
            .map((entry) =>
              ts.isStringLiteral(entry)
                ? entry.text
                : ts.isNumericLiteral(entry)
                  ? Number(entry.text)
                  : null,
            )
            .filter((value) => value !== null),
        };
      if (method === "array" && first)
        return {
          kind: "array",
          element: serializeZodExpression(first, depth + 1),
        };
      if (method === "record" && first)
        return args.length >= 2
          ? {
              kind: "record",
              key: serializeZodExpression(first, depth + 1),
              element: serializeZodExpression(args[1], depth + 1),
            }
          : {
              kind: "record",
              element: serializeZodExpression(first, depth + 1),
            };
      if (
        ["union", "tuple"].includes(method) &&
        first &&
        ts.isArrayLiteralExpression(first)
      )
        return {
          kind: method,
          variants: first.elements
            .slice(0, 12)
            .map((entry) => serializeZodExpression(entry, depth + 1)),
        };
      return { kind: "unknown", reason: "unsupported_zod_expression" };
    };
    for (const record of records) {
      const sourceFile = program.getSourceFile(
        path.resolve(root, record.file.path),
      );
      if (!sourceFile) continue;
      const visitDeclarations = (node) => {
        if (
          ts.isVariableDeclaration(node) &&
          node.initializer &&
          (ts.isIdentifier(node.name) || ts.isStringLiteral(node.name)) &&
          /\bz\.(object|string|number|boolean|date|enum|nativeEnum|literal|array|record|union|discriminatedUnion|intersection|tuple|lazy|coerce)\s*\(/.test(
            node.initializer.getText(sourceFile),
          )
        ) {
          const name = contractTypeName(node);
          if (
            name &&
            !/(secret|password|passwd|token|api[_-]?key|credential|private[_-]?key)/i.test(
              name,
            )
          ) {
            if (contractTypes.length < 5000)
              contractTypes.push({
                name,
                file: record.file.path,
                schema: serializeZodExpression(node.initializer),
                validation: {
                  framework: "zod",
                  evidence: "zod_schema_builder_static",
                },
                evidence: "typescript_ast_zod_schema",
                framework: "zod",
              });
            else contractTypesTruncated = true;
          }
        }
        if (
          ts.isInterfaceDeclaration(node) ||
          ts.isTypeAliasDeclaration(node) ||
          ts.isClassDeclaration(node) ||
          ts.isEnumDeclaration(node)
        ) {
          const name = contractTypeName(node);
          if (
            name &&
            !/(secret|password|passwd|token|api[_-]?key|credential|private[_-]?key)/i.test(
              name,
            )
          ) {
            const type = checker.getTypeAtLocation(node);
            if (contractTypes.length < 5000) {
              contractTypes.push({
                name,
                file: record.file.path,
                schema: serializeContractType(type),
                validation: ts.isClassDeclaration(node)
                  ? {
                      framework: "class-validator",
                      properties: node.members
                        .filter(
                          (member) =>
                            ts.isPropertyDeclaration(member) && member.name,
                        )
                        .map((member) => ({
                          name: member.name
                            .getText(sourceFile)
                            .replace(/^[\'"`]|[\'"`]$/g, ""),
                          decorators: (ts.canHaveDecorators(member)
                            ? ts.getDecorators(member) || []
                            : []
                          )
                            .map((decorator) => {
                              let expression = decorator.expression;
                              const args = ts.isCallExpression(expression)
                                ? expression.arguments
                                : [];
                              if (ts.isCallExpression(expression))
                                expression = expression.expression;
                              const decoratorName = ts.isIdentifier(expression)
                                ? expression.text
                                : ts.isPropertyAccessExpression(expression)
                                  ? expression.name.text
                                  : null;
                              const supported = new Set([
                                "IsOptional",
                                "IsDefined",
                                "IsNotEmpty",
                                "IsString",
                                "IsNumber",
                                "IsInt",
                                "IsBoolean",
                                "IsEmail",
                                "IsUUID",
                                "IsArray",
                                "IsEnum",
                                "Min",
                                "Max",
                                "Length",
                                "MinLength",
                                "MaxLength",
                                "Matches",
                                "ValidateNested",
                              ]);
                              return decoratorName &&
                                supported.has(decoratorName)
                                ? {
                                    name: decoratorName,
                                    numericArgs: args
                                      .filter(ts.isNumericLiteral)
                                      .map((argument) => Number(argument.text)),
                                  }
                                : null;
                            })
                            .filter(Boolean),
                        }))
                        .filter((property) => property.decorators.length),
                    }
                  : null,
                evidence: "typescript_type_checker_declaration",
              });
            } else contractTypesTruncated = true;
          }
        }
        ts.forEachChild(node, visitDeclarations);
      };
      visitDeclarations(sourceFile);
    }
    const declarationIds = new Map();
    for (const record of records) {
      for (const symbol of record.symbols)
        declarationIds.set(record.file.path + ":" + symbol.start, symbol);
    }
    const symbolForDeclaration = (declaration) => {
      const sourceFile = declaration.getSourceFile();
      const absolute = path.resolve(sourceFile.fileName);
      if (!isInsideRoot(root, absolute)) return null;
      const rel = safeRel(path.relative(root, absolute));
      const start = declaration.getStart(sourceFile);
      return declarationIds.get(rel + ":" + start) || null;
    };
    const targetForExpression = (expression) => {
      let symbol = checker.getSymbolAtLocation(expression);
      if (!symbol) return null;
      if (symbol.flags & ts.SymbolFlags.Alias) {
        try {
          symbol = checker.getAliasedSymbol(symbol);
        } catch {
          return null;
        }
      }
      for (const declaration of symbol.getDeclarations() || []) {
        const target = symbolForDeclaration(declaration);
        if (target) return target;
      }
      return null;
    };
    for (const record of records) {
      const previousFile = previousFileByPath.get(record.file.path);
      if (
        options.analyzePaths &&
        !options.analyzePaths.has(record.file.path) &&
        previousFile
      ) {
        const ownedNodeIds = new Set([
          record.file.id,
          ...record.symbols.map((symbol) => symbol.id),
        ]);
        edges.push(
          ...(options.previousGraph.edges || []).filter(
            (edge) =>
              ["CALLS", "REFERENCES"].includes(edge.kind) &&
              ownedNodeIds.has(edge.from),
          ),
        );
        resolvedCalls.push(...(previousFile.resolvedCalls || []));
        reusedFiles++;
        continue;
      }
      analyzedFiles++;
      const sourceFile = program.getSourceFile(
        path.resolve(root, record.file.path),
      );
      if (!sourceFile) continue;
      const callerFor = (node) => {
        let current = node.parent;
        while (current) {
          const start = current.getStart(sourceFile);
          const candidate = declarationIds.get(record.file.path + ":" + start);
          if (candidate) return candidate;
          current = current.parent;
        }
        return null;
      };
      const visit = (node) => {
        if (ts.isIdentifier(node) && node.parent?.name !== node) {
          const target = targetForExpression(node);
          const caller = callerFor(node);
          if (target && caller && caller.id !== target.id) {
            edges.push({
              id: id("edge", caller.id + "|REFERENCES|" + target.id),
              from: caller.id,
              to: target.id,
              kind: "REFERENCES",
              line:
                sourceFile.getLineAndCharacterOfPosition(
                  node.getStart(sourceFile),
                ).line + 1,
              evidence: "typescript_type_checker",
              confidence: "high",
            });
          }
        }
        if (ts.isCallExpression(node)) {
          const target = targetForExpression(node.expression);
          if (target) {
            const caller = callerFor(node);
            const from = caller?.id || record.file.id;
            const edgeId = id("edge", from + "|CALLS|" + target.id);
            edges.push({
              id: edgeId,
              from,
              to: target.id,
              kind: "CALLS",
              line:
                sourceFile.getLineAndCharacterOfPosition(
                  node.getStart(sourceFile),
                ).line + 1,
              evidence: "typescript_type_checker",
              confidence: "high",
            });
            const position = sourceFile.getLineAndCharacterOfPosition(
              node.getStart(sourceFile),
            );
            resolvedCalls.push({
              file: record.file.path,
              line: position.line + 1,
              caller: caller?.name || null,
              target: target.name,
              targetFile: target.file,
              confidence: "high",
            });
          }
        }
        ts.forEachChild(node, visit);
      };
      visit(sourceFile);
    }
    const uniqueEdges = [
      ...new Map(edges.map((edge) => [edge.id, edge])).values(),
    ];
    if (contractTypesTruncated)
      warnings.push({
        path: "typescript",
        code: "CONTRACT_TYPE_LIMIT_REACHED",
        message:
          "Contract type extraction reached the 5,000 declaration safety limit; unmatched schemas remain unknown.",
      });
    return {
      available: true,
      edges: uniqueEdges,
      resolvedCalls,
      contractTypes,
      contractTypesTruncated,
      warnings,
      analyzedFiles,
      reusedFiles,
      programCacheUsed: Boolean(oldProgram),
      programReusedFiles,
    };
  } catch (error) {
    warnings.push({
      path: "tsconfig.json",
      code: "TYPE_CHECKER_UNAVAILABLE",
      message: error.message,
    });
    return {
      available: false,
      edges: [],
      resolvedCalls: [],
      contractTypes: [],
      contractTypesTruncated: false,
      warnings,
      analyzedFiles: records.length,
      reusedFiles: 0,
      programCacheUsed: false,
      programReusedFiles: 0,
    };
  }
}

function indexPaths(root, create = false) {
  const projectDir = path.join(root, ".project");
  const base = path.join(projectDir, "knowledge");
  for (const dir of [projectDir, base]) {
    try {
      const stat = fs.lstatSync(dir);
      if (stat.isSymbolicLink() || !stat.isDirectory())
        throw new Error(
          "UNSAFE_KNOWLEDGE_PATH: directory must be a real directory inside the repository",
        );
    } catch (error) {
      if (error.code !== "ENOENT" || !create) {
        if (error.code === "ENOENT") continue;
        throw error;
      }
      fs.mkdirSync(dir, { mode: 0o700 });
    }
    const real = fs.realpathSync(dir);
    const rel = path.relative(root, real);
    if (rel.startsWith("..") || path.isAbsolute(rel))
      throw new Error(
        "UNSAFE_KNOWLEDGE_PATH: resolved path escapes repository",
      );
  }
  const result = {
    base,
    graph: path.join(base, "graph.json"),
    manifest: path.join(base, "manifest.json"),
    previous: path.join(base, "previous-graph.json"),
    lock: path.join(base, ".index.lock"),
    sonarReport: path.join(base, "sonar-external-issues.json"),
    metrics: path.join(base, "metrics.jsonl"),
  };
  for (const file of [
    result.graph,
    result.manifest,
    result.previous,
    result.lock,
    result.sonarReport,
    result.metrics,
  ]) {
    try {
      const stat = fs.lstatSync(file);
      if (stat.isSymbolicLink() || !stat.isFile())
        throw new Error("UNSAFE_KNOWLEDGE_PATH: expected regular file");
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
  }
  return result;
}

function parseSqlSchemaRecord(root, item) {
  const source = readSafeRepoFile(root, item.path, 2 * 1024 * 1024);
  if (source === null || source.includes("\0")) return null;
  const tables = new Map();
  const dialectEvidence = (() => {
    const override = String(
      process.env.PROJECT_LEDGER_SQL_DIALECT || "",
    ).toLowerCase();
    const aliases = {
      postgres: "Postgresql",
      postgresql: "Postgresql",
      pg: "Postgresql",
      mysql: "MySQL",
      mariadb: "MariaDB",
      sqlite: "Sqlite",
      sqlite3: "Sqlite",
      mssql: "TransactSQL",
      sqlserver: "TransactSQL",
      tsql: "TransactSQL",
    };
    if (aliases[override])
      return { dialect: aliases[override], source: "explicit_environment" };
    try {
      const manifest = JSON.parse(
        readSafeRepoFile(root, "package.json", 512 * 1024) || "{}",
      );
      const deps = { ...manifest.dependencies, ...manifest.devDependencies };
      if (deps.pg || deps.postgres)
        return { dialect: "Postgresql", source: "package_manifest" };
      if (deps.mysql2 || deps.mysql)
        return { dialect: "MySQL", source: "package_manifest" };
      if (deps.mariadb)
        return { dialect: "MariaDB", source: "package_manifest" };
      if (deps.mssql || deps.tedious)
        return { dialect: "TransactSQL", source: "package_manifest" };
      if (deps.sqlite3 || deps["better-sqlite3"])
        return { dialect: "Sqlite", source: "package_manifest" };
    } catch {}
    const prisma =
      readSafeRepoFile(root, "prisma/schema.prisma", 512 * 1024) || "";
    const provider = prisma
      .match(/provider\s*=\s*["'](postgresql|mysql|sqlite|sqlserver)["']/i)?.[1]
      ?.toLowerCase();
    if (provider)
      return {
        dialect: {
          postgresql: "Postgresql",
          mysql: "MySQL",
          sqlite: "Sqlite",
          sqlserver: "TransactSQL",
        }[provider],
        source: "prisma_provider",
      };
    if (/\bAUTO_INCREMENT\b|\bENGINE\s*=\s*InnoDB\b/i.test(source))
      return { dialect: "MySQL", source: "syntax_heuristic" };
    if (/\bSERIAL\b|\bJSONB\b|::[A-Za-z_]/i.test(source))
      return { dialect: "Postgresql", source: "syntax_heuristic" };
    if (/\bIDENTITY\s*\(|\[dbo\]\./i.test(source))
      return { dialect: "TransactSQL", source: "syntax_heuristic" };
    return { dialect: "MySQL", source: "parser_default_low_confidence" };
  })();
  let dialectParseStatus = "unavailable";
  let sqlAst = null;
  try {
    sqlAst = new SqlParser().astify(source, {
      database: dialectEvidence.dialect,
    });
    dialectParseStatus = "parsed";
  } catch {
    dialectParseStatus = "partial_or_unsupported";
  }
  const cleanIdentifier = (value) =>
    String(value || "")
      .replace(/["`\[\]]/g, "")
      .split(".")
      .at(-1)
      .trim();
  const lineOf = (offset) => source.slice(0, offset).split("\n").length;
  const parseIdentifierList = (value) =>
    String(value || "")
      .split(",")
      .map((part) => cleanIdentifier(part.trim().split(/\s+/)[0]))
      .filter(Boolean);
  const addForeignKey = (fact, fromColumns, reference, line) => {
    const table = cleanIdentifier(reference[1]);
    if (!table) return;
    const toColumns = parseIdentifierList(reference[2] || "");
    if (!fact.referencedTables.includes(table))
      fact.referencedTables.push(table);
    const foreignKey = {
      fromColumns: [...new Set(fromColumns || [])],
      toTable: table,
      toColumns,
      line,
    };
    const existing = fact.foreignKeys.find(
      (item) =>
        item.toTable === foreignKey.toTable &&
        JSON.stringify(item.fromColumns) ===
          JSON.stringify(foreignKey.fromColumns) &&
        JSON.stringify(item.toColumns) === JSON.stringify(foreignKey.toColumns),
    );
    if (!existing) fact.foreignKeys.push(foreignKey);
    else if (existing.line == null && line != null) existing.line = line;
  };
  const extractForeignKeys = (fact, statement, line) => {
    const referencePattern =
      /\bREFERENCES\s+((?:"[^"]+"|\[[^\]]+\]|\w+)(?:\s*\.\s*(?:"[^"]+"|\[[^\]]+\]|\w+))?)\s*(?:\(([^)]+)\))?/gi;
    const tableConstraintPattern =
      /\bFOREIGN\s+KEY\s*\(([^)]+)\)\s*REFERENCES\s+(?:"[^"]+"|\[[^\]]+\]|\w+)(?:\s*\.\s*(?:"[^"]+"|\[[^\]]+\]|\w+))?\s*(?:\(([^)]+)\))?/gi;
    const tableConstraintRanges = [];
    for (const match of statement.matchAll(tableConstraintPattern)) {
      tableConstraintRanges.push([match.index, match.index + match[0].length]);
      const reference = match[0].match(
        /\bREFERENCES\s+((?:"[^"]+"|\[[^\]]+\]|\w+)(?:\s*\.\s*(?:"[^"]+"|\[[^\]]+\]|\w+))?)\s*(?:\(([^)]+)\))?/i,
      );
      if (reference)
        addForeignKey(
          fact,
          parseIdentifierList(match[1]),
          reference,
          line + statement.slice(0, match.index).split("\n").length - 1,
        );
    }
    const entries = statement.split(
      /,(?=\s*(?:"[^"]+"|\[[^\]]+\]|[A-Za-z_][\w$]*)\s+)/,
    );
    for (const entry of entries) {
      const trimmed = entry.trim();
      if (
        !trimmed ||
        /^(CONSTRAINT|PRIMARY|FOREIGN|UNIQUE|CHECK|EXCLUDE|INDEX)\b/i.test(
          trimmed,
        )
      )
        continue;
      const column = trimmed.match(
        /^(?:"([^"]+)"|\[([^\]]+)\]|([A-Za-z_][\w$]*))\s+/,
      );
      if (!column) continue;
      for (const reference of trimmed.matchAll(referencePattern)) {
        const absoluteOffset = statement.indexOf(trimmed) + reference.index;
        if (
          tableConstraintRanges.some(
            ([start, end]) => absoluteOffset >= start && absoluteOffset < end,
          )
        )
          continue;
        addForeignKey(
          fact,
          [column[1] || column[2] || column[3]],
          reference,
          line + statement.slice(0, absoluteOffset).split("\n").length - 1,
        );
      }
    }
  };
  const ensure = (name, line, operation) => {
    const value = cleanIdentifier(name);
    if (!value) return null;
    const key = value.toLowerCase();
    if (!tables.has(key))
      tables.set(key, {
        kind: "entity",
        value,
        file: item.path,
        line,
        framework: "sql",
        dialect: dialectEvidence.dialect,
        dialectEvidence: dialectEvidence.source,
        dialectParseStatus,
        evidence: "sql_ddl_declaration",
        confidence: "high",
        extractionMode: "regex_fallback",
        provenance: "regex_statement_match",
        columns: [],
        primaryKeys: [],
        uniqueConstraints: [],
        indexes: [],
        referencedTables: [],
        foreignKeys: [],
        operations: [],
      });
    const fact = tables.get(key);
    if (!fact.operations.includes(operation)) fact.operations.push(operation);
    return fact;
  };
  const astIdentifier = (node) =>
    cleanIdentifier(
      node?.column?.expr?.value ??
        node?.expr?.value ??
        node?.column ??
        node?.value ??
        node,
    );
  const astTableName = (node) =>
    cleanIdentifier(node?.table?.[0]?.table || node?.table?.[0] || node?.table);
  const astForeignKey = (fact, fromNodes, reference) => {
    const target = astTableName(reference);
    if (!target) return;
    const fromColumns = (Array.isArray(fromNodes) ? fromNodes : [])
      .map(astIdentifier)
      .filter(Boolean);
    const toColumns = (reference?.definition || [])
      .map(astIdentifier)
      .filter(Boolean);
    if (!fact.referencedTables.includes(target))
      fact.referencedTables.push(target);
    const foreignKey = {
      fromColumns,
      toTable: target,
      toColumns,
      line: null,
      provenance: "file_statement_ast",
    };
    if (
      !fact.foreignKeys.some(
        (item) =>
          item.toTable === foreignKey.toTable &&
          JSON.stringify(item.fromColumns) ===
            JSON.stringify(foreignKey.fromColumns) &&
          JSON.stringify(item.toColumns) ===
            JSON.stringify(foreignKey.toColumns),
      )
    )
      fact.foreignKeys.push(foreignKey);
  };
  let astExtracted = false;
  if (Array.isArray(sqlAst)) {
    for (const statement of sqlAst) {
      if (statement?.type === "create" && statement.keyword === "table") {
        for (const tableNode of statement.table || []) {
          const fact = ensure(tableNode.table, null, "CREATE TABLE");
          if (!fact) continue;
          fact.extractionMode = "ast";
          fact.provenance = "file_statement_ast";
          for (const definition of statement.create_definitions || []) {
            if (definition.resource === "column") {
              const column = astIdentifier(definition.column);
              if (column && !fact.columns.includes(column))
                fact.columns.push(column);
              if (definition.primary_key)
                fact.primaryKeys = [
                  ...new Set([...(fact.primaryKeys || []), column]),
                ];
              if (definition.reference_definition)
                astForeignKey(
                  fact,
                  [definition.column],
                  definition.reference_definition,
                );
            } else if (
              definition.constraint_type === "FOREIGN KEY" &&
              definition.reference_definition
            ) {
              astForeignKey(
                fact,
                definition.definition,
                definition.reference_definition,
              );
            } else if (definition.constraint_type === "UNIQUE") {
              const columns = (definition.definition || [])
                .map(astIdentifier)
                .filter(Boolean);
              if (columns.length) {
                fact.uniqueConstraints ||= [];
                fact.uniqueConstraints.push(columns);
              }
            }
          }
          astExtracted = true;
        }
      } else if (statement?.type === "alter" && statement.keyword === "table") {
        const fact = ensure(statement.table?.[0]?.table, null, "ALTER TABLE");
        if (!fact) continue;
        fact.extractionMode = "ast";
        fact.provenance = "file_statement_ast";
        for (const expression of statement.expr || []) {
          const column = astIdentifier(expression.column);
          if (
            ["add", "modify", "change"].includes(expression.action) &&
            expression.resource === "column" &&
            column &&
            !fact.columns.includes(column)
          )
            fact.columns.push(column);
          if (
            expression.action === "drop" &&
            expression.resource === "column" &&
            column
          )
            fact.columns = fact.columns.filter((name) => name !== column);
          if (expression.reference_definition && expression.column)
            astForeignKey(
              fact,
              [expression.column],
              expression.reference_definition,
            );
          const constraint = expression.create_definitions || expression;
          if (
            constraint.constraint_type === "FOREIGN KEY" &&
            constraint.reference_definition
          )
            astForeignKey(
              fact,
              constraint.definition,
              constraint.reference_definition,
            );
        }
        astExtracted = true;
      } else if (
        statement?.type === "create" &&
        statement.keyword === "index"
      ) {
        const fact = ensure(statement.table?.table, null, "CREATE INDEX");
        if (!fact) continue;
        fact.extractionMode = "ast";
        fact.provenance = "file_statement_ast";
        const columns = (statement.index_columns || [])
          .map(astIdentifier)
          .filter(Boolean);
        const index = {
          name: cleanIdentifier(statement.index),
          columns,
          unique: Boolean(statement.unique),
          provenance: "file_statement_ast",
        };
        fact.indexes ||= [];
        if (!fact.indexes.some((item) => item.name === index.name))
          fact.indexes.push(index);
        astExtracted = true;
      }
    }
  }
  const createPattern =
    /\bCREATE\s+TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?((?:"[^"]+"|\[[^\]]+\]|\w+)(?:\s*\.\s*(?:"[^"]+"|\[[^\]]+\]|\w+))?)\s*\(([\s\S]*?)\)\s*;/gi;
  for (const match of source.matchAll(createPattern)) {
    const fact = ensure(match[1], lineOf(match.index), "CREATE TABLE");
    if (!fact) continue;
    const body = match[2];
    for (const entry of body.split(
      /,(?=\s*("[^"]+"|\[[^\]]+\]|[A-Za-z_][\w$]*)\s+)/,
    )) {
      const trimmed = entry.trim();
      if (
        !trimmed ||
        /^(CONSTRAINT|PRIMARY|FOREIGN|UNIQUE|CHECK|EXCLUDE|INDEX)\b/i.test(
          trimmed,
        )
      )
        continue;
      const column = trimmed.match(
        /^(?:"([^"]+)"|\[([^\]]+)\]|([A-Za-z_][\w$]*))\s+/,
      );
      if (column) fact.columns.push(column[1] || column[2] || column[3]);
    }
    extractForeignKeys(fact, body, lineOf(match.index));
  }
  const alterPattern =
    /\bALTER\s+TABLE\s+((?:"[^"]+"|\w+)(?:\s*\.\s*(?:"[^"]+"|\w+))?)\s+([\s\S]*?);/gi;
  for (const match of source.matchAll(alterPattern)) {
    const fact = ensure(match[1], lineOf(match.index), "ALTER TABLE");
    if (!fact) continue;
    for (const column of match[2].matchAll(
      /\bADD\s+(?:COLUMN\s+)?(?:"([^"]+)"|([A-Za-z_][\w$]*))/gi,
    )) {
      const name = column[1] || column[2];
      if (name && !fact.columns.includes(name)) fact.columns.push(name);
    }
    for (const column of match[2].matchAll(
      /\bDROP\s+(?:COLUMN\s+)?(?:"([^"]+)"|([A-Za-z_][\w$]*))/gi,
    )) {
      const name = column[1] || column[2];
      if (name) fact.columns = fact.columns.filter((item) => item !== name);
    }
    for (const rename of match[2].matchAll(
      /\bRENAME\s+COLUMN\s+(?:"([^"]+)"|([A-Za-z_][\w$]*))\s+TO\s+(?:"([^"]+)"|([A-Za-z_][\w$]*))/gi,
    )) {
      const previous = rename[1] || rename[2];
      const next = rename[3] || rename[4];
      if (previous && next) {
        fact.columns = fact.columns.filter((item) => item !== previous);
        if (!fact.columns.includes(next)) fact.columns.push(next);
      }
    }
    for (const rename of match[2].matchAll(
      /\bCHANGE\s+(?:COLUMN\s+)?(?:"([^"]+)"|([A-Za-z_][\w$]*))\s+(?:"([^"]+)"|([A-Za-z_][\w$]*))/gi,
    )) {
      const previous = rename[1] || rename[2];
      const next = rename[3] || rename[4];
      if (previous && next) {
        fact.columns = fact.columns.filter((item) => item !== previous);
        if (!fact.columns.includes(next)) fact.columns.push(next);
      }
    }
    extractForeignKeys(
      fact,
      match[2].replace(/^\s*ADD\s+(?:COLUMN\s+)?/i, ""),
      lineOf(match.index),
    );
  }
  if (!tables.size) return null;
  const frameworkFacts = [...tables.values()]
    .map((fact) => ({
      ...fact,
      columns: fact.columns.sort(),
      referencedTables: fact.referencedTables.sort(),
      foreignKeys: fact.foreignKeys.sort(
        (a, b) =>
          a.toTable.localeCompare(b.toTable) ||
          a.fromColumns.join(",").localeCompare(b.fromColumns.join(",")) ||
          a.toColumns.join(",").localeCompare(b.toColumns.join(",")),
      ),
      operations: fact.operations.sort(),
    }))
    .sort((a, b) => a.value.localeCompare(b.value));
  return {
    file: {
      id: id("file", item.path),
      path: item.path,
      hash: sha(source),
      bytes: Buffer.byteLength(source),
      language: "sql",
    },
    symbols: [],
    imports: [],
    calls: [],
    edges: [],
    frameworkFacts: {
      routes: [],
      config: [],
      dataObjects: frameworkFacts,
      events: [],
      frameworks: ["SQL"],
    },
    resolvedCalls: [],
  };
}

export function buildCodeGraph(repositoryRoot = process.cwd(), options = {}) {
  if (!ts)
    throw new Error(
      "TYPESCRIPT_DEPENDENCY_MISSING: install Project Ledger package dependencies to use source intelligence commands",
    );
  const buildStarted = performance.now();
  const root = fs.realpathSync(path.resolve(repositoryRoot));
  const inventory = buildRepositoryInventory(root, {
    maxFiles: options.maxFiles ?? 20000,
  });
  const compilerConfig = loadCompilerOptions(root);
  const resolutionHost = createSafeResolutionHost(root);
  const configWarnings = compilerConfig.warnings.map((message) => ({
    path: "tsconfig.json",
    code: "TSCONFIG_WARNING",
    message,
  }));

  const packageManifestPaths = inventory.files
    .filter(
      (item) =>
        item.category === "manifest" &&
        path.posix.basename(item.path).toLowerCase() === "package.json",
    )
    .map((item) => item.path)
    .sort();
  const metadataHashes = {};
  for (const rel of [
    ...new Set([
      "package.json",
      "jsconfig.json",
      "go.mod",
      "pyproject.toml",
      "pom.xml",
      "Cargo.toml",
      ...compilerConfig.configFiles,
      ...packageManifestPaths,
    ]),
  ]) {
    const absolute = path.join(root, rel);
    try {
      const stat = fs.lstatSync(absolute);
      if (stat.isFile() && !stat.isSymbolicLink() && stat.size <= 256 * 1024)
        metadataHashes[rel] = sha(fs.readFileSync(absolute));
    } catch {}
  }
  const previousMetadata =
    options.previousGraph?.repository?.metadataHashes || {};
  const metadataUnchanged =
    JSON.stringify(previousMetadata) === JSON.stringify(metadataHashes);
  const goModSource = readSafeRepoFile(root, "go.mod", 256 * 1024) || "";
  const goModulePath = goModSource.match(/^module\s+([^\s]+)/m)?.[1] || "";
  const {
    records,
    warnings,
    parsedFiles,
    reusedFiles,
    dependencyReparsedFiles,
  } = sourceRecords(
    root,
    inventory,
    options.previousGraph || null,
    compilerConfig.options,
    resolutionHost,
    configWarnings,
    !metadataUnchanged,
    goModulePath,
  );
  const schemaRecords = inventory.files
    .filter(
      (item) =>
        item.category === "schema" &&
        SCHEMA_EXT.has(path.extname(item.path).toLowerCase()),
    )
    .map((item) => parseSqlSchemaRecord(root, item))
    .filter(Boolean);
  const specificationRecords = inventory.files
    .filter(
      (item) =>
        item.category === "configuration" &&
        [".json", ".yaml", ".yml"].includes(
          path.extname(item.path).toLowerCase(),
        ),
    )
    .map((item) =>
      parseContractSpecRecord(root, item, { readSafeRepoFile, id, sha }),
    )
    .filter(Boolean);
  const allRecords = [...records, ...schemaRecords, ...specificationRecords];
  const files = allRecords
    .map((r) => r.file)
    .sort((a, b) => a.path.localeCompare(b.path));
  const symbols = records
    .flatMap((r) => r.symbols)
    .sort((a, b) => a.file.localeCompare(b.file) || a.line - b.line);
  const rootManifestSource = readSafeRepoFile(root, "package.json", 256 * 1024);
  let rootManifest = {};
  try {
    rootManifest = rootManifestSource ? JSON.parse(rootManifestSource) : {};
  } catch {}
  const workspacePatterns = Array.isArray(rootManifest.workspaces)
    ? rootManifest.workspaces
    : Array.isArray(rootManifest.workspaces?.packages)
      ? rootManifest.workspaces.packages
      : [];
  const packageComponents = packageManifestPaths
    .map((manifestPath) => {
      const source = readSafeRepoFile(root, manifestPath, 256 * 1024);
      let manifest = {};
      try {
        manifest = source ? JSON.parse(source) : {};
      } catch {}
      const directory = path.posix.dirname(manifestPath);
      const prefix = directory === "." ? "" : directory + "/";
      const componentFiles = files.filter(
        (file) => !prefix || file.path.startsWith(prefix),
      );
      const firstSegment = directory.split("/")[0];
      const scriptNames = Object.keys(manifest.scripts || {}).sort();
      const dependencyNames = [
        ...new Set([
          ...Object.keys(manifest.dependencies || {}),
          ...Object.keys(manifest.devDependencies || {}),
          ...Object.keys(manifest.peerDependencies || {}),
        ]),
      ].sort();
      const testTools = dependencyNames.filter(
        (name) =>
          /(^|\/)(jest|vitest|mocha|playwright|cypress|ava|tap|jasmine|nyc)$/.test(
            name,
          ) ||
          [
            "jest",
            "vitest",
            "mocha",
            "playwright",
            "cypress",
            "ava",
            "tap",
            "jasmine",
            "nyc",
          ].includes(name),
      );
      const buildTools = dependencyNames.filter((name) =>
        [
          "vite",
          "webpack",
          "esbuild",
          "rollup",
          "tsup",
          "turbo",
          "nx",
          "lerna",
          "typescript",
          "swc",
        ].includes(name),
      );
      const knownFrameworks = dependencyNames.filter((name) =>
        [
          "@nestjs/core",
          "express",
          "fastify",
          "koa",
          "hono",
          "typeorm",
          "prisma",
          "@prisma/client",
          "sequelize",
          "mongoose",
          "bull",
          "bullmq",
          "graphql",
          "@apollo/server",
        ].includes(name),
      );
      return {
        path: directory,
        name:
          manifest.name ||
          (directory === "."
            ? path.basename(root)
            : path.posix.basename(directory)),
        version: manifest.version || null,
        description: redactSensitiveContent(manifest.description || ""),
        type:
          directory === "."
            ? "project"
            : ["apps", "services"].includes(firstSegment)
              ? "service_candidate"
              : "package_candidate",
        scripts: scriptNames,
        testScripts: scriptNames.filter((name) =>
          /test|spec|e2e|coverage/i.test(name),
        ),
        buildScripts: scriptNames.filter((name) =>
          /build|bundle|compile|typecheck/i.test(name),
        ),
        testTools,
        buildTools,
        knownFrameworks,
        entryPoints: [manifest.main, manifest.module, manifest.types].filter(
          (value) =>
            typeof value === "string" &&
            value &&
            !path.isAbsolute(value) &&
            !value.split(/[\\/]/).includes(".."),
        ),
        frameworks: [
          ...new Set([
            ...componentFiles.flatMap(
              (file) => file.frameworkFacts?.frameworks || [],
            ),
            ...knownFrameworks,
          ]),
        ].sort(),
        sourceFiles: componentFiles.map((file) => file.path).slice(0, 50),
        sourceFileCount: componentFiles.length,
        workspacePatterns,
        evidence: "package_json_manifest_and_repository_file_membership",
        confidence: "high",
      };
    })
    .sort((a, b) => a.path.localeCompare(b.path));
  const previousFiles = options.previousGraph?.files || [];
  const previousSourceFiles = previousFiles.filter((file) =>
    ["javascript", "typescript"].includes(file.language),
  );
  const previousSourceByPath = new Map(
    previousSourceFiles.map((file) => [file.path, file]),
  );
  const typeScriptRecords = records.filter((record) =>
    ["javascript", "typescript"].includes(record.file.language),
  );
  const filesUnchanged =
    previousSourceFiles.length === typeScriptRecords.length &&
    typeScriptRecords.every(
      (record) =>
        previousSourceByPath.get(record.file.path)?.hash === record.file.hash,
    );
  const semanticInvalidation = computeSemanticInvalidation(
    options.previousGraph || null,
    typeScriptRecords,
    metadataUnchanged,
    ts.version,
  );
  const canReuseSemantic = Boolean(
    options.previousGraph?.extractor?.typeChecker &&
    options.previousGraph?.extractor?.version === ts.version &&
    filesUnchanged &&
    metadataUnchanged,
  );
  const semantic = canReuseSemantic
    ? {
        available: true,
        edges: (options.previousGraph.edges || []).filter((edge) =>
          ["CALLS", "REFERENCES"].includes(edge.kind),
        ),
        resolvedCalls: previousFiles.flatMap(
          (file) => file.resolvedCalls || [],
        ),
        contractTypes: options.previousGraph.contractTypes || [],
        contractTypesTruncated: Boolean(
          options.previousGraph.contractTypesTruncated,
        ),
        warnings: [],
        analyzedFiles: 0,
        reusedFiles: records.length,
      }
    : enrichWithTypeChecker(root, typeScriptRecords, compilerConfig.options, {
        previousGraph: options.previousGraph || null,
        analyzePaths: semanticInvalidation.paths,
        projectReferences: compilerConfig.projectReferences || [],
      });
  warnings.push(...semantic.warnings);
  const frameworkFacts = allRecords.flatMap((record) => [
    ...(record.frameworkFacts?.routes || []),
    ...(record.frameworkFacts?.config || []),
    ...(record.frameworkFacts?.dataObjects || []),
    ...(record.frameworkFacts?.events || []),
    ...(record.frameworkFacts?.apiClients || []),
    ...(record.frameworkFacts?.integrations || []),
  ]);
  const dataFlows = allRecords.flatMap(
    (record) => record.frameworkFacts?.dataFlows || [],
  );
  const validationFacts = allRecords.flatMap(
    (record) => record.frameworkFacts?.validationFacts || [],
  );
  if (allRecords.some((record) => record.frameworkFacts?.dataFlowTruncated))
    warnings.push({
      path: "typescript",
      code: "DATA_FLOW_LIMIT_REACHED",
      message:
        "Static data-flow extraction reached its per-file safety limit; additional flows may be missing.",
    });
  const factNodes = frameworkFacts.map((item) => ({
    id: id(
      item.kind,
      `${item.file}:${item.line}:${item.value}:${item.framework}:${item.method || ""}:${item.operationId || ""}`,
    ),
    kind: ["route", "api_client"].includes(item.kind)
      ? "API"
      : item.kind === "integration"
        ? "ExternalSystem"
        : item.kind === "config"
          ? "Configuration"
          : item.kind === "entity"
            ? "DatabaseObject"
            : item.kind === "queue"
              ? "Queue"
              : "Event",
    name: item.value,
    file: item.file,
    line: item.line,
    framework: item.framework,
    evidence: item.evidence,
    confidence: item.confidence,
    details: item,
  }));
  const fileByPath = new Map(files.map((file) => [file.path, file]));
  const factEdges = factNodes
    .map((node) => {
      const owner = fileByPath.get(node.file);
      const kind =
        node.kind === "API"
          ? node.details.kind === "api_client"
            ? "CONSUMES"
            : "EXPOSES"
          : node.kind === "ExternalSystem"
            ? "DEPENDS_ON"
            : node.kind === "Configuration"
              ? "CONFIGURED_BY"
              : node.kind === "DatabaseObject"
                ? "DEFINES"
                : node.details.role === "producer"
                  ? "PUBLISHES"
                  : node.details.role === "consumer" ||
                      node.details.role === "handler" ||
                      node.details.role === "processor"
                    ? "CONSUMES"
                    : "DEPENDS_ON";
      return {
        id: id("edge", `${owner.id}|${kind}|${node.id}`),
        from: owner.id,
        to: node.id,
        kind,
        evidence: node.evidence,
        confidence: node.confidence,
      };
    })
    .filter((edge) => edge.from);
  const crossFileFactEdges = [];
  const apiClients = factNodes.filter(
    (node) => node.details.kind === "api_client",
  );
  for (const route of factNodes.filter(
    (node) => node.details.kind === "route",
  )) {
    const routePath = String(route.name || "")
      .split("\\")
      .join("/");
    const routePattern = routePath
      .split("/")
      .map((segment) =>
        segment.startsWith(":") ? "[^/]+" : escapeRegexSegment(segment),
      )
      .join("/");
    const routeMatcher = new RegExp("^" + routePattern + "/?$");
    for (const client of apiClients) {
      if (client.file === route.file) continue;
      const methodMatches =
        route.details.method === "*" ||
        route.details.method === client.details.method;
      if (!methodMatches || !routeMatcher.test(client.details.path)) continue;
      const clientRequestType = client.details.requestType || null;
      const clientResponseType = client.details.responseType || null;
      const serverRequestTypes = (route.details.requestTypes || [])
        .map((item) => item.type)
        .filter(Boolean);
      const serverResponseType = route.details.responseType || null;
      const requestTypeNameMatch =
        clientRequestType && serverRequestTypes.length
          ? serverRequestTypes.some(
              (type) =>
                normalizeContractType(type) ===
                normalizeContractType(clientRequestType),
            )
          : null;
      const responseTypeNameMatch =
        clientResponseType && serverResponseType
          ? normalizeContractType(clientResponseType) ===
            normalizeContractType(serverResponseType)
          : null;
      const contractFor = (hint) => {
        const normalized = normalizeContractType(hint)
          .trim()
          .replace(/\\[\\]$/, "")
          .split(".")
          .at(-1);
        if (!normalized) return null;
        const matches = (semantic.contractTypes || []).filter(
          (item) => item.name === normalized,
        );
        return matches.length === 1 ? matches[0] : null;
      };
      const schemaFor = (hint) => contractFor(hint)?.schema || null;
      const validationFor = (hint) => contractFor(hint)?.validation || null;
      const canonicalSchema = (value) => {
        const ignoredMetadata = new Set([
          "truncated",
          "file",
          "line",
          "source",
          "provenance",
          "confidence",
          "dialect",
          "dialectEvidence",
          "dialectParseStatus",
          "schemaDialect",
          "schemaDialectSupport",
          "extractionMode",
        ]);
        const normalize = (item, depth = 0) => {
          if (depth > 12) return "[depth-limit]";
          if (Array.isArray(item))
            return item.map((entry) => normalize(entry, depth + 1));
          if (!item || typeof item !== "object") return item;
          return Object.fromEntries(
            Object.keys(item)
              .filter((key) => !ignoredMetadata.has(key))
              .sort()
              .map((key) => [key, normalize(item[key], depth + 1)]),
          );
        };
        return JSON.stringify(normalize(value));
      };
      const compareSchemas = (left, right) => {
        if (!left || !right) return "unknown";
        return canonicalSchema(left) === canonicalSchema(right)
          ? "equivalent"
          : "different";
      };
      const schemaDifferences = (
        left,
        right,
        currentPath = "$",
        depth = 0,
        output = [],
      ) => {
        if (!left || !right || depth > 8 || output.length >= 100) return output;
        const canonical = canonicalSchema;
        const uncertain = (schema) =>
          ["any", "unknown", "depth_limit", "named", "recursive"].includes(
            schema?.kind,
          );
        if (uncertain(left) || uncertain(right)) {
          output.push({
            path: currentPath,
            kind: "insufficient_type_evidence",
          });
          return output;
        }
        if (left.kind !== right.kind) {
          output.push({
            path: currentPath,
            kind: "type_kind_mismatch",
            client: left.kind,
            server: right.kind,
          });
          return output;
        }
        for (const key of ["nullable", "minimum", "maximum", "exclusiveMinimum", "exclusiveMaximum", "minLength", "maxLength", "pattern", "format"]) {
          if (left[key] !== right[key])
            output.push({
              path: currentPath,
              kind: "schema_" + key + "_mismatch",
              client: left[key] ?? "unspecified",
              server: right[key] ?? "unspecified",
            });
        }
        if (left.kind === "object") {
          const leftProperties = new Map(
            (left.properties || []).map((property) => [
              property.name,
              property,
            ]),
          );
          const rightProperties = new Map(
            (right.properties || []).map((property) => [
              property.name,
              property,
            ]),
          );
          for (const name of [
            ...new Set([...leftProperties.keys(), ...rightProperties.keys()]),
          ].sort()) {
            const clientProperty = leftProperties.get(name);
            const serverProperty = rightProperties.get(name);
            const propertyPath = currentPath + "." + name;
            if (!clientProperty)
              output.push({
                path: propertyPath,
                kind: "client_property_missing",
              });
            else if (!serverProperty)
              output.push({
                path: propertyPath,
                kind: "server_property_missing",
              });
            else {
              if (clientProperty.optional !== serverProperty.optional)
                output.push({
                  path: propertyPath,
                  kind: "requiredness_mismatch",
                  clientOptional: clientProperty.optional,
                  serverOptional: serverProperty.optional,
                });
              schemaDifferences(
                clientProperty.type,
                serverProperty.type,
                propertyPath,
                depth + 1,
                output,
              );
            }
          }
          for (const key of ["additionalProperties", "unevaluatedProperties"]) {
            if (canonical(left[key]) !== canonical(right[key]))
              output.push({
                path: currentPath,
                kind: key + "_constraint_mismatch",
                client: left[key] ?? "unspecified",
                server: right[key] ?? "unspecified",
              });
          }
          return output;
        }
        if (left.kind === "array") {
          for (const key of [
            "minItems",
            "maxItems",
            "uniqueItems",
            "minContains",
            "maxContains",
          ]) {
            if (left[key] !== right[key])
              output.push({
                path: currentPath,
                kind: "array_" + key + "_mismatch",
                client: left[key] ?? "unspecified",
                server: right[key] ?? "unspecified",
              });
          }
          if (canonical(left.prefixItems) !== canonical(right.prefixItems))
            output.push({
              path: currentPath,
              kind: "array_prefix_items_mismatch",
            });
          if (canonical(left.contains) !== canonical(right.contains))
            output.push({
              path: currentPath,
              kind: "array_contains_mismatch",
            });
          return schemaDifferences(
            left.element,
            right.element,
            currentPath + "[]",
            depth + 1,
            output,
          );
        }
        if (left.kind === "union" || left.kind === "intersection") {
          const leftVariants = (left.variants || [])
            .map(canonicalSchema)
            .sort();
          const rightVariants = (right.variants || [])
            .map(canonicalSchema)
            .sort();
          if (JSON.stringify(leftVariants) !== JSON.stringify(rightVariants))
            output.push({
              path: currentPath,
              kind: "union_or_intersection_variants_differ",
            });
          return output;
        }
        if (canonical(left) !== canonical(right))
          output.push({
            path: currentPath,
            kind: "literal_or_primitive_mismatch",
            client: left.value ?? left.kind,
            server: right.value ?? right.kind,
          });
        return output;
      };
      const compareCompatibility = (actual, expected) =>
        compareSchemaCompatibility(actual, expected);
      const clientRequestSchema = schemaFor(clientRequestType);
      const serverRequestSchema =
        serverRequestTypes.map(schemaFor).find(Boolean) || null;
      const clientResponseSchema = schemaFor(clientResponseType);
      const serverResponseSchema = schemaFor(serverResponseType);
      const requestSchemaComparison = compareSchemas(
        clientRequestSchema,
        serverRequestSchema,
      );
      const responseSchemaComparison = compareSchemas(
        clientResponseSchema,
        serverResponseSchema,
      );
      const requestSchemaCompatibility = compareCompatibility(
        clientRequestSchema,
        serverRequestSchema,
      );
      const responseSchemaCompatibility = compareCompatibility(
        serverResponseSchema,
        clientResponseSchema,
      );
      const requestSchemaDifferences = schemaDifferences(
        clientRequestSchema,
        serverRequestSchema,
      );
      const responseSchemaDifferences = schemaDifferences(
        clientResponseSchema,
        serverResponseSchema,
      );
      crossFileFactEdges.push({
        id: id("edge", "api-contract|" + client.id + "|" + route.id),
        from: client.id,
        to: route.id,
        kind: "CONSUMES",
        evidence: "static_http_client_path_and_method_match",
        confidence: "medium",
        contractHints: {
          clientRequestType,
          clientResponseType,
          serverRequestTypes,
          serverResponseType,
          requestTypeNameMatch,
          responseTypeNameMatch,
          requestSchemaComparison,
          responseSchemaComparison,
          requestSchemaCompatibility,
          responseSchemaCompatibility,
          requestSchemaDifferences,
          responseSchemaDifferences,
          clientRequestSchema,
          serverRequestSchema,
          clientResponseSchema,
          serverResponseSchema,
          clientRequestValidation: validationFor(clientRequestType),
          serverRequestValidation:
            serverRequestTypes.map(validationFor).find(Boolean) || null,
          assessment: [
            requestSchemaComparison,
            responseSchemaComparison,
          ].includes("different")
            ? "structural_schema_mismatch"
            : requestSchemaComparison === "equivalent" &&
                responseSchemaComparison === "equivalent"
              ? "request_and_response_schemas_equivalent"
              : requestSchemaComparison === "equivalent" ||
                  responseSchemaComparison === "equivalent"
                ? "partial_structural_schema_evidence"
                : requestTypeNameMatch === false ||
                    responseTypeNameMatch === false
                  ? "type_names_differ_unverified"
                  : requestTypeNameMatch === true ||
                      responseTypeNameMatch === true
                    ? "type_name_match_not_schema_proof"
                    : "type_hints_unavailable",
        },
      });
    }
  }
  const contractTypeEdges = [];
  const contractTypeName = (hint) => {
    const normalized = normalizeContractType(hint).trim();
    const withoutArray = normalized.endsWith("[]")
      ? normalized.slice(0, -2).trim()
      : normalized;
    const name = withoutArray.split(".").at(-1);
    return /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(name || "") ? name : null;
  };
  const addContractTypeReference = (factNode, hint, role) => {
    const name = contractTypeName(hint);
    if (!name) return;
    const matches = symbols.filter((symbol) => symbol.name === name);
    if (matches.length === 1) {
      contractTypeEdges.push({
        id: id(
          "edge",
          "api-contract-type|" + factNode.id + "|" + matches[0].id + "|" + role,
        ),
        from: factNode.id,
        to: matches[0].id,
        kind: "REFERENCES",
        evidence: "api_contract_type_name_reference",
        confidence: "medium",
        role,
        typeHint: hint,
      });
    } else if (matches.length > 1) {
      warnings.push({
        path: factNode.file,
        code: "AMBIGUOUS_API_CONTRACT_TYPE",
        message:
          "API contract type " +
          name +
          " matches multiple declarations; no type-reference edge was created.",
      });
    }
  };
  for (const node of factNodes) {
    if (node.details.kind === "api_client") {
      addContractTypeReference(
        node,
        node.details.requestType,
        "client_request",
      );
      addContractTypeReference(
        node,
        node.details.responseType,
        "client_response",
      );
    } else if (node.details.kind === "route") {
      for (const item of node.details.requestTypes || [])
        addContractTypeReference(node, item.type, "server_request");
      addContractTypeReference(
        node,
        node.details.responseType,
        "server_response",
      );
    }
  }
  for (let leftIndex = 0; leftIndex < factNodes.length; leftIndex++) {
    const left = factNodes[leftIndex];
    for (
      let rightIndex = leftIndex + 1;
      rightIndex < factNodes.length;
      rightIndex++
    ) {
      const right = factNodes[rightIndex];
      if (left.file === right.file) continue;
      const sameValue =
        String(left.name || "").toLowerCase() ===
        String(right.name || "").toLowerCase();
      if (!sameValue) continue;
      let pairs = [];
      if (["Event", "Queue"].includes(left.kind) && left.kind === right.kind) {
        const leftRole = left.details.role;
        const rightRole = right.details.role;
        if (
          leftRole === "producer" &&
          ["consumer", "handler", "processor"].includes(rightRole)
        )
          pairs = [[right, left]];
        else if (
          rightRole === "producer" &&
          ["consumer", "handler", "processor"].includes(leftRole)
        )
          pairs = [[left, right]];
      } else if (
        left.kind === right.kind &&
        ["Configuration", "DatabaseObject"].includes(left.kind)
      ) {
        pairs = [
          [left, right],
          [right, left],
        ];
      }
      for (const [from, to] of pairs) {
        crossFileFactEdges.push({
          id: id("edge", `cross-file|${from.id}|DEPENDS_ON|${to.id}`),
          from: from.id,
          to: to.id,
          kind: "DEPENDS_ON",
          evidence:
            left.kind === "Event" || left.kind === "Queue"
              ? "matching_event_or_queue_name_and_producer_consumer_roles"
              : `matching_${left.kind.toLowerCase()}_identifier_across_files`,
          confidence: "medium",
        });
      }
    }
  }
  const schemaReferenceEdges = [];
  const schemaTables = factNodes.filter(
    (node) => node.kind === "DatabaseObject" && node.framework === "sql",
  );
  for (const node of schemaTables) {
    for (const foreignKey of node.details.foreignKeys || []) {
      const tableName = foreignKey.toTable;
      const targets = schemaTables.filter(
        (candidate) =>
          candidate.name.toLowerCase() === tableName.toLowerCase() &&
          candidate.id !== node.id,
      );
      if (targets.length === 1)
        schemaReferenceEdges.push({
          id: id(
            "edge",
            "sql-reference|" +
              node.id +
              "|" +
              targets[0].id +
              "|" +
              JSON.stringify(foreignKey),
          ),
          from: node.id,
          to: targets[0].id,
          kind: "REFERENCES",
          evidence: "sql_foreign_key_references_declaration",
          confidence: "high",
          foreignKey: {
            fromColumns: foreignKey.fromColumns,
            toColumns: foreignKey.toColumns,
            line: foreignKey.line,
          },
        });
      else if (targets.length > 1)
        warnings.push({
          path: node.file,
          code: "AMBIGUOUS_SQL_REFERENCE",
          message:
            "SQL table reference " +
            tableName +
            " matches multiple indexed declarations.",
        });
    }
  }
  const treeSitterSymbolIndex = new Map();
  for (const symbol of symbols) {
    const owner = records.find((record) => record.file.path === symbol.file);
    if (!owner || ["javascript", "typescript"].includes(owner.file.language))
      continue;
    const key = owner.file.language + ":" + symbol.name;
    if (!treeSitterSymbolIndex.has(key)) treeSitterSymbolIndex.set(key, []);
    treeSitterSymbolIndex.get(key).push(symbol);
  }
  const treeSitterCallEdges = [];
  const treeSitterResolvedCalls = [];
  for (const record of records) {
    if (["javascript", "typescript"].includes(record.file.language)) continue;
    for (const call of record.calls || []) {
      const candidates =
        treeSitterSymbolIndex.get(record.file.language + ":" + call.name) || [];
      if (candidates.length !== 1 || !call.callerId) continue;
      const target = candidates[0];
      treeSitterCallEdges.push({
        id: id("edge", call.callerId + "|CALLS|" + target.id + "|" + call.line),
        from: call.callerId,
        to: target.id,
        kind: "CALLS",
        line: call.line,
        evidence: call.evidence,
        confidence: "medium",
      });
      treeSitterResolvedCalls.push({
        file: record.file.path,
        line: call.line,
        caller: call.caller || null,
        target: target.name,
        targetFile: target.file,
        confidence: "medium",
        evidence: call.evidence,
      });
    }
  }
  const edges = [
    ...new Map(
      [
        ...records.flatMap((r) => r.edges),
        ...semantic.edges,
        ...treeSitterCallEdges,
        ...factEdges,
        ...crossFileFactEdges,
        ...contractTypeEdges,
        ...schemaReferenceEdges,
      ].map((edge) => [edge.id, edge]),
    ).values(),
  ].sort(
    (a, b) =>
      a.from.localeCompare(b.from) ||
      a.kind.localeCompare(b.kind) ||
      a.to.localeCompare(b.to),
  );
  const nodes = [
    ...files.map((f) => ({
      id: f.id,
      kind: "File",
      path: f.path,
      hash: f.hash,
    })),
    ...symbols.map((s) => ({
      id: s.id,
      kind: "Symbol",
      name: s.name,
      symbolKind: s.kind,
      file: s.file,
      line: s.line,
    })),
    ...factNodes,
  ];
  const documentationFiles = inventory.files
    .filter((item) =>
      [".md", ".mdx"].includes(path.extname(item.path).toLowerCase()),
    )
    .map((item) => {
      const content = readSafeRepoFile(root, item.path, 512 * 1024);
      if (content === null) return null;
      const frontmatter = content.match(/^---\r?\n([\s\S]*?)\r?\n---/);
      const meta = {};
      for (const line of (frontmatter?.[1] || "").split(/\r?\n/)) {
        const match = line.match(/^([A-Za-z0-9_]+):\s*(.*)$/);
        if (match) meta[match[1]] = match[2].trim().replace(/^["']|["']$/g, "");
      }
      const recordId = /^[A-Z]{2,8}-\d{3,}$/.test(meta.id || "")
        ? meta.id
        : null;
      const references = [
        ...new Set(
          [
            ...content.matchAll(
              /\b(?:REQ|SPEC|ADR|TASK|PLAN|EPIC|CHG|RUN|EVD)-\d{3,}\b/g,
            ),
          ].map((match) => match[0]),
        ),
      ]
        .filter((value) => value !== recordId)
        .sort();
      const inlineFiles = String(meta.files || "").match(/^\[(.*)\]$/);
      const sourceFiles = inlineFiles
        ? inlineFiles[1]
            .split(",")
            .map((value) => value.trim().replace(/^["']|["']$/g, ""))
            .filter(
              (value) =>
                value &&
                !path.isAbsolute(value) &&
                !value.split(/[\\/]/).includes(".."),
            )
        : [];
      const heading = content.match(/^#\s+(.+)$/m)?.[1] || null;
      return {
        path: item.path,
        hash: sha(content),
        bytes: Buffer.byteLength(content),
        nodeId: id("documentation", item.path),
        recordId,
        recordType: recordId ? recordId.split("-")[0] : null,
        title: redactSensitiveContent(
          meta.title || heading || path.basename(item.path),
        ),
        references,
        sourceFiles,
      };
    })
    .filter(Boolean)
    .sort((a, b) => a.path.localeCompare(b.path));
  const documentationNodes = documentationFiles.map((doc) => ({
    id: doc.nodeId,
    kind: doc.recordId ? "LedgerRecord" : "Documentation",
    name: doc.recordId || doc.title,
    recordId: doc.recordId,
    recordType: doc.recordType,
    title: doc.title,
    file: doc.path,
    references: doc.references,
  }));
  const documentationByRecordId = new Map(
    documentationFiles
      .filter((doc) => doc.recordId)
      .map((doc) => [doc.recordId, doc]),
  );
  const documentationEdges = [];
  for (const doc of documentationFiles) {
    for (const reference of doc.references) {
      const target = documentationByRecordId.get(reference);
      if (target)
        documentationEdges.push({
          id: id("edge", doc.nodeId + "|LINKS_TO|" + target.nodeId),
          from: doc.nodeId,
          to: target.nodeId,
          kind: "LINKS_TO",
          evidence: "document_frontmatter_or_body_id_reference",
          confidence: "medium",
        });
    }
    for (const sourcePath of doc.sourceFiles) {
      const sourceFile = files.find((file) => file.path === sourcePath);
      if (sourceFile)
        documentationEdges.push({
          id: id("edge", sourceFile.id + "|DOCUMENTS|" + doc.nodeId),
          from: sourceFile.id,
          to: doc.nodeId,
          kind: "DOCUMENTS",
          evidence: "ledger_document_files_frontmatter",
          confidence: "medium",
        });
    }
  }
  for (const sourceFile of files) {
    const content = readSafeRepoFile(root, sourceFile.path, 2 * 1024 * 1024);
    if (content === null) continue;
    const refs = [
      ...new Set(
        [
          ...content.matchAll(
            /\b(?:REQ|SPEC|ADR|TASK|PLAN|EPIC|CHG|RUN|EVD)-\d{3,}\b/g,
          ),
        ].map((match) => match[0]),
      ),
    ];
    for (const reference of refs) {
      const target = documentationByRecordId.get(reference);
      if (target)
        documentationEdges.push({
          id: id(
            "edge",
            sourceFile.id + "|REFERENCES_LEDGER_RECORD|" + target.nodeId,
          ),
          from: sourceFile.id,
          to: target.nodeId,
          kind: "REFERENCES_LEDGER_RECORD",
          evidence: "source_text_ledger_id_reference",
          confidence: "medium",
        });
    }
  }
  nodes.push(...documentationNodes);
  edges.push(...documentationEdges);
  edges.sort(
    (a, b) =>
      a.from.localeCompare(b.from) ||
      a.kind.localeCompare(b.kind) ||
      a.to.localeCompare(b.to),
  );
  const graph = {
    schemaVersion: SCHEMA_VERSION,
    extractor: {
      name: "ledger-multi-language-tree-sitter",
      version: ts.version,
      treeSitterVersion: "0.27.2",
      semantic: semantic.available,
      syntaxTree: true,
      typeChecker: semantic.available,
      treeSitterLanguages: ["python", "go", "java"],
    },
    repository: {
      name: path.basename(root),
      revision: git(root, ["rev-parse", "HEAD"]),
      indexedAt: new Date().toISOString(),
      metadataHashes,
      packageComponents,
      projectReferences:
        compilerConfig.allProjectReferences ||
        (compilerConfig.projectReferences || [])
          .map((reference) => safeRel(path.relative(root, reference.path)))
          .sort(),
    },
    summary: {
      files: files.length,
      symbols: symbols.length,
      edges: edges.length,
      dataFlows: dataFlows.length,
      validationFacts: validationFacts.length,
      resolvedCalls:
        semantic.resolvedCalls.length + treeSitterResolvedCalls.length,
      references: edges.filter((edge) => edge.kind === "REFERENCES").length,
      apiRoutes: frameworkFacts.filter((item) => item.kind === "route").length,
      openApiDocuments: specificationRecords.length,
      openApiOperations: frameworkFacts.filter(
        (item) => item.framework === "openapi" && item.kind === "route",
      ).length,
      apiClients: frameworkFacts.filter((item) => item.kind === "api_client")
        .length,
      externalIntegrations: frameworkFacts.filter(
        (item) => item.kind === "integration",
      ).length,
      configKeys: frameworkFacts.filter((item) => item.kind === "config")
        .length,
      dataObjects: frameworkFacts.filter((item) => item.kind === "entity")
        .length,
      sqlFiles: schemaRecords.length,
      sqlTables: frameworkFacts.filter(
        (item) => item.kind === "entity" && item.framework === "sql",
      ).length,
      eventsAndQueues: frameworkFacts.filter((item) =>
        ["event", "queue", "job"].includes(item.kind),
      ).length,
      parsedFiles,
      reusedFiles,
      dependencyReparsedFiles,
      unresolvedImports: records.reduce(
        (n, r) =>
          n +
          r.imports.filter((x) => x.kind === "relative" && !x.resolved).length,
        0,
      ),
      warnings: warnings.length,
      semanticAnalysisReused: canReuseSemantic,
      semanticAnalysisPartiallyReused:
        !canReuseSemantic && (semantic.reusedFiles || 0) > 0,
      semanticFilesAnalyzed: semantic.analyzedFiles ?? records.length,
      semanticFilesReused: semantic.reusedFiles || 0,
      semanticProgramCacheUsed: semantic.programCacheUsed || false,
      semanticProgramReusedFiles: semantic.programReusedFiles || 0,
      semanticInvalidationReason: canReuseSemantic
        ? "no_source_changes"
        : semanticInvalidation.reason,
      durationMs: Math.round(performance.now() - buildStarted),
    },
    nodes,
    edges,
    documentationFiles,
    frameworkFacts,
    dataFlows,
    validationFacts,
    contractTypes: [
      ...(semantic.contractTypes || []),
      ...specificationRecords.flatMap(
        (record) => record.openApiContractTypes || [],
      ),
    ],
    contractTypesTruncated: Boolean(semantic.contractTypesTruncated),
    files: allRecords
      .map((r) => ({
        ...r.file,
        imports: r.imports,
        calls: r.calls,
        frameworkFacts: r.frameworkFacts || {},
        resolvedCalls: [
          ...semantic.resolvedCalls.filter((call) => call.file === r.file.path),
          ...treeSitterResolvedCalls.filter(
            (call) => call.file === r.file.path,
          ),
        ],
        symbolIds: r.symbols.map((s) => s.id),
      }))
      .sort((a, b) => a.path.localeCompare(b.path)),
    symbols,
    warnings: warnings.sort((a, b) => a.path.localeCompare(b.path)),
  };
  graph.graphHash = sha(
    JSON.stringify({
      nodes,
      edges,
      dataFlows,
      validationFacts,
      files: graph.files.map((f) => [f.path, f.hash]),
      documentationFiles,
      metadataHashes,
    }),
  );
  return graph;
}

export function persistCodeGraph(repositoryRoot, graph, options = {}) {
  const root = fs.realpathSync(path.resolve(repositoryRoot));
  const validation = validateCodeGraph(graph);
  if (!validation.valid)
    throw new Error("INVALID_CODE_GRAPH: " + validation.errors.join("; "));
  const paths = indexPaths(root, true);
  return withLock(paths.lock, () => {
    const previous = readJson(paths.graph);
    const knowledgeArtifacts = new Set(
      [
        paths.graph,
        paths.manifest,
        paths.previous,
        paths.lock,
        paths.sonarReport,
        paths.metrics,
      ].map((file) => path.relative(root, file).split(path.sep).join("/")),
    );
    const baselineDirtyPaths = gitStatusPaths(
      git(root, ["status", "--porcelain", "--untracked-files=all"]),
    )
      .filter((rel) => !knowledgeArtifacts.has(rel))
      .sort();
    if (previous)
      atomicWrite(paths.previous, JSON.stringify(previous, null, 2) + "\n");
    atomicWrite(paths.graph, JSON.stringify(graph, null, 2) + "\n");
    const manifest = {
      schemaVersion: SCHEMA_VERSION,
      graphHash: graph.graphHash,
      indexedAt: graph.repository.indexedAt,
      revision: graph.repository.revision,
      fileCount: graph.summary.files,
      symbolCount: graph.summary.symbols,
      baselineDirtyPaths,
      extractor: graph.extractor,
      stale: false,
    };
    atomicWrite(paths.manifest, JSON.stringify(manifest, null, 2) + "\n");
    if (process.env.PROJECT_LEDGER_TELEMETRY === "1") {
      const metric = {
        timestamp: new Date().toISOString(),
        operation: options.operation || "index",
        durationMs: Number(graph.summary.durationMs) || null,
        files: graph.summary.files,
        symbols: graph.summary.symbols,
        edges: graph.summary.edges,
        parsedFiles: graph.summary.parsedFiles,
        reusedFiles: graph.summary.reusedFiles,
        apiRoutes: graph.summary.apiRoutes || 0,
        dataObjects: graph.summary.dataObjects || 0,
        warnings: graph.summary.warnings || 0,
      };
      const fd = fs.openSync(
        paths.metrics,
        fs.constants.O_APPEND |
          fs.constants.O_CREAT |
          fs.constants.O_WRONLY |
          (fs.constants.O_NOFOLLOW || 0),
        0o600,
      );
      try {
        fs.writeSync(fd, JSON.stringify(metric) + "\n");
        fs.fsyncSync(fd);
      } finally {
        fs.closeSync(fd);
      }
    }
    return { graph, manifest, previousAvailable: Boolean(previous) };
  });
}

export function loadCodeGraph(repositoryRoot = process.cwd()) {
  const root = fs.realpathSync(path.resolve(repositoryRoot));
  const paths = indexPaths(root, false);
  const graph = readJson(paths.graph);
  if (!graph || graph.schemaVersion !== SCHEMA_VERSION)
    throw new Error(
      "CODE_GRAPH_MISSING_OR_INCOMPATIBLE: run project-ledger index",
    );
  const validation = validateCodeGraph(graph);
  if (!validation.valid)
    throw new Error("CODE_GRAPH_CORRUPT: " + validation.errors.join("; "));
  const storedManifest = readJson(paths.manifest);
  if (!storedManifest || storedManifest.graphHash !== graph.graphHash)
    throw new Error(
      "CODE_GRAPH_MANIFEST_MISMATCH: re-run project-ledger index",
    );
  const changedPaths = git(root, [
    "status",
    "--porcelain",
    "--untracked-files=all",
  ]);
  const head = git(root, ["rev-parse", "HEAD"]);
  const indexedByPath = new Map(graph.files.map((file) => [file.path, file]));
  const indexedDocs = new Map(
    (graph.documentationFiles || []).map((file) => [file.path, file]),
  );
  const baselineDirtyPaths = new Set(storedManifest.baselineDirtyPaths || []);
  const knowledgeArtifacts = new Set(
    Object.values(indexPaths(root, false)).map((file) =>
      path.relative(root, file).split(path.sep).join("/"),
    ),
  );
  const dirtyPaths = [];
  const preexistingDirtyPaths = [];
  const changedSinceIndexPaths = [];
  const unindexedDirtyPaths = [];
  const indexedPathSet = new Set([
    ...indexedByPath.keys(),
    ...indexedDocs.keys(),
    ...Object.keys(graph.repository.metadataHashes || {}),
  ]);
  const markDirty = (rel, dirty) => {
    if (dirty) {
      dirtyPaths.push(rel);
      changedSinceIndexPaths.push(rel);
    } else if (baselineDirtyPaths.has(rel)) preexistingDirtyPaths.push(rel);
    return dirty;
  };
  if (changedPaths !== null) {
    for (const line of changedPaths
      .split(String.fromCharCode(10))
      .filter(Boolean)) {
      const rel = line
        .slice(3)
        .trim()
        .replace(/^.* -> /, "");
      if (knowledgeArtifacts.has(rel) || indexedPathSet.has(rel)) continue;
      unindexedDirtyPaths.push(rel);
      if (baselineDirtyPaths.has(rel)) preexistingDirtyPaths.push(rel);
      else changedSinceIndexPaths.push(rel);
    }
  }
  const sourceDirty =
    changedPaths === null
      ? (() => {
          const inventory = buildRepositoryInventory(root);
          const currentSources = inventory.files
            .filter((item) =>
              INDEXED_CODE_EXT.has(path.extname(item.path).toLowerCase()),
            )
            .map((item) => item.path);
          const currentDocs = inventory.files
            .filter((item) =>
              [".md", ".mdx"].includes(path.extname(item.path).toLowerCase()),
            )
            .map((item) => item.path);
          if (
            currentSources.length !== graph.files.length ||
            currentSources.some((rel) => !indexedByPath.has(rel))
          )
            return true;
          if (
            currentDocs.length !== indexedDocs.size ||
            currentDocs.some((rel) => !indexedDocs.has(rel))
          )
            return true;
          if (
            graph.files.some((file) => {
              const content = readSafeRepoFile(
                root,
                file.path,
                2 * 1024 * 1024,
              );
              return content === null || sha(content) !== file.hash;
            })
          )
            return true;
          if (
            (graph.documentationFiles || []).some((file) => {
              const content = readSafeRepoFile(root, file.path, 512 * 1024);
              return content === null || sha(content) !== file.hash;
            })
          )
            return true;
          return Object.entries(graph.repository.metadataHashes || {}).some(
            ([rel, expected]) => {
              const maxBytes =
                rel === graph.runtimeEvidence?.reportPath
                  ? 20 * 1024 * 1024
                  : 256 * 1024;
              const content = readSafeRepoFile(root, rel, maxBytes);
              return content === null || sha(content) !== expected;
            },
          );
        })()
      : changedPaths
          .split(String.fromCharCode(10))
          .filter(Boolean)
          .some((line) => {
            const rel = line
              .slice(3)
              .trim()
              .replace(/^.* -> /, "");
            if (knowledgeArtifacts.has(rel)) return false;
            if (
              ["package.json", "jsconfig.json", "tsconfig.json"].includes(
                rel,
              ) ||
              Object.hasOwn(graph.repository.metadataHashes || {}, rel)
            ) {
              const expected = graph.repository.metadataHashes?.[rel];
              const maxBytes =
                rel === graph.runtimeEvidence?.reportPath
                  ? 20 * 1024 * 1024
                  : 256 * 1024;
              const content = readSafeRepoFile(root, rel, maxBytes);
              return markDirty(
                rel,
                !expected || content === null || sha(content) !== expected,
              );
            }
            if ([".md", ".mdx"].includes(path.extname(rel).toLowerCase())) {
              const expected = indexedDocs.get(rel);
              const content = readSafeRepoFile(root, rel, 512 * 1024);
              return markDirty(
                rel,
                !expected || content === null || sha(content) !== expected.hash,
              );
            }
            if (!INDEXED_CODE_EXT.has(path.extname(rel).toLowerCase())) {
              if (!indexedPathSet.has(rel)) {
                unindexedDirtyPaths.push(rel);
                if (baselineDirtyPaths.has(rel))
                  preexistingDirtyPaths.push(rel);
                else changedSinceIndexPaths.push(rel);
              }
              return false;
            }
            const indexed = indexedByPath.get(rel);
            try {
              const stat = fs.lstatSync(path.join(root, rel));
              if (!stat.isFile() || stat.isSymbolicLink() || !indexed)
                return markDirty(rel, true);
              return markDirty(
                rel,
                sha(fs.readFileSync(path.join(root, rel))) !== indexed.hash,
              );
            } catch {
              return markDirty(rel, Boolean(indexed));
            }
          });
  let runtimeEvidenceDirty = false;
  if (graph.runtimeEvidence?.reportPath) {
    const reportPath = graph.runtimeEvidence.reportPath;
    const report = readSafeRepoFile(root, reportPath, 20 * 1024 * 1024);
    runtimeEvidenceDirty = markDirty(
      reportPath,
      report === null || sha(report) !== graph.runtimeEvidence.reportHash,
    );
  }
  const staleReasons = [];
  if (runtimeEvidenceDirty)
    staleReasons.push(
      "runtime_evidence_report_changed:" + graph.runtimeEvidence.reportPath,
    );
  if (sourceDirty)
    staleReasons.push(
      "working_tree_source_changes" +
        (dirtyPaths.length ? ":" + dirtyPaths.join(",") : ""),
    );
  if (head && graph.repository.revision && head !== graph.repository.revision)
    staleReasons.push("git_revision_changed");
  const manifest = {
    ...(storedManifest || {}),
    stale: staleReasons.length > 0,
    staleReasons,
    preexistingDirtyPaths: [...new Set(preexistingDirtyPaths)].sort(),
    changedSinceIndexPaths: [...new Set(changedSinceIndexPaths)].sort(),
    unindexedDirtyPaths: [...new Set(unindexedDirtyPaths)].sort(),
  };
  return { graph, manifest, paths };
}

export function importRuntimeEvidence(
  repositoryRoot,
  coveragePath = "coverage/lcov.info",
) {
  const root = fs.realpathSync(path.resolve(repositoryRoot));
  const absolute = path.resolve(root, coveragePath);
  if (!isInsideRoot(root, absolute))
    throw new Error("RUNTIME_EVIDENCE_PATH_OUTSIDE_REPOSITORY");
  const relative = safeRel(path.relative(root, absolute));
  if (!relative || SECRET_PATH.test(relative))
    throw new Error("RUNTIME_EVIDENCE_PATH_UNSAFE");
  const source = readSafeRepoFile(root, relative, 20 * 1024 * 1024);
  if (source === null)
    throw new Error("RUNTIME_EVIDENCE_REPORT_MISSING_OR_UNSAFE: " + relative);
  const { graph } = loadCodeGraph(root);
  const indexed = new Set(graph.files.map((file) => file.path));
  const records = new Map();
  let currentSource = null;
  let lineEntryCount = 0;
  for (const lineText of source.split(/\r?\n/)) {
    if (lineText.startsWith("SF:")) {
      const raw = lineText.slice(3).trim();
      const candidate = path.isAbsolute(raw)
        ? path.resolve(raw)
        : path.resolve(root, raw);
      currentSource = isInsideRoot(root, candidate)
        ? safeRel(path.relative(root, candidate))
        : null;
      if (
        !currentSource ||
        !indexed.has(currentSource) ||
        SECRET_PATH.test(currentSource) ||
        !SOURCE_EXT.has(path.extname(currentSource).toLowerCase())
      )
        currentSource = null;
      if (currentSource && !records.has(currentSource))
        records.set(currentSource, new Map());
    } else if (lineText.startsWith("DA:") && currentSource) {
      const [lineValue, hitValue] = lineText.slice(3).split(",");
      const line = Number(lineValue);
      const hits = Number(hitValue);
      if (
        Number.isSafeInteger(line) &&
        line > 0 &&
        Number.isSafeInteger(hits) &&
        hits >= 0
      ) {
        lineEntryCount++;
        if (lineEntryCount > 500_000)
          throw new Error(
            "RUNTIME_EVIDENCE_LIMIT: LCOV report exceeds 500,000 line records",
          );
        const lineMap = records.get(currentSource);
        lineMap.set(line, Math.max(lineMap.get(line) || 0, hits));
      }
    } else if (lineText === "end_of_record") currentSource = null;
  }
  if (!records.size)
    throw new Error(
      "RUNTIME_EVIDENCE_NO_INDEXED_SOURCE_RECORDS: report did not contain LCOV line records for indexed repository files",
    );
  const files = [...records.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([file, lineMap]) => ({
      file,
      lines: [...lineMap.entries()]
        .sort(([a], [b]) => a - b)
        .map(([line, hits]) => ({ line, hits })),
    }));
  const lineRecords = files.flatMap((file) =>
    file.lines.map((item) => ({ file: file.file, ...item })),
  );
  const routeEvidence = (graph.frameworkFacts || [])
    .filter((fact) => fact.kind === "route")
    .map((route) => {
      const executedLine = records.get(route.file)?.get(route.line);
      return {
        file: route.file,
        line: route.line,
        method: route.method || null,
        path: route.value,
        executionReported: executedLine !== undefined && executedLine > 0,
        hits: executedLine ?? null,
        evidence: "lcov_report_line_hit",
        confidence: "medium",
      };
    });
  const summary = {
    reportPath: relative,
    reportHash: sha(source),
    files: files.length,
    lines: lineRecords.length,
    coveredLines: lineRecords.filter((item) => item.hits > 0).length,
    uncoveredLines: lineRecords.filter((item) => item.hits === 0).length,
    routesWithExecutionEvidence: routeEvidence.filter(
      (item) => item.executionReported,
    ).length,
    routesWithoutExecutionEvidence: routeEvidence.filter(
      (item) => !item.executionReported,
    ).length,
  };
  graph.runtimeEvidence = {
    source: "lcov",
    provenance: "externally_generated_coverage_report",
    importedAt: new Date().toISOString(),
    ...summary,
    files,
    routes: routeEvidence,
    limitations: [
      "LCOV line hits are claims made by the supplied coverage report and are not independently attested by Project Ledger",
      "line execution does not prove assertion quality, successful business behavior, request validity or production execution",
      "route evidence requires an exact source-line match and may miss routes when instrumentation maps generated or decorator lines differently",
    ],
  };
  graph.repository.metadataHashes[relative] = summary.reportHash;
  graph.summary.runtimeCoveredLines = summary.coveredLines;
  graph.summary.runtimeUncoveredLines = summary.uncoveredLines;
  graph.summary.runtimeRoutesWithExecutionEvidence =
    summary.routesWithExecutionEvidence;
  graph.graphHash = sha(
    JSON.stringify({
      nodes: graph.nodes,
      edges: graph.edges,
      dataFlows: graph.dataFlows || [],
      validationFacts: graph.validationFacts || [],
      runtimeEvidence: graph.runtimeEvidence,
      files: graph.files.map((file) => [file.path, file.hash]),
      documentationFiles: graph.documentationFiles,
      metadataHashes: graph.repository.metadataHashes,
    }),
  );
  persistCodeGraph(root, graph);
  return {
    graphHash: graph.graphHash,
    runtimeEvidence: graph.runtimeEvidence,
    summary,
  };
}

export function explainCodeTarget(repositoryRoot, target) {
  const { graph, manifest } = loadCodeGraph(repositoryRoot);
  const normalized = safeRel(target.replace(/\\/g, "/")).replace(/^\.\//, "");
  const file = graph.files.find(
    (f) => f.path === normalized || f.path.endsWith("/" + normalized),
  );
  const symbol = graph.symbols.find(
    (s) =>
      s.id === target ||
      s.name === target ||
      (file && s.file === file.path && s.name === target),
  );
  const targetDocument = (graph.documentationFiles || []).find(
    (doc) => doc.recordId === target || doc.nodeId === target,
  );
  if (targetDocument) {
    const linkedFileIds = new Set(
      graph.edges
        .filter(
          (edge) =>
            edge.to === targetDocument.nodeId &&
            ["DOCUMENTS", "REFERENCES_LEDGER_RECORD"].includes(edge.kind),
        )
        .map((edge) => edge.from),
    );
    const linkedRecordIds = graph.edges
      .filter(
        (edge) =>
          edge.from === targetDocument.nodeId && edge.kind === "LINKS_TO",
      )
      .map((edge) => edge.to);
    return {
      found: true,
      target: targetDocument.recordId || targetDocument.path,
      documentation: targetDocument,
      relatedFiles: graph.files
        .filter((item) => linkedFileIds.has(item.id))
        .map((item) => item.path),
      relatedRecords: graph.nodes
        .filter((node) => linkedRecordIds.includes(node.id))
        .map((node) => ({
          id: node.recordId,
          type: node.recordType,
          title: node.title,
          file: node.file,
        })),
      freshness: manifest?.stale ? "stale" : "last_indexed_snapshot",
      evidence: "markdown_frontmatter_and_document_id_references",
    };
  }
  const factNode = (graph.nodes || []).find(
    (node) =>
      node.id === target ||
      ((node.name || node.value) === target &&
        !["File", "Symbol"].includes(node.kind)),
  );
  if (factNode) {
    const owner = graph.files.find((item) => item.path === factNode.file);
    const relatedFacts = (graph.nodes || []).filter(
      (node) =>
        node.file === factNode.file &&
        node.id !== factNode.id &&
        !["File", "Symbol"].includes(node.kind),
    );
    return {
      found: true,
      target,
      fact: factNode,
      file: owner || null,
      relatedFacts,
      freshness: manifest?.stale ? "stale" : "last_indexed_snapshot",
      evidence: factNode.evidence || "indexed_graph_fact",
      confidence: factNode.confidence || "unknown",
      limitations: [
        "Framework facts are static syntax patterns and may not reflect runtime registration.",
      ],
    };
  }
  if (!file && !symbol)
    return {
      found: false,
      target,
      suggestions: graph.files
        .filter((f) => f.path.toLowerCase().includes(normalized.toLowerCase()))
        .slice(0, 10)
        .map((f) => f.path),
    };
  const selectedFile = file || graph.files.find((f) => f.path === symbol.file);
  const incoming = graph.edges
    .filter((e) => e.kind === "IMPORTS" && e.to === selectedFile.id)
    .map((e) => graph.files.find((f) => f.id === e.from)?.path)
    .filter(Boolean);
  const outgoing = selectedFile.imports.map((x) => ({
    specifier: x.specifier,
    target: x.target,
    kind: x.kind,
    resolved: x.resolved,
    line: x.line,
  }));
  const selectedSymbols = new Set(selectedFile.symbolIds);
  const calledBy = graph.edges
    .filter((edge) => edge.kind === "CALLS" && selectedSymbols.has(edge.to))
    .map((edge) => {
      const caller = graph.symbols.find((item) => item.id === edge.from);
      return caller
        ? { file: caller.file, symbol: caller.name, line: caller.line }
        : null;
    })
    .filter(Boolean);
  return {
    found: true,
    target,
    file: selectedFile,
    symbol: symbol || null,
    importedBy: [...new Set(incoming)].sort(),
    imports: outgoing,
    calls: selectedFile.resolvedCalls || [],
    calledBy,
    freshness: manifest?.stale ? "stale" : "last_indexed_snapshot",
    evidence: graph.extractor?.typeChecker
      ? "typescript_ast_and_type_checker"
      : "typescript_ast",
    limitations: [
      "Call targets are resolved only where the TypeScript checker can identify an indexed declaration.",
      "Dynamic/runtime dependency resolution is incomplete.",
    ],
  };
}

export function investigateCodeIssue(repositoryRoot, issue, options = {}) {
  const { graph, manifest } = loadCodeGraph(repositoryRoot);
  const query = String(issue || "").trim();
  const terms = [
    ...new Set(
      query
        .toLowerCase()
        .split(/[^a-z0-9_$.-]+/)
        .filter(
          (term) =>
            term.length > 2 &&
            !new Set([
              "the",
              "and",
              "for",
              "with",
              "from",
              "that",
              "this",
              "when",
              "where",
              "what",
              "how",
              "into",
              "please",
              "need",
              "want",
              "should",
              "could",
              "would",
              "change",
              "update",
              "fix",
              "add",
              "make",
              "implement",
            ]).has(term),
        ),
    ),
  ];
  const limit = Math.max(
    1,
    Math.min(
      25,
      Number.isInteger(options.maxResults) ? options.maxResults : 10,
    ),
  );
  if (!query || !terms.length)
    return {
      found: false,
      issue: query,
      candidates: [],
      knowledgeGaps: [
        "Provide a more specific issue description containing a component, behavior, route, entity, event, configuration key or domain term.",
      ],
    };
  const candidates = new Map();
  const add = (key, candidate, haystack, evidence) => {
    const normalized = String(haystack || "").toLowerCase();
    const matched = terms.filter((term) => normalized.includes(term));
    if (!matched.length) return;
    const coverage = matched.length / terms.length;
    const phraseBonus = normalized.includes(query.toLowerCase()) ? 4 : 0;
    const score = matched.length * 10 + coverage * 20 + phraseBonus;
    const prior = candidates.get(key);
    if (!prior || score > prior.score)
      candidates.set(key, {
        ...candidate,
        score,
        matchedTerms: matched,
        queryCoverage: Number(coverage.toFixed(2)),
        evidence,
      });
  };
  for (const file of graph.files) {
    const symbols = graph.symbols.filter((symbol) => symbol.file === file.path);
    const facts = (graph.frameworkFacts || []).filter(
      (fact) => fact.file === file.path,
    );
    add(
      "file:" + file.path,
      { kind: "file", target: file.path, file: file.path, line: null },
      [
        file.path,
        ...symbols.map((item) => item.name),
        ...facts.map((item) => item.value),
      ].join(" "),
      ["repository_path", "declared_symbol_names", "static_framework_facts"],
    );
    for (const symbol of symbols)
      add(
        "symbol:" + symbol.id,
        {
          kind: "symbol",
          target: symbol.id,
          name: symbol.name,
          file: symbol.file,
          line: symbol.line,
          symbolKind: symbol.kind,
        },
        [symbol.name, symbol.file, symbol.kind].join(" "),
        ["typescript_ast_declaration", "repository_path"],
      );
    for (const fact of facts)
      add(
        "fact:" + fact.file + ":" + fact.line + ":" + fact.kind,
        {
          kind: fact.kind,
          target: fact.value,
          file: fact.file,
          line: fact.line,
          framework: fact.framework,
          confidence: fact.confidence,
        },
        [
          fact.value,
          fact.kind,
          fact.file,
          fact.method || "",
          fact.framework || "",
        ].join(" "),
        [fact.evidence || "static_framework_fact"],
      );
  }
  for (const doc of graph.documentationFiles || [])
    add(
      "document:" + doc.path,
      {
        kind: "document",
        target: doc.recordId || doc.path,
        file: doc.path,
        recordId: doc.recordId,
        title: doc.title,
      },
      [doc.path, doc.title, doc.recordId || "", ...(doc.references || [])].join(
        " ",
      ),
      ["documentation_metadata_and_record_ids"],
    );
  const ranked = [...candidates.values()]
    .sort(
      (a, b) =>
        b.score - a.score ||
        a.file.localeCompare(b.file) ||
        String(a.name || a.target).localeCompare(String(b.name || b.target)),
    )
    .slice(0, limit);
  return {
    found: ranked.length > 0,
    issue: query,
    terms,
    candidates: ranked,
    freshness: manifest?.stale ? "stale" : "last_indexed_snapshot",
    requiresHumanTargetSelection:
      ranked.length > 1 && ranked[0].score - ranked[1].score < 8,
    knowledgeGaps: ranked.length
      ? []
      : [
          "No indexed source, symbol, framework fact or documentation matched the issue terms. Expand the description or inspect unsupported files manually.",
        ],
    limitations: [
      "Issue resolution is deterministic lexical ranking, not semantic or AI reasoning.",
      "A candidate is a search lead, not proof that the code implements the reported behavior.",
      "Unsupported languages and dynamic/runtime relationships may be absent.",
      "Review candidate evidence and freshness before running impact analysis.",
    ],
  };
}

export function impactCodeTarget(repositoryRoot, target, options = {}) {
  const { graph, manifest } = loadCodeGraph(repositoryRoot);
  const normalized = safeRel(target.replace(/\\/g, "/")).replace(/^\.\//, "");
  const exactFile = graph.files.find(
    (file) => file.path === normalized || file.id === target,
  );
  const matchingSymbols = graph.symbols.filter(
    (symbol) => symbol.id === target || symbol.name === target,
  );
  const matchingFacts = (graph.nodes || []).filter(
    (node) =>
      node.id === target ||
      ((node.name || node.value) === target &&
        !["File", "Symbol"].includes(node.kind)),
  );
  if (!exactFile && matchingSymbols.length > 1)
    return {
      found: false,
      ambiguous: true,
      target,
      candidates: matchingSymbols.map((symbol) => ({
        kind: "symbol",
        id: symbol.id,
        name: symbol.name,
        file: symbol.file,
        line: symbol.line,
        symbolKind: symbol.kind,
      })),
      knowledgeGaps: [
        "Target name resolves to multiple symbols. Select a fully qualified symbol ID or file path.",
      ],
    };
  if (!exactFile && matchingFacts.length > 1)
    return {
      found: false,
      ambiguous: true,
      target,
      candidates: matchingFacts.map((node) => ({
        kind: node.kind,
        id: node.id,
        name: node.name || node.value,
        file: node.file,
        line: node.line,
        confidence: node.confidence,
      })),
      knowledgeGaps: [
        "Target name resolves to multiple framework facts. Select a specific fact ID or source path.",
      ],
    };
  const targetSymbol = matchingSymbols[0];
  const targetFact = matchingFacts[0];
  const targetDocument = (graph.documentationFiles || []).find(
    (doc) => doc.recordId === target || doc.nodeId === target,
  );
  if (targetDocument) {
    const linkedFileIds = new Set(
      graph.edges
        .filter(
          (edge) =>
            edge.to === targetDocument.nodeId &&
            ["DOCUMENTS", "REFERENCES_LEDGER_RECORD"].includes(edge.kind),
        )
        .map((edge) => edge.from),
    );
    const linkedRecordIds = graph.edges
      .filter(
        (edge) =>
          edge.from === targetDocument.nodeId && edge.kind === "LINKS_TO",
      )
      .map((edge) => edge.to);
    return {
      found: true,
      target: targetDocument.recordId || targetDocument.path,
      documentation: targetDocument,
      relatedFiles: graph.files
        .filter((file) => linkedFileIds.has(file.id))
        .map((file) => file.path),
      relatedRecords: graph.nodes
        .filter((node) => linkedRecordIds.includes(node.id))
        .map((node) => ({
          id: node.recordId,
          type: node.recordType,
          title: node.title,
          file: node.file,
        })),
      freshness: manifest?.stale ? "stale" : "last_indexed_snapshot",
      evidence: "markdown_frontmatter_and_document_id_references",
      limitations: [
        "Document links are explicit metadata or text references, not proof of requirement implementation or approval.",
      ],
    };
  }
  const startFile =
    graph.files.find((f) => f.path === normalized || f.id === target) ||
    (targetSymbol
      ? graph.files.find((f) => f.path === targetSymbol.file)
      : null) ||
    (targetFact ? graph.files.find((f) => f.path === targetFact.file) : null);
  if (!startFile)
    return {
      found: false,
      target,
      suggestions: graph.files
        .filter((f) => f.path.includes(normalized))
        .slice(0, 10)
        .map((f) => f.path),
    };
  // Traversal is file-level; fact targets resolve to their owning source file first.
  const start = startFile;
  const reverse = new Map();
  const nodeToFileId = new Map(graph.files.map((file) => [file.id, file.id]));
  for (const node of [
    ...graph.symbols,
    ...(graph.nodes || []).filter((item) => item.file),
  ]) {
    const owner = graph.files.find((file) => file.path === node.file);
    if (owner) nodeToFileId.set(node.id, owner.id);
  }
  const relationshipCounts = {
    imports: 0,
    calls: 0,
    references: 0,
    exposes: 0,
    configures: 0,
    defines: 0,
    publishes: 0,
    consumes: 0,
    documents: 0,
    ledgerLinks: 0,
  };
  const relevantKinds = new Set([
    "IMPORTS",
    "CALLS",
    "REFERENCES",
    "EXPOSES",
    "CONFIGURED_BY",
    "DEFINES",
    "PUBLISHES",
    "CONSUMES",
    "DEPENDS_ON",
    "DOCUMENTS",
    "LINKS_TO",
    "REFERENCES_LEDGER_RECORD",
  ]);
  for (const edge of graph.edges) {
    if (!relevantKinds.has(edge.kind)) continue;
    const fromFileId = nodeToFileId.get(edge.from);
    const toFileId = nodeToFileId.get(edge.to);
    if (!fromFileId || !toFileId || fromFileId === toFileId) continue;
    if (!reverse.has(toFileId)) reverse.set(toFileId, []);
    reverse.get(toFileId).push(fromFileId);
    if (edge.kind === "IMPORTS") relationshipCounts.imports++;
    else if (edge.kind === "CALLS") relationshipCounts.calls++;
    else if (edge.kind === "REFERENCES") relationshipCounts.references++;
    else if (edge.kind === "EXPOSES") relationshipCounts.exposes++;
    else if (edge.kind === "CONFIGURED_BY") relationshipCounts.configures++;
    else if (edge.kind === "DEFINES") relationshipCounts.defines++;
    else if (edge.kind === "PUBLISHES") relationshipCounts.publishes++;
    else if (edge.kind === "CONSUMES") relationshipCounts.consumes++;
    else if (edge.kind === "DOCUMENTS") relationshipCounts.documents++;
    else if (
      edge.kind === "LINKS_TO" ||
      edge.kind === "REFERENCES_LEDGER_RECORD"
    )
      relationshipCounts.ledgerLinks++;
  }
  const requestedMaxDepth = Number(options.maxDepth ?? 8);
  const requestedMaxNodes = Number(options.maxNodes ?? 2000);
  const maxDepth = Number.isInteger(requestedMaxDepth)
    ? Math.max(0, Math.min(requestedMaxDepth, 32))
    : 8;
  const maxNodes = Number.isInteger(requestedMaxNodes)
    ? Math.max(1, Math.min(requestedMaxNodes, 20000))
    : 2000;
  const filesById = new Map(graph.files.map((file) => [file.id, file]));
  const visited = new Set([start.id]);
  const queue = [{ id: start.id, depth: 0, chain: [start.path] }];
  const affected = [];
  let queueIndex = 0;
  let traversalTruncated = false;
  while (queueIndex < queue.length) {
    const current = queue[queueIndex++];
    if (current.depth >= maxDepth) continue;
    for (const parentId of reverse.get(current.id) || []) {
      if (visited.has(parentId)) continue;
      const parent = filesById.get(parentId);
      if (!parent) continue;
      if (affected.length >= maxNodes) {
        traversalTruncated = true;
        break;
      }
      visited.add(parentId);
      const item = {
        path: parent.path,
        depth: current.depth + 1,
        chain: [...current.chain, parent.path],
      };
      affected.push(item);
      queue.push({ id: parentId, depth: item.depth, chain: item.chain });
    }
    if (traversalTruncated) break;
  }
  const impactedTests = affected.filter((file) => {
    const segments = file.path.split("/");
    const name = segments.at(-1) || "";
    const supportedExtension = [
      ".js",
      ".jsx",
      ".ts",
      ".tsx",
      ".cjs",
      ".mjs",
      ".py",
      ".pyi",
      ".go",
      ".java",
    ].some((extension) => name.endsWith(extension));
    const conventionalTestName =
      /(?:\\.test|\\.spec)\\.(?:[cm]?[jt]sx?|py)$/.test(name) ||
      /^test_.*\\.py$/.test(name) ||
      /_test\\.go$/.test(name) ||
      /(?:Test|Tests)\\.java$/.test(name);
    return (
      segments.some((segment) =>
        ["__tests__", "test", "tests"].includes(segment),
      ) ||
      (supportedExtension && conventionalTestName)
    );
  });
  const testCoverage = impactedTests.map((testFile) => {
    const chain = testFile.chain || [startFile.path, testFile.path];
    const relationships = [];
    for (let index = 1; index < chain.length; index++) {
      const dependentPath = chain[index];
      const dependencyPath = chain[index - 1];
      const dependent = graph.files.find((file) => file.path === dependentPath);
      const dependency = graph.files.find(
        (file) => file.path === dependencyPath,
      );
      if (!dependent || !dependency) continue;
      const matchingEdges = graph.edges.filter(
        (edge) =>
          ["IMPORTS", "CALLS", "REFERENCES"].includes(edge.kind) &&
          nodeToFileId.get(edge.from) === dependent.id &&
          nodeToFileId.get(edge.to) === dependency.id,
      );
      for (const edge of matchingEdges)
        relationships.push({
          from: dependentPath,
          to: dependencyPath,
          kind: edge.kind,
          line: edge.line || null,
          evidence: edge.evidence,
          confidence: edge.confidence,
        });
    }
    const testSource =
      readSafeRepoFile(repositoryRoot, testFile.path, 512 * 1024) || "";
    const assertionCallCount = [
      ...testSource.matchAll(/\b(?:expect|assert)\s*(?:\.|\()/g),
    ].length;
    const assertionSemantics = {
      shapeAssertions: 0,
      statusAssertions: 0,
      valueAssertions: 0,
      syntaxOnly: true,
    };
    if (ts && testSource) {
      const testAst = ts.createSourceFile(
        testFile.path,
        testSource,
        ts.ScriptTarget.Latest,
        true,
        ts.ScriptKind.TS,
      );
      const visitAssertions = (node) => {
        if (
          ts.isCallExpression(node) &&
          ts.isPropertyAccessExpression(node.expression)
        ) {
          const method = node.expression.name.text;
          const receiver = node.expression.expression;
          const isExpectChain =
            ts.isCallExpression(receiver) &&
            ts.isIdentifier(receiver.expression) &&
            receiver.expression.text === "expect";
          const isShapeMatcher = [
            "toEqual",
            "toStrictEqual",
            "toMatchObject",
            "toHaveProperty",
          ].includes(method);
          if (isExpectChain && isShapeMatcher && node.arguments.length)
            assertionSemantics.shapeAssertions++;
          else if (
            isExpectChain &&
            ["toHaveStatus", "toBeStatus", "toHaveHttpStatus"].includes(method)
          )
            assertionSemantics.statusAssertions++;
          else if (
            isExpectChain &&
            [
              "toBeDefined",
              "toBeTruthy",
              "toBeFalsy",
              "toBe",
              "toContain",
              "toThrow",
            ].includes(method)
          )
            assertionSemantics.valueAssertions++;
        }
        if (
          ts.isCallExpression(node) &&
          ts.isPropertyAccessExpression(node.expression) &&
          ["deepEqual", "deepStrictEqual", "matchObject"].includes(
            node.expression.name.text,
          ) &&
          ts.isIdentifier(node.expression.expression) &&
          node.expression.expression.text === "assert"
        ) {
          assertionSemantics.shapeAssertions++;
        }
        ts.forEachChild(node, visitAssertions);
      };
      visitAssertions(testAst);
    }
    const contractCandidates = (graph.frameworkFacts || []).filter((fact) =>
      ["route", "api_client"].includes(fact.kind),
    );
    const referencedContracts = contractCandidates
      .filter((fact) => {
        const hints = [
          fact.value,
          fact.handler,
          fact.controller,
          fact.requestType,
          fact.responseType,
        ].filter(Boolean);
        return hints.some(
          (hint) =>
            String(hint).length >= 3 && testSource.includes(String(hint)),
        );
      })
      .map((fact) => ({
        kind: fact.kind,
        method: fact.method || null,
        path: fact.value,
        file: fact.file,
        line: fact.line,
        evidence: "test_source_literal_or_type_name_reference",
      }));
    return {
      path: testFile.path,
      depth: testFile.depth,
      chain,
      relationships,
      evidenceKinds: [
        ...new Set(relationships.map((item) => item.kind)),
      ].sort(),
      confidence:
        relationships.length &&
        relationships.every((item) => item.confidence === "high")
          ? "high_static_dependency_path"
          : "static_dependency_path",
      referencedContracts,
      assertionCallCount,
      assertionSemantics,
      contractAssessment:
        referencedContracts.length && assertionSemantics.shapeAssertions
          ? "test_references_contract_and_contains_shape_assertion_syntax"
          : referencedContracts.length
            ? "test_source_references_contract_not_assertion_semantics"
            : "no_static_contract_reference_found",
      assessment:
        "static_test_source_and_assertion_syntax_only_not_executed_or_behaviorally_verified",
      assertionVerified: false,
    };
  });
  const factsForFile = (file) =>
    file?.frameworkFacts ? Object.values(file.frameworkFacts).flat() : [];
  const fileFacts = factsForFile(startFile);
  const graphFacts = graph.frameworkFacts || [];
  const contracts = graphFacts.filter(
    (item) =>
      ["route", "api_client"].includes(item.kind) &&
      (item.file === startFile.path ||
        affected.some((f) => f.path === item.file)),
  );
  const dataObjects = graphFacts.filter(
    (item) =>
      item.kind === "entity" &&
      (item.file === startFile.path ||
        affected.some((f) => f.path === item.file)),
  );
  const configuration = graphFacts.filter(
    (item) =>
      item.kind === "config" &&
      (item.file === startFile.path ||
        affected.some((f) => f.path === item.file)),
  );
  const eventsAndQueues = graphFacts.filter(
    (item) =>
      ["event", "queue", "job"].includes(item.kind) &&
      (item.file === startFile.path ||
        affected.some((f) => f.path === item.file)),
  );
  const affectedFileIds = new Set([
    startFile.id,
    ...affected.map((file) => file.id),
  ]);
  const governanceNodeIds = new Set(
    graph.edges
      .filter(
        (edge) =>
          affectedFileIds.has(edge.from) &&
          ["DOCUMENTS", "REFERENCES_LEDGER_RECORD"].includes(edge.kind),
      )
      .map((edge) => edge.to),
  );
  const governanceRecords = (graph.nodes || [])
    .filter((node) => governanceNodeIds.has(node.id))
    .map((node) => ({
      id: node.recordId || null,
      type: node.recordType || "DOCUMENTATION",
      title: node.title || node.name,
      path: node.file,
      evidence: "linked_by_document_frontmatter_or_source_id_reference",
    }));
  const impactedPaths = new Set([
    startFile.path,
    ...affected.map((item) => item.path),
  ]);
  const nodeById = new Map((graph.nodes || []).map((node) => [node.id, node]));
  const databaseRelationships = graph.edges
    .filter(
      (edge) =>
        ["REFERENCES", "DEPENDS_ON"].includes(edge.kind) &&
        edge.evidence &&
        (edge.evidence === "sql_foreign_key_references_declaration" ||
          edge.evidence === "matching_databaseobject_identifier_across_files"),
    )
    .map((edge) => {
      const from = nodeById.get(edge.from);
      const to = nodeById.get(edge.to);
      return from &&
        to &&
        (impactedPaths.has(from.file) || impactedPaths.has(to.file))
        ? {
            from: { name: from.name, file: from.file, line: from.line },
            to: { name: to.name, file: to.file, line: to.line },
            kind: edge.kind,
            evidence: edge.evidence,
            confidence: edge.confidence,
            foreignKey: edge.foreignKey || null,
          }
        : null;
    })
    .filter(Boolean);
  const eventQueueRelationships = graph.edges
    .filter(
      (edge) =>
        edge.evidence ===
        "matching_event_or_queue_name_and_producer_consumer_roles",
    )
    .map((edge) => {
      const from = nodeById.get(edge.from);
      const to = nodeById.get(edge.to);
      return from &&
        to &&
        (impactedPaths.has(from.file) || impactedPaths.has(to.file))
        ? {
            name: from.name,
            producer: from.details?.role === "producer" ? from.file : to.file,
            consumer: from.details?.role === "producer" ? to.file : from.file,
            confidence: edge.confidence,
            evidence: edge.evidence,
          }
        : null;
    })
    .filter(Boolean);
  const packageComponents = graph.repository.packageComponents || [];
  const componentForFile = (filePath) =>
    packageComponents
      .filter(
        (component) =>
          component.path !== "." && filePath.startsWith(component.path + "/"),
      )
      .sort((a, b) => b.path.length - a.path.length)[0] || null;
  const componentDependencies = new Map();
  for (const edge of graph.edges.filter((item) => item.kind === "IMPORTS")) {
    const fromFile = graph.files.find((file) => file.id === edge.from);
    const toFile = graph.files.find((file) => file.id === edge.to);
    if (!fromFile || !toFile) continue;
    const from = componentForFile(fromFile.path);
    const to = componentForFile(toFile.path);
    if (
      from &&
      to &&
      from.path !== to.path &&
      (impactedPaths.has(fromFile.path) || impactedPaths.has(toFile.path))
    )
      componentDependencies.set(from.path + "->" + to.path, {
        from: from.name,
        fromPath: from.path,
        to: to.name,
        toPath: to.path,
        evidence: "resolved_local_module_import",
        confidence: "high",
      });
  }
  const riskFactors = [
    {
      factor: "reverse_dependency_count",
      value: affected.length,
      level:
        affected.length >= 20
          ? "high"
          : affected.length >= 5
            ? "medium"
            : "low",
    },
    {
      factor: "test_dependents",
      value: impactedTests.length,
      level: impactedTests.length ? "covered_candidates" : "unknown",
    },
    {
      factor: "unvalidated_static_data_flows",
      value: (graph.dataFlows || []).filter(
        (flow) =>
          impactedPaths.has(flow.file) &&
          flow.validation?.status ===
            "no_recognized_validation_on_tracked_value",
      ).length,
      level: (graph.dataFlows || []).some(
        (flow) =>
          impactedPaths.has(flow.file) &&
          flow.validation?.status ===
            "no_recognized_validation_on_tracked_value",
      )
        ? "review"
        : "unknown",
    },
    {
      factor: "unresolved_imports_in_index",
      value: graph.summary.unresolvedImports,
      level: graph.summary.unresolvedImports ? "uncertainty" : "low",
    },
    {
      factor: "impact_traversal_truncated",
      value: traversalTruncated,
      level: traversalTruncated ? "uncertainty" : "low",
    },
  ];
  return {
    found: true,
    target: targetFact
      ? {
          kind: targetFact.kind,
          name: targetFact.name,
          file: targetFact.file,
          line: targetFact.line,
        }
      : startFile.path,
    targetSymbol: targetSymbol
      ? {
          id: targetSymbol.id,
          name: targetSymbol.name,
          kind: targetSymbol.kind,
          line: targetSymbol.line,
        }
      : null,
    directDependents: affected.filter((f) => f.depth === 1),
    transitiveDependents: affected.filter((f) => f.depth > 1),
    affectedTests: impactedTests,
    testCoverage,
    testCoverageSummary: {
      candidateFiles: testCoverage.length,
      withResolvedStaticEvidence: testCoverage.filter(
        (item) => item.relationships.length > 0,
      ).length,
      assertionBehaviorVerified: false,
    },
    totalAffected: affected.length,
    relationshipCounts,
    impactCategories: {
      apiContracts: contracts,
      apiContractRelationships: graph.edges
        .filter(
          (edge) =>
            edge.evidence === "static_http_client_path_and_method_match",
        )
        .map((edge) => ({
          from: nodeById.get(edge.from),
          to: nodeById.get(edge.to),
          confidence: edge.confidence,
          evidence: edge.evidence,
          contractHints: edge.contractHints || null,
        }))
        .filter(
          (item) =>
            item.from &&
            item.to &&
            (impactedPaths.has(item.from.file) ||
              impactedPaths.has(item.to.file)),
        ),
      databaseObjects: dataObjects,
      databaseRelationships,
      configuration,
      eventsAndQueues,
      eventQueueRelationships,
      componentDependencies: [...componentDependencies.values()].sort(
        (a, b) =>
          a.fromPath.localeCompare(b.fromPath) ||
          a.toPath.localeCompare(b.toPath),
      ),
      externalIntegrations: graphFacts.filter(
        (item) => item.kind === "integration" && impactedPaths.has(item.file),
      ),
      dataFlows: (graph.dataFlows || []).filter(
        (flow) =>
          impactedPaths.has(flow.file) ||
          (flow.source || []).some((source) => impactedPaths.has(source.file)),
      ),
      validationFacts: (graph.validationFacts || []).filter((fact) =>
        impactedPaths.has(fact.file),
      ),
      runtimeEvidence: graph.runtimeEvidence
        ? {
            provenance: graph.runtimeEvidence.provenance,
            reportPath: graph.runtimeEvidence.reportPath,
            routes: (graph.runtimeEvidence.routes || []).filter((route) =>
              impactedPaths.has(route.file),
            ),
            lines: (graph.runtimeEvidence.files || []).filter((file) =>
              impactedPaths.has(file.file),
            ),
          }
        : null,
      governanceRecords,
      tests: impactedTests,
      testCoverage,
    },
    knowledgeGaps: [
      ...(!graphFacts.some((item) => item.kind === "integration")
        ? [
            "No external integration extractor is configured; inspect SDK/client usage manually.",
          ]
        : []),
      ...(!graphFacts.some((item) => item.kind === "deployment")
        ? [
            "Deployment and operational observability relationships are not extracted.",
          ]
        : []),
      ...(graph.summary.unresolvedImports
        ? ["Unresolved local imports can hide additional dependents."]
        : []),
      ...(traversalTruncated
        ? [
            "Impact traversal reached the configured maxNodes limit; additional dependents may be omitted. Increase maxNodes and rerun for a broader report.",
          ]
        : []),
      ...(!graph.runtimeEvidence
        ? [
            "No external runtime coverage report has been imported; execution status is unknown.",
          ]
        : []),
    ],
    sourceFacts: fileFacts,
    riskFactors,
    graphHash: graph.graphHash,
    snapshot: {
      revision: graph.repository.revision || null,
      indexedAt: graph.repository.indexedAt || null,
      graphHash: graph.graphHash,
    },
    traversal: {
      maxDepth,
      maxNodes,
      affectedCount: affected.length,
      truncated: traversalTruncated,
    },
    freshness: manifest?.stale ? "stale" : "snapshot_only",
    confidence: graph.extractor?.typeChecker
      ? "static_imports_typechecked_calls_references_and_framework_patterns"
      : "static_import_graph_and_framework_patterns",
    limitations: [
      "Framework facts are conservative syntax-pattern detections, not runtime-confirmed registrations.",
      "Static data-flow is syntax-level and bounded to direct calls/imported local functions (depth four), lexical aliases, simple object-literal properties, direct inline callback parameters and conservative branch/loop/try/switch joins; general heap aliasing, nested/computed property resolution, non-inline callbacks, reflection, dynamic dispatch and precise control-flow semantics remain unsupported.",
      "Recognized schema parse calls and decorator declarations are static evidence, not proof of runtime validator configuration or execution.",
      "LCOV line hits are external report claims; they do not prove assertion quality, successful business behavior or production execution.",
      "Test coverage entries show static dependency paths and assertion syntax only; they do not independently prove tests were executed.",
      "Cross-file API, schema, event, config and external dependency propagation remains incomplete.",
      "Risk factors are descriptive, not an approval or correctness decision.",
    ],
  };
}

export function generateCodeContext(repositoryRoot, options = {}) {
  const root = fs.realpathSync(path.resolve(repositoryRoot));
  const { graph, manifest } = loadCodeGraph(root);
  const task = String(options.task || "");
  const requestedBudget = Number(options.maxChars);
  const budget =
    Number.isFinite(requestedBudget) && requestedBudget > 0
      ? Math.max(500, Math.min(requestedBudget, 50000))
      : 12000;
  const requestedTokenBudget = Number(options.maxTokens);
  const tokenBudget =
    Number.isFinite(requestedTokenBudget) && requestedTokenBudget > 0
      ? Math.max(500, Math.min(Math.floor(requestedTokenBudget), 100000))
      : null;
  const requestedFiles = Number(options.maxFiles);
  const maxFiles =
    Number.isFinite(requestedFiles) && requestedFiles > 0
      ? Math.max(1, Math.min(requestedFiles, 40))
      : 12;
  const mandatoryGovernance =
    "Existing Project Ledger scope, approval, evidence and verification gates remain authoritative and are not replaced by this context.";
  if (manifest?.stale) {
    return {
      schemaVersion: 2,
      kind: "task_context",
      task,
      budgetChars: budget,
      maxFiles,
      usedChars: mandatoryGovernance.length,
      estimatedTokens: Math.ceil(mandatoryGovernance.length / 4),
      tokenBudget,
      usedTokenUpperBound: Buffer.byteLength(mandatoryGovernance),
      tokenEstimator:
        "UTF-8 byte upper bound (conservative, not tokenizer-exact)",
      graphHash: graph.graphHash,
      freshness: "stale",
      staleReasons: manifest.staleReasons || [],
      mandatoryGovernance,
      ledgerContext: [],
      files: [],
      documents: [],
      included: { sourceFiles: 0, documents: 0, ledgerRecords: 0 },
      omitted: {
        sourceCandidates: graph.files.length,
        documentCandidates: (graph.documentationFiles || []).length,
      },
      knowledgeGaps: [
        "The source graph is stale; run project-ledger sync before generating source context.",
      ],
      limitations: ["Stale source excerpts are deliberately withheld."],
    };
  }
  const terms = task
    .toLowerCase()
    .split(/[^a-z0-9_$.-]+/)
    .filter((x) => x.length > 2);
  const documentationFiles = graph.documentationFiles || [];
  const requestedRecordIds = new Set(
    [
      ...task.matchAll(
        /\b(?:REQ|SPEC|ADR|TASK|PLAN|EPIC|CHG|RUN|EVD)-\d{3,}\b/g,
      ),
    ].map((match) => match[0]),
  );
  const recordAdjacency = new Map();
  for (const doc of documentationFiles) {
    const related = [
      ...new Set([doc.recordId, ...(doc.references || [])].filter(Boolean)),
    ];
    for (const recordId of related) {
      if (!recordAdjacency.has(recordId))
        recordAdjacency.set(recordId, new Set());
      for (const neighbor of related)
        if (neighbor !== recordId) recordAdjacency.get(recordId).add(neighbor);
    }
  }
  const ledgerRecordClosure = new Set();
  const recordQueue = [...requestedRecordIds];
  const recordClosureLimit = Math.min(
    5000,
    Math.max(100, documentationFiles.length * 2 + requestedRecordIds.size),
  );
  while (recordQueue.length && ledgerRecordClosure.size < recordClosureLimit) {
    const recordId = recordQueue.shift();
    if (ledgerRecordClosure.has(recordId)) continue;
    ledgerRecordClosure.add(recordId);
    for (const neighbor of recordAdjacency.get(recordId) || []) {
      if (!ledgerRecordClosure.has(neighbor)) recordQueue.push(neighbor);
    }
  }
  const ledgerRecordClosureTruncated = recordQueue.some(
    (recordId) => !ledgerRecordClosure.has(recordId),
  );
  const relevantDocuments = documentationFiles.filter(
    (doc) =>
      ledgerRecordClosure.has(doc.recordId) ||
      (doc.references || []).some((recordId) =>
        ledgerRecordClosure.has(recordId),
      ),
  );
  const relevantDocumentNodeIds = new Set(
    relevantDocuments.map((doc) => doc.nodeId),
  );
  const ledgerLinkedFileIds = new Set(
    graph.edges
      .filter(
        (edge) =>
          relevantDocumentNodeIds.has(edge.to) &&
          ["DOCUMENTS", "REFERENCES_LEDGER_RECORD"].includes(edge.kind),
      )
      .map((edge) => edge.from),
  );
  const ledgerLinkedPaths = new Set([
    ...relevantDocuments.flatMap((doc) => doc.sourceFiles || []),
    ...graph.files
      .filter((file) => ledgerLinkedFileIds.has(file.id))
      .map((file) => file.path),
  ]);
  const scored = graph.files
    .map((file) => {
      const haystack = [
        file.path,
        ...file.symbolIds.map(
          (sid) => graph.symbols.find((s) => s.id === sid)?.name || "",
        ),
      ]
        .join(" ")
        .toLowerCase();
      const keywordScore = terms.reduce(
        (n, term) => n + (haystack.includes(term) ? 1 : 0),
        0,
      );
      const matchedSymbols = graph.symbols.filter(
        (symbol) =>
          symbol.file === file.path &&
          terms.some((term) => symbol.name.toLowerCase().includes(term)),
      );
      const symbolRanges = matchedSymbols.slice(0, 5).map((symbol) => ({
        name: symbol.name,
        kind: symbol.kind,
        startLine: symbol.line,
        endLine: symbol.endLine || symbol.line,
        startOffset: symbol.start,
        endOffset: symbol.end,
      }));
      return {
        file,
        keywordScore,
        symbolRanges,
        score: keywordScore * 100 + (ledgerLinkedPaths.has(file.path) ? 25 : 0),
        via: ledgerLinkedPaths.has(file.path)
          ? keywordScore
            ? "ledger_record_link+task_match"
            : "ledger_record_link"
          : "task_match",
      };
    })
    .filter((x) => x.score > 0)
    .sort(
      (a, b) => b.score - a.score || a.file.path.localeCompare(b.file.path),
    );

  const fileById = new Map(graph.files.map((file) => [file.id, file]));
  const nodeToFileId = new Map(graph.files.map((file) => [file.id, file.id]));
  for (const symbol of graph.symbols) {
    const owner = graph.files.find((file) => file.path === symbol.file);
    if (owner) nodeToFileId.set(symbol.id, owner.id);
  }
  for (const node of graph.nodes || []) {
    if (!node.file) continue;
    const owner = graph.files.find((file) => file.path === node.file);
    if (owner) nodeToFileId.set(node.id, owner.id);
  }
  const adjacency = new Map();
  for (const edge of graph.edges) {
    if (!["IMPORTS", "CALLS", "REFERENCES"].includes(edge.kind)) continue;
    const from = nodeToFileId.get(edge.from);
    const to = nodeToFileId.get(edge.to);
    if (!from || !to || from === to) continue;
    if (!adjacency.has(from)) adjacency.set(from, []);
    if (!adjacency.has(to)) adjacency.set(to, []);
    adjacency.get(from).push({ id: to, kind: edge.kind });
    adjacency.get(to).push({ id: from, kind: edge.kind });
  }

  const ranked = new Map();
  const seedCandidates = [
    ...new Map(
      [
        ...scored.slice(0, 4),
        ...scored.filter((item) => item.keywordScore > 0).slice(0, 4),
      ].map((item) => [item.file.id, item]),
    ).values(),
  ];
  const queue = seedCandidates.map((item) => ({
    id: item.file.id,
    score: item.score,
    depth: 0,
    via: item.via,
    symbolRanges: item.symbolRanges || [],
  }));
  while (queue.length && ranked.size < maxFiles * 3) {
    const current = queue.shift();
    const prior = ranked.get(current.id);
    if (prior && (prior.depth < current.depth || prior.score >= current.score))
      continue;
    const file = fileById.get(current.id);
    if (!file || current.depth > 2) continue;
    ranked.set(current.id, {
      file,
      score: current.score,
      depth: current.depth,
      via: current.via,
      symbolRanges: current.symbolRanges || [],
    });
    if (current.depth === 2) continue;
    const neighbors = (adjacency.get(current.id) || []).sort(
      (a, b) => a.id.localeCompare(b.id) || a.kind.localeCompare(b.kind),
    );
    for (const neighbor of neighbors) {
      queue.push({
        id: neighbor.id,
        score: current.score * 0.6,
        depth: current.depth + 1,
        via: neighbor.kind,
      });
    }
  }
  const candidates = [...ranked.values()]
    .sort(
      (a, b) =>
        b.score - a.score ||
        a.depth - b.depth ||
        a.file.path.localeCompare(b.file.path),
    )
    .slice(0, maxFiles);

  const docsScored = (graph.documentationFiles || [])
    .map((file) => {
      const content = readSafeRepoFile(root, file.path, 512 * 1024) || "";
      const text = (file.path + "\n" + content).toLowerCase();
      const keywordScore = terms.reduce(
        (n, term) => n + (text.includes(term) ? 1 : 0),
        0,
      );
      return {
        file,
        content,
        score:
          keywordScore +
          (ledgerRecordClosure.has(file.recordId)
            ? 100
            : (file.references || []).some((recordId) =>
                  ledgerRecordClosure.has(recordId),
                )
              ? 50
              : 0),
      };
    })
    .filter((x) => x.score > 0)
    .sort(
      (a, b) => b.score - a.score || a.file.path.localeCompare(b.file.path),
    );
  const selected = [];
  const selectedDocuments = [];
  const ledgerContext = [];
  let used = mandatoryGovernance.length;
  let usedTokenUpperBound = Buffer.byteLength(mandatoryGovernance);
  for (const rel of [".project/context.yaml", ".project/project.yaml"]) {
    const source = readSafeRepoFile(root, rel, 64 * 1024);
    if (!source) continue;
    const excerptResult = relevantExcerpt(
      source,
      terms,
      Math.min(1200, Math.max(0, Math.floor(budget * 0.2))),
    );
    const excerpt = excerptResult.text;
    const excerptBytes = Buffer.byteLength(excerpt);
    if (
      !excerpt ||
      used + excerpt.length > budget ||
      (tokenBudget !== null && usedTokenUpperBound + excerptBytes > tokenBudget)
    )
      continue;
    ledgerContext.push({
      path: rel,
      excerpt,
      sourceRanges: excerptResult.sourceRanges,
      excerptMode: excerptResult.selectionMode || "keyword_line_windows",
    });
    used += excerpt.length;
    usedTokenUpperBound += excerptBytes;
  }
  const documentReserve = docsScored.length
    ? Math.min(4000, Math.floor(budget * 0.35))
    : 0;
  const sourceBudget = Math.max(0, budget - used - documentReserve);
  for (const item of candidates) {
    const source = readSafeRepoFile(root, item.file.path, 2 * 1024 * 1024);
    if (source === null || used >= budget - documentReserve) continue;
    const excerptResult = relevantExcerpt(
      source,
      terms,
      Math.min(3000, budget - used - documentReserve),
      item.symbolRanges,
    );
    const excerpt = excerptResult.text;
    const excerptBytes = Buffer.byteLength(excerpt);
    if (
      !excerpt ||
      used + excerpt.length > budget - documentReserve ||
      (tokenBudget !== null && usedTokenUpperBound + excerptBytes > tokenBudget)
    )
      continue;
    selected.push({
      path: item.file.path,
      score: item.score,
      depth: item.depth,
      relatedVia: item.via,
      hash: item.file.hash,
      matchedSymbols: item.symbolRanges.map((symbol) => symbol.name),
      excerpt,
      sourceRanges: excerptResult.sourceRanges,
      excerptMode: excerptResult.selectionMode || "keyword_line_windows",
    });
    used += excerpt.length;
    usedTokenUpperBound += excerptBytes;
  }
  for (const item of docsScored) {
    if (used >= budget) break;
    const excerptResult = relevantExcerpt(
      item.content,
      terms,
      Math.min(4000, budget - used),
    );
    const excerpt = excerptResult.text;
    const excerptBytes = Buffer.byteLength(excerpt);
    if (
      !excerpt ||
      used + excerpt.length > budget ||
      (tokenBudget !== null && usedTokenUpperBound + excerptBytes > tokenBudget)
    )
      continue;
    selectedDocuments.push({
      path: item.file.path,
      recordId: item.file.recordId,
      recordType: item.file.recordType,
      references: item.file.references,
      score: item.score,
      hash: item.file.hash,
      excerpt,
      sourceRanges: excerptResult.sourceRanges,
      excerptMode: excerptResult.selectionMode || "keyword_line_windows",
    });
    used += excerpt.length;
    usedTokenUpperBound += excerptBytes;
  }
  return {
    schemaVersion: 2,
    kind: "task_context",
    task,
    budgetChars: budget,
    tokenBudget,
    maxFiles,
    usedChars: used,
    usedTokenUpperBound,
    ledgerRecordClosure: [...ledgerRecordClosure].sort(),
    ledgerRecordClosureTruncated,
    ledgerRecordClosureLimit: recordClosureLimit,
    estimatedTokens: Math.ceil(used / 4),
    tokenEstimator:
      "UTF-8 byte upper bound for enforced maxTokens (conservative, not tokenizer-exact); chars/4 estimate is informational only",
    graphHash: graph.graphHash,
    freshness: manifest?.stale ? "stale" : "snapshot_only",
    mandatoryGovernance,
    ledgerContext,
    files: selected,
    documents: selectedDocuments,
    included: {
      sourceFiles: selected.length,
      documents: selectedDocuments.length,
      ledgerContextFiles: ledgerContext.length,
      ledgerRecords: selectedDocuments.filter((item) => item.recordId).length,
    },
    omitted: {
      sourceCandidates: Math.max(0, candidates.length - selected.length),
      documentCandidates: Math.max(
        0,
        docsScored.length - selectedDocuments.length,
      ),
    },
    knowledgeGaps: [
      ...(ledgerRecordClosureTruncated
        ? [
            "Ledger record reference closure reached its safety limit; additional linked records may be omitted.",
          ]
        : []),
      ...(selected.length || selectedDocuments.length || ledgerContext.length
        ? []
        : [
            "No indexed source file, symbol, active Ledger context or documentation matched the supplied task terms.",
          ]),
    ],
    limitations: [
      "Keyword retrieval is deterministic and not semantic search.",
      "Related-file closure follows at most two hops over indexed import/call/reference edges.",
      "Ledger record references are expanded as a bounded bidirectional connected component (up to the reported safety limit); truncation is explicitly reported.",
      "Source excerpts use exact AST declaration slices when symbol matches are available and bounded line windows otherwise; redaction is heuristic, so review source directly before acting.",
      "maxTokens is enforced using UTF-8 byte length as a conservative upper bound; this is not an exact model tokenizer count. The chars/4 estimate is informational only.",
    ],
  };
}

export function syncCodeGraph(repositoryRoot = process.cwd()) {
  const syncStarted = performance.now();
  const root = fs.realpathSync(path.resolve(repositoryRoot));
  const previous = readJson(indexPaths(root).graph);
  const next = buildCodeGraph(root, { previousGraph: previous });
  const oldByPath = new Map(
    (previous?.files || []).map((f) => [f.path, f.hash]),
  );
  const newByPath = new Map(next.files.map((f) => [f.path, f.hash]));
  const added = [...newByPath.keys()].filter((p) => !oldByPath.has(p)).sort();
  const removed = [...oldByPath.keys()].filter((p) => !newByPath.has(p)).sort();
  const changed = [...newByPath.keys()]
    .filter((p) => oldByPath.has(p) && oldByPath.get(p) !== newByPath.get(p))
    .sort();
  const oldDocs = new Map(
    (previous?.documentationFiles || []).map((file) => [file.path, file.hash]),
  );
  const newDocs = new Map(
    next.documentationFiles.map((file) => [file.path, file.hash]),
  );
  const documentationAdded = [...newDocs.keys()]
    .filter((p) => !oldDocs.has(p))
    .sort();
  const documentationRemoved = [...oldDocs.keys()]
    .filter((p) => !newDocs.has(p))
    .sort();
  const documentationChanged = [...newDocs.keys()]
    .filter((p) => oldDocs.has(p) && oldDocs.get(p) !== newDocs.get(p))
    .sort();
  const oldMetadata = previous?.repository?.metadataHashes || {};
  const newMetadata = next.repository.metadataHashes || {};
  const metadataChanged = [
    ...new Set([...Object.keys(oldMetadata), ...Object.keys(newMetadata)]),
  ]
    .filter((name) => oldMetadata[name] !== newMetadata[name])
    .sort();
  const persisted = persistCodeGraph(root, next, { operation: "sync" });
  const incrementalParse = Boolean(
    previous && previous.schemaVersion === SCHEMA_VERSION,
  );
  return {
    added,
    removed,
    changed,
    documentationAdded,
    documentationRemoved,
    documentationChanged,
    metadataChanged,
    indexedFiles: next.summary.files,
    parsedFiles: next.summary.parsedFiles,
    reusedFiles: next.summary.reusedFiles,
    dependencyReparsedFiles: next.summary.dependencyReparsedFiles || [],
    incrementalParse,
    parserFullRebuild: !incrementalParse,
    semanticAnalysisRebuilt: !next.summary.semanticAnalysisReused,
    semanticAnalysisReused: next.summary.semanticAnalysisReused,
    semanticAnalysisPartiallyReused:
      next.summary.semanticAnalysisPartiallyReused,
    semanticFilesAnalyzed: next.summary.semanticFilesAnalyzed,
    semanticFilesReused: next.summary.semanticFilesReused,
    semanticProgramCacheUsed: next.summary.semanticProgramCacheUsed,
    semanticProgramReusedFiles: next.summary.semanticProgramReusedFiles,
    semanticInvalidationReason: next.summary.semanticInvalidationReason,
    durationMs: Math.round(performance.now() - syncStarted),
    graphHash: persisted.graph.graphHash,
    previousGraphAvailable: Boolean(previous),
  };
}

export function compareCodeGraphs(repositoryRoot = process.cwd()) {
  const root = fs.realpathSync(path.resolve(repositoryRoot));
  const paths = indexPaths(root);
  const current = readJson(paths.graph);
  const previous = readJson(paths.previous);
  if (!current || !previous)
    return {
      comparable: false,
      reason:
        "A previous and current graph snapshot are required. Run index, make changes, then sync.",
    };
  const { manifest } = loadCodeGraph(root);
  const previousValidation = validateCodeGraph(previous);
  if (!previousValidation.valid)
    throw new Error(
      "PREVIOUS_CODE_GRAPH_CORRUPT: " + previousValidation.errors.join("; "),
    );
  const before = new Map(previous.files.map((f) => [f.path, f.hash]));
  const after = new Map(current.files.map((f) => [f.path, f.hash]));
  const beforeMetadata = previous.repository?.metadataHashes || {};
  const afterMetadata = current.repository?.metadataHashes || {};
  const metadataChanged = [
    ...new Set([...Object.keys(beforeMetadata), ...Object.keys(afterMetadata)]),
  ]
    .filter((name) => beforeMetadata[name] !== afterMetadata[name])
    .sort();
  const beforeDocs = new Map(
    (previous.documentationFiles || []).map((file) => [file.path, file.hash]),
  );
  const afterDocs = new Map(
    (current.documentationFiles || []).map((file) => [file.path, file.hash]),
  );
  const documentationAdded = [...afterDocs.keys()]
    .filter((p) => !beforeDocs.has(p))
    .sort();
  const documentationRemoved = [...beforeDocs.keys()]
    .filter((p) => !afterDocs.has(p))
    .sort();
  const documentationChanged = [...afterDocs.keys()]
    .filter((p) => beforeDocs.has(p) && beforeDocs.get(p) !== afterDocs.get(p))
    .sort();
  const beforeNodes = new Map(
    (previous.nodes || []).map((node) => [node.id, JSON.stringify(node)]),
  );
  const afterNodes = new Map(
    (current.nodes || []).map((node) => [node.id, JSON.stringify(node)]),
  );
  const beforeEdges = new Map(
    (previous.edges || []).map((edge) => [edge.id, JSON.stringify(edge)]),
  );
  const afterEdges = new Map(
    (current.edges || []).map((edge) => [edge.id, JSON.stringify(edge)]),
  );
  const changedNodes = [...afterNodes.keys()].filter(
    (id) => beforeNodes.has(id) && beforeNodes.get(id) !== afterNodes.get(id),
  );
  const changedEdges = [...afterEdges.keys()].filter(
    (id) => beforeEdges.has(id) && beforeEdges.get(id) !== afterEdges.get(id),
  );
  return {
    comparable: true,
    beforeGraphHash: previous.graphHash,
    afterGraphHash: current.graphHash,
    stale: Boolean(manifest.stale),
    staleReasons: manifest.staleReasons || [],
    workingTreeAttribution: {
      baselineDirtyPaths: manifest.baselineDirtyPaths || [],
      preexistingDirtyPaths: manifest.preexistingDirtyPaths || [],
      changedSinceIndexPaths: manifest.changedSinceIndexPaths || [],
      unindexedDirtyPaths: manifest.unindexedDirtyPaths || [],
    },
    metadataChanged,
    documentationAdded,
    documentationRemoved,
    documentationChanged,
    added: [...after.keys()].filter((p) => !before.has(p)).sort(),
    removed: [...before.keys()].filter((p) => !after.has(p)).sort(),
    changed: [...after.keys()]
      .filter((p) => before.has(p) && before.get(p) !== after.get(p))
      .sort(),
    graphChanges: {
      addedNodes: [...afterNodes.keys()]
        .filter((id) => !beforeNodes.has(id))
        .map((id) => current.nodes.find((node) => node.id === id)),
      removedNodes: [...beforeNodes.keys()]
        .filter((id) => !afterNodes.has(id))
        .map((id) => previous.nodes.find((node) => node.id === id)),
      changedNodes: changedNodes.map((id) =>
        current.nodes.find((node) => node.id === id),
      ),
      addedEdges: [...afterEdges.keys()]
        .filter((id) => !beforeEdges.has(id))
        .map((id) => current.edges.find((edge) => edge.id === id)),
      removedEdges: [...beforeEdges.keys()]
        .filter((id) => !afterEdges.has(id))
        .map((id) => previous.edges.find((edge) => edge.id === id)),
      changedEdges: changedEdges.map((id) =>
        current.edges.find((edge) => edge.id === id),
      ),
    },
    note: "File hashes and graph node/edge changes are compared. Static graph differences do not prove runtime behavior changes.",
  };
}

export function generateOnboardingReport(repositoryRoot = process.cwd()) {
  const root = fs.realpathSync(path.resolve(repositoryRoot));
  const { graph, manifest } = loadCodeGraph(root);
  const packageSource = readSafeRepoFile(root, "package.json", 256 * 1024);
  let packageJson = {};
  try {
    packageJson = packageSource ? JSON.parse(packageSource) : {};
  } catch {}
  const readme = readSafeRepoFile(root, "README.md", 512 * 1024) || "";
  const purpose = readme
    .split("\n")
    .map((line) => line.trim())
    .filter(
      (line) =>
        line &&
        !line.startsWith("#") &&
        !line.startsWith("!") &&
        !line.startsWith("[") &&
        !line.startsWith("```"),
    )
    .slice(0, 3)
    .join(" ");
  const directories = [
    ...new Set(
      graph.files
        .map((f) => path.posix.dirname(f.path))
        .filter((d) => d !== "."),
    ),
  ].sort();
  const symbolsByFile = new Map();
  for (const symbol of graph.symbols)
    symbolsByFile.set(symbol.file, (symbolsByFile.get(symbol.file) || 0) + 1);
  const centralFiles = graph.files
    .map((file) => ({
      path: file.path,
      symbols: symbolsByFile.get(file.path) || 0,
      importedBy: graph.edges.filter(
        (edge) => edge.kind === "IMPORTS" && edge.to === file.id,
      ).length,
    }))
    .sort(
      (a, b) =>
        b.importedBy - a.importedBy ||
        b.symbols - a.symbols ||
        a.path.localeCompare(b.path),
    )
    .slice(0, 12);
  const facts = graph.frameworkFacts || [];
  const frameworks = [
    ...new Set(
      graph.files.flatMap((file) => file.frameworkFacts?.frameworks || []),
    ),
  ].sort();
  const nodeById = new Map((graph.nodes || []).map((node) => [node.id, node]));
  const fileById = new Map(graph.files.map((file) => [file.id, file]));
  const eventQueueFlows = graph.edges
    .filter(
      (edge) =>
        edge.kind === "DEPENDS_ON" &&
        edge.evidence ===
          "matching_event_or_queue_name_and_producer_consumer_roles",
    )
    .flatMap((edge) => {
      const left = nodeById.get(edge.from);
      const right = nodeById.get(edge.to);
      if (!left || !right) return [];
      const producer = left.details?.role === "producer" ? left : right;
      const consumer = producer.id === left.id ? right : left;
      return [
        {
          name: producer.name,
          kind: producer.kind,
          producer: { file: producer.file, line: producer.line },
          consumer: { file: consumer.file, line: consumer.line },
          confidence: edge.confidence,
          evidence: edge.evidence,
        },
      ];
    })
    .sort(
      (a, b) =>
        String(a.name).localeCompare(String(b.name)) ||
        a.producer.file.localeCompare(b.producer.file),
    );
  const sqlRelationships = graph.edges
    .filter(
      (edge) =>
        edge.kind === "REFERENCES" &&
        edge.evidence === "sql_foreign_key_references_declaration",
    )
    .map((edge) => {
      const from = nodeById.get(edge.from);
      const to = nodeById.get(edge.to);
      return from && to
        ? {
            from: { table: from.name, file: from.file, line: from.line },
            to: { table: to.name, file: to.file, line: to.line },
            foreignKey: edge.foreignKey || null,
            confidence: edge.confidence,
            evidence: edge.evidence,
          }
        : null;
    })
    .filter(Boolean);
  const componentForFile = (filePath) =>
    (graph.repository.packageComponents || [])
      .filter(
        (component) =>
          component.path !== "." && filePath.startsWith(component.path + "/"),
      )
      .sort((a, b) => b.path.length - a.path.length)[0] || null;
  const componentDependencies = new Map();
  for (const edge of graph.edges.filter((item) => item.kind === "IMPORTS")) {
    const fromFile = fileById.get(edge.from);
    const toFile = fileById.get(edge.to);
    if (!fromFile || !toFile) continue;
    const from = componentForFile(fromFile.path);
    const to = componentForFile(toFile.path);
    if (!from || !to || from.path === to.path) continue;
    componentDependencies.set(from.path + "->" + to.path, {
      from: from.name,
      fromPath: from.path,
      to: to.name,
      toPath: to.path,
      evidence: "resolved_local_module_import",
      confidence: "high",
    });
  }
  const entryPoints = [
    ...new Set(
      [
        packageJson.main,
        packageJson.module,
        packageJson.types,
        ...Object.values(
          typeof packageJson.bin === "string"
            ? { default: packageJson.bin }
            : packageJson.bin || {},
        ),
        ...graph.files
          .filter((file) =>
            /(^|\/)(main|index|server|app)\.[cm]?[jt]sx?$/.test(file.path),
          )
          .map((file) => file.path),
      ].filter(
        (value) =>
          typeof value === "string" && value && !value.startsWith("../"),
      ),
    ),
  ].sort();
  const scripts =
    packageJson.scripts && typeof packageJson.scripts === "object"
      ? packageJson.scripts
      : {};
  const languageCounts = graph.files.reduce((counts, file) => {
    counts[file.language] = (counts[file.language] || 0) + 1;
    return counts;
  }, {});
  return {
    schemaVersion: 2,
    kind: "developer_onboarding",
    project: {
      name: packageJson.name || path.basename(root),
      version: packageJson.version || null,
      description: packageJson.description || null,
      purpose: purpose || null,
    },
    architecture: {
      directories,
      centralFiles,
      entryPoints,
      frameworks,
      languageCounts,
      components: graph.repository.packageComponents || [],
      tooling: {
        testSystems: (graph.repository.packageComponents || [])
          .filter(
            (component) =>
              component.testTools?.length || component.testScripts?.length,
          )
          .map((component) => ({
            component: component.name,
            path: component.path,
            tools: component.testTools || [],
            scripts: component.testScripts || [],
          })),
        buildSystems: (graph.repository.packageComponents || [])
          .filter(
            (component) =>
              component.buildTools?.length || component.buildScripts?.length,
          )
          .map((component) => ({
            component: component.name,
            path: component.path,
            tools: component.buildTools || [],
            scripts: component.buildScripts || [],
          })),
      },
      componentDependencies: [...componentDependencies.values()].sort(
        (a, b) =>
          a.fromPath.localeCompare(b.fromPath) ||
          a.toPath.localeCompare(b.toPath),
      ),
      eventQueueFlows,
      sqlRelationships,
      apiContractRelationships: graph.edges
        .filter(
          (edge) =>
            edge.evidence === "static_http_client_path_and_method_match",
        )
        .map((edge) => {
          const from = nodeById.get(edge.from);
          const to = nodeById.get(edge.to);
          return from && to
            ? {
                client: {
                  file: from.file,
                  line: from.line,
                  method: from.details.method,
                  path: from.details.path,
                },
                server: {
                  file: to.file,
                  line: to.line,
                  method: to.details.method,
                  path: to.name,
                },
                confidence: edge.confidence,
                evidence: edge.evidence,
                contractHints: edge.contractHints || null,
              }
            : null;
        })
        .filter(Boolean),
      externalIntegrations: facts.filter((item) => item.kind === "integration"),
      indexedFiles: graph.summary.files,
      symbols: graph.summary.symbols,
      importEdges: graph.edges.filter((e) => e.kind === "IMPORTS").length,
      apiRoutes: facts.filter((item) => item.kind === "route"),
      apiClients: facts.filter((item) => item.kind === "api_client"),
      externalIntegrations: facts.filter((item) => item.kind === "integration"),
      databaseObjects: facts.filter((item) => item.kind === "entity"),
      configurationKeys: facts.filter((item) => item.kind === "config"),
      eventsAndQueues: facts.filter((item) =>
        ["event", "queue", "job"].includes(item.kind),
      ),
    },
    development: { scripts, scriptCommandsAreMetadataOnly: true },
    documentation: graph.documentationFiles || [],
    linkedLedgerRecords: (graph.documentationFiles || [])
      .filter((doc) => doc.recordId)
      .map((doc) => ({
        id: doc.recordId,
        type: doc.recordType,
        title: doc.title,
        path: doc.path,
        references: doc.references,
        sourceFiles: doc.sourceFiles,
      })),
    freshness: {
      stale: manifest.stale,
      reasons: manifest.staleReasons || [],
      indexedAt: graph.repository.indexedAt,
      revision: graph.repository.revision,
    },
    evidencePolicy:
      "Declarations and framework facts are TypeScript AST syntax evidence; local imports are module-resolver results; CALLS and REFERENCES are TypeScript type-checker results when resolved to indexed declarations. Framework facts are medium-confidence static patterns, not runtime registration proof. Documentation statements are linked separately.",
    knowledgeGaps: [
      ...(readme
        ? []
        : ["README.md purpose and setup documentation is missing."]),
      ...((graph.documentationFiles || []).length
        ? []
        : ["No Markdown documentation was discovered."]),
      ...(graph.summary.unresolvedImports
        ? [
            `${graph.summary.unresolvedImports} imports were unresolved by TypeScript module resolution.`,
          ]
        : []),
      ...(!graph.files.length
        ? ["No supported JavaScript/TypeScript source files were indexed."]
        : []),
      ...(!facts.some((item) => item.kind === "route")
        ? [
            "No supported framework API routes were detected; verify manually if the project exposes APIs.",
          ]
        : []),
      ...(!facts.some((item) => item.kind === "entity")
        ? ["No supported ORM entity declarations were detected."]
        : []),
    ],
    limitations: [
      "Framework coverage is currently limited to conservative NestJS, Express-style, TypeORM, Bull/BullMQ, EventEmitter and environment/config patterns.",
      "This is structural onboarding, not a complete service/domain/workflow model.",
      "Runtime behavior, external integrations, business rationale and cross-language contracts require explicit documentation or stronger language tooling.",
    ],
  };
}

function normalizeScopePath(value) {
  return String(value || "")
    .replaceAll("\\", "/")
    .replace(/^\.\//, "")
    .replace(/\/+$/, "");
}

function scopePatternMatches(scopeEntry, filePath) {
  const scope = normalizeScopePath(scopeEntry);
  const target = normalizeScopePath(filePath);
  if (
    !scope ||
    !target ||
    scope.startsWith("/") ||
    scope.split("/").includes("..")
  )
    return false;
  if (!/[*?]/.test(scope))
    return target === scope || target.startsWith(scope + "/");
  const escaped = scope
    .replace(/[.+^$()|[\]\\{}]/g, "\\$&")
    .replace(/\*\*/g, "__LEDGER_GLOBSTAR__")
    .replace(/\*/g, "[^/]*")
    .replace(/\?/g, "[^/]")
    .replaceAll("__LEDGER_GLOBSTAR__", ".*");
  return new RegExp("^" + escaped + "$").test(target);
}

function isWithinApprovedScope(filePath, approvedScope) {
  return approvedScope.some((entry) => scopePatternMatches(entry, filePath));
}

export function reviewCodeChanges(
  repositoryRoot = process.cwd(),
  options = {},
) {
  const comparison = compareCodeGraphs(repositoryRoot);
  if (!comparison.comparable) return comparison;
  const paths = [
    ...comparison.added,
    ...comparison.changed,
    ...comparison.removed,
  ];
  const documentationPaths = [
    ...(comparison.documentationAdded || []),
    ...(comparison.documentationChanged || []),
    ...(comparison.documentationRemoved || []),
  ];
  const metadataChanged = comparison.metadataChanged || [];
  const impact = paths
    .filter((p) => !comparison.removed.includes(p))
    .map((p) => impactCodeTarget(repositoryRoot, p))
    .filter((r) => r.found);
  const root = fs.realpathSync(path.resolve(repositoryRoot));
  const previousGraph = readJson(indexPaths(root).previous);
  const removedPathImpacts = [];
  if (previousGraph) {
    const oldFiles = new Map(
      previousGraph.files.map((file) => [file.path, file]),
    );
    const nodeToFile = new Map(
      previousGraph.files.map((file) => [file.id, file.id]),
    );
    for (const node of previousGraph.nodes || []) {
      if (!node.file) continue;
      const owner = oldFiles.get(node.file);
      if (owner) nodeToFile.set(node.id, owner.id);
    }
    const reverse = new Map();
    const relevant = new Set([
      "IMPORTS",
      "CALLS",
      "REFERENCES",
      "EXPOSES",
      "CONFIGURED_BY",
      "DEFINES",
      "PUBLISHES",
      "CONSUMES",
      "DEPENDS_ON",
    ]);
    for (const edge of previousGraph.edges || []) {
      if (!relevant.has(edge.kind)) continue;
      const from = nodeToFile.get(edge.from);
      const to = nodeToFile.get(edge.to);
      if (!from || !to || from === to) continue;
      if (!reverse.has(to)) reverse.set(to, []);
      reverse.get(to).push(from);
    }
    for (const removedPath of comparison.removed) {
      const start = oldFiles.get(removedPath);
      if (!start) continue;
      const visited = new Set([start.id]);
      const queue = [{ id: start.id, depth: 0 }];
      const affected = [];
      while (queue.length) {
        const current = queue.shift();
        if (current.depth >= 8) continue;
        for (const parentId of reverse.get(current.id) || []) {
          if (visited.has(parentId)) continue;
          visited.add(parentId);
          const file = previousGraph.files.find((item) => item.id === parentId);
          if (!file) continue;
          affected.push({ path: file.path, depth: current.depth + 1 });
          queue.push({ id: parentId, depth: current.depth + 1 });
        }
      }
      removedPathImpacts.push({
        target: removedPath,
        directDependents: affected.filter((item) => item.depth === 1),
        transitiveDependents: affected.filter((item) => item.depth > 1),
        graphHash: previousGraph.graphHash,
        confidence: "historical_static_graph_snapshot",
        note: "Dependents are calculated from the retained pre-change graph. Verify against current source and runtime behavior.",
      });
    }
  }
  const graphChanges = comparison.graphChanges || {};
  const contractKinds = new Set([
    "API",
    "DatabaseObject",
    "Configuration",
    "Event",
    "Queue",
  ]);
  const contractChanges = [
    "addedNodes",
    "removedNodes",
    "changedNodes",
  ].flatMap((changeType) =>
    (graphChanges[changeType] || [])
      .filter((node) => contractKinds.has(node.kind))
      .map((node) => ({
        changeType,
        kind: node.kind,
        name: node.name,
        file: node.file,
        line: node.line,
        confidence: node.confidence || "unknown",
        evidence: node.evidence || "graph_snapshot_diff",
      })),
  );
  const graphChangeCount = [
    "addedNodes",
    "removedNodes",
    "changedNodes",
    "addedEdges",
    "removedEdges",
    "changedEdges",
  ].reduce((sum, key) => sum + (graphChanges[key]?.length || 0), 0);
  const reviewRequired =
    paths.length > 0 ||
    documentationPaths.length > 0 ||
    metadataChanged.length > 0 ||
    graphChangeCount > 0 ||
    comparison.stale;
  const approvedScope = Array.isArray(options.approvedScope)
    ? options.approvedScope.map(normalizeScopePath).filter(Boolean)
    : [];
  const scopeProvided = approvedScope.length > 0;
  const approvedScopeSet = new Set(approvedScope);
  const impactPaths = [
    ...new Set(
      [
        ...impact.flatMap((report) => [
          report.target?.file ||
            (typeof report.target === "string" ? report.target : null),
          ...(report.directDependents || []).map((item) => item.path),
          ...(report.transitiveDependents || []).map((item) => item.path),
          ...(report.affectedTests || []).map((item) => item.path),
          ...Object.values(report.impactCategories || {}).flatMap((items) =>
            Array.isArray(items)
              ? items.flatMap((item) => [
                  item.file,
                  item.from?.file,
                  item.to?.file,
                  item.producer,
                  item.consumer,
                ])
              : [],
          ),
        ]),
        ...removedPathImpacts.flatMap((report) => [
          report.target,
          ...(report.directDependents || []).map((item) => item.path),
          ...(report.transitiveDependents || []).map((item) => item.path),
        ]),
      ].filter((item) => typeof item === "string" && item),
    ),
  ].sort();
  const changedPathsForScope = [
    ...new Set([...paths, ...documentationPaths, ...metadataChanged]),
  ].sort();
  const outOfScopeChangedPaths = scopeProvided
    ? changedPathsForScope
        .filter((item) => !isWithinApprovedScope(item, approvedScope))
        .sort()
    : [];
  const outOfScopeImpactPaths = scopeProvided
    ? impactPaths
        .filter((item) => !isWithinApprovedScope(item, approvedScope))
        .sort()
    : [];
  const suggestedScopeExpansion = [
    ...new Set([...outOfScopeChangedPaths, ...outOfScopeImpactPaths]),
  ].sort();
  const scopeReview = {
    evaluated: scopeProvided,
    approvedScope: scopeProvided ? [...approvedScopeSet].sort() : [],
    changedPathsOutsideScope: outOfScopeChangedPaths,
    impactedPathsOutsideScope: outOfScopeImpactPaths,
    suggestedExpansion: suggestedScopeExpansion,
    assessment: !scopeProvided
      ? "not_evaluated_no_scope_supplied"
      : suggestedScopeExpansion.length
        ? "scope_expansion_review_recommended"
        : "within_supplied_scope",
    advisoryOnly: true,
  };
  return {
    ...comparison,
    changedPathCount: paths.length + documentationPaths.length,
    graphChangeCount,
    impactReviews: impact,
    removedPathImpacts,
    contractChanges,
    reviewRequired,
    scopeReview,
    recommendations: [
      ...(paths.length
        ? [
            "Review each changed file and its reverse dependents.",
            "Run relevant tests identified by the dependency graph.",
            "Confirm no changed paths exceed the approved TASK scope.",
          ]
        : []),
      ...(scopeReview.suggestedExpansion.length
        ? [
            "Review the suggested out-of-scope paths and explicitly update TASK scope before editing them: " +
              scopeReview.suggestedExpansion.join(", "),
          ]
        : []),
      ...(removedPathImpacts.length
        ? [
            "Review dependents from the retained pre-change graph for every deleted file.",
          ]
        : []),
      ...(contractChanges.length
        ? [
            "Review each changed API, database, configuration, event or queue contract. Confirm the source and runtime contract before approval.",
          ]
        : []),
      ...(graphChangeCount
        ? [
            "Review added/removed dependency graph facts; confirm static framework detections against runtime registration.",
          ]
        : []),
      ...(documentationPaths.length
        ? [
            "Review changed project documentation and refresh developer context.",
          ]
        : []),
      ...(metadataChanged.length
        ? [
            "Review changed project/compiler configuration before trusting resolution results.",
          ]
        : []),
      ...(comparison.stale
        ? ["Run project-ledger sync before relying on this graph review."]
        : []),
      ...(reviewRequired
        ? [
            "Re-run existing Project Ledger preflight/postflight and approval gates.",
          ]
        : [
            "No file-level, graph or metadata differences were found between the retained graph snapshots.",
          ]),
    ],
    governance:
      "This review is advisory. It does not approve scope, waive checks, or replace existing governance gates.",
  };
}

export function exportSonarIssues(repositoryRoot = process.cwd()) {
  const root = fs.realpathSync(path.resolve(repositoryRoot));
  const { graph, manifest } = loadCodeGraph(root);
  const rules = [
    {
      id: "PL_UNRESOLVED_IMPORT",
      name: "Unresolved local import",
      description:
        "A local import could not be resolved inside the indexed repository.",
      engineId: "project-ledger",
      type: "CODE_SMELL",
      severity: "MAJOR",
      cleanCodeAttribute: "CONVENTIONAL",
      impacts: [{ softwareQuality: "RELIABILITY", severity: "MEDIUM" }],
    },
    {
      id: "PL_PARSE_DIAGNOSTIC",
      name: "Source parse diagnostic",
      description:
        "The TypeScript parser reported a syntax diagnostic for this source file.",
      engineId: "project-ledger",
      type: "BUG",
      severity: "MAJOR",
      cleanCodeAttribute: "COMPLETE",
      impacts: [{ softwareQuality: "RELIABILITY", severity: "MEDIUM" }],
    },
    {
      id: "PL_CONFIGURATION_WARNING",
      name: "Project analysis configuration warning",
      description:
        "A compiler or project configuration limitation may reduce analysis coverage.",
      engineId: "project-ledger",
      type: "CODE_SMELL",
      severity: "MINOR",
      cleanCodeAttribute: "CONVENTIONAL",
      impacts: [{ softwareQuality: "MAINTAINABILITY", severity: "LOW" }],
    },
  ];
  const ruleById = new Map(rules.map((rule) => [rule.id, rule]));
  const issues = [];
  const add = (ruleId, filePath, line, message) => {
    const rule = ruleById.get(ruleId);
    if (
      !rule ||
      !filePath ||
      SECRET_PATH.test(filePath) ||
      path.isAbsolute(filePath) ||
      filePath.split(/[\\\\/]/).includes("..")
    )
      return;
    const primaryLocation = {
      message: redactSensitiveContent(message),
      filePath,
    };
    if (Number.isInteger(line) && line > 0)
      primaryLocation.textRange = { startLine: line, endLine: line };
    issues.push({ ruleId, effortMinutes: 5, primaryLocation });
  };
  for (const file of graph.files) {
    for (const item of file.imports || []) {
      if (item.kind === "relative" && !item.resolved)
        add(
          "PL_UNRESOLVED_IMPORT",
          file.path,
          item.line,
          "Unresolved local import: " + item.specifier,
        );
    }
  }
  for (const warning of graph.warnings || []) {
    if (warning.code === "PARSE_DIAGNOSTIC")
      add(
        "PL_PARSE_DIAGNOSTIC",
        warning.path,
        warning.line,
        warning.message || "Source parser diagnostic",
      );
    else if (
      ["TSCONFIG_WARNING", "TSCONFIG_EXTENDS_UNSUPPORTED"].includes(
        warning.code,
      )
    )
      add(
        "PL_CONFIGURATION_WARNING",
        warning.path,
        warning.line,
        warning.message || warning.code,
      );
  }
  const paths = indexPaths(root, true);
  const report = { rules, issues };
  atomicWrite(paths.sonarReport, JSON.stringify(report, null, 2) + "\n");
  return {
    path: path.relative(root, paths.sonarReport).split(path.sep).join("/"),
    issueCount: issues.length,
    stale: Boolean(manifest.stale),
    graphHash: graph.graphHash,
    note: "SonarQube imports this as an external issues report; it does not replace SonarQube analyzers or governance gates.",
  };
}

export function formatIntelligenceReport(report) {
  return JSON.stringify(report, null, 2);
}
