import { Rpc } from "@opencode/plugin/rpc"

/** A conversation's ACP status, for GUI clients such as a composer pill. */
export interface AcpSessionState {
  sessionID: string
  /** The ACP server behind the session's model, or null when it is not an ACP model. */
  server: string | null
  agent: string | null
  connected: boolean
  busy: boolean
  modes: { currentModeId?: string; availableModes: Array<{ id: string; name: string; description?: string }> } | null
  context: { used: number; size?: number } | null
}

const modeSchema = {
  type: "object",
  properties: {
    id: { type: "string" },
    name: { type: "string" },
    description: { type: "string" },
  },
  required: ["id", "name"],
  additionalProperties: false,
} as const

const stateSchema = {
  type: "object",
  properties: {
    sessionID: { type: "string" },
    server: { type: ["string", "null"] },
    agent: { type: ["string", "null"] },
    connected: { type: "boolean" },
    busy: { type: "boolean" },
    modes: {
      anyOf: [
        {
          type: "object",
          properties: {
            currentModeId: { type: "string" },
            availableModes: { type: "array", items: modeSchema },
          },
          required: ["availableModes"],
          additionalProperties: false,
        },
        { type: "null" },
      ],
    },
    context: {
      anyOf: [
        {
          type: "object",
          properties: { used: { type: "number" }, size: { type: "number" } },
          required: ["used"],
          additionalProperties: false,
        },
        { type: "null" },
      ],
    },
  },
  required: ["sessionID", "server", "agent", "connected", "busy", "modes", "context"],
  additionalProperties: false,
} as const

const sessionInput = {
  type: "object",
  properties: { sessionID: { type: "string" } },
  required: ["sessionID"],
  additionalProperties: false,
} as const

export const AcpProviderRpc = Rpc.define({
  id: "acp-provider",
  methods: {
    getState: { input: sessionInput, output: stateSchema },
    setMode: {
      input: {
        type: "object",
        properties: { sessionID: { type: "string" }, mode: { type: "string" } },
        required: ["sessionID", "mode"],
        additionalProperties: false,
      },
      output: stateSchema,
    },
  },
  events: {
    stateChanged: { schema: stateSchema },
  },
})
