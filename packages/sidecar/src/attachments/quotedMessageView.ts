import type { MessageAttachment, UserMessageSegment } from "@taco-ai/protocol";
import { IM_QUOTES_TAG } from "../tags/imQuotes.ts";
import { MESSAGE_QUOTES_TAG } from "../tags/messageQuotes.ts";
import { parseAttrs } from "../tags/parser.ts";
import {
    findQuoteBlocks,
    stripEphemeralTagWrappers,
    stripHiddenTagsInMarkdown,
} from "../tags/policy/visibility.ts";
import { unescapeTagValue } from "../tags/xmlTag.ts";

type Quote = Extract<UserMessageSegment, { type: "quote" }>;

// The quote builders escape every child value. Decode once, after finding boundaries;
// quoted XML/HTML is always data, never another control tag.
function readStructuredQuotes(
    inner: string,
    files: MessageAttachment[],
    used: Set<number>,
): Quote[] {
    const result: Quote[] = [];
    for (const m of inner.matchAll(/<quote\s+([^<>]*?)(?:\/>|>([^<]*)<\/quote>)/g)) {
        const attrs = parseAttrs(m[1]);
        const { kind } = attrs;
        if (
            kind !== "text" &&
            kind !== "image" &&
            kind !== "file" &&
            kind !== "voice" &&
            kind !== "video"
        )
            continue;
        const name = attrs.name && unescapeTagValue(attrs.name);
        const role = attrs.role === "user" || attrs.role === "assistant" ? attrs.role : undefined;
        const messageId = attrs.message_id ? unescapeTagValue(attrs.message_id) : undefined;
        const index = Number(attrs.attachment_index) - 1;
        const candidate =
            attrs.attached === "1" &&
            (kind === "file" || kind === "image") &&
            Number.isSafeInteger(index)
                ? files[index]
                : undefined;
        const attachment = candidate && candidate.name === name ? candidate : undefined;
        if (attachment) used.add(index);
        result.push({
            type: "quote",
            kind,
            ...(m[2] ? { text: unescapeTagValue(m[2]) } : {}),
            ...(name ? { name } : {}),
            ...(attachment ? { attachment } : {}),
            ...(role ? { role } : {}),
            ...(messageId ? { messageId } : {}),
        });
    }
    return result;
}

export function projectQuotedText(raw: string, files: MessageAttachment[]) {
    // Never resurrect a quote nested in a hidden envelope.
    const text = stripEphemeralTagWrappers(stripHiddenTagsInMarkdown(raw));
    const blocks = findQuoteBlocks(text);
    if (!blocks.length) return undefined;
    const userSegments: UserMessageSegment[] = [];
    const used = new Set<number>();
    const appendText = (body: string) => {
        if (body.trim()) userSegments.push({ type: "text", text: body.replace(/^\n+|\n+$/g, "") });
    };
    let cursor = 0;
    for (const block of blocks) {
        appendText(text.slice(cursor, block.range[0]));
        if (block.name === IM_QUOTES_TAG || block.name === MESSAGE_QUOTES_TAG)
            userSegments.push(...readStructuredQuotes(block.inner, files, used));
        else if (block.inner.trim())
            userSegments.push({
                type: "quote",
                kind: "text",
                text: unescapeTagValue(block.inner.trim()),
            });
        cursor = block.range[1];
    }
    appendText(text.slice(cursor));
    if (!userSegments.some((s) => s.type === "quote")) return undefined;
    return { userSegments, attachments: files.filter((_, i) => !used.has(i)) };
}
