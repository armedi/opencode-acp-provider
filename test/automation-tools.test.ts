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

test("parseDelay rejects junk and delays under 10 seconds", () => {
  expect(() => parseDelay("soon")).toThrow("Invalid delay")
  expect(() => parseDelay("5 seconds")).toThrow("at least 10 seconds")
})

test("builds exactly one trigger, turning a delay into an absolute time", () => {
  const now = Date.parse("2026-12-20T10:00:00Z")
  expect(triggerOf({ delay: "10 minutes" }, now)).toEqual({ type: "at", at: "2026-12-20T10:10:00.000Z" })
  expect(triggerOf({ at: "2026-12-20T18:30", tz: "Asia/Taipei" })).toEqual({ type: "at", at: "2026-12-20T18:30", tz: "Asia/Taipei" })
  expect(triggerOf({ every: "15 minutes" })).toEqual({ type: "every", every: "15 minutes" })
  expect(triggerOf({ cron: "0 9 * * 1-5", tz: "Asia/Taipei" })).toEqual({ type: "cron", cron: "0 9 * * 1-5", tz: "Asia/Taipei" })
  expect(() => triggerOf({})).toThrow("exactly one of delay, at, every, or cron")
  expect(() => triggerOf({ delay: "10 minutes", every: "1 hour" })).toThrow("exactly one")
})

function fakeContext(options: { automation?: boolean; wrapped?: boolean } = {}) {
  // The 2.6.3 plugin API returns the value itself; some hosts wrap it in `{ data }`.
  const reply = (value: unknown) => (options.wrapped ? { data: value } : value)
  const created: any[] = []
  const deleted: string[] = []
  const automations = [{ id: "aut_mine" }]
  const ctx = {
    session: { get: async () => ({ id: "ses_caller", location: { directory: "/work/repo" } }) },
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
  return { ctx: ctx as never, created, deleted }
}

const tool = (tools: ReturnType<typeof automationTools>, name: string) => tools.find((item) => item.name === name)!

test("offers no tools when the host has no automation API", () => {
  expect(automationTools(fakeContext({ automation: false }).ctx, "ses_caller")).toEqual([])
})

test("schedules a prompt back into the calling session", async () => {
  const { ctx, created } = fakeContext()
  const tools = automationTools(ctx, "ses_caller")
  expect(tools.map((item) => item.name)).toEqual(["automation_create", "automation_list", "automation_delete"])
  const result: any = await tool(tools, "automation_create").call({ delay: "2 minutes", prompt: "Check job.log" }, new AbortController().signal)
  expect(result.id).toBe("aut_new")
  expect(created).toHaveLength(1)
  expect(created[0]).toMatchObject({
    name: "wake: Check job.log",
    trigger: { type: "at" },
    action: { type: "prompt", prompt: "Check job.log", to: { session: "ses_caller" } },
    sessionID: "ses_caller",
    directory: "/work/repo",
  })
  await expect(tool(tools, "automation_create").call({ delay: "2 minutes" }, new AbortController().signal)).rejects.toThrow("requires a prompt")
})

test("lists and deletes only the calling session's automations", async () => {
  const { ctx, deleted } = fakeContext()
  const tools = automationTools(ctx, "ses_caller")
  expect(await tool(tools, "automation_list").call({}, new AbortController().signal)).toEqual([{ id: "aut_mine" }])
  await tool(tools, "automation_delete").call({ automationID: "aut_mine" }, new AbortController().signal)
  expect(deleted).toEqual(["aut_mine"])
  await expect(tool(tools, "automation_delete").call({ automationID: "aut_other" }, new AbortController().signal))
    .rejects.toThrow("was not created by this session")
  expect(deleted).toEqual(["aut_mine"])
})

test("accepts replies wrapped in data", async () => {
  const { ctx } = fakeContext({ wrapped: true })
  const tools = automationTools(ctx, "ses_caller")
  const created: any = await tool(tools, "automation_create").call({ delay: "1 minute", prompt: "Check" }, new AbortController().signal)
  expect(created.id).toBe("aut_new")
  expect(await tool(tools, "automation_list").call({}, new AbortController().signal)).toEqual([{ id: "aut_mine" }])
})

test("an interrupted turn creates or deletes nothing", async () => {
  const { ctx, created, deleted } = fakeContext()
  const tools = automationTools(ctx, "ses_caller")
  const aborted = new AbortController()
  aborted.abort()
  await expect(tool(tools, "automation_create").call({ delay: "1 minute", prompt: "Check" }, aborted.signal)).rejects.toThrow()
  await expect(tool(tools, "automation_delete").call({ automationID: "aut_mine" }, aborted.signal)).rejects.toThrow()
  expect(created).toEqual([])
  expect(deleted).toEqual([])
})

test("passes the turn's signal to the host, so a cancel after dispatch reaches the pending call", async () => {
  let seen: AbortSignal | undefined
  const ctx = {
    session: { get: async () => ({ id: "ses_caller" }) },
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
