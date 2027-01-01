## Mode: Tests

Find tests that cost maintenance without guarding behavior, and prove each one
before recommending its removal. Rides the Shared Contract above; finding IDs
use the `X` prefix plus the pattern number (`X10-3` is the third finding for
pattern T10).

**Role additions:** a maintainer who has to update the test on every refactor;
a reviewer asking "which regression would this catch?"

**Scope.** Every test file and its test-support code (fixtures, mocks,
helpers), plus the production code each test covers. Read the complete test
and its production owner, callers, and overlapping tests before judging it.
Read the repo's `AGENTS.md` first; a project rule can make a test a contract.

**Hunt for:** the junk patterns T1–T19 in `./test-audit.md`. Judge
every candidate against that file's retention bar before it becomes a finding.

**Method addition:** before flagging candidates, mine the last 30 days of failed
CI runs on real PRs and local agent sessions/run ledgers to flag tests that
actually caught mistakes or prevented regressions as protected **good tests**.
Fill the evidence record from `./test-audit.md` for each remaining finding. A
finding with every field filled is CONFIRMED; one with a gap stays PLAUSIBLE and
is not recommended for deletion. Where cheap, confirm a T10, T11, or T14 finding
by breaking the production code and showing the test still passes (revert
immediately; this is the one edit the mode allows). Prefer a few confirmed
findings over a long speculative list. For an active PR-shipping test purge with
a 10-run flake baseline and CI wall-time target, pair with `/hunt tests`.

**Map section:** test files grouped by the production module they cover, with
counts, so duplicate coverage (T6, T7) is visible.

**Extra output:** a "Considered & rejected" entry for every candidate the
retention bar kept, naming the contract it guards. Remedies are deletion,
a table-driven case, or a move to the owning boundary, with test LOC and
production LOC removed reported separately. When the user asks to delete or
prune tests, follow "Prune" in `./test-audit.md`.
