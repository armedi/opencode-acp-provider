import { createServer, type IncomingMessage, type ServerResponse } from "node:http"
import { randomUUID } from "node:crypto"
import type { AcpServerManager } from "./server-manager.ts"
import type { AcpTurnUsage, SessionUpdate } from "./acp-client.ts"
import { applyToolUpdate, planToToolState, type AcpToolState } from "./acp-tools.ts"
import { buildPrompts, historyLimits, isAuxiliaryRequest, type ChatMessage } from "./prompt.ts"
import { BodyTooLargeError, endFailedResponse, errorMessage, listenLocal, readBody } from "./util.ts"

export interface ShimOptions {
  manager: AcpServerManager
  /** Resolve an OpenAIChat model id to a registered ACP server id. */
  resolveModel: (modelID: string) => { server: string; model: string } | undefined
  log?: (level: "debug" | "info" | "warn" | "error", message: string) => void
  /** Bearer token clients must present. When omitted the shim is unauthenticated. */
  token?: string
  /** Include OpenCode's system message in the ACP prompt. Defaults to false. */
  includeSystem?: boolean
  /** Turns of history replayed into a brand new ACP session. Defaults to 16. */
  historyTurns?: number
  /** Characters of history replayed into a brand new ACP session. Defaults to 8192. */
  historyChars?: number
  /** Largest chat-completions body accepted. Defaults to 32 MB. */
  maxBodyBytes?: number
  /** Precompute the debug strings. */
  debugEnabled?: boolean
  /** Show ACP tool calls in the answer stream. Defaults to "inline". */
  toolCallDisplay?: "off" | "inline"
  /**
   * How long `close()` waits for requests that are still streaming before it
   * drops their connections. Defaults to 30 minutes, matching one ACP turn.
   */
  drainTimeoutMs?: number
  /** Add each turn's token usage to the final chunk. Defaults to false. */
  reportUsage?: boolean
}

/**
 * A turn's ACP usage in the chat-completions `usage` shape.
 *
 * OpenCode sums `input + output + reasoning + cache.read + cache.write` for context occupancy.
 * When `usage_update` supplied a `contextUsed` snapshot, emit only that occupancy so turn-wide
 * output/cache counters (spanning multiple model calls and overlapping with `contextUsed`) do not
 * inflate the context count.
 */
export function openAiUsage(usage: AcpTurnUsage | undefined) {
  if (!usage) return undefined
  if (usage.contextUsed !== undefined) {
    return {
      prompt_tokens: usage.contextUsed,
      completion_tokens: 0,
      total_tokens: usage.contextUsed,
    }
  }
  const rawInput = usage.inputTokens
  const completion = usage.outputTokens
  if (rawInput === undefined && completion === undefined) return undefined
  const cacheTotal = (usage.cachedReadTokens ?? 0) + (usage.cachedWriteTokens ?? 0)
  // Some adapters (e.g. Claude) report `inputTokens` as uncached-only while including cache tokens in `totalTokens`.
  let prompt = rawInput
  if (rawInput !== undefined && cacheTotal > 0 && usage.totalTokens !== undefined) {
    const out = completion ?? 0
    const outWithThought = out + (usage.thoughtTokens ?? 0)
    const inclusiveDist = Math.min(Math.abs(usage.totalTokens - (rawInput + out)), Math.abs(usage.totalTokens - (rawInput + outWithThought)))
    const separateDist = Math.min(
      Math.abs(usage.totalTokens - (rawInput + cacheTotal + out)),
      Math.abs(usage.totalTokens - (rawInput + cacheTotal + outWithThought)),
    )
    if (separateDist < inclusiveDist) prompt = rawInput + cacheTotal
  }
  const cached =
    usage.cachedReadTokens !== undefined && prompt !== undefined && usage.cachedReadTokens <= prompt
      ? usage.cachedReadTokens
      : undefined
  const cacheWrite =
    usage.cachedWriteTokens !== undefined && prompt !== undefined && (cached ?? 0) + usage.cachedWriteTokens <= prompt
      ? usage.cachedWriteTokens
      : undefined
  const promptDetails = {
    ...(cached !== undefined ? { cached_tokens: cached } : {}),
    ...(cacheWrite !== undefined ? { cache_write_tokens: cacheWrite } : {}),
  }
  const reasoning =
    usage.thoughtTokens !== undefined && completion !== undefined && usage.thoughtTokens <= completion
      ? usage.thoughtTokens
      : undefined
  return {
    prompt_tokens: prompt ?? 0,
    completion_tokens: completion ?? 0,
    total_tokens: (prompt ?? 0) + (completion ?? 0),
    ...(Object.keys(promptDetails).length ? { prompt_tokens_details: promptDetails } : {}),
    ...(reasoning !== undefined ? { completion_tokens_details: { reasoning_tokens: reasoning } } : {}),
  }
}

const DEFAULT_MAX_BODY_BYTES = 32 * 1024 * 1024
const DEFAULT_DRAIN_TIMEOUT_MS = 30 * 60_000

/** Answer with an OpenAI-style error body. */
function sendError(res: ServerResponse, status: number, message: string, type = "invalid_request_error") {
  res.writeHead(status, { "content-type": "application/json" })
  res.end(JSON.stringify({ error: { message, type } }))
}

function sessionKey(req: IncomingMessage, body: any): string | undefined {
  // x-opencode-session-id is the session itself; x-opencode-session is the
  // affinity/root session (parent or fork source), so it must come second.
  for (const name of [
    "x-opencode-session-id",
    "x-opencode-session",
    "x-session-id",
    "x-session-affinity",
  ]) {
    const value = req.headers[name]
    if (typeof value === "string" && value) return value
  }
  if (typeof body?.user === "string" && body.user) return body.user
  return undefined
}

/**
 * Reasoning effort selected by the OpenCode model variant. OpenAI-compatible
 * providers send it as `reasoning_effort`; other provider shapes nest it.
 */
function effortOf(body: any): string | undefined {
  const value = body?.reasoning_effort ?? body?.reasoning?.effort ?? body?.providerOptions?.reasoningEffort ?? body?.effort
  return typeof value === "string" && value.trim() ? value.trim() : undefined
}

function finishReason(stopReason: string) {
  if (stopReason === "max_tokens" || stopReason === "max_turn_requests") return "length"
  if (stopReason === "refusal") return "content_filter"
  return "stop"
}

function toolCallLabel(state: AcpToolState) {
  let detail = ""
  for (const key of ["command", "path", "query", "url", "pattern", "id", "code"]) {
    const value = state.input[key]
    if (typeof value === "string" && value.trim()) {
      detail = truncate(value.trim(), 120)
      break
    }
  }
  if (!detail) detail = state.title ? truncate(state.title, 120) : ""
  return !detail || detail.toLowerCase().startsWith(state.name.toLowerCase())
    ? detail || state.name
    : `${state.name}: ${detail}`
}

/**
 * ACP agents execute their own tools, so there is no OpenCode tool part to
 * render. Show each finished tool call as a compact transcript line instead.
 */
function toolCallLine(update: SessionUpdate, states: Map<string, AcpToolState>) {
  const state = applyToolUpdate(update, states)
  if (!state?.done) return ""
  const icon = state.isError ? "✗" : "✓"
  return `\n\n> ${icon} ${toolCallLabel(state)}\n\n`
}

function truncate(text: string, max: number) {
  return text.length > max ? `${text.slice(0, max - 1)}…` : text
}

export async function createShim(options: ShimOptions) {
  const { manager, log = () => {} } = options
  const debug = options.debugEnabled === true
  const limits = historyLimits(options)
  const maxBodyBytes = options.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES
  const toolCallDisplay = options.toolCallDisplay !== "off"
  const token = options.token
  let loggedRequest = false
  let loggedOneOff = false

  const authorized = (req: IncomingMessage) => {
    if (!token) return true
    const header = req.headers.authorization
    if (typeof header !== "string") return false
    const separator = header.indexOf(" ")
    return separator > 0 && header.slice(0, separator).toLowerCase() === "bearer" && header.slice(separator + 1).trim() === token
  }

  const handleRequest = async (req: IncomingMessage, res: ServerResponse) => {
    res.on("error", () => {})
    const url = (req.url ?? "").split("?")[0]

    if (!authorized(req)) {
      res.setHeader("www-authenticate", "Bearer")
      sendError(res, 401, "Unauthorized")
      return
    }

    if (req.method === "GET" && (url === "/v1/models" || url === "/models")) {
      const data = manager.list.flatMap((state) =>
        state.models.map((model) => ({ id: model.id, object: "model", owned_by: state.config.id })),
      )
      res.writeHead(200, { "content-type": "application/json" })
      res.end(JSON.stringify({ object: "list", data }))
      return
    }

    if (req.method !== "POST" || !(url === "/v1/chat/completions" || url === "/chat/completions")) {
      sendError(res, 404, `Not found: ${req.method} ${url}`)
      return
    }

    let raw: string
    try {
      raw = await readBody(req, maxBodyBytes)
    } catch (error) {
      if (error instanceof BodyTooLargeError) {
        sendError(res, 413, `Request body exceeds ${maxBodyBytes} bytes`)
        req.destroy()
        return
      }
      sendError(res, 400, "Could not read request body")
      return
    }

    let body: any
    try {
      body = JSON.parse(raw)
    } catch {
      sendError(res, 400, "Invalid JSON body")
      return
    }

    if (typeof body?.model !== "string" || !body.model) {
      sendError(res, 400, "Missing model")
      return
    }
    const modelID: string = body.model
    const target = options.resolveModel(modelID)
    if (!target) {
      sendError(res, 404, `No ACP server registered for model "${modelID}"`)
      return
    }

    const stream = body.stream === true
    const messages: ChatMessage[] = Array.isArray(body.messages) ? body.messages : []
    const effort = effortOf(body)
    if (debug) {
      if (!loggedRequest) {
        loggedRequest = true
        log("debug", `shim request keys: ${Object.keys(body).join(", ")}; headers: ${Object.keys(req.headers).join(", ")}`)
      }
      log("debug", `shim request: ${messages.length} msg(s), effort=${effort ?? "-"}`)
    }
    const id = `chatcmpl-${randomUUID()}`
    const created = Math.floor(Date.now() / 1000)

    // OpenCode's title/generate/compaction calls carry the same session id as
    // chat. They need disposable ACP sessions, not another turn in its history.
    const kind = req.headers["x-acp-request-kind"]
    const auxiliary = isAuxiliaryRequest(kind)
    const key = auxiliary ? undefined : sessionKey(req, body)
    if (!key && !auxiliary && !loggedOneOff) {
      loggedOneOff = true
      log("warn", "no OpenCode session header on the shim request; ACP sessions will not be reused and MCP tools are unavailable")
    }
    // The AI SDK provider asks for structured tool events so OpenCode can
    // render native tool cards; the OpenAI-compatible route keeps inline lines.
    const structuredTools = req.headers["x-acp-tool-events"] === "1"
    const prompt = buildPrompts(messages, limits, auxiliary || options.includeSystem === true)
    const continuationHeader = req.headers["x-acp-continuation"]
    let continuation =
      !auxiliary && typeof continuationHeader === "string" && continuationHeader ? continuationHeader : undefined
    if (!continuation && !auxiliary && key && typeof manager.findContinuationByText === "function") {
      continuation = manager.findContinuationByText(key, prompt.reused)
    }
    if (!continuation && !prompt.fresh.trim()) {
      sendError(res, 400, "Empty prompt")
      return
    }
    // The client may have disconnected while the body was being read.
    if (res.destroyed) return

    const controller = new AbortController()
    res.on("close", () => {
      if (!res.writableEnded) controller.abort()
    })

    const writeChunk = (delta: Record<string, unknown>, reason: string | null = null, usage?: unknown) => {
      if (!stream || res.destroyed || res.writableEnded) return
      res.write(
        `data: ${JSON.stringify({
          id,
          object: "chat.completion.chunk",
          created,
          model: modelID,
          choices: [{ index: 0, delta, finish_reason: reason }],
          ...(usage ? { usage } : {}),
        })}\n\n`,
      )
    }

    if (stream) {
      res.writeHead(200, {
        "content-type": "text/event-stream",
        "cache-control": "no-cache",
        connection: "keep-alive",
      })
      writeChunk({ role: "assistant", content: "" })
    }

    // A silent agent turn can otherwise trip a client-side chunk timeout.
    const heartbeat = stream
      ? setInterval(() => {
          if (!res.destroyed && !res.writableEnded) res.write(": keep-alive\n\n")
        }, 15_000)
      : undefined
    heartbeat?.unref?.()

    let emitted = ""
    let reasoning = ""
    let chunks = 0
    let firstChunkAt: number | undefined
    let firstThoughtAt: number | undefined
    const startedAt = Math.round(performance.now())
    const acpTools = new Map<string, AcpToolState>()
    try {
      const result = await manager.run({
        server: target.server,
        model: target.model,
        effort,
        prompt,
        key,
        sessionKey: key,
        continuation,
        signal: controller.signal,
        onUpdate: (update: SessionUpdate) => {
          if (update.sessionUpdate === "agent_thought_chunk" && update.content?.type === "text") {
            chunks += 1
            if (!firstThoughtAt) {
              firstThoughtAt = Math.round(performance.now())
              if (debug) log("debug", `first ACP thought chunk after ${firstThoughtAt - startedAt}ms`)
            }
            const text = update.content.text ?? ""
            reasoning += text
            writeChunk({ reasoning_content: text })
          } else if (update.sessionUpdate === "agent_message_chunk" && update.content?.type === "text") {
            chunks += 1
            if (!firstChunkAt) {
              firstChunkAt = Math.round(performance.now())
              if (debug) log("debug", `first ACP text chunk after ${firstChunkAt - startedAt}ms`)
            }
            const text = update.content.text ?? ""
            emitted += text
            writeChunk({ content: text })
          } else if (update.sessionUpdate === "tool_call" || update.sessionUpdate === "tool_call_update") {
            if (structuredTools) {
              const state = applyToolUpdate(update, acpTools)
              if (state) {
                writeChunk({
                  _acp_tool: {
                    id: state.id,
                    name: state.name,
                    kind: state.kind,
                    title: state.title,
                    status: state.status,
                    input: state.input,
                    output: state.done ? state.output : undefined,
                    isError: state.isError,
                    done: state.done,
                  },
                })
              }
            } else if (toolCallDisplay) {
              const line = toolCallLine(update, acpTools)
              if (line) {
                emitted += line
                writeChunk({ content: line })
              }
            }
          } else if (update.sessionUpdate === "plan") {
            if (structuredTools) {
              const state = planToToolState(update)
              if (state) {
                writeChunk({
                  _acp_tool: {
                    id: state.id,
                    name: state.name,
                    kind: state.kind,
                    title: state.title,
                    status: state.status,
                    input: state.input,
                    output: state.output,
                    isError: state.isError,
                    done: state.done,
                  },
                })
              }
            }
          }
        },
      })

      // Tools left running when a prompt returns normally were backgrounded by the agent.
      if (result.stopReason !== "cancelled") {
        for (const state of acpTools.values()) {
          if (state.done || state.hidden) continue
          if (structuredTools) {
            const note = state.name === "shell" ? "Running in background." : "Still running in background."
            const output = state.output ? `${state.output}\n${note}` : note
            writeChunk({
              _acp_tool: {
                id: state.id,
                name: state.name,
                kind: state.kind,
                title: state.title,
                status: "running",
                input: state.input,
                output,
                isError: false,
                done: true,
              },
            })
          } else if (toolCallDisplay) {
            const line = `\n\n> ⋯ ${toolCallLabel(state)} (running in background)\n\n`
            emitted += line
            writeChunk({ content: line })
          }
        }
      }

      if (!emitted && result.text) {
        emitted = result.text
        writeChunk({ content: result.text })
      }
      const elapsed = Math.round(performance.now()) - startedAt
      if (debug || elapsed >= 5_000) {
        log(
          elapsed >= 5_000 ? "warn" : "debug",
          `ACP turn finished for ${target.server}/${target.model} key=${key ?? "-"} kind=${kind ?? "primary"}: ${result.stopReason} in ${elapsed}ms (first text ${firstChunkAt ? firstChunkAt - startedAt : "-"}ms, first thought ${firstThoughtAt ? firstThoughtAt - startedAt : "-"}ms, ${chunks} chunks, ${reasoning.length} reasoning chars, ${emitted.length} text chars)`,
        )
      }

      const reason = finishReason(result.stopReason)
      const usage = options.reportUsage ? openAiUsage(result.usage) : undefined
      if (stream) {
        writeChunk({}, reason, usage)
        if (!res.destroyed && !res.writableEnded) {
          res.write("data: [DONE]\n\n")
          res.end()
        }
      } else {
        if (res.destroyed) return
        res.writeHead(200, { "content-type": "application/json" })
        res.end(
          JSON.stringify({
            id,
            object: "chat.completion",
            created,
            model: modelID,
            choices: [
              {
                index: 0,
                message: { role: "assistant", content: emitted, ...(reasoning ? { reasoning_content: reasoning } : {}) },
                finish_reason: reason,
              },
            ],
            ...(usage ? { usage } : {}),
          }),
        )
      }
    } catch (error) {
      const message = errorMessage(error)
      log("error", `ACP prompt failed for ${target.server}/${target.model}: ${message}`)
      if (res.destroyed) return
      if (!stream) {
        sendError(res, 500, message, "acp_error")
        return
      }
      if (!res.writableEnded) {
        res.end(`data: ${JSON.stringify({ error: { message, type: "acp_error" } })}\n\n`)
      }
    } finally {
      if (heartbeat) clearInterval(heartbeat)
    }
  }

  const inflight = new Set<Promise<void>>()
  const server = createServer((req, res) => {
    const work = (async () => {
      try {
        await handleRequest(req, res)
      } catch (error) {
        log("error", `shim request failed: ${errorMessage(error)}`)
        endFailedResponse(res)
      }
    })()
    inflight.add(work)
    void work.finally(() => inflight.delete(work))
  })

  // Bun keeps shim connections alive and reuses them across turns. Node's
  // default 5s idle timeout closes a socket just as Bun picks it up again,
  // which surfaces as an ECONNRESET in the middle of a turn. A local server
  // does not need an idle timeout: `close()` drops the sockets it owns.
  server.keepAliveTimeout = 0

  const port = await listenLocal(server)
  log("info", `ACP provider shim listening on http://127.0.0.1:${port}/v1`)

  const drainTimeoutMs = options.drainTimeoutMs ?? DEFAULT_DRAIN_TIMEOUT_MS

  return {
    url: `http://127.0.0.1:${port}/v1`,
    /**
     * A plugin reload disposes this instance while a turn may still be
     * streaming. Destroying that connection is what the client reports as
     * ECONNRESET, so stop accepting new requests, let the running turn finish,
     * and only then drop the sockets.
     */
    async close() {
      const drained = new Promise<void>((resolve) => {
        server.close(() => resolve())
        server.closeIdleConnections?.()
      })
      const deadline = Date.now() + Math.max(0, drainTimeoutMs)
      while (inflight.size) {
        const remaining = deadline - Date.now()
        if (remaining <= 0) break
        let timer: ReturnType<typeof setTimeout> | undefined
        await Promise.race([
          Promise.allSettled([...inflight]),
          new Promise<void>((resolve) => {
            timer = setTimeout(resolve, remaining)
            timer.unref?.()
          }),
        ])
        if (timer) clearTimeout(timer)
      }
      server.closeAllConnections?.()
      await drained
    },
  }
}

