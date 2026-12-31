import { execFileSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { stringify } from "yaml";
import { fieldSha256, fieldValue, sha256Text } from "../../src/bridge/fingerprint";

/**
 * Entirely synthetic stand-in for an evidence repository. Every name, claim and date here is
 * invented for tests; nothing derives from the real evidence repository and
 * nothing here is a personal approval.
 */
const here = path.dirname(fileURLToPath(import.meta.url));
export const NOW = "2026-02-01";

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- synthetic fixture objects are intentionally loose
type Obj = { [key: string]: any };

export interface World {
  records: { [id: string]: Obj };
  registry: { registry_version: 1; bullets: Obj[]; entry_labels: Obj[] };
  lock: { lock_version: 1; claims: Obj[]; retired_claim_ids: string[] };
}

const TEXTS = {
  a1: "Built a Python sandboxing layer that isolates untrusted jobs and records every system call",
  a2: "Wrote 140 software testing cases covering the sandboxing policy engine and its failure paths",
  a3: "Implemented a Python resource limiter that stops runaway sandboxing jobs without losing partial output",
  g1: "Designed Python data pipelines that turn raw sensor logs into versioned tables",
  g2: "Validated the data pipelines against hand-labelled samples with software testing and fixed three parsing defects",
};

function record(id: string, name: string, over: Obj): Obj {
  return {
    record_id: id,
    canonical_name: name,
    aliases: [],
    organization: "Fictional Labs",
    category: "project",
    dates: { start: "2025-01", end: "ongoing" },
    status: "ongoing-safe-to-mention",
    maturity: "implemented",
    ownership_boundary: "built",
    impact: { externally_demonstrated: false },
    confidentiality: "public",
    needs_verification: [],
    last_updated: "2026-01-15",
    personal_contributions: [],
    ...over,
  };
}

export function baseWorld(): World {
  const records: World["records"] = {
    "PROJ-alpha": record("PROJ-alpha", "Alpha Sandbox", {
      personal_contributions: [
        { claim_id: "PROJ-alpha/c001", statement: "Built the sandbox core.", evidence_confidence: "commit-proven" },
        { claim_id: "PROJ-alpha/c002", statement: "Wrote the regression suite.", evidence_confidence: "test-proven" },
        { claim_id: "PROJ-alpha/c003", statement: "Implemented the resource limiter.", evidence_confidence: "firsthand" },
      ],
    }),
    "PROJ-beta": record("PROJ-beta", "Beta Pipeline", {
      dates: { start: "2024-06", end: "2025-09" },
      status: "completed-validated-result",
      maturity: "tested",
      ownership_boundary: "directed",
      personal_contributions: [{ claim_id: "PROJ-beta/c001", statement: "Designed the pipeline.", evidence_confidence: "commit-proven" }],
      validation: [{ claim_id: "PROJ-beta/c002", statement: "Validated against labelled samples.", evidence_confidence: "test-proven" }],
    }),
    "PROJ-hidden": record("PROJ-hidden", "Zephyrion Vault", {
      aliases: ["ZV Engine"],
      confidentiality: "private",
      cv_exclusion: true,
      personal_contributions: [{ claim_id: "PROJ-hidden/c001", statement: "Built the vault.", evidence_confidence: "commit-proven" }],
    }),
  };
  const world: World = {
    records,
    registry: { registry_version: 1, bullets: [], entry_labels: [] },
    lock: { lock_version: 1, claims: [], retired_claim_ids: [] },
  };
  relock(world);
  const evidence = (ref: string) => ({ kind: "user-message", reference: ref, recorded_by: "user" });
  world.registry.entry_labels.push(
    label(world, "APR-0001", "PROJ-alpha", { title: "Alpha Sandbox", organization: "Fictional Labs", location: "Remoteville, ZZ", dates: { start: "2025-01", end: null }, date_basis: "engagement-period", as_of: "2026-01-20" }, evidence("synthetic thread 2026-01-20")),
    label(world, "APR-0005", "PROJ-beta", { title: "Beta Pipeline", organization: "Fictional Labs", dates: { start: "2024-06", end: "2025-09" }, date_basis: "engagement-period", as_of: "2026-01-20" }, evidence("synthetic thread 2026-01-20")),
  );
  world.registry.bullets.push(
    bullet(world, "APR-0002", "PROJ-alpha", TEXTS.a1, ["PROJ-alpha/c001"], evidence("synthetic thread 2026-01-21")),
    bullet(world, "APR-0003", "PROJ-alpha", TEXTS.a2, ["PROJ-alpha/c002"], evidence("synthetic thread 2026-01-21")),
    bullet(world, "APR-0004", "PROJ-alpha", TEXTS.a3, ["PROJ-alpha/c003"], evidence("synthetic thread 2026-01-21")),
    bullet(world, "APR-0006", "PROJ-beta", TEXTS.g1, ["PROJ-beta/c001"], evidence("synthetic thread 2026-01-21")),
    bullet(world, "APR-0007", "PROJ-beta", TEXTS.g2, ["PROJ-beta/c002"], evidence("synthetic thread 2026-01-21")),
  );
  return world;
}

const SECTIONS = ["personal_contributions", "validation", "results"];

function fieldRefs(rec: Obj, paths: string[]) {
  return paths.map((p) => ({ path: p, value_sha256: fieldSha256(fieldValue(rec, p)) }));
}

export function label(world: World, id: string, recordId: string, fields: Obj, evidence: Obj): Obj {
  const rec = world.records[recordId];
  return {
    approval_id: id,
    record_id: recordId,
    section: "projects",
    ...fields,
    source_fields: fieldRefs(rec, ["category", "organization", "dates"]),
    approved_on: "2026-01-21",
    approval_evidence: evidence,
    status: "approved",
  };
}

export function bullet(world: World, id: string, recordId: string, text: string, claimIds: string[], evidence: Obj): Obj {
  const rec = world.records[recordId];
  const claims = SECTIONS.flatMap((s) => (rec[s] ?? []) as Obj[]);
  return {
    approval_id: id,
    record_id: recordId,
    kind: "project_bullet",
    text,
    text_sha256: sha256Text(text),
    source_claims: claimIds.map((c) => ({ claim_id: c, statement_sha256: sha256Text(claims.find((x) => x.claim_id === c)!.statement) })),
    source_fields: fieldRefs(rec, ["ownership_boundary", "status", "maturity", "impact.externally_demonstrated"]),
    authorship: "user-written",
    approved_on: "2026-01-21",
    approval_evidence: evidence,
    status: "approved",
  };
}

/** Recompute the identity lock from the current records (does not touch approvals, so edits become stale). */
export function relock(world: World): void {
  const claims: Obj[] = [];
  for (const id of Object.keys(world.records).sort()) {
    for (const section of SECTIONS) {
      for (const claim of (world.records[id][section] ?? []) as Obj[]) {
        claims.push({ claim_id: claim.claim_id, record_id: id, section, statement_sha256: sha256Text(claim.statement) });
      }
    }
  }
  world.lock.claims = claims;
}

export const PROFILE_YAML = `inputs_version: 1
approval: { status: synthetic-test, approved_on: "2026-01-25", reference: "synthetic fixture" }
profile:
  name: "Pat Example"
  location: "Remoteville, ZZ"
  email: "pat@example.com"
  links:
    - { label: "Code", url: "https://example.com/pat" }
skills:
  - { id: python, canonical: "Python", category: "Languages" }
  - { id: testing, canonical: "Software Testing", aliases: ["regression testing"], category: "Practices" }
  - { id: sandboxing, canonical: "Sandboxing", category: "Systems" }
  - { id: pipelines, canonical: "Data Pipelines", category: "Data" }
bullet_skills:
  APR-0002: [python, sandboxing]
  APR-0003: [testing, python]
  APR-0004: [python, sandboxing]
  APR-0006: [pipelines, python]
  APR-0007: [pipelines, testing]
`;

export const MAPPING_YAML = `mapping_version: 1
approval: { status: synthetic-test, approved_on: "2026-01-25", reference: "synthetic fixture" }
ownership: { built: designed, directed: contributed }
evidence_level: { commit-proven: direct, test-proven: direct, firsthand: supported_inference }
`;

export const JD_TEXT = `Software Engineer, Systems

Responsibilities
- Build sandboxing and isolation tooling in Python
- Maintain data pipelines

Requirements
- Python
- Software testing
- Sandboxing
- Data pipelines
`;

export class Fixture {
  readonly repo: string;
  readonly inputs: string;
  readonly out: string;
  constructor() {
    const base = realpathSync(mkdtempSync(path.join(os.tmpdir(), "bridge-fixture-")));
    this.repo = path.join(base, "evidence");
    this.inputs = path.join(base, "inputs");
    this.out = path.join(base, "out");
    for (const dir of [this.repo, this.inputs, this.out]) mkdirSync(dir, { recursive: true });
    this.git(["init", "-q", "-b", "main"]);
    mkdirSync(path.join(this.repo, "schema"), { recursive: true });
    for (const name of ["experience-record", "resume-approval"]) {
      copyFileSync(path.join(here, "fixtures", "source-schemas", `${name}.schema.yaml`), path.join(this.repo, "schema", `${name}.schema.yaml`));
    }
    writeFileSync(path.join(this.inputs, "profile.yaml"), PROFILE_YAML);
    writeFileSync(path.join(this.inputs, "mapping.yaml"), MAPPING_YAML);
    writeFileSync(path.join(this.inputs, "jd.txt"), JD_TEXT);
  }
  git(args: string[]): string {
    return execFileSync("git", ["-C", this.repo, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.com", "-c", "commit.gpgsign=false", ...args], {
      env: { NODE_ENV: "test", PATH: process.env.PATH ?? "", HOME: this.inputs, GIT_CONFIG_NOSYSTEM: "1", GIT_AUTHOR_DATE: "2026-01-25T00:00:00Z", GIT_COMMITTER_DATE: "2026-01-25T00:00:00Z" },
      encoding: "utf8",
    }).trim();
  }
  commit(world: World, message = "fixture"): string {
    const opts = { defaultStringType: "QUOTE_DOUBLE", defaultKeyType: "PLAIN", lineWidth: 0 } as const;
    mkdirSync(path.join(this.repo, "records"), { recursive: true });
    mkdirSync(path.join(this.repo, "identity"), { recursive: true });
    mkdirSync(path.join(this.repo, "approvals"), { recursive: true });
    for (const [id, rec] of Object.entries(world.records)) writeFileSync(path.join(this.repo, "records", `${id}.yaml`), stringify(rec, opts));
    writeFileSync(path.join(this.repo, "identity", "claim-ids.yaml"), stringify(world.lock, opts));
    writeFileSync(path.join(this.repo, "approvals", "resume-approvals.yaml"), stringify(world.registry, opts));
    this.git(["add", "-A"]);
    this.git(["commit", "-q", "--allow-empty", "-m", message]);
    return this.git(["rev-parse", "HEAD"]);
  }
  args(extra: Partial<Record<string, string>> = {}, pinned?: string) {
    return {
      sourceRepo: this.repo,
      pinnedRev: pinned ?? this.git(["rev-parse", "HEAD"]),
      liveRef: "refs/heads/main",
      profileFile: path.join(this.inputs, "profile.yaml"),
      mappingFile: path.join(this.inputs, "mapping.yaml"),
      jdFile: path.join(this.inputs, "jd.txt"),
      quarantineDir: path.join(this.out, extra.q ?? "quarantine"),
      releaseDir: path.join(this.out, extra.r ?? "release"),
      synthetic: true,
      now: NOW,
      pilotRecords: ["PROJ-alpha", "PROJ-beta"],
      minBullets: 4,
      minEntries: 1,
      maxAsOfAgeDays: 90,
      python: process.env.BRIDGE_PYTHON ?? "python3",
    };
  }
}

/** Re-pin every approval to the current records, as the user's tooling would after a deliberate re-approval. */
export function repin(world: World): void {
  relock(world);
  for (const entry of [...world.registry.bullets, ...world.registry.entry_labels]) {
    const rec = world.records[entry.record_id];
    const paths = entry.source_fields.map((f: Obj) => f.path as string);
    entry.source_fields = fieldRefs(rec, paths);
    if (entry.source_claims) {
      const claims = SECTIONS.flatMap((s) => (rec[s] ?? []) as Obj[]);
      for (const ref of entry.source_claims) ref.statement_sha256 = sha256Text(claims.find((c) => c.claim_id === ref.claim_id)!.statement);
    }
  }
}
