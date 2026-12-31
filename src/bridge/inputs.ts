import { readFileSync } from "node:fs";
import { BridgeBlock, type Json } from "./errors";
import { isPlainObject } from "./fingerprint";
import { validateAgainstSchema } from "./jsonschema-lite";
import { parseStrictYaml } from "./strict-yaml";
import { assertPrintableAscii, isIsoDate } from "./text";

/**
 * User-supplied approved inputs that the evidence repository does not own: the résumé
 * profile, the skills allowlist, per-bullet skills, and the explicit mapping
 * from the evidence repository's vocabularies to ATS vocabularies.
 *
 * Both files carry an approval block. `user-approved` is the only status
 * accepted for a real run. `synthetic-test` marks fixtures and is accepted
 * only when the caller passes --synthetic, which also marks every output as
 * synthetic. Nothing here is inferred from repositories or job descriptions.
 */
export type InputStatus = "user-approved" | "synthetic-test";

const EXACT: Json = { type: "string", minLength: 1, pattern: "^\\S(?:[^\\n\\r]*\\S)?$" };
const APPROVAL: Json = {
  type: "object",
  additionalProperties: false,
  required: ["status", "approved_on", "reference"],
  properties: {
    status: { enum: ["user-approved", "synthetic-test"] },
    approved_on: { type: "string", pattern: "^[0-9]{4}-[0-9]{2}-[0-9]{2}$" },
    reference: EXACT,
  },
};

const PROFILE_SCHEMA: Json = {
  type: "object",
  additionalProperties: false,
  required: ["inputs_version", "approval", "profile", "skills", "bullet_skills"],
  properties: {
    inputs_version: { enum: [1] },
    approval: APPROVAL,
    profile: {
      type: "object",
      additionalProperties: false,
      required: ["name", "location", "email", "links"],
      properties: {
        name: EXACT,
        location: EXACT,
        email: { type: "string", pattern: "^[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\\.[A-Za-z]{2,}$" },
        phone: EXACT,
        links: {
          type: "array",
          items: {
            type: "object",
            additionalProperties: false,
            required: ["label", "url"],
            properties: { label: EXACT, url: { type: "string", pattern: "^https://[A-Za-z0-9./_~%?&=#:+-]+$" } },
          },
        },
      },
    },
    skills: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["id", "canonical", "category"],
        properties: {
          id: { type: "string", pattern: "^[a-z0-9][a-z0-9-]*$" },
          canonical: EXACT,
          aliases: { type: "array", items: EXACT },
          category: EXACT,
          exact_only: { type: "boolean" },
          ambiguous_aliases: { type: "array", items: EXACT },
        },
      },
    },
    bullet_skills: { type: "object" },
  },
};

const MAPPING_SCHEMA: Json = {
  type: "object",
  additionalProperties: false,
  required: ["mapping_version", "approval", "ownership", "evidence_level"],
  properties: {
    mapping_version: { enum: [1] },
    approval: APPROVAL,
    ownership: { type: "object" },
    evidence_level: { type: "object" },
  },
};

/** ATS vocabularies the mapping may target. `planned` is never a legal target. */
export const ATS_OWNERSHIP = ["led", "designed", "integrated", "contributed", "evaluated", "researched", "completed"] as const;
export const ATS_EVIDENCE = ["direct", "supported_inference", "context_only"] as const;
export type AtsOwnership = (typeof ATS_OWNERSHIP)[number];
export type AtsEvidence = (typeof ATS_EVIDENCE)[number];
/** Strongest first; used to take the weakest level across a bullet's source claims. */
export const EVIDENCE_STRENGTH: readonly AtsEvidence[] = ["direct", "supported_inference", "context_only"];

export interface ApprovedProfile {
  status: InputStatus;
  approvedOn: string;
  reference: string;
  profile: { name: string; location: string; email: string; phone?: string; links: { label: string; url: string }[] };
  skills: { id: string; canonical: string; aliases: string[]; category: string; exact_only: boolean; ambiguous_aliases: string[] }[];
  bulletSkills: Map<string, string[]>;
}

export interface ApprovedMapping {
  status: InputStatus;
  approvedOn: string;
  reference: string;
  ownership: Map<string, AtsOwnership>;
  evidenceLevel: Map<string, AtsEvidence>;
}

function load(path: string, label: string, schema: Json): { [key: string]: Json } {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch {
    throw new BridgeBlock("INPUT_MISSING", `${label} file could not be read.`, label);
  }
  const value = parseStrictYaml(text, label);
  const issues = validateAgainstSchema(schema, value);
  if (issues.length > 0) throw new BridgeBlock("INPUT_INVALID", `${label}: ${issues[0].path} ${issues[0].message}`, label);
  return value as { [key: string]: Json };
}

function checkApproval(label: string, approval: { [key: string]: Json }, synthetic: boolean, now: string): InputStatus {
  const status = approval.status as InputStatus;
  if (status === "synthetic-test" && !synthetic) {
    throw new BridgeBlock("INPUT_SYNTHETIC", `${label} is marked synthetic-test; refusing to use it without --synthetic.`, label);
  }
  if (status === "user-approved" && synthetic) {
    throw new BridgeBlock("INPUT_REAL_IN_SYNTHETIC", `${label} is user-approved; a --synthetic run must not consume real approvals.`, label);
  }
  if (!isIsoDate(approval.approved_on) || (approval.approved_on as string) > now) {
    throw new BridgeBlock("INPUT_DATE", `${label} approved_on must be a valid date that is not in the future.`, label);
  }
  assertPrintableAscii(`${label} approval reference`, approval.reference as string);
  return status;
}

export function loadApprovedProfile(path: string, synthetic: boolean, now: string): ApprovedProfile {
  const root = load(path, "approved profile", PROFILE_SCHEMA);
  const status = checkApproval("approved profile", root.approval as { [key: string]: Json }, synthetic, now);
  const profile = root.profile as { [key: string]: Json };
  for (const key of ["name", "location", "email", "phone"]) {
    if (typeof profile[key] === "string") assertPrintableAscii(`profile.${key}`, profile[key] as string);
  }
  const links = (profile.links as { [key: string]: Json }[]).map((link) => {
    assertPrintableAscii("profile link label", link.label as string);
    return { label: link.label as string, url: link.url as string };
  });
  const seen = new Set<string>();
  const skills = (root.skills as { [key: string]: Json }[]).map((skill) => {
    const id = skill.id as string;
    if (seen.has(id)) throw new BridgeBlock("INPUT_INVALID", `Duplicate skill id ${id}.`, "skills");
    seen.add(id);
    const aliases = ((skill.aliases as string[] | undefined) ?? []).slice();
    const ambiguous = ((skill.ambiguous_aliases as string[] | undefined) ?? []).slice();
    for (const text of [skill.canonical as string, skill.category as string, ...aliases, ...ambiguous]) assertPrintableAscii(`skill ${id}`, text);
    return { id, canonical: skill.canonical as string, aliases, category: skill.category as string, exact_only: skill.exact_only === true, ambiguous_aliases: ambiguous };
  });
  const bulletSkills = new Map<string, string[]>();
  const rawBulletSkills = root.bullet_skills as { [key: string]: Json };
  for (const [approvalId, ids] of Object.entries(rawBulletSkills)) {
    if (!/^APR-[0-9]{4}$/.test(approvalId) || !Array.isArray(ids) || ids.some((id) => typeof id !== "string" || !seen.has(id))) {
      throw new BridgeBlock("INPUT_INVALID", `bullet_skills.${approvalId} must list ids from the approved skills allowlist.`, "bullet_skills");
    }
    bulletSkills.set(approvalId, [...(ids as string[])]);
  }
  return {
    status,
    approvedOn: (root.approval as { [key: string]: Json }).approved_on as string,
    reference: (root.approval as { [key: string]: Json }).reference as string,
    profile: {
      name: profile.name as string,
      location: profile.location as string,
      email: profile.email as string,
      ...(typeof profile.phone === "string" ? { phone: profile.phone } : {}),
      links,
    },
    skills,
    bulletSkills,
  };
}

export function loadApprovedMapping(path: string, synthetic: boolean, now: string): ApprovedMapping {
  const root = load(path, "approved mapping", MAPPING_SCHEMA);
  const status = checkApproval("approved mapping", root.approval as { [key: string]: Json }, synthetic, now);
  const ownership = new Map<string, AtsOwnership>();
  for (const [key, value] of Object.entries(root.ownership as { [key: string]: Json })) {
    if (typeof value !== "string" || !(ATS_OWNERSHIP as readonly string[]).includes(value)) {
      throw new BridgeBlock("INPUT_INVALID", `Mapping ownership.${key} must be one of ${ATS_OWNERSHIP.join(", ")} ('planned' is never allowed).`, "mapping");
    }
    ownership.set(key, value as AtsOwnership);
  }
  const evidenceLevel = new Map<string, AtsEvidence>();
  for (const [key, value] of Object.entries(root.evidence_level as { [key: string]: Json })) {
    if (typeof value !== "string" || !(ATS_EVIDENCE as readonly string[]).includes(value)) {
      throw new BridgeBlock("INPUT_INVALID", `Mapping evidence_level.${key} must be one of ${ATS_EVIDENCE.join(", ")} ('planned' is never allowed).`, "mapping");
    }
    evidenceLevel.set(key, value as AtsEvidence);
  }
  const approval = root.approval as { [key: string]: Json };
  return { status, approvedOn: approval.approved_on as string, reference: approval.reference as string, ownership, evidenceLevel };
}

export { isPlainObject };
