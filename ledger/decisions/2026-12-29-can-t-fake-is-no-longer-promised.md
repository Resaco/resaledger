# "Can't fake" is no longer promised

- Date: 2026-12-29
- Decided by: Niko Alho
- Status: accepted

The words leave the README, the specification, the package and the plugin. A pull request brings its own test code, so no check can prove that the tests mean anything. What is promised instead: CI ran the command the base names, on this version, and it passed. Without CI, the gates guard against haste and forgetting, not against a lie. [What can be promised](../plan/Q-gates-by-risk.md#what-can-be-promised) has the whole table.
