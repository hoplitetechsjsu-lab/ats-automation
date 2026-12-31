import { BridgeBlock, type Json } from "./errors";
import { isPlainObject, pythonCompatibleJson, sha256Text } from "./fingerprint";
import { commitsTouching, isAncestor, readBlob, type SourceRepo } from "./git-source";
import {
  EVIDENCE_STRENGTH,
  type ApprovedMapping,
  type ApprovedProfile,
  type AtsEvidence,
  type AtsOwnership,
} from "./inputs";
import { CLAIM_SECTIONS, DEFAULT_PILOT_RECORDS, lockHistoryProblems, registryHistoryProblems } from "./semantics";
import { PATHS, loadSnapshot, snapshotProblems, type Snapshot } from "./snapshot";
import { parseStrictYaml } from "./strict-yaml";
import { assertPrintableAscii, daysBetween, isIsoDate } from "./text";

/**
 * Conservative export eligibility.
 *
 * An approval is promoted only when EVERY rule below holds at BOTH the pinned
 * snapshot and the independently resolved live branch tip, and the approval is
 * byte-identical (apart from lifecycle fields) at both. Anything unknown,
 * restricted, excluded, contradictory, unsupported, stale, revoked or
 * insufficiently attributable is rejected with a stated reason. Allowlists are
 * proposals awaiting user decision (see docs/bridge/PROPOSED-RULES.md); they
 * are explicit policy values, never inferred.
 */
export interface Policy {
  pilotRecords: readonly string[];
  allowedEvidenceConfidence: readonly string[];
  allowedRecordStatuses: readonly string[];
  allowedMaturity: readonly string[];
  allowedDateBases: readonly string[];
  maxAsOfAgeDays: number;
  now: string;
}

export const DEFAULT_POLICY_RULES = {
  pilotRecords: DEFAULT_PILOT_RECORDS,
  allowedEvidenceConfidence: ["commit-proven", "test-proven", "firsthand"],
  allowedRecordStatuses: [
    "ongoing-safe-to-mention",
    "ongoing-contribution-established-result-unknown",
    "completed-result-pending",
    "completed-validated-result",
  ],
  allowedMaturity: ["implemented", "tested", "deployed", "adopted"],
  allowedDateBases: ["engagement-period", "event-dates"],
  maxAsOfAgeDays: 90,
} as const;

export interface BulletApproval {
  approvalId: string;
  recordId: string;
  text: string;
  textSha256: string;
  authorship: string;
  approvedOn: string;
  evidenceRef: string;
  sourceClaims: { claimId: string; statementSha256: string; evidenceConfidence: string }[];
  sourceFields: { path: string; valueSha256: string }[];
  ownership: AtsOwnership;
  evidenceLevel: AtsEvidence;
  skills: string[];
}

export interface LabelApproval {
  approvalId: string;
  recordId: string;
  title: string;
  organization: string;
  location?: string;
  dates: { start: string; end: string | null };
  dateBasis: string;
  asOf: string;
  approvedOn: string;
  sourceFields: { path: string; valueSha256: string }[];
}

export interface EligibleEntry {
  recordId: string;
  label: LabelApproval;
  bullets: BulletApproval[];
}

export interface Rejection {
  approvalId: string;
  recordId: string;
  reasons: string[];
}

export interface Assessment {
  pinnedSha: string;
  liveSha: string;
  eligible: EligibleEntry[];
  rejected: Rejection[];
  /** Terms taken from records that must never appear in output (excluded, restricted or ineligible records). */
  forbiddenTerms: { term: string; origin: string }[];
  /** Stable digest of exactly what was found eligible, for before-release rechecks. */
  digest: string;
}

type Obj = { [key: string]: Json };
const asObj = (value: Json | undefined): Obj => (isPlainObject(value) ? value : {});
const asList = (value: Json | undefined): Json[] => (Array.isArray(value) ? value : []);

/** Reasons why a record may not contribute to a résumé, evaluated on one snapshot. */
function recordVeto(record: Json, policy: Policy): string[] {
  const reasons: string[] = [];
  const rec = asObj(record);
  if (rec.confidentiality !== "public") reasons.push(`record confidentiality is ${JSON.stringify(rec.confidentiality ?? null)}, not "public"`);
  if ("cv_exclusion" in rec && rec.cv_exclusion !== false) reasons.push("record is excluded (cv_exclusion is not false)");
  if ("needs_verification" in rec && !(Array.isArray(rec.needs_verification) && rec.needs_verification.length === 0)) {
    reasons.push("record has open needs_verification items");
  }
  if (typeof rec.status !== "string" || !policy.allowedRecordStatuses.includes(rec.status)) {
    reasons.push(`record status ${JSON.stringify(rec.status ?? null)} is not in the export allowlist`);
  }
  if (typeof rec.maturity !== "string" || !policy.allowedMaturity.includes(rec.maturity)) {
    reasons.push(`record maturity ${JSON.stringify(rec.maturity ?? null)} is not in the export allowlist`);
  }
  return reasons;
}

function findClaim(record: Json, claimId: string): Obj | null {
  for (const section of CLAIM_SECTIONS) {
    for (const claim of asList(asObj(record)[section])) {
      if (isPlainObject(claim) && claim.claim_id === claimId) return claim;
    }
  }
  return null;
}

interface Verdict {
  approvalId: string;
  kind: "bullet" | "entry_label";
  recordId: string;
  entry: Obj;
  reasons: string[];
  bullet?: BulletApproval;
  label?: LabelApproval;
}

const guard = (reasons: string[], label: string, text: string) => {
  try {
    assertPrintableAscii(label, text);
  } catch (error) {
    if (error instanceof BridgeBlock) reasons.push(error.message);
    else throw error;
  }
};

function assessSnapshot(snapshot: Snapshot, policy: Policy, profile: ApprovedProfile, mapping: ApprovedMapping): Map<string, Verdict> {
  const verdicts = new Map<string, Verdict>();
  const registry = asObj(snapshot.registry);
  const retired = new Set(asList(asObj(snapshot.lock).retired_claim_ids).filter((id): id is string => typeof id === "string"));
  const all: ["bullet" | "entry_label", Obj][] = [
    ...asList(registry.bullets).map((entry): ["bullet", Obj] => ["bullet", asObj(entry)]),
    ...asList(registry.entry_labels).map((entry): ["entry_label", Obj] => ["entry_label", asObj(entry)]),
  ];
  for (const [kind, entry] of all) {
    const approvalId = entry.approval_id as string;
    const recordId = entry.record_id as string;
    const reasons: string[] = [];
    const verdict: Verdict = { approvalId, kind, recordId, entry, reasons };
    verdicts.set(approvalId, verdict);
    if (entry.status !== "approved") {
      reasons.push(`status is ${String(entry.status)}`);
      continue;
    }
    if (!policy.pilotRecords.includes(recordId)) reasons.push("record is outside the pilot");
    const record = snapshot.records.get(recordId);
    if (record === undefined) {
      reasons.push("record is missing");
      continue;
    }
    reasons.push(...recordVeto(record, policy));
    const evidence = asObj(entry.approval_evidence);
    if (evidence.recorded_by !== "user") reasons.push("approval was not recorded by the user");
    if (!isIsoDate(entry.approved_on) || (entry.approved_on as string) > policy.now) reasons.push("approved_on is invalid or in the future");

    if (kind === "bullet") {
      const text = entry.text as string;
      guard(reasons, `${approvalId} text`, text);
      const rec = asObj(record);
      const ownership = mapping.ownership.get(String(rec.ownership_boundary));
      if (!ownership) reasons.push(`no approved ownership mapping for ownership_boundary ${JSON.stringify(rec.ownership_boundary ?? null)}`);
      const claims: BulletApproval["sourceClaims"] = [];
      const levels: AtsEvidence[] = [];
      for (const ref of asList(entry.source_claims).map(asObj)) {
        const claimId = ref.claim_id as string;
        const claim = findClaim(record, claimId);
        if (!claim) {
          reasons.push(`source claim ${claimId} is not in the record`);
          continue;
        }
        if (retired.has(claimId)) reasons.push(`source claim ${claimId} is retired`);
        const confidence = String(claim.evidence_confidence);
        if (!policy.allowedEvidenceConfidence.includes(confidence)) reasons.push(`source claim ${claimId} evidence_confidence ${confidence} is not exportable`);
        const level = mapping.evidenceLevel.get(confidence);
        if (!level) reasons.push(`no approved evidence-level mapping for ${confidence}`);
        else levels.push(level);
        claims.push({ claimId, statementSha256: ref.statement_sha256 as string, evidenceConfidence: confidence });
      }
      const skills = profile.bulletSkills.get(approvalId);
      if (!skills) reasons.push("no approved skills entry (bullet_skills) for this bullet");
      if (reasons.length === 0 && ownership) {
        const weakest = EVIDENCE_STRENGTH.slice().reverse().find((candidate) => levels.includes(candidate));
        verdict.bullet = {
          approvalId,
          recordId,
          text,
          textSha256: entry.text_sha256 as string,
          authorship: entry.authorship as string,
          approvedOn: entry.approved_on as string,
          evidenceRef: String(evidence.reference),
          sourceClaims: claims,
          sourceFields: asList(entry.source_fields).map(asObj).map((ref) => ({ path: ref.path as string, valueSha256: ref.value_sha256 as string })),
          ownership,
          evidenceLevel: weakest as AtsEvidence,
          skills: skills ?? [],
        };
      }
    } else {
      const dates = asObj(entry.dates) as { start?: string; end?: string | null };
      for (const field of ["title", "organization", "location"] as const) {
        if (typeof entry[field] === "string") guard(reasons, `${approvalId} ${field}`, entry[field] as string);
      }
      if (entry.section !== "projects") reasons.push("only the projects section is supported in the pilot");
      if (!policy.allowedDateBases.includes(String(entry.date_basis))) reasons.push(`date_basis ${String(entry.date_basis)} cannot be rendered as a plain date range`);
      const asOf = entry.as_of as string;
      if (!isIsoDate(asOf) || asOf > policy.now) reasons.push("as_of is invalid or in the future");
      if (typeof dates.start === "string" && typeof dates.end === "string" && dates.end < dates.start) reasons.push("date range ends before it starts");
      if (dates.end === null) {
        const status = String(asObj(record).status);
        if (!status.startsWith("ongoing-")) reasons.push("end date is null (Present) but the record is not ongoing");
        if (isIsoDate(asOf) && daysBetween(asOf, policy.now) > policy.maxAsOfAgeDays) reasons.push(`as_of is older than ${policy.maxAsOfAgeDays} days; "Present" is not renewed`);
      }
      if (reasons.length === 0) {
        verdict.label = {
          approvalId,
          recordId,
          title: entry.title as string,
          organization: entry.organization as string,
          ...(typeof entry.location === "string" ? { location: entry.location } : {}),
          dates: { start: dates.start as string, end: (dates.end ?? null) as string | null },
          dateBasis: entry.date_basis as string,
          asOf,
          approvedOn: entry.approved_on as string,
          sourceFields: asList(entry.source_fields).map(asObj).map((ref) => ({ path: ref.path as string, valueSha256: ref.value_sha256 as string })),
        };
      }
    }
  }
  return verdicts;
}

function lifecycleFree(entry: Obj): string {
  const copy: Obj = {};
  for (const key of Object.keys(entry)) {
    if (!["status", "approved_on", "approval_evidence", "revoked_on", "revocation_reason", "note"].includes(key)) copy[key] = entry[key];
  }
  return pythonCompatibleJson(copy);
}

function historical<T>(repo: SourceRepo, tip: string, path: string, pick: (label: string, value: Json) => T): T[] {
  const out: T[] = [];
  for (const sha of commitsTouching(repo, tip, path)) {
    const text = readBlob(repo, sha, path);
    if (text === null) continue;
    out.push(pick(sha.slice(0, 12), parseStrictYaml(text, `${path}@${sha.slice(0, 12)}`)));
  }
  return out;
}

export function assessSource(args: {
  repo: SourceRepo;
  pinnedSha: string;
  liveSha: string;
  policy: Policy;
  profile: ApprovedProfile;
  mapping: ApprovedMapping;
}): Assessment {
  const { repo, pinnedSha, liveSha, policy, profile, mapping } = args;
  if (!isAncestor(repo, pinnedSha, liveSha)) {
    throw new BridgeBlock("LIVE_NOT_DESCENDANT", "The live branch tip does not descend from the pinned revision; refusing to compare unrelated histories.");
  }
  const pinned = loadSnapshot(repo, pinnedSha, policy.pilotRecords);
  const live = pinnedSha === liveSha ? pinned : loadSnapshot(repo, liveSha, policy.pilotRecords);
  for (const [label, snapshot] of [["pinned", pinned], ["live", live]] as const) {
    const problems = snapshotProblems(snapshot, policy.pilotRecords);
    if (problems.length > 0) {
      throw new BridgeBlock("SOURCE_INVALID", `Source at the ${label} revision is not internally consistent: ${problems[0]}${problems.length > 1 ? ` (+${problems.length - 1} more)` : ""}`, label);
    }
  }
  const lockHistory = historical(repo, liveSha, PATHS.lock, (label, lock) => ({ label, lock }));
  const lockIssues = lockHistoryProblems(live.lock, lockHistory);
  if (lockIssues.length > 0) throw new BridgeBlock("LOCK_HISTORY", `Identity lock history violation: ${lockIssues[0]}`);
  const registryHistory = historical(repo, liveSha, PATHS.registry, (label, registry) => ({ label, registry }));
  const registryIssues = registryHistoryProblems(live.registry, registryHistory);
  if (registryIssues.length > 0) throw new BridgeBlock("REGISTRY_HISTORY", `Approval registry history violation: ${registryIssues[0]}`);

  const atPinned = assessSnapshot(pinned, policy, profile, mapping);
  const atLive = assessSnapshot(live, policy, profile, mapping);
  const rejected: Rejection[] = [];
  const good = new Map<string, { bullet?: BulletApproval; label?: LabelApproval; recordId: string }>();
  for (const [approvalId, verdict] of atPinned) {
    const other = atLive.get(approvalId);
    const reasons = [...verdict.reasons.map((reason) => `pinned: ${reason}`)];
    if (!other) reasons.push("live: approval no longer exists");
    else {
      reasons.push(...other.reasons.map((reason) => `live: ${reason}`));
      if (lifecycleFree(verdict.entry) !== lifecycleFree(other.entry)) reasons.push("live: approval content differs from the pinned approval");
    }
    if (reasons.length > 0) rejected.push({ approvalId, recordId: verdict.recordId, reasons });
    else good.set(approvalId, { bullet: verdict.bullet, label: verdict.label, recordId: verdict.recordId });
  }
  for (const [approvalId, verdict] of atLive) {
    if (!atPinned.has(approvalId) && verdict.entry.status === "approved") {
      rejected.push({ approvalId, recordId: verdict.recordId, reasons: ["approval exists only after the pinned revision; re-pin to use it"] });
    }
  }

  const byRecord = new Map<string, { labels: LabelApproval[]; bullets: BulletApproval[] }>();
  for (const [, item] of [...good].sort(([a], [b]) => (a < b ? -1 : 1))) {
    const bucket = byRecord.get(item.recordId) ?? { labels: [], bullets: [] };
    if (item.label) bucket.labels.push(item.label);
    if (item.bullet) bucket.bullets.push(item.bullet);
    byRecord.set(item.recordId, bucket);
  }
  const eligible: EligibleEntry[] = [];
  const seenText = new Set<string>();
  for (const recordId of [...byRecord.keys()].sort()) {
    const bucket = byRecord.get(recordId)!;
    const reject = (approvalId: string, reason: string) => rejected.push({ approvalId, recordId, reasons: [reason] });
    if (bucket.labels.length !== 1) {
      for (const item of [...bucket.labels, ...bucket.bullets]) reject(item.approvalId, `record has ${bucket.labels.length} eligible entry labels; exactly one is required`);
      continue;
    }
    const bullets: BulletApproval[] = [];
    for (const bullet of bucket.bullets) {
      if (seenText.has(bullet.text)) reject(bullet.approvalId, "duplicate approved text");
      else {
        seenText.add(bullet.text);
        bullets.push(bullet);
      }
    }
    if (bullets.length === 0) {
      reject(bucket.labels[0].approvalId, "record has no eligible bullets");
      continue;
    }
    eligible.push({ recordId, label: bucket.labels[0], bullets });
  }
  const eligibleIds = new Set(eligible.flatMap((entry) => [entry.label.approvalId, ...entry.bullets.map((bullet) => bullet.approvalId)]));
  // Approvals that were individually fine but whose record could not be exported are reported as rejected.
  for (const [approvalId, item] of good) {
    if (!eligibleIds.has(approvalId) && !rejected.some((entry) => entry.approvalId === approvalId)) {
      rejected.push({ approvalId, recordId: item.recordId, reasons: ["not exported"] });
    }
  }

  // Name-leak guard: records that must not surface, taken from the live tip.
  const exportedRecords = new Set(eligible.map((entry) => entry.recordId));
  const forbiddenTerms: Assessment["forbiddenTerms"] = [];
  for (const [recordId, record] of live.records) {
    if (exportedRecords.has(recordId)) continue;
    const rec = asObj(record);
    const restricted = rec.cv_exclusion === true || rec.confidentiality !== "public" || policy.pilotRecords.includes(recordId);
    if (!restricted) continue;
    const names = [rec.canonical_name, ...asList(rec.aliases)].filter((name): name is string => typeof name === "string" && name.trim().length >= 4);
    for (const name of names) forbiddenTerms.push({ term: name.trim(), origin: recordId });
  }

  const digest = sha256Text(
    pythonCompatibleJson({
      pinned: pinnedSha,
      eligible: eligible.map((entry) => ({
        label: { id: entry.label.approvalId, title: entry.label.title, org: entry.label.organization, dates: entry.label.dates },
        bullets: entry.bullets.map((bullet) => ({ id: bullet.approvalId, text_sha256: bullet.textSha256, claims: bullet.sourceClaims.map((claim) => [claim.claimId, claim.statementSha256]) })),
      })) as unknown as Json,
    }),
  );
  return { pinnedSha, liveSha, eligible, rejected: rejected.sort((a, b) => (a.approvalId < b.approvalId ? -1 : 1)), forbiddenTerms, digest };
}
