import { randomUUID } from "node:crypto"
import type { Plugin } from "@opencode/plugin"
import type { AcpSessionModes } from "./acp-client.ts"
import type { AcpServerManager } from "./server-manager.ts"
import { agentName } from "./util.ts"

/** The OpenCode command name, per server, that shows and switches the session mode. */
export const MODE_COMMAND = "mode"

const FORM_TIMEOUT_MS = 10 * 60_000

/** Match a typed mode against the agent's modes by id or name, ignoring case. */
export function findMode(modes: AcpSessionModes, typed: string) {
  const wanted = typed.trim().toLowerCase()
  return modes.availableModes.find((mode) => mode.id.toLowerCase() === wanted || mode.name.toLowerCase() === wanted)
}

/**
 * Ask for a mode with a native session form. Resolves to the picked mode id, or undefined when the form is dismissed
 * or the host has no forms.
 */
async function pickMode(ctx: Plugin.Context, sessionID: string, agent: string, modes: AcpSessionModes) {
  const form = (ctx.session as { form?: { create?: Function; cancel?: Function } }).form
  if (typeof form?.create !== "function" || typeof ctx.event?.subscribe !== "function") return undefined
  const formID = `frm_${randomUUID()}`
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), FORM_TIMEOUT_MS)
  timer.unref?.()
  // Subscribe before creating: a client can answer as soon as the form exists.
  const events = ctx.event.subscribe({ types: ["form.replied", "form.cancelled"], signal: controller.signal } as never)
  const settled = (async () => {
    try {
      for await (const event of events as AsyncIterable<{ type: string; data?: { id?: string; answer?: Record<string, unknown> } }>) {
        if (event.data?.id !== formID) continue
        if (event.type !== "form.replied") return undefined
        const value = event.data.answer?.mode
        return typeof value === "string" ? value : undefined
      }
    } catch {
      // Aborted or the stream closed.
    }
    return undefined
  })()
  try {
    await form.create({
      id: formID,
      sessionID,
      title: `${agent} mode`,
      metadata: { kind: "acp-mode" },
      fields: [{
        key: "mode",
        title: "Mode",
        description: `Current: ${modes.availableModes.find((mode) => mode.id === modes.currentModeId)?.name ?? modes.currentModeId ?? "unknown"}`,
        type: "string",
        options: modes.availableModes.map((mode) => ({ label: mode.name, value: mode.id, description: mode.description ?? "" })),
        custom: false,
        required: true,
      }],
    })
    return await settled
  } finally {
    clearTimeout(timer)
    controller.abort()
  }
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
}) {
  const { ctx, manager, server, sessionID } = input
  const state = manager.get(server)
  if (!state) throw new Error(`ACP server "${server}" is no longer configured.`)
  const agent = agentName(state.config)
  const modes = manager.sessionModes(server, sessionID)
  if (!modes) throw new Error(`${agent} has not reported any session modes yet. Send it a message first.`)
  const typed = input.text.trim()
  let modeId: string | undefined
  if (typed) {
    modeId = findMode(modes, typed)?.id
    if (!modeId) {
      throw new Error(`${agent} has no mode "${typed}". Available: ${modes.availableModes.map((mode) => mode.id).join(", ")}`)
    }
  } else {
    modeId = await pickMode(ctx, sessionID, agent, modes)
    if (!modeId) return
  }
  if (modeId !== modes.currentModeId) await manager.setSessionMode(server, sessionID, modeId)
}
