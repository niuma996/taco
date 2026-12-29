/**
 * Tool-view internal utility.
 *
 * `truncate` — appends `…` (U+2026) when the string exceeds `max`,
 * otherwise returns it unchanged. Centralizing this keeps every view's
 * long-content strategy consistent (same ellipsis, same slice boundary);
 * new views just import rather than re-implementing.
 */

/** Truncate to `max` characters and append an ellipsis. */
export function truncate(s: string, max: number): string {
    return s.length > max ? `${s.slice(0, max)}…` : s;
}

/** One-line fallback when a view has no structured digest: first non-empty result line, else tool name. */
export function fallbackInlineText(tool: { name: string; resultText?: string }, max = 80): string {
    const first = tool.resultText
        ?.split("\n")
        .find((line) => line.trim().length > 0)
        ?.trim();
    return first ? truncate(first, max) : tool.name;
}
