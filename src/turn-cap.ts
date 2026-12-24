/** How long one ACP turn may run when neither the plugin nor the server sets `promptTimeoutMs`. */
export const DEFAULT_TURN_CAP_MS = 30 * 60_000

/** `setTimeout` fires almost at once for a delay above this (about 24.8 days). */
export const MAX_TIMER_MS = 2_147_483_647

/**
 * A server's turn cap: its own `promptTimeoutMs`, else the plugin's, clamped to what a timer can hold. `0` means no
 * cap. Undefined when neither is set, so each consumer keeps its own default.
 */
export function effectiveTurnCap(pluginCap: number | undefined, serverCap: number | undefined): number | undefined {
  // An invalid override falls back to the plugin's cap instead of to the default.
  const cap = [serverCap, pluginCap].find((value) => typeof value === "number" && Number.isFinite(value) && value >= 0)
  return cap === undefined ? undefined : Math.min(cap, MAX_TIMER_MS)
}

/**
 * How long a plugin reload lets streaming turns finish: the longest turn any enabled server may run, counting a
 * server without a cap of its own at the plugin's or the default cap, so a short override cannot cut another
 * server's turn off first. A turn with no cap (`0`) gets the default budget; a reload cannot wait forever.
 */
export function reloadDrainBudget(
  pluginCap: number | undefined,
  servers: ReadonlyArray<{ promptTimeoutMs?: number; disabled?: boolean }>,
): number {
  // The manager skips an empty list entry, so it must not stop setup here either.
  const enabled = servers.filter((server) => server && !server.disabled)
  const caps = (enabled.length ? enabled : [{}]).map(
    (server) => effectiveTurnCap(pluginCap, server.promptTimeoutMs) ?? DEFAULT_TURN_CAP_MS,
  )
  return Math.max(...caps.map((cap) => (cap === 0 ? DEFAULT_TURN_CAP_MS : cap)))
}
