import { expect, test } from "bun:test"
import { createConversationStore } from "../src/conversation-store.ts"

async function withStore(
  handler: (url: URL) => Response,
  check: (store: ReturnType<typeof createConversationStore>) => Promise<void>,
) {
  const server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: (request) => handler(new URL(request.url)) })
  try {
    const service = { url: `http://127.0.0.1:${server.port}`, password: "secret" }
    await check(createConversationStore({ localService: async () => service, directory: "/work" }))
  } finally {
    await server.stop(true)
  }
}

test("tells a deleted message from a failed lookup", async () => {
  const answers: Record<string, Response> = {
    kept: Response.json({ data: {} }),
    gone: Response.json({ _tag: "MessageNotFoundError" }, { status: 404 }),
    session: Response.json({ _tag: "SessionNotFoundError" }, { status: 404 }),
    broken: new Response("no", { status: 500 }),
  }
  await withStore((url) => answers[url.pathname.split("/").at(-1)!]!, async (store) => {
    expect(await store.exists("ses_1", "kept")).toBe(true)
    expect(await store.exists("ses_1", "gone")).toBe(false)
    expect(await store.exists("ses_1", "session")).toBeUndefined()
    expect(await store.exists("ses_1", "broken")).toBeUndefined()
  })
  const offline = createConversationStore({ localService: async () => undefined, directory: "/work" })
  expect(await offline.exists("ses_1", "kept")).toBeUndefined()
})

test("finds whether a message still has its reply", async () => {
  // Newest first, as the host lists them.
  const data = [
    { id: "a3", type: "assistant" }, { id: "u3", type: "user" }, { id: "u2", type: "user" },
    { id: "a1", type: "assistant" }, { id: "s1", type: "shell" }, { id: "u1", type: "user" },
  ]
  await withStore(() => Response.json({ data }), async (store) => {
    expect(await store.replied("ses_1", "u1")).toBe(true)
    expect(await store.replied("ses_1", "u2")).toBe(false)
    expect(await store.replied("ses_1", "older")).toBeUndefined()
  })
})
