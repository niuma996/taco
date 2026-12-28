/**
 * Streaming event and optimistic message queue transitions for workspaceReducer.
 */

import { applyEventToMessages } from "../applyEventToMessages";
import { isBackgroundLaunchDetails, queuedItemsFromEvent } from "../chatUtils";
import { createSessionState, getSessionState } from "../sessionState";
import { attachAskUserAnswers, mergeAssistantFinal } from "../workspaceMessagePatches";
import { isAskUserStyleTool, omitKey, patchSession, updateWs } from "./helpers";
import type { WorkspaceAction, WorkspaceState } from "./types";

type StreamingEventAction = Extract<
    WorkspaceAction,
    {
        type:
            | "APPEND_SYSTEM"
            | "APPEND_ASSISTANT_FINAL"
            | "APPEND_USER"
            | "APPEND_QUEUED"
            | "REMOVE_QUEUED"
            | "APPLY_EVENT"
            | "CHILD_MESSAGE_EVENT";
    }
>;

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

export function reduceStreamingEvents(
    state: Record<string, WorkspaceState>,
    action: StreamingEventAction,
): Record<string, WorkspaceState> {
    switch (action.type) {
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
        case "CHILD_MESSAGE_EVENT":
            return updateWs(state, action.cwd, (ws) =>
                applySessionEvent(ws, action.subSessionId, action),
            );
    }
}
