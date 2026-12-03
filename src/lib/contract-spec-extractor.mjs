import path from "node:path";
import YAML from "yaml";

/**
 * Bounded, non-executing OpenAPI JSON/YAML contract extractor.
 * Secret-like property names are excluded from indexed schemas.
 */
export function parseContractSpecRecord(
  root,
  item,
  { readSafeRepoFile, id, sha },
) {
  const source = readSafeRepoFile(root, item.path, 2 * 1024 * 1024);
  if (source === null || source.includes(String.fromCharCode(0))) return null;
  let document;
  try {
    document = /\.ya?ml$/i.test(item.path)
      ? YAML.parse(source, {
          version: "1.2",
          uniqueKeys: true,
          maxAliasCount: 20,
        })
      : JSON.parse(source);
  } catch {
    return null;
  }
  if (!document || typeof document !== "object" || Array.isArray(document))
    return null;
  const version = String(document.openapi || document.swagger || "");
  if (!/^3\./.test(version) && version !== "2.0") return null;
  const declaredDialect =
    typeof document.jsonSchemaDialect === "string"
      ? document.jsonSchemaDialect
      : typeof document.$schema === "string"
        ? document.$schema
        : null;
  const schemaDialect = declaredDialect
    ? {
        "http://json-schema.org/draft-04/schema#": "draft-04",
        "http://json-schema.org/draft-06/schema#": "draft-06",
        "http://json-schema.org/draft-07/schema#": "draft-07",
        "https://json-schema.org/draft/2019-09/schema": "2019-09",
        "https://json-schema.org/draft/2020-12/schema": "2020-12",
      }[declaredDialect] || "custom_or_unknown"
    : version.startsWith("3.0")
      ? "openapi-3.0-subset"
      : version.startsWith("3.1")
        ? "2020-12-openapi-subset"
        : "draft-04-swagger-subset";
  const schemaDialectSupport = {
    dialect: schemaDialect,
    declared: declaredDialect,
    mode: "bounded_static_subset",
    fullyCompliant: false,
    unsupportedDialect: schemaDialect === "custom_or_unknown",
  };
  const secretName =
    /(secret|password|passwd|token|api[_-]?key|credential|private[_-]?key)/i;
  const documentCache = new Map([[item.path, document]]);
  const dynamicAnchors = new Map();
  let dynamicAnchorNodes = 0;
  const collectDynamicAnchors = (value, depth = 0, visited = new WeakSet()) => {
    if (
      !value ||
      typeof value !== "object" ||
      Array.isArray(value) ||
      depth > 64 ||
      dynamicAnchorNodes >= 20_000 ||
      visited.has(value)
    )
      return;
    visited.add(value);
    dynamicAnchorNodes += 1;
    if (
      typeof value.$dynamicAnchor === "string" &&
      value.$dynamicAnchor.length <= 120 &&
      !secretName.test(value.$dynamicAnchor)
    ) {
      const name = value.$dynamicAnchor;
      dynamicAnchors.set(
        name,
        dynamicAnchors.has(name) ? null : value,
      );
    }
    for (const [key, child] of Object.entries(value)) {
      if (
        secretName.test(key) ||
        ["example", "examples", "default", "enum", "const"].includes(key)
      )
        continue;
      if (child && typeof child === "object")
        collectDynamicAnchors(child, depth + 1, visited);
    }
  };
  collectDynamicAnchors(document);
  const referenceLimit = 24;
  const remoteRefsEnabled = process.env.PROJECT_LEDGER_REMOTE_REFS === "1";
  const configuredRemoteHosts = new Set(
    String(process.env.PROJECT_LEDGER_REMOTE_REF_HOSTS || "")
      .split(",")
      .map((host) => host.trim().toLowerCase())
      .filter(Boolean),
  );
  let remoteManifest;
  const loadRemoteDocument = (canonicalUrl) => {
    if (!remoteRefsEnabled || !configuredRemoteHosts.size) return null;
    let url;
    try {
      url = new URL(canonicalUrl);
    } catch {
      return null;
    }
    if (
      url.protocol !== "https:" ||
      url.username ||
      url.password ||
      url.search ||
      (url.port && url.port !== "443") ||
      !configuredRemoteHosts.has(url.hostname.toLowerCase())
    )
      return null;
    if (remoteManifest === undefined) {
      const raw = readSafeRepoFile(
        root,
        ".project/remote-contract-cache/manifest.json",
        256 * 1024,
      );
      try {
        remoteManifest = raw ? JSON.parse(raw) : null;
      } catch {
        remoteManifest = null;
      }
    }
    if (
      !remoteManifest ||
      remoteManifest.version !== 1 ||
      !Array.isArray(remoteManifest.allowedHosts) ||
      !remoteManifest.allowedHosts.includes(url.hostname.toLowerCase()) ||
      !remoteManifest.entries ||
      typeof remoteManifest.entries !== "object"
    )
      return null;
    const entry = remoteManifest.entries[canonicalUrl];
    const configuredMaxAge = Number(
      process.env.PROJECT_LEDGER_REMOTE_REF_MAX_AGE_DAYS || 30,
    );
    const maxAgeDays =
      Number.isInteger(configuredMaxAge) &&
      configuredMaxAge >= 1 &&
      configuredMaxAge <= 365
        ? configuredMaxAge
        : 30;
    const fetchedAt = Date.parse(entry?.fetchedAt || "");
    if (
      !entry ||
      typeof entry.file !== "string" ||
      !/^[a-f0-9]{64}\.(?:json|ya?ml)$/i.test(entry.file) ||
      typeof entry.sha256 !== "string" ||
      !Number.isFinite(fetchedAt) ||
      fetchedAt > Date.now() + 5 * 60 * 1000 ||
      Date.now() - fetchedAt > maxAgeDays * 24 * 60 * 60 * 1000
    )
      return null;
    const targetPath = `.project/remote-contract-cache/docs/${entry.file}`;
    const source = readSafeRepoFile(root, targetPath, 1024 * 1024);
    if (
      !source ||
      source.includes(String.fromCharCode(0)) ||
      sha(source) !== entry.sha256
    )
      return null;
    try {
      const value =
        /ya?ml/i.test(entry.contentType || "") || /\.ya?ml$/i.test(entry.file)
          ? YAML.parse(source, {
              version: "1.2",
              uniqueKeys: true,
              maxAliasCount: 20,
            })
          : JSON.parse(source);
      if (!value || typeof value !== "object" || Array.isArray(value))
        return null;
      return { value, path: canonicalUrl };
    } catch {
      return null;
    }
  };
  const resolveReference = (reference, currentPath) => {
    if (typeof reference !== "string" || reference.startsWith("//"))
      return null;
    let remoteUrl = null;
    if (/^https:/i.test(reference) || /^https:/i.test(currentPath)) {
      if (!remoteRefsEnabled) return null;
      try {
        remoteUrl = new URL(
          reference,
          /^https:/i.test(currentPath) ? currentPath : undefined,
        );
      } catch {
        return null;
      }
      if (
        remoteUrl.protocol !== "https:" ||
        remoteUrl.username ||
        remoteUrl.password ||
        (remoteUrl.port && remoteUrl.port !== "443") ||
        !configuredRemoteHosts.has(remoteUrl.hostname.toLowerCase())
      )
        return null;
    } else if (/^[a-z][a-z0-9+.-]*:/i.test(reference)) {
      return null;
    }
    const fragment = remoteUrl
      ? remoteUrl.hash.slice(1)
      : reference.includes("#")
        ? reference.slice(reference.indexOf("#") + 1)
        : "";
    const targetPath = remoteUrl
      ? remoteUrl.origin + remoteUrl.pathname + remoteUrl.search
      : (() => {
          const hashAt = reference.indexOf("#");
          const filePart = hashAt < 0 ? reference : reference.slice(0, hashAt);
          let decodedFilePart = filePart;
          try {
            decodedFilePart = decodeURIComponent(filePart);
          } catch {
            return null;
          }
          return decodedFilePart
            ? path.posix.normalize(
                path.posix.join(
                  path.posix.dirname(currentPath),
                  decodedFilePart,
                ),
              )
            : currentPath;
        })();
    if (!targetPath) return null;
    if (
      !remoteUrl &&
      (targetPath.startsWith("/") ||
        targetPath === ".." ||
        targetPath.startsWith("../") ||
        targetPath.split("/").includes(".."))
    )
      return null;
    let targetDocument = documentCache.get(targetPath);
    if (!targetDocument) {
      if (documentCache.size >= referenceLimit) return null;
      if (remoteUrl) {
        const cached = loadRemoteDocument(targetPath);
        if (!cached) return null;
        targetDocument = cached.value;
      } else {
        const targetSource = readSafeRepoFile(
          root,
          targetPath,
          2 * 1024 * 1024,
        );
        if (!targetSource || targetSource.includes(String.fromCharCode(0)))
          return null;
        try {
          targetDocument = /\.ya?ml$/i.test(targetPath)
            ? YAML.parse(targetSource, {
                version: "1.2",
                uniqueKeys: true,
                maxAliasCount: 20,
              })
            : JSON.parse(targetSource);
        } catch {
          return null;
        }
      }
      documentCache.set(targetPath, targetDocument);
    }
    if (!fragment) return { value: targetDocument, path: targetPath };
    let pointer;
    try {
      pointer = decodeURIComponent(fragment);
    } catch {
      return null;
    }
    if (!pointer.startsWith("/")) return null;
    let value = targetDocument;
    for (const token of pointer
      .slice(1)
      .split("/")
      .map((part) => part.replace(/~1/g, "/").replace(/~0/g, "~"))) {
      if (!value || typeof value !== "object" || !Object.hasOwn(value, token))
        return null;
      value = value[token];
    }
    return value && typeof value === "object"
      ? { value, path: targetPath }
      : null;
  };
  const safeSchema = (
    schema,
    depth = 0,
    currentPath = item.path,
    activeRefs = new Set(),
  ) => {
    // JSON Schema permits boolean schemas: true accepts every instance and
    // false rejects every instance. Preserve both instead of collapsing them
    // into the generic unknown shape (which previously also lost `false`).
    if (typeof schema === "boolean")
      return { kind: "boolean_schema", value: schema };
    if (!schema || typeof schema !== "object" || Array.isArray(schema))
      return { kind: "unknown" };
    if (depth >= 6) return { kind: "depth_limit" };
    const constraintKeys = [
      "format",
      "minimum",
      "maximum",
      "exclusiveMinimum",
      "exclusiveMaximum",
      "multipleOf",
      "minLength",
      "maxLength",
      "pattern",
      "minItems",
      "maxItems",
      "uniqueItems",
      "minContains",
      "maxContains",
      "minProperties",
      "maxProperties",
      "nullable",
      "readOnly",
      "writeOnly",
      "deprecated",
      "contentEncoding",
      "contentMediaType",
    ];
    const constraints = Object.fromEntries(
      constraintKeys
        .filter((key) => schema[key] !== undefined)
        .map((key) => [key, schema[key]]),
    );
    // JSON Schema 2020-12 treats contentSchema as a schema applicator;
    // preserve its structure instead of copying an opaque source object.
    if (schema.contentSchema !== undefined &&
      (typeof schema.contentSchema === "boolean" ||
        (schema.contentSchema && typeof schema.contentSchema === "object")))
      constraints.contentSchema = safeSchema(
        schema.contentSchema,
        depth + 1,
        currentPath,
        activeRefs,
      );
    // Conditional applicators and reusable subschemas are valid on every
    // schema type, not only object schemas. Keep them in the common envelope
    // so string/number/array schemas do not silently lose their semantics.
    for (const keyword of ["not", "if", "then", "else"]) {
      if (schema[keyword] !== undefined &&
        (typeof schema[keyword] === "boolean" ||
          (schema[keyword] && typeof schema[keyword] === "object")))
        constraints[keyword] = safeSchema(
          schema[keyword],
          depth + 1,
          currentPath,
          activeRefs,
        );
    }
    const definitions = {
      ...(schema.definitions && typeof schema.definitions === "object"
        ? schema.definitions
        : {}),
      ...(schema.$defs && typeof schema.$defs === "object" ? schema.$defs : {}),
    };
    if (definitions && typeof definitions === "object") {
      constraints.defs = Object.fromEntries(
        Object.entries(definitions)
          .filter(([name]) => !secretName.test(name))
          .slice(0, 80)
          .map(([name, value]) => [
            name,
            safeSchema(value, depth + 1, currentPath, activeRefs),
          ]),
      );
    }
    // Keep source keywords intact, but expose a dialect-aware, comparable
    // representation for consumers that need to compare contracts.
    const legacyExclusiveBounds = [
      "draft-04",
      "draft-04-swagger-subset",
      "openapi-3.0-subset",
    ].includes(schemaDialect);
    const numericExclusiveBounds = [
      "draft-06",
      "draft-07",
      "2019-09",
      "2020-12",
      "2020-12-openapi-subset",
    ].includes(schemaDialect);
    const numericBounds = {};
    if (typeof schema.minimum === "number") {
      numericBounds.minimum = {
        value: schema.minimum,
        exclusive: legacyExclusiveBounds
          ? schema.exclusiveMinimum === true
          : false,
      };
    }
    if (typeof schema.maximum === "number") {
      numericBounds.maximum = {
        value: schema.maximum,
        exclusive: legacyExclusiveBounds
          ? schema.exclusiveMaximum === true
          : false,
      };
    }
    if (numericExclusiveBounds && typeof schema.exclusiveMinimum === "number") {
      numericBounds.minimum = {
        value: schema.exclusiveMinimum,
        exclusive: true,
      };
    }
    if (numericExclusiveBounds && typeof schema.exclusiveMaximum === "number") {
      numericBounds.maximum = {
        value: schema.exclusiveMaximum,
        exclusive: true,
      };
    }
    const constraintWarnings = [];
    for (const key of ["exclusiveMinimum", "exclusiveMaximum"]) {
      if (
        schema[key] !== undefined &&
        !(legacyExclusiveBounds
          ? typeof schema[key] === "boolean"
          : numericExclusiveBounds
            ? typeof schema[key] === "number"
            : false)
      ) {
        constraintWarnings.push(
          `${key} has an unsupported or invalid value for ${schemaDialect}; raw value preserved`,
        );
      }
    }
    if (Object.keys(numericBounds).length)
      constraints.numericBounds = numericBounds;
    if (constraintWarnings.length)
      constraints.constraintWarnings = constraintWarnings;
    const referenceKeyword = schema.$ref
      ? "$ref"
      : schema.$dynamicRef
        ? "$dynamicRef"
        : schema.$recursiveRef
          ? "$recursiveRef"
          : null;
    if (referenceKeyword && referenceKeyword !== "$ref") {
      const reference = String(schema[referenceKeyword]);
      const anchorMatch =
        referenceKeyword === "$dynamicRef" &&
        currentPath === item.path &&
        ["2019-09", "2020-12", "2020-12-openapi-subset"].includes(schemaDialect)
          ? reference.match(/^#([A-Za-z][A-Za-z0-9._:-]{0,119})$/)
          : null;
      const anchorName = anchorMatch?.[1];
      const anchorSchema = anchorName ? dynamicAnchors.get(anchorName) : null;
      if (anchorSchema && !activeRefs.has(currentPath + "#dynamicAnchor:" + anchorName)) {
        const key = currentPath + "#dynamicAnchor:" + anchorName;
        const nextActive = new Set(activeRefs);
        nextActive.add(key);
        return {
          kind: "reference",
          name: anchorName,
          reference,
          referenceType: referenceKeyword,
          resolved: true,
          resolution: "unique_document_dynamic_anchor",
          targetFile: currentPath,
          schema: safeSchema(anchorSchema, depth + 1, currentPath, nextActive),
          ...constraints,
        };
      }
      return {
        kind: "reference",
        name: anchorName || reference.split("/").at(-1),
        reference,
        referenceType: referenceKeyword,
        resolved: false,
        resolution: "unsupported_dynamic_scope",
        reason: anchorName
          ? dynamicAnchors.has(anchorName)
            ? activeRefs.has(currentPath + "#dynamicAnchor:" + anchorName)
              ? "dynamic_anchor_cycle"
              : "ambiguous_dynamic_anchor"
            : "dynamic_anchor_not_found"
          : "dynamic_scope_or_pointer_reference",
        ...constraints,
      };
    }
    if (referenceKeyword === "$ref") {
      const reference = String(schema.$ref);
      const resolved = resolveReference(reference, currentPath);
      const key = resolved
        ? resolved.path + "#" + reference.split("#")[1]
        : reference;
      if (!resolved || activeRefs.has(key))
        return {
          kind: "reference",
          name: reference.split("/").at(-1),
          resolved: false,
          reason: activeRefs.has(key)
            ? "reference_cycle"
            : "unresolved_or_unsafe_reference",
        };
      const nextActive = new Set(activeRefs);
      nextActive.add(key);
      return {
        kind: "reference",
        name: reference.split("/").at(-1),
        resolved: true,
        targetFile: resolved.path,
        schema: safeSchema(
          resolved.value,
          depth + 1,
          resolved.path,
          nextActive,
        ),
      };
    }
    if (Object.hasOwn(schema, "const"))
      return { kind: "const", value: schema.const, ...constraints };
    if (Array.isArray(schema.enum))
      return { kind: "enum", values: schema.enum.slice(0, 50), ...constraints };
    if (
      Array.isArray(schema.oneOf) ||
      Array.isArray(schema.anyOf) ||
      Array.isArray(schema.allOf)
    ) {
      const key = ["oneOf", "anyOf", "allOf"].find((name) =>
        Array.isArray(schema[name]),
      );
      return {
        kind: key,
        variants: schema[key]
          .slice(0, 12)
          .map((entry) =>
            safeSchema(entry, depth + 1, currentPath, activeRefs),
          ),
        ...constraints,
      };
    }
    if (schema.type === "array" || Array.isArray(schema.prefixItems))
      return {
        kind: "array",
        element: safeSchema(schema.items, depth + 1, currentPath, activeRefs),
        prefixItems: Array.isArray(schema.prefixItems)
          ? schema.prefixItems
              .slice(0, 20)
              .map((entry) =>
                safeSchema(entry, depth + 1, currentPath, activeRefs),
              )
          : undefined,
        contains: schema.contains !== undefined
          ? safeSchema(schema.contains, depth + 1, currentPath, activeRefs)
          : undefined,
        unevaluatedItems:
          typeof schema.unevaluatedItems === "boolean"
            ? schema.unevaluatedItems
            : schema.unevaluatedItems &&
                typeof schema.unevaluatedItems === "object"
              ? safeSchema(
                  schema.unevaluatedItems,
                  depth + 1,
                  currentPath,
                  activeRefs,
                )
              : undefined,
        ...constraints,
      };
    if (schema.type === "object" || schema.properties) {
      const properties = Object.entries(schema.properties || {})
        .filter(([name]) => !secretName.test(name))
        .slice(0, 80)
        .map(([name, value]) => ({
          name,
          optional: !(schema.required || []).includes(name),
          type: safeSchema(value, depth + 1, currentPath, activeRefs),
        }));
      const additionalProperties =
        typeof schema.additionalProperties === "boolean"
          ? schema.additionalProperties
          : schema.additionalProperties &&
              typeof schema.additionalProperties === "object"
            ? safeSchema(
                schema.additionalProperties,
                depth + 1,
                currentPath,
                activeRefs,
              )
            : undefined;
      return {
        kind: "object",
        properties,
        required: (schema.required || [])
          .filter((name) => !secretName.test(name))
          .slice(0, 80),
        additionalProperties,
        unevaluatedProperties:
          typeof schema.unevaluatedProperties === "boolean"
            ? schema.unevaluatedProperties
            : schema.unevaluatedProperties &&
                typeof schema.unevaluatedProperties === "object"
              ? safeSchema(
                  schema.unevaluatedProperties,
                  depth + 1,
                  currentPath,
                  activeRefs,
                )
              : undefined,
        patternProperties: Object.entries(schema.patternProperties || {})
          .filter(([pattern]) => !secretName.test(pattern))
          .slice(0, 40)
          .map(([pattern, value]) => ({
            pattern,
            type: safeSchema(value, depth + 1, currentPath, activeRefs),
          })),
        propertyNames: schema.propertyNames !== undefined
          ? safeSchema(schema.propertyNames, depth + 1, currentPath, activeRefs)
          : undefined,
        dependentRequired: Object.fromEntries(
          Object.entries(schema.dependentRequired || {})
            .filter(([name]) => !secretName.test(name))
            .slice(0, 40)
            .map(([name, values]) => [
              name,
              Array.isArray(values)
                ? values.filter((value) => !secretName.test(value)).slice(0, 40)
                : [],
            ]),
        ),
        dependentSchemas: Object.fromEntries(
          Object.entries(schema.dependentSchemas || {})
            .filter(([name]) => !secretName.test(name))
            .slice(0, 40)
            .map(([name, value]) => [
              name,
              safeSchema(value, depth + 1, currentPath, activeRefs),
            ]),
        ),
        truncated: Object.keys(schema.properties || {}).length > 80,
        ...constraints,
      };
    }
    if (Array.isArray(schema.type))
      return {
        kind: "union",
        variants: schema.type.slice(0, 8).map((kind) => ({ kind })),
        ...constraints,
      };
    return { kind: schema.type || "unknown", ...constraints };
  };
  const components = document.components?.schemas || document.definitions || {};
  const contractTypes = Object.entries(components)
    .filter(([name]) => !secretName.test(name))
    .slice(0, 1000)
    .map(([name, schema]) => ({
      name,
      file: item.path,
      schema: safeSchema(schema),
      validation: null,
      evidence: "openapi_schema_declaration",
      framework: "openapi",
      schemaDialect,
      schemaDialectSupport,
    }));
  const routes = [];
  const methods = new Set([
    "get",
    "post",
    "put",
    "patch",
    "delete",
    "options",
    "head",
    "trace",
  ]);
  const paths =
    document.paths && typeof document.paths === "object" ? document.paths : {};
  for (const [routePath, pathItem] of Object.entries(paths).slice(0, 2000)) {
    if (!pathItem || typeof pathItem !== "object") continue;
    for (const [method, operation] of Object.entries(pathItem)) {
      if (
        !methods.has(method.toLowerCase()) ||
        !operation ||
        typeof operation !== "object"
      )
        continue;
      const requestBody = operation.requestBody?.content || {};
      const bodyParameter = [
        ...(pathItem.parameters || []),
        ...(operation.parameters || []),
      ].find((parameter) => parameter?.in === "body");
      const requestSchema =
        Object.values(requestBody)
          .map((media) => media?.schema)
          .find(Boolean) ||
        bodyParameter?.schema ||
        null;
      const responseEntry = Object.entries(operation.responses || {}).find(
        ([status]) => /^2/.test(status),
      )?.[1];
      const responseSchema =
        Object.values(responseEntry?.content || {})
          .map((media) => media?.schema)
          .find(Boolean) ||
        responseEntry?.schema ||
        null;
      const parameterTypes = [
        ...(pathItem.parameters || []),
        ...(operation.parameters || []),
      ]
        .filter(
          (parameter) =>
            parameter &&
            typeof parameter === "object" &&
            !secretName.test(parameter.name || ""),
        )
        .slice(0, 50)
        .map((parameter) => ({
          name: String(parameter.name || ""),
          in: String(parameter.in || ""),
          required: Boolean(parameter.required),
          schema: safeSchema(parameter.schema, 0, item.path),
        }));
      routes.push({
        kind: "route",
        value: routePath,
        file: item.path,
        line: 1,
        method: method.toUpperCase(),
        framework: "openapi",
        schemaDialect,
        schemaDialectSupport,
        evidence: "openapi_document_operation",
        confidence: "high",
        operationId:
          typeof operation.operationId === "string"
            ? operation.operationId.slice(0, 120)
            : null,
        summary:
          typeof operation.summary === "string"
            ? operation.summary.slice(0, 200)
            : null,
        requestSchema: requestSchema
          ? safeSchema(requestSchema, 0, item.path)
          : null,
        responseSchema: responseSchema
          ? safeSchema(responseSchema, 0, item.path)
          : null,
        parameterTypes,
      });
    }
  }
  if (!routes.length && !contractTypes.length) return null;
  return {
    file: {
      id: id("file", item.path),
      path: item.path,
      hash: sha(source),
      bytes: Buffer.byteLength(source),
      language: /\.ya?ml$/i.test(item.path) ? "yaml" : "json",
    },
    symbols: [],
    imports: [],
    calls: [],
    edges: [],
    resolvedCalls: [],
    frameworkFacts: {
      routes,
      config: [],
      dataObjects: [],
      events: [],
      apiClients: [],
      integrations: [],
      dataFlows: [],
      validationFacts: [],
      frameworks: ["OpenAPI"],
    },
    openApiContractTypes: contractTypes,
    schemaDialectSupport,
  };
}
