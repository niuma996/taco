/**
 * Append a synthetic user-tag message to the tail of a context window.
 *
 * Live context (instructions, git, env, plan, tasks, …) used to `unshift` onto
 * `messages[0]`. Provider prompt cache keys the prefix from the first user
 * message, so a tag that is sometimes present and sometimes skipped produced
 * a full-prefix miss (`cacheRead ≈ 128`) on the next turn. Append keeps the
 * stable conversation prefix byte-identical across turns; the tag sits
 * outside the cacheable region, same as `<env>`.
 */

import { createLogger } from "../lib/logger.ts";
import type { AgentMessage } from "../runtime/pi/types.ts";

import { createUserMessage, prefixTagSource, type TagSource } from "./builder.ts";

const log = createLogger("taco:tags");

interface SyntheticTagMeta {
    readonly body: string;
    readonly source: TagSource;
    /** Volatile tags (e.g. per-minute `<env>`, one-shot `<compaction_reminder>`)
     *  stay at the very end instead of merging into stable source groups so they
     *  never invalidate cacheable stable tail blocks. */
    readonly volatile: boolean;
}

/**
 * Out-of-band metadata for synthetic tail messages appended by `appendUserTag`.
 * Stored in a `WeakMap` so `AgentMessage` serialization stays completely clean.
 */
const syntheticTagMeta = new WeakMap<AgentMessage, SyntheticTagMeta>();

interface AppendUserTagOptions {
    /** Keep this tag out of stable source groups (for rapidly changing or one-shot tags). */
    readonly volatile?: boolean;
}

/**
 * Push `text` as a user message onto `messages` (in-place) and return them.
 * When `source` is provided, the body is prefixed with a source framing so the
 * model knows this is not ordinary user input.
 */
export function appendUserTag(
    messages: AgentMessage[],
    text: string,
    source?: TagSource,
    options?: AppendUserTagOptions,
): AgentMessage[] {
    const resolvedSource: TagSource = source ?? "user";
    const msg = createUserMessage(source ? prefixTagSource(text, source) : text);
    syntheticTagMeta.set(msg, {
        body: text,
        source: resolvedSource,
        volatile: options?.volatile ?? false,
    });
    messages.push(msg);
    return messages;
}

/**
 * Coalesce trailing synthetic user-tag messages appended during a context build.
 *
 * Stable tags (`volatile: false`) sharing the same `TagSource` are merged into
 * a single `role: "user"` message with a single source-framing header, avoiding
 * repeated framing boilerplate and chains of 6-10 synthetic user messages.
 * Volatile tags (`volatile: true`) remain at the very tail in order.
 *
 * Non-synthetic messages (anything before the trailing synthetic run) are never
 * touched, keeping `messages[0]` and the conversation prefix byte-identical.
 */
function coalesceSyntheticTailTags(messages: AgentMessage[]): AgentMessage[] {
    let tailStart = messages.length;
    while (tailStart > 0) {
        const candidate = messages[tailStart - 1];
        if (!candidate || !syntheticTagMeta.has(candidate)) break;
        tailStart--;
    }

    const tailCount = messages.length - tailStart;
    if (tailCount <= 1) return messages;

    const stableGroups = new Map<TagSource, string[]>();
    const volatileMessages: AgentMessage[] = [];

    for (let i = tailStart; i < messages.length; i++) {
        const msg = messages[i];
        if (!msg) continue;
        const meta = syntheticTagMeta.get(msg);
        if (!meta) continue;
        if (meta.volatile) {
            volatileMessages.push(msg);
            continue;
        }
        const bucket = stableGroups.get(meta.source);
        if (bucket) {
            bucket.push(meta.body);
        } else {
            stableGroups.set(meta.source, [meta.body]);
        }
    }

    const merged: AgentMessage[] = [];
    const groupSummary: string[] = [];
    for (const [source, bodies] of stableGroups) {
        const combinedBody = bodies.join("\n\n");
        const text = source === "user" ? combinedBody : prefixTagSource(combinedBody, source);
        const msg = createUserMessage(text);
        syntheticTagMeta.set(msg, { body: combinedBody, source, volatile: false });
        merged.push(msg);
        groupSummary.push(`${source}:${bodies.length}tags/${text.length}ch`);
    }
    merged.push(...volatileMessages);

    messages.splice(tailStart, tailCount, ...merged);
    if (merged.length < tailCount) {
        log.debug(
            `coalesced tail tags ${tailCount}->${merged.length} (${groupSummary.join(", ")}, volatile:${volatileMessages.length})`,
        );
    }
    return messages;
}

/**
 * Build a `context` hook that coalesces trailing synthetic user tags by
 * `TagSource`. Register as the final `context` hook in the pipeline.
 */
export function buildCoalesceTailTagsContextHook(): (event: {
    messages: AgentMessage[];
}) => { messages: AgentMessage[] } | undefined {
    return (event) => {
        const before = event.messages.length;
        coalesceSyntheticTailTags(event.messages);
        return event.messages.length === before ? undefined : { messages: event.messages };
    };
}
