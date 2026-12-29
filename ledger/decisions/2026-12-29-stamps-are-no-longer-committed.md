# Stamps are no longer committed

- Date: 2026-12-29
- Decided by: Niko Alho
- Status: accepted

Results live in the clone's common git folder, per gate and by what the gate reads, and every worktree shares them. `verified/` goes away. A new clone has no results, so `handoff` runs what is missing: no new command for a solo developer, only one wait.
