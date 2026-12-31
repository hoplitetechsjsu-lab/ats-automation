import { mkdirSync, readFileSync, realpathSync } from "node:fs";
import path from "node:path";
import { compile } from "../compiler/compile";
import { loadLibrary } from "../compiler/library";
import { BridgeBlock, toBlockRecord } from "./errors";
import type { ExpectedSpec, LedgerRow } from "./export";
import { CONTRACT_VERSION, type RunResult } from "./run";
import { requirePdfTool, verifyArtifacts } from "./verify";

/**
 * `bridge verify`: re-run the independent verifier over an existing quarantine
 * directory. It re-checks the artifacts against the specification recorded at
 * export time; it does not re-read the evidence repository (use `run` for that), and it
 * never releases anything.
 */
export async function verifyRunDirectory(args: { quarantineDir: string; python: string; minBullets: number; minEntries: number }): Promise<RunResult> {
  const result: RunResult = {
    contract_version: CONTRACT_VERSION,
    command: "verify",
    status: "blocked",
    exit_code: 2,
    synthetic: false,
    release_state: "not_released",
    blocks: [],
    checks: [],
    source: { pinned_rev: null, live_ref: null, live_rev_at_start: null, live_rev_at_release: null },
    eligibility: null,
    artifacts: { quarantine_dir: null, release_dir: null, files: {} },
    tools: { node: process.version, python: args.python, pdf_engine: null },
  };
  try {
    const dir = realpathSync(path.resolve(args.quarantineDir));
    result.artifacts.quarantine_dir = dir;
    const read = (name: string) => readFileSync(path.join(dir, name));
    const tool = requirePdfTool(args.python);
    result.tools.pdf_engine = `pymupdf ${tool.version}`;
    const libraryYaml = read("export/library.yaml").toString("utf8");
    const library = loadLibrary(libraryYaml);
    const spec = JSON.parse(read("export/expected-spec.json").toString("utf8")) as ExpectedSpec;
    const ledger = JSON.parse(read("export/provenance-ledger.json").toString("utf8")) as LedgerRow[];
    const jd = read("input/job-description.txt").toString("utf8");
    const report = JSON.parse(read("compile/report.json").toString("utf8")) as { status: string; notes: string[]; selected: { claim_id: string; rendered: boolean }[] };
    const html = read("compile/resume.html").toString("utf8");
    const pdf = read("compile/resume.pdf");
    const workDir = path.join(dir, "verify-again");
    mkdirSync(workDir, { recursive: true, mode: 0o700 });
    const verification = await verifyArtifacts({
      spec,
      library,
      ledger,
      html,
      pdf,
      compilerReportStatus: report.status,
      compilerRenderedIds: report.selected.filter((line) => line.rendered).map((line) => line.claim_id),
      compilerNotes: report.notes,
      recompile: async () => {
        const again = await compile({ library, jd });
        if (!again.html || !again.pdf) throw new Error("recompile produced no document");
        return { html: again.html, pdf: again.pdf };
      },
      minBullets: args.minBullets,
      minEntries: args.minEntries,
      workDir,
      python: args.python,
    });
    result.checks = verification.checks;
    result.status = verification.status === "pass" ? "verified" : "blocked";
    result.exit_code = verification.status === "pass" ? 0 : 2;
  } catch (error) {
    if (error instanceof BridgeBlock) {
      result.blocks.push(toBlockRecord(error));
    } else {
      result.status = "error";
      result.exit_code = 1;
      result.blocks.push({ code: "INTERNAL_ERROR", message: error instanceof Error ? error.message.split("\n")[0] : "unexpected failure" });
    }
  }
  return result;
}
