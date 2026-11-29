import { escapeAttr, escapeTagText, tagWrap } from "./xmlTag.ts";

export const IM_QUOTES_TAG = "im_quotes";

export interface ImQuote {
    kind: "text" | "voice" | "video" | "file" | "image";
    text?: string;
    name?: string;
    size?: number;
    /** Internal correlation with downloaded media; resolved before the model sees it. */
    mediaKey?: string;
}

export function buildImQuotesTag(quotes: readonly ImQuote[]): string {
    if (!quotes.length) return "";
    const elements = quotes.map(({ kind, text, size, name, mediaKey }) => {
        const attrs =
            `kind="${escapeAttr(kind)}"` +
            (size !== undefined ? ` size="${size}"` : "") +
            (name ? ` name="${escapeAttr(name)}"` : "") +
            (mediaKey ? ` pending="${escapeAttr(mediaKey)}"` : "");
        return text ? `<quote ${attrs}>${escapeTagText(text)}</quote>` : `<quote ${attrs}/>`;
    });
    return tagWrap(IM_QUOTES_TAG, elements.join("\n"), {
        count: String(quotes.length),
        source: "channel",
    });
}

export interface StagedQuoteFile {
    name: string;
    /** One-based position in the composed attachments list, including direct files. */
    index: number;
}

/** Only replace markers minted for this batch, never match a quote by file name. */
export function resolveQuoteMedia(
    text: string,
    staged: ReadonlyMap<string, StagedQuoteFile | undefined>,
): string {
    if (!staged.size) return text;
    return text.replace(
        /( name="[^"]*")? pending="([a-f0-9-]+)"/g,
        (match, originalName, key: string) => {
            if (!staged.has(key)) return match;
            const file = staged.get(key);
            return file
                ? ` name="${escapeAttr(file.name)}" attached="1" attachment_index="${file.index}"`
                : (originalName ?? "");
        },
    );
}
