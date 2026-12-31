# Accepted contract deviations and scope decisions (VS0 acceptance)

## D1. T02/T03 exit codes (accepted interface deviation)
The historical acceptance criteria asked for distinct process exit codes (e.g. 3 = validation failure, 4 = pin/source mismatch).
The bridge keeps its published taxonomy: `0` verified, `2` blocked by a fail-closed rule (nothing released), `1` usage/internal error.
Distinct causes are distinguished by the machine-readable `blocks[].code` in the single JSON result (for example `PIN_FORMAT`, `PIN_MISSING`,
`SOURCE_REPO`, `LIVE_NOT_DESCENDANT`, `SOURCE_INVALID`, `INPUT_SYNTHETIC`, `INPUT_REAL_IN_SYNTHETIC`, `DIR_NOT_EMPTY`, `CLOCK_OVERRIDE`).
Callers must normalize on `exit_code` + `blocks[].code`. Regression: `T02/T03 accepted interface deviation` in `tests/bridge/acceptance-gaps.test.ts`.

## D2. Education is outside the initial pilot (T10)
Only the `projects` section and the configured pilot records are supported. Education records or labels are withheld (`outside the pilot` /
`only the projects section is supported`), never rendered, and do not break a projects run. No education feature was added.

## D3. Enforced offline execution is OS-level containment, external to the bridge (T12)
`scripts/offline-exec.sh` (and `npm run bridge:offline`, `npm run test:offline`) run commands under macOS `sandbox-exec` with outbound network denied,
a scrubbed environment and a private per-run HOME/TMPDIR. A probe proves denial (EPERM) before anything runs; if `sandbox-exec` is missing, the probe
does not show denial, or the platform is not macOS, nothing runs and the result is `CONTAINMENT_UNAVAILABLE` (exit 1). The compiler runs in-process
inside that containment; the bridge itself implements no network layer. Plain `npm run bridge` is not contained and must not be used for real runs.

## D4. Clock (all criteria)
`--now` exists only for synthetic reproducibility. A non-synthetic run with `--now`, or with a date other than the current UTC date, is refused
(`USAGE` from the CLI, `CLOCK_OVERRIDE` from the library). Approval freshness (`as_of` age) therefore always uses real time for real runs.

## D5. Adversarial rewrite tests use renderable variants (T08)
The four adversarial rewrites are tested verbatim at the registry/eligibility surface and, because wording with no job-relevant terms is not
selected by the compiler, in renderable variants (same factual caveat, wrapped in JD skill terms) at the document, library and PDF surfaces.
