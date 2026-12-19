import type { Plugin } from "@opencode/plugin"
import type { AcpCommand } from "./acp-client.ts"
import type { AcpServerManager, LogFn } from "./server-manager.ts"
import { followSkillUpdates } from "./skills.ts"
import { agentName, errorMessage } from "./util.ts"
import { MODE_COMMAND, runModeCommand, type LocalServiceSource } from "./modes.ts"

/**
 * Exposes the slash commands an ACP agent advertises as OpenCode commands.
 *
 * ACP has no "execute command" method: a slash command is prompt text the agent
 * intercepts, so forwarding `/<name> <args>` as a prompt is the whole
 * implementation. Names are namespaced by server (`claude:review`) because
 * commands belong to the agent, not to one of its models.
 */
export interface AcpCommandBridge {
  /** Re-register the commands after one server advertised a new list, or all of them. */
  sync: (server?: string) => Promise<void>
  close: () => Promise<void>
}

export interface CommandBridgeOptions {
  ctx: Plugin.Context
  manager: AcpServerManager
  /** ACP server behind an OpenCode provider id, or undefined for other providers. */
  serverForProvider: (providerID: string) => string | undefined
  log: LogFn
  /** Local OpenCode service for creating forms when `ctx.session.form` is unavailable. */
  localService?: LocalServiceSource
}

interface RegisteredCommand {
  name: string
  description?: string
  local?: "mode"
}

/** Plugin storage key for the last command lists the agents advertised. */
export const COMMAND_CACHE_KEY = "commands.v1"

export async function createCommandBridge(options: CommandBridgeOptions): Promise<AcpCommandBridge> {
  const { ctx, manager, serverForProvider, log, localService } = options
  // Seeded from the previous run so the commands are registered while the
  // plugin is still in setup. See `readCache`.
  const commands = await readCache(ctx, manager, log)

  let closed = false
  // Updates arrive as agents send them; serialize so rebuilds cannot interleave.
  let queue: Promise<void> = Promise.resolve()

  const rebuild = async (server?: string) => {
    if (closed) return
    // Read on every rebuild: OpenCode discovers skills in the background, so a
    // set captured during setup is missing most of them.
    const skills = await skillDescriptions(ctx, log)
    let changed = false
    for (const [id, state] of manager.servers) {
      if (server && id !== server) continue
      if (state.config.disabled) continue
      // Not reported yet: keep the cached list until the agent sends its own.
      if (state.commands === undefined && !state.modes) continue
      const hasModes = Boolean(state.modes)
      const advertised = state.commands === undefined
        ? (commands.get(id) ?? []).filter((command) => !command.local)
        : forwardable(state.commands, skills, hasModes)
      const forwarded = hasModes
        ? [modeCommand(state.config), ...advertised.filter((command) => command.name !== MODE_COMMAND)]
        : advertised
      const previous = commands.get(id)
      if (forwarded.length) {
        commands.set(id, forwarded)
        if (!previous || !sameRegistered(previous, forwarded)) changed = true
      } else if (previous) {
        commands.delete(id)
        changed = true
      }
    }
    // Reloading republishes the registry, so skip it when nothing moved.
    if (!changed) return
    await ctx.command.reload()
    const cache: Record<string, Array<Record<string, string>>> = Object.fromEntries(
      [...commands].map(([id, list]) => [
        id,
        list.map(({ name, description, local }): Record<string, string> => ({
          name,
          ...(description !== undefined ? { description } : {}),
          ...(local ? { local } : {}),
        })),
      ]),
    )
    await ctx.storage.set(COMMAND_CACHE_KEY, cache).catch((error) => {
      log("warn", `could not cache ACP commands: ${errorMessage(error)}`)
    })
  }

  /**
   * A command can be typed in a session that is not on the server that
   * advertised it, because the command list is per location rather than per
   * model. Refuse rather than send the text to an agent that has no such
   * command.
   */
  const assertSessionServer = async (server: string, name: string, sessionID: string) => {
    const state = manager.get(server)
    if (!state) throw new Error(`ACP server "${server}" is no longer configured.`)
    const agent = agentName(state.config)
    const session = await ctx.session.get({ sessionID })
    const providerID = session.model?.providerID
    if (!providerID || serverForProvider(providerID) !== server) {
      throw new Error(
        `/${server}:${name} belongs to ${agent}, but this session is using ` +
          `${providerID ?? "no model"}. Switch the session to ${agent} to run it.`,
      )
    }
  }

  const forward = async (input: {
    server: string
    name: string
    sessionID: string
    text: string
    delivery: "steer" | "queue"
  }) => {
    await assertSessionServer(input.server, input.name, input.sessionID)

    const text = input.text.trim()
    await ctx.session.prompt({
      sessionID: input.sessionID,
      text: text ? `/${input.name} ${text}` : `/${input.name}`,
      delivery: input.delivery,
    })
  }

  const registration = await ctx.command.transform((editor) => {
    for (const [server, list] of commands) {
      for (const command of list) {
        if (command.local === "mode") {
          editor.add({
            name: `${server}:${command.name}`,
            description: command.description,
            execute: async ({ sessionID, prompt }) => {
              await assertSessionServer(server, command.name, sessionID)
              await runModeCommand({
                ctx,
                manager,
                server,
                sessionID,
                text: typeof prompt.text === "string" ? prompt.text : "",
                localService,
              })
            },
          })
          continue
        }
        editor.add({
          name: `${server}:${command.name}`,
          description: command.description,
          execute: async ({ sessionID, prompt, delivery }) => {
            await forward({
              server,
              name: command.name,
              sessionID,
              text: typeof prompt.text === "string" ? prompt.text : "",
              delivery,
            })
          },
        })
      }
    }
  })

  const sync = (server?: string) => {
    const next = queue.then(() => rebuild(server)).catch((error) => {
      log("warn", `could not refresh ACP commands: ${errorMessage(error)}`)
    })
    queue = next
    return next
  }

  // The skill filter changes as OpenCode discovers skills, which it finishes
  // while this plugin is still starting up.
  const watcher = followSkillUpdates(ctx, sync)
  await rebuild()
  watcher.settle()

  return {
    sync,
    close: async () => {
      closed = true
      watcher.dispose()

      await queue.catch(() => {})
      await registration.dispose().catch(() => {})
    },
  }
}

/**
 * The command lists stored by the previous run, for servers still configured.
 *
 * Agents start in the background, so their commands normally arrive after
 * setup. OpenCode 2.3 publishes a command change made after setup without a
 * location, and clients only refetch commands for a location-scoped
 * `command.updated`. So a client already connected never sees late commands.
 * Changes made during setup are batched and published with the location, so
 * registering the last known lists here reaches every client. The agent's
 * own list then replaces the cached one, which costs nothing when it is
 * unchanged, the usual case.
 */
async function readCache(
  ctx: Plugin.Context,
  manager: AcpServerManager,
  log: LogFn,
): Promise<Map<string, RegisteredCommand[]>> {
  const commands = new Map<string, RegisteredCommand[]>()
  let stored: unknown
  try {
    stored = await ctx.storage.get(COMMAND_CACHE_KEY)
  } catch (error) {
    log("warn", `could not read cached ACP commands: ${errorMessage(error)}`)
    return commands
  }
  if (!stored || typeof stored !== "object" || Array.isArray(stored)) return commands
  for (const [id, list] of Object.entries(stored)) {
    const state = manager.get(id)
    if (!state || state.config.disabled || !Array.isArray(list)) continue
    const valid = list.flatMap((entry): RegisteredCommand[] => {
      if (!entry || typeof entry !== "object") return []
      const { name, description, local } = entry as { name?: unknown; description?: unknown; local?: unknown }
      if (typeof name !== "string" || !name) return []
      return [{
        name,
        ...(typeof description === "string" ? { description } : {}),
        ...(local === "mode" ? { local: "mode" as const } : {}),
      }]
    })
    if (valid.length) commands.set(id, valid)
  }
  return commands
}

/** Whether the registered set for one server already matches a rebuilt one. */
function sameRegistered(left: RegisteredCommand[], right: RegisteredCommand[]) {
  if (left.length !== right.length) return false
  return left.every((command, index) => {
    const other = right[index]
    return command.name === other.name && command.description === other.description && command.local === other.local
  })
}

/**
 * Drop commands that only restate a skill OpenCode already has. Agents raise
 * their own skills to slash commands, so without this the palette fills with a
 * second copy of every skill.
 */
/** Handled by this plugin rather than forwarded, so it replaces an agent command of the same name. */
function modeCommand(config: Parameters<typeof agentName>[0]): RegisteredCommand {
  return {
    name: MODE_COMMAND,
    description: `Show or switch the ${agentName(config)} session mode, such as plan or accept edits`,
    local: "mode",
  }
}

function forwardable(commands: AcpCommand[], skills: Set<string>, excludeMode: boolean) {
  const seen = new Set<string>(excludeMode ? [MODE_COMMAND] : [])
  const forwarded: RegisteredCommand[] = []
  for (const command of commands) {
    if (seen.has(command.name)) continue
    if (isSkill(command, skills)) continue
    seen.add(command.name)
    const hint = command.hint ? `usage: ${command.hint}` : ""
    const description = [command.description?.trim(), hint].filter(Boolean).join(" ")
    forwarded.push({ name: command.name, ...(description ? { description } : {}) })
  }
  return forwarded
}

/**
 * Whether this command duplicates a skill, decided by reading OpenCode's skill
 * registry rather than by keeping a list of names.
 *
 * Agents that mark skills structurally are taken at their word: `cmd` uses a
 * `skill:` prefix and codex a `$` sigil. For the rest, a command is a skill when
 * its description says the same thing as a registered skill's, because some
 * agents advertise a skill under a plain name. Agents append where the skill came
 * from (`(user)`, `(claude.ai sync)`) to that description, so a trailing
 * parenthetical is ignored.
 */
function isSkill(command: AcpCommand, skills: Set<string>) {
  if (/^(skill:|\$)/i.test(command.name)) return true
  const description = normalizeDescription(command.description)
  return description ? skills.has(description) : false
}

/** Normalized descriptions of the skills OpenCode has registered. */
async function skillDescriptions(ctx: Plugin.Context, log: LogFn): Promise<Set<string>> {
  const descriptions = new Set<string>()
  try {
    const { data } = await ctx.skill.list()
    for (const skill of data as ReadonlyArray<{ description?: unknown }>) {
      const description = normalizeDescription(skill.description)
      if (description) descriptions.add(description)
    }
  } catch (error) {
    log(
      "warn",
      `could not read OpenCode skills, so ACP commands may repeat them: ${errorMessage(error)}`,
    )
  }
  return descriptions
}

/** Compare prose without the agent's provenance suffix, case, or punctuation. */
function normalizeDescription(description: unknown) {
  if (typeof description !== "string") return ""
  return description
    .trim()
    .replace(/\s*\([^()]*\)\s*$/, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "")
}
