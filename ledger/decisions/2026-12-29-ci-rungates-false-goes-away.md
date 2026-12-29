# `ci.runGates: false` goes away

- Date: 2026-12-29
- Decided by: Niko Alho
- Status: accepted

CI runs the gates. The setting let CI accept a committed stamp instead, and anyone can write one by hand. A heavy gate is made cheaper by declaring its inputs. `update` stops before it writes anything in a project that has the setting, until that project's owner chooses how to go on.
