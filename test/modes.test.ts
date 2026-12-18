import { expect, test } from "bun:test"
import { findMode, runModeCommand } from "../src/modes.ts"
import type { AcpServerManager } from "../src/server-manager.ts"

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

test("does nothing when the typed mode is already current", async () => {
  const { manager, switched } = fakeManager()
  await runModeCommand({ ctx: {} as never, manager, server: "claude", sessionID: "ses_1", text: "default" })
  expect(switched).toEqual([])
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
