import { AsyncLocalStorage } from "node:async_hooks";
import type { ArtifactTarget } from "./artifactStore.ts";

interface Origin {
    workspace: string;
    sessionId: string;
    target: ArtifactTarget;
}
interface ActiveOrigin extends Origin {
    operationId: string;
    root: string;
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
        !current.revoked
        ? current
        : undefined;
}

/** Explicit per-channel deployment opt-in; no binding is ever inferred from this list. */
export function artifactChannelEnabled(channelId: string): boolean {
    return (process.env.TACO_ARTIFACT_CHANNELS ?? "")
        .split(",")
        .some((value) => value.trim() === channelId);
}
