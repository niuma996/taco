import { randomUUID } from "node:crypto";
import { ATTACHMENT_MAX_BYTES, ATTACHMENT_MAX_COUNT } from "@taco-ai/protocol";
import { safeFileName } from "../../attachments/attachmentStore.ts";
import { mimeTypeFromName } from "../../attachments/mimeType.ts";
import { buildImQuotesTag, type ImQuote } from "../../tags/imQuotes.ts";
import type { PreparedInbound } from "../inboundBatcher.ts";

export interface InboundQuote extends ImQuote {
    download?: () => Promise<{ buffer: Buffer; filename?: string }>;
}

/** Quote failures are local to that reference, unlike a missing primary media message. */
export async function appendInboundQuotes(
    message: PreparedInbound,
    refs: readonly InboundQuote[],
): Promise<PreparedInbound> {
    if (!refs.length) return message;
    const media = [...(message.media ?? [])];
    const quotes: ImQuote[] = [];
    for (const { download, ...quote } of refs) {
        if (
            download &&
            (quote.kind === "file" || quote.kind === "image") &&
            media.length < ATTACHMENT_MAX_COUNT &&
            (quote.size ?? 0) <= ATTACHMENT_MAX_BYTES
        ) {
            try {
                const { buffer, filename } = await download();
                if (buffer.length <= ATTACHMENT_MAX_BYTES) {
                    const name = `quoted-${safeFileName(filename || quote.name || quote.kind)}`;
                    const key = randomUUID();
                    media.push({
                        kind: quote.kind,
                        name,
                        quoteKey: key,
                        source: {
                            kind: "base64",
                            mimeType: mimeTypeFromName(name),
                            data: buffer.toString("base64"),
                        },
                    });
                    quote.mediaKey = key;
                }
            } catch {
                // Expired or unavailable. Keep the descriptor, without claiming it arrived.
            }
        }
        quotes.push(quote);
    }
    return {
        ...message,
        text: [message.text, buildImQuotesTag(quotes)].filter(Boolean).join("\n\n"),
        media: media.length ? media : undefined,
    };
}
