# L6 The fourth release candidate

- Status: done
- Lane: main
- Evidence:
  - `npm view resaledger dist-tags`: `next` is 1.0.0-rc.4 (2026-12-29); the tag `v1.0.0-rc.4` is on the release commit
  - Not verified: `verify` on the maintainer's machine, where two tests depend on where Node is installed ([Q7](../plan/Q-gates-by-risk.md#q7-this-repository-first))

## Plan

Release 1.0.0-rc.4 with T6 (a release pull request from the base branch does not re-judge task ownership), following
`docs/releasing.md`: version, release hashes, CHANGELOG section, release notes `docs/releases/v1.0.0-rc.4.md`, tag
`v1.0.0-rc.4` and push. The release workflow stages it on npm under `next`; the owner approves it with two-factor
authentication. Done when the version is on npm and a project that needs the fix runs it.
