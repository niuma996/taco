/**
 * SessionToolState — single serial write queue for session tool state across dynamic load,
 * per-turn refresh, and attach allowlist realignment, committing tools, activeNames, and
 * systemPrompt atomically through `AgentHarness.setToolConfiguration`.
 */

import { SerialChain } from "../../store/serial.ts";
import type { AgentHarnessTool, ExecutionToolContext } from "../pi/types.ts";

type Tool = AgentHarnessTool<ExecutionToolContext>;

/** Minimal harness/lane surface — allows a fake for unit tests. */
export interface ToolCollection {
    getTools(): Promise<readonly Tool[]>;
    /** Active tool NAMES — pi returns names, not tool objects. */
    getActiveToolNames(): Promise<readonly string[]>;
    /** Atomically commit changed tools, active allowlist, and/or systemPrompt as one generation. */
    commitConfiguration(change: ToolStateChange): Promise<void>;
}

export interface ToolState {
    readonly tools: readonly Tool[];
    readonly activeNames: readonly string[];
}

/** The target state; any omitted field is left as it is. */
export interface ToolStateChange {
    readonly tools?: readonly Tool[];
    readonly activeNames?: readonly string[];
    readonly systemPrompt?: string;
}

export class SessionToolState {
    private readonly writes = new SerialChain();

    constructor(private readonly target: ToolCollection) {}

    /** Unqueued snapshot, for readers that do not write back. */
    async read(): Promise<ToolState> {
        return {
            tools: await this.target.getTools(),
            activeNames: await this.target.getActiveToolNames(),
        };
    }

    /**
     * Queue `plan` behind every earlier update, hand it the current state and
     * commit what it returns (undefined = no change). `committed` runs in the
     * same slot once the commit landed, so caller bookkeeping derived from it
     * is in place before the next plan reads. Resolves to whether anything was
     * written; a rejection reaches this caller only and the next update still
     * runs.
     */
    update(
        plan: (
            current: ToolState,
        ) => Promise<ToolStateChange | undefined> | ToolStateChange | undefined,
        committed?: () => void,
    ): Promise<boolean> {
        return this.writes.run(async () => {
            const current = await this.read();
            const change = await plan(current);
            const wrote = change ? await this.commit(current, change) : false;
            committed?.();
            return wrote;
        });
    }

    private async commit(current: ToolState, change: ToolStateChange): Promise<boolean> {
        const nextTools = change.tools ?? current.tools;
        const nextActive = change.activeNames ?? current.activeNames;
        const toolsChanged = change.tools !== undefined && !sameItems(current.tools, nextTools);
        const activeChanged =
            change.activeNames !== undefined && !sameItems(current.activeNames, nextActive);
        const promptChanged = change.systemPrompt !== undefined;
        if (!toolsChanged && !activeChanged && !promptChanged) return false;

        await this.target.commitConfiguration({
            ...(toolsChanged ? { tools: nextTools } : {}),
            ...(activeChanged ? { activeNames: nextActive } : {}),
            ...(promptChanged ? { systemPrompt: change.systemPrompt } : {}),
        });
        return true;
    }
}

/** Order-sensitive, by identity: a rebuilt tool object counts as a change. */
function sameItems<T>(a: readonly T[], b: readonly T[]): boolean {
    return a.length === b.length && a.every((item, i) => item === b[i]);
}
