/** Minimal fake of the harness+lane atomic tool configuration surface for unit tests. */

import {
    SessionToolState,
    type ToolCollection,
    type ToolStateChange,
} from "../../src/runtime/harness/sessionToolState.ts";
import type { AgentHarnessTool, ExecutionToolContext } from "../../src/runtime/pi/types.ts";

/** Atomic in-memory store matching `AgentHarness.setToolConfiguration`. */
export class FakeToolCollection implements ToolCollection {
    tools = new Map<string, AgentHarnessTool<ExecutionToolContext>>();
    active = new Set<string>();
    systemPrompt: string | undefined;

    constructor(initial: AgentHarnessTool<ExecutionToolContext>[]) {
        for (const t of initial) {
            this.tools.set(t.name, t);
            this.active.add(t.name);
        }
    }

    async getTools(): Promise<AgentHarnessTool<ExecutionToolContext>[]> {
        return [...this.tools.values()];
    }

    async getActiveToolNames(): Promise<string[]> {
        return [...this.active];
    }

    async commitConfiguration(change: ToolStateChange): Promise<void> {
        if (change.tools !== undefined) {
            this.tools = new Map(change.tools.map((t) => [t.name, t]));
        }
        if (change.activeNames !== undefined) {
            this.active = new Set(change.activeNames);
        }
        if (change.systemPrompt !== undefined) {
            this.systemPrompt = change.systemPrompt;
        }
    }
}

/** A `SessionToolState` over a fresh fake, for binding a controller in tests. */
export function fakeToolState(initial: AgentHarnessTool<ExecutionToolContext>[]): SessionToolState {
    return new SessionToolState(new FakeToolCollection(initial));
}
