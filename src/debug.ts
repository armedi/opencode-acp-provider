import { constants } from "node:fs"
import { open, type FileHandle } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

/**
 * The default name carries the uid because `os.tmpdir()` is the shared `/tmp`
 * on Linux, where another user could otherwise claim the name first.
 */
const FILE =
  process.env.OPENCODE_ACP_PROVIDER_LOG ??
  join(
    tmpdir(),
    typeof process.getuid === "function" ? `opencode-acp-provider-${process.getuid()}.log` : "opencode-acp-provider.log",
  )
const MAX_BYTES = 10 * 1024 * 1024
// Agent stderr can contain credentials, so keep the file private to this user.
const FILE_MODE = 0o600
// Never follow a symlink planted at the log path.
const OPEN_FLAGS = constants.O_WRONLY | constants.O_APPEND | constants.O_CREAT | (constants.O_NOFOLLOW ?? 0)

interface LogState {
  queue: Promise<void>
  bytes: number
  /** undefined: not opened yet; null: the file is unusable, so logging is off. */
  handle: FileHandle | null | undefined
}

// Outlives this module: a plugin reload drops the module, and a FileHandle collected while open is an uncaught error.
const states = ((globalThis as Record<symbol, unknown>)[Symbol.for("opencode-acp-provider.log.v1")] ??= new Map()) as Map<string, LogState>
let state = states.get(FILE)!
if (!state) states.set(FILE, (state = { queue: Promise.resolve(), bytes: 0, handle: undefined }))
// A reload opens the file again, which may have been moved or could not be opened before.
state.queue = state.queue.then(async () => {
  await state.handle?.close().catch(() => {})
  state.handle = undefined
})

/**
 * Open the log, refusing a file this user does not own or that is not a
 * regular file. `mode` only applies on creation, so an existing file that
 * others can read is tightened before anything is written to it.
 */
async function openLog(): Promise<FileHandle | null> {
  const file = await open(FILE, OPEN_FLAGS, FILE_MODE).catch(() => undefined)
  if (!file) return null
  try {
    const info = await file.stat()
    const uid = typeof process.getuid === "function" ? process.getuid() : undefined
    if (!info.isFile() || (uid !== undefined && info.uid !== uid)) {
      await file.close().catch(() => {})
      return null
    }
    if (process.platform !== "win32" && (info.mode & 0o077) !== 0) await file.chmod(FILE_MODE)
    state.bytes = info.size
    return file
  } catch {
    await file.close().catch(() => {})
    return null
  }
}

/**
 * Append one line to the debug log without blocking the event loop. Writes are
 * serialized, and the file is truncated once it grows past 10 MB.
 */
export function debugLog(scope: string, message: string) {
  const line = `${new Date().toISOString()} ${scope} ${message}\n`
  state.queue = state.queue
    .then(async () => {
      if (state.handle === undefined) state.handle = await openLog()
      const { handle } = state
      if (!handle) return
      const size = Buffer.byteLength(line)
      if (state.bytes + size > MAX_BYTES) {
        // O_APPEND puts the next write at the new end.
        await handle.truncate(0).catch(() => {})
        state.bytes = 0
      }
      await handle.write(line).catch(() => {})
      state.bytes += size
    })
    .catch(() => {})
}
