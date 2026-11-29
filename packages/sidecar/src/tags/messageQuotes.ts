import type { MessageQuoteInput } from "@taco-ai/protocol";
import { escapeAttr, escapeTagText, tagWrap } from "./xmlTag.ts";

export const MESSAGE_QUOTES_TAG = "message_quotes";

export function buildMessageQuotesTag(quotes: readonly MessageQuoteInput[]): string {
    const valid = quotes.filter((q) => q.text.trim().length > 0);
    if (!valid.length) return "";
    const elements = valid.map(({ role, messageId, text }) => {
        const attrs =
            `kind="text"` +
            (role ? ` role="${escapeAttr(role)}"` : "") +
            (messageId ? ` message_id="${escapeAttr(messageId)}"` : "");
        return `<quote ${attrs}>${escapeTagText(text)}</quote>`;
    });
    return tagWrap(MESSAGE_QUOTES_TAG, elements.join("\n"), {
        count: String(valid.length),
    });
}
