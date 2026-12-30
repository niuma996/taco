/**
 * Pure human-readable projections for persisted bot envelopes
 * (`<group_messages>`, `<group_live_update>`, and legacy `[Direct message from ...]`)
 * so inspecting `bg-*` and `peer-*` sessions never exposes raw XML tags or
 * machine-facing guidance.
 */

import { findBalancedTagsSkippingFences } from "./fenceAware.ts";
import { stripRanges } from "./policy/textRanges.ts";
import { unescapeTagValue } from "./xmlTag.ts";

const LEGACY_DM_HEADER_RE =
    /^\[Direct message from [^\]]+\]\n(?:\(Reply directly in your final response; it will be delivered back to the caller\.\)\n)?/;

function stripInnerTags(text: string, tagName: string): string {
    if (!text.includes(`<${tagName}`)) return text;
    const matches = findBalancedTagsSkippingFences(text, tagName);
    if (matches.length === 0) return text;
    return stripRanges(
        text,
        matches.map((m) => m.range),
    );
}

function replaceHandoffTags(inner: string): string {
    if (!inner.includes("<handoff")) return unescapeTagValue(inner.trim());
    const matches = findBalancedTagsSkippingFences(inner, "handoff");
    if (matches.length === 0) return unescapeTagValue(inner.trim());
    let out = "";
    let cursor = 0;
    for (const m of matches) {
        const [start, end] = m.range;
        out += unescapeTagValue(inner.slice(cursor, start));
        const to = m.attrs.to ? unescapeTagValue(m.attrs.to) : "";
        const task = unescapeTagValue(m.inner.trim());
        out += to ? `↪ ${to}: ${task}` : `↪ ${task}`;
        cursor = end;
    }
    out += unescapeTagValue(inner.slice(cursor));
    return out.trim();
}

function formatMsgElement(attrs: Record<string, string>, inner: string): string {
    const name = attrs.name ? unescapeTagValue(attrs.name) : "";
    const handle = attrs.handle ? unescapeTagValue(attrs.handle) : "";
    const time = attrs.time ? unescapeTagValue(attrs.time) : "";

    let author = name;
    if (handle && handle !== name) {
        author = name ? `${name} (${handle})` : handle;
    }
    const header = [author, time].filter(Boolean).join(" · ");
    const body = replaceHandoffTags(inner);
    return [header, body].filter(Boolean).join("\n");
}

function projectGroupEnvelopeInner(
    inner: string,
    tagName: "group_messages" | "group_live_update",
): string {
    let source = inner;
    if (tagName === "group_messages") {
        const waves = findBalancedTagsSkippingFences(source, "current_wave");
        if (waves.length > 0) {
            source = waves.map((w) => w.inner).join("\n\n");
        } else {
            source = stripInnerTags(source, "notice");
        }
    } else {
        source = stripInnerTags(source, "note");
    }

    const msgMatches = findBalancedTagsSkippingFences(source, "msg");
    if (msgMatches.length > 0) {
        return msgMatches
            .map((m) => formatMsgElement(m.attrs, m.inner))
            .filter(Boolean)
            .join("\n\n");
    }
    // Legacy pre-refactor `<group_messages>\n[User]: ...\n</group_messages>` format.
    return source.trim();
}

function replaceEnvelope(
    text: string,
    tagName: "group_messages" | "group_live_update",
): { readonly text: string; readonly changed: boolean } {
    if (!text.includes(`<${tagName}`)) return { text, changed: false };
    const matches = findBalancedTagsSkippingFences(text, tagName);
    if (matches.length === 0) return { text, changed: false };

    let out = "";
    let cursor = 0;
    for (const m of matches) {
        const [start, end] = m.range;
        out += text.slice(cursor, start);
        out += projectGroupEnvelopeInner(m.inner, tagName);
        cursor = end;
    }
    out += text.slice(cursor);
    return { text: out, changed: true };
}

/** Project bot group envelopes and legacy peer-DM headers into clean display text. */
export function projectBotMessageText(text: string): {
    readonly text: string;
    readonly changed: boolean;
} {
    let current = text;
    let changed = false;

    const groupRes = replaceEnvelope(current, "group_messages");
    if (groupRes.changed) {
        current = groupRes.text;
        changed = true;
    }

    const liveRes = replaceEnvelope(current, "group_live_update");
    if (liveRes.changed) {
        current = liveRes.text;
        changed = true;
    }

    const legacyMatch = LEGACY_DM_HEADER_RE.exec(current);
    if (legacyMatch) {
        current = current.slice(legacyMatch[0].length);
        changed = true;
    }

    return { text: current, changed };
}
