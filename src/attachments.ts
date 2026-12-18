import { createHash, randomBytes } from "node:crypto"
import { rmSync } from "node:fs"
import { lstat, mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import type { ContentBlock } from "./acp-client.ts"

/** A file the user attached to the current turn, decoded to base64. */
export interface AcpAttachment {
  mediaType: string
  /** Base64 without a `data:` prefix. */
  data: string
  name?: string
}

/** What the agent accepts in `session/prompt` besides text, from its `initialize` result. */
export interface PromptCapabilities {
  image?: boolean
  audio?: boolean
  embeddedContext?: boolean
  /** True only for adapters known to consume embedded PDF blobs as native documents. */
  embeddedPdf?: boolean
}

const CLAUDE_AGENT = "@agentclientprotocol/claude-agent-acp"

function atLeastVersion(version: string | undefined, major: number, minor: number): boolean {
  if (!version) return false
  const match = /^v?(\d+)\.(\d+)/.exec(version.trim())
  if (!match) return false
  const vMajor = Number(match[1])
  const vMinor = Number(match[2])
  return vMajor > major || (vMajor === major && vMinor >= minor)
}

/**
 * `embeddedContext` alone does not guarantee binary blobs are parsed as documents (e.g. codex-acp
 * inlines them as base64 text), while `claude-agent-acp` >= 0.99.0 converts PDF blobs to native documents.
 */
export function supportsEmbeddedPdf(
  capabilities: PromptCapabilities,
  agentName?: string,
  agentVersion?: string,
): boolean {
  return Boolean(capabilities.embeddedContext && agentName === CLAUDE_AGENT && atLeastVersion(agentVersion, 0, 99))
}

type Part = Record<string, unknown>

const EXTENSIONS: Record<string, string> = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/gif": "gif",
  "image/webp": "webp",
  "application/pdf": "pdf",
  "audio/wav": "wav",
  "audio/mpeg": "mp3",
  "text/plain": "txt",
}

function fromDataUrl(url: string, name?: string): AcpAttachment | undefined {
  const match = /^data:([^;,]+)(?:;[^,]*)?;base64,(.*)$/s.exec(url)
  return match ? { mediaType: match[1]!, data: match[2]!, ...(name ? { name } : {}) } : undefined
}

async function fromData(data: unknown, mediaType: string, name?: string): Promise<AcpAttachment | undefined> {
  const named = name ? { name } : {}
  if (data instanceof Uint8Array) return { mediaType, data: Buffer.from(data).toString("base64"), ...named }
  if (data instanceof ArrayBuffer) return { mediaType, data: Buffer.from(data).toString("base64"), ...named }
  const url = data instanceof URL ? data.href : typeof data === "string" ? data : undefined
  if (!url) return undefined
  if (url.startsWith("data:")) return fromDataUrl(url, name)
  if (url.startsWith("file:")) {
    const bytes = await readFile(fileURLToPath(url)).catch(() => undefined)
    return bytes ? { mediaType, data: bytes.toString("base64"), ...named } : undefined
  }
  // A remote URL is not fetched on the user's behalf.
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(url)) return undefined
  return { mediaType, data: url, ...named }
}

/**
 * Decode one message part into an attachment. Accepts the AI SDK prompt shape (`file` / `image` parts) and the
 * OpenAI chat-completions shape (`image_url`, `file`, `input_audio`) that the shim receives on the HTTP route.
 */
export async function attachmentOf(part: Part): Promise<AcpAttachment | undefined> {
  if (!part || typeof part !== "object") return undefined
  if (part.type === "image_url") {
    const url = (part.image_url as { url?: unknown } | undefined)?.url
    return typeof url === "string" ? fromDataUrl(url) : undefined
  }
  if (part.type === "input_audio") {
    const audio = part.input_audio as { data?: unknown; format?: unknown } | undefined
    if (typeof audio?.data !== "string") return undefined
    return { mediaType: `audio/${typeof audio.format === "string" ? audio.format : "wav"}`, data: audio.data }
  }
  if (part.type === "file" && part.file && typeof part.file === "object") {
    const file = part.file as { file_data?: unknown; filename?: unknown }
    const name = typeof file.filename === "string" ? file.filename : undefined
    return typeof file.file_data === "string" ? fromDataUrl(file.file_data, name) : undefined
  }
  if (part.type === "file" || part.type === "image") {
    const mediaType = String(part.mediaType ?? part.mimeType ?? (part.type === "image" ? "image/png" : ""))
    if (!mediaType || mediaType.startsWith("text/")) return undefined
    const name = typeof part.filename === "string" ? part.filename : undefined
    return fromData(part.data ?? part.image, mediaType, name)
  }
  return undefined
}

/** Attachments of the trailing user messages: the current turn, the only one whose media is sent. */
export async function currentTurnAttachments(
  messages: ReadonlyArray<{ role: string; content?: unknown }>,
): Promise<AcpAttachment[]> {
  const trailing: Array<{ content?: unknown }> = []
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i]
    if (!message || message.role === "system") continue
    if (message.role !== "user") break
    trailing.unshift(message)
  }
  const attachments: AcpAttachment[] = []
  for (const message of trailing) {
    if (!Array.isArray(message.content)) continue
    for (const part of message.content) {
      const attachment = await attachmentOf(part as Part)
      if (attachment) attachments.push(attachment)
    }
  }
  return attachments
}

/** Normalize a request body's `acp_attachments` field, as sent by this plugin's AI SDK model. */
export function parseAttachments(value: unknown): AcpAttachment[] | undefined {
  if (!Array.isArray(value)) return undefined
  return value.flatMap((item) =>
    item && typeof item.mediaType === "string" && typeof item.data === "string"
      ? [{ mediaType: item.mediaType, data: item.data, ...(typeof item.name === "string" ? { name: item.name } : {}) }]
      : [],
  )
}

const ATTACHMENT_STORE_SYMBOL = Symbol.for("opencode-acp-provider.attachments.v1")

interface AttachmentStore {
  defaultDir?: Promise<string>
  cleanupPaths: Set<string>
  exitHookRegistered: boolean
  ownedFiles: Set<string>
  pendingSpills: Map<string, Promise<string>>
}

function store(): AttachmentStore {
  const host = globalThis as Record<symbol, AttachmentStore | undefined>
  return (host[ATTACHMENT_STORE_SYMBOL] ??= {
    cleanupPaths: new Set(),
    exitHookRegistered: false,
    ownedFiles: new Set(),
    pendingSpills: new Map(),
  })
}

function registerCleanup(dir: string) {
  const s = store()
  s.cleanupPaths.add(dir)
  if (s.exitHookRegistered) return
  s.exitHookRegistered = true
  process.once("exit", () => {
    for (const path of s.cleanupPaths) {
      try {
        rmSync(path, { recursive: true, force: true })
      } catch {
        // Best-effort cleanup on shutdown.
      }
    }
    s.cleanupPaths.clear()
  })
}

async function isOwnPrivatePath(path: string, kind: "dir" | "file"): Promise<boolean> {
  const info = await lstat(path).catch(() => undefined)
  if (!info || info.isSymbolicLink()) return false
  if (kind === "dir" ? !info.isDirectory() : !info.isFile()) return false
  if (process.platform === "win32") return true
  if (typeof process.getuid === "function" && info.uid !== process.getuid()) return false
  return (info.mode & 0o077) === 0
}

export async function defaultAttachmentDir(): Promise<string> {
  const s = store()
  const prev = s.defaultDir
  if (prev) {
    const existing = await prev.catch(() => undefined)
    if (existing && (await isOwnPrivatePath(existing, "dir"))) return existing
    if (s.defaultDir === prev) s.defaultDir = undefined
  }
  s.defaultDir ??= mkdtemp(join(tmpdir(), "opencode-acp-attachments-"))
    .then((created) => {
      registerCleanup(created)
      return created
    })
    .catch((error) => {
      s.defaultDir = undefined
      throw error
    })
  return s.defaultDir
}

function extensionOf(attachment: AcpAttachment): string {
  const known = EXTENSIONS[attachment.mediaType]
  if (known) return known
  const candidate = attachment.name?.split(".").pop()
  return candidate && /^[a-z0-9]{1,10}$/i.test(candidate) ? candidate.toLowerCase() : "bin"
}

/**
 * Write an attachment the agent cannot take inline to an owner-only temp file. Content-addressed, so the same file
 * attached again maps to the same path, while pre-existing files not created by this store are never reused.
 */
async function spill(attachment: AcpAttachment, dir?: string): Promise<string> {
  const s = store()
  const bytes = Buffer.from(attachment.data, "base64")
  const hash = createHash("sha256").update(bytes).digest("hex").slice(0, 16)
  const extension = extensionOf(attachment)
  const targetDir = dir === undefined ? await defaultAttachmentDir() : (await mkdir(dir, { recursive: true, mode: 0o700 }), dir)
  const path = join(targetDir, `${hash}.${extension}`)
  const inFlight = s.pendingSpills.get(path)
  if (inFlight) return inFlight
  const write = (async () => {
    try {
      await writeFile(path, bytes, { flag: "wx", mode: 0o600 })
      s.ownedFiles.add(path)
      return path
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error
      if (s.ownedFiles.has(path) && (await isOwnPrivatePath(path, "file"))) return path
      const unique = join(targetDir, `${hash}-${randomBytes(6).toString("hex")}.${extension}`)
      await writeFile(unique, bytes, { flag: "wx", mode: 0o600 })
      s.ownedFiles.add(unique)
      return unique
    }
  })()
  s.pendingSpills.set(path, write)
  try {
    return await write
  } finally {
    if (s.pendingSpills.get(path) === write) s.pendingSpills.delete(path)
  }
}

/**
 * Build the `session/prompt` content: the text, then each attachment as the block the agent advertises support for.
 * Anything else is saved to a private temp file and referenced by path, which every agent with file tools can open.
 */
export async function promptBlocks(
  text: string,
  attachments: readonly AcpAttachment[],
  capabilities: PromptCapabilities,
  dir?: string,
): Promise<string | ContentBlock[]> {
  if (attachments.length === 0) return text
  const blocks: ContentBlock[] = []
  const references: string[] = []
  for (const attachment of attachments) {
    const { mediaType, data } = attachment
    if (mediaType.startsWith("image/") && capabilities.image) {
      blocks.push({ type: "image", data, mimeType: mediaType })
    } else if (mediaType.startsWith("audio/") && capabilities.audio) {
      blocks.push({ type: "audio", data, mimeType: mediaType })
    } else if (mediaType === "application/pdf" && capabilities.embeddedContext && capabilities.embeddedPdf) {
      const name = attachment.name ?? `attachment-${blocks.length + 1}.pdf`
      blocks.push({ type: "resource", resource: { uri: `attachment:///${encodeURIComponent(name)}`, mimeType: mediaType, blob: data } })
    } else {
      references.push(`[Attached file (${mediaType}): ${await spill(attachment, dir)}]`)
    }
  }
  const fullText = references.length ? [text, ...references].filter(Boolean).join("\n\n") : text
  return [{ type: "text", text: fullText }, ...blocks]
}
