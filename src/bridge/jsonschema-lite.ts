import type { Json } from "./errors";
import { BridgeBlock } from "./errors";

/**
 * A deliberately small JSON Schema (draft-07) validator, used so the bridge
 * validates against the *actual* schema files read from the pinned
 * evidence-repository revision instead of a hand-copied rule set.
 *
 * Supported: $ref (local), type, enum, const, pattern, minLength, minItems,
 * required, properties, additionalProperties (boolean), items (single schema),
 * allOf, anyOf, oneOf, not, if/then/else, and annotation keywords.
 * Any other keyword is refused (fail closed) so that a schema change that
 * relies on semantics this validator lacks cannot silently weaken checks.
 *
 * Draft-07: siblings of $ref are ignored.
 */
type Schema = { [key: string]: Json } | boolean;

const ANNOTATIONS = new Set([
  "$schema",
  "$id",
  "$comment",
  "title",
  "description",
  "example",
  "examples",
  "version",
  "definitions",
  "default",
]);
const KNOWN = new Set([
  "$ref",
  "type",
  "enum",
  "const",
  "pattern",
  "minLength",
  "minItems",
  "required",
  "properties",
  "additionalProperties",
  "items",
  "allOf",
  "anyOf",
  "oneOf",
  "not",
  "if",
  "then",
  "else",
]);

export interface SchemaIssue {
  path: string;
  message: string;
}

export function validateAgainstSchema(root: Json, instance: Json): SchemaIssue[] {
  const issues: SchemaIssue[] = [];
  validate(root as Schema, root as Schema, instance, "$", issues);
  return issues;
}

function resolveRef(root: Schema, ref: string): Schema {
  if (!ref.startsWith("#/")) throw new BridgeBlock("SCHEMA_UNSUPPORTED", `Unsupported $ref ${ref}`);
  let node: Json = root as Json;
  for (const part of ref.slice(2).split("/")) {
    if (typeof node !== "object" || node === null || Array.isArray(node) || !(part in node)) {
      throw new BridgeBlock("SCHEMA_UNSUPPORTED", `Unresolvable $ref ${ref}`);
    }
    node = node[part];
  }
  return node as Schema;
}

function typeMatches(type: string, value: Json): boolean {
  switch (type) {
    case "string":
      return typeof value === "string";
    case "integer":
      return typeof value === "number" && Number.isInteger(value);
    case "number":
      return typeof value === "number";
    case "boolean":
      return typeof value === "boolean";
    case "null":
      return value === null;
    case "array":
      return Array.isArray(value);
    case "object":
      return typeof value === "object" && value !== null && !Array.isArray(value);
    default:
      throw new BridgeBlock("SCHEMA_UNSUPPORTED", `Unsupported type ${type}`);
  }
}

function deepEqual(left: Json, right: Json): boolean {
  return JSON.stringify(sortKeys(left)) === JSON.stringify(sortKeys(right));
}

function sortKeys(value: Json): Json {
  if (Array.isArray(value)) return value.map(sortKeys);
  if (typeof value === "object" && value !== null) {
    return Object.fromEntries(Object.keys(value).sort().map((key) => [key, sortKeys(value[key])]));
  }
  return value;
}

function validate(root: Schema, schema: Schema, value: Json, path: string, issues: SchemaIssue[]): void {
  if (schema === true) return;
  if (schema === false) {
    issues.push({ path, message: "schema is false" });
    return;
  }
  if (typeof schema.$ref === "string") {
    validate(root, resolveRef(root, schema.$ref), value, path, issues);
    return;
  }
  for (const key of Object.keys(schema)) {
    if (!KNOWN.has(key) && !ANNOTATIONS.has(key)) {
      throw new BridgeBlock("SCHEMA_UNSUPPORTED", `Unsupported schema keyword "${key}" at ${path}`);
    }
  }
  const sub = (child: Json) => child as Schema;

  if ("type" in schema) {
    const types = Array.isArray(schema.type) ? (schema.type as string[]) : [schema.type as string];
    if (!types.some((type) => typeMatches(type, value))) {
      issues.push({ path, message: `expected type ${types.join("|")}` });
      return;
    }
  }
  if ("enum" in schema && !(schema.enum as Json[]).some((option) => deepEqual(option, value))) {
    issues.push({ path, message: "value is not in enum" });
  }
  if ("const" in schema && !deepEqual(schema.const as Json, value)) {
    issues.push({ path, message: "value does not equal const" });
  }
  if (typeof value === "string") {
    if (typeof schema.minLength === "number" && Array.from(value).length < schema.minLength) {
      issues.push({ path, message: "string shorter than minLength" });
    }
    if (typeof schema.pattern === "string" && !new RegExp(schema.pattern, "u").test(value)) {
      issues.push({ path, message: `string does not match ${schema.pattern}` });
    }
  }
  if (Array.isArray(value)) {
    if (typeof schema.minItems === "number" && value.length < schema.minItems) {
      issues.push({ path, message: "array shorter than minItems" });
    }
    if ("items" in schema) {
      value.forEach((item, index) => validate(root, sub(schema.items as Json), item, `${path}[${index}]`, issues));
    }
  }
  if (typeof value === "object" && value !== null && !Array.isArray(value)) {
    for (const name of (schema.required as string[] | undefined) ?? []) {
      if (!Object.prototype.hasOwnProperty.call(value, name)) issues.push({ path, message: `missing required property ${name}` });
    }
    const properties = (schema.properties as { [key: string]: Json } | undefined) ?? {};
    for (const name of Object.keys(value)) {
      if (Object.prototype.hasOwnProperty.call(properties, name)) {
        validate(root, sub(properties[name]), value[name], `${path}.${name}`, issues);
      } else if (schema.additionalProperties === false) {
        issues.push({ path, message: `additional property ${name} is not allowed` });
      }
    }
  }
  for (const part of (schema.allOf as Json[] | undefined) ?? []) validate(root, sub(part), value, path, issues);
  if (schema.anyOf) {
    const passes = (schema.anyOf as Json[]).some((part) => subIssues(root, sub(part), value, path).length === 0);
    if (!passes) issues.push({ path, message: "does not satisfy anyOf" });
  }
  if (schema.oneOf) {
    const count = (schema.oneOf as Json[]).filter((part) => subIssues(root, sub(part), value, path).length === 0).length;
    if (count !== 1) issues.push({ path, message: `matches ${count} oneOf branches` });
  }
  if ("not" in schema && subIssues(root, sub(schema.not as Json), value, path).length === 0) {
    issues.push({ path, message: "matches a forbidden (not) schema" });
  }
  if ("if" in schema) {
    const matched = subIssues(root, sub(schema.if as Json), value, path).length === 0;
    if (matched && "then" in schema) validate(root, sub(schema.then as Json), value, path, issues);
    if (!matched && "else" in schema) validate(root, sub(schema.else as Json), value, path, issues);
  }
}

function subIssues(root: Schema, schema: Schema, value: Json, path: string): SchemaIssue[] {
  const issues: SchemaIssue[] = [];
  validate(root, schema, value, path, issues);
  return issues;
}
