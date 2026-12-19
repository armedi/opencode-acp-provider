import { afterEach, expect, test } from "bun:test"
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { basename, join } from "node:path"
import { fileURLToPath } from "node:url"
import { AcpServerManager, type AcpSessionStore, type AcpUnsolicitedTurnInfo, type McpProvider } from "../src/server-manager.ts"
import { AgentPool } from "../src/agent-pool.ts"
import type { UnsolicitedTimingOptions } from "../src/unsolicited.ts"

const agent = fileURLToPath(new URL("./fixtures/fake-agent.mjs", import.meta.url))
const dirs: string[] = []
const pools: AgentPool[] = []

async function cwd() {
  const dir = await mkdtemp(join(tmpdir(), "acp-manager-"))
  dirs.push(dir)
  return dir
}

afterEach(async () => {
  await Promise.all(pools.splice(0).map((pool) => pool.stop()))
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
})

/** A pool a test can hand to several managers, stopped with the test. */
function agentPool() {
  const instance = new AgentPool()
  pools.push(instance)
  return instance
}

async function until(check: () => boolean | Promise<boolean>, timeoutMs = 2_000) {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    if (await check()) return true
    if (Date.now() >= deadline) return false
    await new Promise((resolve) => setTimeout(resolve, 25))
  }
}

/** Every request the fixture logged, in the order it received them. */
async function rpcRequests(file: string) {
  const text = await readFile(file, "utf8").catch(() => "")
  return text
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as { method: string; params?: Record<string, any> })
}

/** The sessions `session/new` opened, numbered the way the fixture numbers them. */
function newSessions(requests: Array<{ method: string; params?: Record<string, any> }>) {
  const sessions: Array<{ id: string; cwd?: string }> = []
  for (const request of requests) {
    if (request.method !== "session/new") continue
    sessions.push({ id: `sess-${sessions.length + 1}`, cwd: request.params?.cwd })
  }
  return sessions
}

/** Session ids closed in the log so far. */
async function closedSessions(file: string) {
  return (await rpcRequests(file))
    .filter((request) => request.method === "session/close")
    .map((request) => request.params?.sessionId)
}

async function pids(file: string) {
  const text = await readFile(file, "utf8").catch(() => "")
  return text
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean)
}

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

/** The session store key prefix the manager uses for a conversation's mode choice. */
const MODE_KEY_PREFIX = String.fromCharCode(1) + "mode"

function store() {
  const entries = new Map<string, string>()
  const sessionStore: AcpSessionStore = {
    async get(key) {
      return entries.get(key)
    },
    async set(key, sessionId) {
      entries.set(key, sessionId)
    },
    async delete(key) {
      entries.delete(key)
    },
  }
  return { entries, sessionStore }
}

function manager(
  options: {
    defaultCwd?: string
    additionalDirectories?: string[]
    agentArgs?: string[]
    sessions?: AcpSessionStore
    maxSessions?: number
    mcp?: McpProvider
    agents?: AgentPool
    onModels?: (server: string) => void
    onUnsolicited?: (turn: AcpUnsolicitedTurnInfo) => void
    onSessionState?: (server: string, key: string) => void
    unsolicitedTiming?: UnsolicitedTimingOptions
    discoverCommands?: boolean
    mode?: string
  } = {},
) {
  const instance = new AcpServerManager({
    servers: [
      {
        id: "fake",
        command: [process.execPath, agent, ...(options.agentArgs ?? [])],
        autoApprove: true,
        ...(options.mode ? { mode: options.mode } : {}),
      },
    ],
    defaultCwd: options.defaultCwd ?? tmpdir(),
    additionalDirectories: options.additionalDirectories,
    sessions: options.sessions,
    maxSessions: options.maxSessions,
    mcp: options.mcp,
    agents: options.agents,
    onModels: options.onModels,
    onUnsolicited: options.onUnsolicited,
    onSessionState: options.onSessionState,
    unsolicitedTiming: options.unsolicitedTiming,
    discoverCommands: options.discoverCommands,
  })
  return { instance }
}

test("switching MCP scope opens a fresh ACP conversation with the right catalog", async () => {
  let scoped = true
  const { instance } = manager({
    defaultCwd: await cwd(),
    agentArgs: ["--echo-history"],
    mcp: {
      async prepare() {
        const scope = scoped ? "review" : undefined
        return {
          scope,
          instructions: scope ? "Check the review criteria." : undefined,
          async open() {
            return {
              servers: [{ type: "stdio", name: scope ?? "default", command: "node", args: [], env: [] }],
              release() {},
            }
          },
        }
      },
    },
  })
  const turn = async (prompt: string) => {
    const result = await instance.run({ server: "fake", key: "ses_scope", prompt })
    return JSON.parse(result.text)
  }
  try {
    const first = await turn("active workflow")
    const second = await turn("keep working")
    scoped = false
    const third = await turn("different scope")
    expect(second.prompts).toEqual([
      "Check the review criteria.\n\n---\n\nactive workflow",
      "Check the review criteria.\n\n---\n\nkeep working",
    ])
    expect(first.mcpServers).toEqual(["review"])
    expect(third.mcpServers).toEqual(["default"])
    expect(third.prompts).toEqual(["different scope"])
  } finally {
    await instance.stop()
  }
})

test("discovers models and reuses a pooled session", async () => {
  const dir = await cwd()
  const { instance } = manager({ defaultCwd: dir })
  try {
    await instance.initialize()
    const state = instance.get("fake")
    expect(state?.initialized).toBe(true)
    expect(state?.models.map((model) => model.id)).toEqual(["fast", "slow"])
    expect(state?.efforts).toEqual(["low", "medium", "high"])

    const first = await instance.run({
      server: "fake",
      prompt: { fresh: "first", reused: "first-reused" },
      key: "ses_test",
      sessionKey: "ses_test",
    })
    expect(first.text).toBe("got:first")

    const second = await instance.run({
      server: "fake",
      prompt: { fresh: "second", reused: "second-reused" },
      key: "ses_test",
      sessionKey: "ses_test",
    })
    expect(second.text).toBe("got:second-reused")
  } finally {
    await instance.stop()
  }
})

test("an agent without an ACP model selector only exposes its default", async () => {
  const { instance } = manager({ agentArgs: ["--echo-history", "--no-model-selector"] })
  try {
    await instance.initialize()
    expect(instance.get("fake")?.models.map((model) => model.id)).toEqual(["default"])
    const turn = await instance.run({ server: "fake", model: "default", key: "chat", prompt: "hello" })
    expect(JSON.parse(turn.text)).toMatchObject({ model: "fast", prompts: ["hello"] })
    await expect(instance.run({ server: "fake", model: "slow", key: "chat", prompt: "wrong model" })).rejects.toThrow(
      "does not expose an ACP model selector",
    )
  } finally {
    await instance.stop()
  }
})

test("reserves capacity for a starting session, then evicts it only when idle", async () => {
  const { instance } = manager({ maxSessions: 1 })
  const ready = Promise.withResolvers<void>()
  try {
    await instance.initialize()
    const first = instance.run({
      server: "fake", key: "first", prompt: "steer-me",
      onUpdate: (update) => { if (update.sessionUpdate === "agent_thought_chunk") ready.resolve() },
    })
    void first.catch(() => {})
    await expect(instance.run({ server: "fake", key: "next", prompt: "not yet" })).rejects.toThrow("capacity")
    await ready.promise
    instance.interrupt("first")
    expect((await first).stopReason).toBe("cancelled")
    expect((await instance.run({ server: "fake", key: "next", prompt: "now" })).text).toBe("got:now")
    expect((await instance.run({
      server: "fake", key: "first", prompt: { fresh: "replay", reused: "warm" },
    })).text).toBe("got:replay")
  } finally {
    await instance.stop()
  }
})

test("passes additionalDirectories to fresh and pooled sessions", async () => {
  const dir = await cwd()
  const { instance } = manager({ defaultCwd: dir, additionalDirectories: ["/tmp/opencode-skills"] })
  try {
    await instance.initialize()
    const fresh = await instance.run({
      server: "fake",
      prompt: "directories",
      sessionKey: "ses_dirs",
    })
    expect(fresh.text).toBe("directories:/tmp/opencode-skills")

    const pooled = await instance.run({
      server: "fake",
      prompt: "directories",
      key: "ses_dirs",
      sessionKey: "ses_dirs",
    })
    expect(pooled.text).toBe("directories:/tmp/opencode-skills")
  } finally {
    await instance.stop()
  }
})

test("awaits the MCP provider and passes its servers to session/new", async () => {
  const calls: string[] = []
  let releases = 0
  const { instance } = manager({
    mcp: {
      async prepare(_sessionKey, agent) {
        return {
          async open() {
            calls.push(agent.id)
            return {
              servers: [{ type: "http", name: "remote", url: "https://example.test/mcp", headers: [] }],
              release: () => { releases++ },
            }
          },
        }
      },
    },
  })
  try {
    await instance.initialize()
    const fresh = await instance.run({ server: "fake", prompt: "mcp servers", key: "chat", sessionKey: "ses_mcp" })
    expect(fresh.text).toBe("mcp:remote")
    expect(calls).toEqual(["fake"])

    // A pooled session keeps the servers it opened with and is not re-leased.
    const pooled = await instance.run({ server: "fake", prompt: "mcp servers", key: "chat", sessionKey: "ses_mcp" })
    expect(pooled.text).toBe("mcp:remote")
    expect(calls).toEqual(["fake"])
  } finally {
    await instance.stop()
  }
  expect(releases).toBe(1)
})

test("re-resolves MCP servers when replaying into a fresh ACP session", async () => {
  let calls = 0
  let releases = 0
  const { instance } = manager({
    agentArgs: ["--no-live-switch", "--echo-history"],
    mcp: {
      async prepare() {
        return {
          async open() {
            calls++
            return {
              servers: [{ type: "http", name: `remote-${calls}`, url: "https://example.test/mcp", headers: [] }],
              release: () => { releases++ },
            }
          },
        }
      },
    },
  })
  try {
    await instance.initialize()
    const first = JSON.parse((await instance.run({ server: "fake", key: "chat", prompt: "first" })).text)
    expect(first.mcpServers).toEqual(["remote-1"])
    expect(calls).toBe(1)

    const second = JSON.parse(
      (await instance.run({ server: "fake", model: "slow", key: "chat", prompt: "second" })).text,
    )
    expect(second.mcpServers).toEqual(["remote-2"])
    expect(calls).toBe(2)
    expect(releases).toBe(1)
  } finally {
    await instance.stop()
  }
  expect(releases).toBe(2)
})

test("model and effort changes preserve history and serialize settings with their prompts", async () => {
  const dir = await cwd()
  const rpcLog = join(dir, "rpc.jsonl")
  const { instance } = manager({
    defaultCwd: dir,
    agentArgs: ["--echo-history", "--model-option-id", "engine", "--rpc-log", rpcLog],
  })
  const turn = async (model: string, effort: string | undefined, text: string) =>
    JSON.parse(
      (
        await instance.run({
          server: "fake",
          key: "ses_selection",
          model,
          effort,
          prompt: { fresh: `history replay: ${text}`, reused: text },
        })
      ).text,
    )
  try {
    const first = await turn("fast", "high", "first")
    const [second, third] = await Promise.all([
      turn("slow", "low", "second"),
      turn("fast", "high", "third"),
    ])
    const fourth = await turn("fast", undefined, "fourth")
    const fifth = await turn("fast", undefined, "fifth")
    expect(second).toMatchObject({ sessionId: first.sessionId, model: "slow", effort: "low" })
    expect(third).toMatchObject({ sessionId: first.sessionId, model: "fast", effort: "high" })
    expect(fourth).toMatchObject({ sessionId: first.sessionId, model: "fast", effort: "medium" })
    expect(fifth.prompts).toEqual(["history replay: first", "second", "third", "fourth", "fifth"])
    const requests = (await readFile(rpcLog, "utf8")).trim().split("\n").map((line) => JSON.parse(line))
    const lastPrompt = requests.findLastIndex((request) => request.method === "session/prompt")
    expect(requests[lastPrompt - 1].method).toBe("session/prompt")
  } finally {
    await instance.stop()
  }
})

test("a model without an effort select gets no effort, even the server default", async () => {
  const dir = await cwd()
  const rpcLog = join(dir, "rpc.jsonl")
  const learned: string[] = []
  const { instance } = manager({
    defaultCwd: dir,
    agentArgs: ["--echo-history", "--effortless-model", "slow", "--rpc-log", rpcLog],
    onModels: (server) => learned.push(server),
  })
  try {
    await instance.initialize()
    // Discovery reads only the default model; it does not switch through the others.
    expect(instance.get("fake")?.models).toEqual([
      { id: "fast", name: "Fast", efforts: ["low", "medium", "high"], defaultEffort: "medium" },
      { id: "slow", name: "Slow" },
    ])
    const discovery = (await readFile(rpcLog, "utf8")).trim().split("\n").map((line) => JSON.parse(line))
    expect(discovery.some((request) => request.method === "session/set_config_option")).toBe(false)
    const turn = async (key: string, model: string, effort: string | undefined, text: string) =>
      JSON.parse((await instance.run({ server: "fake", key, model, effort, prompt: text })).text)

    expect(await turn("ses_plain", "slow", undefined, "plain")).toMatchObject({ model: "slow" })
    // Selecting the model reveals that it has no effort levels.
    expect(instance.get("fake")?.models[1]).toEqual({ id: "slow", name: "Slow", efforts: [] })
    expect(learned).toEqual(["fake"])
    // A variant carried over from another model is dropped, not sent.
    expect(await turn("ses_carried", "slow", "high", "carried")).toMatchObject({ model: "slow" })
    // Switching a live session onto the model keeps the session instead of replaying it.
    const first = await turn("ses_switch", "fast", "high", "first")
    const second = await turn("ses_switch", "slow", undefined, "second")
    expect(second).toMatchObject({ sessionId: first.sessionId, model: "slow", prompts: ["first", "second"] })

    const requests = (await readFile(rpcLog, "utf8")).trim().split("\n").map((line) => JSON.parse(line))
    const sessions = new Set([first.sessionId])
    const effortSets = requests.filter(
      (request) => request.method === "session/set_config_option" && request.params.configId === "effort",
    )
    expect(effortSets.map((request) => [sessions.has(request.params.sessionId), request.params.value])).toEqual([
      [true, "high"],
    ])
  } finally {
    await instance.stop()
  }
})

test("an agent refusing live selection changes gets a fresh session with replayed history", async () => {
  const { instance } = manager({ agentArgs: ["--echo-history", "--no-live-switch"] })
  try {
    const first = JSON.parse((await instance.run({
      server: "fake", key: "ses_switch_fallback", model: "fast", effort: "high", prompt: "first",
    })).text)
    const second = JSON.parse((await instance.run({
      server: "fake", key: "ses_switch_fallback", model: "slow", effort: "low",
      prompt: { fresh: "first plus second", reused: "second" },
    })).text)
    expect(second.sessionId).not.toBe(first.sessionId)
    expect(second).toMatchObject({ model: "slow", effort: "low", prompts: ["first plus second"] })
    const third = JSON.parse((await instance.run({
      server: "fake", key: "ses_switch_fallback", model: "slow", effort: "low",
      prompt: { fresh: "should not replay", reused: "third" },
    })).text)
    expect(third.sessionId).toBe(second.sessionId)
    expect(third.prompts).toEqual(["first plus second", "third"])
  } finally {
    await instance.stop()
  }
})

test("a failed turn keeps the ACP session so the next turn resumes its context", async () => {
  const { instance } = manager()
  try {
    await instance.initialize()
    await expect(
      instance.run({ server: "fake", prompt: "please fail", key: "ses_fail", sessionKey: "ses_fail" }),
    ).rejects.toThrow("scripted failure")

    const recovered = await instance.run({
      server: "fake",
      prompt: { fresh: "fresh after failure", reused: "reused after failure" },
      key: "ses_fail",
      sessionKey: "ses_fail",
    })
    // A fresh ACP session would receive the `fresh` prompt.
    expect(recovered.text).toBe("got:reused after failure")
  } finally {
    await instance.stop()
  }
})

test("runs a turn queued behind a failed one on the same session", async () => {
  const { instance } = manager()
  try {
    await instance.initialize()
    // Open the pool first so both turns below share its session.
    await instance.run({ server: "fake", prompt: "first", key: "ses_queue", sessionKey: "ses_queue" })
    const first = instance.run({
      server: "fake",
      prompt: "please fail",
      key: "ses_queue",
      sessionKey: "ses_queue",
    })
    const second = instance.run({
      server: "fake",
      prompt: { fresh: "fresh prologue", reused: "queued turn" },
      key: "ses_queue",
      sessionKey: "ses_queue",
    })
    const [firstError, secondResult] = await Promise.all([
      first.then(
        () => undefined,
        (error: Error) => error.message,
      ),
      second.then(
        (result) => result,
        (error: Error) => error.message,
      ),
    ])
    expect(firstError).toBe("scripted failure")
    expect(secondResult).toMatchObject({ stopReason: "end_turn", text: "got:queued turn" })
  } finally {
    await instance.stop()
  }
})

test("a cancelled turn keeps the session for the next prompt", async () => {
  const { instance } = manager()
  try {
    await instance.initialize()
    const controller = new AbortController()
    const turn = instance.run({
      server: "fake",
      prompt: "steer-me",
      key: "ses_cancel",
      sessionKey: "ses_cancel",
      signal: controller.signal,
    })
    await running()
    controller.abort()
    expect(await turn).toEqual({ stopReason: "cancelled", text: "cancelled" })

    const next = await instance.run({
      server: "fake",
      prompt: { fresh: "fresh prologue", reused: "after the cancel" },
      key: "ses_cancel",
      sessionKey: "ses_cancel",
    })
    expect(next.text).toBe("got:after the cancel")
  } finally {
    await instance.stop()
  }
})

test("resumes the stored ACP session in a new agent process", async () => {
  const dir = await cwd()
  const sessionsFile = join(dir, "sessions.json")
  const { entries, sessionStore } = store()
  const first = manager({ defaultCwd: dir, sessions: sessionStore, agentArgs: ["--sessions-file", sessionsFile] })
  await first.instance.initialize()
  const initial = await first.instance.run({
    server: "fake",
    prompt: { fresh: "first turn", reused: "never used" },
    key: "ses_resume",
    sessionKey: "ses_resume",
  })
  expect(initial.text).toBe("got:first turn")
  expect(entries.size).toBe(1)
  await first.instance.stop()

  const second = manager({ defaultCwd: dir, sessions: sessionStore, agentArgs: ["--sessions-file", sessionsFile] })
  try {
    await second.instance.initialize()
    const resumed = await second.instance.run({
      server: "fake",
      prompt: { fresh: "fresh after restart", reused: "resumed after restart" },
      key: "ses_resume",
      sessionKey: "ses_resume",
    })
    expect(resumed.text).toBe("got:resumed after restart")
  } finally {
    await second.instance.stop()
  }
})

test("starts a new session when the agent cannot restore one", async () => {
  const dir = await cwd()
  const sessionsFile = join(dir, "sessions.json")
  const { sessionStore } = store()
  const first = manager({ defaultCwd: dir, sessions: sessionStore, agentArgs: ["--sessions-file", sessionsFile] })
  await first.instance.initialize()
  await first.instance.run({ server: "fake", prompt: "first turn", key: "ses_plain_resume", sessionKey: "ses_plain_resume" })
  await first.instance.stop()

  // Same store and file, but the agent hides loadSession/resume.
  const second = manager({
    defaultCwd: dir,
    sessions: sessionStore,
    agentArgs: ["--sessions-file", sessionsFile, "--no-restore"],
  })
  try {
    await second.instance.initialize()
    const fresh = await second.instance.run({
      server: "fake",
      prompt: { fresh: "fresh after restart", reused: "should not be reused" },
      key: "ses_plain_resume",
      sessionKey: "ses_plain_resume",
    })
    expect(fresh.text).toBe("got:fresh after restart")
  } finally {
    await second.instance.stop()
  }
})

test("falls back to a new session when the agent forgot the stored one", async () => {
  const dir = await cwd()
  const sessionsFile = join(dir, "sessions.json")
  const written: string[] = []
  const sessionStore: AcpSessionStore = {
    async get() {
      return "sess-404"
    },
    async set(_key, sessionId) {
      written.push(sessionId)
    },
    async delete() {},
  }
  const { instance } = manager({ defaultCwd: dir, sessions: sessionStore, agentArgs: ["--sessions-file", sessionsFile] })
  try {
    await instance.initialize()
    const fresh = await instance.run({
      server: "fake",
      prompt: { fresh: "fresh prompt", reused: "should not be reused" },
      key: "ses_lost",
      sessionKey: "ses_lost",
    })
    expect(fresh.text).toBe("got:fresh prompt")
    // The dead id is replaced with the one the agent just created.
    expect(written).toHaveLength(1)
    expect(written[0]).not.toBe("sess-404")
  } finally {
    await instance.stop()
  }
})

test("compacts the session's own ACP session with the agent's /compact", async () => {
  const { instance } = manager()
  try {
    await instance.initialize()
    await instance.run({ server: "fake", prompt: "first", key: "ses_compact", sessionKey: "ses_compact" })
    // sess-1 is the discovery session initialize() opens and closes; sess-2 holds the turn.
    expect(await instance.compact({ server: "fake", key: "ses_compact" })).toEqual({
      status: "compacted",
      text: "Compacted sess-2.",
    })
    const next = await instance.run({ server: "fake", prompt: { fresh: "f", reused: "r" }, key: "ses_compact" })
    expect(next.text).toBe("got:r")
  } finally {
    await instance.stop()
  }
})

test("never prompts /compact when the agent does not offer it", async () => {
  const { instance } = manager({ agentArgs: ["--no-commands"] })
  try {
    await instance.initialize()
    await instance.run({ server: "fake", prompt: "first", key: "ses_plain", sessionKey: "ses_plain" })
    expect(await instance.compact({ server: "fake", key: "ses_plain" })).toEqual({ status: "unsupported" })
  } finally {
    await instance.stop()
  }
})

test("does not open an ACP session just to compact it", async () => {
  const { instance } = manager()
  try {
    await instance.initialize()
    // Opening a session here would let the agent answer /compact and report "compacted".
    expect(await instance.compact({ server: "fake", key: "ses_none" })).toEqual({ status: "no-session" })
  } finally {
    await instance.stop()
  }
})

/** Give the fixture's held turn a moment to start before cancelling. */
const running = () => new Promise((resolve) => setTimeout(resolve, 200))

test("interrupts a running turn so OpenCode can deliver its follow-up", async () => {
  const { instance } = manager()
  try {
    await instance.initialize()
    const ready = Promise.withResolvers<void>()
    const turn = instance.run({
      server: "fake", prompt: "steer-me", key: "ses_fallback", sessionKey: "ses_fallback",
      onUpdate: (update) => { if (update.sessionUpdate === "agent_thought_chunk") ready.resolve() },
    })
    await ready.promise
    instance.interrupt("ses_fallback")
    expect(await turn).toEqual({ stopReason: "cancelled", text: "cancelled" })
    const next = await instance.run({
      server: "fake", key: "ses_fallback", prompt: { fresh: "replayed history", reused: "change of plan" },
    })
    expect(next.text).toBe("got:change of plan")
  } finally {
    await instance.stop()
  }
})

test("cancels a turn that is still starting when a message is steered", async () => {
  const { instance } = manager()
  try {
    await instance.initialize()
    const turn = instance.run({ server: "fake", prompt: "steer-me", key: "ses_starting", sessionKey: "ses_starting" })
    // No wait: the ACP session is still being negotiated, so no prompt exists yet.
    instance.interrupt("ses_starting")
    expect(await turn).toEqual({ stopReason: "cancelled", text: "cancelled" })
  } finally {
    await instance.stop()
  }
})

test("recycles a session that keeps failing", async () => {
  const { entries, sessionStore } = store()
  const { instance } = manager({ sessions: sessionStore })
  try {
    await instance.initialize()
    await instance.run({ server: "fake", prompt: "first", key: "ses_bad", sessionKey: "ses_bad" })
    expect(entries.size).toBe(1)
    for (let attempt = 0; attempt < 3; attempt++) {
      await expect(
        instance.run({ server: "fake", prompt: "please fail", key: "ses_bad", sessionKey: "ses_bad" }),
      ).rejects.toThrow("scripted failure")
    }
    // The stored id is dropped too, so the next turn cannot restore the wedge.
    await new Promise((resolve) => setTimeout(resolve, 10))
    expect(entries.size).toBe(0)
    const next = await instance.run({
      server: "fake",
      prompt: { fresh: "fresh after the failures", reused: "should not be reused" },
      key: "ses_bad",
      sessionKey: "ses_bad",
    })
    expect(next.text).toBe("got:fresh after the failures")
  } finally {
    await instance.stop()
  }
})

test("runs a server's setup before starting its agent", async () => {
  const dir = await cwd()
  const order = join(dir, "order.log")
  const instance = new AcpServerManager({
    servers: [
      {
        id: "fake",
        setup: `printf 'setup\\n' >> '${order}'`,
        command: ["sh", "-c", `printf 'agent\\n' >> '${order}'; exec '${process.execPath}' '${agent}'`],
        autoApprove: true,
      },
    ],
    defaultCwd: dir,
  })
  try {
    await instance.initialize()
    expect(instance.get("fake")?.initialized).toBe(true)
    expect((await readFile(order, "utf8")).trim().split("\n")).toEqual(["setup", "agent"])
  } finally {
    await instance.stop()
  }
})

test("does not count setup time against initTimeoutMs", async () => {
  const dir = await cwd()
  const marker = join(dir, "setup-marker")
  const instance = new AcpServerManager({
    servers: [
      {
        id: "fake",
        setup: `sleep 1; printf ready > '${marker}'`,
        command: [process.execPath, agent],
        autoApprove: true,
      },
    ],
    defaultCwd: dir,
    initTimeoutMs: 500,
  })
  try {
    await instance.initialize()
    const state = instance.get("fake")
    expect(state?.initialized).toBe(true)
    expect(state?.error).toBeUndefined()
    expect(await readFile(marker, "utf8")).toBe("ready")
  } finally {
    await instance.stop()
  }
})

test("resumes the stored session after the agent process crashes", async () => {
  const dir = await cwd()
  const sessionsFile = join(dir, "sessions.json")
  const { sessionStore } = store()
  const { instance } = manager({ defaultCwd: dir, sessions: sessionStore, agentArgs: ["--sessions-file", sessionsFile] })
  try {
    await instance.initialize()
    await instance.run({ server: "fake", prompt: "first", key: "ses_crash", sessionKey: "ses_crash" })
    await expect(
      instance.run({ server: "fake", prompt: "please crash", key: "ses_crash", sessionKey: "ses_crash" }),
    ).rejects.toThrow()

    const resumed = await instance.run({
      server: "fake",
      prompt: { fresh: "fresh after restart", reused: "resumed after restart" },
      key: "ses_crash",
      sessionKey: "ses_crash",
    })
    expect(resumed.text).toBe("got:resumed after restart")
  } finally {
    await instance.stop()
  }
})

test("shares agent discovery and learned variants across locations and reloads", async () => {
  const root = await cwd()
  const pidFile = join(root, "pids")
  const rpcFile = join(root, "rpc.jsonl")
  const dirOne = await cwd()
  const dirTwo = await cwd()
  const shared = agentPool()
  const agentArgs = ["--pid-log", pidFile, "--rpc-log", rpcFile, "--effortless-model", "slow"]
  const options = { agentArgs, agents: shared, discoverCommands: false }
  const first = manager({ ...options, defaultCwd: dirOne })
  const second = manager({ ...options, defaultCwd: dirTwo })
  const reloaded = manager({ ...options, defaultCwd: dirOne })
  try {
    await Promise.all([first.instance.initialize(), second.instance.initialize()])
    expect(newSessions(await rpcRequests(rpcFile))).toHaveLength(1)
    await first.instance.run({ server: "fake", model: "slow", prompt: "hi", key: "k1" })
    expect(second.instance.get("fake")?.models.find((model) => model.id === "slow")?.efforts).toEqual([])
    await second.instance.run({ server: "fake", prompt: "hi", key: "k1" })

    expect(await pids(pidFile)).toHaveLength(1)
    // Conversation sessions still open in each manager's own directory.
    const directories = new Set(newSessions(await rpcRequests(rpcFile)).map((session) => session.cwd))
    expect([...directories].sort()).toEqual([dirOne, dirTwo].sort())

    await first.instance.stop()
    const again = await second.instance.run({ server: "fake", prompt: "again", key: "k1" })
    expect(again.text).toBe("got:again")
    expect(await pids(pidFile)).toHaveLength(1)
    await second.instance.stop()

    await reloaded.instance.initialize()
    expect(reloaded.instance.get("fake")?.models.find((model) => model.id === "slow")?.efforts).toEqual([])
    expect(newSessions(await rpcRequests(rpcFile))).toHaveLength(3)
    expect((await reloaded.instance.run({ server: "fake", prompt: "after reload" })).text).toBe("got:after reload")
    expect(await pids(pidFile)).toHaveLength(2)
  } finally {
    await first.instance.stop()
    await second.instance.stop()
    await reloaded.instance.stop()
    await shared.stop()
  }
})

test("keeps command lists per manager", async () => {
  const dirOne = await cwd()
  const dirTwo = await cwd()
  const shared = agentPool()
  const agentArgs = ["--cwd-commands"]
  const first = manager({ defaultCwd: dirOne, agentArgs, agents: shared })
  const second = manager({ defaultCwd: dirTwo, agentArgs, agents: shared })
  try {
    await Promise.all([first.instance.initialize(), second.instance.initialize()])
    expect(first.instance.servers.get("fake")?.commands?.map((command) => command.name)).toEqual([
      "compact",
      `cwd-${basename(dirOne)}`,
    ])
    expect(second.instance.servers.get("fake")?.commands?.map((command) => command.name)).toEqual([
      "compact",
      `cwd-${basename(dirTwo)}`,
    ])
  } finally {
    await first.instance.stop()
    await second.instance.stop()
    await shared.stop()
  }
})

test("stopping one manager closes only its sessions", async () => {
  const root = await cwd()
  const pidFile = join(root, "pids")
  const sessionsFile = join(root, "sessions.json")
  const rpcFile = join(root, "rpc.jsonl")
  const dirOne = await cwd()
  const dirTwo = await cwd()
  const shared = agentPool()
  const agentArgs = ["--pid-log", pidFile, "--rpc-log", rpcFile, "--sessions-file", sessionsFile]
  const first = manager({ defaultCwd: dirOne, agentArgs, agents: shared })
  const second = manager({ defaultCwd: dirTwo, agentArgs, agents: shared })
  try {
    await first.instance.initialize()
    await second.instance.initialize()
    await first.instance.run({ server: "fake", prompt: "first", key: "k1" })
    await second.instance.run({ server: "fake", prompt: "second", key: "k1" })
    const sessions = newSessions(await rpcRequests(rpcFile))
    const firstTurn = sessions.filter((session) => session.cwd === dirOne).at(-1)!
    const secondTurn = sessions.filter((session) => session.cwd === dirTwo).at(-1)!

    await first.instance.stop()
    expect(await until(async () => (await closedSessions(rpcFile)).includes(firstTurn.id))).toBe(true)
    expect(await closedSessions(rpcFile)).not.toContain(secondTurn.id)

    // Manager 2 still holds its session on the shared process and reuses it.
    const opened = (await rpcRequests(rpcFile)).filter((request) => request.method === "session/new").length
    const next = await second.instance.run({ server: "fake", prompt: "next", key: "k1" })
    expect(next.text).toBe("got:next")
    expect((await rpcRequests(rpcFile)).filter((request) => request.method === "session/new")).toHaveLength(opened)
    expect(await pids(pidFile)).toHaveLength(1)
  } finally {
    await first.instance.stop()
    await second.instance.stop()
    await shared.stop()
  }
})

test("a late session/new after stop is closed", async () => {
  const root = await cwd()
  const gate = join(root, "ready")
  const rpcFile = join(root, "rpc.jsonl")
  const dirOne = await cwd()
  const dirTwo = await cwd()
  const shared = agentPool()
  const agentArgs = ["--initialize-gate", gate, "--rpc-log", rpcFile]
  const first = manager({ defaultCwd: dirOne, agentArgs, agents: shared })
  const second = manager({ defaultCwd: dirTwo, agentArgs, agents: shared })
  try {
    // The second manager keeps the shared process alive after the first releases it.
    const secondReady = second.instance.initialize()
    const pending = first.instance.run({ server: "fake", prompt: "hi", key: "k" }).then(
      () => "resolved",
      (error: Error) => error.message,
    )
    await wait(200)
    await first.instance.stop()
    await writeFile(gate, "")

    expect(await pending).toBe("ACP server manager is stopped")
    await secondReady
    expect(
      await until(async () => {
        const sessions = newSessions(await rpcRequests(rpcFile)).filter((session) => session.cwd === dirOne)
        const closed = await closedSessions(rpcFile)
        return sessions.length > 0 && sessions.every((session) => closed.includes(session.id))
      }),
    ).toBe(true)
  } finally {
    await first.instance.stop()
    await second.instance.stop()
    await shared.stop()
  }
})

test("hands a running conversation to the reloaded manager", async () => {
  const root = await cwd()
  const sessionsFile = join(root, "sessions.json")
  const rpcFile = join(root, "rpc.jsonl")
  const dir = await cwd()
  const shared = agentPool()
  const { entries, sessionStore } = store()
  const agentArgs = ["--sessions-file", sessionsFile, "--rpc-log", rpcFile]
  const old = manager({ defaultCwd: dir, agentArgs, agents: shared, sessions: sessionStore })
  const fresh = manager({ defaultCwd: dir, agentArgs, agents: shared, sessions: sessionStore })
  try {
    await old.instance.initialize()
    const oldTurn = old.instance.run({ server: "fake", prompt: "hang", key: "k" })
    // The fixture holds a `hang` turn open, so the prompt reaches it and stays there.
    expect(
      await until(async () => (await rpcRequests(rpcFile)).some((request) => request.method === "session/prompt")),
    ).toBe(true)

    let freshSettled = false
    const freshRun = fresh.instance.run({ server: "fake", prompt: "next", key: "k" }).finally(() => {
      freshSettled = true
    })
    void freshRun.catch(() => {})
    await wait(200)
    expect(freshSettled).toBe(false)

    old.instance.interrupt("k")
    expect(await oldTurn).toEqual({ stopReason: "cancelled", text: "cancelled" })
    expect((await freshRun).text).toBe("got:next")

    const stored = [...entries.values()][0]
    const requests = await rpcRequests(rpcFile)
    const resume = requests.findIndex(
      (request) => request.method === "session/resume" && request.params?.sessionId === stored,
    )
    const close = requests.findIndex(
      (request) => request.method === "session/close" && request.params?.sessionId === stored,
    )
    expect(close).toBeGreaterThan(-1)
    expect(resume).toBeGreaterThan(close)

    const closes = (await closedSessions(rpcFile)).filter((sessionId) => sessionId === stored).length
    await old.instance.stop()
    await wait(200)
    expect((await closedSessions(rpcFile)).filter((sessionId) => sessionId === stored)).toHaveLength(closes)

    expect((await fresh.instance.run({ server: "fake", prompt: "later", key: "k" })).text).toBe("got:later")
  } finally {
    await old.instance.stop()
    await fresh.instance.stop()
    await shared.stop()
  }
})

test("stops a running turn when its manager stops", async () => {
  const root = await cwd()
  const rpcFile = join(root, "rpc.jsonl")
  const dirOne = await cwd()
  const dirTwo = await cwd()
  const shared = agentPool()
  const agentArgs = ["--rpc-log", rpcFile]
  const first = manager({ defaultCwd: dirOne, agentArgs, agents: shared })
  const second = manager({ defaultCwd: dirTwo, agentArgs, agents: shared })
  try {
    await first.instance.initialize()
    await second.instance.initialize()
    // The second manager keeps the shared process alive after the first releases it.
    const turn = first.instance.run({ server: "fake", prompt: "hang", key: "k" })
    const settled = turn.then(
      (result) => result,
      (error: Error) => error.message,
    )
    expect(
      await until(async () => (await rpcRequests(rpcFile)).some((request) => request.method === "session/prompt")),
    ).toBe(true)

    await first.instance.stop()
    const outcome = await Promise.race([settled, wait(2_000).then(() => "pending" as const)])
    expect(outcome).not.toBe("pending")
    expect(outcome).toMatchObject({ stopReason: "cancelled" })
  } finally {
    await first.instance.stop()
    await second.instance.stop()
    await shared.stop()
  }
})

test("captures background shell completion, remaps toolCallId, and streams without duplicate session/prompt", async () => {
  const dir = await cwd()
  const rpcFile = join(dir, "rpc.jsonl")
  const woken: AcpUnsolicitedTurnInfo[] = []
  const { instance } = manager({
    defaultCwd: dir,
    agentArgs: ["--rpc-log", rpcFile],
    onUnsolicited: (turn) => woken.push(turn),
    unsolicitedTiming: { awaitingResponseMs: 300, postUsageMs: 50, messageIdleMs: 150 },
  })
  try {
    await instance.initialize()
    const turn1Updates: Array<{ sessionUpdate: string; toolCallId?: unknown; status?: unknown }> = []
    const turn1 = await instance.run({
      server: "fake",
      key: "ses_bg",
      sessionKey: "ses_bg",
      prompt: "background-shell",
      onUpdate: (update) =>
        turn1Updates.push({
          sessionUpdate: update.sessionUpdate,
          toolCallId: update.toolCallId,
          status: update.status,
        }),
    })
    expect(turn1).toEqual({ stopReason: "end_turn", text: "waiting" })
    expect(turn1Updates).toContainEqual({
      sessionUpdate: "tool_call",
      toolCallId: "bg-1",
      status: "in_progress",
    })

    expect(await until(() => woken.length === 1)).toBe(true)
    const wake = woken[0]!
    expect(wake.sessionKey).toBe("ses_bg")
    expect(wake.description).toBe("Background command finished: sleep 1 && echo bg-ok")
    expect(instance.hasContinuation("ses_bg", wake.token)).toBe(true)
    expect(instance.findContinuationByText("ses_bg", wake.text)).toBe(wake.token)

    const turn2Updates: Array<{ sessionUpdate: string; toolCallId?: unknown; status?: unknown; rawOutput?: unknown }> = []
    const turn2 = await instance.run({
      server: "fake",
      key: "ses_bg",
      sessionKey: "ses_bg",
      prompt: { fresh: wake.text, reused: wake.text },
      continuation: wake.token,
      onUpdate: (update) =>
        turn2Updates.push({
          sessionUpdate: update.sessionUpdate,
          toolCallId: update.toolCallId,
          status: update.status,
          rawOutput: update.rawOutput,
        }),
    })
    expect(turn2).toEqual({
      stopReason: "end_turn",
      text: "background done",
      usage: { contextUsed: 42, contextSize: 200 },
    })
    expect(turn2Updates.find((item) => item.sessionUpdate === "tool_call_update")).toMatchObject({
      toolCallId: "bg-1:result",
      status: "completed",
    })

    const promptCalls = (await rpcRequests(rpcFile)).filter((request) => request.method === "session/prompt")
    expect(promptCalls).toHaveLength(1)

    // Expired or unknown continuation tokens never issue a fallback session/prompt.
    const orphan = await instance.run({
      server: "fake",
      key: "ses_bg",
      sessionKey: "ses_bg",
      prompt: { fresh: "orphan", reused: "orphan" },
      continuation: wake.token,
    })
    expect(orphan).toEqual({ stopReason: "end_turn", text: "" })
    expect((await rpcRequests(rpcFile)).filter((request) => request.method === "session/prompt")).toHaveLength(1)
  } finally {
    await instance.stop()
  }
})

test("settles a Codex background completion without waiting for a reply Codex never sends", async () => {
  const dir = await cwd()
  const woken: AcpUnsolicitedTurnInfo[] = []
  const { instance } = manager({
    defaultCwd: dir,
    agentArgs: ["--agent-name", "@agentclientprotocol/codex-acp"],
    onUnsolicited: (turn) => woken.push(turn),
  })
  try {
    await instance.initialize()
    await instance.run({ server: "fake", key: "ses_codex", sessionKey: "ses_codex", prompt: "silent-background-shell" })
    expect(await until(() => woken.length === 1)).toBe(true)
    const wake = woken[0]!
    const startedAt = Date.now()
    const turn = await instance.run({
      server: "fake",
      key: "ses_codex",
      sessionKey: "ses_codex",
      prompt: { fresh: wake.text, reused: wake.text },
      continuation: wake.token,
    })
    expect(turn.stopReason).toBe("end_turn")
    // Other agents get a minute to answer a background completion.
    expect(Date.now() - startedAt).toBeLessThan(5_000)
    expect(instance.pendingBackgroundWork("ses_codex")).toEqual([])
  } finally {
    await instance.stop()
  }
}, 10_000)

test("counts a Command Code background task as pending until its process exits", async () => {
  const dir = await cwd()
  const { instance } = manager({ defaultCwd: dir })
  try {
    await instance.initialize()
    await instance.run({ server: "fake", key: "ses_cmd", sessionKey: "ses_cmd", prompt: "cmd-background-shell" })
    expect(instance.pendingBackgroundWork("ses_cmd")).toEqual(["process:s1"])
    expect(await until(() => instance.pendingBackgroundWork("ses_cmd").length === 0)).toBe(true)
  } finally {
    await instance.stop()
  }
})

test("interrupts an attached unsolicited continuation and notifies the agent", async () => {
  const dir = await cwd()
  const rpcFile = join(dir, "rpc.jsonl")
  const woken: AcpUnsolicitedTurnInfo[] = []
  const { instance } = manager({
    defaultCwd: dir,
    agentArgs: ["--rpc-log", rpcFile],
    onUnsolicited: (turn) => woken.push(turn),
    unsolicitedTiming: { awaitingResponseMs: 5_000, postUsageMs: 5_000 },
  })
  try {
    await instance.initialize()
    await instance.run({
      server: "fake",
      key: "ses_bg_int",
      sessionKey: "ses_bg_int",
      prompt: "background-shell",
    })
    expect(await until(() => woken.length === 1)).toBe(true)

    const attached = instance.run({
      server: "fake",
      key: "ses_bg_int",
      sessionKey: "ses_bg_int",
      prompt: { fresh: woken[0]!.text, reused: woken[0]!.text },
      continuation: woken[0]!.token,
    })
    await wait(30)
    expect(instance.running("ses_bg_int")).toBe(true)
    instance.interrupt("ses_bg_int")
    const result = await attached
    expect(result.stopReason).toBe("cancelled")
  } finally {
    await instance.stop()
  }
})

test("returns the turn's context occupancy and token usage", async () => {
  const dir = await cwd()
  const { instance } = manager({ defaultCwd: dir, agentArgs: ["--turn-usage"] })
  try {
    await instance.initialize()
    const turn = await instance.run({ server: "fake", prompt: "count", key: "chat", sessionKey: "chat" })
    expect(turn.usage).toEqual({
      contextUsed: 12,
      contextSize: 200,
      inputTokens: 90,
      outputTokens: 30,
      thoughtTokens: 8,
      cachedReadTokens: 40,
      totalTokens: 120,
    })
  } finally {
    await instance.stop()
  }
})

test("an agent that only reports usage_update still yields its context occupancy", async () => {
  const dir = await cwd()
  const { instance } = manager({ defaultCwd: dir })
  try {
    await instance.initialize()
    const turn = await instance.run({ server: "fake", prompt: "count", key: "chat", sessionKey: "chat" })
    expect(turn.usage).toEqual({ contextUsed: 12, contextSize: 200 })
  } finally {
    await instance.stop()
  }
})

test("tracks session modes, switches a live session and keeps the choice for later sessions", async () => {
  const dir = await cwd()
  const rpcLog = join(dir, "rpc.jsonl")
  const { instance } = manager({ defaultCwd: dir, agentArgs: ["--modes", "--rpc-log", rpcLog] })
  try {
    await instance.initialize()
    // Discovery saw the modes, so they are known before this conversation opens a session.
    expect(instance.sessionModes("fake", "chat")?.availableModes.map((mode) => mode.id)).toEqual(["default", "acceptEdits", "plan"])

    await instance.setSessionMode("fake", "chat", "plan")
    await instance.run({ server: "fake", prompt: "hello", key: "chat", sessionKey: "chat" })
    const setModes = () => rpcRequests(rpcLog).then((requests) => requests.filter((request) => request.method === "session/set_mode"))
    expect((await setModes()).map((request) => request.params?.modeId)).toEqual(["plan"])
    expect(instance.sessionModes("fake", "chat")?.currentModeId).toBe("plan")

    await instance.setSessionMode("fake", "chat", "acceptEdits")
    expect((await setModes()).map((request) => request.params?.modeId)).toEqual(["plan", "acceptEdits"])
    expect(instance.sessionModes("fake", "chat")?.currentModeId).toBe("acceptEdits")

    await expect(instance.setSessionMode("fake", "chat", "yolo")).rejects.toThrow('fake has no mode "yolo"')
  } finally {
    await instance.stop()
  }
})

test("follows a mode change the agent reports itself", async () => {
  const dir = await cwd()
  const { instance } = manager({ defaultCwd: dir, agentArgs: ["--modes"] })
  try {
    await instance.initialize()
    await instance.run({ server: "fake", prompt: "switch mode to plan", key: "chat", sessionKey: "chat" })
    expect(instance.sessionModes("fake", "chat")?.currentModeId).toBe("plan")
  } finally {
    await instance.stop()
  }
})

test("an agent without modes reports none", async () => {
  const dir = await cwd()
  const { instance } = manager({ defaultCwd: dir })
  try {
    await instance.initialize()
    await instance.run({ server: "fake", prompt: "hello", key: "chat", sessionKey: "chat" })
    expect(instance.sessionModes("fake", "chat")).toBeUndefined()
  } finally {
    await instance.stop()
  }
})

test("does not save a failed live mode switch for later replacement sessions", async () => {
  const dir = await cwd()
  const rpcLog = join(dir, "rpc.jsonl")
  const { instance } = manager({
    defaultCwd: dir,
    maxSessions: 1,
    agentArgs: ["--modes", "--reject-mode", "plan", "--rpc-log", rpcLog],
  })
  try {
    await instance.initialize()
    await instance.run({ server: "fake", prompt: "hello", key: "chat", sessionKey: "chat" })
    await expect(instance.setSessionMode("fake", "chat", "plan")).rejects.toThrow("mode plan rejected")
    expect(instance.sessionModes("fake", "chat")?.currentModeId).toBe("default")

    // Evicting and opening a new session must not replay the rejected mode.
    await instance.run({ server: "fake", prompt: "evict", key: "other", sessionKey: "other" })
    const turn = await instance.run({ server: "fake", prompt: "after", key: "chat", sessionKey: "chat" })
    expect(turn.text).toBe("got:after")
    expect(instance.sessionModes("fake", "chat")?.currentModeId).toBe("default")
  } finally {
    await instance.stop()
  }
})

test("surfaces failure when applying a deferred mode choice before prompting, and recovers on the next turn", async () => {
  const dir = await cwd()
  const rpcLog = join(dir, "rpc.jsonl")
  const { instance } = manager({
    defaultCwd: dir,
    agentArgs: ["--modes", "--reject-mode", "plan", "--rpc-log", rpcLog],
  })
  try {
    await instance.initialize()
    await instance.setSessionMode("fake", "chat", "plan")
    await expect(
      instance.run({ server: "fake", prompt: "do not run in default", key: "chat", sessionKey: "chat" }),
    ).rejects.toThrow("mode plan rejected")
    const promptsBefore = (await rpcRequests(rpcLog)).filter((request) => request.method === "session/prompt")
    expect(promptsBefore).toEqual([])

    // The rejected deferred override is cleared so the next prompt can proceed.
    const next = await instance.run({ server: "fake", prompt: "recovered", key: "chat", sessionKey: "chat" })
    expect(next.text).toBe("got:recovered")
    expect(instance.sessionModes("fake", "chat")?.currentModeId).toBe("default")
  } finally {
    await instance.stop()
  }
})

test("keeps a deferred mode choice when the agent exits while applying it", async () => {
  const dir = await cwd()
  const { instance } = manager({
    defaultCwd: dir,
    agentArgs: ["--modes", "--exit-on-mode-once", join(dir, "exited")],
  })
  try {
    await instance.initialize()
    await instance.setSessionMode("fake", "chat", "plan")
    await expect(instance.run({ server: "fake", prompt: "first", key: "chat", sessionKey: "chat" })).rejects.toThrow()

    const retry = await instance.run({ server: "fake", prompt: "retry", key: "chat", sessionKey: "chat" })
    expect(retry.text).toBe("got:retry")
    expect(instance.sessionModes("fake", "chat")?.currentModeId).toBe("plan")
  } finally {
    await instance.stop()
  }
})

test("a mode switch queued behind a session that fails to open is kept for the next one", async () => {
  const dir = await cwd()
  let failLease = true
  const { instance } = manager({
    defaultCwd: dir,
    agentArgs: ["--modes"],
    mcp: {
      async prepare() {
        return {
          async open() {
            await wait(80)
            if (failLease) throw new Error("lease failed")
            return { servers: [], release() {} }
          },
        }
      },
    },
  })
  try {
    await instance.initialize()
    const turn = instance.run({ server: "fake", prompt: "first", key: "chat", sessionKey: "chat" })
    await wait(20)
    const mode = instance.setSessionMode("fake", "chat", "plan")
    const [turnResult, modeResult] = await Promise.allSettled([turn, mode])
    expect(turnResult.status === "rejected" && String(turnResult.reason)).toContain("lease failed")
    expect(modeResult.status === "fulfilled" && modeResult.value?.currentModeId).toBe("plan")

    failLease = false
    await instance.run({ server: "fake", prompt: "second", key: "chat", sessionKey: "chat" })
    expect(instance.sessionModes("fake", "chat")?.currentModeId).toBe("plan")
  } finally {
    await instance.stop()
  }
})

test("keeps an explicit mode choice over the server default after a restart", async () => {
  const dir = await cwd()
  const sessionsFile = join(dir, "sessions.json")
  const rpcLog = join(dir, "rpc.jsonl")
  const { sessionStore } = store()
  const options = {
    defaultCwd: dir,
    sessions: sessionStore,
    mode: "acceptEdits",
    agentArgs: ["--modes", "--sessions-file", sessionsFile, "--rpc-log", rpcLog],
  }
  const first = manager(options)
  await first.instance.initialize()
  await first.instance.run({ server: "fake", prompt: "first", key: "chat", sessionKey: "chat" })
  await first.instance.setSessionMode("fake", "chat", "plan")
  await first.instance.stop()
  await rm(rpcLog, { force: true })

  const second = manager(options)
  try {
    await second.instance.initialize()
    await second.instance.run({ server: "fake", prompt: { fresh: "fresh", reused: "resumed" }, key: "chat", sessionKey: "chat" })
    const setModes = (await rpcRequests(rpcLog)).filter((request) => request.method === "session/set_mode")
    expect(setModes.map((request) => request.params?.modeId)).not.toContain("acceptEdits")
    expect(second.instance.sessionModes("fake", "chat")?.currentModeId).toBe("plan")
  } finally {
    await second.instance.stop()
  }
})

test("a mode switch during an MCP scope replacement reaches the replacement session", async () => {
  const dir = await cwd()
  const rpcLog = join(dir, "rpc.jsonl")
  let scope: string | undefined
  const { instance } = manager({
    defaultCwd: dir,
    agentArgs: ["--modes", "--delay-set-mode", "plan", "--rpc-log", rpcLog],
    mcp: {
      async prepare() {
        return {
          scope,
          async open() {
            return { servers: [], release() {} }
          },
        }
      },
    },
  })
  try {
    await instance.initialize()
    await instance.run({ server: "fake", prompt: "first", key: "chat", sessionKey: "chat" })
    await instance.setSessionMode("fake", "chat", "plan")
    scope = "review"
    const turn = instance.run({ server: "fake", prompt: "second", key: "chat", sessionKey: "chat" })
    // The replacement is applying `plan`, which the agent answers slowly.
    expect(
      await until(async () =>
        (await rpcRequests(rpcLog)).filter((request) => request.method === "session/set_mode").length >= 2,
      ),
    ).toBe(true)
    await instance.setSessionMode("fake", "chat", "acceptEdits")
    expect((await turn).text).toBe("got:second")

    const requests = await rpcRequests(rpcLog)
    const prompt = requests.filter((request) => request.method === "session/prompt").at(-1)!
    const lastSet = requests
      .slice(0, requests.indexOf(prompt))
      .filter((request) => request.method === "session/set_mode" && request.params?.sessionId === prompt.params?.sessionId)
      .at(-1)
    expect(lastSet?.params?.modeId).toBe("acceptEdits")
    expect(instance.sessionModes("fake", "chat")?.currentModeId).toBe("acceptEdits")
  } finally {
    await instance.stop()
  }
})

test("a turn during a failed session's close waits for it instead of resuming the closing session", async () => {
  const dir = await cwd()
  const sessionsFile = join(dir, "sessions.json")
  const { sessionStore } = store()
  const { instance } = manager({
    defaultCwd: dir,
    sessions: sessionStore,
    agentArgs: ["--modes", "--reject-mode", "plan", "--delay-close", "200", "--sessions-file", sessionsFile],
  })
  try {
    await instance.initialize()
    await instance.setSessionMode("fake", "chat", "plan")
    const first = instance.run({ server: "fake", prompt: "first", key: "chat", sessionKey: "chat" })
    await wait(80)
    const second = instance.run({ server: "fake", prompt: { fresh: "second", reused: "second" }, key: "chat", sessionKey: "chat" })
    const [firstResult, secondResult] = await Promise.allSettled([first, second])
    expect(firstResult.status === "rejected" && String(firstResult.reason)).toContain("mode plan rejected")
    if (secondResult.status === "rejected") expect(String(secondResult.reason)).toContain("mode plan rejected")
    else expect(secondResult.value.text).toBe("got:second")

    const third = await instance.run({ server: "fake", prompt: { fresh: "third", reused: "third" }, key: "chat", sessionKey: "chat" })
    expect(third.text).toBe("got:third")
  } finally {
    await instance.stop()
  }
})

test("keeps a restored session resumable when the agent exits while applying the saved mode", async () => {
  const dir = await cwd()
  const sessionsFile = join(dir, "sessions.json")
  const { sessionStore } = store()
  const first = manager({ defaultCwd: dir, sessions: sessionStore, agentArgs: ["--modes", "--sessions-file", sessionsFile] })
  await first.instance.initialize()
  await first.instance.run({ server: "fake", prompt: "first", key: "chat", sessionKey: "chat" })
  await first.instance.setSessionMode("fake", "chat", "plan")
  await first.instance.stop()

  const second = manager({
    defaultCwd: dir,
    sessions: sessionStore,
    agentArgs: ["--modes", "--sessions-file", sessionsFile, "--exit-on-mode-once", join(dir, "exited")],
  })
  try {
    await second.instance.initialize()
    const prompt = { fresh: "fresh", reused: "resumed" }
    await expect(second.instance.run({ server: "fake", prompt, key: "chat", sessionKey: "chat" })).rejects.toThrow()
    const retry = await second.instance.run({ server: "fake", prompt, key: "chat", sessionKey: "chat" })
    expect(retry.text).toBe("got:resumed")
    expect(second.instance.sessionModes("fake", "chat")?.currentModeId).toBe("plan")
  } finally {
    await second.instance.stop()
  }
})

test("reports the stored mode choice before the first turn after a restart", async () => {
  const dir = await cwd()
  const { sessionStore } = store()
  const options = { defaultCwd: dir, sessions: sessionStore, mode: "acceptEdits", agentArgs: ["--modes"] }
  const first = manager(options)
  await first.instance.initialize()
  await first.instance.setSessionMode("fake", "chat", "plan")
  await first.instance.stop()

  const second = manager(options)
  try {
    await second.instance.initialize()
    expect((await second.instance.loadSessionModes("fake", "chat"))?.currentModeId).toBe("plan")
    expect(second.instance.sessionModes("fake", "chat")?.currentModeId).toBe("plan")
  } finally {
    await second.instance.stop()
  }
})

test("a mode switch while a replacement opens its MCP lease reaches the replacement session", async () => {
  const dir = await cwd()
  const rpcLog = join(dir, "rpc.jsonl")
  let scope: string | undefined
  let opening = false
  const { instance } = manager({
    defaultCwd: dir,
    // The outgoing session acknowledges the switch only after the replacement has been swapped in.
    agentArgs: ["--modes", "--delay-set-mode", "plan", "--set-mode-delay", "400", "--rpc-log", rpcLog],
    mcp: {
      async prepare() {
        const current = scope
        return {
          scope: current,
          async open() {
            if (current) {
              opening = true
              await wait(150)
            }
            return { servers: [], release() {} }
          },
        }
      },
    },
  })
  try {
    await instance.initialize()
    await instance.run({ server: "fake", prompt: "first", key: "chat", sessionKey: "chat" })
    scope = "review"
    const turn = instance.run({ server: "fake", prompt: "second", key: "chat", sessionKey: "chat" })
    expect(await until(() => opening)).toBe(true)
    await instance.setSessionMode("fake", "chat", "plan")
    expect((await turn).text).toBe("got:second")

    const requests = await rpcRequests(rpcLog)
    const prompt = requests.filter((request) => request.method === "session/prompt").at(-1)!
    const lastSet = requests
      .slice(0, requests.indexOf(prompt))
      .filter((request) => request.method === "session/set_mode" && request.params?.sessionId === prompt.params?.sessionId)
      .at(-1)
    expect(lastSet?.params?.modeId).toBe("plan")
    expect(instance.sessionModes("fake", "chat")?.currentModeId).toBe("plan")
  } finally {
    await instance.stop()
  }
})

test("concurrent mode switches apply in order, so the later choice wins", async () => {
  const dir = await cwd()
  const { instance } = manager({
    defaultCwd: dir,
    agentArgs: ["--modes", "--delay-set-mode", "plan", "--set-mode-delay", "200"],
  })
  try {
    await instance.initialize()
    await instance.run({ server: "fake", prompt: "first", key: "chat", sessionKey: "chat" })
    const toPlan = instance.setSessionMode("fake", "chat", "plan")
    const back = instance.setSessionMode("fake", "chat", "default")
    await Promise.all([toPlan, back])
    expect(instance.sessionModes("fake", "chat")?.currentModeId).toBe("default")
  } finally {
    await instance.stop()
  }
})

test("an agent exit while applying the server's default mode keeps the stored session", async () => {
  const dir = await cwd()
  const sessionsFile = join(dir, "sessions.json")
  const { sessionStore } = store()
  const base = { defaultCwd: dir, sessions: sessionStore, mode: "plan" }
  const first = manager({ ...base, agentArgs: ["--modes", "--sessions-file", sessionsFile] })
  await first.instance.initialize()
  await first.instance.run({ server: "fake", prompt: "first", key: "chat", sessionKey: "chat" })
  await first.instance.stop()

  const second = manager({
    ...base,
    agentArgs: ["--modes", "--sessions-file", sessionsFile, "--exit-on-mode-once", join(dir, "exited")],
  })
  try {
    await second.instance.initialize()
    const prompt = { fresh: "fresh", reused: "resumed" }
    await expect(second.instance.run({ server: "fake", prompt, key: "chat", sessionKey: "chat" })).rejects.toThrow()
    const retry = await second.instance.run({ server: "fake", prompt, key: "chat", sessionKey: "chat" })
    expect(retry.text).toBe("got:resumed")
  } finally {
    await second.instance.stop()
  }
})

test("a restored session whose saved mode is refused stays resumable", async () => {
  const dir = await cwd()
  const sessionsFile = join(dir, "sessions.json")
  const { sessionStore } = store()
  const first = manager({ defaultCwd: dir, sessions: sessionStore, agentArgs: ["--modes", "--sessions-file", sessionsFile] })
  await first.instance.initialize()
  await first.instance.run({ server: "fake", prompt: "first", key: "chat", sessionKey: "chat" })
  await first.instance.setSessionMode("fake", "chat", "plan")
  await first.instance.stop()

  const second = manager({
    defaultCwd: dir,
    sessions: sessionStore,
    agentArgs: ["--modes", "--sessions-file", sessionsFile, "--reject-mode", "plan"],
  })
  try {
    await second.instance.initialize()
    const prompt = { fresh: "fresh", reused: "resumed" }
    await expect(second.instance.run({ server: "fake", prompt, key: "chat", sessionKey: "chat" })).rejects.toThrow(
      "mode plan rejected",
    )
    const retry = await second.instance.run({ server: "fake", prompt, key: "chat", sessionKey: "chat" })
    expect(retry.text).toBe("got:resumed")
  } finally {
    await second.instance.stop()
  }
})

test("a turn waiting behind a slow mode switch can be cancelled at once", async () => {
  const dir = await cwd()
  const { instance } = manager({
    defaultCwd: dir,
    agentArgs: ["--modes", "--delay-set-mode", "plan", "--set-mode-delay", "600"],
  })
  try {
    await instance.initialize()
    await instance.run({ server: "fake", prompt: "first", key: "chat", sessionKey: "chat" })
    const switching = instance.setSessionMode("fake", "chat", "plan")
    const controller = new AbortController()
    const turn = instance.run({ server: "fake", prompt: "second", key: "chat", sessionKey: "chat", signal: controller.signal })
    await wait(50)
    const cancelledAt = Date.now()
    controller.abort()
    expect((await turn).stopReason).toBe("cancelled")
    expect(Date.now() - cancelledAt).toBeLessThan(300)
    await switching
  } finally {
    await instance.stop()
  }
})

test("follows the agent's mode on a resumed session that reported no modes", async () => {
  const dir = await cwd()
  const sessionsFile = join(dir, "sessions.json")
  const { sessionStore } = store()
  const options = { defaultCwd: dir, sessions: sessionStore, agentArgs: ["--modes", "--sessions-file", sessionsFile] }
  const first = manager(options)
  await first.instance.initialize()
  await first.instance.run({ server: "fake", prompt: "first", key: "chat", sessionKey: "chat" })
  await first.instance.setSessionMode("fake", "chat", "default")
  await first.instance.stop()

  const second = manager(options)
  try {
    await second.instance.initialize()
    // The fake agent's session/load reports no modes, as ACP allows.
    await second.instance.run({ server: "fake", prompt: { fresh: "x", reused: "resumed" }, key: "chat", sessionKey: "chat" })
    await second.instance.run({
      server: "fake",
      prompt: { fresh: "switch mode to plan", reused: "switch mode to plan" },
      key: "chat",
      sessionKey: "chat",
    })
    const modes = second.instance.sessionModes("fake", "chat")
    expect(modes?.currentModeId).toBe("plan")
    expect(modes?.availableModes.map((mode) => mode.id)).toContain("acceptEdits")
  } finally {
    await second.instance.stop()
  }
})

test("reading modes does not wait for a session that is still opening", async () => {
  const dir = await cwd()
  const { sessionStore } = store()
  const { instance } = manager({
    defaultCwd: dir,
    sessions: sessionStore,
    agentArgs: ["--modes"],
    mcp: {
      async prepare() {
        return {
          async open() {
            await wait(600)
            return { servers: [], release() {} }
          },
        }
      },
    },
  })
  try {
    await instance.initialize()
    const turn = instance.run({ server: "fake", prompt: "first", key: "chat", sessionKey: "chat" })
    await wait(30)
    const startedAt = Date.now()
    await instance.loadSessionModes("fake", "chat")
    expect(Date.now() - startedAt).toBeLessThan(300)
    await turn
  } finally {
    await instance.stop()
  }
})

test("a mode the agent reports right after acknowledging a switch wins", async () => {
  const dir = await cwd()
  const rpcLog = join(dir, "rpc.jsonl")
  const { instance } = manager({ defaultCwd: dir, agentArgs: ["--modes", "--mode-then", "acceptEdits", "--rpc-log", rpcLog] })
  try {
    await instance.initialize()
    await instance.run({ server: "fake", prompt: "first", key: "chat", sessionKey: "chat" })
    await instance.setSessionMode("fake", "chat", "plan")
    expect(instance.sessionModes("fake", "chat")?.currentModeId).toBe("acceptEdits")
    // Choosing plan again must reach the agent, which is no longer in plan.
    await instance.setSessionMode("fake", "chat", "plan")
    const setModes = (await rpcRequests(rpcLog)).filter((request) => request.method === "session/set_mode")
    expect(setModes.map((request) => request.params?.modeId)).toEqual(["plan", "plan"])
  } finally {
    await instance.stop()
  }
})

test("reports a current mode the agent names without a catalog, with nothing to switch to", async () => {
  const dir = await cwd()
  const { instance } = manager({ defaultCwd: dir })
  try {
    await instance.initialize()
    await instance.run({ server: "fake", prompt: "switch mode to plan", key: "chat", sessionKey: "chat" })
    expect(instance.sessionModes("fake", "chat")).toEqual({ currentModeId: "plan", availableModes: [] })
    await expect(instance.setSessionMode("fake", "chat", "plan")).rejects.toThrow("has not reported any session modes")
  } finally {
    await instance.stop()
  }
})

test("retries a stored mode choice that could not be read when the session opened", async () => {
  const dir = await cwd()
  const sessionsFile = join(dir, "sessions.json")
  const { sessionStore } = store()
  const base = { defaultCwd: dir, mode: "acceptEdits", agentArgs: ["--modes", "--sessions-file", sessionsFile] }
  const first = manager({ ...base, sessions: sessionStore })
  await first.instance.initialize()
  await first.instance.run({ server: "fake", prompt: "first", key: "chat", sessionKey: "chat" })
  await first.instance.setSessionMode("fake", "chat", "plan")
  await first.instance.stop()

  // The first read of the stored mode fails, as a store that is briefly unavailable would.
  let failed = false
  const flaky: AcpSessionStore = {
    ...sessionStore,
    async get(key) {
      if (key.startsWith("\u0001mode") && !failed) {
        failed = true
        throw new Error("store unavailable")
      }
      return sessionStore.get(key)
    },
  }
  const second = manager({ ...base, sessions: flaky })
  try {
    await second.instance.initialize()
    const prompt = { fresh: "fresh", reused: "resumed" }
    await second.instance.run({ server: "fake", prompt, key: "chat", sessionKey: "chat" })
    expect(failed).toBe(true)
    await second.instance.run({ server: "fake", prompt, key: "chat", sessionKey: "chat" })
    expect(second.instance.sessionModes("fake", "chat")?.currentModeId).toBe("plan")
  } finally {
    await second.instance.stop()
  }
})

test("a stored mode read during a cancelled turn is applied on the next turn", async () => {
  const dir = await cwd()
  const sessionsFile = join(dir, "sessions.json")
  const { sessionStore } = store()
  const base = { defaultCwd: dir, mode: "acceptEdits", agentArgs: ["--modes", "--sessions-file", sessionsFile] }
  const first = manager({ ...base, sessions: sessionStore })
  await first.instance.initialize()
  await first.instance.run({ server: "fake", prompt: "first", key: "chat", sessionKey: "chat" })
  await first.instance.setSessionMode("fake", "chat", "plan")
  await first.instance.stop()

  // The reads at session opening and in the first turn fail; the next one succeeds, but slowly.
  let modeReads = 0
  const flaky: AcpSessionStore = {
    ...sessionStore,
    async get(key) {
      if (key.startsWith(MODE_KEY_PREFIX)) {
        modeReads += 1
        if (modeReads <= 2) throw new Error("store unavailable")
        if (modeReads === 3) await wait(200)
      }
      return sessionStore.get(key)
    },
  }
  const second = manager({ ...base, sessions: flaky })
  try {
    await second.instance.initialize()
    const prompt = { fresh: "fresh", reused: "resumed" }
    await second.instance.run({ server: "fake", prompt, key: "chat", sessionKey: "chat" })
    const controller = new AbortController()
    const cancelled = second.instance.run({ server: "fake", prompt, key: "chat", sessionKey: "chat", signal: controller.signal })
    await wait(50)
    controller.abort()
    expect((await cancelled).stopReason).toBe("cancelled")
    await wait(250)
    await second.instance.run({ server: "fake", prompt, key: "chat", sessionKey: "chat" })
    expect(second.instance.sessionModes("fake", "chat")?.currentModeId).toBe("plan")
  } finally {
    await second.instance.stop()
  }
})

test("a stored mode read by a failed switch is still applied to the open session", async () => {
  const dir = await cwd()
  const sessionsFile = join(dir, "sessions.json")
  const { sessionStore } = store()
  const base = { defaultCwd: dir, mode: "acceptEdits", agentArgs: ["--modes", "--sessions-file", sessionsFile] }
  const first = manager({ ...base, sessions: sessionStore })
  await first.instance.initialize()
  await first.instance.run({ server: "fake", prompt: "first", key: "chat", sessionKey: "chat" })
  await first.instance.setSessionMode("fake", "chat", "plan")
  await first.instance.stop()

  let modeReads = 0
  const flaky: AcpSessionStore = {
    ...sessionStore,
    async get(key) {
      // Unreadable at session opening and in the first turn's retry.
      if (key.startsWith(MODE_KEY_PREFIX) && ++modeReads <= 2) throw new Error("store unavailable")
      return sessionStore.get(key)
    },
  }
  const second = manager({ ...base, sessions: flaky })
  try {
    await second.instance.initialize()
    const prompt = { fresh: "fresh", reused: "resumed" }
    await second.instance.run({ server: "fake", prompt, key: "chat", sessionKey: "chat" })
    // This switch fails, but only after it has read the stored choice.
    await expect(second.instance.setSessionMode("fake", "chat", "nope")).rejects.toThrow('no mode "nope"')
    await second.instance.run({ server: "fake", prompt, key: "chat", sessionKey: "chat" })
    expect(second.instance.sessionModes("fake", "chat")?.currentModeId).toBe("plan")
  } finally {
    await second.instance.stop()
  }
})

test("a stored mode read elsewhere while the session is set up is still applied before the prompt", async () => {
  const dir = await cwd()
  const sessionsFile = join(dir, "sessions.json")
  const { sessionStore } = store()
  const base = { defaultCwd: dir, mode: "acceptEdits", agentArgs: ["--modes", "--sessions-file", sessionsFile] }
  const first = manager({ ...base, sessions: sessionStore })
  await first.instance.initialize()
  await first.instance.run({ server: "fake", prompt: "first", key: "chat", sessionKey: "chat" })
  await first.instance.setSessionMode("fake", "chat", "plan")
  await first.instance.stop()

  // The read at setup fails, and storing the session waits until a picker has read the choice meanwhile.
  let modeReads = 0
  let releaseStore = () => {}
  let storing = false
  const gated: AcpSessionStore = {
    ...sessionStore,
    async get(key) {
      if (key.startsWith(MODE_KEY_PREFIX) && ++modeReads === 1) throw new Error("store unavailable")
      return sessionStore.get(key)
    },
    async set(key, value) {
      if (!key.startsWith(MODE_KEY_PREFIX) && !storing) {
        storing = true
        await new Promise<void>((resolve) => (releaseStore = resolve))
      }
      return sessionStore.set(key, value)
    },
  }
  const second = manager({ ...base, sessions: gated })
  try {
    await second.instance.initialize()
    const turn = second.instance.run({ server: "fake", prompt: { fresh: "fresh", reused: "resumed" }, key: "chat", sessionKey: "chat" })
    expect(await until(() => storing)).toBe(true)
    expect((await second.instance.loadSessionModes("fake", "chat"))?.currentModeId).toBe("plan")
    releaseStore()
    await turn
    expect(second.instance.sessionModes("fake", "chat")?.currentModeId).toBe("plan")
  } finally {
    await second.instance.stop()
  }
})

test("records a mode catalog that first appears on a replacement session", async () => {
  const dir = await cwd()
  let scope: string | undefined
  const { instance } = manager({
    defaultCwd: dir,
    // sess-1 is discovery and sess-2 the first session; only the replacement, sess-3, reports modes.
    agentArgs: ["--modes-from", "3"],
    mcp: {
      async prepare() {
        return {
          scope,
          async open() {
            return { servers: [], release() {} }
          },
        }
      },
    },
  })
  try {
    await instance.initialize()
    await instance.run({ server: "fake", prompt: "first", key: "chat", sessionKey: "chat" })
    expect(instance.get("fake")?.modes).toBeUndefined()
    scope = "review"
    await instance.run({ server: "fake", prompt: "second", key: "chat", sessionKey: "chat" })
    expect(instance.get("fake")?.modes?.availableModes.map((mode) => mode.id)).toContain("plan")
  } finally {
    await instance.stop()
  }
})

test("a stopped manager refuses mode switches", async () => {
  const dir = await cwd()
  const { instance } = manager({ defaultCwd: dir, agentArgs: ["--modes"] })
  await instance.initialize()
  await instance.stop()
  await expect(instance.setSessionMode("fake", "chat", "plan")).rejects.toThrow("stopped")
})

test("rejects setSessionMode when the agent has not reported any session modes", async () => {
  const dir = await cwd()
  const { instance } = manager({ defaultCwd: dir })
  try {
    await instance.initialize()
    await expect(instance.setSessionMode("fake", "chat", "plan")).rejects.toThrow("has not reported any session modes yet")
  } finally {
    await instance.stop()
  }
})

test("applies a mode switch requested while the ACP session is still opening before the first prompt", async () => {
  const dir = await cwd()
  const rpcLog = join(dir, "rpc.jsonl")
  const { instance } = manager({
    defaultCwd: dir,
    agentArgs: ["--modes", "--delay-new-session", "120", "--rpc-log", rpcLog],
  })
  try {
    await instance.initialize()
    const turnPromise = instance.run({ server: "fake", prompt: "first", key: "chat", sessionKey: "chat" })
    await wait(30)
    const modePromise = instance.setSessionMode("fake", "chat", "plan")
    const [turn, modes] = await Promise.all([turnPromise, modePromise])
    expect(turn.text).toBe("got:first")
    expect(modes?.currentModeId).toBe("plan")
    expect(instance.sessionModes("fake", "chat")?.currentModeId).toBe("plan")

    const methods = (await rpcRequests(rpcLog)).map((request) => request.method)
    const setModeIdx = methods.indexOf("session/set_mode")
    const promptIdx = methods.indexOf("session/prompt")
    expect(setModeIdx).toBeGreaterThan(-1)
    expect(setModeIdx).toBeLessThan(promptIdx)
  } finally {
    await instance.stop()
  }
})

test("records an explicit selection of the already-active mode without a redundant RPC", async () => {
  const dir = await cwd()
  const rpcLog = join(dir, "rpc.jsonl")
  const { instance } = manager({ defaultCwd: dir, maxSessions: 1, agentArgs: ["--modes", "--rpc-log", rpcLog] })
  try {
    await instance.initialize()
    await instance.run({ server: "fake", prompt: "switch mode to plan", key: "chat", sessionKey: "chat" })
    expect(instance.sessionModes("fake", "chat")?.currentModeId).toBe("plan")

    const setModes = () => rpcRequests(rpcLog).then((requests) => requests.filter((request) => request.method === "session/set_mode"))
    await instance.setSessionMode("fake", "chat", "plan")
    expect(await setModes()).toEqual([])

    // Evicting and opening a new session carries the explicit preference forward.
    await instance.run({ server: "fake", prompt: "evict", key: "other", sessionKey: "other" })
    await instance.run({ server: "fake", prompt: "still plan", key: "chat", sessionKey: "chat" })
    expect((await setModes()).map((request) => request.params?.modeId)).toEqual(["plan"])
    expect(instance.sessionModes("fake", "chat")?.currentModeId).toBe("plan")
  } finally {
    await instance.stop()
  }
})

test("reports a conversation's ACP state and announces its changes", async () => {
  const dir = await cwd()
  const changes: string[] = []
  const { instance } = manager({
    defaultCwd: dir,
    agentArgs: ["--modes"],
    onSessionState: (server, key) => changes.push(`${server}/${key}`),
  })
  try {
    await instance.initialize()
    expect(instance.sessionState("fake", "chat")).toMatchObject({ connected: false, busy: false, context: null })
    await instance.run({ server: "fake", prompt: "hello", key: "chat", sessionKey: "chat" })
    expect(instance.sessionState("fake", "chat")).toEqual({
      connected: true,
      busy: false,
      modes: expect.objectContaining({ currentModeId: "default" }),
      context: { used: 12, size: 200 },
    })
    // Turn start, the usage update and turn end.
    expect(changes.length).toBeGreaterThanOrEqual(3)
    expect(new Set(changes)).toEqual(new Set(["fake/chat"]))
    changes.length = 0
    await instance.setSessionMode("fake", "chat", "plan")
    expect(changes).toEqual(["fake/chat"])
  } finally {
    await instance.stop()
  }
})

test("announces the opened, idle session when a turn is cancelled after a queued mode switch", async () => {
  const dir = await cwd()
  const snapshots: Array<{ connected: boolean; busy: boolean }> = []
  let instance!: AcpServerManager
  instance = manager({
    defaultCwd: dir,
    agentArgs: ["--modes", "--delay-new-session", "120"],
    onSessionState: (server, key) => {
      const state = instance.sessionState(server, key)
      snapshots.push({ connected: state.connected, busy: state.busy })
    },
  }).instance
  try {
    await instance.initialize()
    const controller = new AbortController()
    const turn = instance.run({ server: "fake", prompt: "first", key: "chat", sessionKey: "chat", signal: controller.signal })
    await wait(30)
    await instance.setSessionMode("fake", "chat", "plan")
    controller.abort()
    expect((await turn).stopReason).toBe("cancelled")
    expect(snapshots.some((item) => item.busy)).toBe(true)
    expect(snapshots.at(-1)).toEqual({ connected: true, busy: false })
  } finally {
    await instance.stop()
  }
})

test("a compaction updates the reported context occupancy", async () => {
  const dir = await cwd()
  const changes: Array<number | undefined> = []
  let instance!: AcpServerManager
  instance = manager({
    defaultCwd: dir,
    onSessionState: (server, key) => changes.push(instance.sessionState(server, key).context?.used),
  }).instance
  try {
    await instance.initialize()
    await instance.run({ server: "fake", prompt: "first", key: "chat", sessionKey: "chat" })
    expect(instance.sessionState("fake", "chat").context).toEqual({ used: 12, size: 200 })
    changes.length = 0
    await instance.compact({ server: "fake", key: "chat" })
    expect(instance.sessionState("fake", "chat").context).toEqual({ used: 3, size: 200 })
    expect(changes).toContain(3)
  } finally {
    await instance.stop()
  }
})

test("a fresh ACP session does not report the previous session's context", async () => {
  const dir = await cwd()
  const started: Array<{ used: number | undefined }> = []
  let instance!: AcpServerManager
  instance = manager({
    defaultCwd: dir,
    maxSessions: 1,
    onSessionState: (server, key) => {
      const state = instance.sessionState(server, key)
      if (key === "chat" && state.connected && state.busy) started.push({ used: state.context?.used })
    },
  }).instance
  try {
    await instance.initialize()
    await instance.run({ server: "fake", prompt: "first", key: "chat", sessionKey: "chat" })
    await instance.run({ server: "fake", prompt: "evict", key: "other", sessionKey: "other" })
    started.length = 0
    await instance.run({ server: "fake", prompt: "again", key: "chat", sessionKey: "chat" })
    expect(started[0]).toEqual({ used: undefined })
  } finally {
    await instance.stop()
  }
})

test("announces disconnection on pool eviction and idle state after a background continuation finishes", async () => {
  const dir = await cwd()
  const snapshots: Array<{ key: string; connected: boolean; busy: boolean }> = []
  const woken: Array<{ token: string; text: string }> = []
  let instance!: AcpServerManager
  instance = manager({
    defaultCwd: dir,
    maxSessions: 1,
    unsolicitedTiming: { awaitingResponseMs: 300, postUsageMs: 30, messageIdleMs: 120 },
    onUnsolicited: (turn) => woken.push(turn),
    onSessionState: (server, key) => {
      const state = instance.sessionState(server, key)
      snapshots.push({ key, connected: state.connected, busy: state.busy })
    },
  }).instance
  try {
    await instance.initialize()
    await instance.run({ server: "fake", key: "ses_bg", sessionKey: "ses_bg", prompt: "background-shell" })
    expect(await until(() => woken.length === 1)).toBe(true)

    snapshots.length = 0
    await instance.run({
      server: "fake",
      key: "ses_bg",
      sessionKey: "ses_bg",
      prompt: { fresh: woken[0]!.text, reused: woken[0]!.text },
      continuation: woken[0]!.token,
    })
    const bgEvents = snapshots.filter((item) => item.key === "ses_bg")
    expect(bgEvents.some((item) => item.busy)).toBe(true)
    expect(bgEvents.at(-1)).toEqual({ key: "ses_bg", connected: true, busy: false })

    // Evicting ses_bg publishes connected: false for ses_bg.
    snapshots.length = 0
    await instance.run({ server: "fake", key: "other", sessionKey: "other", prompt: "evict" })
    expect(snapshots.filter((item) => item.key === "ses_bg").at(-1)).toEqual({
      key: "ses_bg",
      connected: false,
      busy: false,
    })
  } finally {
    await instance.stop()
  }
})
