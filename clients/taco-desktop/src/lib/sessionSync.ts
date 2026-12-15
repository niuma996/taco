/**
 * Session-stream synchronization primitives: sidecar epoch tracking, the
 * transport replay cursor, serial lanes for composite session targets, and the
 * per-client push-processor binding used by navigation and live recovery.
 */

import type { SessionPushProcessor } from "./sessionPushProcessor";

/** Tracks the current sidecar process identity for each workspace. */
export class SidecarEpochs {
    private readonly instanceIdByWorkspace = new Map<string, string>();

    observe(workspace: string, instanceId: string): "new" | "unchanged" | "replaced" {
        const previous = this.instanceIdByWorkspace.get(workspace);
        this.instanceIdByWorkspace.set(workspace, instanceId);
        if (!previous) return "new";
        return previous === instanceId ? "unchanged" : "replaced";
    }

    clearAll(): void {
        this.instanceIdByWorkspace.clear();
    }
}

// Navigation and live recovery share the transport's replay cursor and queue.
const processors = new WeakMap<object, SessionPushProcessor>();

export function bindSessionSynchronization(
    client: object,
    processor: SessionPushProcessor,
): () => void {
    processors.set(client, processor);
    return () => {
        if (processors.get(client) === processor) processors.delete(client);
    };
}

export function sessionSynchronization(client: object): SessionPushProcessor | undefined {
    return processors.get(client);
}

export type CursorDecision = "accepted" | "duplicate" | { kind: "gap"; afterSeq: number };

/** Tracks the last contiguous server sequence accepted for every session stream. */
export class SessionCursor {
    private readonly lastSeqByStream = new Map<string, number>();

    observe(workspace: string, session: string, seq: number): CursorDecision {
        const current = this.last(workspace, session);
        if (seq <= current) return "duplicate";
        if (seq !== current + 1) return { kind: "gap", afterSeq: current };
        this.lastSeqByStream.set(keyFor(workspace, session), seq);
        return "accepted";
    }

    last(workspace: string, session: string): number {
        return this.lastSeqByStream.get(keyFor(workspace, session)) ?? 0;
    }

    resetTo(workspace: string, session: string, seq = 0): void {
        const key = keyFor(workspace, session);
        if (seq <= 0) this.lastSeqByStream.delete(key);
        else this.lastSeqByStream.set(key, seq);
    }

    resetWorkspace(workspace: string): void {
        const prefix = `${workspace}\u0000`;
        for (const key of this.lastSeqByStream.keys()) {
            if (key.startsWith(prefix)) this.lastSeqByStream.delete(key);
        }
    }

    clear(): void {
        this.lastSeqByStream.clear();
    }
}

function keyFor(workspace: string, session: string): string {
    return `${workspace}\u0000${session}`;
}

/** Serial lanes for composite session targets. Invalidating releases new work immediately;
 * old RPCs may finish, but their continuation must check isCurrent before writing. */
export class SessionQueue {
    private generation = 0;
    private readonly epochs = new Map<string, number>();
    private readonly tails = new Map<string, { workspace: string; promise: Promise<void> }>();

    run<T>(
        workspace: string,
        session: string,
        task: (isCurrent: () => boolean) => Promise<T>,
    ): Promise<T | undefined> {
        const key = keyFor(workspace, session);
        const generation = this.generation;
        const epoch = this.epochs.get(workspace) ?? 0;
        const isCurrent = () =>
            generation === this.generation && epoch === (this.epochs.get(workspace) ?? 0);
        const result = (this.tails.get(key)?.promise ?? Promise.resolve()).then(() =>
            isCurrent() ? task(isCurrent) : undefined,
        );
        const promise = result.then(
            () => {},
            () => {},
        );
        this.tails.set(key, { workspace, promise });
        void promise.then(() => {
            if (this.tails.get(key)?.promise === promise) this.tails.delete(key);
        });
        return result;
    }

    invalidate(workspace?: string): void {
        if (workspace === undefined) {
            this.generation++;
            this.epochs.clear();
            this.tails.clear();
            return;
        }
        this.epochs.set(workspace, (this.epochs.get(workspace) ?? 0) + 1);
        for (const [key, lane] of this.tails) {
            if (lane.workspace === workspace) this.tails.delete(key);
        }
    }
}
