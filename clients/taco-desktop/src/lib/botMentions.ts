/**
 * Client-side `@mention` tokenizer for bot group chat. Mirrors the sidecar's
 * `parseGroupMentions` boundary rules (`@all` / `@全体成员`, `@handle`, and
 * unambiguous `@name`) so the highlighted text is exactly what routed the wake-up.
 */

export interface MentionMember {
    readonly id: string;
    readonly handle: string;
    readonly name: string;
}

export type MentionSegment =
    | { readonly kind: "text"; readonly text: string }
    | { readonly kind: "all"; readonly text: string }
    | { readonly kind: "bot"; readonly text: string; readonly botId: string };

/** URL scheme used to carry a mention through the Markdown renderer. */
export const MENTION_HREF_PREFIX = "taco-mention:";

interface MentionCandidate {
    readonly token: string;
    readonly caseInsensitive: boolean;
    readonly target: { readonly kind: "all" } | { readonly kind: "bot"; readonly botId: string };
}

export interface MentionFilterOptions {
    /** When provided, only `@bot` tokens matching these bot IDs are highlighted. */
    readonly allowedBotIds?: ReadonlySet<string>;
    /** When false, `@all` / `@全体成员` tokens are kept as plain text. */
    readonly allowAll?: boolean;
}

function buildCandidates(
    members: readonly MentionMember[],
    options?: MentionFilterOptions,
): MentionCandidate[] {
    const nameCounts = new Map<string, number>();
    for (const m of members) {
        const key = m.name.trim().toLowerCase();
        if (key) nameCounts.set(key, (nameCounts.get(key) ?? 0) + 1);
    }
    const out: MentionCandidate[] =
        options?.allowAll === false
            ? []
            : [
                  { token: "all", caseInsensitive: true, target: { kind: "all" } },
                  { token: "全体成员", caseInsensitive: false, target: { kind: "all" } },
              ];
    for (const m of members) {
        if (options?.allowedBotIds && !options.allowedBotIds.has(m.id)) continue;
        out.push({
            token: m.handle,
            caseInsensitive: true,
            target: { kind: "bot", botId: m.id },
        });
        const name = m.name.trim();
        if (name && nameCounts.get(name.toLowerCase()) === 1) {
            out.push({
                token: name,
                caseInsensitive: true,
                target: { kind: "bot", botId: m.id },
            });
        }
    }
    // Longest first so `@alice-2` is not swallowed by a shorter `@alice`.
    return out.filter((c) => c.token.length > 0).sort((a, b) => b.token.length - a.token.length);
}

const BOUNDARY_BEFORE = /[^a-zA-Z0-9._-]/;
const ASCII_WORD = /[a-zA-Z0-9_-]/;

/** Split plain text into text / `@all` / `@bot` segments. */
export function splitMentions(
    text: string,
    members: readonly MentionMember[],
    options?: MentionFilterOptions,
): MentionSegment[] {
    const candidates = buildCandidates(members, options);
    if (candidates.length === 0) return [{ kind: "text", text }];
    const segments: MentionSegment[] = [];
    let cursor = 0;
    let i = 0;
    while (i < text.length) {
        if (text[i] !== "@" || (i > 0 && !BOUNDARY_BEFORE.test(text[i - 1] ?? ""))) {
            i++;
            continue;
        }
        const hit = candidates.find((c) => {
            const slice = text.slice(i + 1, i + 1 + c.token.length);
            const equal = c.caseInsensitive
                ? slice.toLowerCase() === c.token.toLowerCase()
                : slice === c.token;
            if (!equal) return false;
            const endsAscii = ASCII_WORD.test(c.token[c.token.length - 1] ?? "");
            const next = text[i + 1 + c.token.length];
            return !(endsAscii && next !== undefined && ASCII_WORD.test(next));
        });
        if (!hit) {
            i++;
            continue;
        }
        if (i > cursor) segments.push({ kind: "text", text: text.slice(cursor, i) });
        const raw = text.slice(i, i + 1 + hit.token.length);
        segments.push(
            hit.target.kind === "all"
                ? { kind: "all", text: raw }
                : { kind: "bot", text: raw, botId: hit.target.botId },
        );
        i += raw.length;
        cursor = i;
    }
    if (cursor < text.length) segments.push({ kind: "text", text: text.slice(cursor) });
    return segments;
}

function escapeLinkText(text: string): string {
    return text.replace(/[[\]\\]/g, "\\$&");
}

function rewritePlainSegment(
    part: string,
    members: readonly MentionMember[],
    options?: MentionFilterOptions,
): string {
    if (!part.includes("@")) return part;
    return splitMentions(part, members, options)
        .map((seg) => {
            if (seg.kind === "text") return seg.text;
            const target = seg.kind === "all" ? "all" : `bot/${seg.botId}`;
            return `[${escapeLinkText(seg.text)}](${MENTION_HREF_PREFIX}${target})`;
        })
        .join("");
}

/** Find matching closing bracket/paren on the same line, respecting backslash escapes. */
function findBalancedClose(line: string, openIndex: number, open: string, close: string): number {
    let depth = 0;
    for (let i = openIndex; i < line.length; i++) {
        const ch = line[i];
        if (ch === "\\") {
            i++;
            continue;
        }
        if (ch === open) depth++;
        else if (ch === close) {
            depth--;
            if (depth === 0) return i;
        }
    }
    return -1;
}

/**
 * Rewrite mentions on a single Markdown line while keeping inline code spans,
 * existing `[...]` link/image labels (plus optional `(...)` / `[...]` target),
 * and `<...>` autolinks verbatim so we never generate nested links.
 */
function rewriteLineMentions(
    line: string,
    members: readonly MentionMember[],
    options?: MentionFilterOptions,
): string {
    let out = "";
    let plainStart = 0;
    let i = 0;

    const flushPlain = (end: number) => {
        if (end > plainStart) {
            out += rewritePlainSegment(line.slice(plainStart, end), members, options);
        }
    };

    while (i < line.length) {
        const ch = line[i];
        if (ch === "\\") {
            i += 2;
            continue;
        }

        // Inline code span: exact-length backtick delimiter run.
        if (ch === "`") {
            let ticks = 1;
            while (line[i + ticks] === "`") ticks++;
            const fenceStr = line.slice(i, i + ticks);
            let closeIdx = -1;
            let search = i + ticks;
            while (search < line.length) {
                const hit = line.indexOf(fenceStr, search);
                if (hit === -1) break;
                const beforeIsTick = line[hit - 1] === "`";
                const afterIsTick = line[hit + ticks] === "`";
                if (!beforeIsTick && !afterIsTick) {
                    closeIdx = hit + ticks;
                    break;
                }
                search = hit + 1;
            }
            if (closeIdx !== -1) {
                flushPlain(i);
                out += line.slice(i, closeIdx);
                i = closeIdx;
                plainStart = i;
                continue;
            }
            i += ticks;
            continue;
        }

        // Markdown link/image label `[...]` (optionally preceded by `!`, and optionally
        // followed by `(url)` or `[ref]`). Only protected when balanced on the line.
        if (ch === "[" || (ch === "!" && line[i + 1] === "[")) {
            const bracketStart = ch === "!" ? i + 1 : i;
            const closeBracket = findBalancedClose(line, bracketStart, "[", "]");
            if (closeBracket !== -1) {
                let end = closeBracket + 1;
                if (line[end] === "(") {
                    const closeParen = findBalancedClose(line, end, "(", ")");
                    if (closeParen !== -1) end = closeParen + 1;
                } else if (line[end] === "[") {
                    const closeRef = findBalancedClose(line, end, "[", "]");
                    if (closeRef !== -1) end = closeRef + 1;
                }
                flushPlain(i);
                out += line.slice(i, end);
                i = end;
                plainStart = i;
                continue;
            }
        }

        // Autolink `<https://...>` or `<user@example.com>`.
        if (ch === "<") {
            const closeAngle = line.indexOf(">", i + 1);
            if (closeAngle !== -1) {
                const inner = line.slice(i + 1, closeAngle);
                if (!/\s/.test(inner) && (inner.includes(":") || inner.includes("@"))) {
                    flushPlain(i);
                    out += line.slice(i, closeAngle + 1);
                    i = closeAngle + 1;
                    plainStart = i;
                    continue;
                }
            }
        }

        i++;
    }

    flushPlain(line.length);
    return out;
}

/**
 * Rewrite mentions outside fenced code, 4-space/tab indented code blocks,
 * blockquotes, link reference definitions, inline code, and existing Markdown
 * links as `taco-mention:` links so the renderer can swap them for chips.
 */
export function linkifyMentionsMarkdown(
    text: string,
    members: readonly MentionMember[],
    options?: MentionFilterOptions,
): string {
    if (!text.includes("@")) return text;
    if (options?.allowAll === false && options.allowedBotIds?.size === 0) return text;
    let fence: string | undefined;
    return text
        .split("\n")
        .map((line) => {
            const fenceMatch = line.match(/^\s*(`{3,}|~{3,})/);
            if (fenceMatch) {
                const marker = fenceMatch[1]?.[0];
                if (!fence) fence = marker;
                else if (fence === marker) fence = undefined;
                return line;
            }
            if (
                fence ||
                /^\s*>/.test(line) ||
                /^(?: {4}|\t)/.test(line) ||
                /^\s{0,3}\[[^\]]+\]:/.test(line)
            ) {
                return line;
            }
            if (!line.includes("@")) return line;
            return rewriteLineMentions(line, members, options);
        })
        .join("\n");
}

/** Parse a `taco-mention:` href back into its target. */
export function parseMentionHref(
    href: string | undefined,
): { kind: "all" } | { kind: "bot"; botId: string } | undefined {
    if (!href?.startsWith(MENTION_HREF_PREFIX)) return undefined;
    const rest = href.slice(MENTION_HREF_PREFIX.length);
    if (rest === "all") return { kind: "all" };
    if (rest.startsWith("bot/")) return { kind: "bot", botId: rest.slice(4) };
    return undefined;
}
