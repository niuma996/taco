/**
 * Pinned segment extraction. Two modes: read-only `extractPinnedSegments` and
 * `extractAndStripPinned` (compression pipeline uses the latter to avoid pin content
 * appearing twice). Dedup: first-seen wins per tag name, except `skill_body`
 * which is first-seen per `name` attr (one pin per skill). `pinOnce` segments
 * carry an `instanceId` recorded in `CompactionEntry.details.consumedPinOnceInstances`.
 */

import { createHash } from "node:crypto";

import { detectFences, findBalancedTagsSkippingFences } from "./fenceAware.ts";
import { mapMessageText } from "./policy/messageContent.ts";
import { stripRanges } from "./policy/textRanges.ts";
import { tagRegistry } from "./registry.ts";
import type { PinnedSegment, TagName } from "./types.ts";

/** Names of tags with `pin` or `pinOnce` compression policy. */
function getPinNames(): TagName[] {
    return Object.values(tagRegistry)
        .filter((s) => {
            const kind = s.compression.kind;
            return kind === "pin" || kind === "pinOnce";
        })
        .map((s) => s.name);
}

/** Return the configured per-instance dedup attribute for a `pin` / `pinOnce` tag, if any. */
function getPinDedupAttr(name: TagName): string | undefined {
    const policy = tagRegistry[name]?.compression;
    return policy?.kind === "pin" || policy?.kind === "pinOnce" ? policy.dedupAttr : undefined;
}

/** Generate a stable instanceId for a pinned segment. */
function makeInstanceId(
    name: TagName,
    content: string,
    attrs: Readonly<Record<string, string>>,
): string {
    const dedupAttr = getPinDedupAttr(name);
    if (dedupAttr) {
        const attrVal = attrs[dedupAttr];
        if (attrVal) return `${name}:${attrVal}`;
    }
    // Otherwise: hash of name + content (deterministic, stable across re-extractions)
    const hash = createHash("sha256").update(`${name}:${content}`).digest("hex").slice(0, 16);
    return `${name}:${hash}`;
}

/**
 * Dedup key for pinned segments. Most tags are singleton (first-seen wins per
 * name). Tags declaring `compression: { kind: "pin", dedupAttr }` (such as
 * `skill_body` with `dedupAttr: "name"`) deduplicate per attribute value so
 * distinct instances each survive compaction.
 */
function pinDedupKey(name: TagName, instanceId: string): string {
    return getPinDedupAttr(name) ? instanceId : name;
}

/**
 * Extract pinned segments from messages (read-only).
 * Only processes string content — block[] content is skipped.
 *
 * Multiple `skill_body` tags come back as separate segments, one per
 * `attrs.name`. `find(s => s.name === "skill_body")` only returns the first
 * skill; look at `attrs.name` when you need a specific one. Other pin tags
 * remain singleton (first-seen per tag name).
 */
export function extractPinnedSegments(
    messages: ReadonlyArray<{ content: unknown }>,
): PinnedSegment[] {
    const pinNames = getPinNames();
    const seen = new Map<string, PinnedSegment>();
    for (const msg of messages) {
        if (typeof msg.content !== "string" || !msg.content.includes("<")) continue;
        let fences: Array<[number, number]> | undefined;
        for (const name of pinNames) {
            if (!msg.content.includes(`<${name}`)) continue;
            if (fences === undefined) fences = detectFences(msg.content);
            const matches = findBalancedTagsSkippingFences(msg.content, name, fences);
            for (const m of matches) {
                const instanceId = makeInstanceId(name, m.inner, m.attrs);
                const key = pinDedupKey(name, instanceId);
                if (seen.has(key)) continue;
                seen.set(key, { name, content: m.inner, attrs: m.attrs, instanceId });
            }
        }
    }
    return [...seen.values()];
}

/** Result of `extractAndStripPinned`. */
export interface ExtractAndStripResult<M> {
    /** Deduplicated pinned segments (first-seen wins), in discovery order.
     *  `skill_body` may appear more than once — one entry per `attrs.name`. */
    pinned: PinnedSegment[];
    /** Messages with pin ranges stripped from their text content. */
    strippedMessages: M[];
}

/**
 * Extract pinned segments AND strip them from the original messages.
 * Used by the compression pipeline to keep pin content out of both the
 * (truncated) original messages AND the tail block.
 */
export function extractAndStripPinned<M extends { content: unknown }>(
    messages: ReadonlyArray<M>,
): ExtractAndStripResult<M> {
    const pinNames = getPinNames();
    const seen = new Map<string, PinnedSegment>();
    const strippedMessages = messages.map((msg) => {
        return mapMessageText(msg, (text) => {
            if (!text.includes("<")) return text;
            const ranges: Array<readonly [number, number]> = [];
            let fences: Array<[number, number]> | undefined;
            for (const name of pinNames) {
                if (!text.includes(`<${name}`)) continue;
                if (fences === undefined) fences = detectFences(text);
                const matches = findBalancedTagsSkippingFences(text, name, fences);
                for (const m of matches) {
                    ranges.push(m.range);
                    const instanceId = makeInstanceId(name, m.inner, m.attrs);
                    const key = pinDedupKey(name, instanceId);
                    if (seen.has(key)) continue;
                    seen.set(key, { name, content: m.inner, attrs: m.attrs, instanceId });
                }
            }
            if (ranges.length === 0) return text;
            return stripRanges(text, ranges);
        });
    });
    return { pinned: [...seen.values()], strippedMessages };
}
