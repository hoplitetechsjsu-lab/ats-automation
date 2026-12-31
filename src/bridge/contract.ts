import type { Json } from "./errors";

/**
 * Machine-readable CLI contract for an external orchestrator.
 * `bridge contract` prints this object. Behaviour is stable within
 * contract_version "1": options may be added, never repurposed.
 */
export const RESULT_SCHEMA: Json = {
  $schema: "http://json-schema.org/draft-07/schema#",
  title: "BridgeResult",
  type: "object",
  additionalProperties: false,
  required: ["contract_version", "command", "status", "exit_code", "synthetic", "release_state", "blocks", "checks", "source", "eligibility", "artifacts", "tools"],
  properties: {
    contract_version: { const: "1" },
    command: { enum: ["run", "validate", "verify"] },
    status: { enum: ["verified", "blocked", "error"] },
    exit_code: { enum: [0, 1, 2] },
    synthetic: { type: "boolean" },
    release_state: { enum: ["verified_pending_human_review", "synthetic_verified_not_for_submission", "not_released"] },
    blocks: {
      type: "array",
      items: { type: "object", additionalProperties: false, required: ["code", "message"], properties: { code: { type: "string" }, message: { type: "string" }, subject: { type: "string" } } },
    },
    checks: {
      type: "array",
      items: { type: "object", additionalProperties: false, required: ["id", "status", "detail"], properties: { id: { type: "string" }, status: { enum: ["pass", "fail"] }, detail: { type: "string" } } },
    },
    source: {
      type: "object",
      additionalProperties: false,
      required: ["pinned_rev", "live_ref", "live_rev_at_start", "live_rev_at_release"],
      properties: {
        pinned_rev: { type: ["string", "null"] },
        live_ref: { type: ["string", "null"] },
        live_rev_at_start: { type: ["string", "null"] },
        live_rev_at_release: { type: ["string", "null"] },
      },
    },
    eligibility: {
      type: ["object", "null"],
      additionalProperties: false,
      required: ["digest", "eligible_approval_ids", "rejected"],
      properties: {
        digest: { type: ["string", "null"] },
        eligible_approval_ids: { type: "array", items: { type: "string" } },
        rejected: {
          type: "array",
          items: { type: "object", additionalProperties: false, required: ["approval_id", "reasons"], properties: { approval_id: { type: "string" }, reasons: { type: "array", items: { type: "string" } } } },
        },
      },
    },
    artifacts: {
      type: "object",
      additionalProperties: false,
      required: ["quarantine_dir", "release_dir", "files"],
      properties: { quarantine_dir: { type: ["string", "null"] }, release_dir: { type: ["string", "null"] }, files: { type: "object" } },
    },
    tools: {
      type: "object",
      additionalProperties: false,
      required: ["node", "python", "pdf_engine"],
      properties: { node: { type: "string" }, python: { type: ["string", "null"] }, pdf_engine: { type: ["string", "null"] } },
    },
  },
};

/**
 * Stable consumer view of a release directory (`inspect-release`, `confirm-release`). Application tracking,
 * interview preparation and other modules read this; ATS output is a derived view, never their canonical store.
 * Contains identifiers, hashes, counts and states only: never resume, profile or job-description text.
 */
export const RELEASE_REPORT_SCHEMA: Json = {
  $schema: "http://json-schema.org/draft-07/schema#",
  title: "BridgeReleaseReport",
  type: "object",
  additionalProperties: false,
  required: ["contract_version", "command", "status", "exit_code", "release_id", "release_state", "synthetic", "human_confirmed", "fresh", "blocks", "checks", "files", "counts", "ids", "source", "eligibility_digest", "generated_for_date"],
  properties: {
    contract_version: { const: "1" },
    command: { enum: ["inspect-release", "confirm-release"] },
    status: { enum: ["verified", "blocked", "error"] },
    exit_code: { enum: [0, 1, 2] },
    release_id: { type: ["string", "null"] },
    release_state: { enum: ["verified_pending_human_review", "human_confirmed", "synthetic_verified_not_for_submission", "not_released"] },
    synthetic: { type: ["boolean", "null"] },
    human_confirmed: { type: "boolean" },
    fresh: { type: ["boolean", "null"] },
    blocks: {
      type: "array",
      items: { type: "object", additionalProperties: false, required: ["code", "message"], properties: { code: { type: "string" }, message: { type: "string" }, subject: { type: "string" } } },
    },
    checks: {
      type: "array",
      items: { type: "object", additionalProperties: false, required: ["id", "status", "detail"], properties: { id: { type: "string" }, status: { enum: ["pass", "fail", "skipped"] }, detail: { type: "string" } } },
    },
    files: { type: "object" },
    counts: { type: "object", additionalProperties: false, required: ["eligible", "rendered", "omitted"], properties: { eligible: { type: "number" }, rendered: { type: "number" }, omitted: { type: "number" } } },
    ids: {
      type: "object",
      additionalProperties: false,
      required: ["rendered_approval_ids", "omitted_approval_ids"],
      properties: { rendered_approval_ids: { type: "array", items: { type: "string" } }, omitted_approval_ids: { type: "array", items: { type: "string" } } },
    },
    source: { type: "object", additionalProperties: false, required: ["pinned_rev", "live_rev_at_release"], properties: { pinned_rev: { type: ["string", "null"] }, live_rev_at_release: { type: ["string", "null"] } } },
    eligibility_digest: { type: ["string", "null"] },
    generated_for_date: { type: ["string", "null"] },
  },
};

export const CLI_CONTRACT: Json = {
  contract_version: "1",
  invocation: "npm run bridge -- <command> [options]   (equivalently: tsx src/bridge/cli.ts <command> [options])",
  io: {
    stdout: "Exactly one JSON document conforming to result_schema. Never contains résumé text, profile data or job-description text.",
    stderr: "Unstructured diagnostics only; not part of the contract.",
    stdin: "Not read.",
  },
  exit_codes: { "0": "verified (run, verify, inspect-release, confirm-release) or eligible set found (validate)", "1": "usage or internal error; nothing released", "2": "blocked by a fail-closed rule; nothing released" },
  commands: {
    run: {
      purpose: "Export approved evidence, compile in private quarantine, verify independently, and release only if every check passes.",
      required: ["--source-repo", "--pinned-rev", "--profile-file", "--mapping-file", "--jd", "--quarantine-dir", "--release-dir"],
      optional: ["--live-ref (default refs/heads/main)", "--synthetic", "--now YYYY-MM-DD", "--pilot-record ID (repeatable)", "--min-bullets N (default 4)", "--min-entries N (default 1)", "--max-as-of-age-days N (default 90)", "--python PATH (default $BRIDGE_PYTHON or python3)"],
      requires: "Python 3 with PyMuPDF for independent PDF verification (not installed automatically).",
    },
    validate: {
      purpose: "Check source schemas, identity lock, approvals, vetoes and approved inputs. Compiles nothing and writes nothing.",
      required: ["--source-repo", "--pinned-rev", "--profile-file", "--mapping-file"],
      optional: ["--live-ref", "--synthetic", "--now", "--pilot-record", "--max-as-of-age-days"],
    },
    verify: {
      purpose: "Re-verify an existing quarantine directory produced by `run` (for example after a hand-off). Writes nothing outside --quarantine-dir/verify-again.",
      required: ["--quarantine-dir"],
      optional: ["--min-bullets", "--min-entries", "--python"],
    },
    "inspect-release": {
      purpose: "Read-only integrity inspection of a release directory: exact file set, hashes bound to the verifier report and manifest, ledgers, optional quarantine equivalence and optional staleness against current evidence. stdout conforms to release_report_schema.",
      required: ["--release-dir"],
      optional: ["--quarantine-dir", "--python", "--source-repo --pinned-rev --profile-file --mapping-file (all four together; enables the staleness check)", "--live-ref", "--max-release-age-days N (default 30)"],
    },
    "confirm-release": {
      purpose: "Human-only. A person at an interactive terminal types a phrase bound to the exact verified bytes; a human-confirmation.json bound to those hashes is then written. Refused for synthetic releases, stale releases, non-interactive callers and wrong phrases.",
      required: ["--release-dir", "--source-repo", "--pinned-rev", "--profile-file", "--mapping-file"],
      optional: ["--quarantine-dir", "--python", "--live-ref", "--max-release-age-days N (default 30)"],
    },
    contract: { purpose: "Print this contract as JSON." },
  },
  orchestrator_supplies: [
    "full 40-hex pinned evidence-repository commit (never an abbreviation or branch name)",
    "approved profile + skills + per-bullet skills file (user-approved)",
    "approved vocabulary mapping file (user-approved)",
    "job description as a UTF-8 text file (treated as untrusted data)",
    "empty or non-existent quarantine and release directories outside both repositories",
  ],
  orchestrator_consumes: [
    "result.status, result.release_state, result.blocks, result.checks",
    "release_dir/resume.pdf, resume.html, page-1.png",
    "release_dir/provenance-ledger.json, omission-ledger.json, verifier-report.json, run-manifest.json",
  ],
  release_lifecycle: "not_released -> verified_pending_human_review (run) -> human_confirmed (confirm-release). Any later change to a released byte, a newer revocation or veto, changed approved inputs or an expired release makes inspect-release block (RELEASE_TAMPERED, CONFIRMATION_INVALID, STALE_RELEASE, RELEASE_EXPIRED). human_confirmed is an unsigned terminal attestation, not a submission and not a cryptographic identity.",
  environment: { BRIDGE_PYTHON: "Python with PyMuPDF (default python3)", BRIDGE_GIT: "Optional absolute path to git; avoids slow developer-tools shims under a scrubbed PATH" },
  release_report_schema: RELEASE_REPORT_SCHEMA,
  guarantees: [
    "The release directory is populated only when every verifier check passes; otherwise it is left empty.",
    "A caller-supplied revision cannot bypass later revocations: the live branch tip is resolved independently and re-checked before release.",
    "release_state is never a human-review or submission state. verified_pending_human_review requires a person to review before use; synthetic runs are never for submission.",
  ],
  result_schema: RESULT_SCHEMA,
};
