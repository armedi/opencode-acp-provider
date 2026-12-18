import { expect, test } from "bun:test"
import { createShim, openAiUsage } from "../src/shim.ts"
import { usageOf } from "../src/language-model.ts"
import type { AcpServerManager } from "../src/server-manager.ts"

const usage = { contextUsed: 1200, contextSize: 200_000, inputTokens: 900, outputTokens: 50, thoughtTokens: 20, cachedReadTokens: 800 }

test("maps ACP usage to chat-completions usage with the context occupancy as prompt tokens", () => {
  expect(openAiUsage(usage)).toEqual({
    prompt_tokens: 1200,
    completion_tokens: 50,
    total_tokens: 1250,
    prompt_tokens_details: { cached_tokens: 800 },
    completion_tokens_details: { reasoning_tokens: 20 },
  })
  expect(openAiUsage({ inputTokens: 10 })).toEqual({ prompt_tokens: 10, completion_tokens: 0, total_tokens: 10 })
  expect(openAiUsage({ contextSize: 100 })).toBeUndefined()
  expect(openAiUsage(undefined)).toBeUndefined()
})

test("maps chat-completions usage to AI SDK usage", () => {
  expect(usageOf(openAiUsage(usage))).toEqual({
    inputTokens: { total: 1200, noCache: 400, cacheRead: 800, cacheWrite: undefined },
    outputTokens: { total: 50, text: 30, reasoning: 20 },
  })
  expect(usageOf({}).inputTokens.total).toBeUndefined()
})

async function finalChunk(reportUsage: boolean) {
  const manager = {
    list: [{ config: { id: "fake" }, models: [{ id: "model-a", name: "Model A" }] }],
    run: async () => ({ stopReason: "end_turn", text: "ok", usage }),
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
  expect((await finalChunk(true)).usage).toMatchObject({ prompt_tokens: 1200, completion_tokens: 50 })
  expect((await finalChunk(false)).usage).toBeUndefined()
})
