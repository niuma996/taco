/**
 * Shared types and factories for workspaceReducer and its domain sub-reducers.
 */

import type {
    AgentMessage,
    CommandPermissionRequest,
    PlanStateUpdatedParams,
    SessionListResult,
    SessionSnapshot,
    SubagentStartedPayload,
    TaskItem,
    TaskListMeta,
    TasksUpdatedParams,
} from "@taco-ai/protocol";
import type { QueuedUiItem, SessionEventLike, UiMessage } from "../chatUtils";
import type {
    BackgroundSubagentState,
    SessionExecution,
    SessionState,
    SessionSync,
    SubagentSpawnedEntry,
} from "../sessionState";

export interface SessionMeta {
    id: string;
    createdAt: string;
    /** ISO mtime of the .jsonl (server-supplied). Falls back to createdAt when
     *  the transcript mtime could not be read. */
    updatedAt?: string;
    filePath?: string;
    /** User-defined title; falls back to first 8 chars of id when unset. */
    name?: string;
    /** Estimated message count (server-supplied), for sizing the loading skeleton. */
    messageCount?: number;
}

/** Map a server session entry to client SessionMeta. */
export function toSessionMeta(s: NonNullable<SessionListResult["sessions"]>[number]): SessionMeta {
    return {
        id: s.id,
        createdAt: s.createdAt,
        updatedAt: s.updatedAt,
        filePath: s.filePath,
        name: s.name,
        messageCount: s.messageCount,
    };
}

export type { BackgroundSubagentState } from "../sessionState";

export interface WorkspaceState {
    cwd: string;
    active: boolean;
    sessions: SessionMeta[];
    activeSession?: string;
    draftId?: string;
    sessionStatesById: Record<string, SessionState>;
    sessionCachePins: Record<string, number>;
    subagentSpawned: Record<string, SubagentSpawnedEntry>;
    pendingCommandPermissions: Record<string, CommandPermissionRequest>;
    listCursor?: { updatedAt: string; id: string };
    listTotal?: number;
    /** Error from the most recent failed initial session-list load. Cleared on success. */
    listLoadError?: string;
    loadingSessionId?: string;
}

/**
 * Empty WorkspaceState factory. Single source of truth for the default shape
 * — every code path that allocates a fresh state (INIT placeholder, LOAD_SESSIONS
 * base, ATTACH resets, openWorkspace inserts) goes through this.
 */
export function createEmptyWorkspace(cwd: string, active = false): WorkspaceState {
    return {
        cwd,
        active,
        activeSession: undefined,
        sessions: [],
        sessionStatesById: {},
        sessionCachePins: {},
        subagentSpawned: {},
        pendingCommandPermissions: {},
        listCursor: undefined,
        listTotal: undefined,
        listLoadError: undefined,
    };
}

export type WorkspaceAction =
    | { type: "INIT"; workspaces: Record<string, WorkspaceState> }
    | { type: "UPSERT_WORKSPACE"; cwd: string }
    | { type: "SESSION_UNCERTAIN"; cwd: string; sid: string }
    | { type: "SET_SESSION_SYNC"; cwd: string; sid: string; sync: SessionSync }
    | { type: "SET_SESSION_EXECUTION"; cwd: string; sid: string; execution: SessionExecution }
    | { type: "PIN_SESSION_CACHE"; cwd: string; sid: string }
    | { type: "UNPIN_SESSION_CACHE"; cwd: string; sid: string }
    | { type: "REMOVE_WORKSPACE"; cwd: string }
    | { type: "SIDECAR_RESTARTED"; cwd: string }
    | { type: "SET_ACTIVE"; cwd: string }
    | {
          type: "LOAD_SESSIONS";
          cwd: string;
          sessions: SessionMeta[];
          /** Server's pagination cursor for the next page; undefined = no more. */
          nextCursor?: { updatedAt: string; id: string };
          /** Total session count (only when the server returned the full list). */
          total?: number;
          /** Append to existing sessions (paged load-more) instead of replacing. */
          append?: boolean;
      }
    | { type: "LOAD_SESSIONS_FAILED"; cwd: string; error: string }
    | { type: "ADD_SESSION"; cwd: string; session: SessionMeta; makeActive?: boolean }
    /** Synchronously switch a workspace into opening `sid` without flashing its previous session. */
    | { type: "PREPARE_SESSION_OPEN"; cwd: string; sid: string }
    /** The user opened `sid`; its attach + history load is in flight. */
    | { type: "ATTACH_START"; cwd: string; sid: string }
    /** Opening `sid` failed before any history arrived; fall back to what was shown. */
    | { type: "ATTACH_FAILED"; cwd: string; sid: string }
    | { type: "ATTACH_FINISHED"; cwd: string; sid: string }
    | {
          type: "ATTACH";
          cwd: string;
          /** Explicit false installs background history without changing selection. */
          makeActive: boolean;
          sid: string;
          messages: UiMessage[];
          /** askUser toolCallIds still waiting in history — restore pending so selection can resume the turn */
          pendingAskUserIds?: string[];
          /** Authoritative live state from session.attach; absent when the attach
           *  result reports no execution. */
          execution?: SessionExecution;
          /** Reject an attach result if a newer lifecycle event already owns execution. */
          executionRevision?: number;
          /** Background spawns still running, from the attach response. */
          inFlightAgentToolCallIds?: readonly string[];
          /** Child session ids that already produced a result file. */
          settledBackgroundSubSessionIds?: readonly string[];
          /** Active continuation runs restored after history. */
          activeSubagentChatRuns?: readonly SubagentStartedPayload[];
      }
    | { type: "SELECT_SESSION"; cwd: string; sid: string }
    | {
          type: "SESSION_OPERATION_FINISHED";
          cwd: string;
          sid: string;
          kind: "run" | "compaction" | "navigation";
      }
    | { type: "ATTACHED_PUSH"; cwd: string; sid: string }
    | {
          type: "COMMAND_PERMISSION_REQUESTED";
          cwd: string;
          sid: string;
          request: CommandPermissionRequest;
      }
    /** From the `command_permission.resolved` push; cards re-derive their buttons from the table. */
    | { type: "COMMAND_PERMISSION_RESOLVED"; cwd: string; requestId: string }
    | { type: "REMOVE_SESSION"; cwd: string; sid: string }
    | { type: "SET_PENDING"; cwd: string; sid: string; pending: boolean }
    | { type: "BUMP_SESSION_TIME"; cwd: string; sid: string; updatedAt: string }
    | { type: "SESSION_RENAMED"; cwd: string; sid: string; name: string }
    | { type: "APPEND_SYSTEM"; cwd: string; sid: string; msg: UiMessage }
    | {
          type: "APPEND_ASSISTANT_FINAL";
          cwd: string;
          sid: string;
          reply: AgentMessage;
          preserveExecution?: boolean;
      }
    | {
          /** The matching server message replaces this optimistic row by text. */
          type: "APPEND_USER";
          cwd: string;
          sid?: string;
          msg: UiMessage;
      }
    | {
          /** Local placeholder row shown while an enqueue RPC is in flight. */
          type: "APPEND_QUEUED";
          cwd: string;
          sid: string;
          item: QueuedUiItem;
      }
    | {
          /**
           * Drop one queued row by id: retires an optimistic row once its enqueue
           * RPC settles, or removes a server row optimistically on cancel.
           */
          type: "REMOVE_QUEUED";
          cwd: string;
          sid: string;
          id: string;
      }
    | {
          type: "APPLY_EVENT";
          cwd: string;
          sid: string;
          suppressedThinking: boolean;
          now: number;
          ev: SessionEventLike;
      }
    | {
          type: "SUBAGENT_SPAWNED";
          cwd: string;
          parentSessionId: string;
          parentToolCallId: string;
          subSessionId: string;
          agentType: string;
          startedAt?: number;
      }
    | {
          type: "SUBAGENT_SETTLED";
          cwd: string;
          parentSessionId?: string;
          parentToolCallId: string;
          outcome: Exclude<BackgroundSubagentState, "running">;
          runId?: string;
          subSessionId?: string;
          startedAt?: number;
          settledAt?: number;
      }
    | {
          type: "SUBAGENT_STARTED";
          cwd: string;
          parentSessionId: string;
          parentToolCallId: string;
          subSessionId: string;
          agentType: string;
          runId: string;
          messageId?: string;
          startedAt?: number;
      }
    | {
          type: "CHILD_MESSAGE_EVENT";
          cwd: string;
          subSessionId: string;
          ev: SessionEventLike;
          now: number;
          suppressedThinking: boolean;
      }
    | {
          type: "LOAD_SUBAGENT_HISTORY";
          cwd: string;
          subSessionId: string;
          messages: UiMessage[];
          requestRevision?: number;
      }
    | {
          /** Authoritative state rebuilt after the realtime replay window was lost. */
          type: "RESTORE_SESSION_SNAPSHOT";
          cwd: string;
          sid: string;
          sessionKind: "main" | "subagent";
          messages: UiMessage[];
          pendingAskUserIds?: string[];
          /** Replay after this snapshot must reach its watermark before sync is current. */
          sync?: "recovering";
          runtime?: SessionSnapshot["runtime"];
          tasks?: SessionSnapshot["tasks"];
          planState?: SessionSnapshot["planState"];
      }
    | {
          type: "ASKUSER_ANSWERED";
          cwd: string;
          sid?: string;
          toolCallId: string;
          /** Selected answers: question text -> option label (single) or label array (multi). */
          answers: Record<string, string | string[]>;
      }
    | {
          type: "TASKS_UPDATED";
          cwd: string;
          sid: string;
          active: TasksUpdatedParams["active"];
          history: TaskListMeta[];
      }
    | {
          type: "PLAN_STATE_UPDATED";
          cwd: string;
          sid: string;
          active: PlanStateUpdatedParams["active"];
          currentSlug: PlanStateUpdatedParams["currentSlug"];
      }
    | {
          /** UI expand of a history list writes its full task details (per-session + per-listId isolated). */
          type: "HISTORY_DETAIL_LOADED";
          cwd: string;
          sid: string;
          listId: string;
          tasks: TaskItem[];
      }
    | {
          /**
           * Clear the active session + messages without any backend call. The first real
           * send creates the session with `initialPrompt` and pulls the id from the response.
           */
          type: "BEGIN_PENDING_NEW_SESSION";
          cwd: string;
          draftId?: string;
      };

/** Sessions sorted by updatedAt desc, falling back to createdAt when the
 *  transcript mtime is unavailable. Equal timestamps keep insertion order (V8 stable sort). */
export function sortSessionsByUpdatedDesc(sessions: SessionMeta[]): SessionMeta[] {
    return [...sessions].sort((a, b) => {
        const aTime = new Date(a.updatedAt ?? a.createdAt).getTime();
        const bTime = new Date(b.updatedAt ?? b.createdAt).getTime();
        return bTime - aTime;
    });
}
