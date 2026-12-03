import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

/** Target project root — cwd, or LEDGER_ROOT override */
export const ROOT = path.resolve(process.env.LEDGER_ROOT || process.cwd());
export const PORT = Number(process.env.LEDGER_PORT || 3847);

function resolvePkgRoot() {
  const candidates = [
    process.env.LEDGER_PKG_ROOT,
    path.resolve(__dirname, "../.."),
    path.resolve(__dirname, "../../.."),
    path.join(ROOT, "node_modules/project-ledger"),
    path.resolve(ROOT, "../project-ledger"),
  ].filter(Boolean);
  for (const candidate of candidates) {
    if (
      fs.existsSync(path.join(candidate, "scaffold", ".project", "schemas")) ||
      fs.existsSync(path.join(candidate, "scaffold", ".project", "project.yaml"))
    ) return path.resolve(candidate);
  }
  return path.resolve(__dirname, "../..");
}

export const PKG_ROOT = resolvePkgRoot();

function isInsideRoot(candidate) {
  const rel = path.relative(ROOT, candidate);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

/**
 * Resolve a repository path without allowing traversal or symlink escapes.
 * Missing trailing components are allowed so callers can create new files.
 */
function resolveSafe(p) {
  const target = path.resolve(ROOT, String(p));
  if (!isInsideRoot(target)) throw new Error("UNSAFE_PATH: path escapes repository root: " + p);
  const relative = path.relative(ROOT, target);
  let current = ROOT;
  for (const segment of relative.split(path.sep).filter(Boolean)) {
    current = path.join(current, segment);
    try {
      const stat = fs.lstatSync(current);
      if (stat.isSymbolicLink()) throw new Error("UNSAFE_PATH: symlink component is not allowed: " + path.relative(ROOT, current));
    } catch (error) {
      if (error.code === "ENOENT") break;
      throw error;
    }
  }
  return target;
}

export function abs(p) {
  return resolveSafe(p);
}

export function read(p) {
  const target = resolveSafe(p);
  const stat = fs.lstatSync(target);
  if (!stat.isFile() || stat.isSymbolicLink()) throw new Error("UNSAFE_PATH: expected a regular file: " + p);
  return fs.readFileSync(target, "utf8");
}

export function write(p, content) {
  let target = resolveSafe(p);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  target = resolveSafe(p);
  const dir = path.dirname(target);
  const temp = path.join(dir, "." + path.basename(target) + "." + process.pid + "." + crypto.randomBytes(6).toString("hex") + ".tmp");
  const fd = fs.openSync(temp, "wx", 0o600);
  try {
    fs.writeFileSync(fd, String(content), "utf8");
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  try {
    // Re-check immediately before replacing to reject a swapped-in symlink.
    resolveSafe(p);
    fs.renameSync(temp, target);
    try {
      const dirFd = fs.openSync(dir, "r");
      try { fs.fsyncSync(dirFd); } finally { fs.closeSync(dirFd); }
    } catch { /* Some platforms do not support directory fsync. */ }
  } finally {
    try { if (fs.existsSync(temp)) fs.unlinkSync(temp); } catch {}
  }
}

export function exists(p) {
  try {
    const target = resolveSafe(p);
    const stat = fs.lstatSync(target);
    return !stat.isSymbolicLink();
  } catch (error) {
    if (error.code === "ENOENT") return false;
    throw error;
  }
}

export function append(p, line) {
  const target = resolveSafe(p);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  resolveSafe(p);
  const fd = fs.openSync(target, fs.constants.O_APPEND | fs.constants.O_CREAT | fs.constants.O_WRONLY | (fs.constants.O_NOFOLLOW || 0), 0o600);
  try {
    fs.writeSync(fd, String(line).endsWith("\n") ? String(line) : String(line) + "\n");
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}

export function listFiles(rel, filter = () => true) {
  const base = resolveSafe(rel);
  if (!fs.existsSync(base)) return [];
  const out = [];
  const walk = (dir) => {
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, ent.name);
      if (ent.isSymbolicLink()) continue;
      if (ent.isDirectory()) walk(full);
      else if (ent.isFile() && filter(ent.name, full)) out.push(path.relative(ROOT, full));
    }
  };
  walk(base);
  return out.sort();
}
