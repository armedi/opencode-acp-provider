import { afterEach, expect, test } from "bun:test"
import { mkdtemp, readFile, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import type { SessionUpdate } from "../src/acp-client.ts"
import type { HistoryMessage } from "../src/history.ts"
import { AcpServerManager, type AcpSessionStore } from "../src/server-manager.ts"

const fixture = fileURLToPath(new URL("./fixtures/fake-agent.mjs", import.meta.url))
const cleanups: Array<() => Promise<unknown>> = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

/** Windows keeps the directory busy until the agent that ran in it is gone. */
async function removeDir(dir: string) {
  for (let attempt = 0; ; attempt++) {
    try {
      return await rm(dir, { recursive: true, force: true })
    } catch (error) {
      if (attempt >= 30) throw error
      await Bun.sleep(100)
    }
  }
}

async function setup(args = ["--steering"], options: Partial<ConstructorParameters<typeof AcpServerManager>[0]> = {}) {
  const dir = await mkdtemp(join(tmpdir(), "acp-steer-"))
  const log = join(dir, "rpc.jsonl")
  const command = [process.execPath, fixture, "--rpc-log", log, ...args]
  const instance = new AcpServerManager({
    servers: [{ id: "a", command, autoApprove: !options.requestPermission }, { id: "b", command: [...command, "--agent-name", "b"] }],
    defaultCwd: dir,
    ...options,
  })
  cleanups.push(() => removeDir(dir), () => instance.stop())
  await instance.initialize()
  const calls = async () =>
    (await readFile(log, "utf8")).trim().split("\n").map((line) => JSON.parse(line) as { method?: string; params?: { prompt?: unknown } })
      .filter(({ method }) => method === "session/prompt" || method === "_session/steering")
  const methods = async () => (await calls()).map(({ method }) => method)
  const prompts = async () => (await calls()).map(({ params }) => params?.prompt)
  return { instance, methods, prompts, log }
}

function memoryStore(): AcpSessionStore {
  const entries = new Map<string, string>()
  return {
    get: async (key) => entries.get(key),
    set: async (key, value) => void entries.set(key, value),
    delete: async (key) => void entries.delete(key),
  }
}

function step(instance: AcpServerManager, prompt: string, extra: Partial<Parameters<AcpServerManager["run"]>[0]> = {}) {
  const updates: SessionUpdate[] = []
  const working = Promise.withResolvers<void>()
  const result = instance.run({
    server: "a", key: "ses", sessionKey: "ses", prompt: { fresh: prompt, reused: prompt }, ...extra,
    onUpdate: (update) => {
      updates.push(update)
      if (update.sessionUpdate === "tool_call" || update.sessionUpdate === "agent_message_chunk") working.resolve()
    },
  })
  return { updates, working: working.promise, result }
}

test("a steer joins the running turn, and its tool reports to the step that brought the message", async () => {
  const { instance, methods } = await setup()
  const first = step(instance, "steer-me")
  await first.working
  instance.steer("ses")
  expect(await first.result).toMatchObject({ stopReason: "end_turn", released: true })
  expect(instance.running("ses")).toBe(true)

  const second = step(instance, "also do this")
  expect(await second.result).toEqual({ stopReason: "end_turn", text: "steered:also do this" })
  expect(second.updates.find((update) => update.sessionUpdate === "tool_call_update")).toMatchObject({
    toolCallId: "long:result", status: "completed", title: "build",
  })
  expect(await methods()).toEqual(["session/prompt", "_session/steering"])
  expect(instance.running("ses")).toBe(false)

  expect((await step(instance, "next").result).text).toBe("got:next")
})

test("takes one steer after another", async () => {
  const { instance, methods } = await setup()
  const first = step(instance, "steer-me")
  await first.working
  instance.steer("ses")
  await first.result
  const second = step(instance, "keep going")
  await second.working
  while (!second.updates.some((update) => update.sessionUpdate === "agent_message_chunk")) await Bun.sleep(5)
  instance.steer("ses")
  expect(await second.result).toMatchObject({ released: true, text: "steered:keep going" })
  expect((await step(instance, "finish").result).text).toBe("steered:finish")
  expect(await methods()).toEqual(["session/prompt", "_session/steering", "_session/steering"])
})

test("cancels the turn as before when the agent takes no messages mid-turn", async () => {
  const { instance, methods } = await setup([])
  const first = step(instance, "steer-me")
  while (!first.updates.length) await Bun.sleep(5)
  instance.steer("ses")
  expect(await first.result).toMatchObject({ stopReason: "cancelled" })
  expect((await step(instance, "new").result).text).toBe("got:new")
  expect(await methods()).toEqual(["session/prompt", "session/prompt"])
})

test("ends the released turn when the message goes to another model or another agent", async () => {
  const { instance, methods } = await setup()
  const first = step(instance, "steer-me")
  await first.working
  instance.steer("ses")
  await first.result
  expect((await step(instance, "with slow", { model: "slow" }).result).text).toEndWith("got:with slow")

  const third = step(instance, "steer-me", { model: "slow" })
  await third.working
  instance.steer("ses")
  await third.result
  expect((await step(instance, "for b", { server: "b" }).result).text).toBe("got:for b")
  while (instance.running("ses")) await Bun.sleep(5)
  expect(instance.pendingBackgroundWork("ses")).toEqual([])
  expect(await methods()).not.toContain("_session/steering")
})

test("aborting the step that joined cancels the agent's turn", async () => {
  const { instance } = await setup()
  const first = step(instance, "steer-me")
  await first.working
  instance.steer("ses")
  await first.result
  const stop = new AbortController()
  const second = step(instance, "keep going", { signal: stop.signal })
  await second.working
  stop.abort()
  expect((await second.result).stopReason).toBe("cancelled")
  expect(instance.running("ses")).toBe(false)
})

test("does not take the step away from a permission prompt the user has not answered", async () => {
  const asked = Promise.withResolvers<void>()
  const answer = Promise.withResolvers<boolean>()
  const { instance } = await setup(["--steering"], {
    requestPermission: async () => {
      asked.resolve()
      return await answer.promise
    },
  })
  const first = step(instance, "permission")
  await asked.promise
  instance.steer("ses")
  answer.resolve(true)
  expect((await first.result).released).toBeUndefined()
})

const spoken = (updates: SessionUpdate[]) =>
  updates.map((update) => (update.sessionUpdate === "agent_message_chunk" ? update.content?.text ?? "" : "")).join("")
const user = (id: string, text: string): HistoryMessage => ({
  id,
  message: { role: "user", content: [{ type: "text", text }] },
})

async function released(instance: AcpServerManager, prompt: string, extra: Parameters<typeof step>[2] = {}) {
  const first = step(instance, prompt, extra)
  await first.working
  instance.steer("ses")
  expect(await first.result).toMatchObject({ released: true })
}

test("relays what a turn said and did when it ended between steps", async () => {
  const { instance, methods } = await setup()
  await released(instance, "steer-me ends in 30")
  while (instance.running("ses")) await Bun.sleep(5)
  const second = step(instance, "next")
  expect((await second.result).text).toBe("got:next")
  expect(spoken(second.updates)).toBe("all done\n\ngot:next")
  expect(second.updates.find((update) => update.toolCallId === "long:result:earlier")).toMatchObject({ status: "completed" })
  expect(await methods()).toEqual(["session/prompt", "session/prompt"])
  const third = step(instance, "again")
  await third.result
  expect(spoken(third.updates)).toBe("got:again")
})

test("sends only the new message when the step before it had no output", async () => {
  const { instance, prompts } = await setup()
  const first = step(instance, "steer-me silently", { history: [user("m1", "steer-me silently")] })
  while (!(await prompts()).length) await Bun.sleep(5)
  instance.steer("ses")
  await first.result
  const second = step(instance, "steer-me silently\n\nand this", {
    history: [user("m1", "steer-me silently"), user("m2", "and this")],
  })
  expect((await second.result).text).toStartWith("steered:and this")
  const sent = JSON.stringify((await prompts()).at(-1))
  expect(sent).not.toContain("silently")
})

test("a stop between steps ends the turn, and its output stays out of the next one", async () => {
  const { instance } = await setup()
  await released(instance, "steer-me")
  expect(instance.pendingBackgroundWork("ses")).toEqual(["long"])
  instance.abandon("ses")
  while (instance.running("ses")) await Bun.sleep(5)
  expect(instance.pendingBackgroundWork("ses")).toEqual([])
  const next = step(instance, "next")
  await next.result
  expect(spoken(next.updates)).toBe("got:next")
})

test("stopping a step whose message the agent has not confirmed ends the turn", async () => {
  const { instance, methods } = await setup()
  await released(instance, "steer-me")
  const stop = new AbortController()
  const second = step(instance, "no answer", { signal: stop.signal })
  while (!(await methods()).includes("_session/steering")) await Bun.sleep(5)
  stop.abort()
  expect((await second.result).stopReason).toBe("cancelled")
  expect(instance.running("ses")).toBe(false)
  expect(await methods()).toEqual(["session/prompt", "_session/steering"])
})

test("does not send a message again when the agent never said whether it took it", async () => {
  const { instance, methods, prompts } = await setup(["--steering"], { steerAnswerMs: 100, promptTimeoutMs: 0 })
  const history = [user("m1", "steer-me")]
  await released(instance, "steer-me", { history })
  history.push({ id: "a1", message: { role: "assistant", content: [{ type: "text", text: "[called build]" }] } }, user("m2", "no answer"))
  const error = await step(instance, "no answer", { history }).result.catch((error: unknown) => error)
  expect(String(error)).toContain("did not confirm")
  expect(instance.running("ses")).toBe(false)
  expect(await methods()).toEqual(["session/prompt", "_session/steering"])

  // OpenCode leaves the failed reply out, so the unconfirmed message comes along with the next one.
  history.push(user("m3", "next"))
  await step(instance, "no answer\n\nnext", { history }).result
  const sent = JSON.stringify((await prompts()).at(-1))
  expect(sent.match(/no answer/g)).toHaveLength(1)
  expect(sent).toMatch(/<unconfirmed-message>.*no answer.*<\/unconfirmed-message>\\n\\nnext/)

  history.push(user("m4", "after"))
  await step(instance, "after", { history: [...history.slice(0, -1), { id: "a3", message: { role: "assistant", content: "ok" } }, user("m4", "after")] }).result
  expect(JSON.stringify((await prompts()).at(-1))).not.toContain("unconfirmed")
})

test("gives up on an answer soon after the turn it was for is over", async () => {
  const { instance } = await setup()
  await released(instance, "steer-me")
  const error = await step(instance, "no answer and end").result.catch((error: unknown) => error)
  expect(String(error)).toContain("did not confirm")
  expect((await step(instance, "next").result).text).toBe("got:next")
})

test("sends the message as a prompt when the agent refuses it", async () => {
  const { instance, methods } = await setup()
  await released(instance, "steer-me")
  expect((await step(instance, "refuse").result).text).toBe("got:refuse")
  expect(await methods()).toEqual(["session/prompt", "_session/steering", "session/prompt"])
})

test("opens a new session and replays when the agent no longer knows the one it was working in", async () => {
  const { instance, methods, prompts } = await setup()
  const history = [user("m1", "plan apple")]
  await released(instance, "steer-me", { history })
  history.push({ id: "a1", message: { role: "assistant", content: "[called build]" } }, user("m2", "forgotten"))
  expect((await step(instance, "forgotten", { history }).result).stopReason).toBe("end_turn")
  expect(await methods()).toEqual(["session/prompt", "_session/steering", "session/prompt"])
  expect(JSON.stringify((await prompts()).at(-1))).toContain("Conversation so far:\\n\\nUser: plan apple")
  expect(instance.running("ses")).toBe(false)
})

test("does not go back to a session the agent forgot when the user stops while it is being replaced", async () => {
  const { instance } = await setup()
  await released(instance, "steer-me")
  const [pooled] = [...(instance as any).pools.values()]
  const { sessionId } = pooled
  const stop = new AbortController()
  const cancelTurn = pooled.client.cancelTurn.bind(pooled.client)
  pooled.client.cancelTurn = (...args: unknown[]) => {
    stop.abort()
    cancelTurn(...args)
  }
  expect((await step(instance, "forgotten", { signal: stop.signal }).result).stopReason).toBe("cancelled")
  expect(await instance.compact({ server: "a", key: "ses" })).toEqual({ status: "no-session" })
  await step(instance, "next").result
  const [current] = [...(instance as any).pools.values()]
  expect(current.sessionId).not.toBe(sessionId)
})

test("a message sent while another is handed over gets a step of its own", async () => {
  const { instance, methods } = await setup()
  await released(instance, "steer-me")
  const second = step(instance, "keep going")
  instance.steer("ses")
  expect(await second.result).toMatchObject({ released: true })
  expect((await step(instance, "finish").result).text).toEndWith("steered:finish")
  expect(await methods()).toEqual(["session/prompt", "_session/steering", "_session/steering"])
})

/** A conversation whose last message the agent never confirmed. */
async function unconfirmed(options: Parameters<typeof setup>[1] = {}) {
  // The note is not history, so a zero history budget must not drop it.
  const agent = await setup(["--steering"], { steerAnswerMs: 100, syncLimits: { turns: 0, chars: 0 }, ...options })
  const history = [user("m1", "steer-me")]
  await released(agent.instance, "steer-me", { history })
  history.push({ id: "a1", message: { role: "assistant", content: [{ type: "text", text: "[called build]" }] } }, user("m2", "no answer"))
  await step(agent.instance, "no answer", { history }).result.catch(() => {})
  const last = async () => (await agent.prompts()).at(-1) as Array<{ type: string; text?: string }>
  return { ...agent, history, last }
}

test("continuing without a new message asks about the unconfirmed one instead of repeating it", async () => {
  const { instance, history, last } = await unconfirmed()
  await step(instance, "no answer", { history }).result
  const [text] = await last()
  expect(text!.text).toStartWith("<unconfirmed-message>")
  expect(text!.text!.match(/no answer/g)).toHaveLength(1)
})

test("a command leaves the unconfirmed message for the next prompt", async () => {
  const { instance, history, last } = await unconfirmed()
  history.push(user("m3", "/compact"))
  await step(instance, "no answer\n\n/compact", { history }).result
  expect((await last())[0]!.text).toBe("/compact")

  history.push(user("m4", "next"))
  await step(instance, "all of it", { history }).result
  const text = (await last())[0]!.text!
  expect(text).toContain("<unconfirmed-message>")
  expect(text).toContain("</unconfirmed-message>\n\nnext")
  expect(text).not.toContain("/compact")

  history.push({ id: "a4", message: { role: "assistant", content: "ok" } }, user("m5", "after"))
  await step(instance, "after", { history }).result
  expect((await last())[0]!.text).toBe("after")
})

test.each([
  ["evicted", async (instance: AcpServerManager) => void (await step(instance, "other", { key: "other", sessionKey: "other" }).result)],
  ["replaced", async (instance: AcpServerManager) => void ([...(instance as any).pools.values()][0].forgotten = true)],
])("a new session is also asked about the unconfirmed message when the old one was %s", async (_how, lose) => {
  const { instance, history, last } = await unconfirmed({ sessions: memoryStore(), maxSessions: 1, syncLimits: { turns: 9, chars: 999 } })
  await lose(instance)
  // Replayed as it was, the fake agent would hold the turn again.
  history[0] = user("m1", "plan apple")
  history.push(user("m3", "next"))
  await step(instance, "no answer\n\nnext", { history }).result
  const text = (await last())[0]!.text!
  expect(text).toStartWith("Conversation so far:\n\nUser: plan apple")
  expect(text.match(/no answer/g)).toHaveLength(1)
  expect(text).toMatch(/<unconfirmed-message>[^]*no answer\n<\/unconfirmed-message>\n\nnext$/)

  history.push({ id: "a3", message: { role: "assistant", content: "ok" } }, user("m4", "after"))
  await step(instance, "after", { history }).result
  expect((await last())[0]!.text).toBe("after")
})

test("cancels a turn that times out while no step is reading it", async () => {
  const { instance, log } = await setup(["--steering"], { promptTimeoutMs: 300 })
  await released(instance, "steer-me")
  while (instance.running("ses")) await Bun.sleep(5)
  while (!(await readFile(log, "utf8")).includes('"session/cancel"')) await Bun.sleep(5)
})

/** The agent forgot the session, and the user stops the message that found out. */
async function stoppedWhileForgotten(instance: AcpServerManager, meanwhile = () => {}) {
  const { client } = [...(instance as any).pools.values()][0]
  const stop = new AbortController()
  const cancelTurn = client.cancelTurn.bind(client)
  client.cancelTurn = (...args: unknown[]) => {
    client.cancelTurn = cancelTurn
    stop.abort()
    cancelTurn(...args)
  }
  const second = step(instance, "forgotten", { signal: stop.signal })
  meanwhile()
  expect((await second.result).stopReason).toBe("cancelled")
}

test("does not resume a forgotten session after an eviction", async () => {
  const dir = await mkdtemp(join(tmpdir(), "acp-steer-sessions-"))
  cleanups.push(() => removeDir(dir))
  const { instance } = await setup(["--steering", "--sessions-file", join(dir, "sessions.json")], { sessions: memoryStore(), maxSessions: 1 })
  await released(instance, "steer-me")
  const { sessionId } = [...(instance as any).pools.values()][0]
  await stoppedWhileForgotten(instance)
  await step(instance, "other", { key: "other", sessionKey: "other" }).result
  await step(instance, "next").result
  expect([...(instance as any).pools.values()][0].sessionId).not.toBe(sessionId)
})

test("a compaction queued behind the message that finds the session forgotten is not sent", async () => {
  const { instance, prompts } = await setup()
  await released(instance, "steer-me")
  let compaction: ReturnType<AcpServerManager["compact"]> | undefined
  await stoppedWhileForgotten(instance, () => void (compaction = Bun.sleep(0).then(() => instance.compact({ server: "a", key: "ses" }))))
  expect(await compaction!).toEqual({ status: "no-session" })
  expect(JSON.stringify(await prompts())).not.toContain("/compact")
})
