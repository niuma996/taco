/**
 * askUser answer injection text — serialization + branch lookup.
 *
 * Server-side entry point for building the `<ask_user_context>...</ask_user_context>`
 * user message that `session.submitAnswers` uses to prompt answers back into
 * the session.
 */

import type { AskUserQuestion, AskUserToolDetails } from "@taco-ai/protocol";
import type { AttachedSession } from "../runtime/harness/attachedSession.ts";
import { findBranchEntries } from "../runtime/session/sessionBranch.ts";

export function formatAskUserContextBody(
    toolName: string,
    questions: readonly AskUserQuestion[],
    answers: Record<string, string | string[]>,
    opts?: { freeText?: boolean },
): string {
    if (opts?.freeText) {
        // Escape "<" inside JSON so custom text cannot close the wrapping XML tag.
        // questions/answers headers stay byte-identical for parseAskUserContext.
        return [
            `The user replied to your ${toolName} questions in an IM text chat (free text, not the desktop picker).`,
            "Values in answers may be chosen option labels or the user's own words. Treat them as the user's conclusions or custom answers and continue directly; do not call the tool again just to replay this reply. Only ask again if a genuine decision is still unresolved.",
            "questions (JSON):",
            JSON.stringify(questions, null, 2).replace(/</g, "\\u003c"),
            "answers (JSON):",
            JSON.stringify(answers, null, 2).replace(/</g, "\\u003c"),
        ].join("\n");
    }
    return [
        `The user has answered your ${toolName} questions.`,
        `Please call the ${toolName} tool again with the questions and answers below.`,
        "questions (JSON):",
        JSON.stringify(questions, null, 2),
        "answers (JSON):",
        JSON.stringify(answers, null, 2),
    ].join("\n");
}

export function wrapAskUserContext(body: string): string {
    return `<ask_user_context>\n${body}\n</ask_user_context>`;
}

/**
 * Find the questions from a waiting toolResult in the attached session's branch
 * entries. Used by `session.submitAnswers` to verify the toolCallId is still
 * in the waiting state.
 *
 * Match conditions: toolName match + toolCallId match + details.waiting.
 * Returns `details.questions` on hit, otherwise null. O(N) by design.
 */
export async function resolveAskUserQuestions(
    attached: AttachedSession,
    toolCallId: string,
    expectedToolName: string,
): Promise<AskUserQuestion[] | null> {
    const entries = await findBranchEntries(attached.session);
    for (let i = entries.length - 1; i >= 0; i--) {
        const entry = entries[i];
        if (entry?.type !== "message") continue;
        const msg = entry.message as ToolResultMsgLike;
        // A later user input has already resumed the terminated run.
        if (msg.role === "user") return null;
        if (msg.role !== "toolResult") continue;
        const waitingTool = msg.toolName === "askUser" || msg.toolName === "planExit";
        if (
            waitingTool &&
            (msg.details as AskUserToolDetails | undefined)?.waiting === true &&
            (msg.toolCallId !== toolCallId || msg.toolName !== expectedToolName)
        )
            return null;
        if (msg.toolCallId !== toolCallId || msg.toolName !== expectedToolName) continue;
        const details = msg.details as AskUserToolDetails | undefined;
        if (details?.waiting !== true) continue;
        if (!details.questions) continue;
        return details.questions;
    }
    return null;
}

/** Find the trailing unanswered askUser call on the current branch, if one is still open. */
export async function resolveLatestWaitingAskUser(
    attached: AttachedSession,
): Promise<{ toolCallId: string; questions: AskUserQuestion[] } | null> {
    const entries = await findBranchEntries(attached.session);
    for (let i = entries.length - 1; i >= 0; i--) {
        const entry = entries[i];
        if (entry?.type !== "message") continue;
        const msg = entry.message as ToolResultMsgLike;
        if (msg.role === "user") return null;
        if (msg.role !== "toolResult") continue;
        const details = msg.details as AskUserToolDetails | undefined;
        if (
            (msg.toolName === "askUser" || msg.toolName === "planExit") &&
            details?.waiting === true
        ) {
            if (msg.toolName !== "askUser" || !msg.toolCallId || !details.questions) return null;
            return { toolCallId: msg.toolCallId, questions: details.questions };
        }
    }
    return null;
}

interface ToolResultMsgLike {
    role?: string;
    toolName?: string;
    toolCallId?: string;
    details?: unknown;
}
