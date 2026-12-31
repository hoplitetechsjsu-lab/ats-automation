import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { compile } from "../compiler/compile";
import { DEFAULT_CONFIG } from "../compiler/config";
import { sha256 as canonicalSha256 } from "../compiler/hash";
import { BridgeBlock, toBlockRecord, type BlockRecord } from "./errors";
import { DEFAULT_POLICY_RULES, assessSource, type Assessment, type Policy } from "./eligibility";
import { exportLibrary } from "./export";
import { gitBinary, openSourceRepo, resolveLiveCommit, resolvePinnedCommit } from "./git-source";
import { loadApprovedMapping, loadApprovedProfile } from "./inputs";
import { isIsoDate } from "./text";
import { requirePdfTool, verifyArtifacts, type Check, type VerifierReport } from "./verify";

export const CONTRACT_VERSION = "1";
const MAX_JD_BYTES = 256 * 1024;

export interface RunOptions {
  sourceRepo: string;
  pinnedRev: string;
  liveRef: string;
  profileFile: string;
  mappingFile: string;
  jdFile: string;
  quarantineDir: string;
  releaseDir: string;
  synthetic: boolean;
  now: string;
  pilotRecords: string[];
  minBullets: number;
  minEntries: number;
  maxAsOfAgeDays: number;
  python: string;
}

export interface RunHooks {
  /** Test seam: runs after verification and before the final live-source recheck. */
  beforeRelease?: () => void | Promise<void>;
}

export type ReleaseState = "verified_pending_human_review" | "synthetic_verified_not_for_submission" | "not_released";

export interface RunResult {
  contract_version: typeof CONTRACT_VERSION;
  command: "run" | "validate" | "verify";
  status: "verified" | "blocked" | "error";
  exit_code: 0 | 1 | 2;
  synthetic: boolean;
  release_state: ReleaseState;
  blocks: BlockRecord[];
  checks: Check[];
  source: { pinned_rev: string | null; live_ref: string | null; live_rev_at_start: string | null; live_rev_at_release: string | null };
  eligibility: { digest: string | null; eligible_approval_ids: string[]; rejected: { approval_id: string; reasons: string[] }[] } | null;
  artifacts: { quarantine_dir: string | null; release_dir: string | null; files: Record<string, string> };
  tools: { node: string; python: string | null; pdf_engine: string | null };
}

const sha256 = (data: string | Buffer) => createHash("sha256").update(data).digest("hex");

export function todayUtc(): string {
  return new Date().toISOString().slice(0, 10);
}

function emptyResult(command: RunResult["command"], synthetic: boolean): RunResult {
  return {
    contract_version: CONTRACT_VERSION,
    command,
    status: "blocked",
    exit_code: 2,
    synthetic,
    release_state: "not_released",
    blocks: [],
    checks: [],
    source: { pinned_rev: null, live_ref: null, live_rev_at_start: null, live_rev_at_release: null },
    eligibility: null,
    artifacts: { quarantine_dir: null, release_dir: null, files: {} },
    tools: { node: process.version, python: null, pdf_engine: null },
  };
}

function policyFrom(options: RunOptions): Policy {
  return {
    pilotRecords: options.pilotRecords,
    allowedEvidenceConfidence: DEFAULT_POLICY_RULES.allowedEvidenceConfidence,
    allowedRecordStatuses: DEFAULT_POLICY_RULES.allowedRecordStatuses,
    allowedMaturity: DEFAULT_POLICY_RULES.allowedMaturity,
    allowedDateBases: DEFAULT_POLICY_RULES.allowedDateBases,
    maxAsOfAgeDays: options.maxAsOfAgeDays,
    now: options.now,
  };
}

function inside(parent: string, child: string): boolean {
  const relative = path.relative(parent, child);
  return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative));
}

function prepareDir(dir: string, label: string): string {
  const resolved = path.resolve(dir);
  if (existsSync(resolved)) {
    if (!statSync(resolved).isDirectory() || readdirSync(resolved).length > 0) {
      throw new BridgeBlock("DIR_NOT_EMPTY", `${label} directory must not exist or must be empty.`, label);
    }
  } else {
    mkdirSync(resolved, { recursive: true, mode: 0o700 });
  }
  chmodSync(resolved, 0o700);
  return realpathSync(resolved);
}

function readJd(file: string): { text: string; sha: string } {
  let bytes: Buffer;
  try {
    bytes = readFileSync(file);
  } catch {
    throw new BridgeBlock("JD_MISSING", "Job description file could not be read.", "jd");
  }
  if (bytes.length === 0 || bytes.length > MAX_JD_BYTES || bytes.includes(0)) {
    throw new BridgeBlock("JD_INVALID", "Job description must be non-empty text of at most 256 KiB without NUL bytes.", "jd");
  }
  try {
    return { text: new TextDecoder("utf-8", { fatal: true }).decode(bytes), sha: sha256(bytes) };
  } catch {
    throw new BridgeBlock("JD_INVALID", "Job description is not valid UTF-8.", "jd");
  }
}

function atsCommit(): { commit: string | null; dirty: boolean | null } {
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
  try {
    const run = (args: string[]) => execFileSync(gitBinary(), ["-C", root, ...args], { stdio: ["ignore", "pipe", "ignore"], env: { NODE_ENV: "production", PATH: process.env.PATH ?? "/usr/bin:/bin", GIT_OPTIONAL_LOCKS: "0" } }).toString("utf8").trim();
    return { commit: run(["rev-parse", "HEAD"]), dirty: run(["status", "--porcelain"]) !== "" };
  } catch {
    return { commit: null, dirty: null };
  }
}

function write(dir: string, name: string, data: string | Buffer, files: Record<string, string>): void {
  mkdirSync(path.dirname(path.join(dir, name)), { recursive: true, mode: 0o700 });
  writeFileSync(path.join(dir, name), data, { mode: 0o600 });
  files[name] = sha256(data);
}

function validateOptions(options: RunOptions): void {
  if (!isIsoDate(options.now)) throw new BridgeBlock("ARGS", "--now must be a valid YYYY-MM-DD date.");
  if (!Number.isInteger(options.minBullets) || options.minBullets < 1) throw new BridgeBlock("ARGS", "--min-bullets must be a positive integer.");
  if (!Number.isInteger(options.minEntries) || options.minEntries < 1) throw new BridgeBlock("ARGS", "--min-entries must be a positive integer.");
  if (!Number.isInteger(options.maxAsOfAgeDays) || options.maxAsOfAgeDays < 0) throw new BridgeBlock("ARGS", "--max-as-of-age-days must be a non-negative integer.");
}

/** Eligibility only: validates sources, approvals and approved inputs. Nothing is compiled or written. */
export function validateSource(options: RunOptions): RunResult {
  const result = emptyResult("validate", options.synthetic);
  try {
    validateOptions(options);
    const assessed = assessAll(options, result);
    result.status = assessed.eligible.length > 0 ? "verified" : "blocked";
    result.exit_code = assessed.eligible.length > 0 ? 0 : 2;
    if (assessed.eligible.length === 0) result.blocks.push({ code: "NOTHING_ELIGIBLE", message: "No approval is eligible for export." });
  } catch (error) {
    finishWithError(result, error);
  }
  return result;
}

function assessAll(options: RunOptions, result: RunResult) {
  const repo = openSourceRepo(options.sourceRepo);
  const pinned = resolvePinnedCommit(repo, options.pinnedRev);
  const live = resolveLiveCommit(repo, options.liveRef);
  result.source = { pinned_rev: pinned, live_ref: options.liveRef, live_rev_at_start: live, live_rev_at_release: null };
  const profile = loadApprovedProfile(options.profileFile, options.synthetic, options.now);
  const mapping = loadApprovedMapping(options.mappingFile, options.synthetic, options.now);
  // A historical clock exists only so synthetic runs are reproducible; a real run can never use it to bypass approval freshness.
  if (!options.synthetic && options.now !== todayUtc()) {
    throw new BridgeBlock("CLOCK_OVERRIDE", "A real (non-synthetic) run must use the current UTC date; a historical or future date is only allowed with --synthetic.");
  }
  const policy = policyFrom(options);
  const assessment = assessSource({ repo, pinnedSha: pinned, liveSha: live, policy, profile, mapping });
  result.eligibility = summarize(assessment);
  return Object.assign(assessment, { repo, profile, mapping, policy });
}

function summarize(assessment: Assessment): NonNullable<RunResult["eligibility"]> {
  return {
    digest: assessment.digest,
    eligible_approval_ids: assessment.eligible.flatMap((entry) => [entry.label.approvalId, ...entry.bullets.map((bullet) => bullet.approvalId)]).sort(),
    rejected: assessment.rejected.map((item) => ({ approval_id: item.approvalId, reasons: item.reasons })),
  };
}

function finishWithError(result: RunResult, error: unknown): void {
  if (error instanceof BridgeBlock) {
    result.status = "blocked";
    result.exit_code = 2;
    result.blocks.push(toBlockRecord(error));
  } else {
    result.status = "error";
    result.exit_code = 1;
    result.blocks.push({ code: "INTERNAL_ERROR", message: error instanceof Error ? error.message.split("\n")[0] : "unexpected failure" });
  }
  result.release_state = "not_released";
}

export async function runBridge(options: RunOptions, hooks: RunHooks = {}): Promise<RunResult> {
  const result = emptyResult("run", options.synthetic);
  let releaseDirectory: string | null = null;
  try {
    validateOptions(options);
    const repoPath = realpathSync(path.resolve(options.sourceRepo));
    const quarantine = prepareDir(options.quarantineDir, "quarantine");
    const release = prepareDir(options.releaseDir, "release");
    releaseDirectory = release;
    if (inside(quarantine, release) || inside(release, quarantine) || quarantine === release) throw new BridgeBlock("DIR_OVERLAP", "Quarantine and release directories must be separate and not nested.");
    for (const [label, dir] of [["quarantine", quarantine], ["release", release]] as const) {
      if (inside(repoPath, dir)) throw new BridgeBlock("DIR_IN_SOURCE", `The ${label} directory must not be inside the evidence repository.`);
    }
    result.artifacts.quarantine_dir = quarantine;
    result.tools.python = options.python;
    const pdfTool = requirePdfTool(options.python);
    result.tools.pdf_engine = `pymupdf ${pdfTool.version}`;

    const jd = readJd(options.jdFile);
    const assessed = assessAll(options, result);
    const { repo, profile, mapping, policy } = assessed;
    const exported = exportLibrary(assessed, profile);
    const files: Record<string, string> = {};
    write(quarantine, "export/library.yaml", exported.libraryYaml, files);
    write(quarantine, "export/expected-spec.json", JSON.stringify(exported.spec, null, 2), files);
    write(quarantine, "export/provenance-ledger.json", JSON.stringify(exported.ledger, null, 2), files);
    write(quarantine, "input/job-description.txt", jd.text, files);

    // Compile in quarantine: no controls, no variants, no edits.
    const compiled = await compile({ library: exported.library, jd: jd.text });
    write(quarantine, "compile/report.json", JSON.stringify(compiled.report, null, 2), files);
    write(quarantine, "compile/coverage.md", compiled.markdown, files);
    if (compiled.html) write(quarantine, "compile/resume.html", compiled.html, files);
    if (compiled.pdf) write(quarantine, "compile/resume.pdf", compiled.pdf, files);
    if (!compiled.html || !compiled.pdf) throw new BridgeBlock("COMPILE_NO_OUTPUT", `The compiler produced no document: ${compiled.report.failures[0] ?? "unknown reason"}`);

    const verifyDir = path.join(quarantine, "verify");
    mkdirSync(verifyDir, { recursive: true, mode: 0o700 });
    const verification: VerifierReport = await verifyArtifacts({
      spec: exported.spec,
      library: exported.library,
      ledger: exported.ledger,
      html: compiled.html,
      pdf: compiled.pdf,
      compilerReportStatus: compiled.report.status,
      compilerRenderedIds: compiled.report.selected.filter((line) => line.rendered).map((line) => line.claim_id),
      compilerNotes: compiled.report.notes,
      recompile: async () => {
        const again = await compile({ library: exported.library, jd: jd.text });
        if (!again.html || !again.pdf) throw new Error("recompile produced no document");
        return { html: again.html, pdf: again.pdf };
      },
      minBullets: options.minBullets,
      minEntries: options.minEntries,
      workDir: verifyDir,
      python: options.python,
    });
    result.checks = verification.checks;
    write(quarantine, "verify/verifier-report.json", JSON.stringify(verification, null, 2), files);
    write(quarantine, "export/rendered-ledger.json", JSON.stringify(verification.rendered_ledger, null, 2), files);
    write(quarantine, "export/omission-ledger.json", JSON.stringify(verification.omission_ledger, null, 2), files);
    result.artifacts.files = { ...files };
    if (verification.status !== "pass") {
      const failed = verification.checks.filter((check) => check.status === "fail");
      throw new BridgeBlock("VERIFICATION_FAILED", `Verifier failed ${failed.length} check(s): ${failed.map((check) => check.id).join(", ")}. Nothing was released.`);
    }

    // Recheck the live source immediately before release.
    await hooks.beforeRelease?.();
    const liveAtRelease = resolveLiveCommit(repo, options.liveRef);
    if (liveAtRelease !== assessed.liveSha) {
      const again = assessSource({ repo, pinnedSha: assessed.pinnedSha, liveSha: liveAtRelease, policy, profile, mapping });
      if (again.digest !== assessed.digest) {
        throw new BridgeBlock("LIVE_CHANGED", "The live evidence branch changed during the run and the approved set is no longer identical; nothing was released.");
      }
    }
    result.source.live_rev_at_release = liveAtRelease;

    const releaseState: ReleaseState = options.synthetic ? "synthetic_verified_not_for_submission" : "verified_pending_human_review";
    const toolchain = atsCommit();
    const manifest = {
      contract_version: CONTRACT_VERSION,
      release_state: releaseState,
      synthetic: options.synthetic,
      generated_for_date: options.now,
      source: { ...result.source },
      eligibility_digest: assessed.digest,
      eligible_approval_ids: result.eligibility?.eligible_approval_ids ?? [],
      rendered_approval_ids: verification.rendered_approval_ids,
      omitted_approval_ids: verification.omission_ledger.map((row) => row.approval_id),
      inputs: {
        job_description_sha256: jd.sha,
        approved_profile_sha256: sha256(readFileSync(options.profileFile)),
        approved_mapping_sha256: sha256(readFileSync(options.mappingFile)),
        library_sha256: files["export/library.yaml"],
        compiler_config_sha256: canonicalSha256(DEFAULT_CONFIG),
      },
      policy: { ...DEFAULT_POLICY_RULES, pilotRecords: options.pilotRecords, maxAsOfAgeDays: options.maxAsOfAgeDays, minBullets: options.minBullets, minEntries: options.minEntries },
      toolchain: { ats_commit: toolchain.commit, ats_worktree_dirty: toolchain.dirty, node: process.version, pdf_engine: result.tools.pdf_engine },
      verifier: { status: verification.status, check_ids: verification.checks.map((check) => check.id) },
      human_review: { status: "required", note: "Verified artifacts are not human-reviewed. Review the PDF before any use." },
    };
    write(quarantine, "run-manifest.json", JSON.stringify(manifest, null, 2), files);

    const released: Record<string, string> = {};
    const copies: [string, string, string][] = [
      ["compile/resume.pdf", "resume.pdf", "pdf"],
      ["compile/resume.html", "resume.html", "html"],
      ["verify/render/page-1.png", "page-1.png", "png"],
      ["export/rendered-ledger.json", "provenance-ledger.json", "json"],
      ["export/omission-ledger.json", "omission-ledger.json", "json"],
      ["verify/verifier-report.json", "verifier-report.json", "json"],
      ["run-manifest.json", "run-manifest.json", "json"],
    ];
    for (const [from, to] of copies) {
      copyFileSync(path.join(quarantine, from), path.join(release, to));
      chmodSync(path.join(release, to), 0o600);
      released[to] = sha256(readFileSync(path.join(release, to)));
      const sourceHash = sha256(readFileSync(path.join(quarantine, from)));
      if (released[to] !== sourceHash) throw new BridgeBlock("RELEASE_COPY_MISMATCH", `Released ${to} differs from the verified artifact.`);
    }
    if (released["resume.pdf"] !== verification.pdf_sha256 || released["resume.html"] !== verification.html_sha256) {
      throw new BridgeBlock("RELEASE_COPY_MISMATCH", "Released documents differ from the verified documents.");
    }
    result.artifacts.release_dir = release;
    result.artifacts.files = { ...files, ...Object.fromEntries(Object.entries(released).map(([name, hash]) => [`release/${name}`, hash])) };
    result.status = "verified";
    result.exit_code = 0;
    result.release_state = releaseState;
  } catch (error) {
    finishWithError(result, error);
    // Fail closed: a blocked or failed run leaves the release directory empty.
    if (releaseDirectory && existsSync(releaseDirectory)) {
      for (const name of readdirSync(releaseDirectory)) rmSync(path.join(releaseDirectory, name), { recursive: true, force: true });
    }
    result.artifacts.release_dir = null;
  }
  return result;
}
