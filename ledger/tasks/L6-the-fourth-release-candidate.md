# L6 The fourth release candidate

- Status: doing
- Lane: main
- Evidence: —

## Plan

Release 1.0.0-rc.4 with T6 (a release pull request from the base branch does not re-judge task ownership), following
`docs/releasing.md`: version, release hashes, CHANGELOG section, release notes `docs/releases/v1.0.0-rc.4.md`, tag
`v1.0.0-rc.4` and push. The release workflow stages it on npm under `next`; the owner approves it with two-factor
authentication. Done when the version is on npm and resaco-site runs it.
