import { expect, test } from "bun:test"
import { mkdtemp, readFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"

test("a reloaded plugin closes the log file before it opens it again", async () => {
  const file = join(await mkdtemp(join(tmpdir(), "acp-log-")), "p.log")
  const source = fileURLToPath(new URL("../src/debug.ts", import.meta.url))
  const script = `
    const load = (n) => import(${JSON.stringify(source)} + "?" + n)
    const states = () => [...globalThis[Symbol.for("opencode-acp-provider.log.v1")].values()]
    ;(await load(1)).debugLog("a", "one")
    await states()[0].queue
    const { handle } = states()[0]
    ;(await load(2)).debugLog("b", "two")
    await states()[0].queue
    console.log(states().length, handle.fd, states()[0].handle !== handle)
  `
  const child = Bun.spawn([process.execPath, "-e", script], { env: { ...process.env, OPENCODE_ACP_PROVIDER_LOG: file }, stdout: "pipe" })
  expect((await new Response(child.stdout).text()).trim()).toBe("1 -1 true")
  expect(await readFile(file, "utf8")).toMatch(/ a one\n.* b two\n$/)
})

test("a reload tries again a log file that could not be opened", async () => {
  const dir = join(await mkdtemp(join(tmpdir(), "acp-log-")), "later")
  const source = fileURLToPath(new URL("../src/debug.ts", import.meta.url))
  const script = `
    const load = (n) => import(${JSON.stringify(source)} + "?" + n)
    const idle = () => [...globalThis[Symbol.for("opencode-acp-provider.log.v1")].values()][0].queue
    ;(await load(1)).debugLog("a", "lost")
    await idle()
    require("node:fs").mkdirSync(${JSON.stringify(dir)})
    ;(await load(2)).debugLog("b", "kept")
    await idle()
  `
  const child = Bun.spawn([process.execPath, "-e", script], { env: { ...process.env, OPENCODE_ACP_PROVIDER_LOG: join(dir, "p.log") } })
  expect(await child.exited).toBe(0)
  expect(await readFile(join(dir, "p.log"), "utf8")).toMatch(/^\S+ b kept\n$/)
})
