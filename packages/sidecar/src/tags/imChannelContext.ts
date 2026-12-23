/**
 * im_channel context tag — injects hidden tag with channel platform type, instance id, chat type, platform chat id, and Taco session id (non-IM workspace no-op).
 * Getter called on every LLM call so channel config/list changes (settings.write/hot reload) apply next turn without re-attach.
 */

import type { AgentMessage } from "../runtime/pi/types.ts";

import { appendUserTag } from "./appendUserTag.ts";
import { tagWrap } from "./builder.ts";

type ImChatType = "single" | "group";

/** IM channel & conversation identity injected into the model's context. */
export interface ImChannelContext {
    readonly type: string;
    readonly channelId: string;
    readonly chatType?: ImChatType;
    readonly chatId?: string;
    readonly sessionId?: string;
}

/**
 * Build a `context` hook that appends an `<im_channel>` tag to the tail of
 * every LLM context when `getContext()` yields a value. `undefined` (non-IM
 * workspace, unknown channel) → the hook does nothing. Appends to the tail
 * like `<env>` so the stable conversation prefix is untouched.
 */
export function buildImChannelContextHook(
    getContext: () => ImChannelContext | undefined,
): (event: { messages: AgentMessage[] }) => { messages: AgentMessage[] } | undefined {
    return (event: { messages: AgentMessage[] }): { messages: AgentMessage[] } | undefined => {
        const ctx = getContext();
        if (!ctx) return undefined;
        const attrs: Record<string, string> = {
            type: ctx.type,
            channel_id: ctx.channelId,
            ...(ctx.chatType ? { chat_type: ctx.chatType } : {}),
            ...(ctx.chatId ? { chat_id: ctx.chatId } : {}),
            ...(ctx.sessionId ? { session_id: ctx.sessionId } : {}),
        };
        const lines = [
            `type: ${ctx.type}`,
            `channel_id: ${ctx.channelId}`,
            ...(ctx.chatType ? [`chat_type: ${ctx.chatType}`] : []),
            ...(ctx.chatId ? [`chat_id: ${ctx.chatId}`] : []),
            ...(ctx.sessionId ? [`session_id: ${ctx.sessionId}`] : []),
        ];
        const guidance = [
            "This IM channel delivers assistant reply text and also delivers askUser questions as chat text. You may call askUser for user-owned decisions: it ends your turn until the user answers (by text reply or desktop card). When an <ask_user_context> answer arrives, follow its instruction and continue.",
            ...(ctx.chatType === "group"
                ? [
                      "This is a group chat visible to multiple participants. Pay attention to each message's sender and avoid exposing private or unrelated user information.",
                  ]
                : []),
        ];
        const body = `${lines.join("\n")}\n\n${guidance.join("\n")}`;
        appendUserTag(event.messages, tagWrap("im_channel", body, attrs));
        return { messages: event.messages };
    };
}

/** Per-turn/session IM reply formatting and async-subagent guidance context. */
export interface ImReplyGuidanceContext {
    readonly mode: "im" | "im-bridge";
    readonly hasAgent: boolean;
    readonly hasPublishArtifact: boolean;
}

/**
 * Context hook that appends `<im_reply_guidance>` for IM sessions and IM-bridged
 * bot turns (`im-bridge-*` DMs and IM-triggered bot groups) without tying it to
 * workspace-level `hideWorkspacePath` or polluting desktop bot DMs.
 */
export function buildImReplyGuidanceContextHook(
    getGuidance: () =>
        | ImReplyGuidanceContext
        | undefined
        | Promise<ImReplyGuidanceContext | undefined>,
): (event: { messages: AgentMessage[] }) => Promise<{ messages: AgentMessage[] } | undefined> {
    return async (event) => {
        const guidance = await getGuidance();
        if (!guidance) return undefined;
        const lines: string[] = [];
        // Only direct `im://` sessions wake back up on background subagent completion;
        // bot bridge / group turns deliver the current turn's reply directly.
        if (guidance.mode === "im" && guidance.hasAgent) {
            lines.push(
                "- In IM sessions, except for quick lookups finishing in a few seconds, prefer `background: true` for multi-file exploration, long analysis, or builds; after launching, send a brief acknowledgement and end the turn so the completion notice wakes you up to summarize results.",
            );
        }
        lines.push(
            guidance.hasPublishArtifact
                ? "- Format replies for mobile reading: avoid wide Markdown tables and large raw code dumps; prefer short paragraphs and flat lists. For long deliverables, write the full output to the artifact directory and send it via `publishArtifact`, keeping only the core summary in the chat reply."
                : "- Format replies for mobile reading: avoid wide Markdown tables and large raw code dumps; prefer short paragraphs and flat lists.",
        );
        appendUserTag(event.messages, tagWrap("im_reply_guidance", lines.join("\n")));
        return { messages: event.messages };
    };
}
