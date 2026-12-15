/**
 * session.* turn handlers — prompt, steer, submitAnswers, abort.
 *
 * These handlers interact with the harness turn loop and share the
 * auto-attach / compaction-wait pattern. All require ensureWorkspace.
 */

import { randomUUID } from "node:crypto";
import { mkdtemp, realpath, rmdir } from "node:fs/promises";
import { join, relative } from "node:path";
import type {
    AbortResult,
    CancelQueuedResult,
    FollowUpResult,
    PromptResult,
    SteerResult,
} from "@taco-ai/protocol";
import { asSessionId, asWorkspaceId, ErrorCodes } from "@taco-ai/protocol";
import {
    artifactOrigin,
    revokeArtifactExecution,
    withArtifactExecution,
} from "../../artifacts/artifactOrigin.ts";
import { composeForSession } from "../../attachments/composePrompt.ts";
import { createLogger } from "../../lib/logger.ts";
import { exitPlanMode } from "../../plan/planMode.ts";
import { isBusyError } from "../../runtime/harness/harnessErrors.ts";
import {
    quotesFromAgentMessages,
    textsFromAgentMessages,
} from "../../runtime/harness/messageText.ts";
import { managedOperationId } from "../../runtime/harness/operationExecution.ts";
import { AnswerReceiptConflict, withAnswerReceipt } from "../../runtime/session/answerReceipt.ts";
import type { AttachOptions } from "../../runtime/workspace.ts";
import { promptTitle } from "../../tags/policy/visibility.ts";
import {
    formatAskUserContextBody,
    resolveAskUserQuestions,
    wrapAskUserContext,
} from "../../tools/askUserInjectionText.ts";
import {
    PLAN_APPROVAL_LABEL,
    PLAN_APPROVAL_QUESTION,
    PLAN_CANCEL_LABEL,
} from "../../tools/planExit.ts";
import { withWorktreeTurn } from "../../worktree/worktreeContext.ts";
import { type MethodCtx, RpcHandlerError, registerMethod } from "../methodRegistry.ts";
import { ensureAttached, requireAttached } from "./attachGuard.ts";

const log = createLogger("session:turn");

/**
 * How long a turn-starting RPC waits for an in-flight compaction to finish.
 * Sized above CompactionController's own 30s budget so the common case is
 * "wait, then proceed" rather than "reject" — a compaction that outlives this
 * is stuck, not slow.
 */
const COMPACTION_WAIT_MS = 35_000;

/** True when the user chose to exit plan mode (Approve or Cancel) on a `planExit` card. */
function shouldExitPlanMode(answers: Record<string, string | string[]>): boolean {
    const answer = answers[PLAN_APPROVAL_QUESTION];
    const label = Array.isArray(answer) ? answer[0] : answer;
    return label === PLAN_APPROVAL_LABEL || label === PLAN_CANCEL_LABEL;
}

/**
 * Wait out an in-flight compaction before starting a turn, and refuse the turn
 * if it never finishes.
 *
 * Proceeding regardless (the previous behaviour) means calling `harness.prompt()`
 * while the harness is in its `compaction` phase, which throws
 * `HarnessFault("busy")` — an error the client cannot act on. Returning
 * `session_busy` instead gives callers a retryable, documented code.
 *
 * The desktop freezes its composer for the duration of a compaction, so callers
 * that reach the reject path are mostly non-desktop (IM, TUI); telling them to
 * retry beats dropping the message.
 */
async function requireCompactionSettled(
    server: MethodCtx<{ workspace: string; sessionId: string }>["server"],
    workspace: string,
    sessionId: string,
): Promise<void> {
    const settled = await server.awaitCompactionEnd(
        asWorkspaceId(workspace),
        asSessionId(sessionId),
        COMPACTION_WAIT_MS,
    );
    if (!settled) {
        throw new RpcHandlerError(
            ErrorCodes.SessionBusy,
            "compaction is still in progress for this session; retry shortly",
        );
    }
}

/**
 * Translate pi's internal busy signal into the wire-stable `session_busy`.
 *
 * `normalizeError` only preserves the code of an `RpcHandlerError`; anything
 * else is flattened to `internal` with a redacted message, which would hide a
 * transient, retryable condition behind a generic server error.
 *
 * Detection lives in `isBusyError` because pi 0.85's `LaneBusy` is a tagged
 * error, not a `HarnessFault` subclass — an `instanceof HarnessFault` test
 * returns false for it and would silently stop classifying busy.
 */
function rethrowBusyAsSessionBusy(e: unknown): never {
    if (isBusyError(e)) {
        throw new RpcHandlerError(
            ErrorCodes.SessionBusy,
            "a turn is already active for this session; retry shortly",
        );
    }
    throw e;
}

export function registerSessionTurnHandlers(): void {
    registerMethod(
        "sessionPrompt",
        true,
        async ({ workspace, server, params, connectionId }) => {
            // A `model` param applies to a not-yet-attached session (the first
            // turn of a brand-new session). An already-attached session ignores
            // it — switch those with session.setModel. Resolves through the
            // catalog so an unknown provider/model id is caught here, not later
            // inside the harness.
            const attachOpts: AttachOptions = {};
            if (params.model) {
                const model = workspace.models.getModel(params.model.provider, params.model.id);
                if (model) attachOpts.model = model;
            }
            const attached = await ensureAttached(
                workspace,
                params.sessionId,
                attachOpts,
                connectionId,
            );
            await requireCompactionSettled(server, params.workspace, params.sessionId);
            // Placeholder title from the latest message, truncated. No-ops once
            // something better exists — a user rename (session.rename) or an
            // LLM summary (TitleSummarizer, run_end-triggered) — otherwise every
            // follow-up message would clobber a name the user chose, or a real
            // summary, with a raw truncation of whatever was just typed.
            const turn = await composeForSession(
                workspace,
                attached,
                params.sessionId,
                params.text,
                params.images,
                params.attachments,
                params.quotes,
            );
            const title = promptTitle(params.text);
            if (title) {
                try {
                    await workspace.setPlaceholderTitle(params.sessionId, title);
                } catch (e) {
                    log.error("setPlaceholderTitle failed:", e);
                }
            }
            const assistantMessage = await withWorktreeTurn(
                {
                    sourceSessionId: params.sessionId,
                    text: params.text,
                    images: params.images,
                    attachments: turn.attachments,
                    ...(params.quotes?.length ? { quotes: params.quotes } : {}),
                },
                async () => {
                    const prompt = () =>
                        attached
                            .prompt(turn.text, turn.images, params.uiLocale)
                            .catch(rethrowBusyAsSessionBusy);
                    const origin = artifactOrigin(params.workspace, params.sessionId);
                    if (!origin || !server.canQueueArtifactDelivery?.(origin.target.channelId))
                        return prompt();
                    const output = await (async () => {
                        const policy = (await server.imPolicy?.get(origin.target))?.resolved;
                        if (
                            policy?.executionDir.mode !== "per-chat" ||
                            policy.tools.fsTools !== "allow"
                        )
                            return;
                        const cwd = await realpath(workspace.executionCwd);
                        const root = await mkdtemp(join(cwd, "artifact-output-"));
                        return { cwd, root };
                    })().catch(() => {
                        log.warn("could not prepare private artifact output directory");
                        return undefined;
                    });
                    if (!output) return prompt();
                    const { cwd, root } = output;
                    const managed = managedOperationId(params.sessionId);
                    const operationId = managed ?? randomUUID();
                    try {
                        return await withArtifactExecution(
                            { ...origin, operationId, root, relativeRoot: relative(cwd, root) },
                            async () => {
                                const hasQueuedInput = await attached
                                    .watchSnapshot()
                                    .then((watch) => {
                                        try {
                                            return watch.snapshot.queues.length > 0;
                                        } finally {
                                            watch.unsubscribe();
                                        }
                                    })
                                    .catch(() => true);
                                if (hasQueuedInput) {
                                    revokeArtifactExecution(params.workspace, params.sessionId);
                                    return prompt();
                                }
                                return attached
                                    .prompt(
                                        turn.text,
                                        turn.images,
                                        params.uiLocale,
                                        undefined,
                                        managed ? undefined : { operationId },
                                    )
                                    .catch(rethrowBusyAsSessionBusy);
                            },
                        );
                    } finally {
                        // Only remove empty turn directories. Published items age independently; drafts stay local.
                        await rmdir(root).catch(() => undefined);
                    }
                },
            );
            workspace.invalidateListCache();
            const result: PromptResult = { assistantMessage };
            return result;
        },
        { command: true, turnStart: true },
    );

    registerMethod(
        "sessionSteer",
        true,
        async ({ workspace, server, params }) => {
            await workspace.assertExecutionAvailable();
            const attached = requireAttached(workspace, params.sessionId);
            // Same compaction contract as prompt: bounded wait, then a
            // retryable session_busy — never a silent enqueue that sits
            // unconsumed behind a compaction.
            await requireCompactionSettled(server, params.workspace, params.sessionId);
            await attached.prepareQueuedMessage();
            const turn = await composeForSession(
                workspace,
                attached,
                params.sessionId,
                params.text,
                params.images,
                params.attachments,
                params.quotes,
            );
            const result: SteerResult = await attached.enqueue(
                "steer",
                turn.text,
                turn.images,
                params.uiLocale,
            );
            return result;
        },
        { command: true },
    );

    registerMethod(
        "sessionFollowUp",
        true,
        async ({ workspace, server, params }) => {
            await workspace.assertExecutionAvailable();
            const attached = requireAttached(workspace, params.sessionId);
            await requireCompactionSettled(server, params.workspace, params.sessionId);
            await attached.prepareQueuedMessage();
            const turn = await composeForSession(
                workspace,
                attached,
                params.sessionId,
                params.text,
                params.images,
                params.attachments,
                params.quotes,
            );
            const result: FollowUpResult = await attached.enqueue(
                "followUp",
                turn.text,
                turn.images,
                params.uiLocale,
            );
            return result;
        },
        { command: true },
    );

    registerMethod(
        "sessionCancelQueued",
        true,
        // No compaction wait: cancelling is a pure inbox delete that a
        // compaction never contends for, unlike the enqueue paths above.
        async ({ workspace, params }) => {
            const attached = requireAttached(workspace, params.sessionId);
            const kind = await attached.cancelQueued(params.entryId);
            const result: CancelQueuedResult = { kind };
            return result;
        },
        { command: true },
    );

    registerMethod(
        "sessionSubmitAnswers",
        true,
        async ({ workspace, server, params, connectionId }) => {
            const attached = await ensureAttached(
                workspace,
                params.sessionId,
                undefined,
                connectionId,
            );
            await requireCompactionSettled(server, params.workspace, params.sessionId);

            const toolName = params.toolName ?? "askUser";
            await withAnswerReceipt(
                attached.session,
                { toolName, toolCallId: params.toolCallId, answers: params.answers },
                async (answers) => {
                    const questions = await resolveAskUserQuestions(
                        attached,
                        params.toolCallId,
                        toolName,
                    );
                    if (questions === null) {
                        throw new RpcHandlerError(
                            ErrorCodes.InvalidState,
                            `no waiting ${toolName} tool result for toolCallId=${params.toolCallId}`,
                        );
                    }
                    return {
                        text: wrapAskUserContext(
                            formatAskUserContextBody(toolName, questions, answers),
                        ),
                        ...(toolName === "planExit" &&
                        shouldExitPlanMode(answers) &&
                        attached.planState.currentSlug !== null
                            ? { approvedPlanSlug: attached.planState.currentSlug }
                            : {}),
                    };
                },
                async (receipt, bind) => {
                    const run = () =>
                        attached.prompt(receipt.text, undefined, undefined, undefined, {
                            operationId: receipt.operationId,
                            // Receipt persistence, Work validation and lane admission must
                            // succeed before an approval can lift plan-mode restrictions.
                            onAccepted: () => {
                                if (
                                    receipt.approvedPlanSlug !== undefined &&
                                    receipt.approvedPlanSlug === attached.planState.currentSlug
                                ) {
                                    exitPlanMode(attached.planState);
                                    workspace.publishCurrentPlanSnapshot(params.sessionId);
                                }
                            },
                        });
                    await (server.work
                        ? server.work.answerWaiting(
                              { workspace: workspace.workspaceKey, sessionId: params.sessionId },
                              params.toolCallId,
                              run,
                              {
                                  operationId: receipt.operationId,
                                  attempt: receipt.work,
                                  bind,
                                  readPartial: () => attached.getOperationText(receipt.operationId),
                              },
                          )
                        : run());
                },
            ).catch((error: unknown) => {
                if (
                    error instanceof AnswerReceiptConflict ||
                    (error instanceof Error &&
                        "code" in error &&
                        error.code === ErrorCodes.InvalidState)
                ) {
                    throw new RpcHandlerError(ErrorCodes.InvalidState, error.message);
                }
                rethrowBusyAsSessionBusy(error);
            });
            workspace.invalidateListCache();
            return null;
        },
        { command: true, turnStart: true },
    );

    registerMethod(
        "sessionInterruptAndSendQueued",
        true,
        async ({ workspace, params }) => {
            await workspace.assertExecutionAvailable();
            const attached = requireAttached(workspace, params.sessionId);
            return {
                started: await attached
                    .interruptAndSendQueued(params.entryIds)
                    .catch(rethrowBusyAsSessionBusy),
            };
        },
        // This replaces an in-flight turn, so it must bypass the turn-start gate.
        { command: true },
    );

    registerMethod(
        "sessionAbort",
        true,
        async ({ workspace, params }) => {
            const attached = workspace.getAttached(params.sessionId);
            if (!attached) return { status: "not_running" } satisfies AbortResult;
            const cleared = await attached.abort();
            // Hand the drained steering texts back so clients can restore them
            // into the composer — an interrupted steer is user input, not garbage.
            const discardedQuotes = quotesFromAgentMessages([
                ...cleared.clearedSteer,
                ...cleared.clearedFollowUp,
            ]);
            const result: AbortResult = {
                status: "aborted",
                discardedSteer: textsFromAgentMessages(cleared.clearedSteer),
                discardedFollowUp: textsFromAgentMessages(cleared.clearedFollowUp),
                ...(discardedQuotes.length > 0 ? { discardedQuotes } : {}),
            };
            return result;
        },
        { command: true },
    );

    registerMethod(
        "sessionExitPlan",
        true,
        async ({ workspace, params, connectionId }) => {
            const attached = await ensureAttached(
                workspace,
                params.sessionId,
                undefined,
                connectionId,
            );
            if (attached.planState.active) {
                exitPlanMode(attached.planState);
                workspace.publishCurrentPlanSnapshot(params.sessionId);
            }
            return null;
        },
        { command: true },
    );
}
