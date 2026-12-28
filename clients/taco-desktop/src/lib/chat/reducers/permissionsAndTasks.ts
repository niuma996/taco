/**
 * Command permissions, askUser answers, tasks, and plan state transitions for workspaceReducer.
 */

import { createSessionState, getSessionState } from "../sessionState";
import { attachAskUserAnswers, attachCommandPermission } from "../workspaceMessagePatches";
import { hasKnownSession, omitKey, patchSession, updateWs } from "./helpers";
import { createEmptyWorkspace, type WorkspaceAction, type WorkspaceState } from "./types";

type PermissionsAndTasksAction = Extract<
    WorkspaceAction,
    {
        type:
            | "COMMAND_PERMISSION_REQUESTED"
            | "COMMAND_PERMISSION_RESOLVED"
            | "ASKUSER_ANSWERED"
            | "TASKS_UPDATED"
            | "PLAN_STATE_UPDATED"
            | "HISTORY_DETAIL_LOADED";
    }
>;

export function reducePermissionsAndTasks(
    state: Record<string, WorkspaceState>,
    action: PermissionsAndTasksAction,
): Record<string, WorkspaceState> {
    switch (action.type) {
        case "COMMAND_PERMISSION_REQUESTED":
            return updateWs(
                state[action.cwd]
                    ? state
                    : { ...state, [action.cwd]: createEmptyWorkspace(action.cwd) },
                action.cwd,
                (ws) => ({
                    ...patchSession(ws, action.sid, {
                        messages: attachCommandPermission(
                            getSessionState(ws, action.sid)?.messages ?? [],
                            action.request,
                        ),
                    }),
                    pendingCommandPermissions: {
                        ...ws.pendingCommandPermissions,
                        [action.request.requestId]: action.request,
                    },
                }),
            );
        case "COMMAND_PERMISSION_RESOLVED":
            return updateWs(state, action.cwd, (ws) => ({
                pendingCommandPermissions: omitKey(ws.pendingCommandPermissions, action.requestId),
            }));
        case "ASKUSER_ANSWERED":
            return updateWs(state, action.cwd, (ws) => {
                const sid = action.sid ?? ws.activeSession;
                const session = sid ? getSessionState(ws, sid) : undefined;
                return session && sid
                    ? patchSession(ws, sid, {
                          messages: attachAskUserAnswers(
                              session.messages,
                              action.toolCallId,
                              action.answers,
                          ),
                          askUserPending: omitKey(session.askUserPending, action.toolCallId),
                      })
                    : undefined;
            });
        case "TASKS_UPDATED":
            return updateWs(state, action.cwd, (ws) => {
                if (!hasKnownSession(ws, action.sid)) return undefined;
                return patchSession(ws, action.sid, {
                    taskSnapshot: {
                        active: action.active,
                        history: action.history,
                        updatedAt: Date.now(),
                    },
                });
            });
        case "PLAN_STATE_UPDATED":
            return updateWs(state, action.cwd, (ws) => {
                if (!hasKnownSession(ws, action.sid)) return undefined;
                return patchSession(ws, action.sid, {
                    planState: { active: action.active, currentSlug: action.currentSlug },
                });
            });
        case "HISTORY_DETAIL_LOADED":
            return updateWs(state, action.cwd, (ws) => {
                if (!hasKnownSession(ws, action.sid)) return undefined;
                const session = getSessionState(ws, action.sid) ?? createSessionState();
                return patchSession(ws, action.sid, {
                    historyDetails: {
                        ...session.historyDetails,
                        [action.listId]: { tasks: action.tasks, loadedAt: Date.now() },
                    },
                });
            });
    }
}
