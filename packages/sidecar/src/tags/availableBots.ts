/**
 * `available_bots` context tag — injects a live summary of active bots and
 * bot groups into local workspace and IM channel main sessions so the model
 * knows what bots/groups exist and how to dispatch instructions to them.
 */

import type { AgentMessage } from "../runtime/pi/types.ts";
import { appendUserTag } from "./appendUserTag.ts";
import { escapeTagText, tagWrap } from "./builder.ts";

const MAX_DESC_CHARS = 120;

export interface AvailableBotsSnapshot {
    readonly bots: readonly {
        readonly id: string;
        readonly name: string;
        readonly handle: string;
        readonly description: string;
    }[];
    readonly groups: readonly {
        readonly id: string;
        readonly name: string;
        readonly description: string;
        readonly memberHandles: readonly string[];
    }[];
    /** False for external IM group chats where cross-group history access is disabled. */
    readonly allowGroupHistory?: boolean;
    /** False for external IM group chats where Work ledger tools are disabled. */
    readonly allowWorkTools?: boolean;
    /** False for external IM group chats where bot capabilities and workspace names are redacted. */
    readonly allowPeerDetails?: boolean;
}

function truncateDesc(raw: string): string {
    const trimmed = raw.trim().replace(/\s+/g, " ");
    if (trimmed.length <= MAX_DESC_CHARS) return trimmed;
    return `${trimmed.slice(0, MAX_DESC_CHARS - 1)}…`;
}

/**
 * Context hook that appends `<available_bots>` to the tail of every LLM call
 * when at least one active bot or bot group exists. Returns `undefined` when
 * there are none so zero tokens are spent.
 */
export function buildAvailableBotsContextHook(
    getSnapshot: () => AvailableBotsSnapshot | undefined,
): (event: { messages: AgentMessage[] }) => { messages: AgentMessage[] } | undefined {
    return (event) => {
        const snapshot = getSnapshot();
        if (!snapshot || (snapshot.bots.length === 0 && snapshot.groups.length === 0)) {
            return undefined;
        }
        const lines: string[] = [];
        if (snapshot.bots.length > 0) {
            lines.push("bots:");
            for (const bot of snapshot.bots) {
                const desc = truncateDesc(bot.description);
                const suffix = desc ? `: ${escapeTagText(desc)}` : "";
                lines.push(`- ${escapeTagText(bot.name)} (@${bot.handle}, id: ${bot.id})${suffix}`);
            }
        }
        if (snapshot.groups.length > 0) {
            if (lines.length > 0) lines.push("");
            lines.push("groups:");
            for (const group of snapshot.groups) {
                const members = group.memberHandles.map((h) => `@${h}`).join(", ");
                const meta = members ? `id: ${group.id}, members: ${members}` : `id: ${group.id}`;
                const desc = truncateDesc(group.description);
                const suffix = desc ? `: ${escapeTagText(desc)}` : "";
                lines.push(`- ${escapeTagText(group.name)} (${meta})${suffix}`);
            }
        }
        lines.push(
            "",
            "usage:",
            "- Call `botSendMessage` to send a task to a bot (defaults to async and auto-delivers the reply back here; set `waitForReply: true` to block for an immediate reply).",
            snapshot.allowGroupHistory === false
                ? "- Call `botSendToGroup` to send a message/task to a group (supports `@handle` and `@all` mentions; a consolidated summary is delivered back here when the group discussion settles)."
                : "- Call `botSendToGroup` to send a message/task to a group (supports `@handle` and `@all` mentions; a consolidated summary is delivered back here when the group discussion settles). Use `groupReadHistory` for full messages.",
            snapshot.allowPeerDetails === false
                ? "- Call `botListPeers` for live bot states."
                : "- Call `botListPeers` for live bot states, tool capabilities, and associated workspaces.",
            ...(snapshot.allowWorkTools !== false
                ? [
                      "- Call `botWorkStatus` / `botWorkCancel` to inspect or cancel dispatched async tasks by `workId`.",
                  ]
                : []),
        );
        appendUserTag(event.messages, tagWrap("available_bots", lines.join("\n")));
        return { messages: event.messages };
    };
}
