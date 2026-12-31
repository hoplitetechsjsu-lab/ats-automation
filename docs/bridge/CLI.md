# Evidence bridge CLI contract (contract_version 1)

One-way bridge: approvals in an evidence repository -> quarantined ATS compile -> independent verification -> release directory.
The evidence repository stays canonical and is never written. The ATS output is a derived view. Machine-readable form: `npm run bridge -- contract`.

## Invocation
`npm run bridge -- <run|validate|verify|inspect-release|confirm-release|contract> [options]`

stdout is exactly one JSON document (schema: `result_schema` in the contract). It never contains resume text,
profile data or job-description text. Exit codes: `0` verified / eligible set found, `2` blocked by a fail-closed
rule (nothing released), `1` usage or internal error (nothing released).

## Offline entry point (required for real runs)
`npm run bridge:offline -- <command> [options]` runs the CLI under enforced network denial with a scrubbed environment (see `ACCEPTED-DEVIATIONS.md` D3). It fails closed (exit 1, block `CONTAINMENT_UNAVAILABLE`) if containment cannot be proven. `npm run test:offline` runs the full suite the same way.
`--now` is accepted only with `--synthetic`; real runs always use the current UTC date.

## Commands
| command | purpose | required options |
|---|---|---|
| `run` | export, compile in quarantine, verify, release only on full pass | `--source-repo --pinned-rev --profile-file --mapping-file --jd --quarantine-dir --release-dir` |
| `validate` | source, approvals, vetoes and approved inputs only; compiles and writes nothing | `--source-repo --pinned-rev --profile-file --mapping-file` |
| `verify` | re-run the independent verifier on an existing quarantine directory; never releases | `--quarantine-dir` |
| `inspect-release` | read-only integrity + optional staleness view of a release directory (stable consumer contract) | `--release-dir` |
| `confirm-release` | human-only: a person at a terminal confirms the exact verified bytes | `--release-dir --source-repo --pinned-rev --profile-file --mapping-file` |
| `contract` | print the machine-readable contract | - |

Optional: `--live-ref` (default `refs/heads/main`), `--synthetic`, `--now YYYY-MM-DD`, `--pilot-record ID` (repeatable,
default `PROJ-alpha PROJ-beta`), `--min-bullets N` (4), `--min-entries N` (1), `--max-as-of-age-days N` (90),
`--python PATH` (default `$BRIDGE_PYTHON` or `python3`).

## Inputs the orchestrator supplies
- `--pinned-rev`: a full 40-hex commit of the evidence repo. Abbreviations and branch names are refused.
- `--source-repo`: the evidence repo's own top level (an enclosing repository is refused). Only Git objects are read, never the working tree.
- `--profile-file`: user-approved profile, skills allowlist and per-bullet skills (`approval.status: user-approved`).
- `--mapping-file`: user-approved ownership and evidence-level vocabulary mapping.
- `--jd`: UTF-8 text, at most 256 KiB, treated as untrusted data.
- empty or non-existent quarantine and release directories, outside the evidence repo and not nested in each other.
- `synthetic-test` approvals are accepted only with `--synthetic`; `user-approved` approvals are refused with `--synthetic`.

## Freshness and revocation
The pinned revision P is only a reference. The live tip L of `--live-ref` is resolved independently and must descend from P.
Every approval must be eligible and approved in both P and L with identical immutable fields; revocations, vetoes and staleness
at L override P. Lock and registry history are checked append-only. L is re-resolved right before release; if it moved and the
eligible set changed, the run is blocked (`LIVE_CHANGED`) and the release directory stays empty.

## Release lifecycle
`not_released` -> `verified_pending_human_review` (`run`) -> `human_confirmed` (`confirm-release`). See `INTEGRATION.md`.
`BRIDGE_GIT=/absolute/path/to/git` optionally pins the git binary (a scrubbed PATH can otherwise route git through a slow developer-tools shim).

## Release states (`release_state`)
- `verified_pending_human_review` - real inputs, every verifier check passed. Not human-reviewed; not a submission.
- `synthetic_verified_not_for_submission` - synthetic inputs; never usable.
- `not_released` - blocked or error; release directory empty.

## Artifacts
`release_dir`: `resume.pdf`, `resume.html`, `page-1.png`, `provenance-ledger.json` (rendered lines only, bound to text sha256 and source claims/fields),
`omission-ledger.json` (eligible but not rendered), `verifier-report.json`, `run-manifest.json` (inputs, policy, tool versions, eligibility digest, `human_review: required`).
`quarantine_dir` keeps the full working set (library, expected spec, compiler report, verifier inputs). It contains names of restricted
records (used for the leakage check), so keep it private.

## Verifier checks
library equals approvals; strict HTML parse (allowlisted tags/attributes); exact name/contact/meta/bullets/skills; substantive content
(min bullets/entries); no active content, images, links or embedded files in the PDF; one page (PyMuPDF); printable-ASCII text; exact ordered
text with no residual text; text inside margins; byte-identical recompile; provenance completeness; no names from excluded or ineligible records; compiler report agrees.

## Dependencies
Node 22, existing npm dependencies only (no new packages). Python 3 with PyMuPDF (`fitz`) for independent PDF verification; verified with PyMuPDF 1.27.2.3.
Not installed automatically; install into a Python you control, e.g. `python3 -m pip install pymupdf`, then pass `--python`.
