/**
 * `env` tag — context hook.
 *
 * Injects an `<env as_of="…">` tag carrying the current local time into every
 * LLM context. Time lives only on the attribute so the model can index
 * freshness from the open tag; duplicating it in the body just spent tokens
 * on a tag that already sits outside the cacheable prefix. `cwd` is not
 * repeated here: the system prompt's `<project_context>` already states the
 * working directory, and `<platform>` already names the shell.
 *
 * Integration: `harness.on("context", buildEnvContextHook())`
 */

import type { AgentMessage } from "../runtime/pi/types.ts";

import { appendUserTag } from "./appendUserTag.ts";
import { tagWrap } from "./builder.ts";

/** Format current local date/time (with weekday) as a readable string. Minute
 *  precision — stable enough that consecutive turns within the same minute
 *  share the same value. The weekday lets the model resolve relative dates
 *  ("next Friday") without guessing. */
function formatNow(): string {
    return new Date().toLocaleString(undefined, {
        weekday: "long",
        year: "numeric",
        month: "2-digit",
        day: "2-digit",
        hour: "2-digit",
        minute: "2-digit",
        hour12: false,
    });
}

/**
 * Build a `context` hook that injects an `<env as_of="…">` tag with the
 * current local time. Injected as the LAST user message so it does not grow
 * the stable conversation prefix turn-over-turn — keeping upstream prefix
 * stable for both pi's `estimateContextTokens` heuristic on prior turns and
 * provider-side prompt cache. The env tag at the very end sits outside the
 * cacheable region; the real reason env goes here is to keep the messages
 * array's stable portion stable.
 */
export function buildEnvContextHook(): (event: { messages: AgentMessage[] }) => {
    messages: AgentMessage[];
} {
    return (event: { messages: AgentMessage[] }): { messages: AgentMessage[] } => {
        const stamp = formatNow();
        appendUserTag(event.messages, tagWrap("env", "", { as_of: stamp }), undefined, {
            volatile: true,
        });
        return { messages: event.messages };
    };
}
