import { AsyncLocalStorage } from "node:async_hooks";
import fs from "node:fs";

const currentRoots = new AsyncLocalStorage();
const activeRootSets = new Set();
const orphanRoots = new Set();

function removeRoots(roots) {
  for (const root of roots) {
    try {
      fs.rmSync(root, {
        recursive: true,
        force: true,
        maxRetries: 5,
        retryDelay: 100,
      });
    } catch {
      // Continue cleaning other fixtures; process-exit cleanup retries this path.
      continue;
    }
    roots.delete(root);
  }
}

function cleanupAll() {
  for (const roots of activeRootSets) removeRoots(roots);
  removeRoots(orphanRoots);
}

process.once("exit", cleanupAll);
for (const [signal, code] of [["SIGINT", 130], ["SIGTERM", 143]]) {
  process.once(signal, () => {
    cleanupAll();
    process.exit(code);
  });
}

/**
 * Wrap node:test so every fixture created during a test is removed by that
 * test's after hook and again in finally. AsyncLocalStorage keeps parallel
 * tests isolated even when they create fixtures concurrently.
 */
export function testWithTempCleanup(nodeTest) {
  return function testWithCleanup(name, optionsOrFn, maybeFn) {
    const options = typeof optionsOrFn === "function" ? undefined : optionsOrFn;
    const fn = typeof optionsOrFn === "function" ? optionsOrFn : maybeFn;
    if (typeof fn !== "function") throw new TypeError("test callback required");

    const wrapped = async (t) => {
      const roots = new Set();
      activeRootSets.add(roots);
      return currentRoots.run(roots, async () => {
        t.after(() => {
          removeRoots(roots);
          if (roots.size === 0) activeRootSets.delete(roots);
        });
        try {
          return await fn(t);
        } finally {
          removeRoots(roots);
          if (roots.size === 0) activeRootSets.delete(roots);
        }
      });
    };

    const boundedOptions = { timeout: 120_000, ...(options || {}) };
    return nodeTest(name, boundedOptions, wrapped);
  };
}

export function registerTempRoot(root) {
  const roots = currentRoots.getStore();
  (roots || orphanRoots).add(root);
  return root;
}
