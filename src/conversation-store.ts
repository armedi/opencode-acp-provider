import type { ConversationStore } from "./history.ts"
import type { LocalService } from "./steering.ts"
import { basicAuth } from "./util.ts"

const TIMEOUT_MS = 2_000
const RECENT_MESSAGES = 100
const TURN_TYPES = new Set(["user", "synthetic", "skill", "assistant"])

/** Stored messages of the OpenCode server hosting this plugin, over its local HTTP API; plugins have no other lookup. */
export function createConversationStore(options: {
  localService: () => Promise<LocalService | undefined>
  directory: string
}): ConversationStore {
  const request = async (path: string) => {
    const service = await options.localService()
    if (!service) return undefined
    return await fetch(`${service.url.replace(/\/+$/, "")}/api/session/${path}`, {
      headers: {
        authorization: basicAuth(service.password),
        "x-opencode-directory": encodeURIComponent(options.directory),
      },
      signal: AbortSignal.timeout(TIMEOUT_MS),
    })
  }
  return {
    async exists(sessionID, messageID) {
      const response = await request(`${encodeURIComponent(sessionID)}/message/${encodeURIComponent(messageID)}`)
      if (!response) return undefined
      const body = (await response.json().catch(() => undefined)) as { _tag?: unknown } | undefined
      if (response.ok) return true
      // Another 404, such as an unknown route or session, says nothing about the message.
      return response.status === 404 && body?._tag === "MessageNotFoundError" ? false : undefined
    },
    async replied(sessionID, messageID) {
      const response = await request(`${encodeURIComponent(sessionID)}/message?order=desc&limit=${RECENT_MESSAGES}`)
      if (!response?.ok) return undefined
      const { data } = (await response.json()) as { data?: Array<{ id?: unknown; type?: unknown }> }
      const position = data?.findIndex(({ id }) => id === messageID) ?? -1
      if (position < 0) return undefined
      // Newest first. Model switches, shell commands and the like can sit between a message and its reply.
      const next = data!.slice(0, position).reverse().find(({ type }) => typeof type === "string" && TURN_TYPES.has(type))
      return next?.type === "assistant"
    },
  }
}
