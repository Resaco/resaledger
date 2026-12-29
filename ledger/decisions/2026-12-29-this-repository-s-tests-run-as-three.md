# This repository's tests run as three gates

- Date: 2026-12-29
- Decided by: Niko Alho
- Status: accepted
- Weakens: gates.verify

Part of the approved plan ([Q7](../plan/Q-gates-by-risk.md#q7-this-repository-first)). `npm test` still runs everything, and so does a change to the guard. The gates are now its three groups, each with what it reads: the repository's files, the guides, and the code. A change to a record or an image runs the first, under a second, and a change to a guide the first two.

`npm test` leaves the configuration, so the check names it as a gate that was removed. No test was: the three groups together are the same files, and a test in the first group fails when a group is missing from the gates.
