# L6 The fourth release candidate

- Status: doing
- Lane: main
- Evidence: —

## Plan

Release 1.0.0-rc.4 with T6 (a release pull request from the base branch does not re-judge task ownership), following
`docs/releasing.md`: version, release hashes, CHANGELOG section, release notes `docs/releases/v1.0.0-rc.4.md`, tag
`v1.0.0-rc.4` and push. The release workflow stages it on npm under `next`; the owner approves it with two-factor
authentication. Done when the version is on npm and resaco-site runs it.

## Handoff

The release is out: `npm view resaledger dist-tags` shows 1.0.0-rc.4 under `next`. Next step: set this task done with that as its evidence. `verify` does not pass on the maintainer's machine, because two tests in `test/githooks.test.mjs` depend on where Node is installed; [Q7](../plan/Q-gates-by-risk.md#q7-this-repository-first) repairs them. The next work is that plan, which awaits the owner.
