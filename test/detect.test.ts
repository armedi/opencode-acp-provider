import { expect, test } from "bun:test"
import { win32 } from "node:path"
import { detectAgents, resolveServers, type DetectEnv } from "../src/detect.ts"

function env(platform: NodeJS.Platform, path: string, files: string[], json: Record<string, unknown> = {}): DetectEnv {
  const present = new Set(files)
  return { platform, path, isExecutable: (file) => present.has(file), readJson: (file) => json[file] }
}

test("finds agents on a POSIX PATH and adds each one's ACP arguments", () => {
  const found = detectAgents(env("linux", "/usr/bin:/home/me/.local/bin", [
    "/home/me/.local/bin/agy",
    "/usr/bin/claude-agent-acp",
    "/usr/bin/grok",
  ]))
  expect(found).toEqual([
    { id: "claude", name: "Claude Code (ACP)", command: ["/usr/bin/claude-agent-acp"] },
    { id: "agy", name: "Antigravity (ACP)", command: ["/home/me/.local/bin/agy", "acp", "--process-per-session"] },
    { id: "grok", name: "Grok (ACP)", command: ["/usr/bin/grok", "agent", "stdio"] },
  ])
})

test("ignores relative PATH entries, which would resolve differently when the agent is spawned", () => {
  expect(detectAgents(env("linux", "tools:.:/opt/bin", ["tools/agy", "agy", "/opt/bin/grok"]))).toEqual([
    { id: "grok", name: "Grok (ACP)", command: ["/opt/bin/grok", "agent", "stdio"] },
  ])
  expect(detectAgents(env("win32", "tools;C:\\bin", [win32.join("tools", "agy.exe"), "C:\\bin\\grok.exe"]))).toEqual([
    { id: "grok", name: "Grok (ACP)", command: ["C:\\bin\\grok.exe", "agent", "stdio"] },
  ])
})

test("on Windows accepts drive and UNC paths but not ones relative to the current drive", () => {
  const found = detectAgents(env("win32", "\\tools;/tools;\\\\server\\share\\bin", [
    "\\tools\\agy.exe",
    "/tools\\agy.exe",
    "\\\\server\\share\\bin\\grok.exe",
  ]))
  expect(found).toEqual([{ id: "grok", name: "Grok (ACP)", command: ["\\\\server\\share\\bin\\grok.exe", "agent", "stdio"] }])
})

test("keeps PATH directories as written: different case, and .. after a possible symlink", () => {
  expect(detectAgents(env("win32", "C:\\tools\\Bin;C:\\tools\\bin", ["C:\\tools\\bin\\agy.exe"]))[0]?.command[0])
    .toBe("C:\\tools\\bin\\agy.exe")
  expect(detectAgents(env("linux", "/opt/link/../bin/", ["/opt/link/../bin/grok"]))[0]?.command[0])
    .toBe("/opt/link/../bin/grok")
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
