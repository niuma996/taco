/**
 * Pure UiMessage[] → UiMessage[] transforms used by workspacesReducer.
 *
 * These are the reducer's non-trivial work: everything else in a case is a
 * guard plus a shallow merge. Keeping them here lets each be tested against a
 * plain message array instead of a full workspace map, and keeps the reducer
 * readable as a dispatch table.
 *
 * Every function returns the input array reference unchanged when it has no
 * work to do — the reducer relies on that identity to skip re-renders.
 */

import type { AgentMessage, CommandPermissionRequest } from "@taco-ai/protocol";
import {
    appendAssistantError,
    assistantFailureText,
    extractAssistantTextAndThinking,
    isEmptyAssistant,
    parseEntryTimestamp,
    type UiMessage,
} from "./chatUtils";

type AssistantMessage = Extract<UiMessage, { kind: "assistant" }>;
type AssistantTool = AssistantMessage["tools"][number];

/** Replace the tool at `toolId` inside whichever assistant message holds it.
 *  Scans from the end: tool cards are almost always in the newest bubble.
 *  Returns the original array when no message owns the id. */
function patchToolById(
    messages: UiMessage[],
    toolId: string,
    patch: (tool: AssistantTool) => AssistantTool,
): UiMessage[] {
    for (let i = messages.length - 1; i >= 0; i--) {
        const message = messages[i];
        if (message?.kind !== "assistant") continue;
        const toolIndex = message.tools.findIndex((tool) => tool.id === toolId);
        if (toolIndex < 0) continue;
        const tool = message.tools[toolIndex];
        if (!tool) continue;
        const tools = [...message.tools];
        tools[toolIndex] = patch(tool);
        const next = messages.slice();
        next[i] = { ...message, tools };
        return next;
    }
    return messages;
}

/** Merge extra fields into a tool card's `details` object. */
function mergeToolDetails(tool: AssistantTool, extra: Record<string, unknown>): AssistantTool {
    return { ...tool, details: { ...((tool.details ?? {}) as Record<string, unknown>), ...extra } };
}

/**
 * Retire ephemeral permission details and expire running shell tools on replacement.
 * Only shell is expired: askUser / planExit recover from history, agent
 * subagents recover via snapshot, and other tools are out of scope.
 */
export function markRunningShellToolsFailed(messages: UiMessage[]): UiMessage[] {
    let changed = false;
    const next = messages.map((message) => {
        if (message.kind !== "assistant") return message;
        let toolChanged = false;
        const tools = message.tools.map((tool) => {
            const details = { ...((tool.details ?? {}) as Record<string, unknown>) };
            const hadPermission = "commandPermission" in details;
            delete details.commandPermission;
            if (tool.name !== "shell" || tool.status !== "running") {
                if (!hadPermission) return tool;
                toolChanged = true;
                return { ...tool, details };
            }
            toolChanged = true;
            return {
                ...tool,
                status: "error" as const,
                details: {
                    ...details,
                    reason: "sidecar_restarted",
                    exitCode: -1,
                    interrupted: false,
                },
            };
        });
        if (!toolChanged) return message;
        changed = true;
        return { ...message, tools };
    });
    return changed ? next : messages;
}

/** Attach an incoming permission request to the tool card that triggered it. */
export function attachCommandPermission(
    messages: UiMessage[],
    request: CommandPermissionRequest,
): UiMessage[] {
    const toolId = request.displayToolCallId ?? request.toolCallId;
    return patchToolById(messages, toolId, (tool) =>
        mergeToolDetails(tool, { commandPermission: request }),
    );
}

/**
 * Backfill the agent card's `details.subSessionId` so the expanded view can
 * bind the live child stream while the subagent is still running. `details`
 * normally only arrives on tool_end — until then the card renders
 * "spawning…" even though the child stream is already accumulating.
 */
export function backfillSubagentDetails(
    messages: UiMessage[],
    parentToolCallId: string,
    subSessionId: string,
    agentType: string,
    startedAt?: number,
): UiMessage[] {
    return patchToolById(messages, parentToolCallId, (tool) =>
        mergeToolDetails(tool, {
            subSessionId,
            ...(agentType ? { agentType } : {}),
            ...(startedAt !== undefined ? { startedAt } : {}),
        }),
    );
}

/** Echo the user's askUser / planExit selection onto the tool card. */
export function attachAskUserAnswers(
    messages: UiMessage[],
    toolCallId: string,
    answers: Record<string, string | string[]>,
): UiMessage[] {
    return patchToolById(messages, toolCallId, (tool) => mergeToolDetails(tool, { answers }));
}

/**
 * Fold the final assistant message returned synchronously by sessionCreate /
 * sessionPrompt into the message list. When message_start already created a
 * same-timestamp live bubble, overwrite it in place; otherwise append. A
 * `stopReason === "error"` reply renders as a ⚠ row, and an error with no
 * content drops the bubble — same rule as the message_end push path.
 */
export function mergeAssistantFinal(messages: UiMessage[], reply: AgentMessage): UiMessage[] {
    const m = reply as AgentMessage & { stopReason?: string; errorMessage?: string };
    const { text, thinking } = extractAssistantTextAndThinking(m);
    const errorText = assistantFailureText(m);
    const ts = String((m as { timestamp?: unknown }).timestamp ?? Date.now());
    const id = `final-asst-${ts}`;
    let next: UiMessage[] = [...messages];
    const liveIdx = next.findIndex(
        (x) => x.kind === "assistant" && (x.id === `live-asst-${ts}` || x.id === id),
    );
    if (liveIdx >= 0) {
        // Shallow-clone before overwriting — the element shares its reference
        // with the input array, so direct assignment would pollute reducer input.
        const live = next[liveIdx] as AssistantMessage;
        const merged: AssistantMessage = {
            ...live,
            text,
            thinking,
            ts: parseEntryTimestamp(m.timestamp, live.ts),
            ...(live.entryId ? { entryId: live.entryId } : {}),
            ...(m.stopReason ? { stopReason: m.stopReason } : {}),
        };
        if (errorText !== null && isEmptyAssistant(merged)) next.splice(liveIdx, 1);
        else next[liveIdx] = merged;
    } else {
        const bubble: AssistantMessage = {
            id,
            kind: "assistant",
            text,
            ts: parseEntryTimestamp(m.timestamp, Date.now()),
            tools: [],
            thinking,
            ...(m.stopReason ? { stopReason: m.stopReason } : {}),
        };
        if (errorText === null || !isEmptyAssistant(bubble)) next.push(bubble);
    }
    if (errorText !== null) {
        next = appendAssistantError(next, errorText, parseEntryTimestamp(m.timestamp, Date.now()));
    }
    return next;
}
