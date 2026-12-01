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
 * Build the per-turn refresher. Prompt and tools move together here — the
 * harness reads the prompt through a thunk, so a rebuild has to reach both or
 * the turn offers a tool the prompt denies.
 *
 * The baseline is this session's own: the workspace-level set is shared by
 * every session, so whichever refreshed first would leave the rest seeing no
 * change. Assembly, comparison, retirement and the baseline advance all run in
 * one queue slot: computed outside it, two overlapping refreshes would retire
 * against the same stale baseline and leave the first one's additions behind.
 * The baseline advances only once a commit lands, so a failed one is retried.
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
 * Add the workspace tools a persisted allowlist is missing.
 *
 * The allowlist is written when the session first runs and survives restarts,
 * while the workspace set is rebuilt from current config on every start. Once
 * the two drift (an IM policy flipped from deny to allow), the per-turn
 * refresher cannot see it: its baseline is the attach-time set, which already
 * matches — the prompt then offers `read` while pi rejects the call as
 * unavailable.
 *
 * Add-only on purpose: removing names with no definition is the separate
 * prune's job, so this alignment cannot hide a session-owned dynamic tool.
 * Returns whether the allowlist changed; an equal list is left untouched so
 * the steady state stays byte-identical.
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
 * Remove load-refused tool names from the persisted allowlist at attach.
 *
 * Same reasoning as `pruneDeniedFsTools`: `restoreTools` refuses to load a
 * name the session's load policy rejects, so without this prune the
 * allowlist would name a tool with no definition behind it and pi would
 * reject every turn with `configured_tools_unavailable`.
 *
 * Only names with no definition behind them are removed — a name that is
 * defined but refused keeps its entry, and the load-time refusal owns it.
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
 * Remove policy-denied file-tool names from the active allowlist.
 *
 * This covers both a deferred tool that restore refused (no definition, which
 * pi would reject as `configured_tools_unavailable`) and an always or already
 * loaded tool whose definition is still present. The latter must be hidden too:
 * extension tools declare file access centrally and need not implement their
 * own IM refusal. Definitions stay installed so a later allow can reactivate
 * deferred tools through `addTools`, and static/always tools through alignment,
 * without loading the candidate again.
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
