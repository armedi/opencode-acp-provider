import { randomUUID } from "node:crypto"
import type { Plugin } from "@opencode/plugin"
import type { AcpSessionModes } from "./acp-client.ts"
import type { AcpServerManager } from "./server-manager.ts"
import type { LocalService } from "./steering.ts"
import { agentName, basicAuth, sleep } from "./util.ts"

/** The OpenCode command name, per server, that shows and switches the session mode. */
export const MODE_COMMAND = "mode"

const FORM_TIMEOUT_MS = 10 * 60_000
const FORM_POLL_MS = 300

export type LocalServiceSource = LocalService | (() => Promise<LocalService | undefined>)

type PickResult = { status: "picked"; modeId: string } | { status: "dismissed" } | { status: "unsupported" }

/** Match a typed mode against the agent's modes by id or name, ignoring case. */
export function findMode(modes: AcpSessionModes, typed: string) {
  const wanted = typed.trim().toLowerCase()
  return modes.availableModes.find((mode) => mode.id.toLowerCase() === wanted || mode.name.toLowerCase() === wanted)
}

function modeFormBody(agent: string, modes: AcpSessionModes) {
  const current = modes.availableModes.find((mode) => mode.id === modes.currentModeId)?.name ?? modes.currentModeId ?? "unknown"
  return {
    title: `${agent} mode`,
    metadata: { kind: "acp-mode" },
    fields: [{
      key: "mode",
      title: "Mode",
      description: `Current: ${current}`,
      type: "string",
      options: modes.availableModes.map((mode) => ({ label: mode.name, value: mode.id, description: mode.description ?? "" })),
      custom: false,
      required: true,
    }],
  }
}

async function resolveLocalService(source: LocalServiceSource | undefined): Promise<LocalService | undefined> {
  if (!source) return undefined
  return typeof source === "function" ? await source().catch(() => undefined) : source
}

async function pickModeViaNativeForm(
  ctx: Plugin.Context,
  sessionID: string,
  agent: string,
  modes: AcpSessionModes,
  timeoutMs: number,
): Promise<PickResult> {
  const form = (ctx.session as { form?: { create?: Function; cancel?: Function } } | undefined)?.form
  if (typeof form?.create !== "function" || typeof ctx.event?.subscribe !== "function") {
    return { status: "unsupported" }
  }
  const formID = `frm_${randomUUID()}`
  const controller = new AbortController()
  let timedOut = false
  let resolveTimeout!: (result: PickResult) => void
  const timeout = new Promise<PickResult>((resolve) => {
    resolveTimeout = resolve
  })
  const timer = setTimeout(() => {
    timedOut = true
    controller.abort()
    resolveTimeout({ status: "dismissed" })
  }, timeoutMs)
  timer.unref?.()
  let created = false
  let settledByEvent = false
  // Subscribe before creating: a client can answer as soon as the form exists.
  const events = ctx.event.subscribe({ types: ["form.replied", "form.cancelled"], signal: controller.signal } as never)
  const settled = (async (): Promise<PickResult> => {
    try {
      for await (const event of events as AsyncIterable<{ type: string; data?: { id?: string; answer?: Record<string, unknown> } }>) {
        if (event.data?.id !== formID) continue
        settledByEvent = true
        if (event.type !== "form.replied") return { status: "dismissed" }
        const value = event.data.answer?.mode
        return typeof value === "string" ? { status: "picked", modeId: value } : { status: "dismissed" }
      }
    } catch {
      // Aborted or the stream closed.
    }
    return { status: "dismissed" }
  })()
  try {
    await form.create({ id: formID, sessionID, ...modeFormBody(agent, modes) })
    created = true
    return await Promise.race([settled, timeout])
  } finally {
    clearTimeout(timer)
    controller.abort()
    if (created && !settledByEvent && typeof form.cancel === "function") {
      const message = timedOut ? "Mode selection timed out." : "Mode selection was cancelled."
      await Promise.resolve(form.cancel({ sessionID, formID, message })).catch(() => {})
    }
  }
}

/**
 * Fallback for OpenCode 2.3 where `ctx.session.form` is not exposed on the plugin context,
 * using the same local HTTP form endpoint as the MCP question bridge.
 */
async function pickModeViaHttpForm(
  ctx: Plugin.Context,
  localService: LocalServiceSource | undefined,
  sessionID: string,
  agent: string,
  modes: AcpSessionModes,
  timeoutMs: number,
  pollMs: number,
): Promise<PickResult> {
  const service = await resolveLocalService(localService)
  if (!service) return { status: "unsupported" }

  const session = await ctx.session?.get?.({ sessionID } as never).catch(() => undefined)
  const directory = (session as any)?.location?.directory ?? ctx.location?.directory
  const base = service.url.replace(/\/+$/, "")
  const headers: Record<string, string> = {
    "content-type": "application/json",
    authorization: basicAuth(service.password),
    ...(typeof directory === "string" && directory ? { "x-opencode-directory": encodeURIComponent(directory) } : {}),
  }
  const endpoint = `${base}/api/session/${encodeURIComponent(sessionID)}/form`

  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  timer.unref?.()
  let formEndpoint: string | undefined
  let settledByForm = false
  try {
    const created = await fetch(endpoint, {
      method: "POST",
      headers,
      body: JSON.stringify(modeFormBody(agent, modes)),
      signal: controller.signal,
    }).catch(() => undefined)
    if (controller.signal.aborted) return { status: "dismissed" }
    if (!created?.ok) return { status: "unsupported" }
    const form = ((await created.json().catch(() => undefined)) as any)?.data
    if (typeof form?.id !== "string" || !form.id) return { status: "unsupported" }

    formEndpoint = `${endpoint}/${encodeURIComponent(form.id)}`
    while (!controller.signal.aborted) {
      const response = await fetch(formEndpoint, { headers, signal: controller.signal }).catch(() => undefined)
      if (response?.ok) {
        const state = (((await response.json().catch(() => undefined)) as any)?.data)?.state
        if (state?.status === "answered") {
          settledByForm = true
          const value = state.answer?.mode
          return typeof value === "string" ? { status: "picked", modeId: value } : { status: "dismissed" }
        }
        if (state?.status === "cancelled") {
          settledByForm = true
          return { status: "dismissed" }
        }
      } else if (response?.status === 404) {
        settledByForm = true
        return { status: "dismissed" }
      }
      await sleep(pollMs, controller.signal).catch(() => {})
    }
    return { status: "dismissed" }
  } finally {
    clearTimeout(timer)
    controller.abort()
    if (formEndpoint && !settledByForm) {
      await fetch(formEndpoint, {
        method: "DELETE",
        headers,
        body: JSON.stringify({ message: "Mode selection timed out." }),
        signal: AbortSignal.timeout(2_000),
      }).catch(() => {})
    }
  }
}

async function pickMode(
  ctx: Plugin.Context,
  localService: LocalServiceSource | undefined,
  sessionID: string,
  agent: string,
  modes: AcpSessionModes,
  timeoutMs: number,
  pollMs: number,
): Promise<PickResult> {
  const native = await pickModeViaNativeForm(ctx, sessionID, agent, modes, timeoutMs)
  if (native.status !== "unsupported") return native
  return pickModeViaHttpForm(ctx, localService, sessionID, agent, modes, timeoutMs, pollMs)
}

/**
 * Run `/<server>:mode [mode]` in a session: switch to the named mode, or ask which one with a form. The choice also
 * applies to ACP sessions the conversation opens later, until it is changed again.
 */
export async function runModeCommand(input: {
  ctx: Plugin.Context
  manager: AcpServerManager
  server: string
  sessionID: string
  text: string
  localService?: LocalServiceSource
  timeoutMs?: number
  pollMs?: number
}) {
  const { ctx, manager, server, sessionID } = input
  const state = manager.get(server)
  if (!state) throw new Error(`ACP server "${server}" is no longer configured.`)
  const agent = agentName(state.config)
  const modes = await manager.loadSessionModes(server, sessionID)
  if (!modes?.availableModes.length) throw new Error(`${agent} has not reported any session modes yet. Send it a message first.`)
  const typed = input.text.trim()
  let modeId: string | undefined
  if (typed) {
    modeId = findMode(modes, typed)?.id
    if (!modeId) {
      throw new Error(`${agent} has no mode "${typed}". Available: ${modes.availableModes.map((mode) => mode.id).join(", ")}`)
    }
  } else {
    const picked = await pickMode(
      ctx,
      input.localService,
      sessionID,
      agent,
      modes,
      input.timeoutMs ?? FORM_TIMEOUT_MS,
      input.pollMs ?? FORM_POLL_MS,
    )
    if (picked.status === "unsupported") {
      const current = modes.currentModeId ?? "unknown"
      const available = modes.availableModes.map((mode) => mode.id).join(", ")
      throw new Error(
        `Current ${agent} mode: ${current}. Pass a mode to switch (e.g. /${server}:${MODE_COMMAND} ${modes.availableModes[0]!.id}). Available: ${available}`,
      )
    }
    if (picked.status !== "picked") return
    modeId = picked.modeId
  }
  await manager.setSessionMode(server, sessionID, modeId)
}
