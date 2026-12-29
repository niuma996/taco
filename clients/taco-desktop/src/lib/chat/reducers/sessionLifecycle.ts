/**
 * Workspace and session lifecycle transitions for workspaceReducer.
 */

import { queuedItemsFromEvent } from "../chatUtils";
import {
    createSessionState,
    enforceSessionCache,
    executionFromRuntime,
    getSessionState,
    hasSessionCache,
    mergeSessionHistory,
    type SessionState,
    updateSessionMessages,
} from "../sessionState";
import { attachCommandPermission, markRunningShellToolsFailed } from "../workspaceMessagePatches";
import {
    applyStartedRun,
    omitKey,
    omitRequestsForSession,
    patchSession,
    rebuildBackgroundSubagents,
    restorePendingAskUserIds,
    sameBackgroundStates,
    updateWs,
} from "./helpers";
import {
    createEmptyWorkspace,
    sortSessionsByUpdatedDesc,
    type WorkspaceAction,
    type WorkspaceState,
} from "./types";

type SessionLifecycleAction = Extract<
    WorkspaceAction,
    {
        type:
            | "INIT"
            | "UPSERT_WORKSPACE"
            | "REMOVE_WORKSPACE"
            | "SET_ACTIVE"
            | "SIDECAR_RESTARTED"
            | "SESSION_UNCERTAIN"
            | "SET_SESSION_SYNC"
            | "SET_SESSION_EXECUTION"
            | "PIN_SESSION_CACHE"
            | "UNPIN_SESSION_CACHE"
            | "LOAD_SESSIONS"
            | "LOAD_SESSIONS_FAILED"
            | "ADD_SESSION"
            | "PREPARE_SESSION_OPEN"
            | "ATTACH_START"
            | "ATTACH_FAILED"
            | "ATTACH_FINISHED"
            | "ATTACH"
            | "SELECT_SESSION"
            | "SESSION_OPERATION_FINISHED"
            | "ATTACHED_PUSH"
            | "REMOVE_SESSION"
            | "SET_PENDING"
            | "BUMP_SESSION_TIME"
            | "SESSION_RENAMED"
            | "RESTORE_SESSION_SNAPSHOT"
            | "BEGIN_PENDING_NEW_SESSION";
    }
>;

function attachSessionState(
    ws: WorkspaceState,
    action: Extract<SessionLifecycleAction, { type: "ATTACH" }>,
): Partial<WorkspaceState> | undefined {
    const session = getSessionState(ws, action.sid) ?? createSessionState();
    const sameCurrent = ws.activeSession === action.sid && hasSessionCache(ws, action.sid);
    if (
        sameCurrent &&
        !action.activeSubagentChatRuns?.length &&
        action.inFlightAgentToolCallIds === undefined &&
        action.settledBackgroundSubSessionIds === undefined &&
        action.execution === undefined
    )
        return undefined;
    const restored = sameCurrent ? session : mergeSessionHistory(session, action.messages);
    const backgroundSubagents = {
        ...session.backgroundSubagents,
        ...rebuildBackgroundSubagents(
            action.messages,
            action.inFlightAgentToolCallIds,
            action.settledBackgroundSubSessionIds,
        ),
    };
    for (const [id, value] of Object.entries(session.backgroundSubagents))
        if (value !== "running") backgroundSubagents[id] = value;
    let restoredWithRuns = restored;
    for (const run of action.activeSubagentChatRuns ?? []) {
        const next = applyStartedRun(restoredWithRuns, run);
        if (next) {
            restoredWithRuns = next;
            backgroundSubagents[run.parentToolCallId] = "running";
        }
    }
    if (
        sameCurrent &&
        restoredWithRuns === restored &&
        action.execution === undefined &&
        sameBackgroundStates(backgroundSubagents, session.backgroundSubagents)
    )
        return undefined;
    const askUserPending = restorePendingAskUserIds(
        restored.messages,
        restored.askUserPending,
        action.pendingAskUserIds,
    );
    const execution =
        action.executionRevision === undefined ||
        action.executionRevision === (session.executionRevision ?? 0)
            ? action.execution
            : undefined;
    return {
        ...patchSession(ws, action.sid, {
            ...restoredWithRuns,
            askUserPending,
            backgroundSubagents,
            backgroundRunIds: restoredWithRuns.backgroundRunIds,
            ...(execution ? { execution, pending: execution === "running" } : {}),
        }),
        ...(action.makeActive ? { activeSession: action.sid, draftId: undefined } : {}),
        ...(ws.loadingSessionId === action.sid ? { loadingSessionId: undefined } : {}),
    };
}

function restoreSessionSnapshotState(
    ws: WorkspaceState,
    action: Extract<SessionLifecycleAction, { type: "RESTORE_SESSION_SNAPSHOT" }>,
): Partial<WorkspaceState> {
    if (action.runtime) {
        const runtime = action.runtime;
        let messages = action.messages;
        for (const request of runtime.pendingCommandPermissions)
            messages = attachCommandPermission(messages, request);
        const execution = executionFromRuntime(runtime);
        const permissions = {
            ...omitRequestsForSession(ws.pendingCommandPermissions, action.sid),
        };
        for (const request of runtime.pendingCommandPermissions)
            permissions[request.requestId] = request;
        const queued = queuedItemsFromEvent({ queues: runtime.queues });
        let restoredWithRuns: SessionState = {
            ...(getSessionState(ws, action.sid) ?? createSessionState()),
            messages,
            backgroundSubagents: rebuildBackgroundSubagents(
                messages,
                runtime.inFlightAgentToolCallIds,
                runtime.settledBackgroundSubSessionIds,
            ),
            backgroundRunIds: {},
        };
        for (const run of runtime.activeSubagentChatRuns ?? []) {
            const next = applyStartedRun(restoredWithRuns, run);
            if (next) restoredWithRuns = next;
        }
        return {
            ...patchSession(ws, action.sid, {
                ...restoredWithRuns,
                kind: action.sessionKind,
                execution,
                pending: execution === "running",
                queued,
                operation: runtime.operation,
                sync: action.sync ?? "recovering",
                historyLoaded: true,
                truncated: false,
                historyRequestRevision: undefined,
                askUserPending: Object.fromEntries(
                    runtime.pendingAskUserToolCallIds.map((id) => [id, true as const]),
                ),
                agentToolPending: Object.fromEntries(
                    runtime.inFlightAgentToolCallIds.map((id) => [id, true as const]),
                ),
                ...(action.tasks
                    ? { taskSnapshot: { ...action.tasks, updatedAt: Date.now() } }
                    : {}),
                ...(action.planState ? { planState: action.planState } : {}),
            }),
            pendingCommandPermissions: permissions,
        };
    }
    const restored = mergeSessionHistory(
        getSessionState(ws, action.sid) ?? createSessionState(),
        action.messages,
    );
    const askUserPending = restorePendingAskUserIds(
        restored.messages,
        restored.askUserPending,
        action.pendingAskUserIds,
    );
    return patchSession(ws, action.sid, {
        ...restored,
        askUserPending,
        kind: action.sessionKind,
        sync: action.sync ?? restored.sync,
    });
}

export function reduceSessionLifecycle(
    state: Record<string, WorkspaceState>,
    action: SessionLifecycleAction,
): Record<string, WorkspaceState> {
    switch (action.type) {
        case "INIT":
            return Object.fromEntries(
                Object.entries(action.workspaces).map(([cwd, ws]) => [
                    cwd,
                    enforceSessionCache(ws),
                ]),
            );
        case "UPSERT_WORKSPACE":
            return state[action.cwd]
                ? state
                : { ...state, [action.cwd]: createEmptyWorkspace(action.cwd) };
        case "REMOVE_WORKSPACE":
            return omitKey(state, action.cwd);
        case "SET_ACTIVE": {
            const next = { ...state };
            for (const [cwd, ws] of Object.entries(state)) {
                if (ws.active !== (cwd === action.cwd))
                    next[cwd] = { ...ws, active: cwd === action.cwd };
            }
            return next;
        }
        case "SIDECAR_RESTARTED":
            return updateWs(state, action.cwd, (ws) => ({
                sessionStatesById: Object.fromEntries(
                    Object.entries(ws.sessionStatesById).map(([sid, session]) => [
                        sid,
                        {
                            ...updateSessionMessages(
                                session,
                                markRunningShellToolsFailed(session.messages),
                            ),
                            execution: "unknown" as const,
                            sync: "recovering" as const,
                            historyRequestRevision: session.revision,
                            pending: false,
                            queued: [],
                            askUserPending: {},
                            agentToolPending: {},
                            backgroundSubagents: Object.fromEntries(
                                Object.entries(session.backgroundSubagents).filter(
                                    ([, value]) => value !== "running",
                                ),
                            ),
                        },
                    ]),
                ),
                pendingCommandPermissions: {},
            }));
        case "SESSION_UNCERTAIN":
            return updateWs(state, action.cwd, (ws) =>
                patchSession(ws, action.sid, {
                    execution: "unknown",
                    sync: "incomplete",
                    pending: false,
                }),
            );
        case "SET_SESSION_SYNC":
            return updateWs(state, action.cwd, (ws) =>
                patchSession(ws, action.sid, {
                    sync: action.sync,
                    ...(action.sync === "recovering"
                        ? { historyRequestRevision: getSessionState(ws, action.sid)?.revision ?? 0 }
                        : {}),
                }),
            );
        case "SET_SESSION_EXECUTION":
            return updateWs(state, action.cwd, (ws) =>
                patchSession(ws, action.sid, {
                    execution: action.execution,
                    pending: action.execution === "running",
                }),
            );
        case "PIN_SESSION_CACHE":
            return updateWs(state, action.cwd, (ws) => ({
                sessionCachePins: {
                    ...ws.sessionCachePins,
                    [action.sid]: (ws.sessionCachePins[action.sid] ?? 0) + 1,
                },
            }));
        case "UNPIN_SESSION_CACHE":
            return updateWs(state, action.cwd, (ws) => {
                const count = ws.sessionCachePins[action.sid] ?? 0;
                if (count <= 0) return undefined;
                const sessionCachePins = { ...ws.sessionCachePins };
                if (count === 1) delete sessionCachePins[action.sid];
                else sessionCachePins[action.sid] = count - 1;
                return { sessionCachePins };
            });
        case "LOAD_SESSIONS": {
            const ws = state[action.cwd] ?? createEmptyWorkspace(action.cwd);
            return updateWs({ ...state, [action.cwd]: ws }, action.cwd, (existing) => ({
                sessions: sortSessionsByUpdatedDesc(
                    action.append ? [...existing.sessions, ...action.sessions] : action.sessions,
                ),
                listCursor: action.nextCursor,
                listTotal: action.total,
                listLoadError: undefined,
            }));
        }
        case "LOAD_SESSIONS_FAILED": {
            const ws = state[action.cwd];
            if (!ws) return state;
            return updateWs(state, action.cwd, () => ({
                listLoadError: action.error,
            }));
        }
        case "ADD_SESSION":
            return updateWs(state, action.cwd, (ws) => ({
                ...patchSession(
                    ws,
                    action.session.id,
                    getSessionState(ws, action.session.id)
                        ? {}
                        : { sync: "current", execution: "unknown" },
                ),
                sessions: sortSessionsByUpdatedDesc([...ws.sessions, action.session]),
                ...(ws.listTotal === undefined ? {} : { listTotal: ws.listTotal + 1 }),
                ...(action.makeActive === false
                    ? {}
                    : { activeSession: action.session.id, draftId: undefined }),
            }));
        case "PREPARE_SESSION_OPEN": {
            const ws = state[action.cwd] ?? createEmptyWorkspace(action.cwd);
            return updateWs({ ...state, [action.cwd]: ws }, action.cwd, (existing) => {
                if (existing.activeSession === action.sid) {
                    return existing.loadingSessionId === undefined
                        ? undefined
                        : { loadingSessionId: undefined };
                }
                if (hasSessionCache(existing, action.sid)) {
                    return {
                        ...patchSession(existing, action.sid, {}),
                        activeSession: action.sid,
                        draftId: undefined,
                        loadingSessionId: undefined,
                    };
                }
                const session = getSessionState(existing, action.sid) ?? createSessionState();
                return {
                    ...patchSession(existing, action.sid, {
                        sync: "recovering",
                        historyRequestRevision: session.revision,
                    }),
                    activeSession: undefined,
                    draftId: undefined,
                    loadingSessionId: action.sid,
                };
            });
        }
        case "ATTACH_START":
            return updateWs(state, action.cwd, (ws) => {
                if (ws.activeSession === action.sid)
                    return ws.loadingSessionId === undefined
                        ? undefined
                        : { loadingSessionId: undefined };
                const session = getSessionState(ws, action.sid) ?? createSessionState();
                if (hasSessionCache(ws, action.sid))
                    return {
                        ...patchSession(ws, action.sid, {}),
                        activeSession: action.sid,
                        draftId: undefined,
                        loadingSessionId: undefined,
                    };
                if (ws.loadingSessionId === action.sid) return undefined;
                return {
                    ...patchSession(ws, action.sid, {
                        sync: "recovering",
                        historyRequestRevision: session.revision,
                    }),
                    loadingSessionId: action.sid,
                };
            });
        case "ATTACH_FAILED":
            return updateWs(state, action.cwd, (ws) =>
                ws.loadingSessionId === action.sid
                    ? {
                          ...patchSession(ws, action.sid, { sync: "incomplete" }),
                          loadingSessionId: undefined,
                      }
                    : undefined,
            );
        case "ATTACH_FINISHED":
            return updateWs(state, action.cwd, (ws) =>
                ws.loadingSessionId === action.sid ? { loadingSessionId: undefined } : undefined,
            );
        case "ATTACH":
            return updateWs(state, action.cwd, (ws) => attachSessionState(ws, action));
        case "SELECT_SESSION":
            return updateWs(state, action.cwd, () => ({
                activeSession: action.sid,
                draftId: undefined,
                loadingSessionId: undefined,
            }));
        case "SESSION_OPERATION_FINISHED":
            return updateWs(state, action.cwd, (ws) =>
                getSessionState(ws, action.sid)?.operation?.kind === action.kind
                    ? patchSession(ws, action.sid, { operation: null })
                    : undefined,
            );
        case "ATTACHED_PUSH":
            return state;
        case "REMOVE_SESSION":
            return updateWs(state, action.cwd, (ws) => ({
                sessions: ws.sessions.filter((s) => s.id !== action.sid),
                sessionStatesById: omitKey(ws.sessionStatesById, action.sid),
                sessionCachePins: omitKey(ws.sessionCachePins, action.sid),
                ...(ws.activeSession === action.sid ? { activeSession: undefined } : {}),
                ...(ws.loadingSessionId === action.sid ? { loadingSessionId: undefined } : {}),
                ...(ws.listTotal === undefined ? {} : { listTotal: Math.max(0, ws.listTotal - 1) }),
                pendingCommandPermissions: omitRequestsForSession(
                    ws.pendingCommandPermissions,
                    action.sid,
                ),
            }));
        case "SET_PENDING":
            return updateWs(state, action.cwd, (ws) =>
                patchSession(ws, action.sid, {
                    execution: action.pending ? "running" : "idle",
                    pending: action.pending,
                }),
            );
        case "BUMP_SESSION_TIME":
        case "SESSION_RENAMED":
            return updateWs(state, action.cwd, (ws) =>
                ws.sessions.some((s) => s.id === action.sid)
                    ? {
                          sessions:
                              action.type === "BUMP_SESSION_TIME"
                                  ? sortSessionsByUpdatedDesc(
                                        ws.sessions.map((s) =>
                                            s.id === action.sid
                                                ? { ...s, updatedAt: action.updatedAt }
                                                : s,
                                        ),
                                    )
                                  : ws.sessions.map((s) =>
                                        s.id === action.sid ? { ...s, name: action.name } : s,
                                    ),
                      }
                    : undefined,
            );
        case "RESTORE_SESSION_SNAPSHOT":
            return updateWs(state, action.cwd, (ws) => restoreSessionSnapshotState(ws, action));
        case "BEGIN_PENDING_NEW_SESSION":
            return updateWs(state, action.cwd, () => ({
                activeSession: undefined,
                loadingSessionId: undefined,
                draftId: action.draftId,
            }));
    }
}
