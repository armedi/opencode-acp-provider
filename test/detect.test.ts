import { expect, test } from "bun:test"
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join, win32 } from "node:path"
import { defaultDetectEnv, detectAgents, resolveServers, type DetectEnv } from "../src/detect.ts"

function env(
  platform: NodeJS.Platform,
  path: string,
  files: string[],
  json: Record<string, unknown> = {},
  links: Record<string, string> = {},
): DetectEnv {
  const present = new Set(files)
  return {
    platform,
    path,
    isExecutable: (file) => present.has(file),
    realPath: (file) => links[file] ?? file,
    readJson: (file) => json[file],
  }
}

test("finds agents on a POSIX PATH and adds each one's ACP arguments", () => {
  const found = detectAgents(env("linux", "/usr/bin:/home/me/.local/bin", [
    "/home/me/.local/bin/agy",
    "/usr/bin/claude-agent-acp",
    "/usr/bin/grok",
  ], {}, { "/usr/bin/grok": "/home/me/.grok/downloads/grok-1.0.116-linux-x86_64" }))
  expect(found).toEqual([
    { id: "claude", name: "Claude Code (ACP)", command: ["/usr/bin/claude-agent-acp"] },
    { id: "agy", name: "Antigravity (ACP)", command: ["/home/me/.local/bin/agy", "acp", "--process-per-session"] },
    { id: "grok", name: "Grok (ACP)", command: ["/usr/bin/grok", "agent", "stdio"] },
  ])
})

test("ignores relative PATH entries, which would resolve differently when the agent is spawned", () => {
  expect(detectAgents(env("linux", "tools:.:/opt/bin", ["tools/agy", "agy", "/opt/bin/codex-acp"]))).toEqual([
    { id: "codex", name: "Codex (ACP)", command: ["/opt/bin/codex-acp"] },
  ])
  expect(detectAgents(env("win32", "tools;C:\\bin", [win32.join("tools", "agy.exe"), "C:\\bin\\codex-acp.exe"]))).toEqual([
    { id: "codex", name: "Codex (ACP)", command: ["C:\\bin\\codex-acp.exe"] },
  ])
})

test("on Windows accepts drive and UNC paths but not ones relative to the current drive", () => {
  const found = detectAgents(env("win32", "\\tools;/tools;\\\\server\\share\\bin", [
    "\\tools\\agy.exe",
    "/tools\\agy.exe",
    "\\\\server\\share\\bin\\codex-acp.exe",
  ]))
  expect(found).toEqual([{ id: "codex", name: "Codex (ACP)", command: ["\\\\server\\share\\bin\\codex-acp.exe"] }])
})

test("keeps PATH directories as written: different case, and .. after a possible symlink", () => {
  expect(detectAgents(env("win32", "C:\\tools\\Bin;C:\\tools\\bin", ["C:\\tools\\bin\\agy.exe"]))[0]?.command[0])
    .toBe("C:\\tools\\bin\\agy.exe")
  expect(detectAgents(env("linux", "/opt/link/../bin/", ["/opt/link/../bin/codex-acp"]))[0]?.command[0])
    .toBe("/opt/link/../bin/codex-acp")
})

const npm = "C:\\Users\\me\\AppData\\Roaming\\npm"
const claudePackage = win32.join(npm, "node_modules", "@agentclientprotocol", "claude-agent-acp")
const claudeManifest = { [win32.join(claudePackage, "package.json")]: { bin: { "claude-agent-acp": "dist/index.js" } } }

test("on Windows runs an npm adapter's entry with node instead of its .cmd shim", () => {
  const found = detectAgents(env("win32", `C:\\Program Files\\nodejs;${npm};C:\\agy\\bin`, [
    "C:\\Program Files\\nodejs\\node.exe",
    win32.join(npm, "claude-agent-acp.cmd"),
    win32.join(claudePackage, "dist", "index.js"),
    win32.join(npm, "codex-acp.cmd"),
    "C:\\agy\\bin\\agy.exe",
  ], claudeManifest))
  expect(found).toEqual([
    { id: "claude", name: "Claude Code (ACP)", command: ["C:\\Program Files\\nodejs\\node.exe", win32.join(claudePackage, "dist", "index.js")] },
    // The codex shim has no package manifest behind it, so it is skipped rather than guessed.
    { id: "agy", name: "Antigravity (ACP)", command: ["C:\\agy\\bin\\agy.exe", "acp", "--process-per-session"] },
  ])
})

test("on Windows prefers the node.exe next to the shim, as the shim itself does", () => {
  const found = detectAgents(env("win32", `C:\\old-node;${npm}`, [
    "C:\\old-node\\node.exe",
    win32.join(npm, "node.exe"),
    win32.join(npm, "claude-agent-acp.cmd"),
    win32.join(claudePackage, "dist", "index.js"),
  ], claudeManifest))
  expect(found[0]?.command).toEqual([win32.join(npm, "node.exe"), win32.join(claudePackage, "dist", "index.js")])
})

test("on Windows takes the first PATH directory that provides the agent, and accepts quoted entries", () => {
  const found = detectAgents(env("win32", `"C:\\Program Files\\nodejs";${npm};C:\\later`, [
    "C:\\Program Files\\nodejs\\node.exe",
    win32.join(npm, "claude-agent-acp.cmd"),
    win32.join(claudePackage, "dist", "index.js"),
    "C:\\later\\claude-agent-acp.exe",
  ], claudeManifest))
  expect(found[0]?.command).toEqual(["C:\\Program Files\\nodejs\\node.exe", win32.join(claudePackage, "dist", "index.js")])
})

test("on Windows skips an npm adapter when no node.exe can run it", () => {
  const pkg = win32.join("C:\\npm", "node_modules", "@agentclientprotocol", "codex-acp")
  expect(detectAgents(env("win32", "C:\\npm", ["C:\\npm\\codex-acp.cmd", win32.join(pkg, "dist", "index.js")], {
    [win32.join(pkg, "package.json")]: { bin: "dist/index.js" },
  }))).toEqual([])
})

test("passes over a packaged log parser named grok and finds Grok Build later on PATH", () => {
  const files = ["/bin/grok", "/usr/bin/grok", "/opt/homebrew/bin/grok", "/home/me/.local/bin/grok"]
  const links = {
    "/bin/grok": "/usr/bin/grok",
    "/opt/homebrew/bin/grok": "/opt/homebrew/Cellar/grok/1.20110708.1/bin/grok",
    "/home/me/.local/bin/grok": "/home/me/.grok/downloads/grok-1.0.116-linux-x86_64",
  }
  const commands = (path: string) => detectAgents(env("linux", path, files, {}, links)).map((server) => server.command)
  expect(commands("/bin:/usr/bin:/opt/homebrew/bin:/home/me/.local/bin")).toEqual([["/home/me/.local/bin/grok", "agent", "stdio"]])
  expect(commands("/bin:/usr/bin:/opt/homebrew/bin")).toEqual([])
})

test("finds Grok Build wherever its installers put it", () => {
  for (const [bin, real] of [
    ["/opt/homebrew/bin", "/opt/homebrew/Caskroom/grok-build/1.0.116/grok"],
    ["/usr/local/bin", "/usr/local/lib/node_modules/@xai-official/grok/bin/grok-native"],
    ["/opt/tools/grok/bin", "/opt/tools/grok/bin/grok"],
    ["/usr/bin", "/opt/grok/grok"],
  ] as const) {
    const executable = `${bin}/grok`
    expect(detectAgents(env("linux", bin, [executable], {}, { [executable]: real }))[0]?.command).toEqual([executable, "agent", "stdio"])
  }
  const winget = "C:\\Users\\me\\AppData\\Local\\Microsoft\\WinGet\\Links"
  expect(detectAgents(env("win32", winget, [win32.join(winget, "grok.exe")]))[0]?.command)
    .toEqual([win32.join(winget, "grok.exe"), "agent", "stdio"])
})

test("on Windows runs the npm install of Grok Build with node", () => {
  const pkg = win32.join(npm, "node_modules", "@xai-official", "grok")
  const node = "C:\\Program Files\\nodejs\\node.exe"
  const found = detectAgents(env("win32", `${npm};C:\\Program Files\\nodejs`, [
    node,
    win32.join(npm, "grok.cmd"),
    win32.join(pkg, "bin", "grok"),
  ], { [win32.join(pkg, "package.json")]: { bin: { grok: "bin/grok" } } }))
  expect(found).toEqual([
    { id: "grok", name: "Grok (ACP)", command: [node, win32.join(pkg, "bin", "grok"), "agent", "stdio"] },
  ])
})

test("detects only when no servers are configured, unless autoDetect says otherwise", () => {
  const detected = [
    { id: "claude", command: ["claude-agent-acp"] },
    { id: "agy", command: ["agy", "acp"] },
  ]
  const configured = [{ id: "claude", command: ["/opt/claude-wrapper"] }]
  expect(resolveServers(undefined, undefined, () => detected)).toEqual(detected)
  expect(resolveServers([], undefined, () => detected)).toEqual(detected)
  expect(resolveServers(configured, undefined, () => detected)).toEqual(configured)
  expect(resolveServers([], false, () => detected)).toEqual([])
  // A configured id wins over the detected agent with the same id.
  expect(resolveServers(configured, true, () => detected)).toEqual([...configured, detected[1]!])
})

test("skips unusable server entries, which claim no id", () => {
  const detected = [{ id: "claude", command: ["claude-agent-acp"] }]
  const unusable = [null, { id: "claude" }] as never
  expect(resolveServers(unusable, true, () => detected)).toEqual(detected)
  // A list that was written, even wrongly, is not the zero-configuration case.
  expect(resolveServers(unusable, undefined, () => detected)).toEqual([])
})

test.skipIf(process.platform === "win32")("resolves a path the way the system does when a symlink comes before ..", async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "acp-detect-")))
  try {
    await mkdir(join(root, "tools", "current"), { recursive: true })
    await mkdir(join(root, "tools", "bin"))
    await writeFile(join(root, "tools", "bin", "grok"), "")
    await symlink(join(root, "tools", "current"), join(root, "link"))
    expect(defaultDetectEnv().realPath(`${root}/link/../bin/grok`)).toBe(join(root, "tools", "bin", "grok"))
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
