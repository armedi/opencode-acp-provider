import { expect, test } from "bun:test"
import { automationTools, parseDelay, triggerOf } from "../src/automation-tools.ts"

test("parseDelay accepts common duration spellings", () => {
  expect(parseDelay("90 seconds")).toBe(90_000)
  expect(parseDelay("10 minutes")).toBe(600_000)
  expect(parseDelay("in 10 min")).toBe(600_000)
  expect(parseDelay("2h")).toBe(7_200_000)
  expect(parseDelay("1.5 hours")).toBe(5_400_000)
  expect(parseDelay("1 day")).toBe(86_400_000)
})

test("parseDelay rejects junk, delays under 10 seconds and absurdly long ones", () => {
  expect(() => parseDelay("soon")).toThrow("Invalid delay")
  expect(() => parseDelay("5 seconds")).toThrow("at least 10 seconds")
  expect(() => parseDelay("1000000000 days")).toThrow("at most 366 days")
})

test("sends a delay as the host's relative form, so the host starts the clock", () => {
  expect(triggerOf({ delay: "10 minutes" })).toEqual({ type: "at", at: "in 600000 millis" })
  expect(triggerOf({ delay: "1.5 hours", tz: "Asia/Taipei" })).toEqual({ type: "at", at: "in 5400000 millis" })
  expect(triggerOf({ at: "2026-12-20T18:30", tz: "Asia/Taipei" })).toEqual({ type: "at", at: "2026-12-20T18:30", tz: "Asia/Taipei" })
  expect(triggerOf({ every: "15 minutes" })).toEqual({ type: "every", every: "15 minutes" })
  expect(triggerOf({ cron: "0 9 * * 1-5", tz: "Asia/Taipei" })).toEqual({ type: "cron", cron: "0 9 * * 1-5", tz: "Asia/Taipei" })
  expect(() => triggerOf({})).toThrow("exactly one of delay, at, every, or cron")
  expect(() => triggerOf({ delay: "10 minutes", every: "1 hour" })).toThrow("exactly one")
})

function fakeContext(options: { automation?: boolean; wrapped?: boolean; deny?: string[] } = {}) {
  // The 2.6.3 plugin API returns the value itself; some hosts wrap it in `{ data }`.
  const reply = (value: unknown) => (options.wrapped ? { data: value } : value)
  const created: any[] = []
  const deleted: string[] = []
  const asked: string[] = []
  const automations = [{ id: "aut_mine" }]
  const ctx = {
    session: { get: async () => ({ id: "ses_caller" }) },
    permission: {
      assert: async (input: { sessionID: string; action: string }) => {
        asked.push(`${input.sessionID}:${input.action}`)
        if (options.deny?.includes(input.action)) throw new Error("denied")
      },
    },
    ...(options.automation === false
      ? {}
      : {
          experimental: {
            automation: {
              create: async (input: any) => {
                created.push(input)
                return reply({ id: "aut_new", ...input })
              },
              list: async (input: any) => reply(input?.sessionID === "ses_caller" ? automations : []),
              delete: async (input: any) => {
                deleted.push(input.automationID)
              },
            },
          },
        }),
  }
  return { ctx: ctx as never, created, deleted, asked }
}

const tool = (tools: ReturnType<typeof automationTools>, name: string) => tools.find((item) => item.name === name)!
const live = () => new AbortController().signal

test("offers no tools when the host has no automation API", () => {
  expect(automationTools(fakeContext({ automation: false }).ctx, "ses_caller")).toEqual([])
})

test("schedules a prompt back into the calling session after the permission check", async () => {
  const { ctx, created, asked } = fakeContext()
  const tools = automationTools(ctx, "ses_caller")
  expect(tools.map((item) => item.name)).toEqual(["automation_create", "automation_list", "automation_delete"])
  const result: any = await tool(tools, "automation_create").call({ delay: "2 minutes", prompt: "Check job.log" }, live())
  expect(result.id).toBe("aut_new")
  expect(asked).toEqual(["ses_caller:automation_create"])
  expect(created).toEqual([{
    name: "wake: Check job.log",
    trigger: { type: "at", at: "in 120000 millis" },
    action: { type: "prompt", prompt: "Check job.log", to: { session: "ses_caller" } },
    sessionID: "ses_caller",
  }])
  await expect(tool(tools, "automation_create").call({ delay: "2 minutes" }, live())).rejects.toThrow("requires a prompt")
})

test("a denied permission reaches neither create nor delete", async () => {
  const { ctx, created, deleted } = fakeContext({ deny: ["automation_create", "automation_list", "automation_delete"] })
  const tools = automationTools(ctx, "ses_caller")
  await expect(tool(tools, "automation_create").call({ delay: "2 minutes", prompt: "Check" }, live()))
    .rejects.toThrow("Permission denied: automation_create: denied")
  await expect(tool(tools, "automation_list").call({}, live())).rejects.toThrow("Permission denied: automation_list")
  await expect(tool(tools, "automation_delete").call({ automationID: "aut_mine" }, live()))
    .rejects.toThrow("Permission denied: automation_delete")
  expect(created).toEqual([])
  expect(deleted).toEqual([])
})

test("lists and deletes only the calling session's automations", async () => {
  const { ctx, deleted } = fakeContext()
  const tools = automationTools(ctx, "ses_caller")
  expect(await tool(tools, "automation_list").call({}, live())).toEqual([{ id: "aut_mine" }])
  await tool(tools, "automation_delete").call({ automationID: "aut_mine" }, live())
  expect(deleted).toEqual(["aut_mine"])
  await expect(tool(tools, "automation_delete").call({ automationID: "aut_other" }, live()))
    .rejects.toThrow("is not among the automations this session can manage")
  expect(deleted).toEqual(["aut_mine"])
})

test("accepts replies wrapped in data", async () => {
  const { ctx } = fakeContext({ wrapped: true })
  const tools = automationTools(ctx, "ses_caller")
  const created: any = await tool(tools, "automation_create").call({ delay: "1 minute", prompt: "Check" }, live())
  expect(created.id).toBe("aut_new")
  expect(await tool(tools, "automation_list").call({}, live())).toEqual([{ id: "aut_mine" }])
})

test("an interrupted turn creates or deletes nothing and raises no approval prompt", async () => {
  const { ctx, created, deleted, asked } = fakeContext()
  const tools = automationTools(ctx, "ses_caller")
  const aborted = new AbortController()
  aborted.abort()
  await expect(tool(tools, "automation_create").call({ delay: "1 minute", prompt: "Check" }, aborted.signal)).rejects.toThrow()
  await expect(tool(tools, "automation_delete").call({ automationID: "aut_mine" }, aborted.signal)).rejects.toThrow()
  expect(created).toEqual([])
  expect(deleted).toEqual([])
  expect(asked).toEqual([])
})

test("passes the turn's signal to the host, so a cancel after dispatch reaches the pending call", async () => {
  let seen: AbortSignal | undefined
  const ctx = {
    session: { get: async () => ({ id: "ses_caller" }) },
    permission: { assert: async () => {} },
    experimental: {
      automation: {
        create: (_input: unknown, options?: { signal?: AbortSignal }) =>
          new Promise((_resolve, reject) => {
            seen = options?.signal
            seen?.addEventListener("abort", () => reject(new Error("aborted by host")), { once: true })
          }),
        list: async () => [],
        delete: async () => {},
      },
    },
  }
  const controller = new AbortController()
  const pending = tool(automationTools(ctx as never, "ses_caller"), "automation_create")
    .call({ delay: "1 minute", prompt: "Check" }, controller.signal)
  await new Promise((resolve) => setTimeout(resolve, 0))
  expect(seen).toBe(controller.signal)
  controller.abort()
  await expect(pending).rejects.toThrow("aborted by host")
})

test("cancelling while approval is pending settles the call at once and reaches no host call", async () => {
  const created: unknown[] = []
  const ctx = {
    permission: { assert: () => new Promise(() => {}) },
    experimental: {
      automation: {
        create: async (input: unknown) => created.push(input),
        list: async () => [],
        delete: async () => {},
      },
    },
  }
  const controller = new AbortController()
  const pending = tool(automationTools(ctx as never, "ses_caller"), "automation_create")
    .call({ delay: "1 minute", prompt: "Check" }, controller.signal)
  await new Promise((resolve) => setTimeout(resolve, 0))
  controller.abort()
  await expect(pending).rejects.toThrow()
  expect(created).toEqual([])
})

test("a cancel after approval and the call raises no stray rejection", async () => {
  const stray: unknown[] = []
  const onRejection = (reason: unknown) => stray.push(reason)
  process.on("unhandledRejection", onRejection)
  try {
    const { ctx } = fakeContext()
    const controller = new AbortController()
    await tool(automationTools(ctx, "ses_caller"), "automation_create").call({ delay: "1 minute", prompt: "Check" }, controller.signal)
    controller.abort()
    await new Promise((resolve) => setTimeout(resolve, 10))
    expect(stray).toEqual([])
  } finally {
    process.off("unhandledRejection", onRejection)
  }
})

test("a cancel that wins over a pending approval stays quiet when the abandoned approval later fails", async () => {
  const stray: unknown[] = []
  const onRejection = (reason: unknown) => stray.push(reason)
  process.on("unhandledRejection", onRejection)
  let reject!: (error: Error) => void
  const created: unknown[] = []
  const ctx = {
    permission: { assert: () => new Promise<void>((_resolve, fail) => (reject = fail)) },
    experimental: {
      automation: {
        create: async (input: unknown) => created.push(input),
        list: async () => [],
        delete: async () => {},
      },
    },
  }
  try {
    const controller = new AbortController()
    const pending = tool(automationTools(ctx as never, "ses_caller"), "automation_create")
      .call({ delay: "1 minute", prompt: "Check" }, controller.signal)
    await new Promise((resolve) => setTimeout(resolve, 0))
    controller.abort()
    await expect(pending).rejects.toThrow()
    reject(new Error("denied after cancel"))
    await new Promise((resolve) => setTimeout(resolve, 10))
    expect(stray).toEqual([])
    expect(created).toEqual([])
  } finally {
    process.off("unhandledRejection", onRejection)
  }
})
