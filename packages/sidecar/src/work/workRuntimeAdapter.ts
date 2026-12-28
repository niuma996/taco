import { laneState, operationResult } from "@taco-ai/pi-harness/harness/session";
import { type AgentMessage, asSessionId } from "@taco-ai/protocol";
import { harnessContext } from "../lib/harnessContext.ts";
import type { ReadOnlySession } from "../runtime/pi/types.ts";
import { resolveOperationReplyEntry } from "../runtime/pi/values.ts";
import { findBranchEntries } from "../runtime/session/sessionBranch.ts";
import { SessionNotFoundError } from "../runtime/session/sessionLookup.ts";
import type { WorkspaceRuntime } from "../runtime/workspace.ts";
import { extractAskUserPreamble } from "../tools/askUserTextAnswer.ts";
import type { WorkOperationObservation, WorkOperationRuntime } from "./workOperationTypes.ts";

/** Reads persisted lane state without acquiring an exclusive session slot or creating a harness/recovery driver. */
export function workRuntimeAdapter(
    resolve: (workspace: string) => Promise<WorkspaceRuntime>,
): WorkOperationRuntime {
    return {
        inspect: async (ref): Promise<WorkOperationObservation> => {
            const workspace = await resolve(ref.workspace);
            const sessionId = asSessionId(ref.sessionId);
            const readState = async (
                session: ReadOnlySession,
            ): Promise<WorkOperationObservation> => {
                const stored = (
                    await session.getValue(operationResult(ref.operationId), harnessContext)
                )?.value;
                if (stored) {
                    const tip = await resolveOperationReplyEntry(session, stored, harnessContext);
                    return {
                        kind: "settled",
                        outcome:
                            stored.status === "completed"
                                ? "completed"
                                : stored.status === "aborted"
                                  ? "aborted"
                                  : "error",
                        message:
                            tip?.type === "message" ? (tip.message as AgentMessage) : undefined,
                        reason: stored.error?.message,
                    };
                }
                const state = (await session.getValue(laneState(ref.lane), harnessContext))?.value;
                return {
                    kind: state?.currentOperationId === ref.operationId ? "open" : "missing",
                };
            };
            try {
                const meta = await workspace.sessionRegistry.openSession(sessionId);
                const session = await workspace.repo.openReadOnly(meta, harnessContext);
                try {
                    return await readState(session);
                } finally {
                    await session.close(harnessContext);
                }
            } catch (error: unknown) {
                // A queued new-session intent is inspected before create.
                // Absence proves this operation has not been admitted there.
                if (error instanceof SessionNotFoundError) return { kind: "missing" };
                throw error;
            }
        },
        abort: async (ref) => {
            const workspace = await resolve(ref.workspace);
            const attached = workspace.getAttached(asSessionId(ref.sessionId));
            if (!attached) return { outcome: "deferred", newlyRequested: false };
            return attached.requestOperationAbort(ref.operationId);
        },
        readWaitingPreamble: async (target) => {
            try {
                const workspace = await resolve(target.workspace);
                const meta = await workspace.sessionRegistry.openSession(
                    asSessionId(target.sessionId),
                );
                const session = await workspace.repo.openReadOnly(meta, harnessContext);
                try {
                    const entries = await findBranchEntries(session);
                    return extractAskUserPreamble(entries, target.toolCallId);
                } finally {
                    await session.close(harnessContext);
                }
            } catch {
                return undefined;
            }
        },
    };
}
