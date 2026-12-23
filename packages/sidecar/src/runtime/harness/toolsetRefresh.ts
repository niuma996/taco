/**
 * Per-turn toolset convergence for `AttachedSession.prompt()`.
 *
 * Split out of `AttachedSession.create()` because the merged-toolset rule is the
 * subtle part of the session: taking the workspace's set as the new collection
 * would delete the tools the session layer installed, while taking it as the
 * allowlist would hide them.
 */

import {
    type FsToolsPolicy,
    isFsToolDenied,
    type ResolveExtensionFileAccess,
} from "../../tools/fileAccess.ts";
import type { TacoTool } from "../../tools/index.ts";
import { orderTools, toolNamesKey } from "../../tools/toolOrder.ts";
import type { SessionToolState } from "./sessionToolState.ts";

export interface ToolsetRefreshArgs {
    readonly toolState: SessionToolState;
    /**
     * What attach actually installed: the workspace-owned subset of the tools
     * and the prompt. The first baseline — a fresh assembly here would hide a
     * change landing between attach-time assembly and the first turn.
     */
    readonly installed: { readonly tools: readonly TacoTool[]; readonly systemPrompt: string };
    /** Workspace-supplied re-assembly for this session, with the prompt built from it. */
    readonly refresh: () =>
        | { tools: TacoTool[]; systemPrompt: string }
        | Promise<{ tools: TacoTool[]; systemPrompt: string }>;
    /** Write the rebuilt prompt into the cell the harness's systemPrompt thunk reads. */
    readonly setSystemPrompt: (prompt: string) => void;
}

/**
 * createToolsetRefresher — per-turn refresher keeping system prompt and tools in sync (harness reads prompt via thunk; rebuilding one without other offers denied tool).
 * Baseline is session's own (workspace set shared across sessions would mask changes). Assembly, diff, retirement, baseline advance run in ONE queue slot (two overlapping refreshes retiring against same stale baseline drops first's additions); baseline advances only on commit so failures retry.
 */
export function createToolsetRefresher(args: ToolsetRefreshArgs): () => Promise<void> {
    const { toolState, refresh, setSystemPrompt } = args;
    let baseline: readonly TacoTool[] = args.installed.tools;
    let prompt = args.installed.systemPrompt;
    return async () => {
        let next: { tools: TacoTool[]; systemPrompt: string } | undefined;
        await toolState.update(
            async (current) => {
                next = await refresh();
                // Steady state: no writes, so no lane config entry.
                if (toolNamesKey(next.tools) === toolNamesKey(baseline)) return undefined;
                const nextNames = new Set(next.tools.map((t) => t.name));
                const retired = new Set(
                    baseline.map((t) => t.name).filter((name) => !nextNames.has(name)),
                );
                // `next.tools` is only the workspace-level set. Taking it as the
                // new collection would delete the tools this layer installed
                // (agent / skill / addTools / restored / always candidates) while
                // the allowlist still named them — which pi rejects as
                // `configured_tools_unavailable`; taking it as the new allowlist
                // would hide those same tools instead. So drop only what the
                // workspace retired and leave the rest alone.
                const kept = current.tools.filter(
                    (t) => !retired.has(t.name) && !nextNames.has(t.name),
                );
                const tools = orderTools([...next.tools, ...kept]);
                const activeNames = current.activeNames.filter((name) => !retired.has(name));
                // pi gates visibility on the lane allowlist, so a tool that is
                // merely defined stays invisible; realign it to the new set.
                for (const { name } of tools) {
                    if (!activeNames.includes(name)) activeNames.push(name);
                }
                return { tools, activeNames };
            },
            () => {
                if (!next) return;
                baseline = next.tools;
                // Compared on its own: a skill reload rebuilds the prompt with
                // the tool names unchanged. Equal means untouched — the prompt
                // is the model's cache prefix.
                if (next.systemPrompt !== prompt) {
                    prompt = next.systemPrompt;
                    setSystemPrompt(prompt);
                }
            },
        );
    };
}

/**
 * alignActiveTools — adds workspace tools missing from persisted session allowlist (allowlist written on first run while workspace set rebuilt each start → policy flip drift not seen by attach-baseline refresher).
 * Add-only (removing definitionless names belongs to prune so session dynamic tools never hidden). Returns whether changed; equal list untouched.
 */
export function alignActiveTools(
    toolState: SessionToolState,
    workspaceToolNames: readonly string[],
): Promise<boolean> {
    return toolState.update(({ tools, activeNames }) => {
        const defined = new Set(tools.map((t) => t.name));
        const missing = workspaceToolNames.filter(
            (name) => defined.has(name) && !activeNames.includes(name),
        );
        return missing.length === 0 ? undefined : { activeNames: [...activeNames, ...missing] };
    });
}

/**
 * pruneLoadRefusedTools — removes load-refused (undefined-behind-name) tool names from persisted allowlist at attach so pi never fails with configured_tools_unavailable.
 * Only names with no definition removed; defined-but-refused names keep entry (owned by load-time refusal).
 */
export async function pruneLoadRefusedTools(
    toolState: SessionToolState,
    isRefused: (name: string) => boolean,
): Promise<boolean> {
    return toolState.update(({ tools, activeNames }) => {
        const defined = new Set(tools.map((t) => t.name));
        const revoked = activeNames.filter((name) => !defined.has(name) && isRefused(name));
        if (revoked.length === 0) return undefined;
        const removed = new Set(revoked);
        return { activeNames: activeNames.filter((name) => !removed.has(name)) };
    });
}

/**
 * Remove active names whose definitions could not be restored in this process.
 *
 * The harness rejects a generation when its persisted allowlist names a tool
 * absent from the current definition set. The caller records the returned names
 * so a later attach can retry them: an MCP server that was down during
 * discovery contributes no candidates and is never re-discovered in this
 * process, so retrying at the next attach is the only recovery path.
 */
export async function pruneUndefinedTools(toolState: SessionToolState): Promise<string[]> {
    let removed: string[] = [];
    await toolState.update(({ tools, activeNames }) => {
        const defined = new Set(tools.map((tool) => tool.name));
        removed = activeNames.filter((name) => !defined.has(name));
        if (removed.length === 0) return undefined;
        const dropped = new Set(removed);
        return { activeNames: activeNames.filter((name) => !dropped.has(name)) };
    });
    return removed;
}

/**
 * pruneDeniedFsTools — removes policy-denied fs tool names from active allowlist (both definitionless restore-refused names that would fail pi and still-defined loaded tools that extension must hide since extension file-access tools don't implement own IM refusal).
 * Definitions stay installed so later allow reactivates via addTools (deferred) or alignment (static/always) without reloading candidate.
 */
export async function pruneDeniedFsTools(
    toolState: SessionToolState,
    fsToolsPolicy: FsToolsPolicy,
    resolveExtension?: ResolveExtensionFileAccess,
): Promise<boolean> {
    if (!fsToolsPolicy || fsToolsPolicy === "allow") return false;
    return toolState.update(({ activeNames }) => {
        const revoked = activeNames.filter((name) =>
            isFsToolDenied(name, fsToolsPolicy, resolveExtension),
        );
        if (revoked.length === 0) return undefined;
        const removed = new Set(revoked);
        return { activeNames: activeNames.filter((name) => !removed.has(name)) };
    });
}
