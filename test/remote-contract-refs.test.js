import nodeTest from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  registerTempRoot,
  testWithTempCleanup,
} from "./helpers/temp-cleanup.mjs";
import { parseContractSpecRecord } from "../src/lib/contract-spec-extractor.mjs";
import {
  isPublicAddress,
  validateDnsAnswers,
  validateRemoteUrl,
} from "../scripts/prefetch-remote-contract-refs.mjs";

const test = testWithTempCleanup(nodeTest);

function fixture() {
  const root = fs.mkdtempSync(
    path.join(os.tmpdir(), "ledger-remote-contract-"),
  );
  registerTempRoot(root);
  fs.mkdirSync(path.join(root, ".project"), { recursive: true });
  const source = JSON.stringify({
    openapi: "3.1.0",
    info: { title: "Remote ref fixture", version: "1.0.0" },
    paths: {
      "/accounts": {
        get: {
          responses: {
            200: {
              description: "OK",
              content: {
                "application/json": {
                  schema: {
                    $ref: "https://contracts.example.com/schemas/account.json#/components/schemas/Account",
                  },
                },
              },
            },
          },
        },
      },
    },
  });
  fs.writeFileSync(path.join(root, "openapi.json"), source);
  const sha = (value) =>
    crypto.createHash("sha256").update(value).digest("hex");
  const readSafeRepoFile = (base, relative, maxBytes = 1024 * 1024) => {
    const absolute = path.resolve(base, relative);
    const rel = path.relative(base, absolute);
    if (rel.startsWith("..") || path.isAbsolute(rel)) return null;
    try {
      const stat = fs.lstatSync(absolute);
      if (!stat.isFile() || stat.isSymbolicLink() || stat.size > maxBytes)
        return null;
      return fs.readFileSync(absolute, "utf8");
    } catch {
      return null;
    }
  };
  return {
    root,
    sha,
    readSafeRepoFile,
    parse: () =>
      parseContractSpecRecord(
        root,
        { path: "openapi.json" },
        {
          readSafeRepoFile,
          id: (kind, value) => kind + ":" + sha(value).slice(0, 20),
          sha,
        },
      ),
  };
}

test("remote OpenAPI references stay offline and unresolved by default", () => {
  const env = {
    enabled: process.env.PROJECT_LEDGER_REMOTE_REFS,
    hosts: process.env.PROJECT_LEDGER_REMOTE_REF_HOSTS,
  };
  try {
    delete process.env.PROJECT_LEDGER_REMOTE_REFS;
    delete process.env.PROJECT_LEDGER_REMOTE_REF_HOSTS;
    const state = fixture();
    const record = state.parse();
    const route = record.frameworkFacts.routes.find(
      (item) => item.value === "/accounts",
    );
    assert.equal(route.responseSchema.resolved, false);
    assert.equal(route.responseSchema.reason, "unresolved_or_unsafe_reference");
  } finally {
    if (env.enabled === undefined)
      delete process.env.PROJECT_LEDGER_REMOTE_REFS;
    else process.env.PROJECT_LEDGER_REMOTE_REFS = env.enabled;
    if (env.hosts === undefined)
      delete process.env.PROJECT_LEDGER_REMOTE_REF_HOSTS;
    else process.env.PROJECT_LEDGER_REMOTE_REF_HOSTS = env.hosts;
  }
});

test("remote OpenAPI references resolve only from an opt-in, allowlisted, hash-verified cache", () => {
  const env = {
    enabled: process.env.PROJECT_LEDGER_REMOTE_REFS,
    hosts: process.env.PROJECT_LEDGER_REMOTE_REF_HOSTS,
  };
  try {
    const state = fixture();
    const url = "https://contracts.example.com/schemas/account.json";
    const document = JSON.stringify({
      components: {
        schemas: {
          Account: {
            type: "object",
            properties: {
              displayName: { type: "string" },
              apiToken: { type: "string" },
            },
          },
        },
      },
    });
    const digest = state.sha(document);
    const filename = digest + ".json";
    const docs = path.join(
      state.root,
      ".project",
      "remote-contract-cache",
      "docs",
    );
    fs.mkdirSync(docs, { recursive: true });
    fs.writeFileSync(path.join(docs, filename), document);
    fs.writeFileSync(
      path.join(
        state.root,
        ".project",
        "remote-contract-cache",
        "manifest.json",
      ),
      JSON.stringify({
        version: 1,
        allowedHosts: ["contracts.example.com"],
        entries: {
          [url]: {
            file: filename,
            sha256: digest,
            contentType: "application/json",
            fetchedAt: new Date().toISOString(),
          },
        },
      }),
    );
    process.env.PROJECT_LEDGER_REMOTE_REFS = "1";
    process.env.PROJECT_LEDGER_REMOTE_REF_HOSTS = "contracts.example.com";
    const record = state.parse();
    const route = record.frameworkFacts.routes.find(
      (item) => item.value === "/accounts",
    );
    assert.equal(route.responseSchema.resolved, true);
    assert.equal(route.responseSchema.targetFile, url);
    assert.equal(route.responseSchema.schema.properties[0].name, "displayName");
    assert.equal(
      JSON.stringify(route.responseSchema).includes("apiToken"),
      false,
    );
  } finally {
    if (env.enabled === undefined)
      delete process.env.PROJECT_LEDGER_REMOTE_REFS;
    else process.env.PROJECT_LEDGER_REMOTE_REFS = env.enabled;
    if (env.hosts === undefined)
      delete process.env.PROJECT_LEDGER_REMOTE_REF_HOSTS;
    else process.env.PROJECT_LEDGER_REMOTE_REF_HOSTS = env.hosts;
  }
});

test("remote reference cache rejects untrusted manifest hosts, paths and content hashes", () => {
  const env = {
    enabled: process.env.PROJECT_LEDGER_REMOTE_REFS,
    hosts: process.env.PROJECT_LEDGER_REMOTE_REF_HOSTS,
  };
  try {
    const state = fixture();
    const url = "https://contracts.example.com/schemas/account.json";
    const docs = path.join(
      state.root,
      ".project",
      "remote-contract-cache",
      "docs",
    );
    fs.mkdirSync(docs, { recursive: true });
    fs.writeFileSync(path.join(docs, "a".repeat(64) + ".json"), "{}");
    fs.writeFileSync(
      path.join(
        state.root,
        ".project",
        "remote-contract-cache",
        "manifest.json",
      ),
      JSON.stringify({
        version: 1,
        allowedHosts: ["evil.example.com"],
        entries: { [url]: { file: "../outside.json", sha256: "0".repeat(64) } },
      }),
    );
    process.env.PROJECT_LEDGER_REMOTE_REFS = "1";
    process.env.PROJECT_LEDGER_REMOTE_REF_HOSTS = "contracts.example.com";
    const route = state
      .parse()
      .frameworkFacts.routes.find((item) => item.value === "/accounts");
    assert.equal(route.responseSchema.resolved, false);
  } finally {
    if (env.enabled === undefined)
      delete process.env.PROJECT_LEDGER_REMOTE_REFS;
    else process.env.PROJECT_LEDGER_REMOTE_REFS = env.enabled;
    if (env.hosts === undefined)
      delete process.env.PROJECT_LEDGER_REMOTE_REF_HOSTS;
    else process.env.PROJECT_LEDGER_REMOTE_REF_HOSTS = env.hosts;
  }
});

test("remote contract cache rejects stale or future-dated entries", () => {
  const env = {
    enabled: process.env.PROJECT_LEDGER_REMOTE_REFS,
    hosts: process.env.PROJECT_LEDGER_REMOTE_REF_HOSTS,
  };
  try {
    const state = fixture();
    const url = "https://contracts.example.com/schemas/account.json";
    const document = "{}";
    const digest = state.sha(document);
    const filename = digest + ".json";
    const docs = path.join(
      state.root,
      ".project",
      "remote-contract-cache",
      "docs",
    );
    fs.mkdirSync(docs, { recursive: true });
    fs.writeFileSync(path.join(docs, filename), document);
    fs.writeFileSync(
      path.join(
        state.root,
        ".project",
        "remote-contract-cache",
        "manifest.json",
      ),
      JSON.stringify({
        version: 1,
        allowedHosts: ["contracts.example.com"],
        entries: {
          [url]: {
            file: filename,
            sha256: digest,
            contentType: "application/json",
            fetchedAt: "2000-01-01T00:00:00.000Z",
          },
        },
      }),
    );
    process.env.PROJECT_LEDGER_REMOTE_REFS = "1";
    process.env.PROJECT_LEDGER_REMOTE_REF_HOSTS = "contracts.example.com";
    const route = state
      .parse()
      .frameworkFacts.routes.find((item) => item.value === "/accounts");
    assert.equal(route.responseSchema.resolved, false);
  } finally {
    if (env.enabled === undefined)
      delete process.env.PROJECT_LEDGER_REMOTE_REFS;
    else process.env.PROJECT_LEDGER_REMOTE_REFS = env.enabled;
    if (env.hosts === undefined)
      delete process.env.PROJECT_LEDGER_REMOTE_REF_HOSTS;
    else process.env.PROJECT_LEDGER_REMOTE_REF_HOSTS = env.hosts;
  }
});

test("remote URL and DNS policy rejects private, reserved, redirect and non-allowlisted targets", () => {
  for (const address of [
    "127.0.0.1",
    "10.0.0.1",
    "172.16.0.1",
    "192.168.1.1",
    "169.254.1.1",
    "100.64.0.1",
    "192.88.99.1",
    "198.18.0.1",
    "203.0.113.1",
    "::1",
    "fc00::1",
    "fe80::1",
    "2001:db8::1",
  ])
    assert.equal(isPublicAddress(address), false, address);
  assert.equal(isPublicAddress("8.8.8.8"), true);
  assert.equal(isPublicAddress("2606:4700:4700::1111"), true);
  assert.throws(() =>
    validateRemoteUrl(
      "http://contracts.example.com/a.json",
      new Set(["contracts.example.com"]),
    ),
  );
  assert.throws(() =>
    validateRemoteUrl("https://127.0.0.1/a.json", new Set(["127.0.0.1"])),
  );
  assert.throws(() =>
    validateRemoteUrl(
      "https://evil.example.com/a.json",
      new Set(["contracts.example.com"]),
    ),
  );
  assert.throws(() =>
    validateRemoteUrl(
      "https://user:pass@contracts.example.com/a.json",
      new Set(["contracts.example.com"]),
    ),
  );
  assert.throws(() =>
    validateRemoteUrl(
      "https://contracts.example.com/a.json?token=secret",
      new Set(["contracts.example.com"]),
    ),
  );
  assert.throws(() =>
    validateDnsAnswers([
      { address: "8.8.8.8", family: 4 },
      { address: "10.0.0.1", family: 4 },
    ]),
  );
  assert.equal(
    validateRemoteUrl(
      "https://contracts.example.com/a.json#fragment",
      new Set(["contracts.example.com"]),
    ).href,
    "https://contracts.example.com/a.json",
  );
});
