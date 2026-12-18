import { expect, test } from "bun:test"
import { createShim, openAiUsage } from "../src/shim.ts"
import { usageOf } from "../src/language-model.ts"
import type { AcpServerManager } from "../src/server-manager.ts"

const snapshotUsage = {
  contextUsed: 1200,
  contextSize: 200_000,
  inputTokens: 900,
  outputTokens: 50,
  thoughtTokens: 20,
  cachedReadTokens: 800,
}

const multiRequestUsage = {
  contextUsed: 24_000,
  contextSize: 200_000,
  inputTokens: 48_000,
  outputTokens: 900,
  thoughtTokens: 200,
  cachedReadTokens: 45_000,
}

const spentOnlyUsage = {
  inputTokens: 900,
  outputTokens: 50,
  thoughtTokens: 20,
  cachedReadTokens: 800,
}

function openCodeContext(sdk: ReturnType<typeof usageOf>) {
  return (
    (sdk.inputTokens.noCache ?? 0) +
    (sdk.inputTokens.cacheRead ?? 0) +
    (sdk.inputTokens.cacheWrite ?? 0) +
    (sdk.outputTokens.text ?? 0) +
    (sdk.outputTokens.reasoning ?? 0)
  )
}

test("maps ACP context occupancy without mixing turn-wide output or cache totals", () => {
  expect(openAiUsage(snapshotUsage)).toEqual({
    prompt_tokens: 1200,
    completion_tokens: 0,
    total_tokens: 1200,
  })
  expect(openAiUsage(spentOnlyUsage)).toEqual({
    prompt_tokens: 900,
    completion_tokens: 50,
    total_tokens: 950,
    prompt_tokens_details: { cached_tokens: 800 },
    completion_tokens_details: { reasoning_tokens: 20 },
  })
  expect(openAiUsage({ inputTokens: 10 })).toEqual({ prompt_tokens: 10, completion_tokens: 0, total_tokens: 10 })
  expect(openAiUsage({ inputTokens: 100, cachedReadTokens: 250 })).toEqual({
    prompt_tokens: 100,
    completion_tokens: 0,
    total_tokens: 100,
  })
  // Separate uncached input + cache reads (Claude style) confirmed by totalTokens.
  const separate = openAiUsage({ inputTokens: 2, cachedReadTokens: 15_743, outputTokens: 50, totalTokens: 15_795 })
  expect(separate).toEqual({
    prompt_tokens: 15_745,
    completion_tokens: 50,
    total_tokens: 15_795,
    prompt_tokens_details: { cached_tokens: 15_743 },
  })
  expect(usageOf(separate)).toEqual({
    inputTokens: { total: 15_745, noCache: 2, cacheRead: 15_743, cacheWrite: undefined },
    outputTokens: { total: 50, text: 50, reasoning: undefined },
  })
  // Claude's separate cache writes stay out of the uncached count.
  const written = openAiUsage({ inputTokens: 2, cachedWriteTokens: 8_193, outputTokens: 10, totalTokens: 8_205 })
  expect(written).toEqual({
    prompt_tokens: 8_195,
    completion_tokens: 10,
    total_tokens: 8_205,
    prompt_tokens_details: { cache_write_tokens: 8_193 },
  })
  expect(usageOf(written)).toEqual({
    inputTokens: { total: 8_195, noCache: 2, cacheRead: undefined, cacheWrite: 8_193 },
    outputTokens: { total: 10, text: 10, reasoning: undefined },
  })
  expect(
    usageOf(openAiUsage({ inputTokens: 2, cachedReadTokens: 100, cachedWriteTokens: 50, outputTokens: 1, totalTokens: 153 })),
  ).toEqual({
    inputTokens: { total: 152, noCache: 2, cacheRead: 100, cacheWrite: 50 },
    outputTokens: { total: 1, text: 1, reasoning: undefined },
  })
  // Inclusive inputTokens (OpenAI style) confirmed by totalTokens stays untouched.
  expect(openAiUsage({ inputTokens: 90, outputTokens: 30, thoughtTokens: 8, cachedReadTokens: 40, totalTokens: 120 })).toEqual({
    prompt_tokens: 90,
    completion_tokens: 30,
    total_tokens: 120,
    prompt_tokens_details: { cached_tokens: 40 },
    completion_tokens_details: { reasoning_tokens: 8 },
  })
  expect(openAiUsage({ contextSize: 100 })).toBeUndefined()
  expect(openAiUsage(undefined)).toBeUndefined()
})

test("maps chat-completions usage to AI SDK usage and guards inconsistent breakdowns", () => {
  expect(usageOf(openAiUsage(spentOnlyUsage))).toEqual({
    inputTokens: { total: 900, noCache: 100, cacheRead: 800, cacheWrite: undefined },
    outputTokens: { total: 50, text: 30, reasoning: 20 },
  })
  expect(
    usageOf({
      prompt_tokens: 24_000,
      completion_tokens: 900,
      prompt_tokens_details: { cached_tokens: 45_000 },
      completion_tokens_details: { reasoning_tokens: 1200 },
    }),
  ).toEqual({
    inputTokens: { total: 24_000, noCache: 24_000, cacheRead: undefined, cacheWrite: undefined },
    outputTokens: { total: 900, text: 900, reasoning: undefined },
  })
  expect(usageOf({}).inputTokens.total).toBeUndefined()
})

test("keeps derived context equal to ACP occupancy when cache reads exceed occupancy", async () => {
  const wire = openAiUsage(multiRequestUsage)
  expect(wire).toEqual({ prompt_tokens: 24_000, completion_tokens: 0, total_tokens: 24_000 })
  const sdk = usageOf(wire)
  expect(sdk).toEqual({
    inputTokens: { total: 24_000, noCache: 24_000, cacheRead: undefined, cacheWrite: undefined },
    outputTokens: { total: 0, text: 0, reasoning: undefined },
  })
  expect(openCodeContext(sdk)).toBe(24_000)

  const finish = await finalChunk(true, multiRequestUsage)
  expect(finish.usage).toEqual({ prompt_tokens: 24_000, completion_tokens: 0, total_tokens: 24_000 })
  expect(openCodeContext(usageOf(finish.usage))).toBe(24_000)
})

async function finalChunk(reportUsage: boolean, turnUsage = snapshotUsage) {
  const manager = {
    list: [{ config: { id: "fake" }, models: [{ id: "model-a", name: "Model A" }] }],
    run: async () => ({ stopReason: "end_turn", text: "ok", usage: turnUsage }),
  } as unknown as AcpServerManager
  const shim = await createShim({
    manager,
    resolveModel: (id) => (id === "fake::model-a" ? { server: "fake", model: "model-a" } : undefined),
    reportUsage,
  })
  try {
    const response = await fetch(`${shim.url}/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "fake::model-a", stream: true, messages: [{ role: "user", content: "hi" }] }),
    })
    const frames = (await response.text())
      .split("\n")
      .filter((line) => line.startsWith("data: {"))
      .map((line) => JSON.parse(line.slice(6)))
    return frames.find((frame) => frame.choices?.[0]?.finish_reason)
  } finally {
    await shim.close()
  }
}

test("the shim reports usage on the finish chunk only when enabled", async () => {
  expect((await finalChunk(true)).usage).toEqual({ prompt_tokens: 1200, completion_tokens: 0, total_tokens: 1200 })
  expect((await finalChunk(false)).usage).toBeUndefined()
})
