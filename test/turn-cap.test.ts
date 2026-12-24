import { expect, test } from "bun:test"
import { DEFAULT_TURN_CAP_MS, MAX_TIMER_MS, effectiveTurnCap, reloadDrainBudget } from "../src/turn-cap.ts"
import { UnsolicitedTurn } from "../src/unsolicited.ts"

test("a server's cap overrides the plugin's, is clamped to the timer limit, and stays undefined when unset", () => {
  expect(effectiveTurnCap(1_800_000, 3_600_000)).toBe(3_600_000)
  expect(effectiveTurnCap(1_800_000, undefined)).toBe(1_800_000)
  expect(effectiveTurnCap(undefined, 0)).toBe(0)
  expect(effectiveTurnCap(undefined, 30 * 86_400_000)).toBe(MAX_TIMER_MS)
  expect(effectiveTurnCap(undefined, undefined)).toBeUndefined()
  // An invalid override inherits the plugin's cap rather than the default.
  expect(effectiveTurnCap(60_000, -1)).toBe(60_000)
  expect(effectiveTurnCap(undefined, Number.NaN)).toBeUndefined()
})

test("a reload drains for the longest turn any enabled server may run", () => {
  // A short override must not shorten another server's default.
  expect(reloadDrainBudget(undefined, [{ promptTimeoutMs: 60_000 }, {}])).toBe(DEFAULT_TURN_CAP_MS)
  expect(reloadDrainBudget(undefined, [{ promptTimeoutMs: 7_200_000 }, {}])).toBe(7_200_000)
  expect(reloadDrainBudget(3_600_000, [{ promptTimeoutMs: 60_000 }, {}])).toBe(3_600_000)
  // A disabled server's cap does not count.
  expect(reloadDrainBudget(undefined, [{ promptTimeoutMs: 7_200_000, disabled: true }, { promptTimeoutMs: 60_000 }])).toBe(60_000)
  // An empty entry in the configured list is skipped, as the manager does.
  expect(reloadDrainBudget(undefined, [{ promptTimeoutMs: 7_200_000 }, null as never])).toBe(7_200_000)
  expect(reloadDrainBudget(undefined, [null as never])).toBe(DEFAULT_TURN_CAP_MS)
  // An uncapped turn gets the default budget rather than an instant drain or none at all.
  expect(reloadDrainBudget(0, [{}])).toBe(DEFAULT_TURN_CAP_MS)
  expect(reloadDrainBudget(undefined, [{ promptTimeoutMs: 0 }, { promptTimeoutMs: 60_000 }])).toBe(DEFAULT_TURN_CAP_MS)
  expect(reloadDrainBudget(undefined, [])).toBe(DEFAULT_TURN_CAP_MS)
  expect(reloadDrainBudget(undefined, [{ promptTimeoutMs: 40 * 86_400_000 }])).toBe(MAX_TIMER_MS)
})

test("an unsolicited turn keeps its default cap when no maxTurnMs is passed", () => {
  const turn = new UnsolicitedTurn({ description: "d", text: "t" } as never)
  expect((turn as unknown as { timing: { maxTurnMs: number } }).timing.maxTurnMs).toBe(30 * 60_000)
  turn.finish("end_turn")
})
