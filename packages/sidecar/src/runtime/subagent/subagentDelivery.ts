/**
 * Deliver background subagent result to parent session (background spawn already returned launch receipt to tool call, so parent conversation is only channel left).
 * In-memory only: no attached parent AttachedSession → returns unreachable, not lost — subagentPending recorded notice before delivery and clears only on success, so next attach retries.
 */

import { isBusyError } from "../harness/harnessErrors.ts";
import type { SessionRegistry } from "../session/sessionRegistry.ts";

/**
 * How the notice reached the parent.
 *
 *  - `replied`: the parent was idle. A fresh run answered the notice, and
 *    that run's assistant reply is what the user was told.
 *  - `queued`: the parent was mid-turn. The notice sits in its follow-up queue
 *    and the reply that follows is the ordinary output of the run in flight.
 *  - `unreachable`: the parent is not attached, so nothing was delivered.
 */
export type SubagentDeliveryOutcome = "replied" | "queued" | "unreachable";

/**
 * deliverSubagentResultDetailed — sends notificationText to parent, degrading to steer/followUp queue when parent mid-turn.
 * Returns 'unreachable' (not throw) for missing/dead parent AttachedSession (normal, caller must NOT clear pending notice as if delivered). Genuine harness faults (non-busy-lane errors) still throw to caller .catch.
 * onRunStart fires with operationId just before idle prompt so caller (Work layer holding reply from channel) can recognize run events before emitted.
 */
export async function deliverSubagentResultDetailed(
    sessionRegistry: SessionRegistry,
    parentSessionId: Parameters<SessionRegistry["getAttached"]>[0],
    notificationText: string,
    hooks?: {
        /** Tracked notices retry from pending when idle, never through a shared turn. */
        enqueueWhenBusy?: boolean;
        beforePrompt?: () => void;
        /** `ran` is false when the attempt was rejected before any run started. */
        afterPrompt?: (reply: string | undefined, ran: boolean) => void;
    },
): Promise<SubagentDeliveryOutcome> {
    const attached = sessionRegistry.getAttached(parentSessionId);
    if (!attached) return "unreachable";
    try {
        hooks?.beforePrompt?.();
        const reply = await attached.prompt(notificationText);
        hooks?.afterPrompt?.(replyText(reply), true);
        return "replied";
    } catch (e) {
        if (!isBusyError(e)) {
            hooks?.afterPrompt?.(undefined, true);
            throw e;
        }
        // Rejected at admission: no run started, so there is no reply to wait for.
        hooks?.afterPrompt?.(undefined, false);
    }
    if (hooks?.enqueueWhenBusy === false) return "unreachable";
    const queued = await attached.enqueue("followUp", notificationText);
    if (queued.mode !== "idle") return "queued";
    // The run ended between the busy rejection and the enqueue — the
    // followUp would sit unconsumed forever. Retry once, mirroring
    // `promptWithBusyFallback`'s same-shaped retry.
    hooks?.beforePrompt?.();
    try {
        const reply = await attached.prompt(notificationText);
        hooks?.afterPrompt?.(replyText(reply), true);
    } catch (e) {
        hooks?.afterPrompt?.(undefined, true);
        throw e;
    }
    return "replied";
}

/** The visible text of a prompt reply; a toolResult (askUser) carries none. */
function replyText(reply: unknown): string | undefined {
    const message = reply as { role?: string; content?: unknown } | undefined;
    if (message?.role !== "assistant" || !Array.isArray(message.content)) return undefined;
    const text = message.content
        .filter(
            (b): b is { type: "text"; text: string } =>
                typeof b === "object" &&
                b !== null &&
                (b as { type?: unknown }).type === "text" &&
                typeof (b as { text?: unknown }).text === "string",
        )
        .map((b) => b.text)
        .join("")
        .trim();
    return text === "" ? undefined : text;
}

/**
 * Boolean form kept for the callers that only need "did it land": a notice
 * counts as delivered when it was answered or safely queued.
 */
export async function deliverSubagentResult(
    sessionRegistry: SessionRegistry,
    parentSessionId: Parameters<SessionRegistry["getAttached"]>[0],
    notificationText: string,
): Promise<boolean> {
    return (
        (await deliverSubagentResultDetailed(
            sessionRegistry,
            parentSessionId,
            notificationText,
        )) !== "unreachable"
    );
}
