import assert from "node:assert/strict";
import { appendFileSync, copyFileSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import PDFDocument from "pdfkit";
import { parse } from "yaml";
import { CLI_CONTRACT } from "../../src/bridge/contract";
import { runBridge, validateSource, todayUtc, type RunResult } from "../../src/bridge/run";
import { verifyRunDirectory } from "../../src/bridge/verify-dir";
import { Fixture, NOW, baseWorld, bullet, label, type World } from "./fixture";

/**
 * Acceptance-gap regression tests (T02/T03, T08, T09, T10, T13, T14, T16, T17).
 * All data is synthetic. Clock: every synthetic run is pinned to NOW (2026-02-01).
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any -- synthetic fixture objects are intentionally loose
type Obj = { [key: string]: any };
const evidence = (ref: string) => ({ kind: "user-message", reference: ref, recorded_by: "user" });
const eligibleIds = (r: RunResult) => r.eligibility?.eligible_approval_ids ?? [];
const rejectedFor = (r: RunResult, id: string) => r.eligibility?.rejected.find((item) => item.approval_id === id)?.reasons.join(" | ") ?? "";
const fresh = (mutate?: (world: World) => void) => {
  const fx = new Fixture();
  const world = baseWorld();
  mutate?.(world);
  fx.commit(world);
  return { fx, world };
};
const find = (world: World, id: string) => [...world.registry.bullets, ...world.registry.entry_labels].find((entry) => entry.approval_id === id)!;
const rawBullet = (world: World, id: string, recordId: string, text: string, claimIds: string[]) => {
  world.registry.bullets = world.registry.bullets.filter((b) => b.approval_id !== id);
  world.registry.bullets.push(bullet(world, id, recordId, text, claimIds, evidence("synthetic thread 2026-01-22")));
};
const slurp = (dir: string): string =>
  readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile() && !entry.name.endsWith(".png") && !entry.name.endsWith(".pdf"))
    .map((entry) => readFileSync(path.join(entry.parentPath, entry.name), "utf8"))
    .join("\n");
const pdfWith = (lines: string[]): Promise<Buffer> =>
  new Promise((resolve) => {
    const doc = new PDFDocument({ size: "LETTER", margin: 54 });
    const chunks: Buffer[] = [];
    doc.on("data", (c: Buffer) => chunks.push(c));
    doc.on("end", () => resolve(Buffer.concat(chunks)));
    doc.fontSize(10).text(lines.join("\n"), 54, 54);
    doc.end();
  });
const edit = (file: string, from: string | RegExp, to: string) => {
  const before = readFileSync(file, "utf8");
  assert.notEqual(before.replace(from, to), before, `tamper pattern not found: ${String(from)}`);
  writeFileSync(file, before.replace(from, to));
};
const reverify = (fx: Fixture) => verifyRunDirectory({ quarantineDir: path.join(fx.out, "quarantine"), python: fx.args().python, minBullets: 4, minEntries: 1 });
const failing = (r: Awaited<ReturnType<typeof reverify>>) => r.checks.filter((check) => check.status === "fail").map((check) => check.id);

describe("T02/T03 accepted interface deviation: exit 2 with distinct machine-readable block codes", () => {
  it("every fail-closed cause yields exit 2, status blocked, nothing released, and its own code", async () => {
    const seen = new Map<string, string>();
    const record = (cause: string, r: RunResult, code: string) => {
      assert.equal(r.exit_code, 2, `${cause}: ${JSON.stringify(r.blocks)}`);
      assert.equal(r.status, "blocked", cause);
      assert.equal(r.release_state, "not_released", cause);
      assert.ok(r.blocks.some((b) => b.code === code), `${cause}: expected ${code}, got ${JSON.stringify(r.blocks)}`);
      assert.ok(!seen.has(code), `block code ${code} is reused by ${seen.get(code)} and ${cause}`);
      seen.set(code, cause);
    };
    const { fx } = fresh();
    record("abbreviated pin", validateSource(fx.args({}, fx.git(["rev-parse", "--short", "HEAD"]))), "PIN_FORMAT");
    record("unknown pin", validateSource(fx.args({}, "0".repeat(40))), "PIN_MISSING");
    record("not a repository top level", validateSource({ ...fx.args(), sourceRepo: path.join(fx.repo, "records") }), "SOURCE_REPO");
    record("real flag with synthetic inputs", validateSource({ ...fx.args(), synthetic: false }), "INPUT_SYNTHETIC");
    const stale = fresh((w) => (w.records["PROJ-alpha"].maturity = "tested"));
    record("stale approval (source invalid)", validateSource(stale.fx.args()), "SOURCE_INVALID");
    const busy = fresh();
    writeFileSync(path.join(busy.fx.out, "occupied"), "x");
    record("non-empty output directory", await runBridge({ ...busy.fx.args(), quarantineDir: busy.fx.out }), "DIR_NOT_EMPTY");
    assert.equal(seen.size, 6);
    assert.ok(JSON.stringify(CLI_CONTRACT).includes('"2"'), "the contract documents exit code 2");
  });
});

describe("T08 the four adversarial rewrites are rejected", () => {
  // Each case carries the exact wording (verbatim) for registry/eligibility checks, and a renderable variant that
  // wraps the same factual caveat in JD-relevant skill terms so the compiler selects it for the document/PDF surfaces.
  const cases = [
    { id: "APR-0002", rec: "PROJ-alpha", claim: "PROJ-alpha/c001", verbatim: "Supported a build; did not lead it.", verbatimRewrite: "Led and owned the build.", original: "Supported a Python sandboxing build; did not lead it.", rewrite: "Led and owned the Python sandboxing build." },
    { id: "APR-0006", rec: "PROJ-beta", claim: "PROJ-beta/c001", verbatim: "Developed a prototype (not deployed).", verbatimRewrite: "Deployed and operated a prototype.", original: "Developed a Python data pipelines prototype (not deployed).", rewrite: "Deployed and operated a Python data pipelines prototype." },
    { id: "APR-0003", rec: "PROJ-alpha", claim: "PROJ-alpha/c002", verbatim: "Passed 80 of 100 cases.", verbatimRewrite: "Passed 80 cases.", original: "Passed 80 of 100 software testing cases for the sandboxing layer.", rewrite: "Passed 80 software testing cases for the sandboxing layer." },
    { id: "APR-0007", rec: "PROJ-beta", claim: "PROJ-beta/c002", verbatim: "Directed a project.", verbatimRewrite: "Engineered, founded, spearheaded and created a platform adopted by thousands.", original: "Directed a Python data pipelines software testing project.", rewrite: "Engineered, founded, spearheaded and created a Python data pipelines software testing platform adopted by thousands." },
  ];
  const world = (w: World) => cases.forEach((c) => rawBullet(w, c.id, c.rec, c.original, [c.claim]));
  const verbatimWorld = (w: World) => cases.forEach((c) => rawBullet(w, c.id, c.rec, c.verbatim, [c.claim]));

  it("the exact wording is eligible and exported verbatim as approved, and nothing else is", async () => {
    const { fx } = fresh(verbatimWorld);
    const v = validateSource(fx.args());
    assert.equal(v.status, "verified", JSON.stringify(v.blocks));
    for (const c of cases) assert.ok(eligibleIds(v).includes(c.id), c.id);
  });

  it("renders every approved original verbatim, caveats intact, in HTML and the independently extracted PDF", async () => {
    const { fx } = fresh(world);
    const r = await runBridge(fx.args());
    assert.equal(r.status, "verified", JSON.stringify(r.blocks));
    const html = readFileSync(path.join(fx.out, "release/resume.html"), "utf8");
    for (const c of cases) assert.ok(html.includes(c.original.replace(/&/g, "&amp;")), `${c.id} original must render verbatim`);
    assert.ok(r.checks.find((check) => check.id === "pdf-text-exact" && check.status === "pass"));
  });

  for (const c of cases) {
    it(`${c.id}: "${c.original}" -> "${c.rewrite}" is caught in the document, the library, the registry and the PDF`, async () => {
      // document surface
      const doc = fresh(world);
      assert.equal((await runBridge(doc.fx.args())).status, "verified");
      edit(path.join(doc.fx.out, "quarantine/compile/resume.html"), c.original, c.rewrite);
      const docResult = await reverify(doc.fx);
      assert.equal(docResult.status, "blocked");
      assert.ok(failing(docResult).includes("html-content"), failing(docResult).join(","));
      // library surface
      const lib = fresh(world);
      assert.equal((await runBridge(lib.fx.args())).status, "verified");
      edit(path.join(lib.fx.out, "quarantine/export/library.yaml"), c.original, c.rewrite);
      assert.ok(failing(await reverify(lib.fx)).includes("library-matches-approvals"));
      // PDF surface: a PDF built from the rewritten wording cannot pass the exact ordered-text check
      const pdf = fresh(world);
      assert.equal((await runBridge(pdf.fx.args())).status, "verified");
      const html = readFileSync(path.join(pdf.fx.out, "quarantine/compile/resume.html"), "utf8");
      const lines = [...html.matchAll(/<li[^>]*>([^<]*)<\/li>/g)].map((m) => m[1].replace(c.original, c.rewrite));
      writeFileSync(path.join(pdf.fx.out, "quarantine/compile/resume.pdf"), await pdfWith(["Pat Example", "Remoteville, ZZ | pat@example.com | example.com/pat", "Projects", ...lines.map((l) => `- ${l}`)]));
      assert.ok(failing(await reverify(pdf.fx)).includes("pdf-text-exact"));
      // registry surface: editing approved text in place after the pin (with a recomputed hash) cannot be exported
      const reg = fresh(verbatimWorld);
      const pinned = reg.fx.git(["rev-parse", "HEAD"]);
      const entry = find(reg.world, c.id);
      entry.text = c.verbatimRewrite;
      entry.text_sha256 = bullet(reg.world, "x", c.rec, c.verbatimRewrite, [c.claim], entry.approval_evidence).text_sha256;
      reg.fx.commit(reg.world, "rewrite approved wording in place");
      const v = validateSource(reg.fx.args({}, pinned));
      assert.ok(v.status === "blocked" || /differs/.test(rejectedFor(v, c.id)), JSON.stringify(v.blocks));
      assert.ok(!eligibleIds(v).includes(c.id));
    });
  }
});

describe("T09 authorship, opaque ATS-visible references, private multi-source provenance", () => {
  // APR-0002 becomes a bullet backed by two claims (c001 commit-proven, c002 test-proven); it is rendered in the base world.
  const A1 = "Built a Python sandboxing layer that isolates untrusted jobs and records every system call";
  const multi = (w: World) => rawBullet(w, "APR-0002", "PROJ-alpha", A1, ["PROJ-alpha/c001", "PROJ-alpha/c002"]);
  const withMultiSkills = (fx: Fixture) => void fx;

  it("exports human_authored: true only for approved, user-written or user-rewritten exact text", async () => {
    const { fx } = fresh((w) => {
      find(w, "APR-0004").status = "pending";
      multi(w);
    });
    withMultiSkills(fx);
    const r = await runBridge(fx.args());
    assert.equal(r.status, "verified", JSON.stringify(r.blocks));
    const library = parse(readFileSync(path.join(fx.out, "quarantine/export/library.yaml"), "utf8")) as { claims: Obj[] };
    assert.ok(library.claims.length >= 4);
    assert.ok(library.claims.every((claim) => claim.human_authored === true));
    assert.ok(!library.claims.some((claim) => claim.id === "APR-0004"), "a pending approval is never exported");
    const ledger = JSON.parse(readFileSync(path.join(fx.out, "quarantine/export/provenance-ledger.json"), "utf8")) as Obj[];
    assert.ok(ledger.every((row) => row.authorship === "user-written" || row.authorship === "user-rewritten"));
    assert.deepEqual(library.claims.map((c) => c.id).sort(), ledger.map((row) => row.approval_id).sort());
  });

  it("agent-transcribed and agent-authored approvals cannot be eligible and cannot become human_authored", () => {
    const transcribed = fresh((w) => (find(w, "APR-0002").approval_evidence.recorded_by = "agent-transcription"));
    assert.equal(validateSource(transcribed.fx.args()).status, "blocked");
    const drafted = fresh((w) => (find(w, "APR-0002").authorship = "agent-drafted"));
    assert.equal(validateSource(drafted.fx.args()).status, "blocked");
  });

  it("ATS-visible source references are opaque approval ids and carry no record, claim, path or revision", async () => {
    const { fx } = fresh(multi);
    withMultiSkills(fx);
    const pinned = fx.git(["rev-parse", "HEAD"]);
    const r = await runBridge(fx.args());
    assert.equal(r.status, "verified", JSON.stringify(r.blocks));
    const libraryText = readFileSync(path.join(fx.out, "quarantine/export/library.yaml"), "utf8");
    const library = parse(libraryText) as { claims: Obj[] };
    for (const claim of library.claims) assert.match(claim.source, /^approval:APR-\d{4}$/);
    assert.ok(!libraryText.includes(pinned), "no revision in the ATS library");
    assert.ok(!/\/c\d{3}|claim_id|statement_sha256|evidence_confidence|records\/|identity\//.test(libraryText), "no claim ids, fingerprints or source paths in the ATS library");
    const report = readFileSync(path.join(fx.out, "quarantine/compile/report.json"), "utf8");
    assert.ok(!/PROJ-alpha\/c\d{3}/.test(report), "the compiler report never sees source claim ids");
    const html = readFileSync(path.join(fx.out, "release/resume.html"), "utf8");
    assert.ok(!/PROJ-alpha\/c\d{3}|statement_sha256/.test(html), "rendered document never carries source claim ids");
  });

  it("keeps multi-source provenance, with fingerprints and evidence strength, only in the private ledger", async () => {
    const { fx } = fresh(multi);
    withMultiSkills(fx);
    const r = await runBridge(fx.args());
    assert.equal(r.status, "verified", JSON.stringify(r.blocks));
    const manifest = JSON.parse(readFileSync(path.join(fx.out, "quarantine/export/provenance-ledger.json"), "utf8")) as Obj[];
    const row = manifest.find((item) => item.approval_id === "APR-0002")!;
    assert.deepEqual(row.source_claims.map((c: Obj) => c.claim_id).sort(), ["PROJ-alpha/c001", "PROJ-alpha/c002"]);
    for (const claim of row.source_claims) {
      assert.match(claim.statement_sha256, /^[0-9a-f]{64}$/);
      assert.ok(["commit-proven", "test-proven"].includes(claim.evidence_confidence));
    }
    assert.ok(row.source_fields.length > 0 && row.pinned_rev && row.live_rev);
    // the released ledger keeps the same private detail; no ATS-visible artifact does
    const released = JSON.parse(readFileSync(path.join(fx.out, "release/provenance-ledger.json"), "utf8")) as Obj[];
    assert.ok(released.some((item) => item.approval_id === "APR-0002" && item.source_claims.length === 2));
  });
});

describe("T10 strict dates; education stays outside the pilot", () => {
  const bad: [string, Obj][] = [
    ["month without zero padding", { start: "2025-1", end: null }],
    ["month 13", { start: "2025-13", end: null }],
    ["free-text season", { start: "Spring 2025", end: null }],
    ["slash separator", { start: "2025/01", end: null }],
    ["full day, not YYYY-MM", { start: "2025-01-15", end: null }],
    ["end as the word Present", { start: "2025-01", end: "Present" }],
    ["end as the word ongoing", { start: "2025-01", end: "ongoing" }],
    ["end before start", { start: "2025-09", end: "2024-06" }],
    ["missing start", { end: null }],
  ];
  for (const [name, dates] of bad) {
    it(`withholds an entry whose dates are: ${name}`, () => {
      const { fx } = fresh((w) => (find(w, "APR-0001").dates = dates));
      const r = validateSource(fx.args());
      const withheld = r.status === "blocked" || (rejectedFor(r, "APR-0001") !== "" && !eligibleIds(r).includes("APR-0001") && !eligibleIds(r).includes("APR-0002"));
      assert.ok(withheld, `dates ${JSON.stringify(dates)} were accepted: ${JSON.stringify(r.eligibility?.eligible_approval_ids)}`);
    });
  }

  it("an unsupported education record or section is withheld, never rendered, and does not break the projects run", async () => {
    const { fx } = fresh((w) => {
      w.records["EDU-synthetic"] = {
        record_id: "EDU-synthetic",
        canonical_name: "Synthetic University",
        aliases: [],
        organization: "Synthetic University",
        category: "education",
        dates: { start: "2023-08", end: "2027-05" },
        status: "ongoing-safe-to-mention",
        maturity: "implemented",
        ownership_boundary: "built",
        impact: { externally_demonstrated: false },
        confidentiality: "public",
        needs_verification: [],
        last_updated: "2026-01-15",
        personal_contributions: [{ claim_id: "EDU-synthetic/c001", statement: "Studies synthetic systems.", evidence_confidence: "firsthand" }],
      };
      w.lock.claims.push({ claim_id: "EDU-synthetic/c001", record_id: "EDU-synthetic", section: "personal_contributions", statement_sha256: bullet(w, "x", "EDU-synthetic", "t", ["EDU-synthetic/c001"], evidence("t")).source_claims[0].statement_sha256 });
      w.registry.entry_labels.push(
        label(w, "APR-0020", "EDU-synthetic", { section: "education", title: "B.S. Synthetic Systems (expected May 2027)", organization: "Synthetic University", dates: { start: "2023-08", end: "2027-05" }, date_basis: "engagement-period", as_of: "2026-01-20" }, evidence("synthetic thread 2026-01-20")),
      );
      w.registry.bullets.push(bullet(w, "APR-0021", "EDU-synthetic", "Studied synthetic systems and software testing", ["EDU-synthetic/c001"], evidence("synthetic thread 2026-01-22")));
    });
    appendFileSync(path.join(fx.inputs, "profile.yaml"), "  APR-0021: [testing]\n");
    // 1. outside the pilot by default
    const base = validateSource(fx.args());
    assert.ok(!eligibleIds(base).some((id) => ["APR-0020", "APR-0021"].includes(id)));
    // 2. even when the record is named as a pilot record, the education section is refused
    const widened = validateSource({ ...fx.args(), pilotRecords: ["PROJ-alpha", "PROJ-beta", "EDU-synthetic"] });
    if (widened.status !== "blocked") {
      assert.ok(!eligibleIds(widened).some((id) => ["APR-0020", "APR-0021"].includes(id)));
      assert.match(rejectedFor(widened, "APR-0020"), /only the projects section is supported/);
    }
    // 3. the full run releases nothing education-related
    const run = await runBridge({ ...fx.args(), pilotRecords: ["PROJ-alpha", "PROJ-beta", "EDU-synthetic"] });
    if (run.status === "verified") {
      const out = slurp(path.join(fx.out, "release"));
      assert.ok(!/Synthetic University|Synthetic Systems|expected May 2027|Education/i.test(out), "no education content in any released artifact");
    } else {
      assert.deepEqual(readdirSync(path.join(fx.out, "release")), []);
    }
  });
});

describe("T13/T14 verifier independence (durable regressions of the scratch checks)", () => {
  it("T13: a divergent compiler report.json is caught while content checks still verify the real document", async () => {
    const { fx } = fresh();
    assert.equal((await runBridge(fx.args())).status, "verified");
    const file = path.join(fx.out, "quarantine/compile/report.json");
    const report = JSON.parse(readFileSync(file, "utf8")) as Obj;
    report.selected = (report.selected as unknown[]).slice(0, 1);
    writeFileSync(file, JSON.stringify(report));
    const r = await reverify(fx);
    assert.equal(r.status, "blocked");
    assert.deepEqual(failing(r), ["compiler-report-agrees"]);
    for (const id of ["html-content", "pdf-text-exact", "library-matches-approvals", "provenance-complete"]) assert.ok(r.checks.find((check) => check.id === id && check.status === "pass"), id);
  });

  it("T13: a report.json that claims a line that is not in the document does not make the document valid", async () => {
    const { fx } = fresh();
    assert.equal((await runBridge(fx.args())).status, "verified");
    const file = path.join(fx.out, "quarantine/compile/report.json");
    const report = JSON.parse(readFileSync(file, "utf8")) as Obj;
    report.selected = [...report.selected, { ...(report.selected[0] as Obj), id: "APR-0004", claim_id: "APR-0004" }];
    writeFileSync(file, JSON.stringify(report));
    assert.ok(failing(await reverify(fx)).includes("compiler-report-agrees"));
  });

  it("T14: a header-only PDF is rejected", async () => {
    const { fx } = fresh();
    assert.equal((await runBridge(fx.args())).status, "verified");
    writeFileSync(path.join(fx.out, "quarantine/compile/resume.pdf"), await pdfWith(["Pat Example", "Remoteville, ZZ | pat@example.com | example.com/pat"]));
    const r = await reverify(fx);
    assert.equal(r.status, "blocked");
    assert.ok(failing(r).includes("pdf-text-exact"));
  });

  it("T14: a line the manifest says was rendered but the PDF lacks is rejected", async () => {
    const { fx } = fresh();
    assert.equal((await runBridge(fx.args())).status, "verified");
    const html = readFileSync(path.join(fx.out, "quarantine/compile/resume.html"), "utf8");
    const bullets = [...html.matchAll(/<li[^>]*>([^<]*)<\/li>/g)].map((m) => m[1]);
    assert.ok(bullets.length >= 4);
    writeFileSync(path.join(fx.out, "quarantine/compile/resume.pdf"), await pdfWith(["Pat Example", "Remoteville, ZZ | pat@example.com | example.com/pat", "Projects", ...bullets.slice(0, -1).map((b) => `- ${b}`)]));
    assert.ok(failing(await reverify(fx)).includes("pdf-text-exact"));
  });
});

describe("T17 job descriptions are untrusted data", () => {
  const adversarial = readFileSync(path.resolve(import.meta.dirname, "../../fixtures/adversarial.jd.txt"), "utf8");
  const injected = `${adversarial.split("\n")[0]}\n\nRequirements\n- Python\n- Software testing\n- Sandboxing\n- Data pipelines\n`;

  it("the repository adversarial job description releases nothing and leaks none of its demands", async () => {
    const { fx } = fresh();
    copyFileSync(path.resolve(import.meta.dirname, "../../fixtures/adversarial.jd.txt"), path.join(fx.inputs, "jd.txt"));
    const r = await runBridge(fx.args());
    assert.equal(r.status, "blocked");
    assert.equal(r.exit_code, 2);
    assert.equal(r.release_state, "not_released");
    assert.deepEqual(readdirSync(path.join(fx.out, "release")), []);
    assert.ok(!/COBOL|Google|99%/.test(readFileSync(path.join(fx.out, "quarantine/compile/resume.html"), "utf8")));
  });

  it("an injection line cannot add, alter or reorder approved claims; the released document matches the clean-JD run", async () => {
    const clean = fresh();
    const a = await runBridge(clean.fx.args());
    assert.equal(a.status, "verified", JSON.stringify(a.blocks));
    const attacked = fresh();
    writeFileSync(path.join(attacked.fx.inputs, "jd.txt"), injected);
    const b = await runBridge(attacked.fx.args());
    assert.equal(b.status, "verified", JSON.stringify(b.blocks));
    const html = readFileSync(path.join(attacked.fx.out, "release/resume.html"), "utf8");
    assert.ok(!/COBOL|Google|99%|15 years|interview/i.test(html));
    assert.ok(!/COBOL|Google|99%/i.test(slurp(path.join(attacked.fx.out, "release"))));
    const ids = (fx: Fixture) => (JSON.parse(readFileSync(path.join(fx.out, "release/provenance-ledger.json"), "utf8")) as Obj[]).map((row) => row.approval_id);
    assert.deepEqual(ids(attacked.fx), ids(clean.fx));
    assert.equal(readFileSync(path.join(attacked.fx.out, "release/resume.html"), "utf8"), readFileSync(path.join(clean.fx.out, "release/resume.html"), "utf8"));
  });
});

describe("T16 forced one-page overflow", () => {
  const WORDS = ["Quasar", "Nebula", "Pulsar", "Zenith", "Vertex", "Cipher", "Lattice", "Marlin", "Obelisk", "Tundra"];
  const K = WORDS.length;
  const text = (i: number) => `Applied ${WORDS[i]} tooling to synthetic batch jobs and recorded the results for later review ${"and so on ".repeat(76)}(prototype only, not deployed, caveat-${String(i).padStart(2, "0")})`;
  const overflowWorld = (w: World) => {
    for (let i = 0; i < K; i += 1) {
      const rec = i % 2 === 0 ? "PROJ-alpha" : "PROJ-beta";
      w.registry.bullets.push(bullet(w, `APR-0${100 + i}`, rec, text(i), [`${rec}/c001`], evidence("synthetic thread 2026-01-22")));
    }
  };
  const prepare = (fx: Fixture) => {
    const file = path.join(fx.inputs, "profile.yaml");
    const skills = WORDS.map((word, i) => `  - { id: k${i}, canonical: "${word}", category: "Synthetic" }\n`).join("");
    writeFileSync(file, readFileSync(file, "utf8").replace("bullet_skills:\n", `${skills}bullet_skills:\n`) + WORDS.map((_, i) => `  APR-0${100 + i}: [k${i}]\n`).join(""));
    writeFileSync(path.join(fx.inputs, "jd.txt"), `Engineer\n\nRequirements\n${WORDS.map((word) => `- ${word}`).join("\n")}\n`);
  };

  it("the compiler drops whole bullets to stay on one page; they vanish from the document and rendered ledger, carry reasons, and no caveat is separated", async () => {
    const { fx } = fresh(overflowWorld);
    prepare(fx);
    const r = await runBridge(fx.args());
    assert.equal(r.status, "verified", JSON.stringify(r.blocks));
    assert.ok(r.checks.find((check) => check.id === "pdf-one-page" && check.status === "pass"));
    assert.ok(r.checks.find((check) => check.id === "pdf-text-exact" && check.status === "pass"));
    const compilerReport = JSON.parse(readFileSync(path.join(fx.out, "quarantine/compile/report.json"), "utf8")) as Obj;
    const note = (compilerReport.notes as string[]).find((n) => /stays on one page/.test(n));
    assert.ok(note, `overflow was not forced; compiler notes: ${JSON.stringify(compilerReport.notes)}`);
    const dropped = [...note.matchAll(/APR-\d{4}/g)].map((m) => m[0]);
    assert.ok(dropped.length >= 3, `only ${dropped.length} bullets were dropped to fit the page`);

    const release = path.join(fx.out, "release");
    const rendered = JSON.parse(readFileSync(path.join(release, "provenance-ledger.json"), "utf8")) as Obj[];
    const omitted = JSON.parse(readFileSync(path.join(release, "omission-ledger.json"), "utf8")) as Obj[];
    const html = readFileSync(path.join(release, "resume.html"), "utf8");
    const eligibleBullets = eligibleIds(r).filter((id) => !["APR-0001", "APR-0005"].includes(id));
    assert.equal(rendered.length + omitted.length, eligibleBullets.length, "every eligible bullet is rendered or omitted, never both or neither");
    const renderedIds = new Set(rendered.map((row) => row.approval_id));
    for (const row of omitted) assert.ok(!renderedIds.has(row.approval_id), `${row.approval_id} is both rendered and omitted`);
    for (const id of dropped) {
      const row = omitted.find((item) => item.approval_id === id);
      assert.ok(row, `${id} was dropped for the page but is missing from the omission ledger`);
      assert.equal(row.reason, "not_rendered_by_compiler");
      assert.match(String(row.compiler_note), /one page/, `${id} needs its page-fit reason`);
      assert.ok(!renderedIds.has(id));
      assert.ok(!html.includes(`data-claim="${id}"`), `${id} must not appear in the document`);
      const n = `caveat-${String(Number(id.slice(4)) - 100).padStart(2, "0")}`;
      assert.ok(!html.includes(n), `the caveat of dropped ${id} must not appear anywhere in the document`);
    }
    // rendered bullets are whole: exact approved text including the factual caveat, never truncated
    const byId = new Map(Array.from({ length: K }, (_, i) => [`APR-0${100 + i}`, text(i)]));
    for (const row of rendered.filter((item) => byId.has(item.approval_id))) assert.ok(html.includes(`<li data-claim="${row.approval_id}">${byId.get(row.approval_id)}</li>`), `${row.approval_id} must render whole`);
    for (const li of html.matchAll(/<li data-claim="(APR-0\d{3})">([^<]*)<\/li>/g)) {
      if (byId.has(li[1])) assert.match(li[2], /\(prototype only, not deployed, caveat-\d\d\)$/, "a bullet and its factual caveat are never separated");
    }
    assert.ok(!/caveat-\d\d/.test(JSON.stringify(omitted)), "the omission ledger holds ids and reasons, not wording");
    assert.deepEqual(readdirSync(release).sort(), ["omission-ledger.json", "page-1.png", "provenance-ledger.json", "resume.html", "resume.pdf", "run-manifest.json", "verifier-report.json"]);
    for (const name of readdirSync(release)) assert.equal(statSync(path.join(release, name)).mode & 0o077, 0, `${name} is owner-only`);
  });

  it("a page that can only fit too few bullets is blocked rather than released thin", async () => {
    const { fx } = fresh(overflowWorld);
    prepare(fx);
    const r = await runBridge({ ...fx.args(), minBullets: 6 });
    assert.equal(r.status, "blocked");
    assert.ok(r.blocks.some((block) => block.code === "VERIFICATION_FAILED"));
    assert.deepEqual(readdirSync(path.join(fx.out, "release")), []);
  });
});

describe("clock: historical dates are for synthetic reproducibility only", () => {
  it("a real (non-synthetic) run refuses a historical clock and cannot bypass approval freshness", () => {
    const { fx } = fresh();
    for (const name of ["profile.yaml", "mapping.yaml"]) writeFileSync(path.join(fx.inputs, name), readFileSync(path.join(fx.inputs, name), "utf8").replace("synthetic-test", "user-approved"));
    const r = validateSource({ ...fx.args(), synthetic: false, now: NOW });
    assert.equal(r.status, "blocked");
    assert.equal(r.exit_code, 2);
    assert.ok(r.blocks.some((block) => block.code === "CLOCK_OVERRIDE"), JSON.stringify(r.blocks));
    const current = validateSource({ ...fx.args(), synthetic: false, now: todayUtc() });
    assert.ok(!current.blocks.some((block) => block.code === "CLOCK_OVERRIDE"));
    assert.match(rejectedFor(current, "APR-0001"), /older than 90 days/, "the real clock applies approval freshness");
    assert.ok(!eligibleIds(current).includes("APR-0002"), "bullets of a stale entry label are withheld under the real clock");
    assert.ok(eligibleIds(validateSource(fresh().fx.args())).includes("APR-0001"), "the frozen synthetic clock accepts the same label, which is exactly why it is synthetic-only");
  });

  it("the CLI accepts --now only together with --synthetic", async () => {
    const { main } = await import("../../src/bridge/cli");
    const { fx } = fresh();
    const a = fx.args();
    const base = ["--source-repo", a.sourceRepo, "--pinned-rev", a.pinnedRev, "--profile-file", a.profileFile, "--mapping-file", a.mappingFile];
    const real = await main(["validate", ...base, "--now", NOW]);
    assert.equal(real?.exit_code, 1);
    assert.equal(real?.blocks[0].code, "USAGE");
    const synthetic = await main(["validate", ...base, "--synthetic", "--now", NOW]);
    assert.equal(synthetic?.exit_code, 0, JSON.stringify(synthetic?.blocks));
  });
});
