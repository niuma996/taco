/**
 * Translate Codex SDK thread events into pi `AgentMessage`s. Only completed
 * items are persisted; started/updated frames drive live progress elsewhere.
 */

import type { AgentMessage } from "../../pi/types.ts";
import {
    createNativeAssistantMessage,
    createNativeToolResultMessage,
    scrubControlTags,
} from "../nativeTranscriptHelpers.ts";
import type { CodexThreadEvent, CodexThreadItem } from "./codexSdk.ts";

type AssistantDraft = Extract<AgentMessage, { role: "assistant" }>;

/**
 * Stateful mapper. Unknown event/item variants are ignored so a newer SDK can
 * add output without breaking a running child.
 */
export class CodexTranscript {
    private lastText = "";

    get lastAssistantText(): string {
        return this.lastText;
    }

    push(event: CodexThreadEvent): AgentMessage[] {
        if (event.type !== "item.completed" || !event.item) return [];
        return this.pushItem(event.item);
    }

    flush(): AgentMessage[] {
        return [];
    }

    private pushItem(item: CodexThreadItem): AgentMessage[] {
        switch (item.type) {
            case "agent_message": {
                if (typeof item.text !== "string" || item.text.trim() === "") return [];
                const text = scrubControlTags(item.text);
                this.lastText = text;
                return [createNativeAssistantMessage("codex", [{ type: "text", text }])];
            }
            case "reasoning": {
                if (typeof item.text !== "string" || item.text.trim() === "") return [];
                return [
                    createNativeAssistantMessage("codex", [
                        { type: "thinking", thinking: scrubControlTags(item.text) },
                    ]),
                ];
            }
            case "command_execution": {
                const command = typeof item.command === "string" ? item.command : "";
                const output =
                    typeof item.aggregated_output === "string" ? item.aggregated_output : "";
                const failed = item.status === "failed" || item.status === "in_progress";
                return [
                    createNativeAssistantMessage("codex", [
                        {
                            type: "toolCall",
                            id: item.id,
                            name: "command_execution",
                            arguments: { command },
                        },
                    ]),
                    createNativeToolResultMessage(item.id, "command_execution", output, failed),
                ];
            }
            case "file_change": {
                const changes = Array.isArray(item.changes) ? item.changes : [];
                const text = changes
                    .map((change) => {
                        const row = change as { kind?: unknown; path?: unknown };
                        return `${String(row.kind ?? "update")}: ${String(row.path ?? "unknown")}`;
                    })
                    .join("\n");
                return [
                    createNativeAssistantMessage("codex", [
                        {
                            type: "toolCall",
                            id: item.id,
                            name: "file_change",
                            arguments: { changes },
                        },
                    ]),
                    createNativeToolResultMessage(
                        item.id,
                        "file_change",
                        text,
                        item.status === "failed",
                    ),
                ];
            }
            case "mcp_tool_call": {
                const server = typeof item.server === "string" ? item.server : "mcp";
                const tool = typeof item.tool === "string" ? item.tool : "unknown";
                const name = `mcp__${server}__${tool}`;
                const result = item.result as
                    | { structured_content?: unknown; content?: Array<{ text?: unknown }> }
                    | undefined;
                const content = result?.content
                    ?.map((entry) => (typeof entry.text === "string" ? entry.text : ""))
                    .filter(Boolean)
                    .join("\n");
                const error = item.error as { message?: unknown } | undefined;
                return [
                    createNativeAssistantMessage("codex", [
                        {
                            type: "toolCall",
                            id: item.id,
                            name,
                            arguments: (item.arguments ?? {}) as Extract<
                                AssistantDraft["content"][number],
                                { type: "toolCall" }
                            >["arguments"],
                        },
                    ]),
                    createNativeToolResultMessage(
                        item.id,
                        name,
                        content ?? JSON.stringify(result?.structured_content ?? ""),
                        typeof error?.message === "string",
                    ),
                ];
            }
            case "web_search": {
                const query = typeof item.query === "string" ? item.query : "";
                return [
                    createNativeAssistantMessage("codex", [
                        {
                            type: "toolCall",
                            id: item.id,
                            name: "web_search",
                            arguments: { query },
                        },
                    ]),
                    createNativeToolResultMessage(item.id, "web_search", query, false),
                ];
            }
            case "error": {
                const message = typeof item.message === "string" ? item.message : "Codex error";
                return [
                    createNativeAssistantMessage("codex", [
                        { type: "text", text: scrubControlTags(`[Codex error] ${message}`) },
                    ]),
                ];
            }
            default:
                return [];
        }
    }
}
