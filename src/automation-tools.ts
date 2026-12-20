import type { Plugin } from "@opencode/plugin"
import { errorMessage } from "./util.ts"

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

/** Same names as OpenCode's native automation tools, so the same permission rules (`automation_create`, ...) apply. */
export const AUTOMATION_TOOLS = ["automation_create", "automation_list", "automation_delete"] as const
type AutomationToolName = (typeof AUTOMATION_TOOLS)[number]

export const AUTOMATION_INSTRUCTION =
  "Never wait inside a turn for long work: schedule a check-in with `automation_create` ({ delay, prompt }) first; once it succeeds, start work that runs on its own and end the turn at once. A check-in cannot interrupt a turn that is still waiting, and a waiting turn is cut off at the prompt timeout. If the work fails to start, delete the check-in. If scheduling fails, fix the arguments the error names; fall back to short work only when it says automations are off or unavailable."

const MIN_DELAY_MS = 10_000
/** A one-off check-in further out than this is almost certainly a typo. */
const MAX_DELAY_MS = 366 * 86_400_000

/** Parse "90 seconds", "10 minutes", "2h", "1.5 hours" and similar into milliseconds. */
export function parseDelay(value: string): number {
  const match = /^(?:in\s+)?(\d+(?:\.\d+)?)\s*(s|secs?|seconds?|m|mins?|minutes?|h|hrs?|hours?|d|days?)$/i.exec(value.trim())
  if (!match) throw new Error(`Invalid delay "${value}": use e.g. "90 seconds", "10 minutes", "2 hours"`)
  const unit = match[2]!.toLowerCase()[0]
  const scale = unit === "s" ? 1_000 : unit === "m" ? 60_000 : unit === "h" ? 3_600_000 : 86_400_000
  const ms = Math.round(Number(match[1]) * scale)
  if (ms < MIN_DELAY_MS) throw new Error(`Invalid delay "${value}": it must be at least 10 seconds`)
  if (!(ms <= MAX_DELAY_MS)) throw new Error(`Invalid delay "${value}": it must be at most 366 days; use an absolute at for later dates`)
  return ms
}

/** Wait for `work`, or reject as soon as `signal` aborts, for work the caller cannot cancel itself. */
async function untilAborted<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  let stop: (() => void) | undefined
  const aborted = new Promise<never>((_resolve, reject) => {
    const abort = () => reject(signal.reason ?? new Error("aborted"))
    if (signal.aborted) return abort()
    signal.addEventListener("abort", abort, { once: true })
    stop = () => signal.removeEventListener("abort", abort)
  })
  try {
    return await Promise.race([work, aborted])
  } finally {
    stop?.()
    // Abandoned work may still fail later; that outcome no longer matters.
    work.catch(() => {})
  }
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

/**
 * Build a trigger from exactly one of delay, at, every or cron. `delay` is sent as the host's relative form
 * ("in 600000 millis"), so the host starts the clock when it validates the request rather than when the agent called.
 */
export function triggerOf(args: Record<string, unknown>) {
  const kinds = (["delay", "at", "every", "cron"] as const).filter((key) => nonEmpty(args[key]))
  if (kinds.length !== 1) throw new Error("automation_create needs exactly one of delay, at, every, or cron")
  const kind = kinds[0]!
  const value = nonEmpty(args[kind])!
  const tz = nonEmpty(args.tz)
  const trigger: Record<string, string> =
    kind === "delay"
      ? { type: "at", at: `in ${parseDelay(value)} millis` }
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

  // The plugin API skips the permission check OpenCode runs for its native tools of the same name.
  const assertAllowed = async (action: AutomationToolName, signal: AbortSignal) => {
    // A cancelled call must not raise an approval prompt.
    signal.throwIfAborted()
    try {
      const asserted = ctx.permission.assert({ sessionID: sessionKey, action, resources: ["*"], metadata: { tool: action } } as never)
      // The plugin API cannot cancel an assertion, so a pending approval prompt stays up; the call still settles now.
      await untilAborted(Promise.resolve(asserted), signal)
    } catch (error) {
      if (signal.aborted) throw error
      const detail = errorMessage(error)
      throw new Error(`Permission denied: ${action}${detail ? `: ${detail}` : ""}`)
    }
    signal.throwIfAborted()
  }
  const ownIds = async (signal: AbortSignal) => {
    const listed = unwrap(await api.list({ sessionID: sessionKey }, { signal }))
    return new Set((Array.isArray(listed) ? listed : []).map((item: any) => item?.id).filter(Boolean))
  }

  return [
    {
      name: "automation_create",
      description: [
        "Schedule a prompt back into this session instead of waiting inside a turn.",
        'Typical use: call automation_create({ delay: "10 minutes", prompt: "Check job.log and continue the task" }) first; once it succeeds, start the long job so it runs on its own (POSIX: `nohup cmd > job.log 2>&1 &`; PowerShell: `Start-Process`), then end your turn at once.',
        "The prompt arrives as a new message in this session; it cannot interrupt a turn that is still running, so do not keep waiting.",
        "If the job fails to start, delete the check-in. If this call fails, fix what the error names; automations may also be turned off here.",
        "If the call is interrupted or its reply is lost, run automation_list before retrying, since the first request may have been saved.",
        "Pass exactly one of delay, at, every, or cron. Delete a repeating one with automation_delete, or set expires.",
        "Each automation runs in the directory it was created in.",
      ].join(" "),
      inputSchema: objectSchema(
        {
          prompt: stringSchema("Message sent to this session when the trigger fires."),
          delay: stringSchema('Fire once after this long, e.g. "90 seconds", "10 minutes", "2 hours". 10 seconds to 366 days.'),
          at: stringSchema("Fire once at this time: ISO 8601 with an offset (e.g. 2026-12-20T18:30:00+08:00), or a wall-clock time read in tz, else the directory's OpenCode timezone setting, else the host's time zone."),
          every: stringSchema('Repeat at this interval, at least 1 minute, e.g. "15 minutes".'),
          cron: stringSchema("Repeat on a 5-field cron expression, at most once a minute, read in tz, else the directory's OpenCode timezone setting, else the host's time zone."),
          tz: stringSchema("IANA time zone for an at without an offset, or for cron, e.g. Asia/Taipei."),
          name: stringSchema("Short label shown in automation lists."),
          expires: stringSchema("Stop a repeating automation after this time (ISO 8601 with an offset)."),
        },
        ["prompt"],
      ),
      call: async (args, signal) => {
        const prompt = nonEmpty(args?.prompt)
        if (!prompt) throw new Error("automation_create requires a prompt")
        const trigger = triggerOf(args ?? {})
        await assertAllowed("automation_create", signal)
        const expires = nonEmpty(args?.expires)
        const created = await api.create({
          name: nonEmpty(args?.name) ?? `wake: ${prompt.slice(0, 48)}`,
          trigger,
          action: { type: "prompt", prompt, to: { session: sessionKey } },
          sessionID: sessionKey,
          ...(expires ? { expires } : {}),
        }, { signal })
        return unwrap(created)
      },
    },
    {
      name: "automation_list",
      description: "List the automations this session created, as the host returns them: an automation is missing when automations are turned off in its directory, and listing fails when they are off in this session's current directory. Mirrors experimental.automation.list.",
      inputSchema: objectSchema({}),
      call: async (_args, signal) => {
        await assertAllowed("automation_list", signal)
        return unwrap(await api.list({ sessionID: sessionKey }, { signal }))
      },
    },
    {
      name: "automation_delete",
      description: "Delete an automation this session created, by id (aut_...).",
      inputSchema: objectSchema({ automationID: stringSchema("Automation id returned by automation_create.") }, ["automationID"]),
      call: async (args, signal) => {
        const automationID = nonEmpty(args?.automationID)
        if (!automationID) throw new Error("automation_delete requires an automationID")
        await assertAllowed("automation_delete", signal)
        if (!(await ownIds(signal)).has(automationID)) {
          throw new Error(`Automation ${automationID} is not among the automations this session can manage (see automation_list)`)
        }
        signal.throwIfAborted()
        await api.delete({ automationID }, { signal })
        return { automationID, deleted: true }
      },
    },
  ]
}
