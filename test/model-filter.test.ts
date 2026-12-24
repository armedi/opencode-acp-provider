import { expect, test } from "bun:test"
import { visibleModels } from "../src/model-filter.ts"
import { inventoryKey } from "../src/inventory.ts"

const models = ["gemini-4-neon", "gemini-helium", "claude-opus-5-5", "claude-sonnet-5-5", "gpt.5"].map((id) => ({ id }))
const ids = (config: { models?: string[]; excludeModels?: string[] }) => visibleModels(models, config).map((model) => model.id)

test("hides excluded models, by exact id or with * wildcards, and keeps new ones visible", () => {
  expect(ids({ excludeModels: ["claude-*"] })).toEqual(["gemini-4-neon", "gemini-helium", "gpt.5"])
  expect(ids({ excludeModels: ["gemini-helium", "*sonnet*"] })).toEqual(["gemini-4-neon", "claude-opus-5-5", "gpt.5"])
  expect(ids({})).toEqual(models.map((model) => model.id))
})

test("applies the allowlist first, then the exclusions", () => {
  expect(ids({ models: ["gemini-4-neon", "claude-opus-5-5"], excludeModels: ["claude-*"] })).toEqual(["gemini-4-neon"])
})

test("treats regex characters in a pattern literally", () => {
  expect(ids({ excludeModels: ["gpt.*"] })).toEqual(["gemini-4-neon", "gemini-helium", "claude-opus-5-5", "claude-sonnet-5-5"])
  expect(ids({ excludeModels: ["gpt?5"] })).toEqual(models.map((model) => model.id))
})

test("a configuration without exclusions keeps its cached inventory key", () => {
  const config = { id: "agy", command: ["agy", "acp"], models: ["gemini-4-neon"] }
  expect(inventoryKey({ ...config, excludeModels: [] })).toBe(inventoryKey(config))
  expect(inventoryKey({ ...config, excludeModels: ["claude-*"] })).not.toBe(inventoryKey(config))
  expect(inventoryKey({ ...config, excludeModels: "claude-*" })).toBe(inventoryKey({ ...config, excludeModels: ["claude-*"] }))
  // A malformed value must not reuse the inventory cached without exclusions.
  for (const malformed of [false, null]) {
    expect(inventoryKey({ ...config, excludeModels: malformed as never })).not.toBe(inventoryKey(config))
  }
})

test("accepts a single pattern as a string and rejects other shapes with the server named", () => {
  expect(visibleModels(models, { id: "agy", excludeModels: "claude-*" }).map((model) => model.id))
    .toEqual(["gemini-4-neon", "gemini-helium", "gpt.5"])
  expect(() => visibleModels(models, { id: "agy", excludeModels: null })).toThrow("must be an array of model id patterns")
  expect(() => visibleModels(models, { id: "agy", excludeModels: false })).toThrow('ACP server "agy": "excludeModels" must be an array')
  expect(() => visibleModels(models, { id: "agy", excludeModels: ["claude-*", 3] })).toThrow("must be an array of model id patterns")
})

test("* also matches across a newline in an id", () => {
  expect(visibleModels([{ id: "a\nb" }], { excludeModels: ["*"] })).toEqual([])
})
