/**
 * Translate ACP `session/update` notifications into pi `AgentMessage`s.
 * Text accumulates per message and is persisted at message boundaries (a
 * tool call starting, or `flush()` at turn end); tool calls persist as a
 * toolCall/toolResult pair once the agent reports a terminal status.
 */

import type { SessionUpdate, ToolCallContent } from "@agentclientprotocol/sdk";
import type { AgentMessage } from "../../pi/types.ts";
import {
    createNativeAssistantMessage,
    createNativeToolResultMessage,
    scrubControlTags,
} from "../nativeTranscriptHelpers.ts";

type AssistantDraft = Extract<AgentMessage, { role: "assistant" }>;
type AssistantContent = AssistantDraft["content"][number];

function textOfContent(content: ToolCallContent[] | null | undefined): string {
    if (!content) return "";
    return content
        .map((entry) => {
            if (entry.type === "content" && entry.content.type === "text") {
                return entry.content.text;
            }
            if (entry.type === "diff") return `diff: ${entry.path}`;
            if (entry.type === "terminal") return `[terminal ${entry.terminalId}]`;
            if (entry.type === "session") return `[session ${entry.sessionId}]`;
            return "";
        })
        .filter((part) => part !== "")
        .join("\n");
}

/**
 * Stateful mapper. Unknown update variants are ignored so a newer agent can
 * emit them without breaking a running child.
 */
export class AcpTranscript {
    private textBuffer = "";
    private thoughtBuffer = "";
    private lastText = "";
    private readonly openCalls = new Map<string, string>();

    /** The most recent complete agent text — scrubbed before returning to the parent session. */
    get lastAssistantText(): string {
        return scrubControlTags(this.lastText);
    }

    push(update: SessionUpdate): AgentMessage[] {
        switch (update.sessionUpdate) {
            case "agent_message_chunk": {
                if (update.content.type !== "text") return [];
                this.textBuffer += update.content.text;
                // The buffer *is* the message so far; a later complete message
                // replaces it (see flush).
                this.lastText = this.textBuffer;
                return [];
            }
            case "agent_thought_chunk": {
                if (update.content.type === "text") this.thoughtBuffer += update.content.text;
                return [];
            }
            case "tool_call": {
                const out = this.drainBuffers();
                const name = update.name ?? update.title;
                const call: AssistantContent = {
                    type: "toolCall",
                    id: update.toolCallId,
                    name,
                    arguments: (update.rawInput ?? {}) as Extract<
                        AssistantContent,
                        { type: "toolCall" }
                    >["arguments"],
                };
                this.openCalls.set(update.toolCallId, name);
                out.push(createNativeAssistantMessage("acp", [call]));
                return out;
            }
            case "tool_call_update": {
                if (update.status !== "completed" && update.status !== "failed") return [];
                const name = this.openCalls.get(update.toolCallId) ?? "tool";
                this.openCalls.delete(update.toolCallId);
                const text =
                    textOfContent(update.content) ||
                    (update.rawOutput !== undefined ? JSON.stringify(update.rawOutput) : "");
                return [
                    createNativeToolResultMessage(
                        update.toolCallId,
                        name,
                        text,
                        update.status === "failed",
                    ),
                ];
            }
            default:
                return [];
        }
    }

    /** Persist any trailing text/thinking the agent produced without a following tool call. */
    flush(): AgentMessage[] {
        return this.drainBuffers();
    }

    private drainBuffers(): AgentMessage[] {
        const content: AssistantContent[] = [];
        if (this.thoughtBuffer !== "") {
            content.push({ type: "thinking", thinking: scrubControlTags(this.thoughtBuffer) });
            this.thoughtBuffer = "";
        }
        if (this.textBuffer !== "") {
            content.push({ type: "text", text: scrubControlTags(this.textBuffer) });
            this.textBuffer = "";
        }
        return content.length > 0 ? [createNativeAssistantMessage("acp", content)] : [];
    }
}
