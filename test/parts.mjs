// describe and test for the test files. scripts/test.mjs runs a slow file several times side by
// side, each run with TEST_PART=<n>/<of>, and every test belongs to exactly one of the runs. So a
// test may not lean on what another one did; tests that do are the steps of one sequence. Without
// TEST_PART a file runs whole.
import { describe, test as nodeTest } from 'node:test'

export { describe }
/** A test inside a sequence. */
export const step = nodeTest

const [part, parts] = (process.env.TEST_PART ?? '1/1').split('/').map(Number)
if (!(Number.isInteger(part) && Number.isInteger(parts) && part >= 1 && part <= parts)) throw new Error(`TEST_PART is "${process.env.TEST_PART}", not <n>/<of>`)
// Not for the programs the tests start.
delete process.env.TEST_PART

let count = 0
function mine() {
  count += 1
  return count % parts === part % parts
}

/** node:test's test, when it belongs to this run. */
export function test(...args) {
  return mine() ? nodeTest(...args) : undefined
}

/** A describe whose steps lean on each other, so that they run together. */
export function sequence(...args) {
  return mine() ? describe(...args) : undefined
}
