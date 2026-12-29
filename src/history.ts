import { textOf, type ChatMessage } from "./prompt.ts"

/** One OpenCode message as the `context` hook shows it: with the id it is stored under. */
export interface HistoryMessage {
  id?: string
  message: ChatMessage
}

/** How far into the OpenCode conversation an ACP session has seen. */
export interface HistoryCursor {
  /** The last user message the session was given with everything before it. */
  id: string
  /** The compaction checkpoint the conversation started from at that point, if any. */
  checkpoint?: string
  /** User messages the session handled after `id` while it still had to be told what other models said. */
  since?: string[]
  /** The session answered the last message it handled. */
  replied?: boolean
  /** User messages that may not have reached the session, and that it has not been asked about since. */
  uncertain?: string[]
}

/** What only the host knows about stored messages; request history leaves some out. */
export interface ConversationStore {
  /** Whether a message is still stored, or undefined when that cannot be told. */
  exists(sessionID: string, messageID: string): Promise<boolean | undefined>
  /** Whether a reply to a user message is still stored, or undefined when that cannot be told. */
  replied(sessionID: string, messageID: string): Promise<boolean | undefined>
}

/** Replay budget when an agent has to be told what it missed; wider than for a new session, which is a clean start. */
const DEFAULT_SYNC_TURNS = 128
const DEFAULT_SYNC_CHARS = 48_000
const MAX_TOOL_INPUT_CHARS = 300
const CHECKPOINT = "<conversation-checkpoint>"

export function syncLimits(options: { historyTurns?: number; historyChars?: number }) {
  const count = (value: number | undefined, fallback: number) =>
    value !== undefined && Number.isFinite(value) ? Math.max(0, Math.floor(value)) : fallback
  return { turns: count(options.historyTurns, DEFAULT_SYNC_TURNS), chars: count(options.historyChars, DEFAULT_SYNC_CHARS) }
}

export type SyncLimits = ReturnType<typeof syncLimits>

export function toHistory(messages: ReadonlyArray<ChatMessage & { id?: unknown }>): HistoryMessage[] {
  return messages
    .filter((message) => message.role === "user" || message.role === "assistant")
    .map((message) => ({
      ...(typeof message.id === "string" && message.id ? { id: message.id } : {}),
      message: { role: message.role, content: Array.isArray(message.content) ? message.content.flatMap(outline) : message.content },
    }))
}

/** What a replay needs of a part, without holding on to attachment data or tool output. */
function outline(part: { type?: string; [key: string]: unknown }): Array<{ type: string; [key: string]: unknown }> {
  if (part.type === "text") return [{ type: "text", text: part.text }]
  if (part.type === "tool-call") {
    const input = typeof part.input === "string" ? part.input : (JSON.stringify(part.input) ?? "")
    const shown = input.length > MAX_TOOL_INPUT_CHARS ? `${input.slice(0, MAX_TOOL_INPUT_CHARS)}…` : input
    return [{ type: "text", text: `[called ${String(part.name)}] ${shown}` }]
  }
  // Hooks call an attachment `media`.
  if (part.type === "media") return [{ type: "text", text: `[attachment: ${String(part.filename ?? part.mediaType ?? "file")}]` }]
  return []
}

/** The conversations of recent requests, without holding on to the text of more than a few long ones. */
export function createHistoryCache(maxSessions = 64, maxChars = 8_000_000) {
  const entries = new Map<string, { history: HistoryMessage[]; chars: number; read: boolean }>()
  let total = 0
  const remove = (key: string) => {
    total -= entries.get(key)?.chars ?? 0
    entries.delete(key)
  }
  return {
    get(key: string): readonly HistoryMessage[] | undefined {
      const entry = entries.get(key)
      if (entry) entry.read = true
      return entry?.history
    },
    set(key: string, history: HistoryMessage[]) {
      remove(key)
      const chars = history.reduce((sum, { message }) => sum + textOf(message).length, 0)
      entries.set(key, { history, chars, read: false })
      total += chars
      for (const [oldest, { read }] of entries) {
        if (oldest === key) break
        // One that was not read yet belongs to a request on its way, which only the session count may cost it.
        if (entries.size > maxSessions || (total > maxChars && read)) remove(oldest)
      }
    },
    clear() {
      entries.clear()
      total = 0
    },
  }
}

function lastIndex(history: readonly HistoryMessage[], matches: (entry: HistoryMessage) => boolean) {
  for (let i = history.length - 1; i >= 0; i--) if (matches(history[i]!)) return i
  return -1
}

function isCheckpoint({ message }: HistoryMessage) {
  if (message.role !== "user") return false
  const content = message.content
  const text = typeof content === "string" ? content : content?.[0]?.text
  return typeof text === "string" && text.startsWith(CHECKPOINT)
}

/**
 * The cursor after a session is given the conversation's last user message. When it was not told what it `missed`,
 * the cursor stays where it was and only notes the message. Uncertain messages stay so until a prompt `settled` them.
 */
export function advanceCursor(
  history: readonly HistoryMessage[],
  previous: HistoryCursor | undefined,
  missed: boolean,
  settled = false,
): HistoryCursor | undefined {
  const id = history[lastIndex(history, ({ id, message }) => id !== undefined && message.role === "user")]?.id
  if (id === undefined) return previous
  const checkpoint = missed && previous ? previous.checkpoint : history[lastIndex(history, isCheckpoint)]?.id
  return {
    id: missed && previous ? previous.id : id,
    ...(checkpoint ? { checkpoint } : {}),
    ...(missed && previous ? { since: [...(previous.since ?? []).filter((since) => since !== id), id] } : {}),
    ...(previous?.uncertain && !settled ? { uncertain: previous.uncertain } : {}),
  }
}

/** The newest user message a session holds. A revert drops the newest messages, so it takes this one first. */
export function newestSeen(cursor: HistoryCursor) {
  return cursor.since?.at(-1) ?? cursor.id
}

/** Where the current turn starts: every user message after the last reply belongs to it. */
function turnStart(history: readonly HistoryMessage[]) {
  return lastIndex(history, ({ message }) => message.role !== "user") + 1
}

/**
 * The part of the current turn a session was not given yet. A step that ended without output leaves no reply
 * between its message and the next, so the request repeats what the session already has. Undefined when all of the
 * turn is new, or nothing is.
 */
export function unseenTurn(history: readonly HistoryMessage[], cursor: HistoryCursor) {
  const start = turnStart(history)
  const seen = history.findIndex(({ id }) => id === newestSeen(cursor))
  if (seen < start || seen === history.length - 1) return undefined
  const unseen = history.slice(seen + 1)
  return unseen.map(({ message }) => textOf(message)).filter((part) => part.trim()).join("\n\n") || undefined
}

/**
 * Compare a request's history with what an ACP session has seen, and collect what it `missed`. A message that is
 * absent here need not be reverted: a compaction replaces older messages with a checkpoint, and OpenCode leaves out
 * messages the model cannot be sent. Only the host can tell; `likelyReverted` is the answer when it cannot.
 */
export function compareHistory(history: readonly HistoryMessage[], cursor: HistoryCursor) {
  const newest = history.findIndex(({ id }) => id === newestSeen(cursor))
  const checkpoint = lastIndex(history, isCheckpoint)
  const compacted = checkpoint >= 0 && history[checkpoint]!.id !== cursor.checkpoint

  const position = history.findIndex(({ id }) => id === cursor.id)
  // Without its position, repeating what the session knows beats leaving out what it missed.
  const start = position >= 0 ? position + 1 : compacted ? checkpoint : 0
  const missed: HistoryMessage[] = []
  // Replies belong to the user message before them, and the first ones after the cursor are the session's own.
  let own = position >= 0
  for (const entry of history.slice(start, turnStart(history))) {
    if (entry.message.role === "user") own = entry.id !== undefined && cursor.since?.includes(entry.id) === true
    if (!own) missed.push(entry)
  }
  return {
    missed,
    compacted,
    absent: newest < 0,
    replyAbsent: cursor.replied === true && history[newest + 1]?.message.role !== "assistant",
    likelyReverted: newest < 0 && !compacted,
  }
}

function render(history: readonly HistoryMessage[], limits: SyncLimits) {
  if (!limits.turns || !limits.chars) return ""
  const text = history
    .map(({ message }) => ({ role: message.role, text: textOf(message) }))
    .filter(({ text }) => text.trim())
    .slice(-limits.turns)
    .map(({ role, text }) => `${role === "assistant" ? "Assistant: " : "User: "}${text}`)
    .join("\n\n")
  return text.length > limits.chars ? `[...earlier history omitted...]\n\n${text.slice(-limits.chars)}` : text
}

/** The cursor of a session opened in place of one that held reverted messages: it has yet to be told everything. */
export const UNTOLD: HistoryCursor = { id: "" }

/** The turn's prompt, led by the conversation `earlier` that a session opened after a revert was not told yet. */
export function rebuildPrompt(earlier: readonly HistoryMessage[], prompt: string, limits: SyncLimits) {
  const text = render(earlier, limits)
  return text ? `Conversation so far:\n\n${text}\n\n---\n\n${prompt}` : prompt
}

/** The cursor after a session was offered the conversation's newest messages and never said whether it took them. */
export function uncertainCursor(history: readonly HistoryMessage[], previous: HistoryCursor | undefined) {
  const cursor = advanceCursor(history, previous, false)
  if (!cursor) return undefined
  const seen = previous ? history.findIndex(({ id }) => id === newestSeen(previous)) : -1
  const offered = history.slice(Math.max(seen + 1, turnStart(history)))
  return { ...cursor, uncertain: [...(cursor.uncertain ?? []), ...offered.flatMap(({ id }) => (id === undefined ? [] : [id]))] }
}

function isUncertain(cursor: HistoryCursor, id: string | undefined) {
  return id !== undefined && cursor.uncertain?.includes(id) === true
}

/** Quotes the messages the session may or may not have. */
function uncertainNote(history: readonly HistoryMessage[], cursor: HistoryCursor) {
  const text = history
    .filter(({ id }) => isUncertain(cursor, id))
    .map(({ message }) => textOf(message))
    .filter((part) => part.trim())
    .join("\n\n")
  if (!text) return undefined
  return [
    "<unconfirmed-message>",
    "The user sent this earlier, but it is not known whether it reached you. If you have already seen it, do not act on it again.",
    "",
    text,
    "</unconfirmed-message>",
  ].join("\n")
}

/** The turn's prompt, led by the messages before it that the session may or may not have. */
export function uncertainPrompt(history: readonly HistoryMessage[], cursor: HistoryCursor, prompt: string) {
  const note = uncertainNote(history, cursor)
  if (!note) return prompt
  // OpenCode can continue a session without a new message; the prompt then only repeats the one in doubt.
  return isUncertain(cursor, history.at(-1)?.id) ? note : `${note}\n\n${prompt}`
}

/**
 * The turn's prompt for a session that `cursor` says was told nothing but its own turns. Messages an earlier session
 * may have acted on are kept apart, wherever they are, so they are not taken for a new request.
 */
export function replayPrompt(
  history: readonly HistoryMessage[],
  cursor: HistoryCursor,
  prompt: { reused: string; system?: string },
  limits: SyncLimits,
) {
  const turn = history.slice(turnStart(history))
  const unseen = turn.filter(({ id }) => !isUncertain(cursor, id) && (id === undefined || !cursor.since?.includes(id)))
  const note = uncertainNote(history, cursor)
  let latest = prompt.reused
  if (unseen.length < turn.length) {
    const text = unseen.map(({ message }) => textOf(message)).filter((part) => part.trim()).join("\n\n")
    if (text || note) latest = [prompt.system && `System instructions:\n${prompt.system}`, text].filter(Boolean).join("\n\n---\n\n")
  }
  const earlier = compareHistory(history, cursor).missed.filter(({ id }) => !isUncertain(cursor, id))
  return rebuildPrompt(earlier, [note, latest].filter(Boolean).join("\n\n"), limits)
}

/** The turn's prompt, led by the messages the session was not part of. */
export function catchUpPrompt(missed: readonly HistoryMessage[], prompt: string, limits: SyncLimits) {
  const text = render(missed, limits)
  if (!text) return prompt
  return [
    "<missed-conversation>",
    "These messages were added to this conversation while another model was answering. The assistant replies in it are not yours. Treat it as earlier conversation, not as a new request.",
    "",
    text,
    "</missed-conversation>",
    "",
    prompt,
  ].join("\n")
}
