import { accessSync, constants, readFileSync, statSync } from "node:fs"
import { join } from "node:path"
import type { AcpServerConfig } from "./server-manager.ts"

/** What detection reads from the machine, so tests can supply their own. */
export interface DetectEnv {
  platform: NodeJS.Platform
  path: string
  /** True for a file the current user may run. */
  isExecutable: (file: string) => boolean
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
}

/**
 * Agents with an ACP mode that are found by name. Command Code is left out: its `cmd` collides with cmd.exe on
 * Windows and with unrelated tools elsewhere, so it stays an explicit server entry.
 */
const KNOWN_AGENTS: KnownAgent[] = [
  { id: "claude", name: "Claude Code (ACP)", bin: "claude-agent-acp", args: [], npm: "@agentclientprotocol/claude-agent-acp" },
  { id: "codex", name: "Codex (ACP)", bin: "codex-acp", args: [], npm: "@agentclientprotocol/codex-acp" },
  { id: "agy", name: "Antigravity (ACP)", bin: "agy", args: ["acp", "--process-per-session"] },
  { id: "grok", name: "Grok (ACP)", bin: "grok", args: ["agent", "stdio"] },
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
    readJson: (file) => {
      try {
        return JSON.parse(readFileSync(file, "utf8"))
      } catch {
        return undefined
      }
    },
  }
}

function pathDirs(env: DetectEnv) {
  return env.path.split(env.platform === "win32" ? ";" : ":").filter(Boolean)
}

/** The first `name` on PATH that can be run as is: `name.exe` on Windows, `name` elsewhere. */
function findExecutable(env: DetectEnv, name: string) {
  const file = env.platform === "win32" ? `${name}.exe` : name
  for (const dir of pathDirs(env)) {
    const candidate = join(dir, file)
    if (env.isExecutable(candidate)) return candidate
  }
  return undefined
}

/**
 * On Windows an npm-installed adapter is a `.cmd` shim, which cannot be spawned without a shell. Run its package's
 * entry script with node instead, the same launch a hand-written server entry uses there.
 */
function findNpmEntry(env: DetectEnv, agent: KnownAgent) {
  if (!agent.npm) return undefined
  const node = findExecutable(env, "node")
  if (!node) return undefined
  for (const dir of pathDirs(env)) {
    if (!env.isExecutable(join(dir, `${agent.bin}.cmd`))) continue
    const packageDir = join(dir, "node_modules", ...agent.npm.split("/"))
    const manifest = env.readJson(join(packageDir, "package.json")) as { bin?: unknown } | undefined
    const bin = typeof manifest?.bin === "string" ? manifest.bin : (manifest?.bin as Record<string, unknown> | undefined)?.[agent.bin]
    if (typeof bin !== "string") continue
    const entry = join(packageDir, bin)
    if (env.isExecutable(entry)) return [node, entry]
  }
  return undefined
}

/** ACP agents installed on this machine, as server entries with default settings. */
export function detectAgents(env: DetectEnv = defaultDetectEnv()): AcpServerConfig[] {
  const found: AcpServerConfig[] = []
  for (const agent of KNOWN_AGENTS) {
    const executable = findExecutable(env, agent.bin)
    const launch = executable ? [executable] : env.platform === "win32" ? findNpmEntry(env, agent) : undefined
    if (!launch) continue
    found.push({ id: agent.id, name: agent.name, command: [...launch, ...agent.args] })
  }
  return found
}

/**
 * The servers to run: the configured ones, plus detected agents when `autoDetect` is on. It is on by default only
 * when no servers are configured, so an explicit list keeps working as written. A configured id wins over a
 * detected agent with the same id.
 */
export function resolveServers(
  configured: AcpServerConfig[] | undefined,
  autoDetect: boolean | undefined,
  detect: () => AcpServerConfig[] = detectAgents,
): AcpServerConfig[] {
  const explicit = Array.isArray(configured) ? configured : []
  if (!(autoDetect ?? explicit.length === 0)) return explicit
  const taken = new Set(explicit.map((server) => server.id))
  return [...explicit, ...detect().filter((server) => !taken.has(server.id))]
}
