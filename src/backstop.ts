import type { Plugin } from "@opencode/plugin"
import { Rpc } from "@opencode/plugin/rpc"

// Match opencode-backstop/rpc without depending on the optional plugin package.
const backstop = Rpc.define({
  id: "backstop",
  methods: {
    acpSession: {
      input: {
        type: "object",
        properties: { sessionID: { type: "string" } },
        required: ["sessionID"],
        additionalProperties: false,
      },
      output: {
        type: "object",
        properties: { active: { type: "boolean" }, skill: { type: "string" } },
        required: ["active"],
        additionalProperties: false,
      },
    },
  },
  events: {},
})

export type BackstopSession = (sessionID: string) => Promise<{ active: boolean; skill?: string }>

export function backstopSession(ctx: Plugin.Context): BackstopSession {
  const rpc = typeof ctx.rpc === "function" ? ctx.rpc(backstop) : undefined
  return async (sessionID) => {
    const result = await rpc?.acpSession({ sessionID }).catch(() => undefined)
    if (!result || typeof result !== "object" || !("active" in result) || result.active !== true) {
      return { active: false }
    }
    const skill = "skill" in result && typeof result.skill === "string" ? result.skill : undefined
    return { active: true, skill }
  }
}
