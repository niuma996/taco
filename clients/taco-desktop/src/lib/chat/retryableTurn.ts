/**
 * Helpers for locating and re-submitting a failed or aborted trailing turn.
 *
 * Retry is intentionally non-destructive: it re-submits the original human
 * prompt as a new user message, leaving the failed prompt and error row in the
 * transcript. Turns aborted with zero output before producing any assistant
 * content are dropped by live/history settlement and therefore do not expose a
 * retry control.
 */

import type { MessageQuoteInput } from "@taco-ai/protocol";
import type { StagedAttachment } from "../attachments";
import { ASSISTANT_ERROR_ROW_PREFIX, isEmptyAssistant, type UiMessage } from "./chatUtils";
import type { ConversationTarget } from "./conversationDrafts";
import { type PrepareForkUserDraftDeps, prepareForkUserDraft } from "./forkMessageDraft";

interface RetryableTurnTarget {
    readonly anchorMessageId: string;
    readonly userMessage: Extract<UiMessage, { kind: "user" }>;
}

/**
 * Only assistant-error rows (`asst-err-*`) and structured failure rows count as
 * turn failures; unrelated sidecar `session.error` pushes (`sys-*`) do not.
 */
function isRetryableSystemFailure(m: UiMessage): boolean {
    return (
        m.kind === "system" &&
        (m.id.startsWith(ASSISTANT_ERROR_ROW_PREFIX) || m.failureKind !== undefined)
    );
}

/**
 * Identify the trailing human turn if it ended in an assistant error, abort, or
 * turn-scoped system failure with no subsequent non-empty completed assistant
 * reply after the last failure signal.
 */
export function findRetryableTurn(messages: readonly UiMessage[]): RetryableTurnTarget | null {
    let userIndex = -1;
    for (let i = messages.length - 1; i >= 0; i--) {
        const msg = messages[i];
        if (msg?.kind === "user" && !msg.agentProvenance) {
            userIndex = i;
            break;
        }
    }
    if (userIndex < 0) return null;
    const userMessage = messages[userIndex];
    if (userMessage?.kind !== "user") return null;

    const hasResendableContent =
        userMessage.text.trim().length > 0 ||
        (userMessage.images?.length ?? 0) > 0 ||
        (userMessage.attachments?.length ?? 0) > 0 ||
        Boolean(
            userMessage.userSegments?.some(
                (s) => (s.type === "text" && s.text.trim().length > 0) || s.type === "quote",
            ),
        );
    if (!hasResendableContent) return null;

    const tail = messages.slice(userIndex + 1);
    let lastFailureIndex = -1;
    for (let i = tail.length - 1; i >= 0; i--) {
        const msg = tail[i];
        if (!msg) continue;
        if (
            isRetryableSystemFailure(msg) ||
            (msg.kind === "assistant" &&
                (msg.stopReason === "error" || msg.stopReason === "aborted"))
        ) {
            lastFailureIndex = i;
            break;
        }
    }
    if (lastFailureIndex < 0) return null;

    for (let i = lastFailureIndex + 1; i < tail.length; i++) {
        const msg = tail[i];
        if (
            msg?.kind === "assistant" &&
            !isEmptyAssistant(msg) &&
            msg.stopReason !== "error" &&
            msg.stopReason !== "aborted"
        ) {
            return null;
        }
    }

    for (let i = messages.length - 1; i >= userIndex; i--) {
        const msg = messages[i];
        if (!msg) continue;
        if (msg.kind === "tool") continue;
        if (msg.kind === "assistant" && isEmptyAssistant(msg)) continue;
        if (msg.kind === "system" && !isRetryableSystemFailure(msg)) continue;
        return { anchorMessageId: msg.id, userMessage };
    }
    return { anchorMessageId: userMessage.id, userMessage };
}

interface RunRetryMessageFlowDeps {
    readonly target: Extract<ConversationTarget, { kind: "session" }>;
    readonly userMessage: Extract<UiMessage, { kind: "user" }>;
    readonly captureNavigationGuard: () => () => boolean;
    readonly canSubmitNow: () => boolean;
    readonly stageAttachment: PrepareForkUserDraftDeps["stageAttachment"];
    readonly toPreviewUrl?: PrepareForkUserDraftDeps["toPreviewUrl"];
    readonly submitPrompt: (
        target: ConversationTarget,
        text: string,
        images: undefined,
        attachments: StagedAttachment[],
        steering: boolean,
        quotes: MessageQuoteInput[],
    ) => Promise<unknown>;
}

interface RunRetryMessageFlowResult {
    readonly submitted: boolean;
    readonly skippedAttachment: boolean;
    readonly abortedReason?: "navigated" | "busy" | "empty";
}

/**
 * Rebuild and re-submit a failed turn's human prompt with navigation and
 * runtime guards re-checked after async attachment staging so switching
 * sessions or starting a new run mid-staging never silently steers or leaks
 * the retry into the wrong state.
 */
export async function runRetryMessageFlow(
    deps: RunRetryMessageFlowDeps,
): Promise<RunRetryMessageFlowResult> {
    if (!deps.canSubmitNow()) {
        return { submitted: false, skippedAttachment: false, abortedReason: "busy" };
    }
    const isCurrent = deps.captureNavigationGuard();
    const { input, quotes, attachments, skippedAttachment } = await prepareForkUserDraft(
        deps.userMessage,
        deps.target,
        {
            stageAttachment: deps.stageAttachment,
            toPreviewUrl: deps.toPreviewUrl,
        },
    );
    if (!isCurrent()) {
        return { submitted: false, skippedAttachment: false, abortedReason: "navigated" };
    }
    if (!deps.canSubmitNow()) {
        return { submitted: false, skippedAttachment: false, abortedReason: "busy" };
    }
    const hasContent = input.trim().length > 0 || attachments.length > 0 || quotes.length > 0;
    if (!hasContent) {
        return { submitted: false, skippedAttachment, abortedReason: "empty" };
    }
    await deps.submitPrompt(deps.target, input, undefined, attachments, false, quotes);
    return { submitted: true, skippedAttachment };
}
