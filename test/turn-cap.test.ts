import { expect, test } from "bun:test"
import { longestTurnCap } from "../src/index.ts"

test("a reload drains for the longest positive turn cap of the plugin and its servers", () => {
  expect(longestTurnCap(1_800_000, [{ promptTimeoutMs: 3_600_000 }, {}])).toBe(3_600_000)
  expect(longestTurnCap(1_800_000, [{ promptTimeoutMs: 60_000 }])).toBe(1_800_000)
  expect(longestTurnCap(undefined, [{ promptTimeoutMs: 7_200_000 }])).toBe(7_200_000)
  // 0 disables the turn cap; it must not turn into an instant drain.
  expect(longestTurnCap(0, [{ promptTimeoutMs: 0 }])).toBeUndefined()
  expect(longestTurnCap(undefined, [])).toBeUndefined()
})
