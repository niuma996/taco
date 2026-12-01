/**
 * `im_channel` tag — context hook.
 *
 * Injects a hidden `<im_channel>` tag with the current IM channel's platform
 * type, instance id, chat type (single/group), platform chat id, and Taco
 * session id into every LLM context. Non-IM workspaces supply no context — the
 * hook is a no-op.
 *
 * The getter is invoked on every LLM call, so a channel reconfiguration
 * (settings.write) or a hot-reloaded channel list is reflected on the next
 * turn without re-attaching the session.
 */

import type { AgentMessage } from "../runtime/pi/types.ts";

import { appendUserTag } from "./appendUserTag.ts";
import { tagWrap } from "./builder.ts";

export type ImChatType = "single" | "group";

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
            "This IM channel delivers assistant reply text, not desktop question pickers. Ask required user questions in your final assistant reply and end the turn; do not call askUser and wait for an unavailable-channel error.",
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
