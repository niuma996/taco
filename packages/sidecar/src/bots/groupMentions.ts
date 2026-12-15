/**
 * Host-side `@mention` parser for bot group chats.
 *
 * Strips fenced code blocks, inline code spans, and Markdown blockquotes before
 * matching `@all` / `@全体成员`, exact `@handle` (case-insensitive), and
 * unambiguous `@name` fallbacks.
 */

import type { BotGroupMentions } from "@taco-ai/protocol";

export interface MentionableMember {
    readonly id: string;
    readonly handle: string;
    readonly name: string;
}

/** Remove fenced code blocks, inline code, and blockquote lines so mentions inside them do not trigger wake-ups. */
function stripIgnoredMarkdown(content: string): string {
    const lines = content.split(/\r?\n/);
    const kept: string[] = [];
    let fence: string | undefined;

    for (const line of lines) {
        const fenceMatch = line.match(/^\s*(`{3,}|~{3,})/);
        if (fenceMatch) {
            const marker = fenceMatch[1];
            if (!fence) {
                fence = marker[0];
                continue;
            }
            if (marker[0] === fence) {
                fence = undefined;
                continue;
            }
        }
        if (fence) continue;
        if (/^\s*>/.test(line)) continue;
        kept.push(line);
    }

    // Strip inline code spans (`...`).
    return kept.join("\n").replace(/`[^`\n]+`/g, " ");
}

function escapeRegExp(value: string): string {
    return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Check whether an `@token` occurs at a valid mention boundary (not mid-email
 * like `foo@bar.com` and not a prefix of a longer ASCII identifier).
 */
function hasTokenMention(text: string, token: string, caseInsensitive: boolean): boolean {
    if (!token) return false;
    const isAsciiWordEnd = /[a-zA-Z0-9_-]$/.test(token);
    const tail = isAsciiWordEnd ? "(?![a-zA-Z0-9_-])" : "";
    const pattern = new RegExp(
        `(?:^|[^a-zA-Z0-9._-])@${escapeRegExp(token)}${tail}`,
        caseInsensitive ? "i" : "",
    );
    return pattern.test(text);
}

/** Parse `@all` / `@全体成员`, `@handle`, and unambiguous `@name` mentions from a group message. */
export function parseGroupMentions(
    content: string,
    members: readonly MentionableMember[],
): BotGroupMentions {
    const cleaned = stripIgnoredMarkdown(content);
    const all =
        hasTokenMention(cleaned, "all", true) || hasTokenMention(cleaned, "全体成员", false);

    // Count normalized display names so ambiguous duplicate names never mis-route.
    const nameCounts = new Map<string, number>();
    for (const member of members) {
        const key = member.name.trim().toLowerCase();
        if (key) nameCounts.set(key, (nameCounts.get(key) ?? 0) + 1);
    }

    const botIds: string[] = [];
    for (const member of members) {
        const handleHit = hasTokenMention(cleaned, member.handle, true);
        const trimmedName = member.name.trim();
        const uniqueName =
            trimmedName.length > 0 && nameCounts.get(trimmedName.toLowerCase()) === 1;
        const nameHit = !handleHit && uniqueName && hasTokenMention(cleaned, trimmedName, true);
        if (handleHit || nameHit) {
            botIds.push(member.id);
        }
    }

    return { all, botIds };
}
