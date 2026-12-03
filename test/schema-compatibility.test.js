import test from "node:test";
import assert from "node:assert/strict";
import { compareSchemaCompatibility as compare } from "../src/lib/schema-compatibility.mjs";

test("schema compatibility handles directional unions and literal subsets", () => {
  const string = { kind: "string" };
  const number = { kind: "number" };
  assert.equal(compare(string, { kind: "union", variants: [string, number] }), "compatible");
  assert.equal(compare({ kind: "union", variants: [{ kind: "literal", value: "ok" }, { kind: "literal", value: "yes" }] }, string), "compatible");
  assert.equal(compare(string, { kind: "enum", values: ["ok", "yes"] }), "incompatible");
  assert.equal(compare({ kind: "enum", values: ["ok"] }, { kind: "enum", values: ["ok", "yes"] }), "compatible");
  assert.equal(compare({ kind: "literal", value: "ok" }, string), "compatible");
  assert.equal(compare({ kind: "literal", value: "ok" }, { kind: "literal", value: "no" }), "incompatible");
  assert.equal(compare({ kind: "integer" }, { kind: "oneOf", variants: [{ kind: "number" }, { kind: "integer" }] }), "unknown");
  assert.equal(compare(
    { kind: "oneOf", variants: [{ kind: "string" }, { kind: "number" }] },
    { kind: "string" },
  ), "unknown");
});

test("schema compatibility checks numeric exclusive bounds and multiples", () => {
  assert.equal(compare(
    { kind: "number", numericBounds: { minimum: { value: 5, exclusive: true }, maximum: { value: 9, exclusive: false } } },
    { kind: "number", numericBounds: { minimum: { value: 5, exclusive: false }, maximum: { value: 10, exclusive: false } } },
  ), "compatible");
  assert.equal(compare(
    { kind: "number", numericBounds: { minimum: { value: 5, exclusive: false } } },
    { kind: "number", numericBounds: { minimum: { value: 5, exclusive: true } } },
  ), "incompatible");
  assert.equal(compare({ kind: "number", multipleOf: 4 }, { kind: "number", multipleOf: 2 }), "compatible");
  assert.equal(compare({ kind: "number", multipleOf: 3 }, { kind: "number", multipleOf: 2 }), "incompatible");
});

test("schema compatibility respects required and nullable object properties", () => {
  const string = { kind: "string" };
  assert.equal(compare(
    { kind: "object", required: ["id"], properties: [{ name: "id", optional: false, type: string }], additionalProperties: false },
    { kind: "object", required: ["id"], properties: [{ name: "id", optional: false, type: string }], additionalProperties: false },
  ), "compatible");
  assert.equal(compare(
    { kind: "object", properties: [{ name: "id", optional: true, type: string }] },
    { kind: "object", required: ["id"], properties: [{ name: "id", optional: false, type: string }] },
  ), "incompatible");
  assert.equal(compare(
    { kind: "object", properties: [] },
    { kind: "object", properties: [{ name: "id", optional: true, type: string }] },
  ), "incompatible");
  assert.equal(compare(
    { kind: "object", properties: [], additionalProperties: false },
    { kind: "object", properties: [{ name: "id", optional: true, type: string }] },
  ), "compatible");
  assert.equal(compare(
    { kind: "object", properties: [{ name: "id", optional: false, type: { kind: "string", nullable: true } }] },
    { kind: "object", properties: [{ name: "id", optional: false, type: string }] },
  ), "incompatible");
});

test("schema compatibility treats zero lower bounds as JSON Schema defaults", () => {
  assert.equal(compare({ kind: "string" }, { kind: "string", minLength: 0 }), "compatible");
  assert.equal(compare({ kind: "array", element: { kind: "string" } }, { kind: "array", element: { kind: "string" }, minItems: 0 }), "compatible");
  assert.equal(compare({ kind: "object", properties: [] }, { kind: "object", properties: [], minProperties: 0 }), "compatible");
});

test("schema compatibility remains conservative for unsupported schema applicators", () => {
  assert.equal(compare(
    { kind: "object", properties: [], patternProperties: [{ pattern: "^x-", schema: { kind: "string" } }] },
    { kind: "object", properties: [], patternProperties: [{ pattern: "^x-", schema: { kind: "string" } }] },
  ), "compatible");
  assert.equal(compare(
    { kind: "object", properties: [] },
    { kind: "object", properties: [], propertyNames: { kind: "string", pattern: "^[a-z]+$" } },
  ), "unknown");
  assert.equal(compare({ kind: "unknown" }, { kind: "string" }), "unknown");
});
