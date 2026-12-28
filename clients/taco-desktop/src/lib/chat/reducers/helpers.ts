/**
 * Pure helper functions shared across workspaceReducer domain sub-reducers.
 */

import type { CommandPermissionRequest, SubagentStartedPayload } from "@taco-ai/protocol";
import type { UiMessage, UiToolCall } from "../chatUtils";
import { AGENT_TOOL_NAMES, isBackgroundLaunchDetails } from "../chatUtils";
import {
    type BackgroundSubagentState,
    createSessionState,
    enforceSessionCache,
    getSessionState,
    type SessionState,
    updateSessionMessages,
} from "../sessionState";
import type { WorkspaceState } from "./types";

/**
 * Composite key: different toolCallIds under the same parentSessionId are different
 * agent calls and must be mapped separately.
 */
export function subagentKey(parentSessionId: string, parentToolCallId: string): string {
    return `${parentSessionId}:${parentToolCallId}`;
}

/**
 * askUser / planExit share the same UI trigger: terminate with `questions`
 * + a two-state `waiting` flag.
 */
export function isAskUserStyleTool(toolName: string | undefined): boolean {
    return toolName === "askUser" || toolName === "planExit";
}

/**
 * Drop one key from a record, returning the original reference when the key is
 * absent so callers keep their no-op identity checks.
 */
export function omitKey<V>(map: Record<string, V>, key: string): Record<string, V> {
    if (!(key in map)) return map;
    const next = { ...map };
    delete next[key];
    return next;
}

export function omitRequestsForSession(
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
 */
export function rebuildBackgroundSubagents(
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

/**
 * Restore still-waiting askUser/planExit tool call IDs from hydrated messages
 * without mutating the base map.
 */
export function restorePendingAskUserIds(
    messages: readonly UiMessage[],
    base: Record<string, true>,
    pendingIds: readonly string[] | undefined,
): Record<string, true> {
    if (!pendingIds?.length) return base;
    const next = { ...base };
    for (const id of pendingIds) {
        const tool = messages
            .flatMap((m) => (m.kind === "assistant" ? (m.tools ?? []) : []))
            .find((t) => t.id === id);
        const details = tool?.details as { answers?: unknown; waiting?: boolean } | undefined;
        if (!details?.answers && details?.waiting !== false) next[id] = true;
    }
    return next;
}

/** Shallow equality for backgroundSubagents, so a no-change refresh keeps no-op identity. */
export function sameBackgroundStates(
    a: Record<string, BackgroundSubagentState>,
    b: Record<string, BackgroundSubagentState>,
): boolean {
    const aKeys = Object.keys(a);
    return aKeys.length === Object.keys(b).length && aKeys.every((k) => a[k] === b[k]);
}

export function updateWs(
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

export function hasKnownSession(ws: WorkspaceState, sid: string): boolean {
    return (
        getSessionState(ws, sid) !== undefined ||
        ws.activeSession === sid ||
        ws.sessions.some((s) => s.id === sid)
    );
}

export function patchSession(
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

export function isRunTool(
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

export function hasChatRunCard(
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

export function applyStartedRun(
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
