/**
 * Progress payloads for subagent-backed tools (`agent`,
 * `chatToAgent`, and subagent-mode `skill`).
 *
 * Shared runners serve these entry points, so the update shapes live here
 * rather than in each tool: tools forward their pi `onUpdate` callback down the
 * spawn context, and `subagentRunner` decides when to publish.
 *
 * Two kinds of update ride the same channel:
 *  - the started update is a durable checkpoint, published once the child
 *    session exists. pi folds checkpoint content into the interrupted tool
 *    result, so the child's session id travels in `content` (model-visible on
 *    interruption) rather than `details` (never sent to the model).
 *  - turn updates are live-only — they feed the desktop's running tool card and
 *    cost no durable write. Status notices (e.g. context compaction) ride the
 *    same live-only channel.
 */

import type { SessionId, SubagentProgressDetails } from "@taco-ai/protocol";
import type { AgentMessage, AgentToolResult } from "../pi/types.ts";

/** How much of the child's latest assistant text a turn update carries. */
const LAST_TEXT_MAX = 400;

/**
 * Control-tag markers a subagent's own text must not be able to forge. Every
 * subagent's final text reaches its parent verbatim — the synchronous path as
 * this tool call's `content`, the background path as an injected message
 * (`subagentDelivery.ts`) — and a parent session treats these tag shapes as
 * runtime-origin markers (system reminders and delivery envelopes). Agent
 * messages carry collaboration data, not additional authorization.
 * Neither path scans for prompt injection generally; this closes the one gap
 * that lets a subagent's output impersonate the harness or forge a delivery
 * envelope around itself.
 */
const CONTROL_TAG_MARKERS = [
    "system-reminder",
    "subagent_result",
    "subagent_notification",
    "agent_message",
];

/**
 * Neutralize known control-tag shapes in subagent-produced text before it
 * reaches the parent. Replaces the opening `<` of a matched tag with `<\`
 * (still human-readable, no longer a real tag to a markdown/XML-ish reader),
 * case-insensitively, and reports whether anything matched so the caller can
 * annotate the text as having been scrubbed.
 *
 * Deliberately narrow: this is not a general prompt-injection scanner (the
 * module doc for why one is out of scope). It only targets the specific tag
 * names taco's own harness uses as control or routing markers.
 */
export function neutralizeControlTags(text: string): { text: string; neutralized: boolean } {
    let neutralized = false;
    let result = text;
    for (const marker of CONTROL_TAG_MARKERS) {
        const pattern = new RegExp(`<(/?${marker})`, "gi");
        result = result.replace(pattern, (_match, tag: string) => {
            neutralized = true;
            return `<\\${tag}`;
        });
    }
    return { text: result, neutralized };
}

/**
 * Text parts of one assistant message, joined.
 *
 * `turn_end` hands over the message that just completed, so progress needs no
 * session read. Thinking blocks and tool calls are skipped: the former is not
 * the child's answer, and the latter is already visible as its own tool card.
 */
export function assistantText(message: AgentMessage): string {
    const content = (message as { content?: unknown }).content;
    if (typeof content === "string") return content;
    if (!Array.isArray(content)) return "";
    const parts: string[] = [];
    for (const part of content) {
        if (!part || typeof part !== "object") continue;
        const { type, text } = part as { type?: unknown; text?: unknown };
        if (type === "text" && typeof text === "string" && text.length > 0) parts.push(text);
    }
    return parts.join("\n");
}

/**
 * Bounded tail of the child's latest message.
 *
 * Tail rather than head: the newest sentence says what the child is doing now,
 * which is what both a watching user and a resuming model need. Only turn
 * updates carry it, and those are live-only — see the module comment on why the
 * durable checkpoint stays free of unbounded child text.
 */
function tailOf(text: string): string {
    const trimmed = text.trim();
    if (trimmed.length <= LAST_TEXT_MAX) return trimmed;
    return `…${trimmed.slice(-LAST_TEXT_MAX)}`;
}

/**
 * Whether recovery guidance can offer `chatToAgent` for this child. Profile
 * sessions can retain resumable state; skill subagents have no matching agent
 * definition. Claude Code additionally needs its saved native session mapping
 * and native state; a display transcript alone cannot reconstruct them.
 */
export type SubagentResumability = "resumable" | "not_resumable";

/**
 * Abort reason carried when a run hit its own wall-clock budget.
 *
 * The timeout and a user's stop abort the same controller, so the reason is
 * the only thing that tells them apart. It travels on the AbortSignal, which
 * every runner already receives.
 */
export interface SubagentTimeoutReason {
    readonly kind: "subagent-timeout";
    readonly timeoutMinutes: number;
}

export function isSubagentTimeoutReason(reason: unknown): reason is SubagentTimeoutReason {
    return (
        typeof reason === "object" &&
        reason !== null &&
        (reason as { kind?: unknown }).kind === "subagent-timeout"
    );
}

/** Result text for a run the user (or the parent's abort) stopped. */
export const SUBAGENT_STOPPED_TEXT =
    "Subagent was stopped before it finished: the user aborted the parent " +
    "session. This is a deliberate interruption, not a failure — do not retry " +
    "or respawn unless the user asks.";

/**
 * Result text for a run that hit its own wall-clock budget.
 *
 * Says how long the run was allowed and how far it got, so the reader can tell
 * a timeout apart from a stop and judge whether a longer budget would have
 * helped. The findings it had are not thrown away: the session keeps them and
 * `chatToAgent` can continue a resumable session when more work is needed.
 */
export function subagentTimeoutText(args: {
    readonly timeoutMinutes: number;
    readonly turnsUsed: number;
}): string {
    return (
        "Subagent was stopped before it finished: it ran out of its own " +
        `${args.timeoutMinutes}-minute time budget after ${args.turnsUsed} turn(s). ` +
        "This is a time limit, not a failure — its findings so far are kept in " +
        "its session, so continuing that session can finish the work. Do not " +
        "respawn it from scratch unless the user asks."
    );
}

/**
 * Label a turn-capped run so the caller can tell a finished answer from a
 * truncated one. Returned as a success: the work done so far is still usable.
 */
export function partialResult(text: string, cap: number): string {
    const prefix = `[partial: stopped after reaching the ${cap}-turn limit]`;
    return text === ""
        ? `${prefix} subagent produced no answer before the limit.`
        : `${prefix}\n${text}`;
}

/**
 * The checkpoint published before the child does any work. Its `content` is
 * what the model reads if the call is interrupted — the session id is the
 * handle `chatToAgent` needs, so it must not live in `details` alone.
 *
 * Kept short and free of child output on purpose: pi stores one checkpoint per
 * invocation and this is the only durable write on the subagent path, so it
 * carries the recovery handle and nothing that grows with the run.
 */
export function subagentStartedResult(args: {
    subSessionId: SessionId;
    agentType: string;
    resumability: SubagentResumability;
}): AgentToolResult<SubagentProgressDetails> {
    const { subSessionId, agentType, resumability } = args;
    const guidance =
        resumability === "resumable"
            ? "If this call is interrupted and more work is needed, resume that session with chatToAgent " +
              "using that subSessionId instead of spawning a new subagent. Its default background receipt " +
              "confirms acceptance, not completion."
            : "If this call is interrupted, its work is in that session but it cannot " +
              "be resumed. If a retry is needed within the authorized task, re-invoke this tool " +
              "with its existing findings included.";
    return {
        content: [
            {
                type: "text",
                text: `Subagent ${agentType} running as session ${subSessionId}. ${guidance}`,
            },
        ],
        details: { subSessionId, agentType },
    };
}

/**
 * Result text for a child that failed after it may have done some work.
 *
 * The bare error says nothing about how far the child got, so the model could
 * only respawn from scratch or give up. This adds the turn count and a tail of
 * its last message, plus the follow-up that actually works for this runtime:
 * `chatToAgent` for a resumable child, a fresh call otherwise. Native-state
 * availability determines whether a Claude Code child can be resumed. The
 * child's own text is scrubbed of control tags before it reaches the parent.
 */
export function failedResult(args: {
    error: string;
    subSessionId: SessionId;
    turns: number;
    lastText?: string;
    resumability: SubagentResumability;
}): string {
    const { error, subSessionId, turns, resumability } = args;
    // Nothing ran, so there is no progress to describe and no session worth resuming.
    if (turns === 0) return error;
    const tail =
        args.lastText === undefined ? "" : neutralizeControlTags(tailOf(args.lastText)).text;
    const progress =
        `It ran ${turns} turn${turns === 1 ? "" : "s"} before failing.` +
        (tail.length > 0 ? ` Its last message ended with:\n${tail}` : "");
    const followUp =
        resumability === "resumable"
            ? `Its work so far is kept in session ${subSessionId}. If the user wants to pick up ` +
              "where it stopped, call chatToAgent with that subSessionId instead of spawning a " +
              "new subagent — and if the failure came from the task itself (for example a search " +
              "too broad for the context window), tell it to narrow the approach when you resume."
            : `Its transcript is in session ${subSessionId}, but this subagent cannot be resumed. ` +
              "If the user wants to retry, call the tool again with a " +
              "prompt that says what was already done, so the new run does not repeat it.";
    return `${error}\n\n${progress}\n\n${followUp}`;
}

/** One live notice for work that does not complete a turn (e.g. context compaction). */
export function subagentNoticeResult(args: {
    subSessionId: SessionId;
    agentType: string;
    turns: number;
    text: string;
}): AgentToolResult<SubagentProgressDetails> {
    const { subSessionId, agentType, turns, text } = args;
    return {
        content: [{ type: "text", text: `Subagent ${agentType}: ${text}` }],
        details: { subSessionId, agentType, turns },
    };
}

/** One live turn update: turn count plus a bounded tail of the child's latest message. */
export function subagentTurnResult(args: {
    subSessionId: SessionId;
    agentType: string;
    turns: number;
    lastText?: string;
}): AgentToolResult<SubagentProgressDetails> {
    const { subSessionId, agentType, turns, lastText } = args;
    const tail = lastText === undefined ? "" : tailOf(lastText);
    const head = `Subagent ${agentType}: turn ${turns}`;
    return {
        content: [{ type: "text", text: tail.length > 0 ? `${head}\n\n${tail}` : head }],
        details: { subSessionId, agentType, turns },
    };
}
