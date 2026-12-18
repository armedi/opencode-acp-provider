export interface ChatMessage {
  role: string
  content?: string | ReadonlyArray<{ type?: string; text?: unknown; [key: string]: unknown }>
}

interface HistoryLimits {
  turns: number
  chars: number
}

export function historyLimits(options: { historyTurns?: number; historyChars?: number }): HistoryLimits {
  const count = (value: number | undefined, fallback: number) =>
    value !== undefined && Number.isFinite(value) ? Math.max(0, Math.floor(value)) : fallback
  return { turns: count(options.historyTurns, 16), chars: count(options.historyChars, 8_192) }
}

export function isAuxiliaryRequest(kind: unknown) {
  return kind === "title" || kind === "generate" || kind === "compaction"
}

/**
 * OpenCode injects harness blocks such as `<system-reminder>` (plan mode,
 * opened-file notes) and `<system-update>` into user text. ACP agents run on
 * their own instructions, so drop them. Only whole blocks that start and end
 * on their own lines match, so a user mentioning a tag inline is untouched.
 */
const SYSTEM_BLOCK = /(^|\n)[ \t]*<(system(?:[-_][a-z]+)*)(?:\s[^>]*)?>[\s\S]*?<\/\2>[ \t]*(?=\n|$)/gi

export function stripSystemBlocks(text: string): string {
  if (!text.includes("<system")) return text
  const stripped = text.replace(SYSTEM_BLOCK, "$1")
  return stripped === text ? text : stripped.replace(/\n{3,}/g, "\n\n").trim()
}

/**
 * A short stand-in for a user attachment. The media itself goes out as prompt content blocks for the current turn;
 * the marker keeps an attachment-only message from reading as empty and notes earlier attachments in replayed history.
 */
function attachmentMarker(part: { type?: string; [key: string]: unknown }): string | undefined {
  if (part.type === "image_url") return "[attachment: image]"
  if (part.type === "input_audio") return "[attachment: audio]"
  if (part.type !== "file" && part.type !== "image") return undefined
  const file = part.file && typeof part.file === "object" ? (part.file as { filename?: unknown }) : undefined
  const name = typeof part.filename === "string" ? part.filename : typeof file?.filename === "string" ? file.filename : undefined
  const mediaType = typeof part.mediaType === "string" ? part.mediaType : typeof part.mimeType === "string" ? part.mimeType : undefined
  if (mediaType?.startsWith("text/")) return undefined
  return `[attachment: ${name ?? mediaType ?? part.type}]`
}

export function textOf(message: ChatMessage): string {
  const user = message.role === "user"
  const text = typeof message.content === "string"
    ? message.content
    : Array.isArray(message.content)
      ? message.content
        .flatMap((part) => {
          if (part?.type === "text") return typeof part.text === "string" && part.text ? [part.text] : []
          const marker = user && part ? attachmentMarker(part) : undefined
          return marker ? [marker] : []
        })
        .join("\n")
      : ""
  return user ? stripSystemBlocks(text) : text
}

const conversational = (message: ChatMessage) => message.role === "user" || message.role === "assistant"
const speaker = (message: ChatMessage) => message.role === "assistant" ? "Assistant: " : "User: "

/**
 * Keep the current turn intact, plus the suffix needed to reconstruct bounded
 * replay. One extra history character lets the shim detect truncation without
 * losing the original clipping or sending the whole oldest retained message.
 *
 * OpenCode drains every message queued while it was busy after the last
 * assistant reply, so a turn can be several consecutive user messages. All of
 * them are the current turn and none of them may be clipped or dropped.
 */
export function boundedMessages<T extends ChatMessage>(
  messages: readonly T[],
  limits: HistoryLimits,
  includeSystem: boolean,
): Array<{ message: T; text: string }> {
  const kept: Array<{ message: T; text: string }> = []
  let phase: "tail" | "current-user" | "history" = "tail"
  // A tool-only assistant turn has no text to replay, but it still separates
  // trailing user messages from older history. Hold it back until some older
  // history is kept, so no dangling blank assistant message is emitted.
  let boundary: T | undefined
  let turns = 0
  let budget = limits.chars > 0 ? limits.chars + 1 : 0
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i]
    if (!message) continue
    if (message.role === "system") {
      if (includeSystem) {
        const text = textOf(message)
        if (text.trim()) kept.push({ message, text })
      }
      continue
    }
    if (phase === "history" && (turns >= limits.turns || budget <= 0) && !includeSystem) break
    if (!conversational(message)) {
      // A tool result ends the assistant turn that follows the current user.
      if (phase === "current-user") phase = "history"
      continue
    }
    const text = textOf(message)
    if (phase === "tail") {
      if (!text.trim()) continue
      kept.push({ message, text })
      phase = message.role === "user" ? "current-user" : "history"
      continue
    }
    if (phase === "current-user") {
      if (message.role === "user") {
        if (text.trim()) kept.push({ message, text })
        continue
      }
      phase = "history"
    }
    const historyFull = turns >= limits.turns || budget <= 0
    if (historyFull) {
      if (!includeSystem) break
      continue
    }
    if (!text.trim()) {
      if (message.role === "assistant" && turns === 0 && !boundary) boundary = message
      continue
    }
    if (boundary) {
      kept.push({ message: boundary, text: "" })
      boundary = undefined
    }
    const tail = text.length > budget ? text.slice(-budget) : text
    // The visible prefix is clipped away; it keeps a whitespace-only tail
    // from being mistaken for an originally empty turn by the shim.
    kept.push({ message, text: tail.trim() ? tail : `…${tail}` })
    budget -= text.length + speaker(message).length + (turns > 0 ? 2 : 0)
    turns++
  }
  return kept.reverse()
}

function historyText(turns: Array<{ message: ChatMessage; text: string }>, chars: number) {
  const text = turns
    .filter(({ text }) => text.trim())
    .map(({ message, text }) => `${speaker(message)}${text}`)
    .join("\n\n")
  return text.length > chars ? `[...earlier history omitted...]\n\n${text.slice(-chars)}` : text
}

/** Recent visible turns for an OpenCode compaction summary. */
export function recentConversation(messages: ChatMessage[], limits: HistoryLimits) {
  if (!limits.turns || !limits.chars) return ""
  const turns = boundedMessages(messages, { ...limits, turns: limits.turns - 1 }, false)
  return historyText(turns, limits.chars)
}

/** Render both forms: only the manager knows whether the ACP session retained context. */
export function buildPrompts(messages: ChatMessage[], limits: HistoryLimits, includeSystem: boolean) {
  const turns = boundedMessages(messages, limits, includeSystem)
  const conversation = turns.filter(({ message }) => conversational(message))
  // Every trailing user message is part of the same turn; send them together.
  const pending: string[] = []
  while (conversation.at(-1)?.message.role === "user") pending.unshift(conversation.pop()!.text)
  const latest = pending.length ? pending.join("\n\n") : conversation.pop()?.text ?? ""
  const history = historyText(conversation, limits.chars)
  const system = turns.filter(({ message }) => message.role === "system").map(({ text }) => text).join("\n\n")
  return {
    fresh: [system && `System instructions:\n${system}`, history && `Conversation so far:\n\n${history}`, latest]
      .filter(Boolean).join("\n\n---\n\n"),
    reused: [system && `System instructions:\n${system}`, latest].filter(Boolean).join("\n\n---\n\n"),
    ...(system ? { system } : {}),
  }
}
