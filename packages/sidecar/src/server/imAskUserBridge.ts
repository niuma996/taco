/**
 * Routes inbound IM text that answers a pending askUser into session.submitAnswers
 * (resuming the waiting Work via answerWaiting) instead of superseding it with a
 * fresh prompt. Falls back to normal inbound enqueue whenever text is not a safe answer.
 */

import {
    asSessionId,
    asToolCallId,
    asWorkspaceId,
    parseBotCwd,
    type SessionTarget,
    type WorkspaceId,
} from "@taco-ai/protocol";
import { withArtifactOrigin } from "../artifacts/artifactOrigin.ts";
import { withBotTurnGovernance } from "../bots/botTurnContext.ts";
import { createLogger } from "../lib/logger.ts";
import type { WorkspaceRuntime } from "../runtime/workspace.ts";
import { resolveLatestWaitingAskUser } from "../tools/askUserInjectionText.ts";
import { mapImTextToAnswers } from "../tools/askUserTextAnswer.ts";
import type { QueueInboundWork } from "../work/workService.ts";
import { ensureAttached } from "./handlers/attachGuard.ts";
import type { SubmitSessionAnswersInput } from "./handlers/sessionTurn.ts";

const log = createLogger("im:askUser");

export interface ImAskUserBridgeDeps {
    ensureWorkspace(cwd: WorkspaceId): Promise<WorkspaceRuntime>;
    /** Direct WorkService.enqueueInbound (never this bridge) for non-answer turns. */
    enqueueInbound(req: QueueInboundWork): Promise<{ queueId: string }>;
    isInteractionInvalidated(target: SessionTarget, toolCallId: string): Promise<boolean>;
    submitAnswers(input: Omit<SubmitSessionAnswersInput, "server">): Promise<void>;
}

export class ImAskUserBridge {
    /** Serializes admission/acceptance per session; model turns run in background. */
    private readonly admissionTails = new Map<string, Promise<void>>();
    /** Distinguishes same-batch retries from new messages while an answer is running. */
    private readonly activeAnswers = new Map<string, { batchId: string; toolCallId: string }>();

    constructor(private readonly deps: ImAskUserBridgeDeps) {}

    enqueueInbound(req: QueueInboundWork): Promise<{ queueId: string; sessionId: string }> {
        const key = this.key(req);
        const prev = this.admissionTails.get(key) ?? Promise.resolve();
        const next = prev.then(() => this.admit(req));
        const tail = next.then(
            () => undefined,
            () => undefined,
        );
        this.admissionTails.set(key, tail);
        void tail.then(() => {
            if (this.admissionTails.get(key) === tail) this.admissionTails.delete(key);
        });
        return next;
    }

    private key(req: QueueInboundWork): string {
        return `${req.workspace}\u0000${req.sessionId}`;
    }

    private async admit(req: QueueInboundWork): Promise<{ queueId: string; sessionId: string }> {
        const rawText = (req.rawText ?? req.text).trim();
        if (!rawText || (req.media && req.media.length > 0)) {
            return this.enqueueFallback(req);
        }

        let runtime: WorkspaceRuntime | undefined;
        let toolCallId: string | undefined;
        let mapped: ReturnType<typeof mapImTextToAnswers> | undefined;
        try {
            runtime = await this.deps.ensureWorkspace(asWorkspaceId(req.workspace));
            const attached = await ensureAttached(runtime, asSessionId(req.sessionId));
            const pending = await resolveLatestWaitingAskUser(attached);
            if (pending) {
                const target: SessionTarget = {
                    workspace: asWorkspaceId(req.workspace),
                    sessionId: asSessionId(req.sessionId),
                };
                if (!(await this.deps.isInteractionInvalidated(target, pending.toolCallId))) {
                    toolCallId = pending.toolCallId;
                    mapped = mapImTextToAnswers(pending.questions, rawText);
                }
            }
        } catch (error) {
            log.warn("askUser answer lookup failed; using normal inbound enqueue", {
                error: String(error),
            });
        }
        if (!runtime || !toolCallId || !mapped) return this.enqueueFallback(req);

        const key = this.key(req);
        const active = this.activeAnswers.get(key);
        if (active?.toolCallId === toolCallId) {
            if (active.batchId !== req.batchId) return this.enqueueFallback(req);
            return { queueId: `im-answer:${req.batchId}`, sessionId: req.sessionId };
        }

        let markReady!: () => void;
        let failReady!: (err: unknown) => void;
        const ready = new Promise<void>((resolve, reject) => {
            markReady = resolve;
            failReady = reject;
        });
        void ready.catch(() => undefined);

        const submission = this.runSubmission(req, {
            workspace: runtime,
            sessionId: asSessionId(req.sessionId),
            toolCallId: asToolCallId(toolCallId),
            answers: mapped.answers,
            toolName: "askUser",
            freeText: mapped.freeText,
            onAccepted: markReady,
        });
        const current = { batchId: req.batchId, toolCallId };
        this.activeAnswers.set(key, current);
        const clearActive = () => {
            if (this.activeAnswers.get(key) === current) this.activeAnswers.delete(key);
        };
        void submission.then(
            () => {
                clearActive();
                markReady();
            },
            (err) => {
                clearActive();
                failReady(err);
            },
        );

        try {
            await ready;
        } catch {
            await submission.catch(() => undefined);
            return this.enqueueFallback(req);
        }

        void submission.catch((err: unknown) => this.onBackgroundError(req, err));
        return { queueId: `im-answer:${req.batchId}`, sessionId: req.sessionId };
    }

    private async enqueueFallback(
        req: QueueInboundWork,
    ): Promise<{ queueId: string; sessionId: string }> {
        const queued = await this.deps.enqueueInbound(req);
        return { queueId: queued.queueId, sessionId: req.sessionId };
    }

    private runSubmission(
        req: QueueInboundWork,
        input: Omit<SubmitSessionAnswersInput, "server">,
    ): Promise<void> {
        const run = () =>
            this.deps.submitAnswers({
                ...input,
                sessionId: asSessionId(req.sessionId),
            });
        const target = req.deliveryTarget;
        const bindingId = target?.bindingId;
        const runWithArtifacts =
            target && bindingId
                ? () =>
                      withArtifactOrigin(
                          {
                              workspace: req.workspace,
                              sessionId: req.sessionId,
                              target: { ...target, bindingId },
                          },
                          run,
                      )
                : run;
        const botScope = parseBotCwd(req.workspace);
        return botScope
            ? withBotTurnGovernance(
                  {
                      origin: "im-bridge",
                      botId: botScope.botId,
                      workTracked: true,
                  },
                  runWithArtifacts,
              )
            : runWithArtifacts();
    }

    private onBackgroundError(req: QueueInboundWork, error: unknown): void {
        // Admission failures reject `ready` above and fall back before the inbox is
        // acknowledged. Only failures after operation acceptance reach this path.
        log.warn("IM askUser answer turn failed", {
            workspace: req.workspace,
            sessionId: req.sessionId,
            error: String(error),
        });
    }
}
