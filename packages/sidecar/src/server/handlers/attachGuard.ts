/**
 * Shared guard for handlers that require an attached session.
 */

import type { AttachParams } from "@taco-ai/protocol";
import { ErrorCodes } from "@taco-ai/protocol";

import type { AttachedSession } from "../../runtime/harness/attachedSession.ts";
import type { AttachOptions, WorkspaceRuntime } from "../../runtime/workspace.ts";
import { RpcHandlerError } from "../methodRegistry.ts";

/** Resolve attached session or throw invalid_state. */
export function requireAttached(
    workspace: WorkspaceRuntime,
    sessionId: AttachParams["sessionId"],
): AttachedSession {
    const attached = workspace.getAttached(sessionId);
    if (!attached) {
        throw new RpcHandlerError(
            ErrorCodes.InvalidState,
            "session not attached; call session.attach first",
        );
    }
    return attached;
}

/** Auto-attach if not already attached; used by pull-side handlers. */
export async function ensureAttached(
    workspace: WorkspaceRuntime,
    sessionId: AttachParams["sessionId"],
    opts?: AttachOptions,
    connectionId?: string,
): Promise<AttachedSession> {
    if (!workspace.getAttached(sessionId)) {
        return workspace.attach(sessionId, { ...opts, connectionId });
    }
    await workspace.assertExecutionAvailable();
    // An already-mounted session still owes this caller a reference, or a peer
    // connection's detach could unmount it mid-turn. Recorded inside the
    // session slot so it cannot land on a session a peer is tearing down.
    if (connectionId !== undefined) {
        const held = await workspace.holdAttachRef(sessionId, connectionId);
        if (!held) return workspace.attach(sessionId, { ...opts, connectionId });
    }
    const attached = workspace.getAttached(sessionId);
    if (!attached) return workspace.attach(sessionId, { ...opts, connectionId });
    return attached;
}
