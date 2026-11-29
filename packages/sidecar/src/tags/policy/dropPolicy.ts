/**
 * Drop policy — strip tags with `compression.kind === "drop"` from context
 * BEFORE compression begins. This is the most aggressive compression policy.
 *
 * Policy functions accept an optional `names` override so tests can exercise
 * the strip / range machinery without polluting the production tag registry
 * with test-only fixtures. Production callers leave `names` undefined and
 * the function derives the set from the live registry.
 */

import { detectFences, findBalancedTagsSkippingFences } from "../fenceAware.ts";
import { tagRegistry } from "../registry.ts";
import type { CompressionPolicy, TagName } from "../types.ts";
import { mapMessageText } from "./messageContent.ts";
import { stripRanges } from "./textRanges.ts";
import { isContentEmptyAfterVisibility } from "./visibility.ts";

/** Collect all tag names with `drop` compression policy. */
function getDropTagNames(): TagName[] {
    const out: TagName[] = [];
    for (const spec of Object.values(tagRegistry)) {
        if ((spec.compression as CompressionPolicy).kind === "drop") {
            out.push(spec.name);
        }
    }
    return out;
}

/** Collect the half-open ranges of all `drop` tags in a string. */
export function collectDropRanges(
    text: string,
    names: ReadonlyArray<TagName> = getDropTagNames(),
): Array<[number, number]> {
    if (names.length === 0 || !text.includes("<")) return [];
    const ranges: Array<[number, number]> = [];
    let fences: Array<[number, number]> | undefined;
    for (const name of names) {
        if (!text.includes(`<${name}`)) continue;
        if (fences === undefined) fences = detectFences(text);
        const matches = findBalancedTagsSkippingFences(text, name, fences);
        for (const m of matches) ranges.push([m.range[0], m.range[1]] as [number, number]);
    }
    return ranges;
}

/** Strip all `drop` tags from a string. */
export function stripDropTagsInText(
    text: string,
    names: ReadonlyArray<TagName> = getDropTagNames(),
): string {
    const ranges = collectDropRanges(text, names);
    if (ranges.length === 0) return text;
    return stripRanges(text, ranges);
}

/**
 * Strip all `drop` tags from every message. Messages without a string-or-block
 * `content` field pass through unchanged. Messages that become completely empty
 * solely because a `drop` tag was stripped from them are removed so empty
 * synthetic shells do not linger in the context window.
 *
 * The signature is intentionally `ReadonlyArray<M>` so callers can hand us
 * an `AgentMessage[]` (whose union may include custom variants without a
 * `content` field, e.g. `BashExecutionMessage`) without an unsafe cast.
 * Output preserves input order.
 */
export function stripDropTagsFromMessages<M>(
    messages: ReadonlyArray<M>,
    names: ReadonlyArray<TagName> = getDropTagNames(),
): M[] {
    const out: M[] = [];
    for (const m of messages) {
        const obj = m as unknown as { content?: unknown };
        if (typeof obj?.content !== "string" && !Array.isArray(obj?.content)) {
            out.push(m);
            continue;
        }
        const stripped = mapMessageText(obj as { content: unknown }, (txt) =>
            stripDropTagsInText(txt, names),
        ) as unknown as M;
        const strippedContent = (stripped as unknown as { content?: unknown }).content;
        // Only drop a message when stripping actually changed it and left no
        // non-empty text or image blocks behind.
        if (stripped !== m && isContentEmptyAfterVisibility(strippedContent)) {
            continue;
        }
        out.push(stripped);
    }
    return out;
}
