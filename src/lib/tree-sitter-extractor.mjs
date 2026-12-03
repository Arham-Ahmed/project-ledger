import fs from "node:fs";
import path from "node:path";

let Parser = null;
let Language = null;
let wasmURL = null;
let parserLoadError = null;

const GRAMMAR_BY_EXTENSION = new Map([
  [".py", "python"],
  [".pyi", "python"],
  [".go", "go"],
  [".java", "java"],
]);
const LANGUAGE_BY_GRAMMAR = { python: "python", go: "go", java: "java" };
const CLASS_TYPES = {
  python: new Set(["class_definition"]),
  go: new Set(["type_spec"]),
  java: new Set([
    "class_declaration",
    "interface_declaration",
    "enum_declaration",
    "record_declaration",
    "annotation_type_declaration",
  ]),
};
const FUNCTION_TYPES = {
  python: new Set(["function_definition"]),
  go: new Set(["function_declaration", "method_declaration"]),
  java: new Set(["method_declaration", "constructor_declaration"]),
};
const IMPORT_TYPES = {
  python: new Set(["import_statement", "import_from_statement"]),
  go: new Set(["import_declaration"]),
  java: new Set(["import_declaration"]),
};
const CALL_TYPES = {
  python: new Set(["call"]),
  go: new Set(["call_expression"]),
  java: new Set(["method_invocation", "object_creation_expression"]),
};

const languageCache = new Map();
try {
  ({ Parser, Language } = await import("web-tree-sitter"));
  ({ wasmURL } = await import("@2h2d/tree-sitter-wasms"));
  await Parser.init();
  for (const grammar of ["python", "go", "java"]) {
    const wasm = fs.readFileSync(wasmURL(grammar));
    languageCache.set(
      grammar,
      Language.loadSync(await WebAssembly.compile(wasm)),
    );
  }
} catch (error) {
  parserLoadError = error;
}

function getParser(grammar) {
  if (!Parser || !languageCache.has(grammar)) {
    throw new Error(
      "TREE_SITTER_DEPENDENCY_MISSING: install Ledger's web-tree-sitter grammar dependencies to index " +
        grammar +
        " sources" +
        (parserLoadError ? ": " + parserLoadError.message : ""),
    );
  }
  const parser = new Parser();
  parser.setLanguage(languageCache.get(grammar));
  return parser;
}

const hashId = (id, value) => id("symbol", value);
const lineAt = (node) => node.startPosition.row + 1;
const nodeText = (node) => node?.text?.trim?.() || "";
const childText = (node, field) => nodeText(node?.childForFieldName(field));

function symbolName(node, grammar) {
  const field = childText(node, "name");
  if (field) return field.replace(/^["'`]|["'`]$/g, "");
  const first = node.namedChildren?.find((child) =>
    ["identifier", "type_identifier", "field_identifier", "constant"].includes(
      child.type,
    ),
  );
  if (first) return nodeText(first).replace(/^["'`]|["'`]$/g, "");
  if (grammar === "go" && node.type === "type_spec")
    return childText(node, "name");
  return null;
}

function importSpecifiers(node, grammar) {
  const raw = nodeText(node);
  if (grammar === "python") {
    const from = raw.match(/^from\s+([.\w]+)\s+import\s+/);
    if (from) return [{ specifier: from[1], line: lineAt(node), form: "from" }];
    const statement = raw.match(/^import\s+(.+)$/);
    if (!statement) return [];
    return statement[1]
      .split(",")
      .map((part) => part.trim().split(/\s+as\s+/)[0])
      .filter(Boolean)
      .map((specifier) => ({ specifier, line: lineAt(node), form: "import" }));
  }
  if (grammar === "go") {
    const strings = [...raw.matchAll(/"([^"\n]+)"/g)].map((match) => match[1]);
    return strings.map((specifier) => ({
      specifier,
      line: lineAt(node),
      form: "package",
    }));
  }
  const match = raw.match(/^import\s+(?:static\s+)?([\w.$*]+)\s*;/);
  return match
    ? [{ specifier: match[1], line: lineAt(node), form: "java" }]
    : [];
}

function resolvePythonImport(root, from, specifier, form, sourcePaths) {
  let module = specifier;
  if (module.startsWith(".")) {
    const dots = module.match(/^\.+/)?.[0].length || 0;
    const base = path.posix.dirname(from).split("/").filter(Boolean);
    const keep = Math.max(0, base.length - Math.max(0, dots - 1));
    module = [...base.slice(0, keep), module.slice(dots)]
      .filter(Boolean)
      .join(".");
  }
  const stem = module.replace(/\./g, "/").replace(/^\//, "");
  const candidates =
    form === "from"
      ? [
          stem + ".py",
          stem + "/__init__.py",
          stem + ".pyi",
          stem + "/__init__.pyi",
        ]
      : [
          stem + ".py",
          stem + "/__init__.py",
          stem + ".pyi",
          stem + "/__init__.pyi",
        ];
  return candidates.find((candidate) => sourcePaths.has(candidate)) || null;
}

function resolveImport(
  root,
  from,
  specifier,
  grammar,
  form,
  sourcePaths,
  modulePath,
) {
  if (!specifier || specifier.startsWith("/") || specifier.includes("\\0"))
    return [];
  if (grammar === "python") {
    const target = resolvePythonImport(
      root,
      from,
      specifier,
      form,
      sourcePaths,
    );
    return target ? [target] : [];
  }
  if (grammar === "java") {
    if (specifier.endsWith(".*")) {
      const directory = specifier.slice(0, -2).replace(/\./g, "/");
      return [...sourcePaths]
        .filter(
          (candidate) =>
            candidate.startsWith(directory + "/") &&
            candidate.endsWith(".java"),
        )
        .slice(0, 100);
    }
    const suffix = specifier.replace(/\./g, "/") + ".java";
    return [...sourcePaths]
      .filter(
        (candidate) => candidate === suffix || candidate.endsWith("/" + suffix),
      )
      .slice(0, 10);
  }
  const normalizedModule = String(modulePath || "").replace(/\/$/, "");
  if (
    !normalizedModule ||
    !(
      specifier === normalizedModule ||
      specifier.startsWith(normalizedModule + "/")
    )
  )
    return [];
  const packagePath = specifier
    .slice(normalizedModule.length)
    .replace(/^\//, "");
  const directory = packagePath || ".";
  const direct = [...sourcePaths].filter(
    (candidate) =>
      path.posix.dirname(candidate) === directory && candidate.endsWith(".go"),
  );
  return direct.slice(0, 100);
}

function walk(rootNode, visit) {
  const stack = [rootNode];
  while (stack.length) {
    const node = stack.pop();
    visit(node);
    const children = node.namedChildren || [];
    for (let index = children.length - 1; index >= 0; index--)
      stack.push(children[index]);
  }
}

export function parseTreeSitterSource({
  root,
  rel,
  source,
  id,
  sha,
  sourcePaths,
  modulePath = "",
}) {
  const extension = path.extname(rel).toLowerCase();
  const grammar = GRAMMAR_BY_EXTENSION.get(extension);
  if (!grammar)
    throw new Error("Unsupported Tree-sitter language: " + extension);
  const parser = getParser(grammar);
  const tree = parser.parse(source);
  if (!tree) throw new Error("Tree-sitter returned no syntax tree");
  const fileId = id("file", rel);
  const symbols = [];
  const edges = [];
  const imports = [];
  const calls = [];
  const symbolByStart = new Map();
  const scopes = [];
  const stack = [{ node: tree.rootNode, owner: null }];
  const seenImports = new Set();

  while (stack.length) {
    const { node, owner } = stack.pop();
    let currentOwner = owner;
    const isClass = CLASS_TYPES[grammar].has(node.type);
    const isFunction = FUNCTION_TYPES[grammar].has(node.type);
    if (isClass || isFunction) {
      const name = symbolName(node, grammar);
      if (name && name !== "init" && name !== "<anonymous>") {
        const kind = isClass
          ? grammar === "go"
            ? "type"
            : "class"
          : node.type === "constructor_declaration"
            ? "constructor"
            : node.type === "method_declaration"
              ? "method"
              : "function";
        const symbolId = hashId(
          id,
          rel + "#" + kind + "#" + name + "#" + node.startIndex,
        );
        const symbol = {
          id: symbolId,
          kind,
          name,
          file: rel,
          line: lineAt(node),
          endLine: node.endPosition.row + 1,
          start: node.startIndex,
          end: node.endIndex,
          evidence: "tree_sitter_" + grammar + "_ast",
          confidence: "high",
        };
        symbols.push(symbol);
        symbolByStart.set(node.startIndex, symbol);
        currentOwner = symbol;
        edges.push({
          id: id("edge", fileId + "|DECLARES|" + symbolId),
          from: fileId,
          to: symbolId,
          kind: "DECLARES",
          evidence: "tree_sitter_" + grammar + "_ast",
          confidence: "high",
        });
      }
    }

    if (IMPORT_TYPES[grammar].has(node.type)) {
      for (const item of importSpecifiers(node, grammar)) {
        const key = item.specifier + ":" + item.line;
        if (seenImports.has(key)) continue;
        seenImports.add(key);
        const targets = resolveImport(
          root,
          rel,
          item.specifier,
          grammar,
          item.form,
          sourcePaths,
          modulePath,
        );
        const isLocal =
          grammar === "python"
            ? item.specifier.startsWith(".") || targets.length > 0
            : grammar === "java"
              ? !item.specifier.startsWith("java.") &&
                !item.specifier.startsWith("javax.") &&
                targets.length > 0
              : targets.length > 0;
        imports.push({
          specifier: item.specifier,
          target: targets[0] || null,
          targets,
          line: item.line,
          kind: isLocal ? "relative" : "external",
          resolved: isLocal ? targets.length > 0 : null,
        });
        for (const target of targets) {
          const targetId = id("file", target);
          edges.push({
            id: id("edge", fileId + "|IMPORTS|" + targetId),
            from: fileId,
            to: targetId,
            kind: "IMPORTS",
            line: item.line,
            evidence: "tree_sitter_" + grammar + "_import",
            confidence: "high",
          });
        }
      }
    }

    if (CALL_TYPES[grammar].has(node.type)) {
      let name = "";
      if (grammar === "python") {
        const fn = node.childForFieldName("function");
        name = nodeText(fn).split(".").at(-1);
      } else if (grammar === "go") {
        const fn = node.childForFieldName("function");
        name = nodeText(fn).split(".").at(-1);
      } else if (node.type === "object_creation_expression") {
        name = nodeText(node.childForFieldName("type")).split(".").at(-1);
      } else {
        name = childText(node, "name");
      }
      if (
        name &&
        /^[\p{L}_$][\p{L}\p{N}_$]*$/u.test(name) &&
        !new Set([
          "require",
          "eval",
          "len",
          "print",
          "println",
          "make",
          "new",
        ]).has(name)
      ) {
        calls.push({
          name,
          line: lineAt(node),
          callerId: currentOwner?.id || fileId,
          caller: currentOwner?.name || null,
          evidence: "tree_sitter_" + grammar + "_call",
          confidence: "medium",
        });
      }
    }

    const children = node.namedChildren || [];
    for (let index = children.length - 1; index >= 0; index--)
      stack.push({ node: children[index], owner: currentOwner });
  }

  const diagnostics = tree.rootNode.hasError
    ? [
        {
          code: "TREE_SITTER_SYNTAX_ERROR",
          line: null,
          message:
            "The parser recovered from one or more syntax errors; extracted declarations are best-effort.",
        },
      ]
    : [];
  tree.delete();
  parser.delete();
  return {
    file: {
      id: fileId,
      path: rel,
      hash: sha(source),
      bytes: Buffer.byteLength(source),
      language: LANGUAGE_BY_GRAMMAR[grammar],
    },
    symbols,
    imports,
    calls,
    edges,
    diagnostics,
    frameworkFacts: {
      routes: [],
      config: [],
      dataObjects: [],
      events: [],
      apiClients: [],
      integrations: [],
      validationFacts: [],
      frameworks: [],
    },
  };
}

export function treeSitterLanguageForPath(rel) {
  return GRAMMAR_BY_EXTENSION.get(path.extname(rel).toLowerCase()) || null;
}
