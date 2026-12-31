import { BridgeBlock, type Json } from "./errors";
import {
  ABSENT,
  UnaddressablePath,
  fieldSha256,
  fieldValue,
  isPlainObject,
  sha256Text,
} from "./fingerprint";

/**
 * Port of the approval and identity semantics that the evidence repository defines in
 * tests/test_approvals.py (revision 5c1f2c71...): lock_problems, field_problems,
 * registry_problems and lock_history_problems. Messages are kept identical so
 * that cross-language golden vectors can compare problem lists exactly.
 *
 * This module only reports problems. Eligibility policy (vetoes, mapping,
 * freshness) lives in eligibility.ts and is deliberately separate.
 */
export const DEFAULT_PILOT_RECORDS: readonly string[] = ["PROJ-alpha", "PROJ-beta"];
export const PILOT_SECTION = "projects";
export const CLAIM_SECTIONS = ["personal_contributions", "validation", "results"] as const;
export const BULLET_BASELINE_FIELDS: readonly string[] = ["ownership_boundary", "status", "maturity", "impact.externally_demonstrated"];
export const LABEL_BASELINE_FIELDS: readonly string[] = ["category", "organization", "dates"];
export const FORBIDDEN_FIELD_ROOTS = new Set<string>([
  "confidentiality",
  "cv_exclusion",
  "needs_verification",
  "claim_history",
  "last_updated",
  "record_id",
  ...CLAIM_SECTIONS,
]);

/** Equivalent of LOCK_SCHEMA in the Python tests. */
export const LOCK_SCHEMA: Json = {
  type: "object",
  additionalProperties: false,
  required: ["lock_version", "claims", "retired_claim_ids"],
  properties: {
    lock_version: { enum: [1] },
    claims: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["claim_id", "record_id", "section", "statement_sha256"],
        properties: {
          claim_id: { type: "string", pattern: "^[A-Z]+-[a-z0-9-]+/c[0-9]{3}$" },
          record_id: { type: "string", pattern: "^[A-Z]+-[a-z0-9-]+$" },
          section: { enum: [...CLAIM_SECTIONS] },
          statement_sha256: { type: "string", pattern: "^[0-9a-f]{64}$" },
        },
      },
    },
    retired_claim_ids: { type: "array", items: { type: "string", pattern: "^[A-Z]+-[a-z0-9-]+/c[0-9]{3}$" } },
  },
};

export type Records = Map<string, Json>;

type Occurrence = [recordId: string, section: string, statement: string];

function asList(value: Json | undefined): Json[] {
  return Array.isArray(value) ? value : [];
}

function str(value: Json | undefined): string {
  if (typeof value !== "string") throw new BridgeBlock("SHAPE", "Expected a string in validated source data.");
  return value;
}

export function claimOccurrences(records: Records): Map<string, Occurrence[]> {
  const found = new Map<string, Occurrence[]>();
  for (const [recordId, record] of records) {
    if (!isPlainObject(record)) continue;
    for (const section of CLAIM_SECTIONS) {
      for (const claim of asList(record[section])) {
        if (isPlainObject(claim) && "claim_id" in claim) {
          const id = str(claim.claim_id);
          const list = found.get(id) ?? [];
          list.push([recordId, section, str(claim.statement)]);
          found.set(id, list);
        }
      }
    }
  }
  return found;
}

const sorted = <T extends string>(items: Iterable<T>): T[] => [...items].sort();

export function lockProblems(lock: Json, records: Records): string[] {
  const problems: string[] = [];
  const occurrences = claimOccurrences(records);
  const locked = new Map<string, { [key: string]: Json }>();
  const lockObject = lock as { [key: string]: Json };
  for (const entry of asList(lockObject.claims) as { [key: string]: Json }[]) {
    const id = str(entry.claim_id);
    if (locked.has(id)) problems.push(`${id}: locked twice`);
    locked.set(id, entry);
  }
  const retired = new Set(asList(lockObject.retired_claim_ids).map(str));
  for (const id of sorted([...retired].filter((item) => locked.has(item)))) problems.push(`${id}: both locked and retired`);
  for (const id of sorted(occurrences.keys())) {
    const places = occurrences.get(id)!;
    if (retired.has(id)) {
      problems.push(`${id}: retired ID reused`);
      continue;
    }
    const entry = locked.get(id);
    if (!entry) {
      problems.push(`${id}: not in identity lock`);
      continue;
    }
    for (const [recordId, section, statement] of places) {
      if (recordId !== entry.record_id || section !== entry.section) {
        problems.push(`${id}: moved to ${recordId}.${section} (locked ${str(entry.record_id)}.${str(entry.section)})`);
      }
      if (sha256Text(statement) !== entry.statement_sha256) {
        problems.push(`${id}: statement differs from lock (a changed statement needs a new claim_id)`);
      }
    }
  }
  for (const id of sorted([...locked.keys()].filter((item) => !occurrences.has(item)))) {
    problems.push(`${id}: locked but missing from records (retire it instead)`);
  }
  return problems;
}

export function fieldProblems(approvalId: string, record: Json, refs: { [key: string]: Json }[], baseline: readonly string[]): string[] {
  const problems: string[] = [];
  const baselineSet = new Set(baseline);
  const paths = refs.map((ref) => str(ref.path));
  for (const path of paths) {
    let value;
    try {
      value = fieldValue(record, path);
    } catch (error) {
      if (error instanceof UnaddressablePath) {
        problems.push(`${approvalId}: ${path} passes through a non-mapping`);
        continue;
      }
      throw error;
    }
    if (value === ABSENT && !baselineSet.has(path)) {
      problems.push(`${approvalId}: optional source field ${path} is absent (only baseline fields may pin absence)`);
    }
  }
  for (const path of sorted(new Set(paths.filter((item) => paths.filter((other) => other === item).length > 1)))) {
    problems.push(`${approvalId}: duplicate source field ${path}`);
  }
  for (const path of paths) {
    if (FORBIDDEN_FIELD_ROOTS.has(path.split(".")[0])) {
      problems.push(`${approvalId}: ${path} is not a validity field (veto, bookkeeping, or claim array)`);
    }
  }
  for (const path of sorted(baseline.filter((item) => !paths.includes(item)))) {
    problems.push(`${approvalId}: missing baseline source field ${path}`);
  }
  return problems;
}

type Kind = "bullet" | "entry_label";

export function registryProblems(registry: Json, records: Records, pilot: readonly string[] = DEFAULT_PILOT_RECORDS): string[] {
  const problems: string[] = [];
  const pilotSet = new Set(pilot);
  const occurrences = claimOccurrences(records);
  const root = registry as { [key: string]: Json };
  const bullets = asList(root.bullets) as { [key: string]: Json }[];
  const labels = asList(root.entry_labels) as { [key: string]: Json }[];
  const byId = new Map<string, [Kind, { [key: string]: Json }]>();
  for (const [kind, entries] of [["bullet", bullets], ["entry_label", labels]] as [Kind, { [key: string]: Json }[]][]) {
    for (const entry of entries) {
      const id = str(entry.approval_id);
      if (byId.has(id)) problems.push(`${id}: duplicate approval_id`);
      byId.set(id, [kind, entry]);
    }
  }

  const successors = new Map<string, string[]>();
  for (const [id, [kind, entry]] of byId) {
    const recordId = str(entry.record_id);
    const record = records.get(recordId);
    if (record === undefined) {
      problems.push(`${id}: unknown record ${recordId}`);
      continue;
    }
    const approved = entry.status === "approved";
    if (entry.status !== "revoked" && !pilotSet.has(recordId)) problems.push(`${id}: ${recordId} is outside the pilot`);
    if (entry.revoked_on && str(entry.revoked_on) < str(entry.approved_on)) problems.push(`${id}: revoked before it was approved`);
    const baseline = kind === "bullet" ? BULLET_BASELINE_FIELDS : LABEL_BASELINE_FIELDS;
    const refs = asList(entry.source_fields) as { [key: string]: Json }[];
    problems.push(...fieldProblems(id, record, refs, baseline));
    if (approved) {
      for (const ref of refs) {
        let current: string;
        try {
          current = fieldSha256(fieldValue(record, str(ref.path)));
        } catch (error) {
          if (error instanceof UnaddressablePath) continue;
          throw error;
        }
        if (current !== ref.value_sha256) problems.push(`${id}: record field ${str(ref.path)} changed since approval (stale)`);
      }
    }
    const old = entry.supersedes;
    if (old !== undefined && old !== null) {
      const oldId = str(old);
      successors.set(oldId, [...(successors.get(oldId) ?? []), id]);
      const target = byId.get(oldId);
      if (oldId === id) {
        problems.push(`${id}: supersedes itself`);
      } else if (!target) {
        problems.push(`${id}: supersedes unknown ${oldId}`);
      } else {
        const [targetKind, targetEntry] = target;
        if (targetKind !== kind || targetEntry.record_id !== recordId) problems.push(`${id}: supersedes ${oldId} of a different kind or record`);
        if (targetEntry.status !== "revoked") problems.push(`${id}: supersedes ${oldId}, which is not revoked`);
        else if (str(targetEntry.revoked_on) > str(entry.approved_on)) problems.push(`${id}: approved before ${oldId} was revoked`);
      }
    }
    if (kind === "bullet") {
      if (sha256Text(str(entry.text)) !== entry.text_sha256) problems.push(`${id}: text_sha256 does not match text`);
      for (const ref of asList(entry.source_claims) as { [key: string]: Json }[]) {
        const claimId = str(ref.claim_id);
        const places = occurrences.get(claimId);
        if (!places || places.length === 0) {
          problems.push(`${id}: unknown claim_id ${claimId}`);
          continue;
        }
        const [owner, , statement] = places[0];
        if (owner !== recordId) problems.push(`${id}: ${claimId} belongs to ${owner}, not ${recordId}`);
        if (approved && sha256Text(statement) !== ref.statement_sha256) problems.push(`${id}: ${claimId} statement changed since approval (stale)`);
      }
    } else if (approved && pilotSet.has(recordId) && entry.section !== PILOT_SECTION) {
      problems.push(`${id}: pilot entries must use section ${PILOT_SECTION}`);
    }
  }
  for (const old of sorted(successors.keys())) {
    const next = successors.get(old)!;
    if (next.length > 1) problems.push(`${old}: superseded more than once (${sorted(next).join(", ")})`);
  }
  const labelled = labels.filter((entry) => entry.status === "approved").map((entry) => str(entry.record_id));
  for (const recordId of sorted(new Set(labelled.filter((item) => labelled.filter((other) => other === item).length > 1)))) {
    problems.push(`${recordId}: more than one approved entry label`);
  }
  return problems;
}

export function lockHistoryProblems(current: Json, historical: { label: string; lock: Json }[]): string[] {
  const problems: string[] = [];
  const now = current as { [key: string]: Json };
  const live = new Map<string, [string, string, string]>();
  for (const entry of asList(now.claims) as { [key: string]: Json }[]) {
    live.set(str(entry.claim_id), [str(entry.record_id), str(entry.section), str(entry.statement_sha256)]);
  }
  const retired = new Set(asList(now.retired_claim_ids).map(str));
  for (const { label, lock } of historical) {
    const old = lock as { [key: string]: Json };
    for (const entry of asList(old.claims) as { [key: string]: Json }[]) {
      const id = str(entry.claim_id);
      if (retired.has(id)) continue;
      const placed = live.get(id);
      if (!placed) problems.push(`${id}: in lock at ${label} but now neither locked nor retired`);
      else if (placed[0] !== entry.record_id || placed[1] !== entry.section) {
        problems.push(`${id}: locked at ${str(entry.record_id)}.${str(entry.section)} in ${label}, now ('${placed[0]}', '${placed[1]}')`);
      } else if (placed[2] !== entry.statement_sha256) {
        problems.push(`${id}: statement fingerprint changed since ${label} (retire the ID and assign a new one)`);
      }
    }
    for (const id of asList(old.retired_claim_ids).map(str)) {
      if (!retired.has(id)) problems.push(`${id}: retired at ${label} but no longer retired`);
    }
  }
  return problems;
}

/**
 * Bridge-only addition (not in the Python tests): approved text and its
 * bindings are append-only. Between any two committed registry versions an
 * approval's content may change lifecycle fields only (status, approved_on,
 * approval_evidence, revoked_on, revocation_reason, note); an approval may not
 * disappear.
 */
const LIFECYCLE_FIELDS = new Set(["status", "approved_on", "approval_evidence", "revoked_on", "revocation_reason", "note"]);

export function registryHistoryProblems(current: Json, historical: { label: string; registry: Json }[]): string[] {
  const problems: string[] = [];
  const index = (registry: Json) => {
    const map = new Map<string, { [key: string]: Json }>();
    const root = registry as { [key: string]: Json };
    for (const entry of [...asList(root.bullets), ...asList(root.entry_labels)] as { [key: string]: Json }[]) map.set(str(entry.approval_id), entry);
    return map;
  };
  const now = index(current);
  for (const { label, registry } of historical) {
    for (const [id, old] of index(registry)) {
      const live = now.get(id);
      if (!live) {
        problems.push(`${id}: present at ${label} but missing now (approvals are append-only)`);
        continue;
      }
      for (const key of new Set([...Object.keys(old), ...Object.keys(live)])) {
        if (LIFECYCLE_FIELDS.has(key)) continue;
        if (JSON.stringify(canonical(old[key])) !== JSON.stringify(canonical(live[key]))) {
          problems.push(`${id}: immutable field ${key} changed since ${label} (revoke and supersede instead)`);
        }
      }
    }
  }
  return problems;
}

function canonical(value: Json | undefined): Json {
  if (value === undefined) return null;
  if (Array.isArray(value)) return value.map(canonical);
  if (typeof value === "object" && value !== null) {
    return Object.fromEntries(Object.keys(value).sort().map((key) => [key, canonical(value[key])]));
  }
  return value;
}
