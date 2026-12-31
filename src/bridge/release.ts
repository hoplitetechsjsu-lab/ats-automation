import { createHash } from "node:crypto";
import { closeSync, constants, fsyncSync, lstatSync, openSync, readFileSync, readdirSync, realpathSync, writeSync } from "node:fs";
import path from "node:path";
import { BridgeBlock, toBlockRecord, type BlockRecord, type Json } from "./errors";
import { todayUtc, validateSource, type RunOptions } from "./run";
import { daysBetween, isIsoDate } from "./text";
import { verifyRunDirectory } from "./verify-dir";

/**
 * Release integrity, staleness and the human confirmation boundary.
 *
 * `run` leaves a verified release in `verified_pending_human_review`. Nothing
 * downstream may treat it as released until `confirm-release` records a human
 * attestation bound to the exact verified bytes. `inspect-release` is the single
 * read-only, deterministic view of a release directory that other
 * modules consume: it never contains resume, profile or job-description text and
 * it is not a store of record (the release directory and the evidence repository are).
 *
 * The attestation is unsigned: it proves a TTY session typed the bound phrase,
 * not who typed it. It is a tripwire against agents and scripts, not a
 * cryptographic identity. Callers that need stronger identity must add it outside.
 */
export const RELEASE_CONTRACT_VERSION = "1";
export const RELEASE_FILES = ["resume.pdf", "resume.html", "page-1.png", "provenance-ledger.json", "omission-ledger.json", "verifier-report.json", "run-manifest.json"] as const;
export const CONFIRMATION_FILE = "human-confirmation.json";
const MAX_FILE_BYTES = 32 * 1024 * 1024;
const SHA = /^[0-9a-f]{64}$/;
export const DEFAULT_MAX_RELEASE_AGE_DAYS = 30;

export type ConsumerReleaseState = "verified_pending_human_review" | "human_confirmed" | "synthetic_verified_not_for_submission" | "not_released";

export interface ReleaseCheck {
  id: string;
  status: "pass" | "fail" | "skipped";
  detail: string;
}

export interface ReleaseReport {
  contract_version: typeof RELEASE_CONTRACT_VERSION;
  command: "inspect-release" | "confirm-release";
  status: "verified" | "blocked" | "error";
  exit_code: 0 | 1 | 2;
  release_id: string | null;
  release_state: ConsumerReleaseState;
  synthetic: boolean | null;
  human_confirmed: boolean;
  fresh: boolean | null;
  blocks: BlockRecord[];
  checks: ReleaseCheck[];
  files: Record<string, string>;
  counts: { eligible: number; rendered: number; omitted: number };
  ids: { rendered_approval_ids: string[]; omitted_approval_ids: string[] };
  source: { pinned_rev: string | null; live_rev_at_release: string | null };
  eligibility_digest: string | null;
  generated_for_date: string | null;
}

export interface Freshness {
  sourceRepo: string;
  pinnedRev: string;
  liveRef: string;
  profileFile: string;
  mappingFile: string;
  python: string;
  maxReleaseAgeDays: number;
}

export interface InspectOptions {
  releaseDir: string;
  /** Optional: re-verify the quarantine working set and require its artifacts to equal the release byte for byte. */
  quarantineDir?: string;
  python: string;
  /** Optional: prove the release is not stale against the current evidence. Required by confirm-release. */
  freshness?: Freshness;
}

const sha256 = (data: string | Buffer) => createHash("sha256").update(data).digest("hex");

function emptyReport(command: ReleaseReport["command"]): ReleaseReport {
  return {
    contract_version: RELEASE_CONTRACT_VERSION,
    command,
    status: "blocked",
    exit_code: 2,
    release_id: null,
    release_state: "not_released",
    synthetic: null,
    human_confirmed: false,
    fresh: null,
    blocks: [],
    checks: [],
    files: {},
    counts: { eligible: 0, rendered: 0, omitted: 0 },
    ids: { rendered_approval_ids: [], omitted_approval_ids: [] },
    source: { pinned_rev: null, live_rev_at_release: null },
    eligibility_digest: null,
    generated_for_date: null,
  };
}

function readRegular(dir: string, name: string): Buffer {
  const file = path.join(dir, name);
  let stat;
  try {
    stat = lstatSync(file);
  } catch {
    throw new BridgeBlock("RELEASE_FILES", `Release file ${name} is missing.`, name);
  }
  if (!stat.isFile()) throw new BridgeBlock("RELEASE_FILES", `Release entry ${name} is not a regular file (links and directories are refused).`, name);
  if (stat.size > MAX_FILE_BYTES) throw new BridgeBlock("RELEASE_FILES", `Release file ${name} is too large.`, name);
  return readFileSync(file);
}

function json(buffer: Buffer, name: string): { [key: string]: Json } {
  try {
    const value = JSON.parse(buffer.toString("utf8")) as Json;
    if (value === null || typeof value !== "object" || Array.isArray(value)) throw new Error("not an object");
    return value;
  } catch {
    throw new BridgeBlock("RELEASE_MANIFEST", `${name} is not a valid JSON object.`, name);
  }
}

const stringList = (value: Json | undefined): string[] | null => (Array.isArray(value) && value.every((item) => typeof item === "string") ? (value as string[]) : null);
const same = (a: string[], b: string[]) => {
  const x = [...a].sort();
  const y = [...b].sort();
  return x.length === y.length && x.every((item, index) => item === y[index]);
};

export function releaseIdOf(files: Record<string, string>): string {
  return sha256(RELEASE_FILES.map((name) => `${name}:${files[name]}`).join("\n"));
}

export function confirmationPhrase(releaseId: string): string {
  return `CONFIRM RELEASE ${releaseId.slice(0, 12)}`;
}

function readInput(file: string): Buffer {
  try {
    return readFileSync(file);
  } catch {
    throw new BridgeBlock("INPUT_MISSING", "An approved input file could not be read.", "input");
  }
}

function finish(report: ReleaseReport): ReleaseReport {
  if (report.status === "error") {
    report.exit_code = 1;
    report.release_state = "not_released";
    report.human_confirmed = false;
  } else if (report.blocks.length > 0 || report.checks.some((item) => item.status === "fail")) {
    report.status = "blocked";
    report.exit_code = 2;
    report.release_state = "not_released";
    report.human_confirmed = false;
  } else {
    report.status = "verified";
    report.exit_code = 0;
  }
  return report;
}

/** Read-only integrity inspection. Every failure is a block; nothing is repaired or rewritten. */
export async function inspectRelease(options: InspectOptions, command: ReleaseReport["command"] = "inspect-release"): Promise<ReleaseReport> {
  const report = emptyReport(command);
  const check = (id: string, ok: boolean, detail: string) => {
    report.checks.push({ id, status: ok ? "pass" : "fail", detail });
    return ok;
  };
  const fail = (code: string, message: string, subject?: string) => report.blocks.push({ code, message, ...(subject ? { subject } : {}) });
  try {
    let dir: string;
    try {
      dir = realpathSync(path.resolve(options.releaseDir));
    } catch {
      throw new BridgeBlock("RELEASE_FILES", "Release directory does not exist.", "release-dir");
    }
    // 1. Exact file set: nothing missing, nothing extra, no links.
    const present = readdirSync(dir).sort();
    const allowed = new Set<string>([...RELEASE_FILES, CONFIRMATION_FILE]);
    const extra = present.filter((name) => !allowed.has(name));
    const missing = RELEASE_FILES.filter((name) => !present.includes(name));
    if (!check("file-set", extra.length === 0 && missing.length === 0, extra.length || missing.length ? `unexpected: [${extra.join(", ")}] missing: [${missing.join(", ")}]` : "exactly the released files")) {
      fail("RELEASE_FILES", "The release directory does not contain exactly the released files.");
      return finish(report);
    }
    const bytes: Record<string, Buffer> = {};
    for (const name of RELEASE_FILES) bytes[name] = readRegular(dir, name);
    for (const name of RELEASE_FILES) report.files[name] = sha256(bytes[name]);
    report.release_id = releaseIdOf(report.files);

    // 2. Manifest and verifier report agree with the bytes.
    const manifest = json(bytes["run-manifest.json"], "run-manifest.json");
    const verifier = json(bytes["verifier-report.json"], "verifier-report.json");
    const rendered = stringList(manifest.rendered_approval_ids);
    const omitted = stringList(manifest.omitted_approval_ids);
    const eligible = stringList(manifest.eligible_approval_ids);
    const manifestOk =
      manifest.contract_version === "1" &&
      typeof manifest.synthetic === "boolean" &&
      typeof manifest.release_state === "string" &&
      typeof manifest.eligibility_digest === "string" &&
      SHA.test(manifest.eligibility_digest) &&
      isIsoDate(manifest.generated_for_date) &&
      rendered !== null &&
      omitted !== null &&
      eligible !== null;
    if (!check("manifest-shape", manifestOk, manifestOk ? "manifest is well formed" : "manifest is malformed")) {
      fail("RELEASE_MANIFEST", "run-manifest.json is malformed.");
      return finish(report);
    }
    const synthetic = manifest.synthetic as boolean;
    report.synthetic = synthetic;
    report.eligibility_digest = manifest.eligibility_digest as string;
    report.generated_for_date = manifest.generated_for_date as string;
    report.ids = { rendered_approval_ids: [...rendered!].sort(), omitted_approval_ids: [...omitted!].sort() };
    report.counts = { eligible: eligible!.length, rendered: rendered!.length, omitted: omitted!.length };
    const src = (manifest.source ?? {}) as { [key: string]: Json };
    report.source = { pinned_rev: typeof src.pinned_rev === "string" ? src.pinned_rev : null, live_rev_at_release: typeof src.live_rev_at_release === "string" ? src.live_rev_at_release : null };
    const stateOk = manifest.release_state === (synthetic ? "synthetic_verified_not_for_submission" : "verified_pending_human_review");
    if (!check("state-consistent", stateOk, stateOk ? "release state matches the synthetic flag" : "release state contradicts the synthetic flag")) fail("RELEASE_MANIFEST", "Release state and synthetic flag disagree.");

    const hashesOk = verifier.status === "pass" && verifier.pdf_sha256 === report.files["resume.pdf"] && verifier.html_sha256 === report.files["resume.html"];
    if (!check("verifier-binding", hashesOk, hashesOk ? "verifier passed on exactly these document bytes" : "verifier report does not describe these document bytes or did not pass")) {
      fail("RELEASE_TAMPERED", "The released documents are not the bytes the verifier approved.");
    }
    const checks = Array.isArray(verifier.checks) ? (verifier.checks as { id?: string; status?: string }[]) : [];
    const manifestCheckIds = stringList((manifest.verifier as { check_ids?: Json } | undefined)?.check_ids);
    const verifierChecksOk = checks.length > 0 && checks.every((item) => item.status === "pass") && manifestCheckIds !== null && same(checks.map((item) => String(item.id)), manifestCheckIds);
    if (!check("verifier-checks", verifierChecksOk, verifierChecksOk ? `${checks.length} verifier checks passed and match the manifest` : "verifier checks are not all passing or differ from the manifest")) fail("RELEASE_TAMPERED", "Verifier checks are missing, failing or do not match the manifest.");

    // 3. Ledgers agree with the manifest.
    let ledgerOk = false;
    try {
      const ledger = JSON.parse(bytes["provenance-ledger.json"].toString("utf8")) as { approval_id: string }[];
      const omission = JSON.parse(bytes["omission-ledger.json"].toString("utf8")) as { approval_id: string }[];
      ledgerOk = same(ledger.map((row) => row.approval_id), rendered!) && same(omission.map((row) => row.approval_id), omitted!) && rendered!.every((id) => eligible!.includes(id));
    } catch {
      ledgerOk = false;
    }
    if (!check("ledgers", ledgerOk, ledgerOk ? "provenance and omission ledgers match the manifest" : "ledgers do not match the manifest")) fail("RELEASE_TAMPERED", "Provenance or omission ledger disagrees with the manifest.");

    // 4. File signatures (cheap sanity, not a substitute for the verifier).
    const magicOk = bytes["resume.pdf"].subarray(0, 5).toString("latin1") === "%PDF-" && bytes["page-1.png"].subarray(1, 4).toString("latin1") === "PNG";
    if (!check("file-signatures", magicOk, magicOk ? "PDF and PNG signatures present" : "PDF or PNG signature missing")) fail("RELEASE_TAMPERED", "A released file is not the expected type.");

    // 5. Optional deep check against the quarantine working set.
    if (options.quarantineDir) {
      let deep = true;
      try {
        const q = realpathSync(path.resolve(options.quarantineDir));
        const pairs: [string, string][] = [
          ["compile/resume.pdf", "resume.pdf"],
          ["compile/resume.html", "resume.html"],
          ["export/rendered-ledger.json", "provenance-ledger.json"],
          ["export/omission-ledger.json", "omission-ledger.json"],
          ["verify/verifier-report.json", "verifier-report.json"],
          ["run-manifest.json", "run-manifest.json"],
        ];
        for (const [from, to] of pairs) if (sha256(readRegular(q, from)) !== report.files[to]) deep = false;
        if (deep) {
          const again = await verifyRunDirectory({ quarantineDir: q, python: options.python, minBullets: 1, minEntries: 1 });
          deep = again.status === "verified";
        }
      } catch {
        deep = false;
      }
      if (!check("quarantine-equivalence", deep, deep ? "release equals the quarantine artifacts and the verifier passes again" : "release differs from quarantine or re-verification failed")) fail("RELEASE_TAMPERED", "Release does not match its quarantine working set.");
    } else {
      report.checks.push({ id: "quarantine-equivalence", status: "skipped", detail: "no quarantine directory supplied" });
    }

    // 6. Human confirmation, if present, must be bound to these exact bytes.
    if (present.includes(CONFIRMATION_FILE)) {
      const conf = json(readRegular(dir, CONFIRMATION_FILE), CONFIRMATION_FILE);
      const bound = (conf.bound ?? {}) as { [key: string]: Json };
      const confOk =
        conf.confirmation_version === 1 &&
        conf.kind === "human-tty-attestation" &&
        conf.release_id === report.release_id &&
        !synthetic &&
        RELEASE_FILES.every((name) => bound[name] === report.files[name]) &&
        conf.phrase_sha256 === sha256(confirmationPhrase(report.release_id)) &&
        isIsoDate(conf.confirmed_on);
      if (check("human-confirmation", confOk, confOk ? "confirmation is bound to exactly these bytes" : "confirmation does not match these bytes (stale, altered or synthetic)")) report.human_confirmed = true;
      else fail("CONFIRMATION_INVALID", "human-confirmation.json does not match the released bytes.");
    } else {
      report.checks.push({ id: "human-confirmation", status: "skipped", detail: "no human confirmation recorded" });
    }

    // 7. Staleness against current evidence.
    if (options.freshness && report.blocks.length === 0) {
      const f = options.freshness;
      const age = daysBetween(report.generated_for_date!, synthetic ? report.generated_for_date! : todayUtc());
      if (!check("release-age", age <= f.maxReleaseAgeDays, `release is ${age} day(s) old; limit ${f.maxReleaseAgeDays}`)) fail("RELEASE_EXPIRED", "The release is older than the allowed age; regenerate it.");
      const inputs = (manifest.inputs ?? {}) as { [key: string]: Json };
      const policy = (manifest.policy ?? {}) as { [key: string]: Json };
      const inputsOk = inputs.approved_profile_sha256 === sha256(readInput(f.profileFile)) && inputs.approved_mapping_sha256 === sha256(readInput(f.mappingFile));
      if (!check("inputs-unchanged", inputsOk, inputsOk ? "approved profile and mapping equal the ones used" : "approved profile or mapping changed since the run")) fail("STALE_RELEASE", "Approved profile or mapping changed since this release was produced.");
      const runOptions: RunOptions = {
        sourceRepo: f.sourceRepo,
        pinnedRev: f.pinnedRev,
        liveRef: f.liveRef,
        profileFile: f.profileFile,
        mappingFile: f.mappingFile,
        jdFile: "",
        quarantineDir: "",
        releaseDir: "",
        synthetic,
        now: synthetic ? report.generated_for_date! : todayUtc(),
        pilotRecords: stringList(policy.pilotRecords) ?? [],
        minBullets: Number(policy.minBullets ?? 4),
        minEntries: Number(policy.minEntries ?? 1),
        maxAsOfAgeDays: Number(policy.maxAsOfAgeDays ?? 90),
        python: f.python,
      };
      const current = validateSource(runOptions);
      const digestOk = current.status === "verified" && current.eligibility?.digest === report.eligibility_digest && f.pinnedRev === report.source.pinned_rev;
      if (!check("evidence-unchanged", digestOk, digestOk ? "current approved evidence yields the identical eligibility digest" : `current evidence differs (${current.blocks.map((block) => block.code).join(", ") || "digest changed"})`)) {
        fail("STALE_RELEASE", "Approved evidence, vetoes or revocations changed since this release was produced; do not use it.");
      }
      report.fresh = report.blocks.length === 0;
    }
    report.release_state = synthetic ? "synthetic_verified_not_for_submission" : report.human_confirmed ? "human_confirmed" : "verified_pending_human_review";
    return finish(report);
  } catch (error) {
    if (error instanceof BridgeBlock) {
      report.blocks.push(toBlockRecord(error));
    } else {
      report.status = "error";
      report.blocks.push({ code: "INTERNAL_ERROR", message: error instanceof Error ? error.message.split("\n")[0] : "unexpected failure" });
    }
    if (options.freshness) report.fresh = false;
    return finish(report);
  }
}

export interface ConfirmDeps {
  /** True only when a person is attached to an interactive terminal. */
  interactive: boolean;
  /** Shows the summary on the terminal and returns the line the person typed. */
  ask: (summary: string, phrase: string) => Promise<string>;
}

/**
 * Record a human attestation for a verified, fresh, non-synthetic release.
 * Fails closed: no terminal, wrong phrase, stale evidence, a synthetic release or an
 * existing confirmation all leave the directory untouched.
 */
export async function confirmRelease(options: InspectOptions, deps: ConfirmDeps): Promise<ReleaseReport> {
  if (!options.freshness) {
    const refused = emptyReport("confirm-release");
    refused.blocks.push({ code: "ARGS", message: "confirm-release requires the evidence source, pin, profile and mapping so staleness can be ruled out." });
    return finish(refused);
  }
  const report = await inspectRelease(options, "confirm-release");
  const stop = (code: string, message: string) => {
    report.blocks.push({ code, message });
    return finish(report);
  };
  if (report.status !== "verified") return report;
  if (report.synthetic) return stop("CONFIRM_SYNTHETIC", "Synthetic releases are never for submission and cannot be confirmed.");
  if (report.human_confirmed) return stop("ALREADY_CONFIRMED", "This release already has a valid human confirmation.");
  if (!deps.interactive) return stop("CONFIRM_NEEDS_HUMAN", "Confirmation needs a person at an interactive terminal; agents and scripts cannot confirm.");
  const phrase = confirmationPhrase(report.release_id!);
  const summary = [
    `Release ${report.release_id}`,
    `  rendered bullets: ${report.counts.rendered}, omitted: ${report.counts.omitted}`,
    `  resume.pdf sha256: ${report.files["resume.pdf"]}`,
    "  Open and read resume.pdf in the release directory before confirming.",
  ].join("\n");
  const typed = (await deps.ask(summary, phrase)).trim();
  if (typed !== phrase) return stop("CONFIRM_REJECTED", "The typed phrase did not match; nothing was recorded.");
  const dir = realpathSync(path.resolve(options.releaseDir));
  const record = {
    confirmation_version: 1,
    kind: "human-tty-attestation",
    release_id: report.release_id,
    confirmed_on: todayUtc(),
    phrase_sha256: sha256(phrase),
    bound: Object.fromEntries(RELEASE_FILES.map((name) => [name, report.files[name]])),
    note: "Unsigned attestation: records that an interactive terminal session typed the bound phrase. Not a submission and not a cryptographic identity.",
  };
  let fd: number;
  try {
    fd = openSync(path.join(dir, CONFIRMATION_FILE), constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
  } catch {
    return stop("ALREADY_CONFIRMED", "A confirmation file already exists; it was not overwritten.");
  }
  try {
    writeSync(fd, `${JSON.stringify(record, null, 2)}\n`);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  return inspectRelease(options, "confirm-release");
}
