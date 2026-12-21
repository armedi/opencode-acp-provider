import { expect, test } from "bun:test"
import { join } from "node:path"
import { detectAgents, resolveServers, type DetectEnv } from "../src/detect.ts"

function env(platform: NodeJS.Platform, path: string[], files: string[], json: Record<string, unknown> = {}): DetectEnv {
  const present = new Set(files)
  return {
    platform,
    path: path.join(platform === "win32" ? ";" : ":"),
    isExecutable: (file) => present.has(file),
    readJson: (file) => json[file],
  }
}

test("finds agents on a POSIX PATH and adds each one's ACP arguments", () => {
  const found = detectAgents(env("linux", ["/usr/bin", "/home/me/.local/bin"], [
    join("/home/me/.local/bin", "agy"),
    join("/usr/bin", "claude-agent-acp"),
    join("/usr/bin", "grok"),
  ]))
  expect(found).toEqual([
    { id: "claude", name: "Claude Code (ACP)", command: [join("/usr/bin", "claude-agent-acp")] },
    { id: "agy", name: "Antigravity (ACP)", command: [join("/home/me/.local/bin", "agy"), "acp", "--process-per-session"] },
    { id: "grok", name: "Grok (ACP)", command: [join("/usr/bin", "grok"), "agent", "stdio"] },
  ])
})

test("on Windows runs an npm adapter's entry script with node instead of its .cmd shim", () => {
  const npm = "C:\\Users\\me\\AppData\\Roaming\\npm"
  const node = join("C:\\Program Files\\nodejs", "node.exe")
  const pkg = join(npm, "node_modules", "@agentclientprotocol", "claude-agent-acp")
  const found = detectAgents(env("win32", ["C:\\Program Files\\nodejs", npm, "C:\\agy\\bin"], [
    node,
    join(npm, "claude-agent-acp.cmd"),
    join(pkg, "dist", "index.js"),
    join(npm, "codex-acp.cmd"),
    join("C:\\agy\\bin", "agy.exe"),
  ], {
    [join(pkg, "package.json")]: { bin: { "claude-agent-acp": "dist/index.js" } },
  }))
  expect(found).toEqual([
    { id: "claude", name: "Claude Code (ACP)", command: [node, join(pkg, "dist/index.js")] },
    // The codex shim has no package manifest behind it, so it is skipped rather than guessed.
    { id: "agy", name: "Antigravity (ACP)", command: [join("C:\\agy\\bin", "agy.exe"), "acp", "--process-per-session"] },
  ])
})

test("on Windows skips an npm adapter when node is not on PATH", () => {
  const npm = "C:\\npm"
  const pkg = join(npm, "node_modules", "@agentclientprotocol", "codex-acp")
  expect(detectAgents(env("win32", [npm], [join(npm, "codex-acp.cmd"), join(pkg, "dist", "index.js")], {
    [join(pkg, "package.json")]: { bin: "dist/index.js" },
  }))).toEqual([])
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
