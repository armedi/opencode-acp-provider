/** A model id pattern: an exact id, or one with `*` matching any run of characters, such as `claude-*`. */
function matcher(pattern: string) {
  if (!pattern.includes("*")) return (id: string) => id === pattern
  const source = pattern.split("*").map((part) => part.replace(/[.+?^${}()|[\]\\]/g, "\\$&")).join(".*")
  const regex = new RegExp(`^${source}$`, "s")
  return (id: string) => regex.test(id)
}

/** `excludeModels` as a list: a single string is one pattern, anything else is a configuration error. */
export function exclusionPatterns(server: string | undefined, value: unknown): string[] {
  if (value === undefined || value === null) return []
  if (typeof value === "string") return value ? [value] : []
  if (Array.isArray(value) && value.every((item) => typeof item === "string")) return value.filter(Boolean)
  throw new Error(`ACP server "${server ?? "?"}": "excludeModels" must be an array of model id patterns, e.g. ["claude-*"]`)
}

/**
 * The models a server shows: those in `models` when it is set, minus those matching `excludeModels`. An exclusion
 * list keeps new models visible as the agent adds them, which an allowlist cannot.
 */
export function visibleModels<T extends { id: string }>(
  models: readonly T[],
  config: { id?: string; models?: string[]; excludeModels?: unknown },
): T[] {
  const allow = config.models?.length ? new Set(config.models) : undefined
  const exclude = exclusionPatterns(config.id, config.excludeModels).map(matcher)
  return models.filter((model) => (!allow || allow.has(model.id)) && !exclude.some((excluded) => excluded(model.id)))
}
