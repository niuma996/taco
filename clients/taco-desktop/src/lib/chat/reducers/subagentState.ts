/**
 * Subagent spawn, continuation run, settlement, and history transitions for workspaceReducer.
 */

import type { SubagentStartedPayload } from "@taco-ai/protocol";
import { createSessionState, getSessionState, mergeSessionHistory } from "../sessionState";
import { backfillSubagentDetails } from "../workspaceMessagePatches";
import {
    applyStartedRun,
    hasChatRunCard,
    isRunTool,
    omitKey,
    patchSession,
    subagentKey,
    updateWs,
} from "./helpers";
import type { WorkspaceAction, WorkspaceState } from "./types";

type SubagentStateAction = Extract<
    WorkspaceAction,
    {
        type:
            | "SUBAGENT_SPAWNED"
            | "SUBAGENT_STARTED"
            | "SUBAGENT_SETTLED"
            | "LOAD_SUBAGENT_HISTORY";
    }
>;

function applySubagentStarted(
    ws: WorkspaceState,
    action: Extract<SubagentStateAction, { type: "SUBAGENT_STARTED" }>,
): Partial<WorkspaceState> | undefined {
    const candidateIds = Object.keys(ws.sessionStatesById).filter((sid) => {
        if (sid === action.parentSessionId) return true;
        return hasChatRunCard(
            getSessionState(ws, sid),
            action.parentToolCallId,
            action.runId,
            action.subSessionId,
            action.messageId,
        );
    });
    let patch: Partial<WorkspaceState> | undefined;
    for (const sid of candidateIds) {
        const current = getSessionState({ ...ws, ...patch }, sid);
        if (!current) continue;
        const spawned =
            ws.subagentSpawned[subagentKey(action.parentSessionId, action.parentToolCallId)];
        if (spawned && spawned.subSessionId !== action.subSessionId) continue;
        const next = applyStartedRun(
            current,
            {
                ...action,
                parentSessionId:
                    action.parentSessionId as SubagentStartedPayload["parentSessionId"],
                subSessionId: action.subSessionId as SubagentStartedPayload["subSessionId"],
            },
            sid === action.parentSessionId,
        );
        if (next) patch = { ...patch, ...patchSession({ ...ws, ...patch }, sid, next) };
    }
    return patch;
}

function applySubagentSettled(
    ws: WorkspaceState,
    action: Extract<SubagentStateAction, { type: "SUBAGENT_SETTLED" }>,
): Partial<WorkspaceState> | undefined {
    // A later chatToAgent run can settle under the original spawn's
    // owner. Without run identity it must not rewrite a terminal run.
    const matches = Object.keys(ws.sessionStatesById).filter((sid) => {
        const s = ws.sessionStatesById[sid];
        if (action.parentSessionId && sid !== action.parentSessionId) {
            const hasPeerCard = hasChatRunCard(
                s,
                action.parentToolCallId,
                action.runId,
                action.subSessionId,
            );
            if (!hasPeerCard) return false;
        }
        return (
            s?.agentToolPending[action.parentToolCallId] ||
            s?.backgroundSubagents[action.parentToolCallId] === "running" ||
            (action.runId !== undefined &&
                s?.backgroundSubagents[action.parentToolCallId] === undefined &&
                hasChatRunCard(s, action.parentToolCallId, action.runId))
        );
    });
    if (!action.parentSessionId && matches.length !== 1) return undefined;
    let patch: Partial<WorkspaceState> | undefined;
    for (const sid of matches) {
        const session = getSessionState({ ...ws, ...patch }, sid) ?? createSessionState();
        const runId = action.runId;
        const activeRunId = session.backgroundRunIds[action.parentToolCallId];
        if (activeRunId !== undefined && runId !== activeRunId) continue;
        const tracksOwner = !action.parentSessionId || sid === action.parentSessionId;
        const messages = session.messages.map((message) =>
            message.kind !== "assistant"
                ? message
                : {
                      ...message,
                      tools: message.tools.map((tool) =>
                          (!tracksOwner && tool.name !== "chatToAgent") ||
                          !isRunTool(tool, action.parentToolCallId, runId)
                              ? tool
                              : {
                                    ...tool,
                                    status: (action.outcome === "error" ? "error" : "ok") as
                                        | "running"
                                        | "ok"
                                        | "error",
                                    details: {
                                        ...((tool.details ?? {}) as object),
                                        status: action.outcome,
                                        ...(runId ? { runId } : {}),
                                        ...(action.startedAt !== undefined
                                            ? { startedAt: action.startedAt }
                                            : {}),
                                        ...(action.settledAt !== undefined
                                            ? { settledAt: action.settledAt }
                                            : {}),
                                    },
                                },
                      ),
                  },
        );
        patch = {
            ...patch,
            ...patchSession({ ...ws, ...patch }, sid, {
                messages,
                ...(tracksOwner
                    ? {
                          agentToolPending: omitKey(
                              session.agentToolPending,
                              action.parentToolCallId,
                          ),
                          backgroundSubagents: {
                              ...session.backgroundSubagents,
                              [action.parentToolCallId]: action.outcome,
                          },
                          // Keep the terminal identity so a replayed started frame
                          // cannot resurrect a run that has already settled.
                          backgroundRunIds:
                              runId === undefined
                                  ? session.backgroundRunIds
                                  : {
                                        ...session.backgroundRunIds,
                                        [action.parentToolCallId]: runId,
                                    },
                      }
                    : {}),
            }),
        };
    }
    return patch;
}

export function reduceSubagentState(
    state: Record<string, WorkspaceState>,
    action: SubagentStateAction,
): Record<string, WorkspaceState> {
    switch (action.type) {
        case "SUBAGENT_SPAWNED":
            return updateWs(state, action.cwd, (ws) => {
                const parent = getSessionState(ws, action.parentSessionId) ?? createSessionState();
                const parentPatch = patchSession(ws, action.parentSessionId, {
                    messages: backfillSubagentDetails(
                        parent.messages,
                        action.parentToolCallId,
                        action.subSessionId,
                        action.agentType,
                        action.startedAt,
                    ),
                    agentToolPending:
                        parent.backgroundSubagents[action.parentToolCallId] !== undefined
                            ? parent.agentToolPending
                            : { ...parent.agentToolPending, [action.parentToolCallId]: true },
                });
                return {
                    ...patchSession({ ...ws, ...parentPatch }, action.subSessionId, {
                        kind: "subagent",
                    }),
                    subagentSpawned: {
                        ...ws.subagentSpawned,
                        [subagentKey(action.parentSessionId, action.parentToolCallId)]: {
                            subSessionId: action.subSessionId,
                            agentType: action.agentType,
                            parentToolCallId: action.parentToolCallId,
                        },
                    },
                };
            });
        case "SUBAGENT_STARTED":
            return updateWs(state, action.cwd, (ws) => applySubagentStarted(ws, action));
        case "SUBAGENT_SETTLED":
            return updateWs(state, action.cwd, (ws) => applySubagentSettled(ws, action));
        case "LOAD_SUBAGENT_HISTORY":
            return updateWs(state, action.cwd, (ws) =>
                patchSession(ws, action.subSessionId, {
                    ...mergeSessionHistory(
                        {
                            ...(getSessionState(ws, action.subSessionId) ?? createSessionState()),
                            ...(action.requestRevision !== undefined
                                ? { historyRequestRevision: action.requestRevision }
                                : {}),
                        },
                        action.messages,
                    ),
                    kind: "subagent",
                }),
            );
    }
}
