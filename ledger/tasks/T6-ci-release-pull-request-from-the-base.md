# T6 CI: release pull request from the base branch does not re-judge task ownership

- Status: done
- Lane: fix/release-pr-ownership
- Evidence: commits 426990c, 1e9a436 and 1237f60; `node --test test/ci.test.mjs` 78/78, with a test that reproduces the failure and two that keep a fork branch named after the base and a head outside the base history judged; a project that uses it runs the same code. Locally `npm test` has two failures in `test/githooks.test.mjs` (Node lookup without PATH) that fail on `main` too on this machine.

## Plan

Found in a project that uses ResaLedger: a release pull request develop → main failed the ownership check when a
task was in doing on its lane in the previous release and changed since then on that lane. `ciPullRequest` takes the
head branch (`develop`) as the pull request's lane, so every such change looks like another lane's work, although
each one was judged when its lane's pull request merged into the base.

Fix: when the head branch is the configured base, skip the ownership and lane-copy checks; the other checks stay.
Test in `test/ci.test.mjs`: the release pull request passes, and the same change from another branch still fails.
