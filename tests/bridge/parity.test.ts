import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { BridgeBlock, type Json } from "../../src/bridge/errors";
import { ABSENT, fieldSha256, fieldValue, sha256Text } from "../../src/bridge/fingerprint";
import { validateAgainstSchema } from "../../src/bridge/jsonschema-lite";
import { LOCK_SCHEMA, lockHistoryProblems, lockProblems, registryProblems, type Records } from "../../src/bridge/semantics";
import { parseStrictYaml } from "../../src/bridge/strict-yaml";

const here = path.dirname(fileURLToPath(import.meta.url));
const vectors = JSON.parse(readFileSync(path.join(here, "golden", "vectors.json"), "utf8"));
const approvalSchema = parseStrictYaml(readFileSync(path.join(here, "fixtures", "source-schemas", "resume-approval.schema.yaml"), "utf8"), "approval schema");

const toRecords = (value: { [key: string]: Json }): Records => new Map(Object.entries(value));

describe("cross-language golden vectors (Python reference at a pinned evidence-repository revision)", () => {
  it("pins the reference revision", () => {
    assert.match(vectors.reference_revision, /^[0-9a-f]{40}$/);
  });

  it("matches Python sha256 of text, including non-ASCII", () => {
    for (const vector of vectors.text_hashes) assert.equal(sha256Text(vector.text), vector.sha256, JSON.stringify(vector.text));
  });

  it("matches Python field fingerprints read from YAML text (absent, null, false, unicode, ordering)", () => {
    for (const vector of vectors.field_fingerprints) {
      const record = parseStrictYaml(vector.yaml, vector.name);
      const value = fieldValue(record, vector.path);
      assert.equal(value === ABSENT, vector.absent, `${vector.name}: absence`);
      assert.equal(fieldSha256(value), vector.sha256, vector.name);
    }
  });

  it("refuses every YAML construct that Python and YAML 1.2 read differently", () => {
    assert.ok(vectors.hazards.length >= 12);
    for (const hazard of vectors.hazards) {
      assert.throws(() => parseStrictYaml(hazard.yaml, hazard.name), (error: unknown) => error instanceof BridgeBlock, hazard.name);
    }
  });

  it("reproduces Python registry validation: schema verdict and exact problem lists", () => {
    for (const vector of vectors.registry_cases) {
      const issues = validateAgainstSchema(approvalSchema, vector.registry);
      assert.equal(issues.length === 0, vector.schema_valid, `${vector.name}: schema verdict (${JSON.stringify(issues)})`);
      if (vector.schema_valid) {
        assert.deepEqual(registryProblems(vector.registry, toRecords(vector.records)), vector.problems, vector.name);
      }
    }
  });

  it("reproduces Python identity-lock problems and history problems", () => {
    for (const vector of vectors.lock_cases) {
      assert.deepEqual(validateAgainstSchema(LOCK_SCHEMA, vector.lock), [], vector.name);
      assert.deepEqual(lockProblems(vector.lock, toRecords(vector.records)), vector.problems, vector.name);
    }
    for (const vector of vectors.history_cases) {
      assert.deepEqual(lockHistoryProblems(vector.current, vector.historical), vector.problems, vector.name);
    }
  });
});
