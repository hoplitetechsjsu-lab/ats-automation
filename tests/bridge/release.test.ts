import assert from "node:assert/strict";
import { appendFileSync, chmodSync, existsSync, readFileSync, readdirSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { RELEASE_REPORT_SCHEMA } from "../../src/bridge/contract";
import { validateAgainstSchema } from "../../src/bridge/jsonschema-lite";
import { CONFIRMATION_FILE, RELEASE_FILES, confirmRelease, confirmationPhrase, inspectRelease, type Freshness, type ReleaseReport } from "../../src/bridge/release";
import { runBridge, todayUtc } from "../../src/bridge/run";
import { Fixture, NOW, baseWorld, type World } from "./fixture";

/**
 * Release integrity, staleness and the human confirmation boundary. All data is synthetic. "Real mode" here means the
 * non-synthetic code path (user-approved inputs, today's clock) fed with invented records dated relative to today.
 */
const python = process.env.BRIDGE_PYTHON ?? "python3";
const find = (world: World, id: string) => [...world.registry.bullets, ...world.registry.entry_labels].find((entry) => entry.approval_id === id)!;

async function syntheticRelease(tag = "") {
  const fx = new Fixture();
  const world = baseWorld();
  fx.commit(world);
  const args = fx.args({ q: `q${tag}`, r: `r${tag}` });
  const result = await runBridge(args);
  assert.equal(result.status, "verified", JSON.stringify(result.blocks));
  const freshness: Freshness = { sourceRepo: args.sourceRepo, pinnedRev: args.pinnedRev, liveRef: "refs/heads/main", profileFile: args.profileFile, mappingFile: args.mappingFile, python, maxReleaseAgeDays: 30 };
  return { fx, world, args, release: args.releaseDir, quarantine: args.quarantineDir, freshness };
}

/** A non-synthetic run over invented records whose dates are relative to today, so the real clock and freshness rules apply. */
async function realModeRelease() {
  const fx = new Fixture();
  const world = baseWorld();
  const today = todayUtc();
  for (const id of ["APR-0001", "APR-0005"]) find(world, id).as_of = today;
  for (const entry of [...world.registry.bullets, ...world.registry.entry_labels]) entry.approved_on = today;
  for (const record of Object.values(world.records)) record.last_updated = today;
  fx.commit(world);
  for (const name of ["profile.yaml", "mapping.yaml"]) {
    const file = path.join(fx.inputs, name);
    writeFileSync(file, readFileSync(file, "utf8").replace("synthetic-test", "user-approved").replace(/approved_on: "[0-9-]+"/, `approved_on: "${today}"`));
  }
  const args = { ...fx.args({ q: "rq", r: "rr" }), synthetic: false, now: today };
  const result = await runBridge(args);
  assert.equal(result.status, "verified", JSON.stringify(result.blocks) + JSON.stringify(result.eligibility?.rejected));
  assert.equal(result.release_state, "verified_pending_human_review");
  const freshness: Freshness = { sourceRepo: args.sourceRepo, pinnedRev: args.pinnedRev, liveRef: "refs/heads/main", profileFile: args.profileFile, mappingFile: args.mappingFile, python, maxReleaseAgeDays: 30 };
  return { fx, world, args, release: args.releaseDir, quarantine: args.quarantineDir, freshness };
}

const codes = (report: ReleaseReport) => report.blocks.map((block) => block.code);
const human = (typed?: string, interactive = true) => ({ interactive, ask: async (_summary: string, phrase: string) => typed ?? phrase });

describe("inspect-release: integrity and the stable consumer contract", () => {
  it("describes a verified synthetic release deterministically, without any résumé text, and matches the published schema", async () => {
    const a = await syntheticRelease("1");
    const b = await syntheticRelease("2");
    const ra = await inspectRelease({ releaseDir: a.release, python });
    const rb = await inspectRelease({ releaseDir: b.release, python });
    assert.equal(ra.status, "verified", JSON.stringify(ra.blocks));
    assert.equal(ra.exit_code, 0);
    assert.equal(ra.release_state, "synthetic_verified_not_for_submission");
    assert.equal(ra.synthetic, true);
    assert.equal(ra.human_confirmed, false);
    assert.equal(ra.fresh, null, "freshness is unknown unless asked for");
    assert.equal(ra.release_id, rb.release_id, "identical inputs release identical bytes and therefore the same release id");
    assert.deepEqual(ra.files, rb.files);
    assert.deepEqual(validateAgainstSchema(RELEASE_REPORT_SCHEMA, JSON.parse(JSON.stringify(ra))), []);
    const text = JSON.stringify(ra);
    for (const forbidden of ["Pat Example", "pat@example.com", "sandboxing layer", "Fictional Labs", "Remoteville"]) assert.ok(!text.includes(forbidden), `report must not contain ${forbidden}`);
    assert.equal(ra.counts.rendered, ra.ids.rendered_approval_ids.length);
  });

  it("is read-only: inspecting does not change a byte or add a file", async () => {
    const r = await syntheticRelease("ro");
    const before = RELEASE_FILES.map((name) => readFileSync(path.join(r.release, name)));
    await inspectRelease({ releaseDir: r.release, quarantineDir: r.quarantine, python, freshness: r.freshness });
    assert.deepEqual(readdirSync(r.release).sort(), [...RELEASE_FILES].sort());
    RELEASE_FILES.forEach((name, index) => assert.ok(readFileSync(path.join(r.release, name)).equals(before[index])));
  });

  const tamper: [string, (dir: string) => void, string][] = [
    ["a flipped byte in resume.pdf", (dir) => appendFileSync(path.join(dir, "resume.pdf"), "\n%tampered"), "RELEASE_TAMPERED"],
    ["an edited resume.html", (dir) => appendFileSync(path.join(dir, "resume.html"), "<!-- x -->"), "RELEASE_TAMPERED"],
    ["an edited provenance ledger", (dir) => writeFileSync(path.join(dir, "provenance-ledger.json"), "[]"), "RELEASE_TAMPERED"],
    ["an edited omission ledger", (dir) => writeFileSync(path.join(dir, "omission-ledger.json"), '[{"approval_id":"APR-9999"}]'), "RELEASE_TAMPERED"],
    ["a manifest that claims a different rendered set", (dir) => {
      const file = path.join(dir, "run-manifest.json");
      const manifest = JSON.parse(readFileSync(file, "utf8"));
      manifest.rendered_approval_ids = [...manifest.rendered_approval_ids, "APR-9999"];
      writeFileSync(file, JSON.stringify(manifest, null, 2));
    }, "RELEASE_TAMPERED"],
    ["a verifier report that failed", (dir) => {
      const file = path.join(dir, "verifier-report.json");
      const report = JSON.parse(readFileSync(file, "utf8"));
      report.status = "fail";
      writeFileSync(file, JSON.stringify(report));
    }, "RELEASE_TAMPERED"],
    ["a malformed manifest", (dir) => writeFileSync(path.join(dir, "run-manifest.json"), "{not json"), "RELEASE_MANIFEST"],
    ["a manifest that contradicts its synthetic flag", (dir) => {
      const file = path.join(dir, "run-manifest.json");
      const manifest = JSON.parse(readFileSync(file, "utf8"));
      manifest.release_state = "verified_pending_human_review";
      writeFileSync(file, JSON.stringify(manifest));
    }, "RELEASE_MANIFEST"],
    ["an extra file dropped into the directory", (dir) => writeFileSync(path.join(dir, "notes.txt"), "extra"), "RELEASE_FILES"],
    ["a missing file", (dir) => unlinkSync(path.join(dir, "page-1.png")), "RELEASE_FILES"],
    ["a symlink in place of a document", (dir) => {
      unlinkSync(path.join(dir, "resume.html"));
      symlinkSync(path.join(dir, "resume.pdf"), path.join(dir, "resume.html"));
    }, "RELEASE_FILES"],
  ];
  for (const [label, mutate, code] of tamper) {
    it(`rejects ${label} and reports no usable state`, async () => {
      const r = await syntheticRelease();
      mutate(r.release);
      const report = await inspectRelease({ releaseDir: r.release, python });
      assert.equal(report.status, "blocked", JSON.stringify(report.checks));
      assert.equal(report.exit_code, 2);
      assert.ok(codes(report).includes(code), `expected ${code}, got ${codes(report)}`);
      assert.equal(report.release_state, "not_released");
      assert.equal(report.human_confirmed, false);
    });
  }

  it("fails cleanly (exit 2, not a crash) for a missing release directory", async () => {
    const r = await syntheticRelease();
    const report = await inspectRelease({ releaseDir: path.join(r.fx.out, "does-not-exist"), python });
    assert.equal(report.exit_code, 2);
    assert.deepEqual(codes(report), ["RELEASE_FILES"]);
  });

  it("proves release equals quarantine, and detects a quarantine that differs", async () => {
    const r = await syntheticRelease();
    const ok = await inspectRelease({ releaseDir: r.release, quarantineDir: r.quarantine, python });
    assert.equal(ok.status, "verified", JSON.stringify(ok.blocks));
    assert.equal(ok.checks.find((c) => c.id === "quarantine-equivalence")?.status, "pass");
    appendFileSync(path.join(r.quarantine, "compile/resume.html"), "<!-- drift -->");
    const bad = await inspectRelease({ releaseDir: r.release, quarantineDir: r.quarantine, python });
    assert.ok(codes(bad).includes("RELEASE_TAMPERED"));
  });
});

describe("inspect-release: stale-output prevention", () => {
  it("is fresh when evidence and approved inputs are unchanged", async () => {
    const r = await syntheticRelease();
    const report = await inspectRelease({ releaseDir: r.release, python, freshness: r.freshness });
    assert.equal(report.status, "verified", JSON.stringify(report.blocks));
    assert.equal(report.fresh, true);
  });

  it("goes stale when a later revocation lands, even though the released bytes are intact", async () => {
    const r = await syntheticRelease();
    Object.assign(find(r.world, "APR-0004"), { status: "revoked", revoked_on: "2026-01-29", revocation_reason: "synthetic revocation" });
    r.fx.commit(r.world, "revoke after release");
    const report = await inspectRelease({ releaseDir: r.release, python, freshness: r.freshness });
    assert.ok(codes(report).includes("STALE_RELEASE"), JSON.stringify(report.checks));
    assert.equal(report.fresh, false);
    assert.equal(report.release_state, "not_released");
  });

  it("goes stale when the approved profile or mapping changes", async () => {
    const r = await syntheticRelease();
    appendFileSync(r.freshness.profileFile, "# re-approved\n");
    const report = await inspectRelease({ releaseDir: r.release, python, freshness: r.freshness });
    assert.ok(codes(report).includes("STALE_RELEASE"));
  });

  it("goes stale when pointed at a different pinned revision", async () => {
    const r = await syntheticRelease();
    const next = r.fx.commit(r.world, "unrelated commit");
    const report = await inspectRelease({ releaseDir: r.release, python, freshness: { ...r.freshness, pinnedRev: next } });
    assert.ok(codes(report).includes("STALE_RELEASE"));
  });

  it("expires once it is older than the allowed age, even if nothing else changed", async () => {
    const r = await realModeRelease();
    const ok = await inspectRelease({ releaseDir: r.release, python, freshness: r.freshness });
    assert.equal(ok.status, "verified", JSON.stringify(ok.blocks));
    // The release was generated today (age 0); an allowance below zero models "older than allowed" without a fake clock.
    const old = await inspectRelease({ releaseDir: r.release, python, freshness: { ...r.freshness, maxReleaseAgeDays: -1 } });
    assert.ok(codes(old).includes("RELEASE_EXPIRED"), JSON.stringify(old.checks));
    assert.equal(old.fresh, false);
  });
});

describe("confirm-release: the human boundary", () => {
  it("refuses synthetic releases outright", async () => {
    const r = await syntheticRelease();
    const report = await confirmRelease({ releaseDir: r.release, python, freshness: r.freshness }, human());
    assert.ok(codes(report).includes("CONFIRM_SYNTHETIC"));
    assert.ok(!existsSync(path.join(r.release, CONFIRMATION_FILE)));
  });

  it("refuses without the evidence arguments needed to rule out staleness", async () => {
    const r = await syntheticRelease();
    const report = await confirmRelease({ releaseDir: r.release, python }, human());
    assert.ok(codes(report).includes("ARGS"));
    assert.equal(report.exit_code, 2);
  });

  it("a non-interactive caller (an agent or a script) can never confirm", async () => {
    const r = await realModeRelease();
    const report = await confirmRelease({ releaseDir: r.release, python, freshness: r.freshness }, human(undefined, false));
    assert.ok(codes(report).includes("CONFIRM_NEEDS_HUMAN"), JSON.stringify(report.blocks));
    assert.ok(!existsSync(path.join(r.release, CONFIRMATION_FILE)));
    assert.equal(report.release_state, "not_released");
  });

  it("a wrong or generic phrase records nothing", async () => {
    const r = await realModeRelease();
    for (const typed of ["yes", "CONFIRM RELEASE", "CONFIRM RELEASE 000000000000", ""]) {
      const report = await confirmRelease({ releaseDir: r.release, python, freshness: r.freshness }, human(typed));
      assert.ok(codes(report).includes("CONFIRM_REJECTED"), typed);
    }
    assert.ok(!existsSync(path.join(r.release, CONFIRMATION_FILE)));
  });

  it("records a confirmation bound to the exact bytes, which then inspects as human_confirmed", async () => {
    const r = await realModeRelease();
    const pending = await inspectRelease({ releaseDir: r.release, python, freshness: r.freshness });
    assert.equal(pending.status, "verified", JSON.stringify(pending.blocks));
    assert.equal(pending.release_state, "verified_pending_human_review");
    assert.equal(pending.human_confirmed, false);
    const asked: string[] = [];
    const done = await confirmRelease({ releaseDir: r.release, python, freshness: r.freshness }, { interactive: true, ask: async (summary, phrase) => (asked.push(summary), phrase) });
    assert.equal(done.status, "verified", JSON.stringify(done.blocks));
    assert.equal(done.release_state, "human_confirmed");
    assert.equal(done.human_confirmed, true);
    assert.match(asked[0], new RegExp(done.files["resume.pdf"]), "the person is shown the hash of the PDF they are confirming");
    assert.ok(!asked[0].includes("Pat Example"), "the prompt carries no résumé text");
    const mode = (await import("node:fs")).statSync(path.join(r.release, CONFIRMATION_FILE)).mode & 0o777;
    assert.equal(mode, 0o600);
    assert.equal(done.release_id, pending.release_id);
    assert.deepEqual(validateAgainstSchema(RELEASE_REPORT_SCHEMA, JSON.parse(JSON.stringify(done))), []);
    const again = await confirmRelease({ releaseDir: r.release, python, freshness: r.freshness }, human());
    assert.ok(codes(again).includes("ALREADY_CONFIRMED"));
  });

  it("a confirmation does not survive any change to the confirmed bytes", async () => {
    const r = await realModeRelease();
    await confirmRelease({ releaseDir: r.release, python, freshness: r.freshness }, human());
    appendFileSync(path.join(r.release, "omission-ledger.json"), " ");
    const report = await inspectRelease({ releaseDir: r.release, python });
    assert.equal(report.status, "blocked");
    assert.equal(report.human_confirmed, false);
    assert.ok(codes(report).includes("RELEASE_TAMPERED") || codes(report).includes("CONFIRMATION_INVALID"));
  });

  it("a forged or copied confirmation is rejected", async () => {
    const a = await realModeRelease();
    await confirmRelease({ releaseDir: a.release, python, freshness: a.freshness }, human());
    const good = JSON.parse(readFileSync(path.join(a.release, CONFIRMATION_FILE), "utf8"));
    const forged = { ...good, release_id: "0".repeat(64) };
    chmodSync(path.join(a.release, CONFIRMATION_FILE), 0o600);
    writeFileSync(path.join(a.release, CONFIRMATION_FILE), JSON.stringify(forged));
    const bad = await inspectRelease({ releaseDir: a.release, python });
    assert.ok(codes(bad).includes("CONFIRMATION_INVALID"));
    const wrongPhrase = { ...good, phrase_sha256: "1".repeat(64) };
    writeFileSync(path.join(a.release, CONFIRMATION_FILE), JSON.stringify(wrongPhrase));
    assert.ok(codes(await inspectRelease({ releaseDir: a.release, python })).includes("CONFIRMATION_INVALID"));
    assert.equal(confirmationPhrase(good.release_id).length, "CONFIRM RELEASE ".length + 12);
  });

  it("refuses to confirm once the evidence has moved on (revocation after release)", async () => {
    const r = await realModeRelease();
    Object.assign(find(r.world, "APR-0004"), { status: "revoked", revoked_on: todayUtc(), revocation_reason: "synthetic revocation" });
    r.fx.commit(r.world, "revoke after release");
    const report = await confirmRelease({ releaseDir: r.release, python, freshness: r.freshness }, human());
    assert.ok(codes(report).includes("STALE_RELEASE"), JSON.stringify(report.checks));
    assert.ok(!existsSync(path.join(r.release, CONFIRMATION_FILE)));
  });
});

describe("CLI surface for release commands", () => {
  it("inspect-release prints exactly one schema-valid JSON document and exits 0", async () => {
    const { main } = await import("../../src/bridge/cli");
    const r = await syntheticRelease();
    const report = (await main(["inspect-release", "--release-dir", r.release, "--python", python])) as ReleaseReport;
    assert.equal(report.exit_code, 0, JSON.stringify(report.blocks));
    assert.deepEqual(validateAgainstSchema(RELEASE_REPORT_SCHEMA, JSON.parse(JSON.stringify(report))), []);
  });

  it("a partial staleness argument set is a usage error, never a silently skipped check", async () => {
    const { main } = await import("../../src/bridge/cli");
    const r = await syntheticRelease();
    const report = (await main(["inspect-release", "--release-dir", r.release, "--source-repo", r.args.sourceRepo])) as ReleaseReport;
    assert.equal(report.exit_code, 1);
    assert.equal(report.blocks[0].code, "USAGE");
    const missingDir = (await main(["inspect-release"])) as ReleaseReport;
    assert.equal(missingDir.exit_code, 1);
  });

  it("confirm-release from a non-terminal (as an agent would run it) exits 2 and writes nothing", async () => {
    const { main } = await import("../../src/bridge/cli");
    const r = await realModeRelease();
    const a = r.args;
    const report = (await main(["confirm-release", "--release-dir", r.release, "--source-repo", a.sourceRepo, "--pinned-rev", a.pinnedRev, "--profile-file", a.profileFile, "--mapping-file", a.mappingFile, "--python", python])) as ReleaseReport;
    assert.equal(report.exit_code, 2, JSON.stringify(report));
    assert.ok(codes(report).includes("CONFIRM_NEEDS_HUMAN"));
    assert.ok(!existsSync(path.join(r.release, CONFIRMATION_FILE)));
    const noEvidence = (await main(["confirm-release", "--release-dir", r.release])) as ReleaseReport;
    assert.equal(noEvidence.exit_code, 1);
  });
});

describe("BRIDGE_GIT", () => {
  it("accepts an absolute git path and refuses a relative one, failing closed", async () => {
    const { validateSource } = await import("../../src/bridge/run");
    const fx = new Fixture();
    fx.commit(baseWorld());
    const previous = process.env.BRIDGE_GIT;
    try {
      process.env.BRIDGE_GIT = "/usr/bin/git";
      assert.equal(validateSource(fx.args()).status, "verified");
      process.env.BRIDGE_GIT = "git";
      const refused = validateSource(fx.args());
      assert.equal(refused.exit_code, 2);
      assert.equal(refused.status, "blocked", "a relative git path must fail closed, whichever block reports it");
    } finally {
      if (previous === undefined) delete process.env.BRIDGE_GIT;
      else process.env.BRIDGE_GIT = previous;
    }
    assert.equal(NOW, "2026-02-01");
  });
});
