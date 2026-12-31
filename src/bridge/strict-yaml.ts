import { isAlias, isMap, isPair, isScalar, isSeq, parseDocument } from "yaml";
import { BridgeBlock, type Json } from "./errors";

/**
 * Strict YAML loader.
 *
 * The evidence repository parses YAML 1.1 with PyYAML safe_load; ATS parses YAML 1.2 with
 * the `yaml` package. The two disagree on a handful of plain scalars (yes/no/on/off,
 * 1_000, 0777, 1:30, unquoted dates, merge keys, anchors). A value that could
 * be read two ways would silently change a fingerprint, so this loader refuses
 * every construct whose meaning differs, instead of choosing a reading.
 *
 * Accepted: mappings with plain/quoted string keys, sequences, quoted/block
 * strings, plain strings that no YAML 1.1 resolver would reinterpret, decimal
 * integers (safe range), true/false, null.
 */
const YAML11_BOOL = /^(?:y|Y|yes|Yes|YES|n|N|no|No|NO|on|On|ON|off|Off|OFF)$/;
const YAML11_TIMESTAMP = /^[0-9]{4}-[0-9]{1,2}-[0-9]{1,2}(?:[Tt]|\s|$)/;
const YAML11_NUMBERISH = /^[-+]?(?:0[xXbBoO][0-9a-fA-F_]*|[0-9][0-9_]*|[0-9][0-9_]*(?::[0-5]?[0-9])+(?:\.[0-9_]*)?|[0-9_]*\.[0-9_]*(?:[eE][-+]?[0-9]+)?)$/;
const YAML11_SPECIAL_FLOAT = /^[-+]?\.(?:inf|Inf|INF)$|^\.(?:nan|NaN|NAN)$/;
const DECIMAL_INTEGER = /^-?(?:0|[1-9][0-9]*)$/;

export function parseStrictYaml(text: string, label: string): Json {
  const doc = parseDocument(text, { uniqueKeys: true, merge: false, version: "1.2" });
  if (doc.errors.length > 0) {
    throw new BridgeBlock("YAML_PARSE", `${label}: ${doc.errors[0].message.split("\n")[0]}`, label);
  }
  if (doc.warnings.length > 0) {
    throw new BridgeBlock("YAML_WARNING", `${label}: ${doc.warnings[0].message.split("\n")[0]}`, label);
  }
  audit(doc.contents, label, "$");
  return doc.toJS({ mapAsMap: false, maxAliasCount: 0 }) as Json;
}

function hazard(label: string, path: string, why: string): never {
  throw new BridgeBlock("YAML_AMBIGUOUS", `${label}: ${path} ${why}; refusing to guess between YAML 1.1 and 1.2 readings.`, label);
}

function audit(node: unknown, label: string, path: string): void {
  if (node === null || node === undefined) return;
  if (isAlias(node)) hazard(label, path, "uses a YAML alias");
  const anchored = node as { anchor?: string; tag?: string };
  if (anchored.anchor) hazard(label, path, "uses a YAML anchor");
  if (anchored.tag) hazard(label, path, `uses an explicit tag ${anchored.tag}`);
  if (isScalar(node)) {
    auditScalar(node.value, node.source, node.type, label, path);
    return;
  }
  if (isMap(node)) {
    for (const item of node.items) {
      if (!isPair(item)) continue;
      const key = item.key;
      if (!isScalar(key) || typeof key.value !== "string") hazard(label, path, "has a non-string mapping key");
      if (key.value === "<<" || key.value === "__proto__") hazard(label, path, `uses reserved key ${key.value}`);
      auditScalar(key.value, key.source, key.type, label, `${path}.<key>`);
      audit(item.value, label, `${path}.${String(key.value)}`);
    }
    return;
  }
  if (isSeq(node)) {
    node.items.forEach((item, index) => audit(item, label, `${path}[${index}]`));
    return;
  }
  hazard(label, path, "has an unsupported node type");
}

function auditScalar(value: unknown, source: string | undefined, type: string | undefined, label: string, path: string): void {
  if (value === null || typeof value === "boolean") return;
  if (typeof value === "number") {
    if (!source || !DECIMAL_INTEGER.test(source) || !Number.isSafeInteger(value)) {
      hazard(label, path, `has number ${source ?? String(value)} that is not a plain decimal integer`);
    }
    return;
  }
  if (typeof value !== "string") hazard(label, path, "has an unsupported scalar type");
  if (type !== "PLAIN") return; // quoted and block scalars are always strings in both versions
  if (YAML11_BOOL.test(value)) hazard(label, path, `has plain scalar "${value}" that YAML 1.1 reads as a boolean`);
  if (YAML11_TIMESTAMP.test(value)) hazard(label, path, `has plain scalar "${value}" that YAML 1.1 reads as a timestamp`);
  if (YAML11_NUMBERISH.test(value) || YAML11_SPECIAL_FLOAT.test(value)) {
    hazard(label, path, `has plain scalar "${value}" that YAML 1.1 reads as a number`);
  }
}
