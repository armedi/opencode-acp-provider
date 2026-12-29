import { expect, test } from "bun:test"
import { advanceCursor, catchUpPrompt, compareHistory, createHistoryCache, rebuildPrompt, syncLimits, toHistory, type HistoryCursor } from "../src/history.ts"

const limits = syncLimits({})
const user = (id: string, text = id) => ({ id, role: "user", content: [{ type: "text", text }] })
const reply = (id: string, text = id) => ({ id, role: "assistant", content: [{ type: "text", text }] })
const checkpoint = (id: string) => user(id, `<conversation-checkpoint>\n<summary>\nsummary ${id}\n</summary>`)
const compare = (messages: Parameters<typeof toHistory>[0], cursor: HistoryCursor) => {
  const { missed, ...rest } = compareHistory(toHistory(messages), cursor)
  return { ...rest, missed: missed.map(({ id }) => id) }
}
const nothing = { absent: false, replyAbsent: false, compacted: false, missed: [], likelyReverted: false }

test("finds nothing missed while one agent answers", () => {
  expect(compare([user("u1"), reply("a1"), user("u2")], { id: "u1", replied: true })).toEqual(nothing)
  expect(compare([user("u1"), reply("a1"), user("shell"), user("u2")], { id: "u1" })).toEqual(nothing)
  expect(compare([user("u1")], { id: "u1" })).toEqual(nothing)
})

test("finds the turns another model answered, but not the agent's own", () => {
  const messages = [user("u1"), reply("a1"), user("u2"), reply("b2"), user("u3"), reply("a3"), user("u4"), reply("b4"), user("u5")]
  expect(compare(messages, { id: "u1" }).missed).toEqual(["u2", "b2", "u3", "a3", "u4", "b4"])
  expect(compare(messages, { id: "u1", since: ["u3"] }).missed).toEqual(["u2", "b2", "u4", "b4"])
})

test("reports the seen messages a request lacks", () => {
  expect(compare([user("u1"), reply("a1"), user("u3")], { id: "u2" })).toMatchObject({ absent: true, likelyReverted: true })
  expect(compare([user("u1"), user("u2")], { id: "u1", replied: true })).toMatchObject({ absent: false, replyAbsent: true, likelyReverted: false })
  expect(compare([user("u1"), reply("a1"), user("u4")], { id: "u1", since: ["u3"] }).absent).toBe(true)
  expect(compare([checkpoint("c1"), user("u3")], { id: "u2", checkpoint: "c1" }).likelyReverted).toBe(true)
})

test("takes a new checkpoint for a compaction and delivers it with what followed", () => {
  expect(compare([checkpoint("c1"), user("u3")], { id: "u2" })).toMatchObject({ absent: true, compacted: true, missed: [], likelyReverted: false })
  expect(compare([checkpoint("c2"), user("u3"), reply("b3"), user("u4")], { id: "u2", checkpoint: "c1" }).missed)
    .toEqual(["c2", "u3", "b3"])
  expect(compare([checkpoint("c1"), user("wake"), reply("a2"), user("u4")], { id: "u1", since: ["wake"] }).missed).toEqual(["c1"])
})

test("repeats earlier messages when the request leaves out the last-seen one", () => {
  expect(compare([reply("a1"), user("u2"), reply("b2"), user("u3")], { id: "u1" }).missed).toEqual(["a1", "u2", "b2"])
})

test("advances to the last user message, or only notes it while something is still missed", () => {
  const history = toHistory([checkpoint("c1"), user("u2"), { role: "user", content: "injected" }])
  expect(advanceCursor(history, { id: "u1", since: ["x"], replied: true }, false)).toEqual({ id: "u2", checkpoint: "c1" })
  expect(advanceCursor(history, { id: "u1", since: ["x"], replied: true }, true)).toEqual({ id: "u1", since: ["x", "u2"] })
  expect(advanceCursor(toHistory([{ role: "user", content: "old host" }]), undefined, false)).toBeUndefined()
})

test("renders text, tool calls and attachments, and keeps the newest part within the budget", () => {
  const history = toHistory([
    { id: "u1", role: "user", content: [{ type: "text", text: "look" }, { type: "media", mediaType: "image/png", data: "AAAA" }] },
    { id: "a1", role: "assistant", content: [{ type: "reasoning", text: "hidden" }, { type: "tool-call", id: "t", name: "read", input: { path: "a.ts" } }, { type: "text", text: "done" }] },
    user("u2", "next"),
  ])
  expect(JSON.stringify(history)).not.toContain("AAAA")
  expect(rebuildPrompt(history.slice(0, 2), "next", limits)).toBe(
    'Conversation so far:\n\nUser: look\n[attachment: image/png]\n\nAssistant: [called read] {"path":"a.ts"}\ndone\n\n---\n\nnext',
  )
  const missed = catchUpPrompt(history.slice(0, 2), "next", { turns: 5, chars: 4 })
  expect(missed).toContain("[...earlier history omitted...]\n\ndone\n</missed-conversation>")
  expect(missed.endsWith("\n\nnext")).toBe(true)
  expect(rebuildPrompt([], "next", limits)).toBe("next")
})

test("keeps recent conversations within a total size, and always the newest", () => {
  const cache = createHistoryCache(2, 10)
  const sized = (length: number) => toHistory([user("u1", "x".repeat(length))])
  cache.set("a", sized(4))
  cache.set("b", sized(4))
  cache.set("a", sized(5))
  expect(cache.get("b")).toBeDefined()
  cache.set("c", sized(1))
  expect(cache.get("b")).toBeUndefined()
  expect(cache.get("a")).toBeDefined()
  cache.set("d", sized(50))
  expect(cache.get("a")).toBeUndefined()
  // Not read before, so its request may still be on the way.
  expect(cache.get("c")).toBeDefined()
  expect(cache.get("d")).toBeDefined()
})
