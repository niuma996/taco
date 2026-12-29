/**
 * session.* read handlers — events, history, snapshot, tasks, planState.
 *
 * Pure pull side: these handlers only read session state and never
 * interact with the harness turn loop.
 */

import type {
    AttachParams,
    SessionHistory,
    SessionId,
    SessionSnapshot,
    SubagentStartedPayload,
} from "@taco-ai/protocol";
import { ErrorCodes } from "@taco-ai/protocol";
import { viewUserContent } from "../../attachments/userMessageView.ts";
import { createLogger } from "../../lib/logger.ts";
import type { AttachedSession } from "../../runtime/harness/attachedSession.ts";
import { toSessionRuntimeSnapshot } from "../../runtime/harness/sessionRuntimeSnapshot.ts";
import type { ImageContent, TextContent } from "../../runtime/pi/types.ts";
import { readAgentMessages } from "../../runtime/subagent/agentConversation.ts";
import type { SubagentRunTimes } from "../../runtime/subagent/subagentRunTimes.ts";
import type { WorkspaceRuntime } from "../../runtime/workspace.ts";
import { rehydrateAskUserDetails } from "../../tags/index.ts";
import { rehydrateAgentChatReceipts } from "../agentChatHistory.ts";
import { type MethodCtx, RpcHandlerError, registerMethod } from "../methodRegistry.ts";
import { ensureAttached } from "./attachGuard.ts";
import { buildHistoryListDetail, buildTasksGetResult } from "./sessionTasksGet.ts";

const log = createLogger("sidecar.sessionRead");

function toSessionHistory(
    sessionId: AttachParams["sessionId"],
    hist: Awaited<ReturnType<WorkspaceRuntime["getHistory"]>>,
    runTimes: SubagentRunTimes = {},
): SessionHistory {
    type Payload = (typeof hist.entries)[number] extends { message?: infer M } ? M : unknown;
    const hydrated = rehydrateAskUserDetails(hist.entries);
    const entries = hydrated.flatMap((e) => {
        const payload = e.type === "message" && "message" in e ? e.message : e;
        const msg = payload as
            | {
                  role?: unknown;
                  content?: string | (TextContent | ImageContent)[];
                  toolCallId?: unknown;
                  details?: unknown;
              }
            | undefined;
        if (msg && msg.role === "user" && msg.content !== undefined) {
            const view = viewUserContent(msg.content);
            if (view.empty) return [];
            return [
                {
                    id: e.id,
                    parentId: e.parentId,
                    type: e.type,
                    payload: {
                        ...msg,
                        content: view.content,
                        ...(view.userSegments ? { userSegments: view.userSegments } : {}),
                        ...(view.agentProvenance ? { agentProvenance: view.agentProvenance } : {}),
                        ...(view.attachments.length > 0 ? { attachments: view.attachments } : {}),
                    } as Payload,
                    // pi 0.85 stores epoch millis; the wire contract is an ISO string.
                    timestamp: new Date(e.timestamp).toISOString(),
                },
            ];
        }
        let projected: unknown = payload;
        if (msg?.role === "toolResult" && typeof msg.toolCallId === "string") {
            const timing = runTimes[msg.toolCallId];
            if (timing) {
                const details =
                    typeof msg.details === "object" && msg.details !== null
                        ? (msg.details as Record<string, unknown>)
                        : {};
                projected = {
                    ...msg,
                    details: {
                        ...details,
                        startedAt: timing.startedAt,
                        ...(timing.settledAt !== undefined ? { settledAt: timing.settledAt } : {}),
                    },
                };
            }
        }
        return [
            {
                id: e.id,
                parentId: e.parentId,
                type: e.type,
                payload: projected as Payload,
                // pi 0.85 stores epoch millis; the wire contract is an ISO string.
                timestamp: new Date(e.timestamp).toISOString(),
            },
        ];
    });
    return { sessionId, leafEntryId: hist.leafEntryId, entries };
}

async function readRunTimes(
    workspace: WorkspaceRuntime,
    sessionId: SessionId,
): Promise<SubagentRunTimes> {
    const read = (
        workspace as {
            readSubagentRunTimes?: (sid: SessionId) => Promise<SubagentRunTimes>;
        }
    ).readSubagentRunTimes;
    if (!read) return {};
    return await read.call(workspace, sessionId).catch((error: unknown) => {
        log.warn("failed to read subagent run times", {
            sessionId,
            error: error instanceof Error ? error.message : String(error),
        });
        return {};
    });
}

async function readSessionSnapshotFacts(
    workspace: WorkspaceRuntime,
    sessionId: SessionId,
): Promise<{
    readonly sessionKind: "main" | "subagent";
    readonly allowedSenders: ReadonlySet<string>;
}> {
    // The kind and inherited senders both live in the session's fact store;
    // reading once avoids both an extra listSessions() scan and a duplicate IO read.
    const facts = await workspace.getSessionFacts?.(sessionId).catch(() => undefined);
    return {
        sessionKind: facts?.kind === "subagent" ? "subagent" : "main",
        allowedSenders: new Set<string>([sessionId, ...(facts?.inheritedSessionIds ?? [])]),
    };
}

async function readAllowedChatSenders(
    workspace: WorkspaceRuntime,
    sessionId: SessionId,
): Promise<ReadonlySet<string>> {
    return (await readSessionSnapshotFacts(workspace, sessionId)).allowedSenders;
}

type LaneSnapshot = Awaited<ReturnType<AttachedSession["watchSnapshot"]>>["snapshot"];

function cloneLaneSnapshot(snapshot: LaneSnapshot): LaneSnapshot {
    return cloneLaneValue(snapshot);
}

/**
 * Copy the mutable object graph while sharing immutable strings, so multi-MB
 * transcripts with base64 images stay cheap and later source mutations stay invisible.
 */
function cloneLaneValue<T>(value: T): T {
    if (Array.isArray(value)) {
        const copy = new Array(value.length);
        for (let i = 0; i < value.length; i++) copy[i] = cloneLaneValue(value[i]);
        return copy as T;
    }
    if (value !== null && typeof value === "object") {
        const proto = Object.getPrototypeOf(value);
        if (proto !== Object.prototype && proto !== null) {
            return structuredClone(value) as T;
        }
        const copy: Record<string, unknown> = proto === null ? Object.create(null) : {};
        for (const [key, entry] of Object.entries(value)) copy[key] = cloneLaneValue(entry);
        return copy as T;
    }
    return value;
}

export function registerSessionReadHandlers(): void {
    registerMethod("sessionEventsGet", true, async ({ server, params }) => {
        if (!Number.isInteger(params.afterSeq) || params.afterSeq < 0) {
            throw new RpcHandlerError(
                ErrorCodes.InvalidParams,
                "afterSeq must be a non-negative integer",
            );
        }
        // A client replaying across a sidecar restart may reach this
        // before any attach — hydrate so the ring reflects the disk tail.
        await server.hydrateSessionEvents(params.workspace, params.sessionId);
        return server.getSessionEvents(params.workspace, params.sessionId, params.afterSeq);
    });

    registerMethod("sessionHistory", true, async ({ workspace, params }) => {
        const [hist, runTimes, allowedSenders] = await Promise.all([
            workspace.getHistory(params.sessionId),
            readRunTimes(workspace, params.sessionId),
            readAllowedChatSenders(workspace, params.sessionId),
        ]);
        const history = toSessionHistory(params.sessionId, hist, runTimes);
        return workspace.sessionRegistry
            ? rehydrateAgentChatReceipts(
                  history,
                  (id) => workspace.sessionRegistry.withSession(id, readAgentMessages),
                  allowedSenders,
              )
            : history;
    });

    registerMethod("sessionSnapshotGet", true, async ({ workspace, params, server }) => {
        const { sessionKind, allowedSenders } = await readSessionSnapshotFacts(
            workspace,
            params.sessionId,
        );
        // Same restart-window reasoning as sessionEventsGet: lastSeq feeds
        // snapshotSeq, so the ring must know about the disk tail first or
        // the client would adopt snapshotSeq=0 and re-recover on every push.
        await server.hydrateSessionEvents(params.workspace, params.sessionId);
        // Snapshot reads are passive. An attached lane supplies live runtime
        // state; an unattached session remains history-only until an explicit
        // session.attach starts recovery.
        const attached = workspace.getAttached?.(params.sessionId);
        for (let attempt = 0; attempt < 3; attempt++) {
            const beforeSeq = server.getSessionLastSeq(params.workspace, params.sessionId);
            let watch: Awaited<ReturnType<AttachedSession["watchSnapshot"]>> | undefined;
            let changed = false;
            try {
                watch = await attached?.watchSnapshot?.();
                watch?.start(() => {
                    changed = true;
                });
                const source = watch ? cloneLaneSnapshot(watch.snapshot) : undefined;
                // Lane snapshots stop at the latest compaction. Keep the
                // existing full-history contract when that boundary is present.
                const historySource =
                    !source || source.transcript[0]?.type === "compaction"
                        ? await workspace.getHistory(params.sessionId)
                        : { leafEntryId: source.tipId, entries: source.transcript };
                if (source && historySource.leafEntryId !== source.tipId) changed = true;
                const runTimes = await readRunTimes(workspace, params.sessionId);
                const projected = toSessionHistory(params.sessionId, historySource, runTimes);
                const history = workspace.sessionRegistry
                    ? await rehydrateAgentChatReceipts(
                          projected,
                          (id) => workspace.sessionRegistry.withSession(id, readAgentMessages),
                          allowedSenders,
                      )
                    : projected;
                let runtime: SessionSnapshot["runtime"];
                if (source) {
                    const settledBackgroundSubSessionIds =
                        await workspace.settledBackgroundSubSessionIds(params.sessionId);
                    runtime = toSessionRuntimeSnapshot(
                        { ...source, transcript: historySource.entries },
                        {
                            settledBackgroundSubSessionIds,
                            inFlightAgentToolCallIds: workspace.inFlightAgentToolCallIds(
                                params.sessionId,
                            ),
                            pendingCommandPermissions: workspace.permissionBroker.pendingForSession(
                                params.sessionId,
                            ),
                        },
                    );
                    const activeSubagentChatRuns = (
                        workspace as {
                            activeSubagentChatRuns?: (sid: SessionId) => SubagentStartedPayload[];
                        }
                    ).activeSubagentChatRuns?.(params.sessionId);
                    if (activeSubagentChatRuns !== undefined)
                        runtime.activeSubagentChatRuns = activeSubagentChatRuns;
                }
                const tasks =
                    sessionKind === "main" && attached
                        ? buildTasksGetResult(attached.taskStore)
                        : undefined;
                const planState =
                    sessionKind === "main" && attached
                        ? {
                              active: attached.planState.active,
                              currentSlug: attached.planState.currentSlug,
                          }
                        : undefined;
                const afterSeq = server.getSessionLastSeq(params.workspace, params.sessionId);
                if (!changed && beforeSeq === afterSeq) {
                    return {
                        sessionId: params.sessionId,
                        sessionKind,
                        snapshotSeq: afterSeq,
                        history,
                        ...(runtime ? { runtime } : {}),
                        ...(tasks ? { tasks } : {}),
                        ...(planState ? { planState } : {}),
                    } satisfies SessionSnapshot;
                }
            } finally {
                watch?.unsubscribe();
            }
        }
        throw new RpcHandlerError(
            ErrorCodes.SnapshotUnstable,
            "session changed while building snapshot; retry recovery",
        );
    });

    // Pull-side reads must not pin a session: they mount a harness only to read
    // its task/plan state, so they hold no attach reference. A peer that owns
    // the session still tears it down normally.
    registerMethod("sessionTasksGet", true, async ({ workspace, params }) => {
        const attached = await ensureAttached(workspace, params.sessionId);
        return buildTasksGetResult(attached.taskStore);
    });

    registerMethod("sessionPlanStateGet", true, async ({ workspace, params }) => {
        const attached = await ensureAttached(workspace, params.sessionId);
        return {
            active: attached.planState.active,
            currentSlug: attached.planState.currentSlug,
        };
    });

    registerMethod(
        "sessionTaskHistoryGet",
        true,
        async ({ workspace, params }: MethodCtx<AttachParams & { listId: string }>) => {
            const attached = await ensureAttached(workspace, params.sessionId);
            return buildHistoryListDetail(attached.taskStore, params.listId);
        },
    );
}
