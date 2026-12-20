import type { Plugin } from "@opencode/plugin"

/** The MCP tool shape `mcp-server.ts` serves. */
export interface AutomationTool {
  name: string
  description: string
  inputSchema: Record<string, unknown>
  call: (args: any, signal: AbortSignal) => Promise<unknown>
}

type RequestOptions = { signal?: AbortSignal }
type AutomationApi = {
  create: (input: any, options?: RequestOptions) => Promise<any>
  list: (input?: any, options?: RequestOptions) => Promise<any>
  delete: (input: any, options?: RequestOptions) => Promise<any>
}

export const AUTOMATION_TOOLS = ["automation_create", "automation_list", "automation_delete"] as const

export const AUTOMATION_INSTRUCTION =
  "Never wait inside a turn for long work: first schedule a check-in with `automation_create` ({ delay, prompt }); once it succeeds, start the work in the background and end the turn. If scheduling fails, automations are off here, so keep the work short or tell the user. A turn that waits is cut off at the prompt timeout."

const MIN_DELAY_MS = 10_000

/** Parse "90 seconds", "10 minutes", "2h", "1.5 hours" and similar into milliseconds. */
export function parseDelay(value: string): number {
  const match = /^(?:in\s+)?(\d+(?:\.\d+)?)\s*(s|secs?|seconds?|m|mins?|minutes?|h|hrs?|hours?|d|days?)$/i.exec(value.trim())
  if (!match) throw new Error(`Invalid delay "${value}": use e.g. "90 seconds", "10 minutes", "2 hours"`)
  const unit = match[2]!.toLowerCase()[0]
  const scale = unit === "s" ? 1_000 : unit === "m" ? 60_000 : unit === "h" ? 3_600_000 : 86_400_000
  const ms = Math.round(Number(match[1]) * scale)
  if (ms < MIN_DELAY_MS) throw new Error("delay must be at least 10 seconds")
  return ms
}

const nonEmpty = (value: unknown) => (typeof value === "string" && value.trim() ? value.trim() : undefined)
const unwrap = (value: any) => (value && typeof value === "object" && "data" in value ? value.data : value)

const objectSchema = (properties: Record<string, unknown>, required: string[] = []) => ({
  type: "object",
  properties,
  ...(required.length ? { required } : {}),
  additionalProperties: false,
})
const stringSchema = (description: string) => ({ type: "string", description })

/** Build a trigger from exactly one of delay, at, every or cron. `delay` becomes an absolute `at`, which every host accepts. */
export function triggerOf(args: Record<string, unknown>, now = Date.now()) {
  const kinds = (["delay", "at", "every", "cron"] as const).filter((key) => nonEmpty(args[key]))
  if (kinds.length !== 1) throw new Error("automation_create needs exactly one of delay, at, every, or cron")
  const kind = kinds[0]!
  const value = nonEmpty(args[kind])!
  const tz = nonEmpty(args.tz)
  const trigger: Record<string, string> =
    kind === "delay"
      ? { type: "at", at: new Date(now + parseDelay(value)).toISOString() }
      : kind === "at"
        ? { type: "at", at: value }
        : kind === "every"
          ? { type: "every", every: value }
          : { type: "cron", cron: value }
  if (tz && kind !== "delay") trigger.tz = tz
  return trigger
}

/**
 * Tools that let an ACP agent schedule a prompt back into its own OpenCode session, so long work can run in the
 * background while the turn ends instead of holding the turn open until the prompt timeout cuts it off. Only prompt
 * actions are offered: a shell action would run outside the agent's own approval flow.
 */
export function automationTools(ctx: Plugin.Context, sessionKey: string): AutomationTool[] {
  const automation = (ctx as { experimental?: { automation?: Partial<AutomationApi> } }).experimental?.automation
  if (
    typeof automation?.create !== "function" ||
    typeof automation.list !== "function" ||
    typeof automation.delete !== "function"
  ) {
    return []
  }
  const api = automation as AutomationApi
  const ownIds = async (signal?: AbortSignal) => {
    const listed = unwrap(await api.list({ sessionID: sessionKey }, { signal }))
    return new Set((Array.isArray(listed) ? listed : []).map((item: any) => item?.id).filter(Boolean))
  }

  return [
    {
      name: "automation_create",
      description: [
        "Schedule a prompt back into this session instead of waiting inside a turn.",
        'Typical use: call automation_create({ delay: "10 minutes", prompt: "Check job.log and continue the task" }) first; once it succeeds, start the long job in the background (for example `nohup cmd > job.log 2>&1 &`) and end your turn.',
        "It fails where automations are turned off.",
        "When the trigger fires, the prompt arrives in this session as a new message and you continue from there.",
        "Pass exactly one of delay, at, every, or cron. Delete a repeating one with automation_delete, or set expires.",
      ].join(" "),
      inputSchema: objectSchema(
        {
          prompt: stringSchema("Message sent to this session when the trigger fires."),
          delay: stringSchema('Fire once after this long, e.g. "90 seconds", "10 minutes", "2 hours". At least 10 seconds.'),
          at: stringSchema("Fire once at this time: ISO 8601 with an offset, e.g. 2026-12-20T18:30:00+08:00."),
          every: stringSchema('Repeat at this interval, e.g. "15 minutes".'),
          cron: stringSchema("Repeat on a 5-field cron expression."),
          tz: stringSchema("IANA time zone for at without an offset, or for cron, e.g. Asia/Taipei."),
          name: stringSchema("Short label shown in automation lists."),
          expires: stringSchema("Stop a repeating automation after this time (ISO 8601)."),
        },
        ["prompt"],
      ),
      call: async (args, signal) => {
        const prompt = nonEmpty(args?.prompt)
        if (!prompt) throw new Error("automation_create requires a prompt")
        const trigger = triggerOf(args ?? {})
        const caller = (await ctx.session.get({ sessionID: sessionKey as never }).catch(() => undefined)) as any
        const directory = caller?.location?.directory ?? caller?.directory
        const expires = nonEmpty(args?.expires)
        // An interrupted turn must not leave a schedule behind.
        signal.throwIfAborted()
        const created = await api.create({
          name: nonEmpty(args?.name) ?? `wake: ${prompt.slice(0, 48)}`,
          trigger,
          action: { type: "prompt", prompt, to: { session: sessionKey } },
          sessionID: sessionKey,
          ...(directory ? { directory } : {}),
          ...(expires ? { expires } : {}),
        }, { signal })
        return unwrap(created)
      },
    },
    {
      name: "automation_list",
      description: "List the automations this session created. Mirrors experimental.automation.list.",
      inputSchema: objectSchema({}),
      call: async (_args, signal) => unwrap(await api.list({ sessionID: sessionKey }, { signal })),
    },
    {
      name: "automation_delete",
      description: "Delete an automation this session created, by id (aut_...).",
      inputSchema: objectSchema({ automationID: stringSchema("Automation id returned by automation_create.") }, ["automationID"]),
      call: async (args, signal) => {
        const automationID = nonEmpty(args?.automationID)
        if (!automationID) throw new Error("automation_delete requires an automationID")
        if (!(await ownIds(signal)).has(automationID)) {
          throw new Error(`Automation ${automationID} was not created by this session`)
        }
        signal.throwIfAborted()
        await api.delete({ automationID }, { signal })
        return { automationID, deleted: true }
      },
    },
  ]
}
