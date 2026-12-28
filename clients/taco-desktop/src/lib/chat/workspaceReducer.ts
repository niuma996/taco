/**
 * workspaceReducer — pure transition logic for workspace / session state.
 *
 * Delegates to focused domain sub-reducers under `./reducers/` while preserving
 * the single-store contract, reference-equality no-op checks, and incremental
 * session cache metadata without introducing Immer.
 */

import { reducePermissionsAndTasks } from "./reducers/permissionsAndTasks";
import { reduceSessionLifecycle } from "./reducers/sessionLifecycle";
import { reduceStreamingEvents } from "./reducers/streamingEvents";
import { reduceSubagentState } from "./reducers/subagentState";
import type { WorkspaceAction, WorkspaceState } from "./reducers/types";

export {
    type BackgroundSubagentState,
    createEmptyWorkspace,
    type SessionMeta,
    sortSessionsByUpdatedDesc,
    toSessionMeta,
    type WorkspaceAction,
    type WorkspaceState,
} from "./reducers/types";

export function workspacesReducer(
    state: Record<string, WorkspaceState>,
    action: WorkspaceAction,
): Record<string, WorkspaceState> {
    switch (action.type) {
        case "APPEND_SYSTEM":
        case "APPEND_ASSISTANT_FINAL":
        case "APPEND_USER":
        case "APPEND_QUEUED":
        case "REMOVE_QUEUED":
        case "APPLY_EVENT":
        case "CHILD_MESSAGE_EVENT":
            return reduceStreamingEvents(state, action);
        case "SUBAGENT_SPAWNED":
        case "SUBAGENT_STARTED":
        case "SUBAGENT_SETTLED":
        case "LOAD_SUBAGENT_HISTORY":
            return reduceSubagentState(state, action);
        case "COMMAND_PERMISSION_REQUESTED":
        case "COMMAND_PERMISSION_RESOLVED":
        case "ASKUSER_ANSWERED":
        case "TASKS_UPDATED":
        case "PLAN_STATE_UPDATED":
        case "HISTORY_DETAIL_LOADED":
            return reducePermissionsAndTasks(state, action);
        default:
            return reduceSessionLifecycle(state, action);
    }
}
