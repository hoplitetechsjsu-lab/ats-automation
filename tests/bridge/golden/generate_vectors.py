#!/usr/bin/env python3
"""Generate cross-language golden vectors from the evidence repository's own Python helpers.

Usage: python3 -I generate_vectors.py --source-repo PATH --rev FULL_SHA --out vectors.json

The helpers are imported from the *pinned* revision (exported with `git
archive` into a temporary directory), so the vectors reflect the Python
reference implementation that defines the contract. All record content below is
synthetic; no real evidence data is read or emitted.
"""
import argparse, copy, hashlib, io, json, subprocess, sys, tarfile, tempfile, os

ap = argparse.ArgumentParser()
ap.add_argument("--source-repo", required=True)
ap.add_argument("--rev", required=True)
ap.add_argument("--out", required=True)
args = ap.parse_args()
sys.dont_write_bytecode = True

tmp = tempfile.mkdtemp(prefix="cvref-")
data = subprocess.check_output(["git", "-C", args.source_repo, "archive", args.rev, "tests", "schema", "records", "identity", "approvals", "generate_cvs.py"])
tarfile.open(fileobj=io.BytesIO(data)).extractall(tmp, filter="data")
sys.path.insert(0, os.path.join(tmp, "tests"))
sys.path.insert(0, tmp)
import yaml
import test_approvals as ta  # noqa: E402  (the evidence repository's reference implementation)

ta.PILOT_RECORDS = frozenset({"PROJ-alpha", "PROJ-beta"})  # the synthetic records below

def sha(text):
    return hashlib.sha256(text.encode("utf-8")).hexdigest()

# ---- A. field fingerprints from YAML text (Python reads the text with safe_load) ----
yaml_cases = [
    ("plain string", "a: hello world\n", "a"),
    ("unicode", "a: \"caf\u00e9 \u2603 \U0001F600\"\n", "a"),
    ("folded", "a: >\n  one\n  two\n", "a"),
    ("literal", "a: |\n  one\n  two\n", "a"),
    ("nested map sorted", "a:\n  z: 1\n  b: [x, w]\n  \"\u00e9\": 2\n", "a"),
    ("integer", "a: 23\n", "a"),
    ("negative integer", "a: -7\n", "a"),
    ("null", "a: null\n", "a"),
    ("false", "a: false\n", "a"),
    ("true", "a: true\n", "a"),
    ("empty list", "a: []\n", "a"),
    ("empty map", "a: {}\n", "a"),
    ("quoted numeric-looking", "a: \"0123\"\n", "a"),
    ("quoted bool-looking", "a: 'on'\n", "a"),
    ("quoted date-looking", "a: \"2026-06-20\"\n", "a"),
    ("escapes", "a: \"tab\\there \\\"q\\\" back\\\\slash \\u0001\"\n", "a"),
    ("deep path", "a:\n  b:\n    c: 5\n", "a.b.c"),
    ("absent", "a: 1\n", "missing"),
    ("absent nested", "a:\n  b: 1\n", "a.zzz"),
]
fingerprints = []
for name, text, path in yaml_cases:
    record = yaml.safe_load(text)
    value = ta.field_value(record, path)
    fingerprints.append({"name": name, "yaml": text, "path": path,
                         "absent": value is ta.ABSENT, "sha256": ta.field_sha256(value)})
text_cases = ["", "x", "caf\u00e9", "line\nbreak", "\U0001F600 emoji", "a" * 300]
text_hashes = [{"text": t, "sha256": ta.sha256(t)} for t in text_cases]

# ---- hazards: texts Python reads differently from YAML 1.2 (must be refused by the bridge) ----
hazard_texts = {
    "yes-bool": "a: yes\n", "on-bool": "a: on\n", "date": "a: 2026-06-20\n", "datetime": "a: 2026-06-20 10:00:00\n",
    "float": "a: 1.5\n", "exp": "a: 1e3\n", "underscore-int": "a: 1_000\n", "octal": "a: 0777\n", "hex": "a: 0x1f\n",
    "sexagesimal": "a: 1:30\n", "alias": "a: &x 1\nb: *x\n", "merge": "a: {<<: {b: 1}}\n", "int-key": "1: a\n",
    "tag": "a: !!str 5\n", "special-float": "a: .inf\n",
}
hazards = []
for name, text in hazard_texts.items():
    try:
        parsed = repr(yaml.safe_load(text))
    except Exception as exc:  # noqa: BLE001
        parsed = "error: " + type(exc).__name__
    hazards.append({"name": name, "yaml": text, "python_reads_as": parsed})

# ---- B. registry and lock problem lists (synthetic records, real reference functions) ----
def claim(cid, statement, conf="commit-proven"):
    return {"claim_id": cid, "statement": statement, "evidence_confidence": conf}

def record(rid, name):
    return {
        "record_id": rid, "canonical_name": name, "category": "project", "organization": "Synthetic Org " + name,
        "dates": {"start": "2026-01-05", "end": "2026-02-10"}, "status": "completed-result-pending", "maturity": "tested",
        "ownership_boundary": "directed", "confidentiality": "public", "impact": {"externally_demonstrated": False},
        "scale": {"commits": 12},
        "personal_contributions": [claim(rid + "/c001", "Synthetic contribution one for " + name + "."),
                                   claim(rid + "/c002", "Synthetic contribution two for " + name + ".", "firsthand")],
        "validation": [claim(rid + "/c003", "Synthetic validation for " + name + ".", "test-proven")],
        "results": [],
    }

records = {"PROJ-alpha": record("PROJ-alpha", "Alpha"), "PROJ-beta": record("PROJ-beta", "Beta")}

def fp(rec, paths):
    return [{"path": p, "value_sha256": ta.field_sha256(ta.field_value(rec, p))} for p in paths]

BASE = ["ownership_boundary", "status", "maturity", "impact.externally_demonstrated"]
LBASE = ["category", "organization", "dates"]

def good_registry():
    rec = records["PROJ-alpha"]
    text = "Supported a synthetic build; did not lead it."
    return {
        "registry_version": 1,
        "bullets": [{
            "approval_id": "APR-0001", "record_id": "PROJ-alpha", "kind": "project_bullet", "text": text, "text_sha256": sha(text),
            "source_claims": [{"claim_id": "PROJ-alpha/c001", "statement_sha256": sha(rec["personal_contributions"][0]["statement"])},
                              {"claim_id": "PROJ-alpha/c002", "statement_sha256": sha(rec["personal_contributions"][1]["statement"])}],
            "source_fields": fp(rec, BASE + ["scale.commits"]), "authorship": "user-written", "approved_on": "2026-12-01",
            "approval_evidence": {"kind": "user-message", "reference": "synthetic 2026-12-01", "recorded_by": "user"}, "status": "approved"}],
        "entry_labels": [{
            "approval_id": "APR-0002", "record_id": "PROJ-alpha", "section": "projects", "title": "Synthetic Project Lead",
            "organization": "Synthetic Org Alpha", "dates": {"start": "2026-01", "end": "2026-02"}, "date_basis": "engagement-period",
            "as_of": "2026-12-01", "source_fields": fp(rec, LBASE), "approved_on": "2026-12-01",
            "approval_evidence": {"kind": "user-message", "reference": "synthetic 2026-12-01", "recorded_by": "user"}, "status": "approved"}],
    }

def lock_for(recs):
    entries = []
    for rid, rec in recs.items():
        for section in ta.CLAIM_SECTIONS:
            for c in rec.get(section) or []:
                entries.append({"claim_id": c["claim_id"], "record_id": rid, "section": section, "statement_sha256": sha(c["statement"])})
    return {"lock_version": 1, "claims": entries, "retired_claim_ids": []}

approval_schema = yaml.safe_load(open(os.path.join(tmp, "schema", "resume-approval.schema.yaml")).read())
from jsonschema import Draft7Validator  # noqa: E402
validator = Draft7Validator(approval_schema)

def case(name, registry, recs):
    return {"name": name, "registry": registry, "records": recs,
            "schema_valid": validator.is_valid(registry),
            "problems": ta.registry_problems(registry, recs) if validator.is_valid(registry) else None}

registry_cases = [case("good", good_registry(), records)]
r = good_registry(); r["bullets"][0]["text"] += " extra"; registry_cases.append(case("text hash mismatch", r, records))
r = good_registry(); r["bullets"][0]["source_claims"][0]["claim_id"] = "PROJ-alpha/c099"; registry_cases.append(case("unknown claim", r, records))
r = good_registry(); r["bullets"][0]["source_claims"][0] = {"claim_id": "PROJ-beta/c001", "statement_sha256": sha("x")}; registry_cases.append(case("cross-record claim", r, records))
m = copy.deepcopy(records); m["PROJ-alpha"]["personal_contributions"][0]["statement"] = "changed"; registry_cases.append(case("stale statement", good_registry(), m))
m = copy.deepcopy(records); m["PROJ-alpha"]["scale"]["commits"] = 13; registry_cases.append(case("stale field", good_registry(), m))
m = copy.deepcopy(records); m["PROJ-alpha"]["dates"]["end"] = "2026-03-01"; registry_cases.append(case("stale label field", good_registry(), m))
m = copy.deepcopy(records); m["PROJ-alpha"]["confidentiality"] = "private"; m["PROJ-alpha"]["cv_exclusion"] = True; registry_cases.append(case("veto is not staleness", good_registry(), m))
r = good_registry(); r["bullets"][0]["source_fields"].append({"path": "confidentiality", "value_sha256": "0" * 64}); registry_cases.append(case("forbidden field", r, records))
r = good_registry(); r["bullets"][0]["source_fields"] = [f for f in r["bullets"][0]["source_fields"] if f["path"] != "ownership_boundary"]; registry_cases.append(case("missing baseline", r, records))
r = good_registry(); r["bullets"][0]["source_fields"].append({"path": "scale.absent", "value_sha256": "0" * 64}); registry_cases.append(case("optional absent", r, records))
r = good_registry(); r["bullets"][0]["source_fields"].append({"path": "personal_contributions.x", "value_sha256": "0" * 64}); registry_cases.append(case("path through list", r, records))
r = good_registry(); r["bullets"][0]["record_id"] = "PROJ-nope"; registry_cases.append(case("unknown record", r, records))
r = good_registry(); r["bullets"].append(copy.deepcopy(r["bullets"][0])); registry_cases.append(case("duplicate id", r, records))
r = good_registry(); l2 = copy.deepcopy(r["entry_labels"][0]); l2["approval_id"] = "APR-0003"; r["entry_labels"].append(l2); registry_cases.append(case("second approved label", r, records))
r = good_registry(); r["entry_labels"][0]["section"] = "experience"; registry_cases.append(case("pilot section", r, records))
r = good_registry(); r["bullets"][0]["authorship"] = "agent"; registry_cases.append(case("bad authorship (schema)", r, records))
r = good_registry(); r["bullets"][0]["approval_evidence"]["recorded_by"] = "agent-transcription"; registry_cases.append(case("agent transcription approved (schema)", r, records))
r = good_registry(); r["bullets"][0]["text"] = " padded"; r["bullets"][0]["text_sha256"] = sha(" padded"); registry_cases.append(case("padded text (schema)", r, records))
r = good_registry(); r["bullets"][0]["status"] = "revoked"; r["bullets"][0]["revoked_on"] = "2026-12-02"; r["bullets"][0]["revocation_reason"] = "synthetic"; registry_cases.append(case("revoked", r, records))
m = copy.deepcopy(records); m["PROJ-alpha"]["scale"]["commits"] = 99
r = good_registry(); r["bullets"][0]["status"] = "revoked"; r["bullets"][0]["revoked_on"] = "2026-12-02"; r["bullets"][0]["revocation_reason"] = "synthetic"; registry_cases.append(case("revoked ignores staleness", r, m))
r = good_registry(); old = r["bullets"][0]; old["status"] = "revoked"; old["revoked_on"] = "2026-12-02"; old["revocation_reason"] = "s"
new = copy.deepcopy(old); new.update({"approval_id": "APR-0004", "status": "approved", "approved_on": "2026-12-03", "supersedes": "APR-0001"}); new.pop("revoked_on"); new.pop("revocation_reason")
r["bullets"].append(new); registry_cases.append(case("valid supersession", r, records))
r2 = copy.deepcopy(r); r2["bullets"][0]["status"] = "approved"; r2["bullets"][0].pop("revoked_on"); r2["bullets"][0].pop("revocation_reason"); registry_cases.append(case("supersede unrevoked", r2, records))
r = good_registry(); r["bullets"][0]["record_id"] = "PROJ-beta"; registry_cases.append(case("bullet moved to another pilot record", r, records))

lock_cases = []
def lcase(name, lock, recs):
    lock_cases.append({"name": name, "lock": lock, "records": recs, "problems": ta.lock_problems(lock, recs)})
lcase("good", lock_for(records), records)
l = lock_for(records); l["claims"][0], l["claims"][1] = ({**l["claims"][0], "statement_sha256": l["claims"][1]["statement_sha256"]}, l["claims"][1]); lcase("swapped fingerprint", l, records)
m = copy.deepcopy(records); m["PROJ-alpha"]["personal_contributions"][0]["statement"] = "edited"; lcase("edited statement", lock_for(records), m)
m = copy.deepcopy(records); m["PROJ-alpha"]["validation"].append(claim("PROJ-alpha/c050", "new")); lcase("unlocked new id", lock_for(records), m)
m = copy.deepcopy(records); m["PROJ-alpha"]["validation"] = []; lcase("removed claim", lock_for(records), m)
l = lock_for(records); l["retired_claim_ids"] = ["PROJ-alpha/c001"]; lcase("retired id reused", l, records)
m = copy.deepcopy(records); moved = m["PROJ-alpha"]["validation"].pop(); m["PROJ-alpha"]["results"].append(moved); lcase("moved section", lock_for(records), m)

history_cases = []
def hcase(name, current, historical):
    history_cases.append({"name": name, "current": current, "historical": historical,
                          "problems": ta.lock_history_problems(current, [(h["label"], h["lock"]) for h in historical])})
cur = lock_for(records)
hcase("same", cur, [{"label": "v1", "lock": cur}])
d = copy.deepcopy(cur); d["claims"].pop(); hcase("dropped id", d, [{"label": "v1", "lock": cur}])
d = copy.deepcopy(cur); d["claims"][0]["statement_sha256"] = "0" * 64; hcase("refingerprinted", d, [{"label": "v1", "lock": cur}])
d = copy.deepcopy(cur); d["claims"][0]["section"] = "results"; hcase("moved", d, [{"label": "v1", "lock": cur}])
d = copy.deepcopy(cur); d["retired_claim_ids"] = []; old = copy.deepcopy(cur); old["retired_claim_ids"] = ["PROJ-alpha/c999"]; hcase("unretired", d, [{"label": "v1", "lock": old}])
d = copy.deepcopy(cur); gone = d["claims"].pop(0); d["retired_claim_ids"] = [gone["claim_id"]]; hcase("retired ok", d, [{"label": "v1", "lock": cur}])

out = {"reference_revision": args.rev, "text_hashes": text_hashes, "field_fingerprints": fingerprints, "hazards": hazards,
       "registry_cases": registry_cases, "lock_cases": lock_cases, "history_cases": history_cases}
with open(args.out, "w", encoding="utf-8") as fh:
    json.dump(out, fh, indent=1, sort_keys=True, ensure_ascii=False)
    fh.write("\n")
print("vectors:", {k: len(v) for k, v in out.items() if isinstance(v, list)})
