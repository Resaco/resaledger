# T6 CI: release pull request from the base branch does not re-judge task ownership

- Status: doing
- Lane: fix/release-pr-ownership
- Evidence: —

## Plan

Found in resaco-site (PE12.3, 3.12.2026): a release pull request develop → main failed the ownership check when a
task was in doing on its lane in the previous release and changed since then on that lane. `ciPullRequest` takes the
head branch (`develop`) as the pull request's lane, so every such change looks like another lane's work, although
each one was judged when its lane's pull request merged into the base.

Fix: when the head branch is the configured base, skip the ownership and lane-copy checks; the other checks stay.
Test in `test/ci.test.mjs`: the release pull request passes, and the same change from another branch still fails.
