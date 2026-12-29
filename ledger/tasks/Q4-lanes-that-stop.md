# Q4 Lanes that stop

- Status: done
- Lane: gates-by-risk
- Depends on: Q3
- Plan: [Q-gates-by-risk.md](../plan/Q-gates-by-risk.md#q4-lanes-that-stop)
- Evidence: `node --test test/lease.test.mjs`: 16 of 16; a task of a lane at work is refused, a takeover starts from the old lane's commits, and of two takeovers made at once exactly one holds · `npm test`: 1212 of 1214, 2 skipped, 0 failed

## Notes

- A lane on another machine shows only its pushed commits. Its agent's tool calls and gate runs are kept in its own clone.
- `--anyway` is for a person. The agent hooks refuse it, but an agent without hooks can still type it; the takeover is recorded either way.
- A first gate run has no earlier time to go by, so it counts as half an hour.
