/**
 * Size cap on every tool result before it is committed to the session.
 *
 * A single oversized result cannot be rescued by compaction: pi never splits
 * a run of tool results, so it lands whole in the retained tail, and the next
 * request overflows with nothing left to cut. Per-tool limits miss MCP tools
 * and anything added later, so the backstop sits at the harness boundary.
 *
 * Keeps head and tail — build and test output put the failure at the end,
 * search output puts the best matches at the start.
 */

import type { ToolResultEvent, ToolResultPatch } from "@taco-ai/extension-api";

/**
 * Weighted char budget (~25k tokens: ASCII weight 1 = 4 chars/token, non-ASCII
 * weight 5 = 1.25 tokens/char, matching `estimateCjkAwareStringTokens`).
 */
const TOOL_RESULT_MAX_CHARS = 100_000;

const HEAD_SHARE = 0.4;
const NON_ASCII_WEIGHT = 5;

function charWeight(text: string, index: number): number {
    return text.charCodeAt(index) < 128 ? 1 : NON_ASCII_WEIGHT;
}

function weightedLength(text: string): number {
    let weight = 0;
    for (let i = 0; i < text.length; i++) {
        weight += charWeight(text, i);
    }
    return weight;
}

function clipByWeight(text: string, maxWeight: number): string {
    const headBudget = Math.floor(maxWeight * HEAD_SHARE);
    const tailBudget = maxWeight - headBudget;

    let headEnd = 0;
    let headWeight = 0;
    while (headEnd < text.length) {
        const w = charWeight(text, headEnd);
        if (headWeight + w > headBudget) break;
        headWeight += w;
        headEnd++;
    }
    if (headEnd > 0 && headEnd < text.length) {
        const prev = text.charCodeAt(headEnd - 1);
        if (prev >= 0xd800 && prev <= 0xdbff) headEnd--;
    }

    let tailStart = text.length;
    let tailWeight = 0;
    while (tailStart > headEnd) {
        const w = charWeight(text, tailStart - 1);
        if (tailWeight + w > tailBudget) break;
        tailWeight += w;
        tailStart--;
    }
    if (tailStart < text.length && tailStart > headEnd) {
        const curr = text.charCodeAt(tailStart);
        if (curr >= 0xdc00 && curr <= 0xdfff) tailStart++;
    }

    if (headEnd >= tailStart) return text;
    const omitted = tailStart - headEnd;
    return (
        `${text.slice(0, headEnd)}\n\n… [${omitted} chars omitted: tool output exceeded ` +
        `${maxWeight} chars. Narrow the command or query to see the middle.]\n\n${text.slice(tailStart)}`
    );
}

/** Text parts at or under this weighted size are never clipped, so a short header survives a huge body. */
const SMALL_PART_CHARS = 1_000;

/** Measure text size and token estimates of a tool result for diagnostics. */
export function measureToolResult(event: Pick<ToolResultEvent, "content">): {
    chars: number;
    charsDiv4Tokens: number;
    cjkEstTokens: number;
} {
    let chars = 0;
    let weight = 0;
    for (const part of event.content) {
        if (part.type !== "text") continue;
        chars += part.text.length;
        weight += weightedLength(part.text);
    }
    return {
        chars,
        charsDiv4Tokens: Math.ceil(chars / 4),
        cjkEstTokens: Math.ceil(weight / 4),
    };
}

/**
 * Clip text parts so their combined CJK-aware weighted length stays within
 * `max`. Small parts are kept whole and the large ones share what is left in
 * proportion to their weighted size. Image parts pass through untouched; the
 * provider sizes them, not char count.
 */
export function capToolResult(
    event: Pick<ToolResultEvent, "content">,
    max: number = TOOL_RESULT_MAX_CHARS,
): ToolResultPatch | undefined {
    let totalWeight = 0;
    let smallWeight = 0;
    const weights = new Map<object, number>();
    for (const part of event.content) {
        if (part.type !== "text") continue;
        const w = weightedLength(part.text);
        weights.set(part, w);
        totalWeight += w;
        if (w <= SMALL_PART_CHARS) smallWeight += w;
    }
    if (totalWeight <= max) return undefined;
    const largeWeight = totalWeight - smallWeight;
    const budget = Math.max(SMALL_PART_CHARS, max - smallWeight);
    return {
        content: event.content.map((part) => {
            if (part.type !== "text") return part;
            const w = weights.get(part) ?? 0;
            if (w <= SMALL_PART_CHARS) return part;
            const share = Math.floor((budget * w) / largeWeight);
            return w <= share ? part : { ...part, text: clipByWeight(part.text, share) };
        }),
    };
}
