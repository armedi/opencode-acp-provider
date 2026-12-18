import { expect, test } from "bun:test"
import { Schema } from "effect"
import { answerElicitation, QuestionDeniedError } from "../src/elicitation.ts"
import { askQuestions, createMcpServer, bridgeCommand, parseModelRef } from "../src/mcp-server.ts"

function context(overrides: Record<string, any> = {}) {
  return {
    tool: { list: async () => [] },
    agent: { list: async () => ({ data: [] }) },
    session: {
      get: async ({ sessionID }: { sessionID: string }) => ({ id: sessionID, agent: "build" }),
      list: async () => ({ data: [] }),
      context: async ({ sessionID }: { sessionID: string }) => [
        { role: "user", content: `context:${sessionID}` },
      ],
      wait: async () => {},
      prompt: async () => ({}),
      interrupt: async () => ({}),
    },
    permission: {
      assert: async (input: any) => {
        if (input.metadata?.operation === "list") return
        if (input.resources?.[0] === input.sessionID) return
        throw new Error("denied by test")
      },
    },
    location: { directory: "/tmp/project", project: { id: "prj_default" } },
    worktree: {
      create: async () => ({ directory: "/tmp/wt" }),
      remove: async () => {},
    },
    ...overrides,
  } as any
}

async function start(ctx = context()) {
  const server = await createMcpServer({ ctx, transport: "http", log: () => {} })
  const lease = await (await server.prepare("ses_caller")).open()
  const http = lease.servers[0]
  if (http.type !== "http") throw new Error("expected an HTTP MCP server")
  const token = http.headers.find((header) => header.name === "Authorization")?.value ?? ""
  return { server, lease, token }
}

async function rpc(url: string, token: string, payload: unknown, authorized = true) {
  const response = await fetch(url, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      ...(authorized ? { authorization: token } : {}),
    },
    body: JSON.stringify(payload),
  })
  const text = await response.text()
  return { status: response.status, body: text ? (JSON.parse(text) as any) : undefined }
}

test("requires the per-session bearer token", async () => {
  const { server, lease } = await start()
  try {
    const response = await rpc(server.url, "", { jsonrpc: "2.0", id: 1, method: "ping" }, false)
    expect(response.status).toBe(401)
  } finally {
    lease.release()
    await server.close()
  }
})

test("negotiates the protocol version it implements", async () => {
  const { server, lease, token } = await start()
  try {
    const response = await rpc(server.url, token, {
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: { protocolVersion: "1999-01-01" },
    })
    expect(response.body.result.protocolVersion).toBe("2025-06-18")
  } finally {
    lease.release()
    await server.close()
  }
})

test("returns explicit tool guidance on initialize", async () => {
  const ctx = context({
    tool: {
      list: async () => [
        { name: "subagent", execute: async () => ({}) },
        { name: "question", execute: async () => ({}) },
        { name: "models", execute: async () => ({}) },
      ],
    },
  })
  const { server, lease, token } = await start(ctx)
  try {
    const response = await rpc(server.url, token, {
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: { protocolVersion: "2025-06-18" },
    })
    const instructions = response.body.result.instructions
    expect(instructions).toContain("Available tools: `question`, `subagent`, `subagent_list`, `models`")
    expect(instructions).toContain("Use `subagent_list`")
    expect(instructions).toContain("`mcp__opencode__question`")
    expect(instructions).toContain("`opencode.question`")
    expect(instructions).toContain("`mcp.opencode.question`")
  } finally {
    lease.release()
    await server.close()
  }
})

test("advertises native descriptions unchanged and discovers visible subagents on demand", async () => {
  const nativeTools = [
    {
      name: "models",
      description: "Find models.\n\nUse an exact model ID.",
      input: { type: "object", properties: { query: { type: "string", description: "Native model search text" } } },
    },
    { name: "subagent", description: "Delegate to a subagent." },
    {
      name: "question",
      description: "Ask the user a question.",
      input: Schema.Struct({
        questions: Schema.Array(Schema.Struct({
          header: Schema.String.annotate({ description: "Native short title" }),
        })),
      }),
    },
    { name: "todowrite", description: "Update the todo list." },
  ]
  const ctx = context({
    tool: { list: async () => nativeTools.map((tool) => ({ ...tool, execute: async () => ({}) })) },
    agent: {
      list: async () => ({
        data: [
          { id: "reviewer", mode: "subagent", description: "Reviews changes" },
          { id: "internal", mode: "subagent", hidden: true },
          { id: "build", mode: "primary" },
          { id: "general", mode: "all", description: "Handles general tasks" },
        ],
      }),
    },
  })
  const { server, lease, token } = await start(ctx)
  try {
    const catalog = await rpc(server.url, token, { jsonrpc: "2.0", id: 1, method: "tools/list" })
    const tools = catalog.body.result.tools
    for (const { name, description } of nativeTools) {
      expect(tools.find((tool: any) => tool.name === name)?.description).toBe(description)
    }
    const modelFields = tools.find((tool: any) => tool.name === "models").inputSchema.properties
    expect(modelFields.query.description).toBe("Native model search text")
    expect(modelFields.limit.description).toBe("Maximum number of models to return. Defaults to 20.")
    const questions = tools.find((tool: any) => tool.name === "question").inputSchema.properties.questions
    expect(questions.items.properties.header.description).toBe("Native short title")
    expect(questions.minItems).toBe(1)
    expect(tools.some((tool: any) => tool.name === "subagent_list")).toBe(true)

    const listing = await rpc(server.url, token, {
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: { name: "subagent_list", arguments: {} },
    })
    const { agents, next } = listing.body.result.structuredContent
    expect(agents).toEqual([
      { id: "general", description: "Handles general tasks" },
      { id: "reviewer", description: "Reviews changes" },
    ])
    expect(next).toContain("Delegate with `subagent`")
    expect(next).toContain("search the `opencode` MCP namespace for `subagent`")
  } finally {
    lease.release()
    await server.close()
  }
})

test("requires at least one question in the advertised question schema", async () => {
  const ctx = context({
    tool: {
      list: async () => [{ name: "question", execute: async () => ({}) }],
    },
  })
  const { server, lease, token } = await start(ctx)
  try {
    const response = await rpc(server.url, token, {
      jsonrpc: "2.0",
      id: 2,
      method: "tools/list",
    })
    const question = response.body.result.tools.find((tool: any) => tool.name === "question")
    expect(question.inputSchema.properties.questions.minItems).toBe(1)
  } finally {
    lease.release()
    await server.close()
  }
})

test("scopes session reads to the calling session", async () => {
  const { server, lease, token } = await start()
  try {
    const own = await rpc(server.url, token, {
      jsonrpc: "2.0",
      id: 3,
      method: "tools/call",
      params: { name: "session_context", arguments: { sessionID: "ses_caller" } },
    })
    expect(own.body.result.isError).toBeUndefined()
    expect(JSON.stringify(own.body.result)).toContain("context:ses_caller")

    const other = await rpc(server.url, token, {
      jsonrpc: "2.0",
      id: 4,
      method: "tools/call",
      params: { name: "session_context", arguments: { sessionID: "ses_other" } },
    })
    expect(other.body.result.isError).toBe(true)
    expect(JSON.stringify(other.body.result)).toContain("Permission denied")
  } finally {
    lease.release()
    await server.close()
  }
})

test("detects Backstop policy and only exposes the tool on eligible ACP leases", async () => {
  let active: boolean | undefined
  const server = await createMcpServer({
    transport: "http",
    ctx: context({
      rpc: () => ({
        async acpSession() {
          if (active === undefined) throw new Error("Backstop RPC not registered")
          return { active, skill: "Check the review criteria." }
        },
      }),
      tool: {
        list: async () => [{
          id: "backstop_check",
          description: "Check the current task.",
          input: { type: "object", properties: { phase: { type: "string" } }, required: ["phase"] },
          execute: async ({ phase }: { phase: string }, context: { sessionID: string }) => ({
            content: JSON.stringify({ phase, sessionID: context.sessionID, action: "review" }),
          }),
        }],
      },
    }),
  })
  const defaultCatalog = await server.prepare("ses_caller")
  const inactive = await defaultCatalog.open()
  active = true
  const activeCatalog = await server.prepare("ses_caller")
  const lease = await activeCatalog.open()
  const tokenFor = (lease: typeof inactive) => {
    const transport = lease.servers[0]
    if (transport.type !== "http") throw new Error("expected an HTTP lease")
    return transport.headers[0].value
  }
  const list = (lease: typeof inactive) => rpc(server.url, tokenFor(lease), { jsonrpc: "2.0", id: 1, method: "tools/list" })
  const call = (lease: typeof inactive) => rpc(server.url, tokenFor(lease), {
    jsonrpc: "2.0", id: 2, method: "tools/call",
    params: { name: "backstop_check", arguments: { phase: "pre-done" } },
  })
  try {
    expect(defaultCatalog.instructions).toBeUndefined()
    expect(activeCatalog.instructions).toContain("Check the review criteria.")
    expect((await list(inactive)).body.result.tools.some((tool: any) => tool.name === "backstop_check")).toBe(false)
    expect((await call(inactive)).body.error.code).toBe(-32602)
    expect((await list(lease)).body.result.tools.find((tool: any) => tool.name === "backstop_check").inputSchema.required).toEqual(["phase"])
    const result = (await call(lease)).body.result
    expect(JSON.parse(result.content[0].text)).toEqual({ phase: "pre-done", sessionID: "ses_caller", action: "review" })
    active = false
    expect((await call(lease)).body.error.code).toBe(-32602)
  } finally {
    await server.close()
  }
})

test("creates an independent session in the caller's directory and sends its first message", async () => {
  const base = context()
  let created: any
  let prompted: any
  const ctx = context({
    session: {
      ...base.session,
      get: async ({ sessionID }: { sessionID: string }) => ({
        id: sessionID,
        agent: "build",
        location: { directory: "/tmp/caller" },
      }),
      create: async (input: any) => {
        created = input
        return { id: "ses_new", location: input.location }
      },
      prompt: async (input: any) => {
        prompted = input
        return {}
      },
    },
    permission: {
      assert: async (input: any) => {
        if (input.metadata?.operation === "create" && input.resources?.[0] === "*") return
        throw new Error("denied by test")
      },
    },
  })
  const { server, lease, token } = await start(ctx)
  try {
    const response = await rpc(server.url, token, {
      jsonrpc: "2.0",
      id: 5,
      method: "tools/call",
      params: {
        name: "session_create",
        arguments: { title: "Docs pass", model: "openrouter/anthropic/claude#high", prompt: "Update the docs" },
      },
    })
    expect(response.body.result.isError).toBeUndefined()
    expect(response.body.result.structuredContent).toMatchObject({ sessionID: "ses_new", prompted: true })
    expect(created).toEqual({
      title: "Docs pass",
      model: { providerID: "openrouter", id: "anthropic/claude", variant: "high" },
      location: { directory: "/tmp/caller" },
    })
    expect(prompted).toEqual({ sessionID: "ses_new", text: "Update the docs" })
  } finally {
    lease.release()
    await server.close()
  }
})

test("refuses to start a subagent as a top-level session and points to subagent", async () => {
  let created = false
  const base = context()
  const ctx = context({
    agent: {
      list: async () => ({
        data: [
          { id: "oracle", mode: "subagent" },
          { id: "general", mode: "all" },
        ],
      }),
    },
    session: { ...base.session, create: async () => ((created = true), { id: "ses_new" }) },
    permission: { assert: async () => {} },
  })
  const { server, lease, token } = await start(ctx)
  const create = (agent: string) =>
    rpc(server.url, token, {
      jsonrpc: "2.0",
      id: 6,
      method: "tools/call",
      params: { name: "session_create", arguments: { agent, model: "claude-agent/opus#high", prompt: "Plan this" } },
    })
  try {
    const rejected = (await create("oracle")).body.result
    expect(rejected.isError).toBe(true)
    expect(rejected.content[0].text).toContain("Delegate with `subagent` ({ agent: \"oracle\"")
    expect(created).toBe(false)

    const allowed = (await create("general")).body.result
    expect(allowed.isError).toBeUndefined()
    expect(created).toBe(true)
  } finally {
    lease.release()
    await server.close()
  }
})

test("refuses to create a session without the session permission", async () => {
  let created = false
  const base = context()
  const ctx = context({
    session: { ...base.session, create: async () => ((created = true), { id: "ses_new" }) },
  })
  const { server, lease, token } = await start(ctx)
  try {
    const response = await rpc(server.url, token, {
      jsonrpc: "2.0",
      id: 6,
      method: "tools/call",
      params: { name: "session_create", arguments: { prompt: "hi" } },
    })
    expect(response.body.result.isError).toBe(true)
    expect(JSON.stringify(response.body.result)).toContain("Permission denied: session create")
    expect(created).toBe(false)
  } finally {
    lease.release()
    await server.close()
  }
})

test("creates a worktree for the caller's project and returns its directory", async () => {
  let created: any
  let asserted: any
  const base = context()
  const ctx = context({
    session: {
      ...base.session,
      get: async ({ sessionID }: { sessionID: string }) => ({
        id: sessionID,
        projectID: "prj_1",
        location: { directory: "/tmp/caller" },
      }),
    },
    permission: {
      assert: async (input: any) => {
        asserted = input
        if (input.action === "worktree" && input.metadata?.operation === "create" && input.resources?.[0] === "*") return
        throw new Error("denied by test")
      },
    },
    worktree: {
      create: async (input: any) => {
        created = input
        return { directory: "/tmp/wt/task-a" }
      },
      remove: async () => {},
    },
  })
  const { server, lease, token } = await start(ctx)
  try {
    const response = await rpc(server.url, token, {
      jsonrpc: "2.0",
      id: 7,
      method: "tools/call",
      params: {
        name: "worktree_create",
        arguments: { from: "/tmp/caller", branch: "abc123", name: "task-a", directory: "" },
      },
    })
    expect(response.body.result.isError).toBeUndefined()
    expect(created).toEqual({ projectID: "prj_1", from: "/tmp/caller", branch: "abc123", name: "task-a" })
    expect(response.body.result.structuredContent).toEqual({ directory: "/tmp/wt/task-a" })
    expect(asserted).toMatchObject({ action: "worktree", resources: ["*"], metadata: { operation: "create" } })
  } finally {
    lease.release()
    await server.close()
  }
})

const WorktreeError = Schema.TaggedError()("WorktreeError", {
  name: Schema.Literal("WorktreeError"),
  data: Schema.Struct({ message: Schema.String, forceRequired: Schema.optional(Schema.Boolean) }),
})

test("surfaces structured WorktreeError messages and never returns empty tool errors", async () => {
  const errorContext = (worktree: { create?: () => Promise<unknown>; remove?: () => Promise<unknown> }) => {
    const base = context()
    return context({
      session: {
        ...base.session,
        get: async ({ sessionID }: { sessionID: string }) => ({ id: sessionID, projectID: "prj_1" }),
      },
      permission: { assert: async () => {} },
      worktree: {
        create: worktree.create ?? (async () => ({ directory: "/tmp/wt" })),
        remove: worktree.remove ?? (async () => {}),
      },
    })
  }

  const call = async (ctx: any, name: string, args: any) => {
    const { server, lease, token } = await start(ctx)
    try {
      const response = await rpc(server.url, token, {
        jsonrpc: "2.0",
        id: 13,
        method: "tools/call",
        params: { name, arguments: args },
      })
      return response.body.result
    } finally {
      lease.release()
      await server.close()
    }
  }

  const createFailed = await call(
    errorContext({
      create: async () => {
        throw new WorktreeError({
          name: "WorktreeError",
          data: { message: "Worktree directory unavailable: 9597ba7c53b3d1d7220f1e81fb340f6e83ad074a" },
        })
      },
    }),
    "worktree_create",
    {},
  )
  expect(createFailed.isError).toBe(true)
  expect(createFailed.content[0].text).toBe(
    "Worktree directory unavailable: 9597ba7c53b3d1d7220f1e81fb340f6e83ad074a",
  )

  const removeFailed = await call(
    errorContext({
      remove: async () => {
        throw new WorktreeError({
          name: "WorktreeError",
          data: { message: "Worktree has uncommitted changes", forceRequired: true },
        })
      },
    }),
    "worktree_remove",
    { directory: "/tmp/wt" },
  )
  expect(removeFailed.isError).toBe(true)
  expect(removeFailed.content[0].text).toBe("Worktree has uncommitted changes")

  const emptyFailed = await call(
    errorContext({
      create: async () => {
        throw new Error("")
      },
    }),
    "worktree_create",
    {},
  )
  expect(emptyFailed.isError).toBe(true)
  expect(emptyFailed.content[0].text).toBe("Error")
  expect(emptyFailed.content[0].text.length).toBeGreaterThan(0)
})

test("advertises OpenCode worktree.create parameter semantics on tools/list", async () => {
  const { server, lease, token } = await start()
  try {
    const response = await rpc(server.url, token, { jsonrpc: "2.0", id: 14, method: "tools/list" })
    const tool = response.body.result.tools.find((candidate: any) => candidate.name === "worktree_create")
    expect(tool.description).toContain("detached")
    expect(tool.description).toContain("existing checkout/worktree directory")
    expect(tool.description).toContain("existing starting ref")
    expect(tool.description).not.toContain("specific commit or ref")

    const properties = tool.inputSchema.properties
    expect(properties.from.description).toContain("existing checkout")
    expect(properties.from.description).toContain("worktree directory")
    expect(properties.from.description).not.toContain("Commit, branch, or tag to start from")
    expect(properties.branch.description).toContain("Existing git ref")
    expect(properties.branch.description).not.toContain("Branch for the worktree")
    expect(properties.directory.description).toContain("Parent directory")
  } finally {
    lease.release()
    await server.close()
  }
})

test("removes a worktree with and without force", async () => {
  const removed: any[] = []
  const asserted: any[] = []
  const base = context()
  const ctx = context({
    session: {
      ...base.session,
      get: async ({ sessionID }: { sessionID: string }) => ({ id: sessionID, projectID: "prj_1" }),
    },
    permission: {
      assert: async (input: any) => {
        asserted.push(input)
        if (input.action === "worktree" && input.metadata?.operation === "remove" && input.resources?.[0] === "/tmp/wt") return
        throw new Error("denied by test")
      },
    },
    worktree: {
      create: async () => ({ directory: "/tmp/wt" }),
      remove: async (input: any) => {
        removed.push(input)
      },
    },
  })
  const { server, lease, token } = await start(ctx)
  try {
    const first = await rpc(server.url, token, {
      jsonrpc: "2.0",
      id: 8,
      method: "tools/call",
      params: { name: "worktree_remove", arguments: { directory: "/tmp/wt" } },
    })
    expect(first.body.result.isError).toBeUndefined()
    expect(first.body.result.structuredContent).toEqual({ directory: "/tmp/wt", removed: true })

    const second = await rpc(server.url, token, {
      jsonrpc: "2.0",
      id: 9,
      method: "tools/call",
      params: { name: "worktree_remove", arguments: { directory: "/tmp/wt", force: true } },
    })
    expect(second.body.result.isError).toBeUndefined()
    expect(removed).toEqual([
      { projectID: "prj_1", directory: "/tmp/wt", force: false },
      { projectID: "prj_1", directory: "/tmp/wt", force: true },
    ])
    expect(asserted).toHaveLength(2)
    for (const input of asserted) {
      expect(input).toMatchObject({ action: "worktree", resources: ["/tmp/wt"], metadata: { operation: "remove" } })
    }
  } finally {
    lease.release()
    await server.close()
  }
})

test("refuses worktree tools without the worktree permission", async () => {
  let mutated = false
  const ctx = context({
    worktree: {
      create: async () => {
        mutated = true
        return { directory: "/tmp/wt" }
      },
      remove: async () => {
        mutated = true
      },
    },
  })
  const { server, lease, token } = await start(ctx)
  try {
    const create = await rpc(server.url, token, {
      jsonrpc: "2.0",
      id: 11,
      method: "tools/call",
      params: { name: "worktree_create", arguments: {} },
    })
    expect(create.body.result.isError).toBe(true)
    expect(JSON.stringify(create.body.result)).toContain("Permission denied: worktree create")

    const remove = await rpc(server.url, token, {
      jsonrpc: "2.0",
      id: 12,
      method: "tools/call",
      params: { name: "worktree_remove", arguments: { directory: "/tmp/wt" } },
    })
    expect(remove.body.result.isError).toBe(true)
    expect(JSON.stringify(remove.body.result)).toContain("Permission denied: worktree remove")
    expect(mutated).toBe(false)
  } finally {
    lease.release()
    await server.close()
  }
})

test("rejects malformed model references", () => {
  expect(parseModelRef("acp-claude/opus")).toEqual({ providerID: "acp-claude", id: "opus" })
  expect(() => parseModelRef("opus")).toThrow("Invalid model")
  expect(() => parseModelRef("acp-claude/opus#")).toThrow("Invalid model")
})

test("cancels an in-flight tool call", async () => {
  const base = context()
  const ctx = context({
    session: {
      ...base.session,
      wait: () => new Promise<void>(() => {}),
    },
  })
  const { server, lease, token } = await start(ctx)
  try {
    const pending = rpc(server.url, token, {
      jsonrpc: "2.0",
      id: 10,
      method: "tools/call",
      params: { name: "session_wait", arguments: { sessionID: "ses_caller", timeoutMs: 120_000 } },
    })
    await new Promise((resolve) => setTimeout(resolve, 50))
    const cancelled = await rpc(server.url, token, {
      jsonrpc: "2.0",
      method: "notifications/cancelled",
      params: { requestId: 10 },
    })
    expect(cancelled.status).toBe(202)
    const result = await pending
    expect(result.body.result.isError).toBe(true)
    expect(JSON.stringify(result.body.result)).toContain("cancelled")
  } finally {
    lease.release()
    await server.close()
  }
})

test("asks questions through the local form API when a service is available", async () => {
  let posted: any
  let seenAuth = ""
  let seenDirectory = ""
  let polls = 0
  const forms = Bun.serve({
    port: 0,
    fetch: async (request) => {
      const url = new URL(request.url)
      seenAuth = request.headers.get("authorization") ?? ""
      seenDirectory = request.headers.get("x-opencode-directory") ?? ""
      if (request.method === "POST" && url.pathname === "/api/session/ses_caller/form") {
        posted = await request.json()
        return Response.json({ data: { id: "frm_test", sessionID: "ses_caller", fields: posted.fields } })
      }
      if (request.method === "GET" && url.pathname === "/api/session/ses_caller/form/frm_test") {
        polls += 1
        if (polls < 2) return Response.json({ data: { state: { status: "pending" } } })
        return Response.json({ data: { state: { status: "answered", answer: { q0: "Cats" } } } })
      }
      if (request.method === "DELETE") return Response.json({ data: {} })
      return new Response("not found", { status: 404 })
    },
  })

  const base = context()
  const ctx = context({
    session: {
      ...base.session,
      get: async ({ sessionID }: { sessionID: string }) => ({
        id: sessionID,
        agent: "build",
        location: { directory: "/tmp/test-project" },
      }),
    },
    permission: { assert: async () => {} },
    tool: {
      list: async () => [
        {
          name: "question",
          execute: async () => {
            throw new Error("builtin question tool should not run")
          },
        },
      ],
    },
  })
  const server = await createMcpServer({
    ctx,
    transport: "http",
    log: () => {},
    localService: { url: `http://127.0.0.1:${forms.port}`, password: "secret" },
  })
  const lease = await (await server.prepare("ses_caller")).open()
  const http = lease.servers[0]
  if (http.type !== "http") throw new Error("expected an HTTP MCP server")
  const token = http.headers.find((header) => header.name === "Authorization")?.value ?? ""
  try {
    const response = await rpc(server.url, token, {
      jsonrpc: "2.0",
      id: 20,
      method: "tools/call",
      params: {
        name: "question",
        arguments: {
          questions: [
            {
              header: "Animal",
              question: "Cats or dogs?",
              options: [
                { label: "Cats", description: "indoor" },
                { label: "Dogs", description: "outdoor" },
              ],
            },
          ],
        },
      },
    })

    expect(response.body.result.isError).toBeUndefined()
    expect(JSON.stringify(response.body.result)).toContain("Cats")
    expect(posted.fields[0].key).toBe("q0")
    expect(posted.fields[0].options[0]).toEqual({ value: "Cats", label: "Cats", description: "indoor" })
    expect(seenAuth).toBe(`Basic ${Buffer.from("opencode:secret").toString("base64")}`)
    expect(seenDirectory).toBe(encodeURIComponent("/tmp/test-project"))
  } finally {
    lease.release()
    await server.close()
    forms.stop(true)
  }
})

test("falls back to the builtin question tool when the form API is unavailable", async () => {
  const forms = Bun.serve({
    port: 0,
    fetch: () => new Response("unavailable", { status: 500 }),
  })
  const logs: string[] = []
  const base = context()
  const ctx = context({
    session: {
      ...base.session,
      get: async ({ sessionID }: { sessionID: string }) => ({
        id: sessionID,
        agent: "build",
        location: { directory: "/tmp/test-project" },
      }),
    },
    permission: { assert: async () => {} },
    tool: {
      list: async () => [
        {
          name: "question",
          execute: async () => ({
            output: { answers: [["Fallback"]] },
            content: [{ type: "text", text: "builtin question result" }],
          }),
        },
      ],
    },
  })
  const server = await createMcpServer({
    ctx,
    transport: "http",
    log: (level, message) => logs.push(`${level}: ${message}`),
    localService: { url: `http://127.0.0.1:${forms.port}`, password: "secret" },
  })
  const lease = await (await server.prepare("ses_caller")).open()
  const http = lease.servers[0]
  if (http.type !== "http") throw new Error("expected an HTTP MCP server")
  const token = http.headers.find((header) => header.name === "Authorization")?.value ?? ""
  try {
    const response = await rpc(server.url, token, {
      jsonrpc: "2.0",
      id: 21,
      method: "tools/call",
      params: {
        name: "question",
        arguments: {
          questions: [
            {
              header: "Animal",
              question: "Cats or dogs?",
              options: [{ label: "Cats", description: "indoor" }],
            },
          ],
        },
      },
    })
    expect(JSON.stringify(response.body.result)).toContain("builtin question result")
    expect(logs.some((line) => line.includes("using the builtin question tool"))).toBe(true)
  } finally {
    lease.release()
    await server.close()
    forms.stop(true)
  }
})

test("askQuestions returns answers from the form API or the builtin question tool", async () => {
  const forms = Bun.serve({
    port: 0,
    fetch: async (request) => {
      const url = new URL(request.url)
      if (request.method === "POST") return Response.json({ data: { id: "frm_ask" } })
      if (url.pathname.endsWith("/frm_ask")) {
        return Response.json({ data: { state: { status: "answered", answer: { q0: "Red", q1: ["Apple", "Kiwi"] } } } })
      }
      return new Response("not found", { status: 404 })
    },
  })
  const questions = [
    { header: "Question 1", question: "Which color?", options: [{ label: "Red", description: "" }] },
    { header: "Question 2", question: "Which fruits?", options: [{ label: "Apple", description: "" }], multiple: true },
  ]
  const builtinCalls: unknown[] = []
  const ctx = context({
    permission: { assert: async () => {} },
    tool: {
      list: async () => [
        {
          name: "question",
          execute: async (args: unknown) => {
            builtinCalls.push(args)
            return { output: { answers: [["Blue"], []] } }
          },
        },
      ],
    },
  })
  const signal = new AbortController().signal
  try {
    const viaForm = await askQuestions(ctx, "ses_caller", questions, signal, {
      localService: { url: `http://127.0.0.1:${forms.port}`, password: "secret" },
    })
    expect(viaForm).toEqual([["Red"], ["Apple", "Kiwi"]])
    expect(builtinCalls).toEqual([])

    const viaBuiltin = await askQuestions(ctx, "ses_caller", questions, signal)
    expect(viaBuiltin).toEqual([["Blue"], []])
    expect(builtinCalls).toEqual([{ questions }])

    const noTool = context()
    await expect(askQuestions(noTool, "ses_caller", questions, signal)).rejects.toThrow("question tool is not available")
  } finally {
    forms.stop(true)
  }
})

test("does not open a form when the session denies the question permission", async () => {
  let requests = 0
  const forms = Bun.serve({
    port: 0,
    fetch: () => {
      requests += 1
      return Response.json({ data: { id: "frm_denied" } })
    },
  })
  const asserted: any[] = []
  let builtinRuns = 0
  const ctx = context({
    permission: {
      assert: async (input: any) => {
        asserted.push(input)
        throw new Error("question is denied")
      },
    },
    tool: {
      list: async () => [
        {
          name: "question",
          execute: async () => {
            builtinRuns += 1
            return { output: { answers: [["Yes"]] } }
          },
        },
      ],
    },
  })
  const questions = [{ header: "Q", question: "Proceed?", options: [{ label: "Yes", description: "" }] }]
  const localService = { url: `http://127.0.0.1:${forms.port}`, password: "secret" }
  try {
    const error = await askQuestions(ctx, "ses_caller", questions, new AbortController().signal, { localService }).catch((e) => e)
    expect(error).toBeInstanceOf(QuestionDeniedError)
    expect(error.message).toBe("Permission denied: question: question is denied")
    expect(asserted).toEqual([
      { sessionID: "ses_caller", action: "question", resources: ["*"], metadata: { acpQuestion: expect.any(String) } },
    ])

    const elicited = await answerElicitation(
      { mode: "form", requestedSchema: { properties: { ok: { type: "boolean", title: "Proceed?" } } } },
      (asked, signal) => askQuestions(ctx, "ses_caller", asked, signal, { localService }),
      new AbortController().signal,
    )
    expect(elicited).toEqual({ action: "decline" })
    expect(requests).toBe(0)
    expect(builtinRuns).toBe(0)
  } finally {
    forms.stop(true)
  }
})

test("closes only its own pending question approval when the request is cancelled", async () => {
  let posted = 0
  const forms = Bun.serve({
    port: 0,
    fetch: () => {
      posted += 1
      return Response.json({ data: { id: "frm_never" } })
    },
  })
  const pending: any[] = [{ id: "per_tool", sessionID: "ses_caller", action: "acp_tool", reject: () => {} }]
  const replies: any[] = []
  const ctx = context({
    permission: {
      assert: (input: any) =>
        new Promise<void>((_, reject) => {
          pending.push({ id: "per_1", sessionID: input.sessionID, metadata: input.metadata, resolve: () => {}, reject })
        }),
      list: async () => pending.map(({ reject, resolve, ...request }) => request),
      reply: async (input: any) => {
        replies.push(input)
        const index = pending.findIndex((request) => request.id === input.requestID)
        if (index >= 0) pending.splice(index, 1)
      },
    },
  })
  const controller = new AbortController()
  try {
    const asking = askQuestions(
      ctx,
      "ses_caller",
      [{ header: "Q", question: "Proceed?", options: [{ label: "Yes", description: "" }] }],
      controller.signal,
      { localService: { url: `http://127.0.0.1:${forms.port}`, password: "secret" } },
    ).catch((error) => error)
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(pending).toHaveLength(2)
    controller.abort(new Error("turn cancelled"))
    expect(String(await asking)).toContain("turn cancelled")
    // `once` closes this request alone; OpenCode would cascade a `reject` to the unrelated tool approval.
    expect(replies).toEqual([{ sessionID: "ses_caller", requestID: "per_1", decision: "once" }])
    expect(pending.map((request) => request.id)).toEqual(["per_tool"])
    expect(posted).toBe(0)
  } finally {
    forms.stop(true)
  }
})

const oneQuestion = [{ header: "Q", question: "Proceed?", options: [{ label: "Yes", description: "" }] }]

test("a cancel while the form is being created closes it and does not fall back to the builtin tool", async () => {
  const controller = new AbortController()
  const deleted: string[] = []
  const forms = Bun.serve({
    port: 0,
    fetch: async (request) => {
      if (request.method === "DELETE") {
        deleted.push(new URL(request.url).pathname)
        return Response.json({ data: {} })
      }
      controller.abort(new Error("turn cancelled"))
      await new Promise((resolve) => setTimeout(resolve, 100))
      return Response.json({ data: { id: "frm_late" } })
    },
  })
  let builtinRuns = 0
  const ctx = context({
    permission: { assert: async () => {} },
    tool: {
      list: async () => [
        {
          name: "question",
          execute: async () => {
            builtinRuns += 1
            return { output: { answers: [["Yes"]] } }
          },
        },
      ],
    },
  })
  try {
    const error = await askQuestions(ctx, "ses_caller", oneQuestion, controller.signal, {
      localService: { url: `http://127.0.0.1:${forms.port}`, password: "secret" },
    }).catch((e) => e)
    expect(String(error)).toContain("turn cancelled")
    expect(builtinRuns).toBe(0)
    expect(deleted).toEqual(["/api/session/ses_caller/form/frm_late"])
  } finally {
    forms.stop(true)
  }
})

test("keeps the form open through a failed poll and does not cancel a form that closed itself", async () => {
  let polls = 0
  let deletes = 0
  const forms = Bun.serve({
    port: 0,
    fetch: (request) => {
      if (request.method === "POST") return Response.json({ data: { id: "frm_flaky" } })
      if (request.method === "DELETE") {
        deletes += 1
        return Response.json({ data: {} })
      }
      polls += 1
      if (polls === 1) return new Response("busy", { status: 503 })
      return Response.json({ data: { state: { status: "cancelled", message: "dismissed" } } })
    },
  })
  const ctx = context({ permission: { assert: async () => {} } })
  try {
    const error = await askQuestions(ctx, "ses_caller", oneQuestion, new AbortController().signal, {
      localService: { url: `http://127.0.0.1:${forms.port}`, password: "secret" },
    }).catch((e) => e)
    expect(String(error)).toContain("dismissed")
    expect(polls).toBe(2)
    expect(deletes).toBe(0)
  } finally {
    forms.stop(true)
  }
})

test("closes an approval that is registered only after the cancel", async () => {
  const forms = Bun.serve({ port: 0, fetch: () => Response.json({ data: { id: "frm_never" } }) })
  const pending: any[] = []
  const replies: any[] = []
  const controller = new AbortController()
  const ctx = context({
    permission: {
      assert: (input: any) =>
        new Promise<void>((resolve) => {
          // OpenCode registers the request a moment after the call.
          setTimeout(() => pending.push({ id: "per_late", sessionID: input.sessionID, metadata: input.metadata, resolve }), 100)
        }),
      list: async () => pending.map(({ resolve, ...request }) => request),
      reply: async (input: any) => {
        replies.push(input)
        pending.find((request) => request.id === input.requestID)?.resolve()
      },
    },
  })
  try {
    const asking = askQuestions(ctx, "ses_caller", oneQuestion, controller.signal, {
      localService: { url: `http://127.0.0.1:${forms.port}`, password: "secret" },
    }).catch((e) => e)
    // Cancel after the approval was requested but before OpenCode registered it.
    await new Promise((resolve) => setTimeout(resolve, 30))
    controller.abort(new Error("turn cancelled"))
    expect(String(await asking)).toContain("turn cancelled")
    expect(replies).toEqual([{ sessionID: "ses_caller", requestID: "per_late", decision: "once" }])
  } finally {
    forms.stop(true)
  }
})

test("an approved request skips the permission check when asked again", async () => {
  const forms = Bun.serve({
    port: 0,
    fetch: (request) =>
      request.method === "POST"
        ? Response.json({ data: { id: "frm_again" } })
        : Response.json({ data: { state: { status: "answered", answer: { q0: "Yes" } } } }),
  })
  let asserts = 0
  const ctx = context({
    permission: {
      assert: async () => {
        asserts += 1
      },
    },
  })
  try {
    const localService = { url: `http://127.0.0.1:${forms.port}`, password: "secret" }
    const signal = new AbortController().signal
    await askQuestions(ctx, "ses_caller", oneQuestion, signal, { localService })
    await askQuestions(ctx, "ses_caller", oneQuestion, signal, { localService, approved: true })
    expect(asserts).toBe(1)
  } finally {
    forms.stop(true)
  }
})

test("closes the form it asked for when the creation response is lost, before falling back", async () => {
  let requestedId = ""
  const deleted: string[] = []
  const forms = Bun.serve({
    port: 0,
    fetch: async (request) => {
      if (request.method === "POST") {
        requestedId = ((await request.json()) as any).id
        // The form exists, but the response carries no id, as when it is cut off.
        return Response.json({ data: {} })
      }
      if (request.method === "DELETE") deleted.push(new URL(request.url).pathname)
      return Response.json({ data: {} })
    },
  })
  let builtinRuns = 0
  const ctx = context({
    permission: { assert: async () => {} },
    tool: {
      list: async () => [
        {
          name: "question",
          execute: async () => {
            builtinRuns += 1
            return { output: { answers: [["Yes"]] } }
          },
        },
      ],
    },
  })
  try {
    const answers = await askQuestions(ctx, "ses_caller", oneQuestion, new AbortController().signal, {
      localService: { url: `http://127.0.0.1:${forms.port}`, password: "secret" },
    })
    expect(requestedId).toMatch(/^frm_/)
    expect(deleted).toEqual([`/api/session/ses_caller/form/${requestedId}`])
    expect(builtinRuns).toBe(1)
    expect(answers).toEqual([["Yes"]])
  } finally {
    forms.stop(true)
  }
})

test("launches the stdio bridge without /usr/bin/env on Windows", () => {
  expect(bridgeCommand(undefined, "/b.mjs", "linux")).toEqual({ command: "/usr/bin/env", args: ["node", "/b.mjs"] })
  expect(bridgeCommand("/opt/node", "/b.mjs", "darwin")).toEqual({ command: "/opt/node", args: ["/b.mjs"] })
  expect(bridgeCommand(undefined, "C:\\b.mjs", "win32")).toEqual({ command: "node", args: ["C:\\b.mjs"] })
  expect(bridgeCommand("C:\\node\\node.exe", "C:\\b.mjs", "win32")).toEqual({
    command: "C:\\node\\node.exe",
    args: ["C:\\b.mjs"],
  })
})
