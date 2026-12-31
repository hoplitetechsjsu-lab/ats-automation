import { createHash } from "node:crypto";
import { BridgeBlock, type Json } from "./errors";

/**
 * Fingerprints that are byte-compatible with the evidence repository's Python helpers
 * (tests/test_approvals.py: sha256, field_value, field_sha256).
 *
 * Python reference:
 *   sha256(text)      = hashlib.sha256(text.encode("utf-8")).hexdigest()
 *   field_sha256(v)   = sha256(json.dumps(envelope, sort_keys=True,
 *                       ensure_ascii=False, separators=(",", ":")))
 *   envelope          = {"present": false} | {"present": true, "value": v}
 *
 * Only values whose JSON encoding is identical in both languages are
 * accepted. Anything else is a BridgeBlock, never a best-effort conversion.
 */
export const ABSENT: unique symbol = Symbol("absent");
export type Maybe = Json | typeof ABSENT;

export class UnaddressablePath extends Error {
  constructor(path: string) {
    super(path);
    this.name = "UnaddressablePath";
  }
}

export function sha256Text(text: string): string {
  return createHash("sha256").update(Buffer.from(text, "utf8")).digest("hex");
}

export function isPlainObject(value: unknown): value is { [key: string]: Json } {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function compareCodePoints(left: string, right: string): number {
  const a = Array.from(left);
  const b = Array.from(right);
  const length = Math.min(a.length, b.length);
  for (let index = 0; index < length; index += 1) {
    const x = a[index].codePointAt(0)!;
    const y = b[index].codePointAt(0)!;
    if (x !== y) return x < y ? -1 : 1;
  }
  return a.length === b.length ? 0 : a.length < b.length ? -1 : 1;
}

/** Python json.dumps(sort_keys=True, ensure_ascii=False, separators=(",", ":")). */
export function pythonCompatibleJson(value: Json): string {
  if (value === null) return "null";
  if (typeof value === "boolean") return value ? "true" : "false";
  if (typeof value === "number") {
    if (!Number.isSafeInteger(value)) {
      throw new BridgeBlock("FINGERPRINT_NUMBER", `Number ${String(value)} cannot be fingerprinted with cross-language parity (safe integers only).`);
    }
    return String(value);
  }
  if (typeof value === "string") {
    assertWellFormed(value);
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) return `[${value.map((item) => pythonCompatibleJson(item)).join(",")}]`;
  const keys = Object.keys(value).sort(compareCodePoints);
  return `{${keys.map((key) => `${JSON.stringify(key)}:${pythonCompatibleJson(value[key])}`).join(",")}}`;
}

function assertWellFormed(text: string): void {
  // Lone surrogates serialise differently in the two languages.
  for (let index = 0; index < text.length; index += 1) {
    const unit = text.charCodeAt(index);
    if (unit >= 0xd800 && unit <= 0xdbff) {
      const next = text.charCodeAt(index + 1);
      if (!(next >= 0xdc00 && next <= 0xdfff)) throw new BridgeBlock("FINGERPRINT_STRING", "String contains a lone surrogate.");
      index += 1;
    } else if (unit >= 0xdc00 && unit <= 0xdfff) {
      throw new BridgeBlock("FINGERPRINT_STRING", "String contains a lone surrogate.");
    }
  }
}

export function fieldValue(record: Json, path: string): Maybe {
  let value: Json = record;
  for (const part of path.split(".")) {
    if (!isPlainObject(value)) throw new UnaddressablePath(path);
    if (!Object.prototype.hasOwnProperty.call(value, part)) return ABSENT;
    value = value[part];
  }
  return value;
}

export function fieldSha256(value: Maybe): string {
  const envelope: Json = value === ABSENT ? { present: false } : { present: true, value };
  return sha256Text(pythonCompatibleJson(envelope));
}
