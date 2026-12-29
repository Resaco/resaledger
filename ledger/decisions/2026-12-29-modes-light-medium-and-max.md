# A project chooses a mode: light, medium or max

- Date: 2026-12-29
- Decided by: Niko Alho
- Status: accepted

One key, `mode`, says how much a project records and tests. It sets defaults the way `preset` does; a key written in the file wins. A project without it works as in 1.0.0-rc.5. The table is in [E: modes](../plan/E-modes.md#the-modes).

The condition was that it makes work with several agents faster. Four lanes at the same time, each with one change and one test of 6 s, all landed on the base: 33 s with 1.0.0-rc.5, 7 s when the lanes leave the tests to the landing. With one broken lane among them both take 32 s, because `land` then tries the lanes one at a time.

Guard-only mode stays [out of 1.0](2026-10-15-guard-only-mode-0-x-mode-guard-is-not.md): light keeps the records of work that is handed over, and the tests before the base.
