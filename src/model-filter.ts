/** A model id pattern: an exact id, or one with `*` matching any run of characters, such as `claude-*`. */
function matcher(pattern: string) {
  if (!pattern.includes("*")) return (id: string) => id === pattern
  const source = pattern.split("*").map((part) => part.replace(/[.+?^${}()|[\]\\]/g, "\\$&")).join(".*")
  const regex = new RegExp(`^${source}$`)
  return (id: string) => regex.test(id)
}

/**
 * The models a server shows: those in `models` when it is set, minus those matching `excludeModels`. An exclusion
 * list keeps new models visible as the agent adds them, which an allowlist cannot.
 */
export function visibleModels<T extends { id: string }>(
  models: readonly T[],
  config: { models?: string[]; excludeModels?: string[] },
): T[] {
  const allow = config.models?.length ? new Set(config.models) : undefined
  const exclude = (config.excludeModels ?? []).filter((pattern) => typeof pattern === "string" && pattern).map(matcher)
  return models.filter((model) => (!allow || allow.has(model.id)) && !exclude.some((excluded) => excluded(model.id)))
}
