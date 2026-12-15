/**
 * Draft helpers shared by the native subagent transcripts (ACP, Claude Code,
 * Codex).
 *
 * Each engine parses its own protocol, but the pi messages they persist have
 * the same shape: an assistant draft with no usage yet, and a tool result
 * whose text is scrubbed of control tags before it can reach a parent session.
 */

import type { AgentMessage } from "../pi/types.ts";
import { neutralizeControlTags } from "./subagentProgress.ts";

type AssistantDraft = Extract<AgentMessage, { role: "assistant" }>;
type ToolResultDraft = Extract<AgentMessage, { role: "toolResult" }>;

/**
 * Usage placeholder for a message whose provider reported no tokens.
 *
 * Spread it — every message carries its own copy rather than sharing one
 * mutable object.
 */
const ZERO_USAGE = {
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens: 0,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

/** Strip the control tags a subagent's own text must not be able to forge. */
export function scrubControlTags(text: string): string {
    return neutralizeControlTags(text).text;
}

/**
 * An assistant message with no usage yet.
 *
 * `stopReason` follows the content: a message that carries a tool call ends
 * its turn on the call, not on the model.
 */
export function createNativeAssistantMessage(
    provider: string,
    content: AssistantDraft["content"],
    model?: string,
): AssistantDraft {
    const stopReason = content.some((entry) => entry.type === "toolCall") ? "toolUse" : "stop";
    return {
        role: "assistant",
        content,
        api: provider,
        provider,
        model: model ?? provider,
        usage: { ...ZERO_USAGE, cost: { ...ZERO_USAGE.cost } },
        stopReason,
        timestamp: Date.now(),
    };
}

/** A tool result whose text is scrubbed before it is persisted. */
export function createNativeToolResultMessage(
    id: string,
    name: string,
    text: string,
    isError: boolean,
): ToolResultDraft {
    return {
        role: "toolResult",
        toolCallId: id,
        toolName: name,
        content: [{ type: "text", text: scrubControlTags(text) }],
        isError,
        timestamp: Date.now(),
    };
}
