/**
 * Subagent tool filtering: intersect available with whitelist (unknown names dropped); at depth>=1 always strip main-only tools (agent recursion guard + user-interaction tools) regardless of whitelist.
 * whitelist undefined = inherit all (depth guard still applies). Frontmatter names strict (bash/powershell not aliased to shell).
 */

import type { AgentHarnessTool, ExecutionToolContext } from "../runtime/pi/types.ts";
import { fileAccessOf, type ResolveExtensionFileAccess } from "../tools/fileAccess.ts";

type AgentTool = AgentHarnessTool<ExecutionToolContext>;

const AGENT_TOOL_NAME = "agent";

/**
 * Tools subagents (depth>=1) never receive: agent (recursion guard) and askUser/planEnter/planExit (terminate to await user answer, but user channel only reaches parent session — child stops with unanswerable question, parent gets empty/truncated result; plan mode is main-session UI too).
 * Child needing user decision reports in final reply and parent asks.
 */
const MAIN_SESSION_ONLY_TOOL_NAMES: ReadonlySet<string> = new Set([
    AGENT_TOOL_NAME,
    "askUser",
    "planEnter",
    "planExit",
    "worktreeStart",
    "publishArtifact",
]);

export function filterToolsForAgent(
    available: AgentTool[],
    whitelist: string[] | undefined,
    depth: number,
): AgentTool[] {
    let result: AgentTool[];
    if (whitelist === undefined) {
        result = [...available];
    } else {
        const wanted = new Set(whitelist);
        result = available.filter((t) => wanted.has(t.name));
    }
    if (depth >= 1) {
        result = result.filter((t) => !MAIN_SESSION_ONLY_TOOL_NAMES.has(t.name));
    }
    return result;
}

/**
 * Deferred tool load surface: profile `tools:` bounds BOTH initial toolset (filterToolsForAgent) and deferred loads (used to ignore list, letting read-only profile load mutating configPatch/PDF tools or private-transcript sessionSearch/SessionList that mutation gate misses).
 * No `tools:` list inherits parent full load surface (inherit-all semantics, depth guard still applies). Whitelist stays loadable when deferred so declared capabilities aren't stripped.
 */
export interface AgentToolPolicy {
    /** Names the session may load; undefined = inherit the full load surface. */
    readonly allowed?: ReadonlySet<string>;
    /** Names refused regardless of `allowed`. */
    readonly denied: ReadonlySet<string>;
}

/**
 * Build the on-demand load policy for a session spawned at `depth`.
 *
 * `whitelist` is the profile's declared tool list, or undefined when it
 * inherits the parent's tools. The depth guard rides along so a subagent
 * cannot pick up a main-session-only tool it was stripped at spawn time.
 */
export function agentToolPolicy(
    whitelist: readonly string[] | undefined,
    depth: number,
): AgentToolPolicy {
    return {
        allowed: whitelist ? new Set(whitelist) : undefined,
        denied: depth >= 1 ? MAIN_SESSION_ONLY_TOOL_NAMES : new Set<string>(),
    };
}

/**
 * Agent types whose shell tool is swapped for read-only broker instance — permission boundary (prompt prose alone doesn't stop shell writes; unlisted read-only-claiming profiles would inherit root-session allowlist).
 * Single source shared by shell swap (childAttach) and read_only label (workspace).
 */
export const READ_ONLY_SHELL_AGENT_TYPES: ReadonlySet<string> = new Set(["explorer", "reviewer"]);

/**
 * Whether agent can create/modify files: writer covers write, writable shell, PDF merge/split/fill — only profile with no writer is read-only.
 * undefined toolNames = inherit parent tools (may include writer) → treated as writes so caller never withholds output path. Callers must exclude claude-code profiles (Claude Code Bash writes regardless).
 */
export function writeCapability(
    toolNames: readonly string[] | undefined,
    agentType: string | undefined,
    resolveExtension?: ResolveExtensionFileAccess,
): "writes" | "read-only" {
    if (!toolNames) return "writes";
    const names = new Set(toolNames.map((n) => n.toLowerCase()));
    if (
        names.has("shell") &&
        (agentType === undefined || !READ_ONLY_SHELL_AGENT_TYPES.has(agentType))
    ) {
        return "writes";
    }
    // `fileAccessOf` is keyed by the registry's exact tool name (`pdfMerge`,
    // not `pdfmerge`), so consult the original spelling.
    for (const name of toolNames) {
        if (fileAccessOf(name, resolveExtension)?.write !== undefined) return "writes";
    }
    return "read-only";
}

/** Whether the toolset contains the direct file-editing tools. */
export function hasDirectWriteTool(toolNames: readonly string[]): boolean {
    return toolNames.some((n) => {
        const name = n.toLowerCase();
        return name === "write" || name === "edit";
    });
}

/**
 * OR-aggregated subagent visibility: true if any agent at depth=1 could see tool (depth-guarded main-only tools always false; any undefined whitelist or matching explicit whitelist → true; false only if every explicit whitelist excludes it). Avoids false negatives from one restrictive agent.
 */
export function isToolVisibleForAnySubagent(
    name: string,
    whitelists: Array<string[] | undefined>,
): boolean {
    if (MAIN_SESSION_ONLY_TOOL_NAMES.has(name)) return false;
    let sawExplicitWhitelist = false;
    for (const wl of whitelists) {
        if (wl === undefined) {
            // Inherit all → this agent definitely exposes the tool
            return true;
        }
        sawExplicitWhitelist = true;
        if (wl.includes(name)) return true;
    }
    // Every agent has an explicit whitelist and none includes this tool → invisible
    return !sawExplicitWhitelist;
}
