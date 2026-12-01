import { AsyncLocalStorage } from "node:async_hooks";
import { basename } from "node:path";
import type { ArtifactTarget } from "./artifactStore.ts";

interface Origin {
    workspace: string;
    sessionId: string;
    target: ArtifactTarget;
}
interface ActiveOrigin extends Origin {
    operationId: string;
    root: string;
    relativeRoot?: string;
    revoked: boolean;
}

const incoming = new AsyncLocalStorage<Origin>();
const executing = new AsyncLocalStorage<ActiveOrigin>();
const active = new Map<string, ActiveOrigin>();
const key = (workspace: string, sessionId: string) => JSON.stringify([workspace, sessionId]);

/** Host-only metadata, deliberately not a field on a client RPC. */
export function withArtifactOrigin<T>(origin: Origin, run: () => Promise<T>): Promise<T> {
    return incoming.run(origin, run);
}
export function artifactOrigin(workspace: string, sessionId: string): Origin | undefined {
    const value = incoming.getStore();
    return value?.workspace === workspace && value.sessionId === sessionId ? value : undefined;
}
export async function withArtifactExecution<T>(
    origin: Omit<ActiveOrigin, "revoked">,
    run: () => Promise<T>,
): Promise<T> {
    const id = key(origin.workspace, origin.sessionId);
    const previous = active.get(id);
    if (previous) {
        previous.revoked = true;
        return run();
    }
    const turn = { ...origin, revoked: false };
    active.set(id, turn);
    try {
        return await executing.run(turn, run);
    } finally {
        turn.revoked = true;
        active.delete(id);
    }
}
export function isActiveArtifactOutput(root: string): boolean {
    return Array.from(active.values()).some((turn) => turn.root === root);
}

/** Stop registering outbound intents, not the delivery of previously committed snapshots. */
export function revokeArtifactExecution(workspace: string, sessionId: string): void {
    const current = active.get(key(workspace, sessionId));
    if (current) current.revoked = true;
}
export function artifactExecution(
    workspace: string,
    sessionId: string,
    operationId: string,
): ActiveOrigin | undefined {
    const current = executing.getStore();
    return current?.workspace === workspace &&
        current.sessionId === sessionId &&
        current.operationId === operationId &&
        active.get(key(workspace, sessionId)) === current
        ? current
        : undefined;
}

/**
 * Relative output directory for the currently executing authorized IM turn, or
 * `undefined` when no artifact execution is active or outbound delivery has
 * been revoked (e.g. steer/followUp/abort).
 */
export function activeArtifactOutput(workspace: string, sessionId: string): string | undefined {
    const current = executing.getStore();
    if (
        !current ||
        current.revoked ||
        current.workspace !== workspace ||
        current.sessionId !== sessionId ||
        active.get(key(workspace, sessionId)) !== current
    ) {
        return undefined;
    }
    return current.relativeRoot ?? basename(current.root);
}
