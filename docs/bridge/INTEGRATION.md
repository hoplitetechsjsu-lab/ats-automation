# Integration, recovery and the human boundary

The bridge turns approved evidence + private policy + a job description into a
verified resume release. It is **not** an application tracker, communications tool or interview module, and it is not a
canonical store: the evidence repository owns evidence and approvals; the release directory owns the released bytes.

## Trust boundary (one way)
approved evidence (Git objects at a full pin, live tip re-checked) + approved profile/mapping + JD
-> eligibility/export -> compile in fresh quarantine, network denied (`bridge:offline`) -> independent verifier
(HTML, PDF, report, provenance, omissions) -> ledgers -> release directory (`verified_pending_human_review`)
-> `confirm-release` by a person at a terminal -> `human_confirmed`.
Failed or ambiguous runs release nothing (exit 2, empty release directory). No agent can confirm: `confirm-release` refuses
without an interactive terminal, refuses synthetic releases, refuses stale evidence and never overwrites a confirmation.
The confirmation is an **unsigned** attestation (the same trust level as a TTY approval); it binds the phrase to the sha256 of
every released file, so any later byte change invalidates it. Compiler or verifier acceptance is never evidence approval.

## What downstream modules may consume
Call `npm run bridge:offline -- inspect-release --release-dir D [--source-repo R --pinned-rev P --profile-file F --mapping-file M]`.
stdout is one JSON document matching `release_report_schema` (`npm run bridge -- contract`): `release_id` (sha256 over the
released file hashes), `release_state`, `synthetic`, `human_confirmed`, `fresh`, `files` (sha256), `counts`, approval ids
(rendered/omitted), `eligibility_digest`, `source` revisions, `blocks`, `checks`. It never contains resume, profile or JD text.
Application tracking should store only `release_id` plus a path/URI reference and re-run `inspect-release` before use; interview
preparation should read the provenance ledger by approval id, not copy wording. Treat `fresh: null` as unknown and
`fresh: false` or any block as unusable. Contract version "1": fields may be added, never repurposed.

## Block codes added here
`RELEASE_FILES` (missing/extra/linked file), `RELEASE_MANIFEST`, `RELEASE_TAMPERED` (bytes differ from what the verifier approved,
or from quarantine), `CONFIRMATION_INVALID`, `STALE_RELEASE` (revocation, veto, changed inputs or a different pin),
`RELEASE_EXPIRED` (older than `--max-release-age-days`, default 30), `CONFIRM_NEEDS_HUMAN`, `CONFIRM_REJECTED`,
`CONFIRM_SYNTHETIC`, `ALREADY_CONFIRMED`.

## Recovery
- A blocked `run` leaves an empty release directory and a populated quarantine directory (it names restricted records; keep it
  private). Fix the cause (usually evidence, approvals or inputs, not thresholds), then rerun with **new** empty directories.
  Never reuse or edit a quarantine directory; `verify` re-checks one without releasing.
- A stale or expired release is discarded and regenerated; never patched. Releases are immutable.
- `inspect-release --quarantine-dir Q` proves a release equals its quarantine set and re-verifies it, for hand-offs.
- A crash mid-run cannot produce a partial release: files are copied only after verification and hash-checked after copying; the
  error path empties the release directory.

## Before a real run (human input)
Nothing real ships with this repository. The user supplies all of it:
1. **Wording and labels** - the bullet text and entry label for each record, approved in the evidence repository's `approvals/resume-approvals.yaml` (append only; agents never write there).
2. **Per-bullet mapping** - ownership and evidence level per bullet (`mapping.yaml`; starting proposals are in `PROPOSED-RULES.md`).
3. **Profile** - name, location, email, links, skills allowlist and per-bullet skills (`profile.yaml`, `approval.status: user-approved`).
4. **Target job description** - a real file the user chooses.
5. **Pin** - the full 40-hex commit of the evidence repository that contains those approvals.
Then: `bridge:offline validate` -> `run` -> read `resume.pdf` -> `confirm-release` at your own terminal.
