const UNKNOWN_KINDS = new Set(["any", "unknown", "depth_limit", "named", "recursive"]);

function canonical(value, depth = 0) {
  if (depth > 12) return "[depth-limit]";
  if (Array.isArray(value)) return value.map((item) => canonical(item, depth + 1));
  if (!value || typeof value !== "object") return value;
  return Object.fromEntries(
    Object.keys(value).sort().map((key) => [key, canonical(value[key], depth + 1)]),
  );
}

function equal(left, right) {
  return JSON.stringify(canonical(left)) === JSON.stringify(canonical(right));
}

function numericIntervalFits(actual, expected, lower) {
  const actualBounds = actual.numericBounds || {};
  const expectedBounds = expected.numericBounds || {};
  const key = lower ? "minimum" : "maximum";
  const actualBound = actualBounds[key] || (
    typeof actual[key] === "number"
      ? { value: actual[key], exclusive: actual[lower ? "exclusiveMinimum" : "exclusiveMaximum"] === true }
      : typeof actual[lower ? "exclusiveMinimum" : "exclusiveMaximum"] === "number"
        ? { value: actual[lower ? "exclusiveMinimum" : "exclusiveMaximum"], exclusive: true }
        : null
  );
  const expectedBound = expectedBounds[key] || (
    typeof expected[key] === "number"
      ? { value: expected[key], exclusive: expected[lower ? "exclusiveMinimum" : "exclusiveMaximum"] === true }
      : typeof expected[lower ? "exclusiveMinimum" : "exclusiveMaximum"] === "number"
        ? { value: expected[lower ? "exclusiveMinimum" : "exclusiveMaximum"], exclusive: true }
        : null
  );
  if (!expectedBound) return true;
  if (!actualBound) return false;
  if (lower) {
    if (actualBound.value > expectedBound.value) return true;
    if (actualBound.value < expectedBound.value) return false;
    return actualBound.exclusive || !expectedBound.exclusive;
  }
  if (actualBound.value < expectedBound.value) return true;
  if (actualBound.value > expectedBound.value) return false;
  return actualBound.exclusive || !expectedBound.exclusive;
}

function valueFits(value, expected) {
  if (expected.kind === "literal" || expected.kind === "const")
    return Object.is(value, expected.value);
  if (expected.kind === "enum")
    return (expected.values || []).some((entry) => Object.is(entry, value));
  const valueKind = value === null ? "null" : typeof value;
  const kindFits = expected.kind === valueKind ||
    expected.kind === "number" && valueKind === "number" ||
    expected.kind === "integer" && Number.isInteger(value);
  if (!kindFits) return false;
  if (typeof value === "number") {
    if (expected.minimum !== undefined && value < expected.minimum) return false;
    if (expected.maximum !== undefined && value > expected.maximum) return false;
    if (expected.numericBounds?.minimum) {
      const bound = expected.numericBounds.minimum;
      if (value < bound.value || (value === bound.value && bound.exclusive)) return false;
    }
    if (expected.numericBounds?.maximum) {
      const bound = expected.numericBounds.maximum;
      if (value > bound.value || (value === bound.value && bound.exclusive)) return false;
    }
  }
  if (typeof value === "string") {
    if (expected.minLength !== undefined && value.length < expected.minLength) return false;
    if (expected.maxLength !== undefined && value.length > expected.maxLength) return false;
    if (expected.pattern !== undefined || expected.format !== undefined) return null;
  }
  return true;
}

export function schemaAssignable(actual, expected, depth = 0) {
  if (!actual || !expected || depth > 12) return null;
  if (UNKNOWN_KINDS.has(actual.kind) || UNKNOWN_KINDS.has(expected.kind)) return null;
  if (actual.constraintWarnings?.length || expected.constraintWarnings?.length) return null;
  if (actual.kind === "reference")
    return actual.resolved && actual.schema
      ? schemaAssignable(actual.schema, expected, depth + 1)
      : null;
  if (expected.kind === "reference")
    return expected.resolved && expected.schema
      ? schemaAssignable(actual, expected.schema, depth + 1)
      : null;
  if (actual.kind === "boolean_schema")
    return actual.value === false || expected.kind === "boolean_schema" && expected.value === true;
  if (expected.kind === "boolean_schema")
    return expected.value === true || actual.kind === "boolean_schema" && actual.value === false;

  if (actual.kind === "oneOf" || expected.kind === "oneOf")
    return equal(actual, expected) ? true : null;
  const actualVariants = ["union", "anyOf"].includes(actual.kind) ? actual.variants || [] : null;
  const expectedVariants = ["union", "anyOf"].includes(expected.kind) ? expected.variants || [] : null;
  if (actualVariants) {
    const outcomes = actualVariants.map((variant) => {
      if (!expectedVariants) return schemaAssignable(variant, expected, depth + 1);
      const candidates = expectedVariants.map((candidate) => schemaAssignable(variant, candidate, depth + 1));
      return candidates.includes(true) ? true : candidates.includes(null) ? null : false;
    });
    return outcomes.every((value) => value === true)
      ? true
      : outcomes.some((value) => value === false) ? false : null;
  }
  if (expectedVariants) {
    const outcomes = expectedVariants.map((candidate) => schemaAssignable(actual, candidate, depth + 1));
    return outcomes.includes(true) ? true : outcomes.includes(null) ? null : false;
  }
  if (["intersection", "allOf"].includes(actual.kind) || ["intersection", "allOf"].includes(expected.kind))
    return equal(actual, expected) ? true : null;

  const actualLiteralValues = actual.kind === "literal" || actual.kind === "const"
    ? [actual.value]
    : actual.kind === "enum" ? actual.values || [] : null;
  if (actualLiteralValues) {
    const outcomes = actualLiteralValues.map((value) => valueFits(value, expected));
    return outcomes.every((value) => value === true)
      ? true
      : outcomes.some((value) => value === false) ? false : null;
  }
  if (["literal", "const", "enum"].includes(expected.kind)) return false;

  if (actual.kind !== expected.kind) {
    if (actual.kind === "integer" && expected.kind === "number") {
      // Integer values are a subset of JSON numbers.
    } else {
      return false;
    }
  }
  if (actual.nullable === true && expected.nullable !== true) return false;

  if (actual.kind === "object") {
    const actualProperties = new Map((actual.properties || []).map((item) => [item.name, item]));
    const expectedProperties = new Map((expected.properties || []).map((item) => [item.name, item]));
    const actualRequired = new Set(actual.required || []);
    const expectedRequired = new Set(expected.required || []);
    let uncertain = false;

    for (const name of expectedRequired) {
      if (!actualRequired.has(name)) return false;
    }
    for (const [name, expectedProperty] of expectedProperties) {
      const actualProperty = actualProperties.get(name);
      const expectedOptional = expectedProperty.optional ?? !expectedRequired.has(name);
      if (!actualProperty) {
        if (!expectedOptional) return false;
        if (actual.additionalProperties === false) continue;
        if (actual.additionalProperties && typeof actual.additionalProperties === "object") {
          const result = schemaAssignable(actual.additionalProperties, expectedProperty.type, depth + 1);
          if (result === false) return false;
          if (result === null) uncertain = true;
        } else if (expectedProperty.type && !["any", "unknown"].includes(expectedProperty.type.kind)) {
          return false;
        }
        continue;
      }
      const actualOptional = actualProperty.optional ?? !actualRequired.has(name);
      if (!expectedOptional && actualOptional) return false;
      const result = schemaAssignable(actualProperty.type, expectedProperty.type, depth + 1);
      if (result === false) return false;
      if (result === null) uncertain = true;
    }

    for (const [name] of actualProperties) {
      if (!expectedProperties.has(name) && expected.additionalProperties === false) return false;
      if (!expectedProperties.has(name) && expected.additionalProperties && typeof expected.additionalProperties === "object") {
        const result = schemaAssignable(actualProperties.get(name).type, expected.additionalProperties, depth + 1);
        if (result === false) return false;
        if (result === null) uncertain = true;
      }
    }
    if (expected.additionalProperties === false && actual.additionalProperties !== false) return false;
    if (expected.additionalProperties && typeof expected.additionalProperties === "object") {
      if (actual.additionalProperties === false) {
        // A closed actual object is a safe subset of a schema allowing extras.
      } else if (actual.additionalProperties && typeof actual.additionalProperties === "object") {
        const result = schemaAssignable(actual.additionalProperties, expected.additionalProperties, depth + 1);
        if (result === false) return false;
        if (result === null) uncertain = true;
      } else {
        return false;
      }
    }
    for (const key of ["minProperties", "maxProperties"]) {
      if (expected[key] !== undefined &&
        (key === "minProperties"
          ? (actual[key] ?? 0) < expected[key]
          : actual[key] === undefined || actual[key] > expected[key])) return false;
    }
    for (const key of ["patternProperties", "propertyNames", "dependentRequired", "dependentSchemas", "unevaluatedProperties"]) {
      if (expected[key] !== undefined && !equal(actual[key], expected[key])) uncertain = true;
    }
    return uncertain ? null : true;
  }

  if (actual.kind === "array") {
    const element = schemaAssignable(actual.element, expected.element, depth + 1);
    if (element === false) return false;
    let uncertain = element === null;
    for (const key of ["minItems", "maxItems"]) {
      if (expected[key] !== undefined &&
        (key === "minItems"
          ? (actual[key] ?? 0) < expected[key]
          : actual[key] === undefined || actual[key] > expected[key])) return false;
    }
    if (expected.uniqueItems === true && actual.uniqueItems !== true) return false;
    for (const key of ["contains", "prefixItems", "minContains", "maxContains", "unevaluatedItems"]) {
      if (!equal(actual[key], expected[key])) uncertain = true;
    }
    return uncertain ? null : true;
  }

  if (actual.kind === "string" || actual.kind === "number" || actual.kind === "integer") {
    if (actual.kind !== "string") {
      if (!numericIntervalFits(actual, expected, true) || !numericIntervalFits(actual, expected, false)) return false;
      if (expected.multipleOf !== undefined) {
        if (actual.multipleOf === undefined) return false;
        const ratio = actual.multipleOf / expected.multipleOf;
        if (!Number.isFinite(ratio) || Math.abs(ratio - Math.round(ratio)) > 1e-10) return false;
      }
    }
    if (expected.minLength !== undefined &&
      (actual.minLength ?? 0) < expected.minLength) return false;
    if (expected.maxLength !== undefined &&
      (actual.maxLength === undefined || actual.maxLength > expected.maxLength)) return false;
    if (expected.pattern !== undefined && actual.pattern !== expected.pattern) return null;
    if (expected.format !== undefined && actual.format !== expected.format) return null;
    return true;
  }
  return equal(actual, expected) ? true : null;
}

export function compareSchemaCompatibility(actual, expected) {
  const result = schemaAssignable(actual, expected);
  return result === true ? "compatible" : result === false ? "incompatible" : "unknown";
}
