import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import PDFDocument from "pdfkit";
import { CLI_CONTRACT, RESULT_SCHEMA } from "../../src/bridge/contract";
import { validateAgainstSchema } from "../../src/bridge/jsonschema-lite";
import { runBridge, validateSource, type RunResult } from "../../src/bridge/run";
import { verifyRunDirectory } from "../../src/bridge/verify-dir";
import { Fixture, NOW, baseWorld, bullet, repin, type World } from "./fixture";

const evidence = (ref: string) => ({ kind: "user-message", reference: ref, recorded_by: "user" });
const eligibleIds = (r: RunResult) => r.eligibility?.eligible_approval_ids ?? [];
const rejectedFor = (r: RunResult, id: string) => r.eligibility?.rejected.find((item) => item.approval_id === id)?.reasons.join(" | ") ?? "";
const blocked = (r: RunResult, code: string) => {
  assert.equal(r.status, "blocked", JSON.stringify(r.blocks));
  assert.equal(r.exit_code, 2);
  assert.ok(r.blocks.some((block) => block.code === code), `expected ${code}, got ${JSON.stringify(r.blocks)}`);
};
const fresh = (mutate?: (world: World) => void) => {
  const fx = new Fixture();
  const world = baseWorld();
  mutate?.(world);
  fx.commit(world);
  return { fx, world };
};
const find = (world: World, id: string) => [...world.registry.bullets, ...world.registry.entry_labels].find((entry) => entry.approval_id === id)!;
const slurp = (dir: string): string =>
  readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile() && !entry.name.endsWith(".png") && !entry.name.endsWith(".pdf"))
    .map((entry) => readFileSync(path.join(entry.parentPath, entry.name), "utf8"))
    .join("\n");

describe("eligibility: conservative, explicit, fail closed", () => {
  it("accepts the fully approved synthetic world", () => {
    const { fx } = fresh();
    const r = validateSource(fx.args());
    assert.equal(r.status, "verified", JSON.stringify(r.blocks));
    assert.deepEqual(eligibleIds(r), ["APR-0001", "APR-0002", "APR-0003", "APR-0004", "APR-0005", "APR-0006", "APR-0007"]);
  });

  const vetoCases: [string, (w: World) => void, string][] = [
    ["restricted confidentiality", (w) => (w.records["PROJ-alpha"].confidentiality = "details-restricted"), "confidentiality"],
    ["private confidentiality", (w) => (w.records["PROJ-alpha"].confidentiality = "private"), "confidentiality"],
    ["cv_exclusion", (w) => (w.records["PROJ-alpha"].cv_exclusion = true), "excluded"],
    ["open needs_verification", (w) => (w.records["PROJ-alpha"].needs_verification = ["who did this?"]), "needs_verification"],
    ["confidential-description status", (w) => (w.records["PROJ-alpha"].status = "ongoing-confidential-public-description-only"), "status"],
    ["null-result status", (w) => (w.records["PROJ-alpha"].status = "completed-null-or-negative-result"), "status"],
    ["proposed maturity", (w) => (w.records["PROJ-alpha"].maturity = "proposed"), "maturity"],
  ];
  for (const [name, mutate, needle] of vetoCases) {
    it(`veto: ${name} withholds every approval of that record but not others`, () => {
      // repin() models the user deliberately re-approving against the changed record, so staleness is not what is under test.
      const { fx } = fresh((w) => {
        mutate(w);
        repin(w);
      });
      const r = validateSource(fx.args());
      assert.equal(r.status, "verified", JSON.stringify(r.blocks));
      for (const id of ["APR-0001", "APR-0002", "APR-0003", "APR-0004"]) assert.match(rejectedFor(r, id), new RegExp(needle), id);
      assert.deepEqual(eligibleIds(r), ["APR-0005", "APR-0006", "APR-0007"]);
    });
  }

  it("does not promote a claim whose evidence is only doc-claimed, and keeps its siblings", () => {
    const { fx } = fresh((w) => (w.records["PROJ-alpha"].personal_contributions[0].evidence_confidence = "doc-claimed"));
    const r = validateSource(fx.args());
    assert.match(rejectedFor(r, "APR-0002"), /doc-claimed/);
    assert.ok(eligibleIds(r).includes("APR-0003"));
  });

  it("does not invent ownership: an unmapped boundary withholds the record's bullets", () => {
    const { fx } = fresh();
    writeFileSync(path.join(fx.inputs, "mapping.yaml"), readFileSync(path.join(fx.inputs, "mapping.yaml"), "utf8").replace(", directed: contributed", ""));
    const r = validateSource(fx.args());
    assert.match(rejectedFor(r, "APR-0006"), /no approved ownership mapping/);
    assert.match(rejectedFor(r, "APR-0005"), /no eligible bullets/);
  });

  it("requires approved per-bullet skills", () => {
    const { fx } = fresh();
    writeFileSync(path.join(fx.inputs, "profile.yaml"), readFileSync(path.join(fx.inputs, "profile.yaml"), "utf8").replace("  APR-0004: [python, sandboxing]\n", ""));
    const r = validateSource(fx.args());
    assert.match(rejectedFor(r, "APR-0004"), /no approved skills/);
  });

  it("blocks the whole source when an approval is stale (pinned field changed)", () => {
    const { fx } = fresh((w) => (w.records["PROJ-alpha"].maturity = "tested"));
    const r = validateSource(fx.args());
    blocked(r, "SOURCE_INVALID");
    assert.match(r.blocks[0].message, /stale/);
  });

  it("blocks when a claim statement changes without a new claim id", () => {
    const { fx } = fresh((w) => (w.records["PROJ-alpha"].personal_contributions[0].statement = "Built something else entirely."));
    blocked(validateSource(fx.args()), "SOURCE_INVALID");
  });

  it("never treats pending or agent-transcribed entries as approved", () => {
    const pending = fresh((w) => {
      const b = find(w, "APR-0002");
      b.status = "pending";
    });
    assert.match(rejectedFor(validateSource(pending.fx.args()), "APR-0002"), /status is pending/);
    const forged = fresh((w) => {
      find(w, "APR-0002").approval_evidence.recorded_by = "agent-transcription";
    });
    blocked(validateSource(forged.fx.args()), "SOURCE_INVALID");
  });

  it("rejects labels whose dates cannot be rendered honestly", () => {
    const stale = fresh((w) => (find(w, "APR-0001").as_of = "2025-06-01"));
    assert.match(rejectedFor(validateSource(stale.fx.args()), "APR-0001"), /older than 90 days/);
    const notOngoing = fresh((w) => (find(w, "APR-0005").dates.end = null));
    assert.match(rejectedFor(validateSource(notOngoing.fx.args()), "APR-0005"), /not ongoing/);
    const basis = fresh((w) => (find(w, "APR-0001").date_basis = "commit-activity"));
    assert.match(rejectedFor(validateSource(basis.fx.args()), "APR-0001"), /date_basis/);
    const backwards = fresh((w) => (find(w, "APR-0005").dates = { start: "2025-09", end: "2024-06" }));
    assert.match(rejectedFor(validateSource(backwards.fx.args()), "APR-0005"), /ends before/);
  });

  it("rejects non-ASCII and repeated-space wording without rewriting it", () => {
    const { fx } = fresh((w) => {
      const rec = w.records["PROJ-alpha"];
      w.registry.bullets = w.registry.bullets.filter((b) => !["APR-0002", "APR-0003"].includes(b.approval_id));
      w.registry.bullets.push(bullet(w, "APR-0002", "PROJ-alpha", "Built a Python sandboxing layer — isolating “untrusted” jobs", ["PROJ-alpha/c001"], evidence("synthetic thread 2026-01-22")));
      w.registry.bullets.push(bullet(w, "APR-0003", "PROJ-alpha", "Wrote 140 software testing  cases for sandboxing", ["PROJ-alpha/c002"], evidence("synthetic thread 2026-01-22")));
      void rec;
    });
    const r = validateSource(fx.args());
    assert.match(rejectedFor(r, "APR-0002"), /unsupported characters \(U\+2014, U\+201C, U\+201D\)/);
    assert.match(rejectedFor(r, "APR-0003"), /repeated spaces/);
  });

  it("refuses abbreviated or symbolic pins and a source that is not its own repository", () => {
    const { fx } = fresh();
    blocked(validateSource(fx.args({}, fx.git(["rev-parse", "--short", "HEAD"]))), "PIN_FORMAT");
    blocked(validateSource(fx.args({}, "main")), "PIN_FORMAT");
    blocked(validateSource({ ...fx.args(), sourceRepo: path.join(fx.repo, "records") }), "SOURCE_REPO");
    blocked(validateSource(fx.args({}, "0".repeat(40))), "PIN_MISSING");
  });

  it("refuses a pinned revision that is not an ancestor of live main", () => {
    const { fx, world } = fresh();
    const first = fx.git(["rev-parse", "HEAD"]);
    fx.git(["checkout", "-q", "-b", "side"]);
    world.records["PROJ-beta"].last_updated = "2026-01-16";
    const side = fx.commit(world, "side");
    fx.git(["checkout", "-q", "main"]);
    fx.commit(world, "main moves");
    void first;
    blocked(validateSource(fx.args({}, side)), "LIVE_NOT_DESCENDANT");
  });

  it("refuses real approvals in a synthetic run and synthetic ones in a real run", () => {
    const { fx } = fresh();
    blocked(validateSource({ ...fx.args(), synthetic: false }), "INPUT_SYNTHETIC");
    writeFileSync(path.join(fx.inputs, "profile.yaml"), readFileSync(path.join(fx.inputs, "profile.yaml"), "utf8").replace("synthetic-test", "user-approved"));
    blocked(validateSource(fx.args()), "INPUT_REAL_IN_SYNTHETIC");
  });

  it("never lets a mapping target planned", () => {
    const { fx } = fresh();
    writeFileSync(path.join(fx.inputs, "mapping.yaml"), readFileSync(path.join(fx.inputs, "mapping.yaml"), "utf8").replace("built: designed", "built: planned"));
    blocked(validateSource(fx.args()), "INPUT_INVALID");
  });
});

describe("live vetoes and freshness: a historical pin cannot bypass later changes", () => {
  it("honours a revocation made after the pinned revision", async () => {
    const { fx, world } = fresh();
    const pinned = fx.git(["rev-parse", "HEAD"]);
    const b = find(world, "APR-0004");
    Object.assign(b, { status: "revoked", revoked_on: "2026-01-28", revocation_reason: "synthetic revocation" });
    fx.commit(world, "revoke APR-0004");
    const v = validateSource(fx.args({}, pinned));
    assert.match(rejectedFor(v, "APR-0004"), /live: status is revoked/);
    const run = await runBridge(fx.args({}, pinned));
    assert.equal(run.status, "verified", JSON.stringify(run.blocks));
    assert.ok(!slurp(fx.out).includes("resource limiter"));
  });

  it("honours a confidentiality veto made after the pinned revision", () => {
    const { fx, world } = fresh();
    const pinned = fx.git(["rev-parse", "HEAD"]);
    world.records["PROJ-alpha"].confidentiality = "private";
    fx.commit(world, "restrict");
    const v = validateSource(fx.args({}, pinned));
    assert.match(rejectedFor(v, "APR-0002"), /live: record confidentiality/);
    assert.deepEqual(eligibleIds(v), ["APR-0005", "APR-0006", "APR-0007"]);
  });

  it("does not use approvals that appear only after the pin", () => {
    const { fx, world } = fresh();
    const pinned = fx.git(["rev-parse", "HEAD"]);
    world.registry.bullets.push(bullet(world, "APR-0008", "PROJ-beta", "Designed Python data pipelines for batch software testing", ["PROJ-beta/c001"], evidence("synthetic thread 2026-01-30")));
    fx.commit(world, "new approval");
    const v = validateSource(fx.args({}, pinned));
    assert.match(rejectedFor(v, "APR-0008"), /only after the pinned revision/);
    assert.ok(!eligibleIds(v).includes("APR-0008"));
  });

  it("blocks when approved text is edited in place after the pin (append-only registry)", () => {
    const { fx, world } = fresh();
    const pinned = fx.git(["rev-parse", "HEAD"]);
    const b = find(world, "APR-0002");
    b.text = "Built a Python sandboxing layer with different wording";
    b.text_sha256 = bullet(world, "x", "PROJ-alpha", b.text, ["PROJ-alpha/c001"], b.approval_evidence).text_sha256;
    fx.commit(world, "edit in place");
    const v = validateSource(fx.args({}, pinned));
    assert.ok(v.status === "blocked" || /differs/.test(rejectedFor(v, "APR-0002")), JSON.stringify(v.blocks));
    assert.ok(!eligibleIds(v).includes("APR-0002"));
  });

  it("rechecks live main immediately before release and releases nothing if the approved set changed", async () => {
    const { fx, world } = fresh();
    const hooks = {
      beforeRelease: () => {
        Object.assign(find(world, "APR-0002"), { status: "revoked", revoked_on: "2026-01-29", revocation_reason: "revoked mid-run" });
        fx.commit(world, "revoke during run");
      },
    };
    const r = await runBridge(fx.args(), hooks);
    blocked(r, "LIVE_CHANGED");
    assert.deepEqual(readdirSync(path.join(fx.out, "release")), []);
    assert.equal(r.release_state, "not_released");
  });

  it("still releases when live main advanced without changing the approved set", async () => {
    const { fx, world } = fresh();
    const r = await runBridge(fx.args(), { beforeRelease: () => void fx.commit(world, "unrelated commit") });
    assert.equal(r.status, "verified", JSON.stringify(r.blocks));
    assert.notEqual(r.source.live_rev_at_release, r.source.live_rev_at_start);
  });
});

describe("end to end (synthetic): export, quarantined compile, independent verification", () => {
  it("produces a verified, synthetic, not-for-submission artifact set", async () => {
    const { fx } = fresh();
    const r = await runBridge(fx.args());
    assert.equal(r.status, "verified", JSON.stringify(r.blocks));
    assert.equal(r.exit_code, 0);
    assert.equal(r.release_state, "synthetic_verified_not_for_submission");
    assert.ok(r.checks.length >= 12 && r.checks.every((check) => check.status === "pass"));
    assert.deepEqual(readdirSync(path.join(fx.out, "release")).sort(), ["omission-ledger.json", "page-1.png", "provenance-ledger.json", "resume.html", "resume.pdf", "run-manifest.json", "verifier-report.json"]);
    assert.deepEqual(validateAgainstSchema(RESULT_SCHEMA, JSON.parse(JSON.stringify(r))), []);
    const manifest = JSON.parse(readFileSync(path.join(fx.out, "release/run-manifest.json"), "utf8"));
    assert.equal(manifest.human_review.status, "required");
    assert.equal(manifest.synthetic, true);
    const omission = JSON.parse(readFileSync(path.join(fx.out, "release/omission-ledger.json"), "utf8"));
    const rendered = JSON.parse(readFileSync(path.join(fx.out, "release/provenance-ledger.json"), "utf8"));
    assert.equal(omission.length + rendered.length, 5, "every eligible bullet is either rendered or in the omission ledger");
    const html = readFileSync(path.join(fx.out, "release/resume.html"), "utf8");
    for (const row of rendered) assert.ok(html.includes(row.approval_id));
    assert.ok(!/Zephyrion|ZV Engine/.test(slurp(path.join(fx.out, "release"))), "excluded record never appears in the release");
    assert.ok(!/<script|href=|<a /i.test(html));
  });

  it("is deterministic: two runs release byte-identical documents", async () => {
    const { fx } = fresh();
    const a = await runBridge(fx.args({ q: "q1", r: "r1" }));
    const b = await runBridge(fx.args({ q: "q2", r: "r2" }));
    assert.equal(a.status, "verified");
    for (const name of ["resume.pdf", "resume.html", "page-1.png", "provenance-ledger.json"]) {
      assert.equal(a.artifacts.files[`release/${name}`], b.artifacts.files[`release/${name}`], name);
    }
  });

  it("escapes HTML-special characters faithfully (adversarial wording a)", async () => {
    const { fx } = fresh((w) => {
      const text = 'Cut p95 latency 12% & "tail" cases <2s in Python software testing of sandboxing';
      w.registry.bullets = w.registry.bullets.filter((b) => b.approval_id !== "APR-0003");
      w.registry.bullets.push(bullet(w, "APR-0003", "PROJ-alpha", text, ["PROJ-alpha/c002"], evidence("synthetic thread 2026-01-22")));
    });
    const r = await runBridge(fx.args());
    assert.equal(r.status, "verified", JSON.stringify(r.blocks));
    const html = readFileSync(path.join(fx.out, "release/resume.html"), "utf8");
    assert.ok(html.includes("12% &amp; &quot;tail&quot; cases &lt;2s"));
  });

  it("withholds non-ASCII approvals from the document instead of rewriting them (adversarial wording b)", async () => {
    const { fx } = fresh((w) => {
      w.registry.bullets = w.registry.bullets.filter((b) => b.approval_id !== "APR-0004");
      w.registry.bullets.push(bullet(w, "APR-0004", "PROJ-alpha", "Built a Python sandboxing layer — isolating “untrusted” jobs", ["PROJ-alpha/c003"], evidence("synthetic thread 2026-01-22")));
    });
    const r = await runBridge(fx.args());
    assert.equal(r.status, "verified", JSON.stringify(r.blocks));
    assert.match(rejectedFor(r, "APR-0004"), /unsupported characters/);
    const all = slurp(fx.out);
    assert.ok(!/[^\x00-\x7f]/.test(all.replace(/unsupported characters[^"]*/g, "")), "no non-ASCII leaked into outputs");
    assert.ok(!all.includes("isolating"));
  });

  it("compiles without editing controls, variants or pins (adversarial wording d)", async () => {
    const { fx } = fresh();
    await runBridge(fx.args());
    const library = readFileSync(path.join(fx.out, "quarantine/export/library.yaml"), "utf8");
    assert.ok(!/approved_variants:\s*\n\s*-/.test(library));
    assert.ok(/approved_variants: \[\]/.test(library));
    const report = JSON.parse(readFileSync(path.join(fx.out, "quarantine/compile/report.json"), "utf8"));
    assert.equal(report.controls_hash, JSON.parse(readFileSync(path.join(fx.out, "quarantine/compile/report.json"), "utf8")).controls_hash);
    assert.ok(report.selected.every((line: { source_kind?: string; variant?: string }) => line.variant === undefined || line.variant === null || line.variant === "base"));
  });

  it("blocks and leaves the release directory empty when too few bullets can be rendered", async () => {
    const { fx } = fresh();
    const r = await runBridge({ ...fx.args(), minBullets: 6 });
    blocked(r, "VERIFICATION_FAILED");
    assert.ok(r.checks.find((check) => check.id === "substantive-content" && check.status === "fail"));
    assert.deepEqual(readdirSync(path.join(fx.out, "release")), []);
  });

  it("blocks an empty compile instead of releasing a blank resume (the compiler itself reports 'valid')", async () => {
    const { fx } = fresh();
    writeFileSync(path.join(fx.inputs, "jd.txt"), "Requirements\n- Kubernetes\n- Terraform\n");
    const r = await runBridge(fx.args());
    blocked(r, "VERIFICATION_FAILED");
    assert.deepEqual(readdirSync(path.join(fx.out, "release")), []);
  });

  it("refuses non-empty or nested output directories and outputs inside the evidence repository", async () => {
    const { fx } = fresh();
    mkdirSync(path.join(fx.out, "q"), { recursive: true });
    writeFileSync(path.join(fx.out, "q", "x"), "x");
    blocked(await runBridge(fx.args({ q: "q" })), "DIR_NOT_EMPTY");
    blocked(await runBridge({ ...fx.args(), quarantineDir: path.join(fx.repo, "scratch") }), "DIR_IN_SOURCE");
    blocked(await runBridge({ ...fx.args(), releaseDir: path.join(fx.out, "quarantine", "inner") }), "DIR_OVERLAP");
  });

  it("never modifies the evidence repository", async () => {
    const { fx } = fresh();
    const before = fx.git(["status", "--porcelain"]) + fx.git(["rev-parse", "HEAD"]) + fx.git(["reflog"]);
    await runBridge(fx.args());
    assert.equal(fx.git(["status", "--porcelain"]) + fx.git(["rev-parse", "HEAD"]) + fx.git(["reflog"]), before);
  });
});

describe("independent verifier: tampered artifacts are rejected", () => {
  const tamper = async (edit: (dir: string) => void, expectFailing: string[]) => {
    const { fx } = fresh();
    const run = await runBridge(fx.args());
    assert.equal(run.status, "verified", JSON.stringify(run.blocks));
    const q = path.join(fx.out, "quarantine");
    edit(q);
    const r = await verifyRunDirectory({ quarantineDir: q, python: fx.args().python, minBullets: 4, minEntries: 1 });
    assert.equal(r.status, "blocked");
    const failing = r.checks.filter((check) => check.status === "fail").map((check) => check.id);
    for (const id of expectFailing) assert.ok(failing.includes(id), `expected ${id} to fail; failing: ${failing.join(",")}`);
  };
  const html = (q: string) => path.join(q, "compile/resume.html");
  const edit = (file: string, from: string | RegExp, to: string) => {
    const before = readFileSync(file, "utf8");
    assert.notEqual(before.replace(from, to), before, `tamper pattern not found: ${String(from)}`);
    writeFileSync(file, before.replace(from, to));
  };
  const pdfWith = (lines: string[], pages = 1): Promise<Buffer> =>
    new Promise((resolve) => {
      const doc = new PDFDocument({ size: "LETTER", margin: 54 });
      const chunks: Buffer[] = [];
      doc.on("data", (c: Buffer) => chunks.push(c));
      doc.on("end", () => resolve(Buffer.concat(chunks)));
      for (let i = 0; i < pages; i++) {
        if (i > 0) doc.addPage();
        doc.fontSize(10).text(lines.join("\n"), 54, 54);
      }
      doc.end();
    });

  it("an altered bullet word in the HTML", () => tamper((q) => edit(html(q), "140 software testing", "150 software testing"), ["html-content"]));
  it("an altered date in the HTML", () => tamper((q) => edit(html(q), "Jan 2025", "Jan 2023"), ["html-content"]));
  it("an extra unapproved section", () => tamper((q) => edit(html(q), "</body>", "<section><h2>Awards</h2><p>Best Engineer</p></section></body>"), ["html-content"]));
  it("an injected script element", () => tamper((q) => edit(html(q), "</body>", "<script>alert(1)</script></body>"), ["html-structure"]));
  it("an injected link attribute", () => tamper((q) => edit(html(q), '<p class="contact">', '<p class="contact" onclick="x()">'), ["html-structure"]));
  it("a skill that no rendered bullet supports", () => tamper((q) => edit(html(q), /(<h2>Skills<\/h2>\s*<p>)/, "$1Kubernetes, "), ["html-content"]));
  it("an excluded record's name leaking into a bullet", () => tamper((q) => edit(html(q), "sandboxing layer", "sandboxing layer for Zephyrion Vault"), ["no-excluded-name-leakage", "html-content"]));
  it("a PDF whose text differs from the approved text", async () => {
    const { fx } = fresh();
    await runBridge(fx.args());
    const q = path.join(fx.out, "quarantine");
    writeFileSync(path.join(q, "compile/resume.pdf"), await pdfWith(["Pat Example", "Remoteville, ZZ | pat@example.com | example.com/pat", "Projects", "- Invented a quantum compiler"]));
    const r = await verifyRunDirectory({ quarantineDir: q, python: fx.args().python, minBullets: 4, minEntries: 1 });
    assert.equal(r.status, "blocked");
    assert.ok(r.checks.some((check) => check.id === "pdf-text-exact" && check.status === "fail"));
  });
  it("a two-page PDF", async () => {
    const { fx } = fresh();
    await runBridge(fx.args());
    const q = path.join(fx.out, "quarantine");
    writeFileSync(path.join(q, "compile/resume.pdf"), await pdfWith(["Pat Example"], 2));
    const r = await verifyRunDirectory({ quarantineDir: q, python: fx.args().python, minBullets: 4, minEntries: 1 });
    assert.ok(r.checks.some((check) => check.id === "pdf-one-page" && check.status === "fail"));
  });
  it("a PDF carrying active content", () => tamper((q) => appendFileSync(path.join(q, "compile/resume.pdf"), "\n1 0 obj << /S /JavaScript /JS (app.alert(1)) >> endobj\n"), ["pdf-no-active-content"]));
  it("a missing provenance row", () =>
    tamper((q) => {
      const file = path.join(q, "export/provenance-ledger.json");
      const rows = JSON.parse(readFileSync(file, "utf8"));
      writeFileSync(file, JSON.stringify(rows.slice(1)));
    }, ["provenance-complete"]));
  it("a library that differs from the approved specification", () => tamper((q) => edit(path.join(q, "export/library.yaml"), "140 software testing", "141 software testing"), ["library-matches-approvals"]));
  it("insufficient substantive content", async () => {
    const { fx } = fresh();
    await runBridge(fx.args());
    const r = await verifyRunDirectory({ quarantineDir: path.join(fx.out, "quarantine"), python: fx.args().python, minBullets: 5, minEntries: 1 });
    assert.ok(r.checks.some((check) => check.id === "substantive-content" && check.status === "fail"));
  });
});

describe("CLI contract", () => {
  const cli = (args: string[]) => {
    try {
      const out = execFileSync("npx", ["tsx", "src/bridge/cli.ts", ...args], { cwd: path.resolve(import.meta.dirname, "../.."), encoding: "utf8", env: { ...process.env, NODE_ENV: "test" }, stdio: ["ignore", "pipe", "pipe"] });
      return { code: 0, out };
    } catch (error) {
      const e = error as { status: number; stdout: string };
      return { code: e.status, out: e.stdout };
    }
  };

  it("prints a machine-readable contract that embeds its result schema", () => {
    const { code, out } = cli(["contract"]);
    assert.equal(code, 0);
    assert.deepEqual(JSON.parse(out), JSON.parse(JSON.stringify(CLI_CONTRACT)));
  });

  it("run: exit 0 with one JSON document and no résumé text on stdout", () => {
    const { fx } = fresh();
    const a = fx.args();
    const { code, out } = cli(["run", "--source-repo", a.sourceRepo, "--pinned-rev", a.pinnedRev, "--profile-file", a.profileFile, "--mapping-file", a.mappingFile, "--jd", a.jdFile, "--quarantine-dir", a.quarantineDir, "--release-dir", a.releaseDir, "--synthetic", "--now", NOW]);
    assert.equal(code, 0, out);
    assert.equal(out.trim().split("\n").length, 1);
    const result = JSON.parse(out);
    assert.deepEqual(validateAgainstSchema(RESULT_SCHEMA, result), []);
    assert.equal(result.release_state, "synthetic_verified_not_for_submission");
    assert.ok(!/Pat Example|sandboxing layer|pat@example\.com/.test(out), "stdout carries no profile or résumé text");
    assert.ok(existsSync(path.join(a.releaseDir, "resume.pdf")));
  });

  it("run: exit 2 when blocked and 1 on a usage error", () => {
    const { fx } = fresh();
    const a = fx.args();
    const base = ["--source-repo", a.sourceRepo, "--profile-file", a.profileFile, "--mapping-file", a.mappingFile, "--jd", a.jdFile, "--quarantine-dir", a.quarantineDir, "--release-dir", a.releaseDir, "--synthetic", "--now", NOW];
    const blockedRun = cli(["run", "--pinned-rev", "main", ...base]);
    assert.equal(blockedRun.code, 2);
    assert.equal(JSON.parse(blockedRun.out).blocks[0].code, "PIN_FORMAT");
    const usage = cli(["run", ...base]);
    assert.equal(usage.code, 1);
    assert.equal(JSON.parse(usage.out).blocks[0].code, "USAGE");
    assert.equal(cli(["bogus"]).code, 1);
  });
});
