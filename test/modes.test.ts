import { expect, test } from "bun:test"
import { createServer } from "node:http"
import { findMode, runModeCommand } from "../src/modes.ts"
import type { AcpServerManager } from "../src/server-manager.ts"
import { listenLocal, readBody } from "../src/util.ts"

const modes = {
  currentModeId: "default",
  availableModes: [
    { id: "default", name: "Default" },
    { id: "acceptEdits", name: "Accept Edits" },
    { id: "plan", name: "Plan Mode" },
  ],
}

test("finds a mode by id or name, ignoring case", () => {
  expect(findMode(modes, "PLAN")?.id).toBe("plan")
  expect(findMode(modes, "accept edits")?.id).toBe("acceptEdits")
  expect(findMode(modes, " acceptedits ")?.id).toBe("acceptEdits")
  expect(findMode(modes, "yolo")).toBeUndefined()
})

function fakeManager(current: typeof modes | null = modes) {
  const switched: string[] = []
  const manager = {
    get: (server: string) => (server === "claude" ? { config: { id: "claude", name: "Claude Code" } } : undefined),
    sessionModes: () => current ?? undefined,
    loadSessionModes: async () => current ?? undefined,
    setSessionMode: async (_server: string, _key: string, modeId: string) => {
      switched.push(modeId)
    },
  } as unknown as AcpServerManager
  return { manager, switched }
}

test("switches to a typed mode", async () => {
  const { manager, switched } = fakeManager()
  await runModeCommand({ ctx: {} as never, manager, server: "claude", sessionID: "ses_1", text: "accept edits" })
  expect(switched).toEqual(["acceptEdits"])
})

test("still records the preference when the typed mode is already current", async () => {
  const { manager, switched } = fakeManager()
  await runModeCommand({ ctx: {} as never, manager, server: "claude", sessionID: "ses_1", text: "default" })
  expect(switched).toEqual(["default"])
})

test("rejects an unknown mode and lists the available ones", async () => {
  const { manager } = fakeManager()
  await expect(runModeCommand({ ctx: {} as never, manager, server: "claude", sessionID: "ses_1", text: "yolo" }))
    .rejects.toThrow('Claude Code has no mode "yolo". Available: default, acceptEdits, plan')
})

test("explains when the agent has not reported modes", async () => {
  const { manager } = fakeManager(null)
  await expect(runModeCommand({ ctx: {} as never, manager, server: "claude", sessionID: "ses_1", text: "plan" }))
    .rejects.toThrow("has not reported any session modes yet")
})

test("asks with a form when no mode is typed, and switches to the answer", async () => {
  const { manager, switched } = fakeManager()
  let created: any
  let emit: ((event: unknown) => void) | undefined
  const ctx = {
    session: {
      form: {
        create: async (input: unknown) => {
          created = input
          queueMicrotask(() => emit?.({ type: "form.replied", data: { id: created.id, answer: { mode: "plan" } } }))
        },
      },
    },
    event: {
      subscribe: () => ({
        async *[Symbol.asyncIterator]() {
          const queue: unknown[] = []
          let wake: (() => void) | undefined
          emit = (event) => {
            queue.push(event)
            wake?.()
          }
          for (;;) {
            if (queue.length) yield queue.shift()
            else await new Promise<void>((resolve) => (wake = resolve))
          }
        },
      }),
    },
  }
  await runModeCommand({ ctx: ctx as never, manager, server: "claude", sessionID: "ses_1", text: "" })
  expect(created.fields[0].options.map((option: { value: string }) => option.value)).toEqual(["default", "acceptEdits", "plan"])
  expect(created.fields[0].description).toBe("Current: Default")
  expect(switched).toEqual(["plan"])
})

test("cancels a pending native form when the picker times out", async () => {
  const { manager, switched } = fakeManager()
  const cancelled: unknown[] = []
  let createdID = ""
  const ctx = {
    session: {
      form: {
        create: async (input: { id: string }) => {
          createdID = input.id
        },
        cancel: async (input: unknown) => {
          cancelled.push(input)
        },
      },
    },
    event: {
      subscribe: () => ({
        async *[Symbol.asyncIterator]() {
          await new Promise<void>(() => {})
        },
      }),
    },
  }
  await runModeCommand({ ctx: ctx as never, manager, server: "claude", sessionID: "ses_1", text: "", timeoutMs: 25 })
  expect(switched).toEqual([])
  expect(cancelled).toEqual([{ sessionID: "ses_1", formID: createdID, message: "Mode selection timed out." }])
})

test("uses the local HTTP form API when ctx.session.form is unavailable", async () => {
  const { manager, switched } = fakeManager()
  let createdBody: any
  let polls = 0
  const server = createServer(async (req, res) => {
    if (req.method === "POST" && req.url === "/api/session/ses_1/form") {
      createdBody = JSON.parse(await readBody(req, 64 * 1024))
      res.writeHead(200, { "content-type": "application/json" })
      res.end(JSON.stringify({ data: { id: "frm_http_1" } }))
      return
    }
    if (req.method === "GET" && req.url === "/api/session/ses_1/form/frm_http_1") {
      polls += 1
      const state = polls >= 2 ? { status: "answered", answer: { mode: "acceptEdits" } } : { status: "pending" }
      res.writeHead(200, { "content-type": "application/json" })
      res.end(JSON.stringify({ data: { id: "frm_http_1", state } }))
      return
    }
    res.writeHead(404).end()
  })
  const port = await listenLocal(server)
  try {
    const ctx = { session: {}, location: { directory: "/tmp/proj" } }
    await runModeCommand({
      ctx: ctx as never,
      manager,
      server: "claude",
      sessionID: "ses_1",
      text: "",
      localService: { url: `http://127.0.0.1:${port}`, password: "secret" },
      pollMs: 10,
    })
    expect(createdBody.fields[0].options.map((option: { value: string }) => option.value)).toEqual([
      "default",
      "acceptEdits",
      "plan",
    ])
    expect(switched).toEqual(["acceptEdits"])
  } finally {
    server.close()
  }
})

test("cancels the local HTTP form on timeout", async () => {
  const { manager, switched } = fakeManager()
  let deleted = false
  const server = createServer((req, res) => {
    if (req.method === "POST" && req.url === "/api/session/ses_1/form") {
      res.writeHead(200, { "content-type": "application/json" })
      res.end(JSON.stringify({ data: { id: "frm_http_2" } }))
      return
    }
    if (req.method === "GET" && req.url === "/api/session/ses_1/form/frm_http_2") {
      res.writeHead(200, { "content-type": "application/json" })
      res.end(JSON.stringify({ data: { id: "frm_http_2", state: { status: "pending" } } }))
      return
    }
    if (req.method === "DELETE" && req.url === "/api/session/ses_1/form/frm_http_2") {
      deleted = true
      res.writeHead(200).end()
      return
    }
    res.writeHead(404).end()
  })
  const port = await listenLocal(server)
  try {
    const ctx = { session: {}, location: { directory: "/tmp/proj" } }
    await runModeCommand({
      ctx: ctx as never,
      manager,
      server: "claude",
      sessionID: "ses_1",
      text: "",
      localService: { url: `http://127.0.0.1:${port}`, password: "secret" },
      timeoutMs: 30,
      pollMs: 10,
    })
    expect(switched).toEqual([])
    expect(deleted).toBe(true)
  } finally {
    server.close()
  }
})

test("reports available mode IDs when neither native nor HTTP forms are available", async () => {
  const { manager, switched } = fakeManager()
  await expect(
    runModeCommand({ ctx: { session: {} } as never, manager, server: "claude", sessionID: "ses_1", text: "" }),
  ).rejects.toThrow("Current Claude Code mode: default. Pass a mode to switch (e.g. /claude:mode default). Available: default, acceptEdits, plan")
  expect(switched).toEqual([])
})
