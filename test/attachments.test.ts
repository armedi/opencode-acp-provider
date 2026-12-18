import { expect, test } from "bun:test"
import { createHash } from "node:crypto"
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import {
  attachmentOf,
  currentTurnAttachments,
  defaultAttachmentDir,
  parseAttachments,
  promptBlocks,
  supportsEmbeddedPdf,
} from "../src/attachments.ts"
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

test("detects adapters that support native embedded PDF documents", () => {
  expect(supportsEmbeddedPdf({ embeddedContext: true }, "@agentclientprotocol/claude-agent-acp", "0.99.0")).toBe(true)
  expect(supportsEmbeddedPdf({ embeddedContext: true }, "@agentclientprotocol/claude-agent-acp", "1.2.0")).toBe(true)
  expect(supportsEmbeddedPdf({ embeddedContext: true }, "@agentclientprotocol/claude-agent-acp", "0.98.5")).toBe(false)
  expect(supportsEmbeddedPdf({ embeddedContext: false }, "@agentclientprotocol/claude-agent-acp", "0.99.0")).toBe(false)
  expect(supportsEmbeddedPdf({ embeddedContext: true }, "@agentclientprotocol/codex-acp", "2.16.1")).toBe(false)
  expect(supportsEmbeddedPdf({ embeddedContext: true }, "fake-agent", "1.0.0")).toBe(false)
})

test("sends PDFs as resource blobs only when embeddedPdf is enabled, and spills other binaries", async () => {
  const dir = await mkdtemp(join(tmpdir(), "acp-attachments-"))
  try {
    const inlineBlocks = await promptBlocks("look", [
      { mediaType: "image/png", data: PNG_BASE64 },
      { mediaType: "audio/wav", data: PNG_BASE64 },
      { mediaType: "application/pdf", data: PNG_BASE64, name: "spec sheet.pdf" },
      { mediaType: "application/zip", data: PNG_BASE64, name: "archive.zip" },
    ], { image: true, audio: true, embeddedContext: true, embeddedPdf: true }, dir)
    if (typeof inlineBlocks === "string") throw new Error("expected content blocks")
    expect(inlineBlocks.slice(1)).toEqual([
      { type: "image", data: PNG_BASE64, mimeType: "image/png" },
      { type: "audio", data: PNG_BASE64, mimeType: "audio/wav" },
      { type: "resource", resource: { uri: "attachment:///spec%20sheet.pdf", mimeType: "application/pdf", blob: PNG_BASE64 } },
    ])
    expect((inlineBlocks[0] as { text: string }).text).toMatch(/^look\n\n\[Attached file \(application\/zip\): .+\.zip\]$/)

    const spilledBlocks = await promptBlocks("look", [
      { mediaType: "application/pdf", data: PNG_BASE64, name: "spec sheet.pdf" },
    ], { image: true, audio: true, embeddedContext: true }, dir)
    if (typeof spilledBlocks === "string") throw new Error("expected content blocks")
    expect(spilledBlocks).toHaveLength(1)
    const match = /^look\n\n\[Attached file \(application\/pdf\): (.+\.pdf)\]$/.exec((spilledBlocks[0] as { text: string }).text)
    expect(match).not.toBeNull()
    expect(await readFile(match![1]!)).toEqual(PNG)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test("falls back to a private temp file and refuses to reuse untrusted pre-existing files", async () => {
  const dir = await mkdtemp(join(tmpdir(), "acp-attachments-"))
  try {
    const preExisting = join(dir, `${createHash("sha256").update(PNG).digest("hex").slice(0, 16)}.pdf`)
    await writeFile(preExisting, "untrusted")

    const blocks = await promptBlocks("look", [
      { mediaType: "image/png", data: PNG_BASE64 },
      { mediaType: "application/pdf", data: PNG_BASE64 },
    ], { image: true }, dir)
    if (typeof blocks === "string") throw new Error("expected content blocks")
    expect(blocks[1]).toEqual({ type: "image", data: PNG_BASE64, mimeType: "image/png" })
    const text = (blocks[0] as { text: string }).text
    const match = /\[Attached file \(application\/pdf\): (.+\.pdf)\]/.exec(text)
    expect(match).not.toBeNull()
    expect(match![1]).not.toBe(preExisting)
    expect(await readFile(preExisting, "utf8")).toBe("untrusted")
    expect(await readFile(match![1]!)).toEqual(PNG)
    if (process.platform !== "win32") {
      expect((await stat(match![1]!)).mode & 0o777).toBe(0o600)
    }

    // Content written by this store is reused on subsequent turns.
    const pdfBytes = Buffer.from("%PDF-1.4\n")
    const first = await promptBlocks("", [{ mediaType: "application/pdf", data: pdfBytes.toString("base64") }], {}, dir)
    const second = await promptBlocks("", [{ mediaType: "application/pdf", data: pdfBytes.toString("base64") }], {}, dir)
    expect(second).toEqual(first)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test("default attachment storage uses an owner-only temp directory and files", async () => {
  const blocks = await promptBlocks("read", [{ mediaType: "application/pdf", data: PNG_BASE64 }], {})
  if (typeof blocks === "string") throw new Error("expected content blocks")
  const match = /\[Attached file \(application\/pdf\): (.+\.pdf)\]/.exec((blocks[0] as { text: string }).text)
  expect(match).not.toBeNull()
  const filePath = match![1]!
  const dirPath = dirname(filePath)
  expect(dirPath).toBe(await defaultAttachmentDir())
  if (process.platform !== "win32") {
    expect((await stat(dirPath)).mode & 0o777).toBe(0o700)
    expect((await stat(filePath)).mode & 0o777).toBe(0o600)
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
