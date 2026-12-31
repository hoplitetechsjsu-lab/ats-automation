import { stringify } from "yaml";
import { loadLibrary } from "../compiler/library";
import type { Library } from "../compiler/types";
import { BridgeBlock } from "./errors";
import type { Assessment } from "./eligibility";
import type { ApprovedProfile } from "./inputs";
import { sha256Text } from "./fingerprint";

/**
 * The only place that turns approved, eligible evidence approvals into an
 * ATS Library. Text is copied verbatim from the user's approved wording; no
 * field is generated, merged, shortened or paraphrased.
 *
 *   human_authored: true  because the approval's authorship is user-written or
 *                         user-rewritten, status is approved and the approval
 *                         was recorded by the user (all enforced upstream).
 *   ownership / evidence_level come only from the user-approved mapping file.
 *   source is an opaque `approval:<id>` reference (no record, path or SHA).
 */
export interface ExpectedSpec {
  profile: ApprovedProfile["profile"];
  skills: { id: string; canonical: string }[];
  entries: {
    entryId: string;
    recordId: string;
    labelApprovalId: string;
    title: string;
    organization: string;
    location?: string;
    dates: { start: string; end: string | null };
  }[];
  bullets: { approvalId: string; entryId: string; text: string; skills: string[] }[];
  forbiddenTerms: { term: string; origin: string }[];
}

export interface LedgerRow {
  approval_id: string;
  entry_id: string;
  record_id: string;
  text_sha256: string;
  authorship: string;
  approved_on: string;
  approval_evidence_reference: string;
  source_claims: { claim_id: string; statement_sha256: string; evidence_confidence: string }[];
  source_fields: { path: string; value_sha256: string }[];
  ats_ownership: string;
  ats_evidence_level: string;
  pinned_rev: string;
  live_rev: string;
}

export interface ExportResult {
  library: Library;
  libraryYaml: string;
  spec: ExpectedSpec;
  ledger: LedgerRow[];
}

export function entryIdFor(recordId: string): string {
  return `entry-${recordId.toLowerCase()}`;
}

export function exportLibrary(assessment: Assessment, profile: ApprovedProfile): ExportResult {
  if (assessment.eligible.length === 0) {
    throw new BridgeBlock("NOTHING_ELIGIBLE", "No approval is eligible for export; nothing can be rendered.");
  }
  const usedSkillIds = new Set<string>();
  const entries = assessment.eligible.map((entry) => ({
    id: entryIdFor(entry.recordId),
    kind: "project",
    organization: entry.label.organization,
    title: entry.label.title,
    ...(entry.label.location ? { location: entry.label.location } : {}),
    dates: { start: entry.label.dates.start, end: entry.label.dates.end },
  }));
  const claims = assessment.eligible.flatMap((entry) =>
    entry.bullets.map((bullet) => {
      bullet.skills.forEach((id) => usedSkillIds.add(id));
      return {
        id: bullet.approvalId,
        parent_id: entryIdFor(entry.recordId),
        kind: "project_bullet",
        text: bullet.text,
        human_authored: true,
        ownership: bullet.ownership,
        source: `approval:${bullet.approvalId}`,
        dates: { start: entry.label.dates.start, end: entry.label.dates.end },
        skills: bullet.skills,
        aliases_approved: [],
        metrics: [],
        evidence_level: bullet.evidenceLevel,
        visibility: "public",
        line_cost_estimate: Math.max(1, Math.ceil(bullet.text.length / 100)),
        approved_variants: [],
      };
    }),
  );
  const skills = profile.skills.map((skill) => ({
    id: skill.id,
    canonical: skill.canonical,
    aliases: skill.aliases,
    category: skill.category,
    exact_only: skill.exact_only,
    ambiguous_aliases: skill.ambiguous_aliases,
  }));
  const raw = {
    profile: {
      name: profile.profile.name,
      location: profile.profile.location,
      email: profile.profile.email,
      ...(profile.profile.phone ? { phone: profile.profile.phone } : {}),
      links: profile.profile.links,
    },
    skills,
    entries,
    claims,
  };
  const libraryYaml = stringify(raw, { lineWidth: 0 });
  const library = loadLibrary(libraryYaml); // the compiler's own validation of the shape
  for (const claim of library.claims) {
    const source = assessment.eligible.flatMap((entry) => entry.bullets).find((bullet) => bullet.approvalId === claim.id);
    if (!source || claim.text !== source.text) {
      throw new BridgeBlock("EXPORT_TEXT_MISMATCH", `Exported text for ${claim.id} differs from the approved text.`, claim.id);
    }
  }
  const spec: ExpectedSpec = {
    profile: profile.profile,
    skills: profile.skills.map((skill) => ({ id: skill.id, canonical: skill.canonical })),
    entries: assessment.eligible.map((entry) => ({
      entryId: entryIdFor(entry.recordId),
      recordId: entry.recordId,
      labelApprovalId: entry.label.approvalId,
      title: entry.label.title,
      organization: entry.label.organization,
      ...(entry.label.location ? { location: entry.label.location } : {}),
      dates: entry.label.dates,
    })),
    bullets: assessment.eligible.flatMap((entry) =>
      entry.bullets.map((bullet) => ({ approvalId: bullet.approvalId, entryId: entryIdFor(entry.recordId), text: bullet.text, skills: bullet.skills })),
    ),
    forbiddenTerms: assessment.forbiddenTerms,
  };
  const ledger: LedgerRow[] = assessment.eligible.flatMap((entry) =>
    entry.bullets.map((bullet) => ({
      approval_id: bullet.approvalId,
      entry_id: entryIdFor(entry.recordId),
      record_id: entry.recordId,
      text_sha256: sha256Text(bullet.text),
      authorship: bullet.authorship,
      approved_on: bullet.approvedOn,
      approval_evidence_reference: bullet.evidenceRef,
      source_claims: bullet.sourceClaims.map((claim) => ({ claim_id: claim.claimId, statement_sha256: claim.statementSha256, evidence_confidence: claim.evidenceConfidence })),
      source_fields: bullet.sourceFields.map((field) => ({ path: field.path, value_sha256: field.valueSha256 })),
      ats_ownership: bullet.ownership,
      ats_evidence_level: bullet.evidenceLevel,
      pinned_rev: assessment.pinnedSha,
      live_rev: assessment.liveSha,
    })),
  );
  return { library, libraryYaml, spec, ledger };
}
