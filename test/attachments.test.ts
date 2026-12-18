import { expect, test } from "bun:test"
import { mkdtemp, readFile, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { attachmentOf, currentTurnAttachments, parseAttachments, promptBlocks } from "../src/attachments.ts"
import { buildPrompts, historyLimits, textOf } from "../src/prompt.ts"
import { createShim } from "../src/shim.ts"
import type { AcpServerManager } from "../src/server-manager.ts"

const PNG = Buffer.from("89504e470d0a1a0a", "hex")
const PNG_BASE64 = PNG.toString("base64")

test("decodes AI SDK and chat-completions attachment parts", async () => {
  expect(await attachmentOf({ type: "file", mediaType: "image/png", data: new Uint8Array(PNG), filename: "a.png" }))
    .toEqual({ mediaType: "image/png", data: PNG_BASE64, name: "a.png" })
  expect(await attachmentOf({ type: "file", mediaType: "application/pdf", data: PNG_BASE64 }))
    .toEqual({ mediaType: "application/pdf", data: PNG_BASE64 })
  expect(await attachmentOf({ type: "image", image: new URL(`data:image/jpeg;base64,${PNG_BASE64}`) }))
    .toEqual({ mediaType: "image/jpeg", data: PNG_BASE64 })
  expect(await attachmentOf({ type: "image_url", image_url: { url: `data:image/webp;base64,${PNG_BASE64}` } }))
    .toEqual({ mediaType: "image/webp", data: PNG_BASE64 })
  expect(await attachmentOf({ type: "file", file: { file_data: `data:application/pdf;base64,${PNG_BASE64}`, filename: "b.pdf" } }))
    .toEqual({ mediaType: "application/pdf", data: PNG_BASE64, name: "b.pdf" })
  expect(await attachmentOf({ type: "input_audio", input_audio: { data: PNG_BASE64, format: "mp3" } }))
    .toEqual({ mediaType: "audio/mp3", data: PNG_BASE64 })
})

test("skips text, remote URLs and unknown parts", async () => {
  expect(await attachmentOf({ type: "text", text: "hi" })).toBeUndefined()
  expect(await attachmentOf({ type: "file", mediaType: "text/plain", data: "aGk=" })).toBeUndefined()
  expect(await attachmentOf({ type: "file", mediaType: "image/png", data: new URL("https://example.com/a.png") })).toBeUndefined()
  expect(await attachmentOf({ type: "reasoning", text: "x" })).toBeUndefined()
})

test("takes attachments from the current turn only", async () => {
  const image = (name: string) => ({ type: "file", mediaType: "image/png", data: PNG_BASE64, filename: name })
  const attachments = await currentTurnAttachments([
    { role: "user", content: [{ type: "text", text: "old" }, image("old.png")] },
    { role: "assistant", content: "seen" },
    { role: "user", content: [{ type: "text", text: "first" }, image("one.png")] },
    { role: "user", content: [image("two.png")] },
  ])
  expect(attachments.map((a) => a.name)).toEqual(["one.png", "two.png"])
})

test("parses the acp_attachments body field and drops malformed entries", () => {
  expect(parseAttachments(undefined)).toBeUndefined()
  expect(parseAttachments([{ mediaType: "image/png", data: "eA==" }, { mediaType: 1 }, null]))
    .toEqual([{ mediaType: "image/png", data: "eA==" }])
})

test("sends attachments as the blocks the agent supports", async () => {
  const blocks = await promptBlocks("look", [
    { mediaType: "image/png", data: PNG_BASE64 },
    { mediaType: "audio/wav", data: PNG_BASE64 },
    { mediaType: "application/pdf", data: PNG_BASE64, name: "spec sheet.pdf" },
  ], { image: true, audio: true, embeddedContext: true })
  expect(blocks).toEqual([
    { type: "text", text: "look" },
    { type: "image", data: PNG_BASE64, mimeType: "image/png" },
    { type: "audio", data: PNG_BASE64, mimeType: "audio/wav" },
    { type: "resource", resource: { uri: "attachment:///spec%20sheet.pdf", mimeType: "application/pdf", blob: PNG_BASE64 } },
  ])
})

test("falls back to a temp file path for content the agent does not take inline", async () => {
  const dir = await mkdtemp(join(tmpdir(), "acp-attachments-"))
  try {
    const blocks = await promptBlocks("look", [
      { mediaType: "image/png", data: PNG_BASE64 },
      { mediaType: "application/pdf", data: PNG_BASE64 },
    ], { image: true }, dir)
    if (typeof blocks === "string") throw new Error("expected content blocks")
    expect(blocks[1]).toEqual({ type: "image", data: PNG_BASE64, mimeType: "image/png" })
    const text = (blocks[0] as { text: string }).text
    const match = /\[Attached file \(application\/pdf\): (.+\.pdf)\]/.exec(text)
    expect(match).not.toBeNull()
    expect(await readFile(match![1]!)).toEqual(PNG)
    // The same bytes map to the same file.
    const again = await promptBlocks("", [{ mediaType: "application/pdf", data: PNG_BASE64 }], {}, dir)
    expect(JSON.stringify(again)).toContain(match![1]!.replaceAll("\\", "\\\\"))
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test("leaves a prompt without attachments as plain text", async () => {
  expect(await promptBlocks("hello", [], { image: true })).toBe("hello")
})

test("marks attachments in user text so an attachment-only turn is not empty", () => {
  expect(textOf({ role: "user", content: [{ type: "file", mediaType: "image/png", data: "eA==", filename: "shot.png" }] }))
    .toBe("[attachment: shot.png]")
  expect(textOf({ role: "user", content: [{ type: "text", text: "see" }, { type: "image_url", image_url: { url: "data:," } }] }))
    .toBe("see\n[attachment: image]")
  expect(textOf({ role: "assistant", content: [{ type: "file", mediaType: "image/png", data: "eA==" }] })).toBe("")
  const prompts = buildPrompts([
    { role: "user", content: "hi" },
    { role: "assistant", content: "hello" },
    { role: "user", content: [{ type: "file", mediaType: "image/png", data: "eA==" }] },
  ], historyLimits({}), false)
  expect(prompts.reused).toBe("[attachment: image/png]")
})

test("the shim forwards attachments from both request shapes to the manager", async () => {
  const calls: Array<{ attachments?: unknown }> = []
  const manager = {
    list: [{ config: { id: "fake" }, models: [{ id: "model-a", name: "Model A" }] }],
    run: async (input: { attachments?: unknown }) => {
      calls.push(input)
      return { stopReason: "end_turn", text: "ok" }
    },
  } as unknown as AcpServerManager
  const shim = await createShim({
    manager,
    resolveModel: (id) => (id === "fake::model-a" ? { server: "fake", model: "model-a" } : undefined),
  })
  const post = (body: Record<string, unknown>) =>
    fetch(`${shim.url}/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "fake::model-a", ...body }),
    })
  try {
    await post({
      messages: [{ role: "user", content: [{ type: "text", text: "what is this" }, { type: "image_url", image_url: { url: `data:image/png;base64,${PNG_BASE64}` } }] }],
    })
    await post({
      messages: [{ role: "user", content: "what is this\n[attachment: a.png]" }],
      acp_attachments: [{ mediaType: "image/png", data: PNG_BASE64, name: "a.png" }],
    })
    await post({
      messages: [{ role: "user", content: [{ type: "image_url", image_url: { url: `data:image/png;base64,${PNG_BASE64}` } }] }],
    }).then((r) => expect(r.status).toBe(200))
    expect(calls.map((c) => c.attachments)).toEqual([
      [{ mediaType: "image/png", data: PNG_BASE64 }],
      [{ mediaType: "image/png", data: PNG_BASE64, name: "a.png" }],
      [{ mediaType: "image/png", data: PNG_BASE64 }],
    ])
  } finally {
    await shim.close()
  }
})
