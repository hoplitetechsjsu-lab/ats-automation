# Proposed eligibility rules and mappings (awaiting user decision)

Nothing here is inferred from real data. Defaults live in `src/bridge/eligibility.ts` (`DEFAULT_POLICY_RULES`); the mapping file is user-supplied.

| rule | proposed default | notes |
|---|---|---|
| record `confidentiality` | must equal `public` | restricted/private always withheld |
| `cv_exclusion` | must not be true | |
| `needs_verification` | must be empty | |
| record `status` | ongoing-safe-to-mention, ongoing-contribution-established-result-unknown, completed-result-pending, completed-validated-result | others withheld |
| record `maturity` | implemented, tested, deployed, adopted | `proposed` withheld |
| claim `evidence_confidence` | commit-proven, test-proven, firsthand | doc-claimed, unverified withheld |
| label `date_basis` | engagement-period, event-dates | commit-activity withheld |
| label `end: null` | record status must start `ongoing-` and `as_of` within 90 days | |
| entries | exactly one eligible label per record, at least one eligible bullet | |
| characters | printable ASCII only, no repeated spaces; never rewritten | decision D7 |

## Mapping file (user must approve)
Proposed starting point, **not applied to any real data**:
`ownership`: built->designed, implemented->integrated, designed->designed, developed->contributed, co-developed->contributed, directed->contributed, contributed->contributed, supported->contributed, investigated->researched, validated->evaluated; `proposed` unmapped.
`evidence_level`: commit-proven->direct, test-proven->direct, firsthand->supported_inference (only `direct` counts toward ATS coverage).
Unmapped values withhold the bullet. `planned` is never a legal target.
