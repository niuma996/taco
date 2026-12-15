/**
 * Denial guidance for a refused approval.
 *
 * Shared by every tool that goes through the permission broker, so the wording
 * is identical everywhere: a model that learns "a denial is final" from one
 * tool should not have to relearn it from another.
 *
 * The text widens "do not retry" to "do not attempt the same outcome by
 * another route" — a denial is about the intent, not the exact form. The
 * reason decides what happens next: whether re-asking is reasonable
 * (`timeout`), who to ask, or that nobody was asked at all.
 */

import type { CommandPermissionDenialReason } from "@taco-ai/protocol";
import { createLogger } from "../lib/logger.ts";

const log = createLogger("permissions");

/** What was refused, and how the model might reach the same outcome. */
export interface DenialSubject {
    /** The action, in the model's terms: "this command", "the configuration change". */
    readonly action: string;
    /**
     * The routes to the same outcome that the model is told are equally
     * denied: "a different command, a pipeline, or another tool that has
     * the same effect". Naming them is what stops a model from picking
     * one.
     */
    readonly alternativeRoutes: string;
}

/**
 * The guidance text for a refused approval.
 *
 * `reason` is the broker's `CommandPermissionDenialReason`; `undefined`
 * means the request never reached the UI.
 */
export function denialGuidance(
    reason: CommandPermissionDenialReason | undefined,
    subject: DenialSubject,
): string {
    const { action, alternativeRoutes } = subject;
    if (reason === "no_approver") {
        return (
            "[denied] This needs approval in the desktop app, and no desktop app is " +
            "connected right now. Do not retry it or work around it. Tell the user it needs " +
            "approval in the desktop app, then continue without it or stop."
        );
    }
    if (reason === "im_channel") {
        return (
            `[denied] ${action} needs approval, and approvals are not available in this chat ` +
            "channel, so it was refused automatically and did not run. Do not retry it, and do " +
            `not attempt the same outcome by another route — ${alternativeRoutes} — is still the ` +
            "refused action. Stop, tell the user what you were trying to do and that it needs " +
            "approval, and ask how they want to proceed. A reply in this chat is the only way to " +
            "ask; the user can run it from the desktop app or adjust the channel's " +
            "permission settings."
        );
    }
    if (reason === "unattended_bot") {
        return (
            `[denied] ${action} requires interactive approval, which is not permitted under this ` +
            "bot's current unattended policy. Do not retry it, and do not attempt the same outcome " +
            `by another route — ${alternativeRoutes}. Report what you wanted to run to the user so ` +
            "they can run it in an interactive desktop chat or adjust the bot's unattended policy."
        );
    }
    if (reason === "timeout") {
        return (
            "[denied] The permission request timed out before the user responded. Do not retry " +
            `automatically; if you still need ${action}, call \`askUser\` to ask the user — or, ` +
            "if you have no `askUser` tool (you are a subagent), report it in your final reply. " +
            "Otherwise wait for a new instruction."
        );
    }
    if (reason === "aborted") {
        return (
            "[cancelled] The action was not performed because the current turn was cancelled " +
            "while waiting for permission. Do not retry automatically."
        );
    }
    if (reason === undefined) {
        // Blocked by policy, not by a person. Nobody was asked, so there is
        // no user in front of the model to ask.
        return (
            `[denied] ${action} was blocked by the workspace's permission policy, not by the ` +
            "user. Do not retry it, and do not attempt the same outcome by another route — " +
            `${alternativeRoutes} — is still blocked. Explain why it was blocked and stop; if it ` +
            "should be allowed, ask the user to change the policy."
        );
    }
    if (reason !== "user_denied") {
        // The broker emitted a reason this build does not know about. Fall
        // through to the "user denied" text, but flag it so it is visible in
        // the logs rather than silently reading as a refusal.
        log.warn("unrecognised permission denial reason", { reason: String(reason) });
    }
    return (
        `[denied] The user denied ${action}. Do not retry it, and do not attempt the same outcome ` +
        `by another route — ${alternativeRoutes} — is still the denied action. The denial is ` +
        "about the intent, not the exact form of the request. If you still need that outcome, " +
        "stop and call `askUser` to ask how the user wants to proceed — or, if you have no " +
        "`askUser` tool (you are a subagent), report the denial in your final reply; otherwise " +
        "wait for a new instruction."
    );
}
