/**
 * Extract display text from a harness AgentMessage — used to hand drained
 * steering messages back to clients (session.abort's discardedSteer /
 * discardedFollowUp) so an interrupted steer can be restored into the
 * composer instead of being lost.
 */

import type { MessageQuoteInput } from "@taco-ai/protocol";
import { projectQuotedText } from "../../attachments/quotedMessageView.ts";
import { applyTuiVisibility } from "../../tags/index.ts";
import type { AgentMessage } from "../pi/types.ts";

/**
 * Concatenate the text parts of a message; "" for non-text content.
 *
 * Hidden tags are stripped. This text goes back into the user's composer, so
 * a steer that carried an `attachments` tag must not hand its paths back as
 * if the user had typed them.
 */
export function textFromAgentMessage(message: AgentMessage): string {
    return applyTuiVisibility(rawTextFromAgentMessage(message)).trim();
}

function rawTextFromAgentMessage(message: AgentMessage): string {
    const content = (message as { content?: unknown }).content;
    if (typeof content === "string") return content;
    if (!Array.isArray(content)) return "";
    const parts: string[] = [];
    for (const part of content) {
        if (!part || typeof part !== "object") continue;
        const p = part as { type?: string; text?: string };
        if (p.type === "text" && typeof p.text === "string") parts.push(p.text);
    }
    return parts.join("\n");
}

/**
 * Map a drained queue batch to its texts, in drain order, dropping entries with
 * no text at all. An image-only steer yields "", which clients would otherwise
 * restore into the composer as a stray blank line.
 */
export function textsFromAgentMessages(messages: AgentMessage[]): string[] {
    return messages.map(textFromAgentMessage).filter((text) => text !== "");
}

/**
 * Extract structured text quotes from drained queue messages so an abort can
 * restore pending quotes back into the composer alongside author text.
 */
export function quotesFromAgentMessages(messages: AgentMessage[]): MessageQuoteInput[] {
    const out: MessageQuoteInput[] = [];
    for (const message of messages) {
        const projected = projectQuotedText(rawTextFromAgentMessage(message), []);
        if (!projected) continue;
        for (const segment of projected.userSegments) {
            if (segment.type !== "quote" || !segment.text?.trim()) continue;
            out.push({
                ...(segment.role ? { role: segment.role } : {}),
                ...(segment.messageId ? { messageId: segment.messageId } : {}),
                text: segment.text,
            });
        }
    }
    return out;
}
