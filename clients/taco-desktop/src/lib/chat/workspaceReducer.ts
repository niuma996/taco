/**
 * workspaceReducer — pure transition logic for workspace / session state.
 *
 * Extracted from useWorkspaces: no React dependency, independently testable.
 * All actions are pure functional updates (never mutate input state; the
 * in-place assignment in APPEND_ASSISTANT_FINAL targets a cloned array element,
 * not the original state).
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
import { applyEventToMessages } from "./applyEventToMessages";
import type { QueuedUiItem, SessionEventLike, UiMessage, UiToolCall } from "./chatUtils";
import { AGENT_TOOL_NAMES, isBackgroundLaunchDetails, queuedItemsFromEvent } from "./chatUtils";
import {
    type BackgroundSubagentState,
    createSessionState,
    enforceSessionCache,
    getSessionState,
    hasSessionCache,
    mergeSessionHistory,
    type SessionExecution,
    type SessionState,
    type SessionSync,
    type SubagentSpawnedEntry,
    updateSessionMessages,
} from "./sessionState";

import {
    attachAskUserAnswers,
    attachCommandPermission,
    backfillSubagentDetails,
    markRunningShellToolsFailed,
    mergeAssistantFinal,
} from "./workspaceMessagePatches";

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

export type { BackgroundSubagentState } from "./sessionState";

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
 * Composite key: different toolCallIds under the same parentSessionId are different
 * agent calls and must be mapped separately. Reverse lookup via the
 * `parentSessionId + parentToolCallId` pair.
 */
function subagentKey(parentSessionId: string, parentToolCallId: string): string {
    return `${parentSessionId}:${parentToolCallId}`;
}

/**
 * askUser / planExit share the same UI trigger: terminate with `questions`
 * + a two-state `waiting` flag. Both tools write `details.questions` and
 * drive the same pending/answered UX — treating them separately in the
 * reducer was the original duplication smell.
 */
function isAskUserStyleTool(toolName: string | undefined): boolean {
    return toolName === "askUser" || toolName === "planExit";
}

/**
 * Empty WorkspaceState factory. Single source of truth for the default shape
 * — every code path that allocates a fresh state (INIT placeholder, LOAD_SESSIONS
 * base, ATTACH resets, openWorkspace inserts) goes through this. Adding a new
 * state field becomes a one-line change here instead of a 4-place sync.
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
          /** Selected answers: question text → option label (single) or label array (multi). */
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
           * send (sendPrompt's `!ws?.activeSession` branch) creates the session with
           * `initialPrompt` and pulls the id from the response. Until then, the workspace
           * sits in an empty state — sessions list is kept so the user can re-attach.
           */
          type: "BEGIN_PENDING_NEW_SESSION";
          cwd: string;
          draftId?: string;
      };

/** Sessions sorted by updatedAt desc, falling back to createdAt when the
 *  transcript mtime is unavailable. Backend order is unreliable,
 *  "most recently active on top" is a fixed UI contract. Equal timestamps keep
 *  insertion order (V8 stable sort). */
export function sortSessionsByUpdatedDesc(sessions: SessionMeta[]): SessionMeta[] {
    return [...sessions].sort((a, b) => {
        const aTime = new Date(a.updatedAt ?? a.createdAt).getTime();
        const bTime = new Date(b.updatedAt ?? b.createdAt).getTime();
        return bTime - aTime;
    });
}

/**
 * Drop one key from a record, returning the original reference when the key is
 * absent so callers keep their no-op identity checks. Replaces the
 * `const { [k]: _, ...rest }` + `void _` dance the omit sites used to repeat.
 */
function omitKey<V>(map: Record<string, V>, key: string): Record<string, V> {
    if (!(key in map)) return map;
    const next = { ...map };
    delete next[key];
    return next;
}

function omitRequestsForSession(
    map: Record<string, CommandPermissionRequest>,
    sid: string,
): Record<string, CommandPermissionRequest> {
    const entries = Object.entries(map);
    const kept = entries.filter(
        ([, r]) => r.sessionId !== sid && (r.displaySessionId ?? r.sessionId) !== sid,
    );
    return kept.length === entries.length ? map : Object.fromEntries(kept);
}

/**
 * Rebuild `backgroundSubagents` from a freshly loaded history.
 *
 * The live map is in-memory, so switching sessions or restarting loses it —
 * and without it every background spawn falls back to its tool call, which has
 * reported `ok` since launch. Three signals put each one back:
 *
 *  - `details.status === "launched"` (persisted) says it was a background spawn
 *  - the attach response's in-flight list says it is still running *now*
 *  - a result file for its child session says it settled at some point, which
 *    is the only evidence that survives the process that ran it
 *
 * Neither running nor settled means the child stopped without finishing — the
 * sidecar exited mid-run — so it is reported as an error rather than silently
 * reading as complete. The result file cannot say *which* outcome, so a settled
 * child reads as `completed`; its own session holds the detail.
 */
function rebuildBackgroundSubagents(
    messages: readonly UiMessage[],
    inFlightAgentToolCallIds: readonly string[] | undefined,
    settledBackgroundSubSessionIds: readonly string[] | undefined,
): Record<string, BackgroundSubagentState> {
    const inFlight = new Set(inFlightAgentToolCallIds ?? []);
    const settled = new Set(settledBackgroundSubSessionIds ?? []);
    const out: Record<string, BackgroundSubagentState> = {};
    for (const message of messages) {
        if (message.kind !== "assistant") continue;
        for (const tool of message.tools ?? []) {
            if (!AGENT_TOOL_NAMES.has(tool.name) || typeof tool.id !== "string") continue;
            if (!isBackgroundLaunchDetails(tool.details)) continue;
            const subSessionId = (tool.details as { subSessionId?: unknown }).subSessionId;
            if (inFlight.has(tool.id)) {
                out[tool.id] = "running";
            } else if (typeof subSessionId === "string" && settled.has(subSessionId)) {
                out[tool.id] = "completed";
            } else {
                out[tool.id] = "error";
            }
        }
    }
    return out;
}

/** Shallow equality for backgroundSubagents, so a no-change refresh keeps
 *  the no-op identity (updateWs hands the original state back). */
function sameBackgroundStates(
    a: Record<string, BackgroundSubagentState>,
    b: Record<string, BackgroundSubagentState>,
): boolean {
    const aKeys = Object.keys(a);
    return aKeys.length === Object.keys(b).length && aKeys.every((k) => a[k] === b[k]);
}

function updateWs(
    state: Record<string, WorkspaceState>,
    cwd: string,
    patch: (ws: WorkspaceState) => Partial<WorkspaceState> | undefined,
): Record<string, WorkspaceState> {
    const existing = state[cwd];
    if (!existing) return state;
    const next = patch(existing);
    if (!next) return state;
    const ws = enforceSessionCache({ ...existing, ...next });
    return { ...state, [cwd]: ws };
}

function hasKnownSession(ws: WorkspaceState, sid: string): boolean {
    return (
        getSessionState(ws, sid) !== undefined ||
        ws.activeSession === sid ||
        ws.sessions.some((s) => s.id === sid)
    );
}

function patchSession(
    ws: WorkspaceState,
    sid: string,
    patch: Partial<SessionState>,
): Partial<WorkspaceState> {
    const previous = getSessionState(ws, sid) ?? createSessionState();
    const updated = patch.messages ? updateSessionMessages(previous, patch.messages) : previous;
    const executionRevision =
        patch.execution !== undefined && patch.execution !== previous.execution
            ? (previous.executionRevision ?? 0) + 1
            : (previous.executionRevision ?? 0);
    const lastAccess =
        Math.max(0, ...Object.values(ws.sessionStatesById).map((s) => s.lastAccess)) + 1;
    return {
        sessionStatesById: {
            ...ws.sessionStatesById,
            [sid]: {
                ...updated,
                ...patch,
                ...(patch.messages
                    ? {
                          messages: updated.messages,
                          revision: updated.revision,
                          messageVersions: updated.messageVersions,
                          cacheBytes: updated.cacheBytes,
                          subagentInputVersion: updated.subagentInputVersion,
                      }
                    : {}),
                executionRevision,
                lastAccess,
            },
        },
    };
}

function isRunTool(
    tool: UiToolCall,
    parentToolCallId: string,
    runId: string | undefined,
    subSessionId?: string,
    messageId?: string,
): boolean {
    if (tool.name === "agent") return tool.id === parentToolCallId;
    if (tool.name !== "chatToAgent") return false;
    const details = (tool.details ?? {}) as {
        runId?: unknown;
        subSessionId?: unknown;
        messageId?: unknown;
    };
    return (
        runId !== undefined &&
        (details.runId === runId || (messageId !== undefined && details.messageId === messageId)) &&
        (subSessionId === undefined || details.subSessionId === subSessionId)
    );
}

function hasChatRunCard(
    session: SessionState | undefined,
    parentToolCallId: string,
    runId: string | undefined,
    subSessionId?: string,
    messageId?: string,
): boolean {
    return (
        session?.messages.some(
            (message) =>
                message.kind === "assistant" &&
                message.tools.some(
                    (tool) =>
                        tool.name === "chatToAgent" &&
                        isRunTool(tool, parentToolCallId, runId, subSessionId, messageId),
                ),
        ) ?? false
    );
}

function applyStartedRun(
    session: SessionState,
    owner: Omit<SubagentStartedPayload, "startedAt"> & { startedAt?: number },
    tracksOwner = true,
): SessionState | undefined {
    if (!owner.runId || session.backgroundRunIds[owner.parentToolCallId] === owner.runId)
        return undefined;
    const card = session.messages
        .flatMap((message) => (message.kind === "assistant" ? message.tools : []))
        .find(
            (tool) =>
                (tracksOwner || tool.name === "chatToAgent") &&
                isRunTool(
                    tool,
                    owner.parentToolCallId,
                    owner.runId,
                    owner.subSessionId,
                    owner.messageId,
                ),
        );
    if (!card) return undefined;
    const details = (card.details ?? {}) as {
        subSessionId?: unknown;
        runId?: unknown;
        status?: unknown;
    };
    if (
        !tracksOwner &&
        details.runId === owner.runId &&
        (details.status === "completed" ||
            details.status === "error" ||
            details.status === "aborted")
    )
        return undefined;
    if (typeof details.subSessionId === "string" && details.subSessionId !== owner.subSessionId)
        return undefined;
    const messages = session.messages.map((message) =>
        message.kind !== "assistant"
            ? message
            : {
                  ...message,
                  tools: message.tools.map((tool) =>
                      (!tracksOwner && tool.name !== "chatToAgent") ||
                      !isRunTool(
                          tool,
                          owner.parentToolCallId,
                          owner.runId,
                          owner.subSessionId,
                          owner.messageId,
                      )
                          ? tool
                          : {
                                ...tool,
                                status: "running" as const,
                                details: {
                                    ...((tool.details ?? {}) as Record<string, unknown>),
                                    subSessionId: owner.subSessionId,
                                    agentType: owner.agentType,
                                    runId: owner.runId,
                                    status: "started",
                                    ...(owner.messageId ? { messageId: owner.messageId } : {}),
                                    ...(owner.startedAt !== undefined
                                        ? { startedAt: owner.startedAt, settledAt: undefined }
                                        : {}),
                                },
                            },
                  ),
              },
    );
    if (!tracksOwner) return { ...session, messages };
    return {
        ...session,
        messages,
        backgroundSubagents: {
            ...session.backgroundSubagents,
            [owner.parentToolCallId]: "running",
        },
        backgroundRunIds: {
            ...session.backgroundRunIds,
            [owner.parentToolCallId]: owner.runId,
        },
    };
}

function applySessionEvent(
    ws: WorkspaceState,
    sid: string,
    action: Extract<WorkspaceAction, { type: "APPLY_EVENT" | "CHILD_MESSAGE_EVENT" }>,
): Partial<WorkspaceState> {
    const session = getSessionState(ws, sid) ?? createSessionState();
    const ev = action.ev;
    let messages = applyEventToMessages(session.messages, ev, {
        now: action.now,
        suppressedThinking: action.suppressedThinking,
    }).messages;
    let execution = session.execution;
    let pending = session.pending;
    if (ev.type === "run_start" || ev.type === "run_end") {
        execution = ev.type === "run_start" ? "running" : "idle";
        pending = execution === "running";
    }
    let queued = session.queued;
    if (ev.type === "queue_update") {
        queued = [...queued.filter((q) => q.optimistic), ...queuedItemsFromEvent(ev)];
    } else if (ev.type === "operation_abort" && !ev.queuePreserved) {
        queued = [];
    }
    let askUserPending = session.askUserPending;
    let agentToolPending = session.agentToolPending;
    let backgroundSubagents = session.backgroundSubagents;
    if (ev.type === "ask_user_answer") {
        messages = attachAskUserAnswers(messages, ev.toolCallId, ev.answers);
        askUserPending = omitKey(askUserPending, ev.toolCallId);
    }
    if (ev.type === "tool_end") {
        const id = ev.toolCallId ?? "";
        if (!ev.isError && isAskUserStyleTool(ev.toolName)) {
            askUserPending =
                (ev.result?.details as { waiting?: boolean } | undefined)?.waiting === true
                    ? { ...askUserPending, [id]: true }
                    : omitKey(askUserPending, id);
        }
        if (ev.toolName === "agent" || ev.toolName === "skill")
            agentToolPending = omitKey(agentToolPending, id);
        if (ev.toolName === "agent" && isBackgroundLaunchDetails(ev.result?.details))
            backgroundSubagents = { ...backgroundSubagents, [id]: "running" };
        if (ev.toolName === "chatToAgent") {
            agentToolPending = omitKey(agentToolPending, id);
            const receipt = ev.result?.details as
                | { messageId?: string; subSessionId?: string; status?: string }
                | undefined;
            const owner =
                receipt?.messageId && (receipt.status === "queued" || receipt.status === "started")
                    ? [
                          ...messages,
                          ...Object.entries(ws.sessionStatesById).flatMap(([sessionId, state]) =>
                              sessionId === sid ? [] : state.messages,
                          ),
                      ]
                          .flatMap((m) => (m.kind === "assistant" ? m.tools : []))
                          .find((tool) => {
                              const details = tool.details as
                                  | { messageId?: string; subSessionId?: string; runId?: string }
                                  | undefined;
                              return (
                                  tool.name === "agent" &&
                                  details !== undefined &&
                                  details.messageId === receipt.messageId &&
                                  details.subSessionId === receipt.subSessionId &&
                                  details.runId !== undefined
                              );
                          })
                    : undefined;
            if (owner) {
                const details = owner.details as {
                    runId: string;
                    status: string;
                    agentType?: string;
                };
                messages = messages.map((m) =>
                    m.kind !== "assistant"
                        ? m
                        : {
                              ...m,
                              tools: m.tools.map((tool) =>
                                  tool.id !== id
                                      ? tool
                                      : {
                                            ...tool,
                                            status:
                                                details.status === "started"
                                                    ? "running"
                                                    : details.status === "error"
                                                      ? "error"
                                                      : "ok",
                                            details: {
                                                ...((tool.details ?? {}) as object),
                                                runId: details.runId,
                                                status: details.status,
                                                agentType: details.agentType,
                                            },
                                        },
                              ),
                          },
                );
            }
        }
    }
    return patchSession(ws, sid, {
        messages,
        execution,
        pending,
        queued,
        askUserPending,
        agentToolPending,
        backgroundSubagents,
        ...((ev.type === "run_end" && session.operation?.kind === "run") ||
        (ev.type === "navigation_end" && session.operation?.kind === "navigation")
            ? { operation: null }
            : {}),
        ...(action.type === "CHILD_MESSAGE_EVENT" ? { kind: "subagent" } : {}),
    });
}

export function workspacesReducer(
    state: Record<string, WorkspaceState>,
    action: WorkspaceAction,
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
            return updateWs(state, action.cwd, (ws) => {
                const session = getSessionState(ws, action.sid) ?? createSessionState();
                const sameCurrent =
                    ws.activeSession === action.sid && hasSessionCache(ws, action.sid);
                if (
                    sameCurrent &&
                    !action.activeSubagentChatRuns?.length &&
                    action.inFlightAgentToolCallIds === undefined &&
                    action.settledBackgroundSubSessionIds === undefined &&
                    action.execution === undefined
                )
                    return undefined;
                const restored = sameCurrent
                    ? session
                    : mergeSessionHistory(session, action.messages);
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
                const askUserPending = { ...restored.askUserPending };
                for (const id of action.pendingAskUserIds ?? []) {
                    const tool = restored.messages
                        .flatMap((m) => (m.kind === "assistant" ? (m.tools ?? []) : []))
                        .find((t) => t.id === id);
                    const details = tool?.details as
                        | { answers?: unknown; waiting?: boolean }
                        | undefined;
                    if (!details?.answers && details?.waiting !== false) askUserPending[id] = true;
                }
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
            });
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
        case "REMOVE_SESSION":
            return updateWs(state, action.cwd, (ws) => ({
                sessions: ws.sessions.filter((s) => s.id !== action.sid),
                sessionStatesById: omitKey(ws.sessionStatesById, action.sid),
                sessionCachePins: omitKey(ws.sessionCachePins, action.sid),
                ...(ws.activeSession === action.sid ? { activeSession: undefined } : {}),
                ...(ws.loadingSessionId === action.sid ? { loadingSessionId: undefined } : {}),
                // The cursor is a keyset boundary (updatedAt + id), not a row
                // reference: sidecar resumes at the first entry older than it,
                // so deleting the session it points at must not strand the
                // pages that were never loaded.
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
        case "APPEND_SYSTEM":
        case "APPEND_ASSISTANT_FINAL":
            return updateWs(state, action.cwd, (ws) =>
                patchSession(ws, action.sid, {
                    messages:
                        action.type === "APPEND_SYSTEM"
                            ? [...(getSessionState(ws, action.sid)?.messages ?? []), action.msg]
                            : mergeAssistantFinal(
                                  getSessionState(ws, action.sid)?.messages ?? [],
                                  action.reply,
                              ),
                    ...(action.type === "APPEND_ASSISTANT_FINAL" && !action.preserveExecution
                        ? { execution: "idle" as const, pending: false }
                        : {}),
                }),
            );
        case "APPEND_USER":
            return updateWs(state, action.cwd, (ws) => {
                const sid = action.sid ?? ws.activeSession;
                return sid
                    ? patchSession(ws, sid, {
                          messages: [...(getSessionState(ws, sid)?.messages ?? []), action.msg],
                      })
                    : undefined;
            });
        case "APPEND_QUEUED":
            return updateWs(state, action.cwd, (ws) => {
                const session = getSessionState(ws, action.sid) ?? createSessionState();
                return patchSession(ws, action.sid, {
                    queued: [...session.queued, action.item],
                });
            });
        case "REMOVE_QUEUED":
            return updateWs(state, action.cwd, (ws) => {
                const session = getSessionState(ws, action.sid);
                if (!session?.queued.some((q) => q.id === action.id)) return undefined;
                return patchSession(ws, action.sid, {
                    queued: session.queued.filter((q) => q.id !== action.id),
                });
            });
        case "APPLY_EVENT":
            return updateWs(state, action.cwd, (ws) => applySessionEvent(ws, action.sid, action));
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
            return updateWs(state, action.cwd, (ws) => {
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
                        ws.subagentSpawned[
                            subagentKey(action.parentSessionId, action.parentToolCallId)
                        ];
                    if (spawned && spawned.subSessionId !== action.subSessionId) continue;
                    const next = applyStartedRun(
                        current,
                        {
                            ...action,
                            parentSessionId:
                                action.parentSessionId as SubagentStartedPayload["parentSessionId"],
                            subSessionId:
                                action.subSessionId as SubagentStartedPayload["subSessionId"],
                        },
                        sid === action.parentSessionId,
                    );
                    if (next) patch = { ...patch, ...patchSession({ ...ws, ...patch }, sid, next) };
                }
                return patch;
            });
        case "SUBAGENT_SETTLED":
            return updateWs(state, action.cwd, (ws) => {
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
                    const session =
                        getSessionState({ ...ws, ...patch }, sid) ?? createSessionState();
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
                                                status: (action.outcome === "error"
                                                    ? "error"
                                                    : "ok") as "running" | "ok" | "error",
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
            });
        case "CHILD_MESSAGE_EVENT":
            return updateWs(state, action.cwd, (ws) =>
                applySessionEvent(ws, action.subSessionId, action),
            );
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
        case "RESTORE_SESSION_SNAPSHOT":
            return updateWs(state, action.cwd, (ws) => {
                if (action.runtime) {
                    const runtime = action.runtime;
                    let messages = action.messages;
                    for (const request of runtime.pendingCommandPermissions)
                        messages = attachCommandPermission(messages, request);
                    const execution = runtime.operation?.kind === "run" ? "running" : "idle";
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
                for (const id of action.pendingAskUserIds ?? []) {
                    const tool = restored.messages
                        .flatMap((m) => (m.kind === "assistant" ? (m.tools ?? []) : []))
                        .find((t) => t.id === id);
                    const details = tool?.details as
                        | { answers?: unknown; waiting?: boolean }
                        | undefined;
                    if (!details?.answers && details?.waiting !== false)
                        restored.askUserPending[id] = true;
                }
                return patchSession(ws, action.sid, {
                    ...restored,
                    kind: action.sessionKind,
                    sync: action.sync ?? restored.sync,
                });
            });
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
        case "BEGIN_PENDING_NEW_SESSION":
            return updateWs(state, action.cwd, () => ({
                activeSession: undefined,
                loadingSessionId: undefined,
                draftId: action.draftId,
            }));
    }
}
