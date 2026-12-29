import { afterEach, expect, test } from "bun:test"
import { mkdtemp, readFile, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { toHistory } from "../src/history.ts"
import { AcpServerManager, type AcpSessionStore } from "../src/server-manager.ts"

const agent = fileURLToPath(new URL("./fixtures/fake-agent.mjs", import.meta.url))
const cleanups: Array<() => Promise<unknown>> = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

type Row = [id: string, text: string]
const KEY = "ses_sync"

/** `stored` holds the ids OpenCode still has; without it the lookup is unavailable. */
async function conversation(stored?: Set<string>, onLookup = () => {}) {
  const dir = await mkdtemp(join(tmpdir(), "acp-history-"))
  cleanups.push(() => rm(dir, { recursive: true, force: true }))
  const log = join(dir, "rpc.log")
  const entries = new Map<string, string>()
  const sessions: AcpSessionStore = {
    get: async (key) => entries.get(key),
    set: async (key, value) => void entries.set(key, value),
    delete: async (key) => void entries.delete(key),
  }
  const wakes: string[] = []
  const open = async () => {
    const instance = new AcpServerManager({
      servers: [{ id: "fake", command: [process.execPath, agent, "--rpc-log", log, "--sessions-file", join(dir, "sessions.json")] }],
      defaultCwd: dir,
      sessions,
      onUnsolicited: ({ token }) => void wakes.push(token),
      conversations: { exists: async (_key, id) => (onLookup(), stored?.has(id)), replied: async (_key, id) => stored?.has(id.replace("u", "a")) },
    })
    cleanups.push(() => instance.stop())
    await instance.initialize()
    return instance
  }
  /** Rows starting with `u` are the user's; the rest are replies. */
  const turn = (instance: AcpServerManager, ...rows: Row[]) =>
    instance.run({
      server: "fake",
      key: KEY,
      sessionKey: KEY,
      prompt: { fresh: `fresh ${rows.at(-1)![1]}`, reused: rows.at(-1)![1] },
      history: toHistory(rows.map(([id, text]) => ({ id, role: id.startsWith("u") ? "user" : "assistant", content: text }))),
    })
  const prompts = async () =>
    (await readFile(log, "utf8"))
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line))
      .filter(({ method }) => method === "session/prompt")
      .map(({ params }) => ({ session: params.sessionId as string, text: params.prompt[0].text as string }))
  return { open, turn, prompts, wakes, entries }
}

const u1: Row = ["u1", "plan apple"]
const a1: Row = ["a1", "ok apple"]
const u2: Row = ["u2", "plan banana"]
const b2: Row = ["b2", "ok banana"]
const u3: Row = ["u3", "do the plan"]
const a3: Row = ["a3", "done"]
const u4: Row = ["u4", "thanks"]

test("tells an agent what another model said, once", async () => {
  const { open, turn, prompts } = await conversation()
  const instance = await open()
  await turn(instance, u1)
  await turn(instance, u1, a1, u2, b2, u3)
  await turn(instance, u1, a1, u2, b2, u3, a3, u4)
  const sent = await prompts()
  expect(new Set(sent.map(({ session }) => session)).size).toBe(1)
  expect(sent[1]!.text).toContain("User: plan banana\n\nAssistant: ok banana\n</missed-conversation>\n\ndo the plan")
  expect(sent[1]!.text).not.toContain("apple")
  expect(sent[2]!.text).toBe("thanks")
})

test("replaces the ACP session after a revert and replays what is left", async () => {
  const { open, turn, prompts } = await conversation()
  const instance = await open()
  await turn(instance, u1)
  await turn(instance, u1, a1, u2)
  await turn(instance, u1, a1, u3)
  await turn(instance, u1, a1, u3, a3, u4)
  const sent = await prompts()
  expect(sent[2]!.session).not.toBe(sent[1]!.session)
  expect(sent[2]!.text).toBe("Conversation so far:\n\nUser: plan apple\n\nAssistant: ok apple\n\n---\n\ndo the plan")
  expect(sent[3]).toEqual({ session: sent[2]!.session, text: "thanks" })
})

test("still knows what a session has seen after a restart", async () => {
  const { open, turn, prompts } = await conversation()
  const first = await open()
  await turn(first, u1)
  await first.stop()
  const second = await open()
  await turn(second, u1, a1, u2, b2, u3)
  await second.stop()
  const third = await open()
  await turn(third, u1, a1, u4)
  const sent = await prompts()
  expect(sent[1]!.session).toBe(sent[0]!.session)
  expect(sent[1]!.text).toContain("Assistant: ok banana")
  expect(sent[2]!.session).not.toBe(sent[0]!.session)
  expect(sent[2]!.text).toStartWith("Conversation so far:")
})

test("repeats what was missed when the turn that carried it failed", async () => {
  const { open, turn, prompts } = await conversation()
  const instance = await open()
  await turn(instance, u1)
  await expect(turn(instance, u1, a1, u2, b2, ["u3", "fail"])).rejects.toThrow()
  await turn(instance, u1, a1, u2, b2, ["u3", "fail"], u4)
  expect((await prompts())[2]!.text).toContain("Assistant: ok banana")
})

test("keeps a slash command first and tells what was missed on the next turn", async () => {
  const { open, turn, prompts } = await conversation()
  const instance = await open()
  await turn(instance, u1)
  const command: Row = ["u3", "/compact"]
  await turn(instance, u1, a1, u2, b2, command)
  await turn(instance, u1, a1, u2, b2, command, a3, u4)
  const sent = await prompts()
  expect(sent[1]!.text).toBe("/compact")
  expect(sent[2]!.text).toContain("Assistant: ok banana")
})

const checkpoint: Row = ["u9", "<conversation-checkpoint>\n<summary>\nearlier\n</summary>"]

test("notices a revert that a later compaction hides", async () => {
  const stored = new Set(["u1", "a1", "u2"])
  const { open, turn, prompts } = await conversation(stored)
  const instance = await open()
  await turn(instance, u1)
  await turn(instance, u1, a1, u2)
  stored.delete("u2")
  await turn(instance, checkpoint, u3)
  const sent = await prompts()
  expect(sent[2]!.session).not.toBe(sent[1]!.session)
})

test("keeps the session when a stored message is only left out of the request", async () => {
  const { open, turn, prompts } = await conversation(new Set(["u1", "a1", "u3", "a3"]))
  const instance = await open()
  await turn(instance, u1)
  await turn(instance, a1, u3)
  await turn(instance, checkpoint, u4)
  expect(new Set((await prompts()).map(({ session }) => session)).size).toBe(1)
})

test("notices that only the agent's reply was reverted", async () => {
  const stored = new Set(["u1", "a1"])
  const { open, turn, prompts } = await conversation(stored)
  const instance = await open()
  await turn(instance, u1)
  stored.delete("a1")
  await turn(instance, u1, u3)
  const sent = await prompts()
  expect(sent[1]!.session).not.toBe(sent[0]!.session)
})

test("notices the revert of a slash command sent before catching up", async () => {
  const stored = new Set(["u1", "a1", "u2", "b2", "u3"])
  const { open, turn, prompts } = await conversation(stored)
  const instance = await open()
  await turn(instance, u1)
  await turn(instance, u1, a1, u2, b2, ["u3", "/compact"])
  stored.delete("u3")
  await turn(instance, u1, a1, u2, b2, u4)
  const sent = await prompts()
  expect(sent[2]!.session).not.toBe(sent[1]!.session)
  expect(sent[2]!.text).toContain("Assistant: ok banana")
})

test("keeps a slash command first after a revert and replays on the next turn, also across a restart", async () => {
  const { open, turn, prompts } = await conversation()
  const first = await open()
  await turn(first, u1)
  await turn(first, u1, a1, u2)
  const command: Row = ["u3", "/compact"]
  await turn(first, u1, a1, command)
  await first.stop()
  const second = await open()
  await turn(second, u1, a1, command, a3, u4)
  await turn(second, u1, a1, command, a3, u4, ["a4", "ok"], ["u5", "bye"])
  const sent = await prompts()
  expect(sent[2]!.session).not.toBe(sent[1]!.session)
  expect(sent[2]!.text).toBe("/compact")
  expect(sent[3]).toEqual({
    session: sent[2]!.session,
    text: "Conversation so far:\n\nUser: plan apple\n\nAssistant: ok apple\n\n---\n\nthanks",
  })
  expect(sent[4]!.text).toBe("bye")
})

test("still replays when a stop and a restart came before the first prompt after a revert", async () => {
  const { open, turn, prompts, entries } = await conversation()
  const first = await open()
  await turn(first, u1)
  await turn(first, u1, a1, u2)
  const before = [...entries.values()]
  const stop = new AbortController()
  const client = [...(first as any).pools.values()][0].client
  const newSession = client.newSession.bind(client)
  client.newSession = async (...args: unknown[]) => {
    const session = await newSession(...args)
    stop.abort()
    return session
  }
  const stopped = await first.run({
    server: "fake", key: KEY, sessionKey: KEY, prompt: { fresh: "x", reused: "x" }, signal: stop.signal,
    history: toHistory([u1, a1, u3].map(([id, content]) => ({ id, role: id.startsWith("u") ? "user" : "assistant", content }))),
  })
  expect(stopped.stopReason).toBe("cancelled")
  expect([...entries.values()]).toEqual(before)
  await first.stop()
  await turn(await open(), u1, a1, u3)
  const sent = await prompts()
  expect(sent).toHaveLength(3)
  expect(sent[2]!.text).toStartWith("Conversation so far:\n\nUser: plan apple")
})

test("replays again when the first prompt after a revert failed", async () => {
  const { open, turn, prompts } = await conversation()
  const instance = await open()
  await turn(instance, u1)
  await turn(instance, u1, a1, u2)
  await expect(turn(instance, u1, a1, ["u3", "fail"])).rejects.toThrow()
  await turn(instance, u1, a1, ["u3", "fail"], u4)
  const sent = await prompts()
  expect(sent[3]!.session).toBe(sent[2]!.session)
  expect(sent[3]!.text).toStartWith("Conversation so far:\n\nUser: plan apple")
})

test("does not compact a session that holds reverted messages", async () => {
  const stored = new Set(["u1"])
  const { open, turn } = await conversation(stored)
  const instance = await open()
  await turn(instance, u1)
  stored.delete("u1")
  expect(await instance.compact({ server: "fake", key: KEY })).toEqual({ status: "no-session" })
})

test("does not skip what was missed when a background result arrives first", async () => {
  const { open, turn, prompts, wakes } = await conversation()
  const instance = await open()
  const job: Row = ["u1", "claude-background-shell"]
  await turn(instance, job)
  for (let i = 0; i < 100 && !wakes.length; i++) await Bun.sleep(20)
  const wake: Row = ["u3", "Background command finished"]
  await instance.run({
    server: "fake",
    key: KEY,
    prompt: { fresh: "unused", reused: "unused" },
    continuation: wakes[0]!,
    history: toHistory([job, a1, u2, b2, wake].map(([id, text]) => ({ id, role: id.startsWith("u") ? "user" : "assistant", content: text }))),
  })
  await turn(instance, job, a1, u2, b2, wake, a3, u4)
  const last = (await prompts()).at(-1)!.text
  expect(last).toContain("User: plan banana\n\nAssistant: ok banana\n</missed-conversation>")
  expect(last).not.toContain("Assistant: done")
})

test("still notices a revert when a background result arrives before the next prompt", async () => {
  const { open, turn, prompts, wakes } = await conversation()
  const instance = await open()
  await turn(instance, u1)
  await turn(instance, u1, a1, ["u2", "claude-background-shell"])
  for (let i = 0; i < 100 && !wakes.length; i++) await Bun.sleep(20)
  const wake: Row = ["u3", "Background command finished"]
  const result = await instance.run({
    server: "fake",
    key: KEY,
    prompt: { fresh: "unused", reused: "unused" },
    continuation: wakes[0]!,
    history: toHistory([u1, a1, wake].map(([id, text]) => ({ id, role: id.startsWith("u") ? "user" : "assistant", content: text }))),
  })
  expect(result.text).toContain("background done")
  await turn(instance, u1, a1, wake, a3, u4)
  const sent = await prompts()
  expect(sent.at(-1)!.session).not.toBe(sent[0]!.session)
  expect(sent.at(-1)!.text).toStartWith("Conversation so far:\n\nUser: plan apple")
})

test("a background result stopped while looking for a revert does not count as seen", async () => {
  const stop = new AbortController()
  const { open, turn, wakes } = await conversation(new Set(["u1"]), () => stop.abort())
  const instance = await open()
  await turn(instance, ["u1", "claude-background-shell"])
  for (let i = 0; i < 100 && !wakes.length; i++) await Bun.sleep(20)
  const [pooled] = [...(instance as any).pools.values()]
  const before = pooled.cursor
  const history = toHistory([checkpoint, ["u3", "Background command finished"]].map(([id, content]) => ({ id, role: "user", content })))
  const result = await instance.run({
    server: "fake", key: KEY, prompt: { fresh: "unused", reused: "unused" }, continuation: wakes[0]!, history, signal: stop.signal,
  })
  expect(stop.signal.aborted).toBe(true)
  expect(result.stopReason).toBe("cancelled")
  expect(pooled.cursor).toEqual(before)
  expect(instance.running(KEY)).toBe(false)
})

test("keeps a slash command first when only the reply before it was reverted", async () => {
  const stored = new Set(["u1", "a1"])
  const { open, turn, prompts } = await conversation(stored)
  const instance = await open()
  await turn(instance, u1)
  stored.delete("a1")
  const command: Row = ["u2", "/compact"]
  const history = toHistory([u1, command].map(([id, content]) => ({ id, role: "user", content })))
  await instance.run({ server: "fake", key: KEY, sessionKey: KEY, prompt: { fresh: "x", reused: "plan apple\n\n/compact" }, history })
  await turn(instance, u1, command, a3, u4)
  const sent = await prompts()
  expect(sent[1]!.session).not.toBe(sent[0]!.session)
  expect(sent[1]!.text).toBe("/compact")
  expect(sent[2]!.text).toBe("Conversation so far:\n\nUser: plan apple\n\n---\n\nthanks")
})

test("delivers a compaction that a background result arrives after", async () => {
  const { open, turn, prompts, wakes } = await conversation()
  const instance = await open()
  await turn(instance, ["u1", "claude-background-shell"])
  for (let i = 0; i < 100 && !wakes.length; i++) await Bun.sleep(20)
  const wake: Row = ["u3", "Background command finished"]
  await instance.run({
    server: "fake",
    key: KEY,
    prompt: { fresh: "unused", reused: "unused" },
    continuation: wakes[0]!,
    history: toHistory([checkpoint, wake].map(([id, content]) => ({ id, role: "user", content }))),
  })
  await turn(instance, checkpoint, wake, a3, u4)
  expect((await prompts()).at(-1)!.text).toContain("<summary>\nearlier\n</summary>")
})

test("does not resume a session that never took its first prompt", async () => {
  const { open, turn, prompts } = await conversation()
  const first = await open()
  await expect(turn(first, ["u1", "fail"])).rejects.toThrow()
  await first.stop()
  const second = await open()
  await turn(second, ["u1", "fail"], u2)
  await second.stop()
  const third = await open()
  await turn(third, ["u1", "fail"], u2, ["a2", "ok"], u3)
  const sent = await prompts()
  expect(sent[1]!.text).toBe("fresh plan banana")
  expect(sent[2]).toEqual({ session: sent[1]!.session, text: "do the plan" })
})
