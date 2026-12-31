import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { Library } from "../compiler/types";
import { BridgeBlock } from "./errors";
import type { ExpectedSpec, LedgerRow } from "./export";
import { displayDates } from "./text";

/**
 * Independent post-compile verifier.
 *
 * Everything is checked against the approved specification (derived from the
 * user's approvals), never against the compiler's report. The compiler's own
 * output and its extractor are treated as untrusted inputs:
 *  - the HTML is parsed here with a strict allowlist parser;
 *  - the PDF is inspected by PyMuPDF (a different engine from the pdfkit writer
 *    and the compiler's regex text extractor) via src/bridge/pdf_inspect.py;
 *  - display strings (contact line, dates) are re-derived here.
 * A run passes only if every check passes.
 */
export interface Check {
  id: string;
  status: "pass" | "fail";
  detail: string;
}

export interface OmissionRow {
  approval_id: string;
  entry_id: string;
  reason: "not_rendered_by_compiler";
  compiler_note: string | null;
}

export interface VerifierReport {
  status: "pass" | "fail";
  checks: Check[];
  tool: { name: string; version: string; python: string } | null;
  rendered_approval_ids: string[];
  rendered_ledger: LedgerRow[];
  omission_ledger: OmissionRow[];
  pdf_sha256: string | null;
  html_sha256: string | null;
}

export interface VerifyInput {
  spec: ExpectedSpec;
  library: Library;
  ledger: LedgerRow[];
  html: string;
  pdf: Buffer;
  compilerReportStatus: string;
  compilerRenderedIds: string[];
  compilerNotes: string[];
  recompile: () => Promise<{ html: string; pdf: Buffer }>;
  minBullets: number;
  minEntries: number;
  workDir: string;
  python: string;
}

const MARGIN = 54;
const TOLERANCE = 2;
const NORMALIZE = (text: string) => text.replace(/\s+/g, " ").trim();

// --------------------------------------------------------------------------- HTML

interface Node {
  tag: string;
  attrs: Record<string, string>;
  children: (Node | string)[];
}

const ALLOWED_TAGS = new Set(["h1", "p", "section", "h2", "article", "h3", "ul", "li"]);
const ALLOWED_ATTRS: Record<string, string[]> = { p: ["class", "data-claim"], li: ["data-claim"] };

function decodeEntities(text: string): string {
  if (/&(?!(?:amp|lt|gt|quot);)/.test(text)) throw new BridgeBlock("HTML_ENTITY", "HTML contains an unsupported entity.");
  return text.replace(/&quot;/g, '"').replace(/&gt;/g, ">").replace(/&lt;/g, "<").replace(/&amp;/g, "&");
}

function parseBody(html: string): Node {
  const head = /<head>([\s\S]*?)<\/head>/.exec(html);
  const body = /<body>([\s\S]*)<\/body>/.exec(html);
  if (!head || !body) throw new BridgeBlock("HTML_STRUCTURE", "HTML lacks head or body.");
  const style = /<style>([\s\S]*?)<\/style>/.exec(head[1]);
  if (!style || /url\s*\(|@import|expression\s*\(|javascript:/i.test(style[1])) throw new BridgeBlock("HTML_STYLE", "HTML style block is missing or unsafe.");
  const headRest = head[1].replace(/<style>[\s\S]*?<\/style>/, "").replace(/<meta charset="utf-8" \/>/, "").replace(/<title>[^<]*<\/title>/, "");
  if (headRest.trim() !== "") throw new BridgeBlock("HTML_STRUCTURE", "HTML head contains unexpected content.");
  const root: Node = { tag: "body", attrs: {}, children: [] };
  const stack: Node[] = [root];
  const token = /<(\/?)([a-zA-Z0-9]+)([^>]*)>|([^<]+)/g;
  let match: RegExpExecArray | null;
  while ((match = token.exec(body[1]))) {
    if (match[4] !== undefined) {
      if (match[4].trim() === "") continue;
      stack[stack.length - 1].children.push(decodeEntities(match[4]));
      continue;
    }
    const closing = match[1] === "/";
    const tag = match[2].toLowerCase();
    if (!ALLOWED_TAGS.has(tag)) throw new BridgeBlock("HTML_TAG", `HTML contains disallowed element <${tag}>.`);
    if (closing) {
      const open = stack.pop();
      if (!open || open.tag !== tag || stack.length === 0) throw new BridgeBlock("HTML_STRUCTURE", "HTML tags are not balanced.");
      continue;
    }
    const attrs: Record<string, string> = {};
    const attrText = match[3];
    const leftover = attrText.replace(/\s+([a-zA-Z-]+)="([^"]*)"/g, (_all, name: string, value: string) => {
      if (!(ALLOWED_ATTRS[tag] ?? []).includes(name)) throw new BridgeBlock("HTML_ATTR", `HTML attribute ${name} is not allowed on <${tag}>.`);
      attrs[name] = decodeEntities(value);
      return "";
    });
    if (leftover.trim() !== "") throw new BridgeBlock("HTML_ATTR", "HTML element has malformed attributes.");
    const node: Node = { tag, attrs, children: [] };
    stack[stack.length - 1].children.push(node);
    stack.push(node);
  }
  if (stack.length !== 1) throw new BridgeBlock("HTML_STRUCTURE", "HTML tags are not balanced.");
  return root;
}

const textOf = (node: Node | string): string => (typeof node === "string" ? node : node.children.map(textOf).join(""));
const elements = (node: Node, tag?: string): Node[] => node.children.filter((child): child is Node => typeof child !== "string" && (!tag || child.tag === tag));

interface RenderedModel {
  name: string;
  contact: string;
  sections: { heading: string; entries: { heading: string; meta: string; bullets: { claim: string; text: string }[] }[]; paragraph?: string }[];
}

function modelOf(html: string): RenderedModel {
  const body = parseBody(html);
  const top = body.children.filter((child): child is Node => typeof child !== "string");
  if (body.children.some((child) => typeof child === "string")) throw new BridgeBlock("HTML_STRUCTURE", "Stray text directly inside body.");
  if (top.length < 2 || top[0].tag !== "h1" || top[1].tag !== "p" || top[1].attrs.class !== "contact") {
    throw new BridgeBlock("HTML_STRUCTURE", "HTML does not start with the name and contact line.");
  }
  const sections: RenderedModel["sections"] = [];
  for (const section of top.slice(2)) {
    if (section.tag !== "section") throw new BridgeBlock("HTML_STRUCTURE", `Unexpected top-level <${section.tag}>.`);
    const parts = section.children.filter((child): child is Node => typeof child !== "string");
    if (parts[0]?.tag !== "h2") throw new BridgeBlock("HTML_STRUCTURE", "Section without heading.");
    const heading = textOf(parts[0]);
    const entries: RenderedModel["sections"][number]["entries"] = [];
    let paragraph: string | undefined;
    for (const part of parts.slice(1)) {
      if (part.tag === "p") paragraph = textOf(part);
      else if (part.tag === "article") {
        const h3 = elements(part, "h3");
        const meta = elements(part, "p");
        const lists = elements(part, "ul");
        if (h3.length !== 1 || meta.length !== 1 || meta[0].attrs.class !== "meta" || lists.length > 1) throw new BridgeBlock("HTML_STRUCTURE", "Malformed entry.");
        const bullets = lists.length ? elements(lists[0], "li").map((li) => ({ claim: li.attrs["data-claim"] ?? "", text: textOf(li) })) : [];
        entries.push({ heading: textOf(h3[0]), meta: textOf(meta[0]), bullets });
      } else throw new BridgeBlock("HTML_STRUCTURE", `Unexpected <${part.tag}> in section.`);
    }
    sections.push({ heading, entries, ...(paragraph !== undefined ? { paragraph } : {}) });
  }
  return { name: textOf(top[0]), contact: textOf(top[1]), sections };
}

// --------------------------------------------------------------------------- PDF

interface PdfInspection {
  tool: string;
  version: string;
  page_count: number;
  is_encrypted: boolean;
  embedded_files: number;
  pages: { width: number; height: number; text: string; text_bbox: number[] | null; max_font_size: number; images: number; links: number; png: string; dark_pixel_ratio: number }[];
}

function toolEnv(): NodeJS.ProcessEnv {
  return { NODE_ENV: "production", PATH: process.env.PATH ?? "/usr/bin:/bin", LANG: "C" };
}

function inspectPdf(pdf: Buffer, workDir: string, python: string): PdfInspection {
  const script = path.join(path.dirname(fileURLToPath(import.meta.url)), "pdf_inspect.py");
  const pdfPath = path.join(workDir, "verify-input.pdf");
  // The path is passed as an argument, never interpolated into code.
  writeFileSync(pdfPath, pdf, { mode: 0o600 });
  try {
    const out = execFileSync(python, ["-I", script, pdfPath, path.join(workDir, "render")], {
      env: toolEnv(),
      maxBuffer: 64 * 1024 * 1024,
      stdio: ["ignore", "pipe", "pipe"],
    });
    return JSON.parse(out.toString("utf8")) as PdfInspection;
  } catch (error) {
    throw new BridgeBlock("PDF_INSPECT_FAILED", `Independent PDF inspection failed: ${error instanceof Error ? error.message.split("\n")[0] : "unknown error"}`);
  }
}

export function requirePdfTool(python: string): { version: string } {
  try {
    const out = execFileSync(python, ["-I", "-c", "import fitz,sys;print(fitz.VersionBind)"], {
      env: toolEnv(),
      stdio: ["ignore", "pipe", "pipe"],
    });
    return { version: out.toString("utf8").trim() };
  } catch {
    throw new BridgeBlock(
      "PDF_TOOL_MISSING",
      "Independent PDF verification needs Python 3 with PyMuPDF. Install it into a Python you control (for example: python3 -m pip install pymupdf, ideally inside a virtual environment) and pass it with --python or BRIDGE_PYTHON. Nothing was installed automatically.",
    );
  }
}

const ACTIVE_CONTENT = /\/(?:JavaScript|JS|OpenAction|Launch|EmbeddedFile|URI|SubmitForm|GoToR|RichMedia|XFA)(?![A-Za-z])/;
const sha256 = (data: string | Buffer) => createHash("sha256").update(data).digest("hex");

// --------------------------------------------------------------------------- verification

export async function verifyArtifacts(input: VerifyInput): Promise<VerifierReport> {
  const checks: Check[] = [];
  const record = (id: string, ok: boolean, detail: string) => checks.push({ id, status: ok ? "pass" : "fail", detail: ok ? detail : detail });
  const fail = (id: string, detail: string) => record(id, false, detail);
  const { spec } = input;
  const bulletById = new Map(spec.bullets.map((bullet) => [bullet.approvalId, bullet]));
  const entryById = new Map(spec.entries.map((entry) => [entry.entryId, entry]));
  const headingOf = (entry: ExpectedSpec["entries"][number]) => `${entry.title}, ${entry.organization}`;
  const metaOf = (entry: ExpectedSpec["entries"][number]) => [entry.location, displayDates(entry.dates.start, entry.dates.end)].filter(Boolean).join(" | ");
  const expectedContact = [
    spec.profile.location,
    spec.profile.email,
    spec.profile.phone,
    ...spec.profile.links.map((link) => link.url.replace(/^https?:\/\//, "").replace(/\/$/, "")),
  ]
    .filter(Boolean)
    .join(" | ");

  // 1. Exported library carries exactly the approved content.
  {
    const problems: string[] = [];
    const lib = input.library;
    if (lib.claims.length !== spec.bullets.length) problems.push("claim count differs from approved bullets");
    for (const claim of lib.claims) {
      const approved = bulletById.get(claim.id);
      if (!approved) {
        problems.push(`claim ${claim.id} is not an approved bullet`);
        continue;
      }
      if (claim.text !== approved.text) problems.push(`claim ${claim.id} text differs from approved text`);
      if (claim.parent_id !== approved.entryId) problems.push(`claim ${claim.id} parent differs`);
      if (claim.kind !== "project_bullet" || claim.visibility !== "public" || !claim.human_authored) problems.push(`claim ${claim.id} has unexpected kind/visibility/authorship`);
      if (claim.approved_variants.length !== 0 || claim.aliases_approved.length !== 0 || claim.metrics.length !== 0) problems.push(`claim ${claim.id} carries variants, aliases or metrics`);
      if (claim.source !== `approval:${claim.id}`) problems.push(`claim ${claim.id} source is not the opaque approval reference`);
      if (JSON.stringify([...claim.skills].sort()) !== JSON.stringify([...approved.skills].sort())) problems.push(`claim ${claim.id} skills differ from approved skills`);
    }
    if (lib.entries.length !== spec.entries.length) problems.push("entry count differs from approved labels");
    for (const entry of lib.entries) {
      const approved = entryById.get(entry.id);
      if (!approved) problems.push(`entry ${entry.id} is not an approved label`);
      else if (
        entry.title !== approved.title ||
        entry.organization !== approved.organization ||
        (entry.location ?? null) !== (approved.location ?? null) ||
        entry.dates.start !== approved.dates.start ||
        entry.dates.end !== approved.dates.end ||
        entry.kind !== "project"
      ) problems.push(`entry ${entry.id} differs from its approved label`);
    }
    const profile = lib.profile;
    if (
      profile.name !== spec.profile.name ||
      profile.location !== spec.profile.location ||
      profile.email !== spec.profile.email ||
      (profile.phone ?? null) !== (spec.profile.phone ?? null) ||
      JSON.stringify(profile.links) !== JSON.stringify(spec.profile.links) ||
      profile.summary_claim_id !== undefined
    ) problems.push("profile differs from the approved profile");
    if (JSON.stringify(lib.skills.map((skill) => skill.id)) !== JSON.stringify(spec.skills.map((skill) => skill.id))) problems.push("skills differ from the approved allowlist");
    record("library-matches-approvals", problems.length === 0, problems.length ? problems.join("; ") : "library claims, entries, profile and skills equal the approved content");
  }

  // 2-4. HTML structure and content.
  let model: RenderedModel | null = null;
  try {
    model = modelOf(input.html);
    record("html-structure", true, "HTML parsed with the strict allowlist parser");
  } catch (error) {
    fail("html-structure", error instanceof BridgeBlock ? error.message : "HTML could not be parsed");
  }
  const renderedBullets: { approvalId: string; text: string; entryId: string }[] = [];
  const pdfSegments: string[] = [];
  if (model) {
    const problems: string[] = [];
    if (model.name !== spec.profile.name) problems.push("name differs from the approved profile");
    if (model.contact !== expectedContact) problems.push("contact line differs from the approved profile");
    pdfSegments.push(model.name, model.contact);
    const headings = model.sections.map((section) => section.heading);
    const projects = model.sections.find((section) => section.heading === "Projects");
    const skillsSection = model.sections.find((section) => section.heading === "Skills");
    for (const heading of headings) if (heading !== "Projects" && heading !== "Skills") problems.push(`unexpected section "${heading}"`);
    if (new Set(headings).size !== headings.length) problems.push("duplicate section");
    if (!projects) problems.push("Projects section is missing");
    else {
      pdfSegments.push("Projects");
      const seenEntries = new Set<string>();
      for (const rendered of projects.entries) {
        const entry = spec.entries.find((candidate) => headingOf(candidate) === rendered.heading);
        if (!entry) {
          problems.push("an entry heading is not an approved label");
          continue;
        }
        if (seenEntries.has(entry.entryId)) problems.push(`entry ${entry.entryId} rendered twice`);
        seenEntries.add(entry.entryId);
        if (rendered.meta !== metaOf(entry)) problems.push(`entry ${entry.entryId} meta line differs from the approved dates/location`);
        pdfSegments.push(rendered.heading, rendered.meta);
        for (const bullet of rendered.bullets) {
          const approved = bulletById.get(bullet.claim);
          if (!approved) problems.push(`rendered bullet ${bullet.claim} is not an approved bullet`);
          else {
            if (approved.text !== bullet.text) problems.push(`rendered bullet ${bullet.claim} text differs from approved text`);
            if (approved.entryId !== entry.entryId) problems.push(`rendered bullet ${bullet.claim} appears under the wrong entry`);
            renderedBullets.push({ approvalId: bullet.claim, text: bullet.text, entryId: entry.entryId });
          }
          pdfSegments.push(`- ${bullet.text}`);
        }
      }
      if (new Set(renderedBullets.map((bullet) => bullet.approvalId)).size !== renderedBullets.length) problems.push("a bullet is rendered twice");
    }
    if (skillsSection) {
      pdfSegments.push("Skills");
      const names = (skillsSection.paragraph ?? "").split(", ").filter(Boolean);
      const supported = new Set(renderedBullets.flatMap((bullet) => bulletById.get(bullet.approvalId)?.skills ?? []));
      const canonicalToId = new Map(spec.skills.map((skill) => [skill.canonical, skill.id]));
      if (new Set(names).size !== names.length) problems.push("skills line repeats a skill");
      for (const name of names) {
        const id = canonicalToId.get(name);
        if (!id) problems.push(`skills line contains "${name}", which is not on the approved allowlist`);
        else if (!supported.has(id)) problems.push(`skills line contains "${name}", which no rendered approved bullet supports`);
      }
      if (names.length === 0 || skillsSection.entries.length !== 0) problems.push("skills section is empty or malformed");
      pdfSegments.push(skillsSection.paragraph ?? "");
    }
    record("html-content", problems.length === 0, problems.length ? problems.join("; ") : "name, contact, entries, meta lines, bullets and skills equal the approved content");
    const entriesRendered = projects?.entries.filter((entry) => entry.bullets.length > 0).length ?? 0;
    const enough = renderedBullets.length >= input.minBullets && entriesRendered >= input.minEntries;
    record("substantive-content", enough, `${renderedBullets.length} bullets across ${entriesRendered} entries (required: ${input.minBullets} bullets, ${input.minEntries} entries)`);
  }

  // 5-8. PDF, independently inspected.
  let tool: VerifierReport["tool"] = null;
  const text: string[] = [];
  try {
    const found = requirePdfTool(input.python);
    tool = { name: "pymupdf", version: found.version, python: input.python };
    const raw = input.pdf.toString("latin1");
    record("pdf-no-active-content", !ACTIVE_CONTENT.test(raw), ACTIVE_CONTENT.test(raw) ? "PDF contains active-content markers" : "no scripts, actions, links or embedded files in the PDF bytes");
    const inspection = inspectPdf(input.pdf, input.workDir, input.python);
    record("pdf-one-page", inspection.page_count === 1 && !inspection.is_encrypted, `independent page count ${inspection.page_count}`);
    record("pdf-no-embedded-objects", inspection.embedded_files === 0 && inspection.pages.every((page) => page.images === 0 && page.links === 0), "no images, links or embedded files");
    const joined = inspection.pages.map((page) => page.text).join("\n");
    text.push(joined);
    record("pdf-ascii-text", /^[\x09\x0a\x0d\x20-\x7e]*$/.test(joined), "extracted PDF text is printable ASCII only");
    const hay = NORMALIZE(joined);
    let cursor = 0;
    const gaps: string[] = [];
    const missing: string[] = [];
    for (const segment of pdfSegments.map(NORMALIZE)) {
      const at = hay.indexOf(segment, cursor);
      if (at < 0) {
        missing.push(segment.slice(0, 60));
        continue;
      }
      if (hay.slice(cursor, at).trim() !== "") gaps.push(hay.slice(cursor, at).trim().slice(0, 60));
      cursor = at + segment.length;
    }
    if (hay.slice(cursor).trim() !== "") gaps.push(hay.slice(cursor).trim().slice(0, 60));
    record(
      "pdf-text-exact",
      missing.length === 0 && gaps.length === 0 && pdfSegments.length > 0,
      missing.length || gaps.length ? `missing: [${missing.join(" | ")}] unexpected text: [${gaps.join(" | ")}]` : "every approved string appears in order in the independently extracted PDF text, with no other text",
    );
    const page = inspection.pages[0];
    const box = page?.text_bbox;
    // Word boxes include font ascent/descent above and below the typeset margin, so vertical slack is a fraction of the largest font.
    const vertical = page ? page.max_font_size * 0.45 : 0;
    const inside = !!page && !!box && box[0] >= MARGIN - TOLERANCE && box[1] >= MARGIN - vertical && box[2] <= page.width - MARGIN + TOLERANCE && box[3] <= page.height - MARGIN + vertical;
    record("pdf-layout", inside && page.dark_pixel_ratio > 0.002 && page.dark_pixel_ratio < 0.25, page ? `text bbox ${box ? box.map((n) => n.toFixed(1)).join(",") : "none"} within margins=${inside}, ink ratio ${page.dark_pixel_ratio.toFixed(4)}, raster ${path.basename(page.png)}` : "no page rendered");
  } catch (error) {
    if (error instanceof BridgeBlock && error.code === "PDF_TOOL_MISSING") throw error;
    fail("pdf-inspection", error instanceof BridgeBlock ? error.message : "PDF inspection failed");
  }

  // 9. Determinism.
  try {
    const again = await input.recompile();
    const same = again.html === input.html && Buffer.compare(again.pdf, input.pdf) === 0;
    record("deterministic-rerender", same, same ? "a second compile produced byte-identical HTML and PDF" : "a second compile produced different output");
  } catch {
    fail("deterministic-rerender", "recompile failed");
  }

  // 10. Provenance and omission accounting.
  const renderedIds = renderedBullets.map((bullet) => bullet.approvalId);
  const ledgerById = new Map(input.ledger.map((row) => [row.approval_id, row]));
  {
    const problems: string[] = [];
    for (const bullet of renderedBullets) {
      const row = ledgerById.get(bullet.approvalId);
      if (!row) problems.push(`rendered ${bullet.approvalId} has no ledger row`);
      else if (row.text_sha256 !== sha256(bullet.text)) problems.push(`ledger hash for ${bullet.approvalId} differs from the rendered text`);
    }
    if (input.ledger.length !== spec.bullets.length) problems.push("ledger does not cover every eligible bullet");
    record("provenance-complete", problems.length === 0, problems.length ? problems.join("; ") : `${renderedIds.length} rendered lines each have a provenance row bound to their exact text`);
  }
  const renderedSet = new Set(renderedIds);
  const omission_ledger: OmissionRow[] = spec.bullets
    .filter((bullet) => !renderedSet.has(bullet.approvalId))
    .map((bullet) => ({
      approval_id: bullet.approvalId,
      entry_id: bullet.entryId,
      reason: "not_rendered_by_compiler" as const,
      compiler_note: input.compilerNotes.find((note) => note.includes(bullet.approvalId)) ?? null,
    }));

  // 11. Excluded-name leakage.
  {
    const haystack = [textOfModel(model), ...text].join("\n").toLowerCase();
    const leaks = spec.forbiddenTerms.filter(({ term }) => new RegExp(`(^|[^a-z0-9])${term.toLowerCase().replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}($|[^a-z0-9])`).test(haystack));
    record("no-excluded-name-leakage", leaks.length === 0, leaks.length ? `output contains terms from restricted records: ${[...new Set(leaks.map((leak) => leak.origin))].join(", ")}` : `checked ${spec.forbiddenTerms.length} restricted terms`);
  }

  // 12. Compiler cross-checks (its own claims must agree, but are never trusted).
  {
    const compilerSet = new Set(input.compilerRenderedIds);
    const same = compilerSet.size === renderedSet.size && [...renderedSet].every((id) => compilerSet.has(id));
    record("compiler-report-agrees", input.compilerReportStatus === "valid" && same, `compiler status ${input.compilerReportStatus}; compiler lists ${compilerSet.size} rendered lines, document has ${renderedSet.size}`);
  }

  const failed = checks.some((check) => check.status === "fail");
  return {
    status: failed ? "fail" : "pass",
    checks,
    tool,
    rendered_approval_ids: renderedIds,
    rendered_ledger: renderedIds.map((id) => ledgerById.get(id)).filter((row): row is LedgerRow => Boolean(row)),
    omission_ledger,
    pdf_sha256: sha256(input.pdf),
    html_sha256: sha256(input.html),
  };
}

function textOfModel(model: RenderedModel | null): string {
  if (!model) return "";
  return [model.name, model.contact, ...model.sections.flatMap((section) => [section.heading, section.paragraph ?? "", ...section.entries.flatMap((entry) => [entry.heading, entry.meta, ...entry.bullets.map((bullet) => bullet.text)])])].join("\n");
}
