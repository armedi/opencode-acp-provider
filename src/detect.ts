import { accessSync, constants, readFileSync, realpathSync, statSync } from "node:fs"
import { posix, win32 } from "node:path"
import type { AcpServerConfig } from "./server-manager.ts"

/** What detection reads from the machine, so tests can supply their own. */
export interface DetectEnv {
  platform: NodeJS.Platform
  path: string
  /** True for a file the current user may run. */
  isExecutable: (file: string) => boolean
  /** The file behind any symlinks. */
  realPath: (file: string) => string
  readJson: (file: string) => unknown
}

interface KnownAgent {
  id: string
  name: string
  /** Executable name on PATH. */
  bin: string
  args: string[]
  /** npm package that provides `bin`, so a Windows `.cmd` shim can be run as `node <entry>`. */
  npm?: string
  /** Where the real executable must live (with `/` separators), for a name other programs use too. */
  installedIn?: RegExp
}

/**
 * Agents with an ACP mode that are found by name. Command Code is left out: its `cmd` collides with cmd.exe on
 * Windows and with unrelated tools elsewhere, so it stays an explicit server entry.
 */
const KNOWN_AGENTS: KnownAgent[] = [
  { id: "claude", name: "Claude Code (ACP)", bin: "claude-agent-acp", args: [], npm: "@agentclientprotocol/claude-agent-acp" },
  { id: "codex", name: "Codex (ACP)", bin: "codex-acp", args: [], npm: "@agentclientprotocol/codex-acp" },
  { id: "agy", name: "Antigravity (ACP)", bin: "agy", args: ["acp", "--process-per-session"] },
  {
    id: "grok",
    name: "Grok (ACP)",
    bin: "grok",
    args: ["agent", "stdio"],
    npm: "@xai-official/grok",
    // Debian packages an unrelated log parser as /usr/bin/grok.
    installedIn: /\/(?:\.grok|@xai-official\/grok[^/]*)\//,
  },
]

export function defaultDetectEnv(): DetectEnv {
  return {
    platform: process.platform,
    path: process.env.PATH ?? process.env.Path ?? "",
    isExecutable: (file) => {
      try {
        if (!statSync(file).isFile()) return false
        accessSync(file, process.platform === "win32" ? constants.F_OK : constants.X_OK)
        return true
      } catch {
        return false
      }
    },
    realPath: (file) => {
      try {
        return realpathSync(file)
      } catch {
        return file
      }
    },
    readJson: (file) => {
      try {
        return JSON.parse(readFileSync(file, "utf8"))
      } catch {
        return undefined
      }
    },
  }
}

/** A Windows path with a drive letter or a UNC share; `\tools` is relative to the current drive. */
const FULL_WINDOWS_PATH = /^(?:[a-z]:[\\/]|[\\/]{2}[^\\/]+[\\/][^\\/]+)/i

/**
 * PATH directories in order. Only fully qualified ones count: a relative entry would resolve against the service's
 * working directory (or drive) here but against the session's when the agent is spawned, so they could name
 * different files.
 */
function pathDirs(env: DetectEnv) {
  const windows = env.platform === "win32"
  const dirs: string[] = []
  for (const raw of env.path.split(windows ? win32.delimiter : posix.delimiter)) {
    // Windows allows a PATH entry wrapped in quotes.
    const dir = windows ? raw.trim().replace(/^"(.*)"$/, "$1") : raw
    if (!dir || !(windows ? FULL_WINDOWS_PATH.test(dir) : posix.isAbsolute(dir))) continue
    if (!dirs.includes(dir)) dirs.push(dir)
  }
  return dirs
}

/**
 * `dir` with `parts` appended. The PATH directory is kept as written rather than normalized, so `..` after a
 * symlink resolves on the file system the way the shell would.
 */
function inDir(env: DetectEnv, dir: string, ...parts: string[]) {
  const separator = env.platform === "win32" ? "\\" : "/"
  const path = env.platform === "win32" ? win32 : posix
  const trimmed = dir.replace(env.platform === "win32" ? /[\\/]+$/ : /\/+$/, "")
  return `${trimmed}${separator}${path.join(...parts)}`
}

function isInstalledIn(env: DetectEnv, agent: KnownAgent, executable: string) {
  return !agent.installedIn || agent.installedIn.test(env.realPath(executable).replaceAll("\\", "/"))
}

/**
 * The launch for `agent` from the first PATH directory that provides it: the executable itself, or on Windows an
 * npm `.cmd` shim, which cannot be spawned without a shell, run as `node <entry>` the way the shim would, preferring
 * the `node.exe` next to the shim as the shim does.
 */
function findAgent(env: DetectEnv, agent: KnownAgent, dirs: string[]) {
  const node = () => dirs.map((dir) => inDir(env, dir, "node.exe")).find(env.isExecutable)
  for (const dir of dirs) {
    const executable = inDir(env, dir, env.platform === "win32" ? `${agent.bin}.exe` : agent.bin)
    if (env.isExecutable(executable) && isInstalledIn(env, agent, executable)) return [executable]
    if (env.platform !== "win32" || !agent.npm || !env.isExecutable(inDir(env, dir, `${agent.bin}.cmd`))) continue
    const packageParts = ["node_modules", ...agent.npm.split("/")]
    const manifest = env.readJson(inDir(env, dir, ...packageParts, "package.json")) as { bin?: unknown } | undefined
    const bin = typeof manifest?.bin === "string" ? manifest.bin : (manifest?.bin as Record<string, unknown> | undefined)?.[agent.bin]
    if (typeof bin !== "string") continue
    const entry = inDir(env, dir, ...packageParts, bin)
    const runtime = [inDir(env, dir, "node.exe")].find(env.isExecutable) ?? node()
    if (env.isExecutable(entry) && runtime) return [runtime, entry]
  }
  return undefined
}

/** ACP agents installed on this machine, as server entries with default settings. */
export function detectAgents(env: DetectEnv = defaultDetectEnv()): AcpServerConfig[] {
  const dirs = pathDirs(env)
  const found: AcpServerConfig[] = []
  for (const agent of KNOWN_AGENTS) {
    const launch = findAgent(env, agent, dirs)
    if (launch) found.push({ id: agent.id, name: agent.name, command: [...launch, ...agent.args] })
  }
  return found
}

/**
 * The servers to run: the configured ones, plus detected agents when `autoDetect` is on. It is on by default only
 * when no servers are configured, so an explicit list keeps working as written. A configured id wins over a
 * detected agent with the same id; an entry without an id or command, which the manager skips, claims nothing.
 */
export function resolveServers(
  configured: AcpServerConfig[] | undefined,
  autoDetect: boolean | undefined,
  detect: () => AcpServerConfig[] = detectAgents,
): AcpServerConfig[] {
  const listed = Array.isArray(configured) ? configured : []
  const explicit = listed.filter((server) => server?.id && server.command)
  if (!(autoDetect ?? listed.length === 0)) return explicit
  const taken = new Set(explicit.map((server) => server.id))
  return [...explicit, ...detect().filter((server) => !taken.has(server.id))]
}
