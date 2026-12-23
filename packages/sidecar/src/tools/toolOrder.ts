/**
 * orderTools — deterministic localeCompare by name for harness array and system prompt TOOL_NAMES/tool_summary.
 * Single space sort (no builtin rank table) lets plugins/MCP/deferred tools sort uniformly so additions never reshuffle prefix (old insertion vs merge order disagreement caused false toolset changes and full prompt-cache misses).
 */

/** Sort by `name` with `localeCompare`. Equal names keep relative order. */
export function orderTools<T extends { name: string }>(tools: readonly T[]): T[] {
    return [...tools].sort((a, b) => a.name.localeCompare(b.name));
}

/** `\u0000`-joined names after `orderTools` — the comparison key `refreshToolset` uses. */
export function toolNamesKey(tools: readonly { name: string }[]): string {
    return orderTools(tools)
        .map((t) => t.name)
        .join("\u0000");
}
