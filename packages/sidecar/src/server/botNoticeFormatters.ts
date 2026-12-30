/**
 * Pure notice formatters and session-event state mappers for the sidecar bot
 * subsystem. Kept stateless so `botSubsystems.ts` stays focused on composition.
 */

import { basename } from "node:path";
import type { BotLiveState } from "@taco-ai/protocol";
import type {
    BotDirectMessageSettlement,
    ExternalBotCaller,
    ExternalGroupWaveSettlement,
} from "../bots/botGroupCoordinator.ts";
import { escapeTagText, tagWrap } from "../tags/builder.ts";
import type { WorkspaceScope } from "../workspace/workspaceScope.ts";

const EXTERNAL_DM_REPLY_MAX_CHARS = 4000;
const EXTERNAL_GROUP_REPLY_MAX_CHARS = 2000;
const EXTERNAL_GROUP_TOTAL_MAX_CHARS = 6000;

function truncateForNotice(
    text: string,
    maxChars: number,
): { readonly text: string; readonly truncated: boolean } {
    if (text.length <= maxChars) return { text, truncated: false };
    return { text: `${text.slice(0, maxChars)}…`, truncated: true };
}

export function formatCallerFromScope(
    scope: Extract<WorkspaceScope, { kind: "local" | "im" }>,
    untrusted: boolean,
): ExternalBotCaller {
    if (scope.kind === "im") {
        const label = scope.route.peerId
            ? `IM · ${scope.route.channelId} · ${scope.route.peerId}`
            : `IM · ${scope.route.channelId}`;
        return {
            kind: "im",
            workspace: scope.key,
            label,
            ...(untrusted ? { untrusted: true } : {}),
        };
    }
    const base = basename(scope.executionCwd) || scope.executionCwd;
    return {
        kind: "workspace",
        workspace: scope.key,
        label: `Workspace · ${base}`,
    };
}

export function formatExternalDmSettlementNotice(settlement: BotDirectMessageSettlement): string {
    const excerpt = settlement.replyText
        ? truncateForNotice(settlement.replyText, EXTERNAL_DM_REPLY_MAX_CHARS)
        : undefined;
    const lines = [
        `Bot ${escapeTagText(settlement.targetName)} (@${settlement.targetHandle}) finished your dispatched task.`,
        `Status: ${settlement.status}${settlement.workId ? ` (Work: ${settlement.workId})` : ""}`,
        `Session: ${settlement.targetSessionId}`,
        ...(settlement.error ? [`Error: ${escapeTagText(settlement.error)}`] : []),
        ...(excerpt ? ["", "Reply:", escapeTagText(excerpt.text)] : []),
        "",
        "Summarize or relay the bot's response to the user.",
    ];
    return tagWrap("bot_dispatch_result", lines.join("\n"), {
        kind: "bot-dm",
        bot: settlement.targetBotId,
        status: settlement.status,
    });
}

export function formatExternalGroupWaveSettlementNotice(
    wave: ExternalGroupWaveSettlement,
    options?: { readonly allowGroupHistory?: boolean },
): string {
    const status = wave.aborted ? "aborted" : "completed";
    const hasAbortedMembers = (wave.abortedBotIds?.length ?? 0) > 0;
    const lines = [
        `Bot group "${escapeTagText(wave.groupName)}" (id: ${wave.groupId}) discussion ${status}.`,
        ...(wave.relayTruncated ? ["Note: automatic relay limit was reached."] : []),
        ...(wave.replies.length > 0 && !wave.aborted && hasAbortedMembers
            ? ["Note: some member turns were cancelled."]
            : []),
    ];
    if (wave.replies.length === 0) {
        lines.push(
            "",
            wave.aborted
                ? "The group discussion was aborted before any member replied."
                : hasAbortedMembers
                  ? "No group members replied (some member turns were cancelled; others chose to stay silent)."
                  : "No group members replied (they chose to stay silent).",
        );
    } else {
        lines.push("", "Replies:");
        let remaining = EXTERNAL_GROUP_TOTAL_MAX_CHARS;
        let anyTruncated = false;
        for (const reply of wave.replies) {
            if (remaining <= 0) {
                anyTruncated = true;
                continue;
            }
            const speaker = reply.botHandle
                ? `${escapeTagText(reply.botName)} (@${reply.botHandle})`
                : escapeTagText(reply.botName);
            const snippet = truncateForNotice(
                reply.content,
                Math.min(EXTERNAL_GROUP_REPLY_MAX_CHARS, remaining),
            );
            if (snippet.truncated) anyTruncated = true;
            remaining -= Math.min(reply.content.length, remaining);
            lines.push(`[${speaker}]: ${escapeTagText(snippet.text)}`);
        }
        if (anyTruncated) {
            lines.push(
                "",
                options?.allowGroupHistory === false
                    ? "Some replies were truncated."
                    : `Some replies were truncated. Call \`groupReadHistory\` with groupId "${wave.groupId}" for full history.`,
            );
        }
    }
    lines.push("", "Summarize the group's conclusions or answers for the user.");
    return tagWrap("bot_dispatch_result", lines.join("\n"), {
        kind: "bot-group",
        group: wave.groupId,
        status,
    });
}

export function formatPeerGroupSettlementNotice(settlement: BotDirectMessageSettlement): string {
    const excerpt = settlement.replyText
        ? truncateForNotice(settlement.replyText, 400).text
        : undefined;
    const lines = [
        `[Peer task · @${settlement.targetHandle}] Status: ${settlement.status}${settlement.workId ? ` (Work: ${settlement.workId})` : ""}`,
        ...(settlement.error ? [`Error: ${settlement.error}`] : []),
        ...(excerpt ? ["", excerpt] : []),
    ];
    return lines.join("\n");
}

export function formatPeerDmSettlementNotice(settlement: BotDirectMessageSettlement): string {
    const excerpt = settlement.replyText
        ? truncateForNotice(settlement.replyText, 1200).text
        : undefined;
    const lines = [
        `Peer DM update from ${escapeTagText(settlement.targetName)} (@${escapeTagText(settlement.targetHandle)}).`,
        `Status: ${settlement.status}${settlement.workId ? ` (Work: ${settlement.workId})` : ""}`,
        `Peer session: ${settlement.targetSessionId}`,
        ...(settlement.error ? [`Error: ${escapeTagText(settlement.error)}`] : []),
        ...(excerpt ? ["", escapeTagText(excerpt)] : []),
    ];
    return tagWrap("bot_dispatch_result", lines.join("\n"), {
        kind: "peer-dm",
        bot: settlement.targetBotId,
        status: settlement.status,
    });
}

/**
 * Map a harness session event onto a `BotLiveState` transition for non-group bot
 * sessions. Matches `@taco-ai/pi-harness` `run_end` shape (`status` + `error.message`).
 */
export function mapBotSessionEventToState(
    rawEvent: unknown,
): { readonly state: BotLiveState; readonly error?: string } | undefined {
    const evt = rawEvent as
        | {
              type?: string;
              status?: string;
              error?: { message?: string } | string;
              assistantMessageEvent?: { type?: string };
          }
        | undefined;
    if (!evt?.type) return undefined;
    if (evt.type === "run_start") {
        return { state: "thinking" };
    }
    if (evt.type === "message_update" && evt.assistantMessageEvent?.type === "text_delta") {
        return { state: "speaking" };
    }
    if (evt.type === "run_end") {
        if (evt.status === "failed") {
            const msg =
                typeof evt.error === "string"
                    ? evt.error
                    : typeof evt.error?.message === "string"
                      ? evt.error.message
                      : undefined;
            return msg !== undefined ? { state: "error", error: msg } : { state: "error" };
        }
        return { state: "idle" };
    }
    return undefined;
}
