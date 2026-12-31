import path from "node:path";
import { parseArgs } from "node:util";
import { CLI_CONTRACT } from "./contract";
import { BridgeBlock } from "./errors";
import { createInterface } from "node:readline";
import { DEFAULT_MAX_RELEASE_AGE_DAYS, confirmRelease, inspectRelease, type Freshness, type ReleaseReport } from "./release";
import { CONTRACT_VERSION, runBridge, todayUtc, validateSource, type RunOptions, type RunResult } from "./run";
import { verifyRunDirectory } from "./verify-dir";

const OPTIONS = {
  "source-repo": { type: "string" },
  "pinned-rev": { type: "string" },
  "live-ref": { type: "string" },
  "profile-file": { type: "string" },
  "mapping-file": { type: "string" },
  jd: { type: "string" },
  "quarantine-dir": { type: "string" },
  "release-dir": { type: "string" },
  synthetic: { type: "boolean" },
  now: { type: "string" },
  "pilot-record": { type: "string", multiple: true },
  "min-bullets": { type: "string" },
  "min-entries": { type: "string" },
  "max-as-of-age-days": { type: "string" },
  python: { type: "string" },
  "max-release-age-days": { type: "string" },
} as const;

function usageError(command: RunResult["command"], message: string): RunResult {
  return {
    contract_version: CONTRACT_VERSION,
    command,
    status: "error",
    exit_code: 1,
    synthetic: false,
    release_state: "not_released",
    blocks: [{ code: "USAGE", message }],
    checks: [],
    source: { pinned_rev: null, live_ref: null, live_rev_at_start: null, live_rev_at_release: null },
    eligibility: null,
    artifacts: { quarantine_dir: null, release_dir: null, files: {} },
    tools: { node: process.version, python: null, pdf_engine: null },
  };
}

export async function main(argv: string[]): Promise<RunResult | ReleaseReport | null> {
  const [command, ...rest] = argv;
  if (command === "contract") {
    process.stdout.write(`${JSON.stringify(CLI_CONTRACT, null, 2)}\n`);
    return null;
  }
  if (command === "inspect-release" || command === "confirm-release") return releaseCommand(command, rest);
  if (command !== "run" && command !== "validate" && command !== "verify") {
    return usageError("run", "Usage: bridge <run|validate|verify|inspect-release|confirm-release|contract> [options]. Run `bridge contract` for the full contract.");
  }
  let values: ReturnType<typeof parseArgs<{ options: typeof OPTIONS }>>["values"];
  try {
    values = parseArgs({ args: rest, options: OPTIONS, strict: true, allowPositionals: false }).values;
  } catch (error) {
    return usageError(command, error instanceof Error ? error.message : "invalid arguments");
  }
  const need = (name: keyof typeof values): string => {
    const value = values[name];
    if (typeof value !== "string" || value === "") throw new BridgeBlock("ARGS", `Missing required option --${String(name)}.`);
    return value;
  };
  try {
    if (values.now !== undefined && values.synthetic !== true) throw new BridgeBlock("ARGS", "--now is only allowed together with --synthetic; real runs use the current UTC date.");
    const python = values.python ?? process.env.BRIDGE_PYTHON ?? "python3";
    const number = (name: "min-bullets" | "min-entries" | "max-as-of-age-days", fallback: number) => (values[name] === undefined ? fallback : Number(values[name]));
    if (command === "verify") {
      return await verifyRunDirectory({ quarantineDir: need("quarantine-dir"), python, minBullets: number("min-bullets", 4), minEntries: number("min-entries", 1) });
    }
    const options: RunOptions = {
      sourceRepo: need("source-repo"),
      pinnedRev: need("pinned-rev"),
      liveRef: values["live-ref"] ?? "refs/heads/main",
      profileFile: need("profile-file"),
      mappingFile: need("mapping-file"),
      jdFile: command === "run" ? need("jd") : "",
      quarantineDir: command === "run" ? need("quarantine-dir") : "",
      releaseDir: command === "run" ? need("release-dir") : "",
      synthetic: values.synthetic === true,
      now: values.now ?? todayUtc(),
      pilotRecords: values["pilot-record"] ?? ["PROJ-alpha", "PROJ-beta"],
      minBullets: number("min-bullets", 4),
      minEntries: number("min-entries", 1),
      maxAsOfAgeDays: number("max-as-of-age-days", 90),
      python,
    };
    return command === "validate" ? validateSource(options) : await runBridge(options);
  } catch (error) {
    if (error instanceof BridgeBlock && error.code === "ARGS") return usageError(command, error.message);
    return { ...usageError(command, error instanceof Error ? error.message.split("\n")[0] : "failure"), status: "error" };
  }
}

function releaseUsage(command: ReleaseReport["command"], message: string): ReleaseReport {
  return {
    contract_version: "1",
    command,
    status: "error",
    exit_code: 1,
    release_id: null,
    release_state: "not_released",
    synthetic: null,
    human_confirmed: false,
    fresh: null,
    blocks: [{ code: "USAGE", message }],
    checks: [],
    files: {},
    counts: { eligible: 0, rendered: 0, omitted: 0 },
    ids: { rendered_approval_ids: [], omitted_approval_ids: [] },
    source: { pinned_rev: null, live_rev_at_release: null },
    eligibility_digest: null,
    generated_for_date: null,
  };
}

async function releaseCommand(command: ReleaseReport["command"], rest: string[]): Promise<ReleaseReport> {
  let values: ReturnType<typeof parseArgs<{ options: typeof OPTIONS }>>["values"];
  try {
    values = parseArgs({ args: rest, options: OPTIONS, strict: true, allowPositionals: false }).values;
  } catch (error) {
    return releaseUsage(command, error instanceof Error ? error.message : "invalid arguments");
  }
  if (typeof values["release-dir"] !== "string" || values["release-dir"] === "") return releaseUsage(command, "Missing required option --release-dir.");
  const python = values.python ?? process.env.BRIDGE_PYTHON ?? "python3";
  const freshKeys = ["source-repo", "pinned-rev", "profile-file", "mapping-file"] as const;
  const given = freshKeys.filter((key) => typeof values[key] === "string" && values[key] !== "");
  if (given.length !== 0 && given.length !== freshKeys.length) return releaseUsage(command, `Staleness check needs all of ${freshKeys.map((key) => `--${key}`).join(", ")} together.`);
  if (command === "confirm-release" && given.length === 0) return releaseUsage(command, "confirm-release requires --source-repo, --pinned-rev, --profile-file and --mapping-file so staleness can be ruled out.");
  const age = values["max-release-age-days"] === undefined ? DEFAULT_MAX_RELEASE_AGE_DAYS : Number(values["max-release-age-days"]);
  if (!Number.isInteger(age) || age < 0) return releaseUsage(command, "--max-release-age-days must be a non-negative integer.");
  const freshness: Freshness | undefined =
    given.length === 0
      ? undefined
      : { sourceRepo: values["source-repo"]!, pinnedRev: values["pinned-rev"]!, liveRef: values["live-ref"] ?? "refs/heads/main", profileFile: values["profile-file"]!, mappingFile: values["mapping-file"]!, python, maxReleaseAgeDays: age };
  const options = { releaseDir: values["release-dir"], quarantineDir: values["quarantine-dir"], python, freshness };
  if (command === "inspect-release") return inspectRelease(options);
  const interactive = process.stdin.isTTY === true && process.stderr.isTTY === true;
  return confirmRelease(options, {
    interactive,
    ask: (summary, phrase) =>
      new Promise((resolve) => {
        const rl = createInterface({ input: process.stdin, output: process.stderr, terminal: true });
        rl.question(`${summary}\nType exactly "${phrase}" to confirm, anything else cancels: `, (answer) => {
          rl.close();
          resolve(answer);
        });
      }),
  });
}

const invoked = process.argv[1] ? path.resolve(process.argv[1]) : "";
if (invoked.endsWith(path.join("bridge", "cli.ts"))) {
  void main(process.argv.slice(2)).then((result) => {
    if (result) {
      process.stdout.write(`${JSON.stringify(result)}\n`);
      process.exitCode = result.exit_code;
    }
  });
}
