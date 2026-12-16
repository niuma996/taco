/**
 * User message guide derivation — the left rail's entries are derived from the
 * session's message stream, never stored. Only the messages inside the loaded
 * render window get an entry, so the rail stays proportional to what the chat
 * has actually revealed; older rows join the rail as the window expands.
 *
 * Pure: no React, no DOM. The rail component owns the rendering and the
 * navigation callback; this module only decides which messages get an entry
 * and what that entry carries.
 */

import type { ImageInput, MessageAttachment } from "@taco-ai/protocol";

import type { UiMessage } from "./chatUtils";

/** One navigable user message. */
export interface UserMessageGuideEntry {
    /** Message id — stable across re-renders, used as the React key and the rail anchor. */
    id: string;
    /** Absolute index in the session's message array. */
    messageIndex: number;
    /** 1-based position among all user messages of the session, not the loaded window. */
    ordinal: number;
    /** Raw prompt text. Empty for image-only messages. */
    text: string;
    /** Attached images. Empty when the prompt carries none. */
    images: readonly ImageInput[];
    /** Files sent with the message. Empty when the prompt carries none. */
    attachments: readonly MessageAttachment[];
    hasQuote?: boolean;
}

/** Loaded-window slice of the guide plus the session-wide count. */
export interface UserMessageGuideWindow {
    entries: UserMessageGuideEntry[];
    /** Total user messages in the session, including rows outside the window. */
    total: number;
}

/**
 * Collect the user messages of the loaded window into guide entries.
 *
 * `messageIndex` stays absolute and `ordinal` counts from the start of the
 * session, so a jump and the preview's position remain accurate even though
 * only rows from `windowStart` on are indexed.
 */
export function buildUserMessageGuide(
    messages: readonly UiMessage[],
    windowStart = 0,
): UserMessageGuideWindow {
    const start = Math.max(0, Math.min(windowStart, messages.length));
    let total = 0;
    for (let i = 0; i < start; i++) {
        if (messages[i]?.kind === "user") total++;
    }
    const entries: UserMessageGuideEntry[] = [];
    for (let messageIndex = start; messageIndex < messages.length; messageIndex++) {
        const message = messages[messageIndex];
        if (message?.kind !== "user") continue;
        total++;
        entries.push({
            id: message.id,
            messageIndex,
            ordinal: total,
            text: message.text,
            images: message.images ?? [],
            attachments: message.attachments ?? [],
            ...(message.userSegments?.some((s) => s.type === "quote") ? { hasQuote: true } : {}),
        });
    }
    return { entries, total };
}
