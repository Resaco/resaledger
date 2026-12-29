# 2026-12-29 · This repository first, measured

- Lane: gates-by-risk
- Tasks: Q7

Q7 on this machine, one line changed each time. A guide: 6.8 s; before, nothing ran although tests read it. The README or a record: 0.3 to 0.4 s. The installer: 25 s, and the guard: 26 s; both 29 s before, since one suite covers them. Three lanes with one such change each, verified at the same time and landed together: 92 s, with one full run (27 s) for the landing of all three. The lanes take turns on the machine, so the guide's lane took 64 s for 7 s of its own work.

Trying the update on copies of other projects, switching off refusals one at a time (83 of 257, in two samples) and running the audit's attacks again found three faults, now fixed: an interrupted `land` blamed the lanes and could still move the base; a push checked with `--base` and `--head` outside GitHub ran no gates and did not say so; and `handoff` before the first commit stopped with git's error. Most refusals without a test were the ones for a git command that fails or a commit that cannot be read, so those now have tests.

What stays: a branch still decides what its own `npm test` does, and CI does not point it out when a task empties the script. The older guard on the base refuses a configuration with `inputs`, so the update goes in before the split.
