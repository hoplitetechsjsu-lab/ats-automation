import { parse } from "yaml";
import { BridgeBlock, type Json } from "./errors";
import { isPlainObject } from "./fingerprint";
import { listDirectory, readBlob, type SourceRepo } from "./git-source";
import { validateAgainstSchema } from "./jsonschema-lite";
import { parseStrictYaml } from "./strict-yaml";
import {
  DEFAULT_PILOT_RECORDS,
  LOCK_SCHEMA,
  lockProblems,
  registryProblems,
  type Records,
} from "./semantics";

export const PATHS = {
  recordSchema: "schema/experience-record.schema.yaml",
  approvalSchema: "schema/resume-approval.schema.yaml",
  lock: "identity/claim-ids.yaml",
  registry: "approvals/resume-approvals.yaml",
  recordsDir: "records",
} as const;

export interface Snapshot {
  sha: string;
  recordSchema: Json;
  approvalSchema: Json;
  lock: Json;
  registry: Json;
  records: Records;
  /** Records outside the pilot that needed tolerant parsing (only used for claim ids and name scans). */
  tolerantRecords: string[];
}

function mustRead(repo: SourceRepo, sha: string, path: string): string {
  const text = readBlob(repo, sha, path);
  if (text === null) throw new BridgeBlock("SOURCE_MISSING", `${path} does not exist at ${sha.slice(0, 12)}.`, path);
  return text;
}

export function loadSnapshot(repo: SourceRepo, sha: string, pilot: readonly string[] = DEFAULT_PILOT_RECORDS): Snapshot {
  const recordSchema = parseStrictYaml(mustRead(repo, sha, PATHS.recordSchema), PATHS.recordSchema);
  const approvalSchema = parseStrictYaml(mustRead(repo, sha, PATHS.approvalSchema), PATHS.approvalSchema);
  const lock = parseStrictYaml(mustRead(repo, sha, PATHS.lock), PATHS.lock);
  const registry = parseStrictYaml(mustRead(repo, sha, PATHS.registry), PATHS.registry);
  const records: Records = new Map();
  const tolerantRecords: string[] = [];
  for (const entry of listDirectory(repo, sha, PATHS.recordsDir)) {
    if (!entry.endsWith(".yaml")) continue;
    const recordId = entry.slice(PATHS.recordsDir.length + 1, -".yaml".length);
    const text = mustRead(repo, sha, entry);
    if (pilot.includes(recordId)) {
      records.set(recordId, parseStrictYaml(text, entry));
      continue;
    }
    try {
      records.set(recordId, parseStrictYaml(text, entry));
    } catch (error) {
      if (!(error instanceof BridgeBlock) || error.code !== "YAML_AMBIGUOUS") throw error;
      // Not a pilot record: only claim ids and exclusion fields are read from it.
      records.set(recordId, parse(text, { merge: false }) as Json);
      tolerantRecords.push(recordId);
    }
  }
  return { sha, recordSchema, approvalSchema, lock, registry, records, tolerantRecords };
}

/** Structural and referential problems at a snapshot. Empty means internally consistent. */
export function snapshotProblems(snapshot: Snapshot, pilot: readonly string[] = DEFAULT_PILOT_RECORDS): string[] {
  const problems: string[] = [];
  for (const issue of validateAgainstSchema(LOCK_SCHEMA, snapshot.lock)) problems.push(`lock ${issue.path}: ${issue.message}`);
  for (const issue of validateAgainstSchema(snapshot.approvalSchema, snapshot.registry)) problems.push(`registry ${issue.path}: ${issue.message}`);
  for (const recordId of pilot) {
    const record = snapshot.records.get(recordId);
    if (record === undefined) {
      problems.push(`pilot record ${recordId} is missing`);
      continue;
    }
    if (!isPlainObject(record) || record.record_id !== recordId) problems.push(`${recordId}: record_id does not match its file name`);
    for (const issue of validateAgainstSchema(snapshot.recordSchema, record)) problems.push(`${recordId} ${issue.path}: ${issue.message}`);
  }
  if (problems.length > 0) return problems; // semantic checks assume a well-formed shape
  return [...lockProblems(snapshot.lock, snapshot.records), ...registryProblems(snapshot.registry, snapshot.records, pilot)];
}
