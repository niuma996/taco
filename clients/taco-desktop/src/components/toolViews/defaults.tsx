/**
 * Region defaults — what a card renders when a tool declares no override.
 *
 * These live beside the registry rather than in ToolCardShell so that every
 * region's default and its override type sit in one place: adding a region means
 * adding a default here and a field on ToolViewSpec, not editing the shell.
 */

import { summarizeKnownArgFields, type UiToolCall } from "../../lib/chat/chatUtils";
import type { ToolViewProps } from "./registry";

/**
 * Default one-line summary from conventional arg names (summarizeKnownArgFields: path/command/…), tool-agnostic so extension/MCP tools with standard args work out of the box.
 * Never dumps truncated JSON when args lack conventional names (unreadable at head width); exact args live in ToolCardShell's raw-args disclosure.
 * Non-standard tools should declare summary in their registry entry.
 */
export function defaultSummary(tool: UiToolCall): string {
    return summarizeKnownArgFields(tool.args);
}

/** Default body — the raw result text, truncated. */
export function DefaultToolBody({ tool }: ToolViewProps) {
    const isRunning = tool.status === "running";
    if (!tool.resultText) return null;
    // One cap for both states. A tighter cap while running and a looser one
    // after completion made the block grow a second time the moment the tool
    // finished — a visible jump right after the first one.
    const cap = 480;
    const text =
        tool.resultText.length > cap ? `${tool.resultText.slice(0, cap)}…` : tool.resultText;
    return (
        <pre className={`tool-card-result ${isRunning ? "streaming" : ""} ui-enter`}>{text}</pre>
    );
}
