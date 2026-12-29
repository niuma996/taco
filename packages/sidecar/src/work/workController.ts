/**
 * WorkController — sole writer of Work records: start (dedup by source event), settle (result + delivery intent in one snapshot so crash never leaves finished Work without notify record), and notice reply run (parent reply captured and frozen as message to send).
 * Never drives operations (startup reconciler only reads stored result — resume/drive here would race attach recovery).
 */

import { chunkText } from "@taco-ai/builtin-channels/reply";
import type { SessionTarget, SupportedLocale } from "@taco-ai/protocol";
import { createLogger } from "../lib/logger.ts";
import { uuidv7 } from "../runtime/pi/values.ts";
import { formatAskUserImMessage } from "../tools/askUserTextAnswer.ts";
import { PARENT_REPLY_GRACE_MS, type WorkDeliverer } from "./workDelivery.ts";
import type { WorkOperationRef, WorkOperationRuntime } from "./workOperationTypes.ts";
import {
    completenessFor,
    expireWaiting,
    interrupt,
    resumeAttempt as resumeWorkAttempt,
    type SettleOutcome,
    settle,
    waitForInput as waitWorkForInput,
    withWaitingDeadline,
} from "./workState.ts";
import { type WorkStore, workIdForSource } from "./workStore.ts";
import {
    type DeliveryTarget,
    isTerminal,
    WORK_SCHEMA_VERSION,
    type WorkDelivery,
    type WorkRecord,
    type WorkResultRef,
} from "./workTypes.ts";

const log = createLogger("sidecar.work.controller");

/** Chars of the answer kept on the record for list views. */
const SUMMARY_CHARS = 280;

/** Where the template notice cuts the answer; the full text stays on disk. */
const TEMPLATE_EXCERPT_CHARS = 600;

/** Records older than this are removed at startup, unless a delivery is open. */
export const WORK_RETENTION_MS = 30 * 24 * 60 * 60_000;

/** Beyond this many finished subagent Works the oldest are removed, unless a delivery is open. */
export const WORK_RETENTION_COUNT = 500;

/**
 * Finished Works kept per scheduled job, matching the job's own history ring.
 * Counted per job and apart from subagents: a job that fires every minute
 * would otherwise push every subagent result out of a shared budget in a day.
 */
export const SCHEDULED_WORK_RETENTION_PER_JOB = 20;
export { WAITING_WORK_STALE_MS } from "./workState.ts";

export interface StartWorkArgs {
    readonly sourceEventId: string;
    readonly workspace?: string;
    /** Where an interruption notice would go if the driver dies. */
    readonly deliverTo?: DeliveryTarget;
    readonly maxMessageLength?: number;
    readonly parentSessionId: string;
    readonly childSessionId: string;
    readonly agentType: string;
    readonly title: string;
}

export interface StartScheduledWorkArgs {
    readonly sourceEventId: string;
    readonly jobId: string;
    readonly title: string;
    readonly workspace: string;
    /** The session the fire's turn runs in. */
    readonly sessionId: string;
    readonly queueId?: string;
    readonly operation?: WorkOperationRef;
}

export interface StartInboundWorkArgs {
    readonly sourceEventId: string;
    readonly title: string;
    readonly workspace: string;
    readonly sessionId: string;
    readonly sourceMemberIds: readonly string[];
    readonly deliverTo: DeliveryTarget;
    readonly maxMessageLength?: number;
    readonly queueId: string;
    readonly operation: WorkOperationRef;
}

export interface StartDelegationWorkArgs {
    readonly sourceEventId: string;
    readonly title: string;
    readonly workspace: string;
    readonly sessionId: string;
    readonly sourceBotId?: string;
    readonly sourceSessionId?: string;
    readonly worktreeBranch?: string;
}

export interface SettleWorkArgs {
    readonly workId: string;
    readonly attemptId?: string;
    readonly outcome: SettleOutcome;
    readonly resultText: string;
    readonly partial?: boolean;
    /** Where the answer was also written for the parent model to read. */
    readonly path?: string;
    readonly reason?: string;
    /** Set when the user who started this should be told, over IM. */
    readonly deliverTo?: DeliveryTarget;
    /** Per-channel message cap, used to split the template notice. */
    readonly maxMessageLength?: number;
    /**
     * False when the result is already reaching the user another way (a resumed
     * run reports through the conversation), so no notice should be queued.
     */
    readonly deliver?: boolean;
    /** True when the parent model will be woken and expected to write the notice. */
    readonly parentWillReply: boolean;
    /** A direct continuation returns through its caller instead of a background notice. */
    readonly parentNoticeHandled?: boolean;
}

export interface WorkControllerOptions {
    readonly store: WorkStore;
    readonly deliverer: WorkDeliverer;
    readonly instanceId: string;
    readonly now?: () => number;
    readonly onChange?: (workId: string) => void;
    readonly getUiLocale?: () => SupportedLocale | undefined;
    readonly readWaitingPreamble?: WorkOperationRuntime["readWaitingPreamble"];
}

export class WorkController {
    private readonly store: WorkStore;
    private readonly deliverer: WorkDeliverer;
    private readonly instanceId: string;
    private readonly now: () => number;
    private readonly onChange: (workId: string) => void;
    private readonly getUiLocale?: () => SupportedLocale | undefined;
    private readonly readWaitingPreamble?: WorkOperationRuntime["readWaitingPreamble"];

    /**
     * Notice runs in flight, by Work. Keyed per Work rather than per session so
     * that two children settling back to back each own their hold: one run
     * ending cannot lift the other's, and the deliverer can ask about one Work.
     */
    private readonly holds = new Map<
        string,
        { sessionId: string; workspace?: string; count: number }
    >();

    constructor(options: WorkControllerOptions) {
        this.store = options.store;
        this.deliverer = options.deliverer;
        this.instanceId = options.instanceId;
        this.now = options.now ?? (() => Date.now());
        this.onChange = options.onChange ?? (() => undefined);
        this.getUiLocale = options.getUiLocale;
        this.readWaitingPreamble = options.readWaitingPreamble;
    }

    private async createWorkRecord(params: {
        readonly kind: WorkRecord["kind"];
        readonly title: string;
        readonly sourceEventId: string;
        readonly workspace?: string;
        readonly parentSessionId: string;
        readonly attemptExtras?: Pick<WorkRecord["attempt"], "queueId" | "operation">;
        readonly fields?: Partial<
            Pick<
                WorkRecord,
                | "jobId"
                | "sourceMemberIds"
                | "deliveryTarget"
                | "maxMessageLength"
                | "sourceBotId"
                | "sourceSessionId"
                | "worktreeBranch"
                | "childSessionId"
                | "agentType"
            >
        >;
    }): Promise<{ record: WorkRecord; created: boolean }> {
        const now = this.now();
        const workId = workIdForSource(params.sourceEventId, params.workspace);
        const record: WorkRecord = {
            schemaVersion: WORK_SCHEMA_VERSION,
            workId,
            revision: 0,
            kind: params.kind,
            title: params.title,
            sourceEventId: params.sourceEventId,
            ...(params.workspace !== undefined ? { workspace: params.workspace } : {}),
            parentSessionId: params.parentSessionId,
            ...params.fields,
            status: "running",
            ownerInstanceId: this.instanceId,
            createdAt: now,
            updatedAt: now,
            attempt: {
                attemptId: uuidv7(),
                startedAt: now,
                ...params.attemptExtras,
            },
        };
        const result = await this.store.createIfAbsent(record);
        if (result.created) this.onChange(workId);
        return result;
    }

    /**
     * Begin tracking one fire of a scheduled job. Carries no delivery target:
     * the turn's own reply reaches an IM peer through the session's channel,
     * so a notice from here would say it twice.
     */
    async startScheduled(args: StartScheduledWorkArgs): Promise<WorkRecord> {
        const { record: stored, created } = await this.createWorkRecord({
            kind: "scheduled",
            title: args.title,
            sourceEventId: args.sourceEventId,
            workspace: args.workspace,
            parentSessionId: args.sessionId,
            fields: { jobId: args.jobId },
            attemptExtras: {
                ...(args.queueId ? { queueId: args.queueId } : {}),
                ...(args.operation ? { operation: args.operation } : {}),
            },
        });
        if (created && stored.jobId !== undefined) {
            // Pruned on start rather than only at boot: a frequent job would
            // otherwise grow without bound between restarts.
            await this.pruneJob(stored.jobId).catch((e: unknown) => {
                log.warn("scheduled work prune failed", {
                    workId: stored.workId,
                    error: String(e),
                });
            });
        }
        return stored;
    }

    /** One frozen IM batch owns one Work and one frozen delivery binding. */
    async startInbound(args: StartInboundWorkArgs): Promise<WorkRecord> {
        const { record: stored } = await this.createWorkRecord({
            kind: "inbound",
            title: args.title,
            sourceEventId: args.sourceEventId,
            workspace: args.workspace,
            parentSessionId: args.sessionId,
            fields: {
                sourceMemberIds: args.sourceMemberIds,
                deliveryTarget: args.deliverTo,
                ...(args.maxMessageLength !== undefined
                    ? { maxMessageLength: args.maxMessageLength }
                    : {}),
            },
            attemptExtras: {
                queueId: args.queueId,
                operation: args.operation,
            },
        });
        return stored;
    }

    /** Begin tracking a bot-to-local-workspace delegated task. */
    async startDelegation(args: StartDelegationWorkArgs): Promise<WorkRecord> {
        const { record: stored } = await this.createWorkRecord({
            kind: "delegation",
            title: args.title,
            sourceEventId: args.sourceEventId,
            workspace: args.workspace,
            parentSessionId: args.sessionId,
            fields: {
                ...(args.sourceBotId !== undefined ? { sourceBotId: args.sourceBotId } : {}),
                ...(args.sourceSessionId !== undefined
                    ? { sourceSessionId: args.sourceSessionId }
                    : {}),
                ...(args.worktreeBranch !== undefined
                    ? { worktreeBranch: args.worktreeBranch }
                    : {}),
            },
        });
        return stored;
    }

    /**
     * Begin tracking a background launch. A repeat of the same source event
     * returns the existing Work instead of creating a second one.
     */
    async start(args: StartWorkArgs): Promise<WorkRecord> {
        const { record: stored } = await this.createWorkRecord({
            kind: "subagent",
            title: args.title,
            sourceEventId: args.sourceEventId,
            workspace: args.workspace,
            parentSessionId: args.parentSessionId,
            fields: {
                ...(args.deliverTo
                    ? {
                          deliveryTarget: {
                              channelId: args.deliverTo.channelId,
                              peerId: args.deliverTo.peerId,
                              chatId: args.deliverTo.chatId,
                              ...(args.deliverTo.bindingId
                                  ? { bindingId: args.deliverTo.bindingId }
                                  : {}),
                          },
                      }
                    : {}),
                ...(args.maxMessageLength !== undefined
                    ? { maxMessageLength: args.maxMessageLength }
                    : {}),
                childSessionId: args.childSessionId,
                agentType: args.agentType,
            },
        });
        return stored;
    }

    /**
     * Commit the result and the delivery intent together, then wake the
     * deliverer. A Work that already ended is left as it was.
     */
    async settle(args: SettleWorkArgs): Promise<WorkRecord | undefined> {
        const now = this.now();
        const current = await this.store.get(args.workId);
        if (
            current?.status !== "running" ||
            (args.attemptId !== undefined && args.attemptId !== current.attempt.attemptId)
        )
            return current;

        const hasText = args.resultText.trim().length > 0;
        const completeness = completenessFor({
            outcome: args.outcome,
            partial: args.partial,
            hasText,
        });
        let result: WorkResultRef | undefined;
        if (hasText) {
            const stored = await this.store.writeResult({
                workId: args.workId,
                attemptId: current.attempt.attemptId,
                text: args.resultText,
                now,
            });
            result = {
                resultId: stored.resultId,
                checksum: stored.checksum,
                completeness,
                summary: summarize(args.resultText),
                ...(args.path ? { path: args.path } : {}),
            };
        } else {
            result = {
                resultId: "",
                checksum: "",
                completeness: "unavailable",
                summary: "",
                ...(args.path ? { path: args.path } : {}),
            };
        }

        const target =
            args.deliver === false ? undefined : (current.deliveryTarget ?? args.deliverTo);
        const maxMessageLength = args.maxMessageLength ?? current.maxMessageLength;
        const delivery = target
            ? buildDelivery({
                  route: target,
                  now,
                  parentWillReply: args.parentWillReply,
                  template: templateNotice({
                      agentType: current.agentType ?? "",
                      title: current.title,
                      outcome: args.outcome,
                      completeness,
                      excerpt: excerpt(args.resultText),
                      reason: args.reason,
                      path: args.path,
                  }),
                  directReply:
                      current.kind === "inbound" && args.outcome === "completed" && hasText
                          ? args.resultText
                          : undefined,
                  maxMessageLength,
              })
            : undefined;

        const res = await this.store.mutate(args.workId, (work) => {
            if (work.attempt.attemptId !== current.attempt.attemptId) return undefined;
            const next = settle(work, { outcome: args.outcome, result, reason: args.reason, now });
            if (!next) return undefined;
            const reported = args.parentNoticeHandled
                ? {
                      ...next,
                      parentNotice: {
                          attemptId: work.attempt.attemptId,
                          claimId: `resume:${work.attempt.attemptId}`,
                          ownerInstanceId: this.instanceId,
                          state: "completed" as const,
                          claimedAt: now,
                          completedAt: now,
                      },
                  }
                : next;
            return delivery ? { ...reported, delivery } : reported;
        });
        if (!res) return undefined;
        // A Work that already ended keeps its outcome, and this call must not
        // push or deliver on its behalf: the delivery computed above describes
        // an outcome the record did not take.
        if (!res.changed) return res.record;
        this.onChange(args.workId);
        if (delivery) void this.deliverer.deliver(args.workId);
        return res.record;
    }

    async waitForInput(
        workId: string,
        waiting: import("../runtime/session/waitingInteraction.ts").WaitingInteraction,
        attemptId?: string,
    ): Promise<WorkRecord | undefined> {
        let preamble: string | undefined;
        if (
            waiting.toolName === "askUser" &&
            waiting.questions &&
            waiting.questions.length > 0 &&
            this.readWaitingPreamble
        ) {
            const current = await this.store.get(workId);
            if (
                current?.deliveryTarget?.bindingId &&
                current.workspace &&
                (attemptId === undefined || current.attempt.attemptId === attemptId)
            ) {
                preamble = await this.readWaitingPreamble({
                    workspace: current.workspace,
                    sessionId: waiting.sessionId,
                    toolCallId: waiting.toolCallId,
                }).catch(() => undefined);
            }
        }
        const res = await this.store.mutate(workId, (current) => {
            if (attemptId !== undefined && current.attempt.attemptId !== attemptId)
                return undefined;
            const now = this.now();
            const next = waitWorkForInput(current, { ...waiting, now });
            if (next?.status !== "waiting") return next;
            // An askUser on an IM-bound turn otherwise parks silently: live assistant
            // text is held for inbound Works and toolResult content is never pushed.
            if (
                next.waiting?.toolName === "askUser" &&
                waiting.questions &&
                waiting.questions.length > 0 &&
                next.deliveryTarget?.bindingId
            ) {
                const text = formatAskUserImMessage(waiting.questions, {
                    fallbackLocale: this.getUiLocale?.(),
                    preamble,
                });
                const delivery = buildDelivery({
                    route: next.deliveryTarget,
                    now,
                    parentWillReply: false,
                    template: text,
                    directReply: text,
                    maxMessageLength: next.maxMessageLength,
                });
                return { ...next, delivery };
            }
            return next;
        });
        if (res?.changed) {
            this.onChange(workId);
            if (res.record.status === "waiting" && res.record.delivery?.status === "pending")
                void this.deliverer.deliver(workId);
        }
        return res?.record;
    }

    /** Resume only the specified waiting interaction, or an interrupted child. */
    async resumeAttempt(
        workId: string,
        toolCallId?: string,
        operation?: WorkOperationRef,
    ): Promise<WorkRecord | undefined> {
        let expired = false;
        const res = await this.store.mutate(workId, (current) => {
            if (
                toolCallId !== undefined &&
                (current.status !== "waiting" || current.waiting?.toolCallId !== toolCallId)
            )
                return undefined;
            const now = this.now();
            const stopped = expireWaiting(current, now);
            if (stopped) {
                expired = true;
                return withInterruptionNotice(stopped, now);
            }
            const next = resumeWorkAttempt(current, { attemptId: uuidv7(), now });
            if (!next) return undefined;
            return {
                ...next,
                ...(operation ? { attempt: { ...next.attempt, operation } } : {}),
                ownerInstanceId: this.instanceId,
                ...(current.delivery?.status === "pending"
                    ? {
                          delivery: {
                              ...current.delivery,
                              status: "cancelled" as const,
                              nextAttemptAt: undefined,
                          },
                      }
                    : {}),
            };
        });
        if (res?.changed) this.onChange(workId);
        if (expired) {
            if (res?.record.delivery) void this.deliverer.deliver(workId);
            return undefined;
        }
        return toolCallId !== undefined && !res?.changed ? undefined : res?.record;
    }

    async restoreWaiting(snapshot: WorkRecord, attemptId: string): Promise<void> {
        const res = await this.store.mutate(snapshot.workId, (current) => {
            if (
                current.status !== "running" ||
                current.attempt.attemptId !== attemptId ||
                current.attempt.cancelRequestedAt !== undefined
            )
                return undefined;
            const now = this.now();
            if (snapshot.status === "waiting" && snapshot.waiting) {
                const timed = withWaitingDeadline(snapshot);
                const restored: WorkRecord = {
                    ...current,
                    status: "waiting",
                    waiting: timed.waiting,
                    waitingSince: timed.waitingSince,
                    expiresAt: timed.expiresAt,
                    attempt: timed.attempt,
                    updatedAt: now,
                };
                const stopped = expireWaiting(restored, now);
                return stopped ? withInterruptionNotice(stopped, now) : restored;
            }
            // The attempt rolled back onto a snapshot that was not waiting: restore
            // that snapshot's own lifecycle rather than invent a wait with nothing
            // to resume.
            if (snapshot.status === "interrupted")
                return {
                    ...current,
                    status: "interrupted",
                    waiting: undefined,
                    waitingSince: undefined,
                    expiresAt: undefined,
                    endedAt: snapshot.endedAt,
                    reason: snapshot.reason,
                    delivery: snapshot.delivery,
                    attempt: snapshot.attempt,
                    updatedAt: now,
                };
            return { ...current, attempt: snapshot.attempt, updatedAt: now };
        });
        if (res?.changed) this.onChange(snapshot.workId);
        if (res?.changed && res.record.expiredInteraction && res.record.delivery)
            void this.deliverer.deliver(snapshot.workId);
    }

    /** A notice run for `workId` started: capture the session's text instead of sending it live. */
    holdReplies(workId: string, sessionId: string, workspace?: string): void {
        const hold = this.holds.get(workId);
        this.holds.set(workId, { sessionId, workspace, count: (hold?.count ?? 0) + 1 });
    }

    /** The notice run ended. Exactly once per `holdReplies`, including on failure. */
    releaseReplies(workId: string): void {
        const hold = this.holds.get(workId);
        if (!hold) return;
        if (hold.count > 1) this.holds.set(workId, { ...hold, count: hold.count - 1 });
        else this.holds.delete(workId);
    }

    /** Whether the channel should keep this session's assistant text to itself. */
    isHoldingReplies(sessionId: string, workspace?: string): boolean {
        for (const hold of this.holds.values())
            if (
                hold.sessionId === sessionId &&
                (workspace === undefined || hold.workspace === workspace)
            )
                return true;
        return false;
    }

    /** Whether a notice run is still writing this Work's message. */
    isCapturing(workId: string): boolean {
        return this.holds.has(workId);
    }

    /**
     * The parent model answered the notice. Freeze its reply as the message
     * and start delivering. A reply with no text falls back to the template.
     */
    async completeWithReply(workId: string, text: string, attemptId?: string): Promise<void> {
        const trimmed = text.trim();
        if (trimmed === "") return this.replyFailed(workId, attemptId);
        await this.freeze(
            workId,
            (d) => ({
                chunks: chunkText(trimmed, d.maxMessageLength),
                source: "parentReply",
            }),
            attemptId,
        );
    }

    /**
     * No reply is coming (parent unreachable, run failed, or it said nothing):
     * send the template now instead of waiting out the grace period.
     */
    async replyFailed(workId: string, attemptId?: string): Promise<void> {
        await this.freeze(
            workId,
            (d) => ({
                chunks: d.templateChunks ?? [],
                source: "template",
            }),
            attemptId,
        );
    }

    private async freeze(
        workId: string,
        pick: (d: WorkDelivery) => {
            chunks: readonly string[];
            source: "parentReply" | "template";
        },
        attemptId?: string,
    ): Promise<void> {
        const res = await this.store.mutate(workId, (work) => {
            if (attemptId !== undefined && work.attempt.attemptId !== attemptId) return undefined;
            const d = work.delivery;
            if (d?.status !== "pending" || d.chunks) return undefined;
            return {
                ...work,
                updatedAt: this.now(),
                delivery: { ...d, ...pick(d), awaitingParentReplyUntil: undefined },
            };
        });
        if (res?.changed) {
            this.onChange(workId);
            void this.deliverer.deliver(workId);
        }
    }

    /** Invalidate only the overview target; execution, results and delivery stay intact. */
    async sessionDeleted(target: SessionTarget): Promise<void> {
        for (const record of await this.store.list()) {
            if (
                record.workspace !== target.workspace ||
                record.parentSessionId !== target.sessionId
            )
                continue;
            const changed = await this.store.mutate(record.workId, (current) =>
                current.sessionState === "deleted"
                    ? undefined
                    : { ...current, sessionState: "deleted", updatedAt: this.now() },
            );
            if (changed?.changed) this.onChange(record.workId);
        }
    }

    /** Re-send everything still open. Called at startup and when a channel connects. */
    async resumeDeliveries(): Promise<void> {
        await this.deliverer.resume();
    }

    /** Startup fallback skips operations retained by the read-only execution reconciler. */
    async reconcile(
        skipWorkIds?: ReadonlySet<string>,
    ): Promise<{ interrupted: number; pruned: number }> {
        return this.reconcileLifecycle(true, skipWorkIds);
    }

    /** Running maintenance never treats another process's running Work as abandoned. */
    async maintain(): Promise<{ interrupted: number; pruned: number }> {
        return this.reconcileLifecycle(false);
    }

    private async reconcileLifecycle(
        interruptOrphans: boolean,
        skipWorkIds?: ReadonlySet<string>,
    ): Promise<{ interrupted: number; pruned: number }> {
        const all = await this.store.list();
        let interrupted = 0;
        for (const work of all) {
            const deadRunning =
                interruptOrphans &&
                !skipWorkIds?.has(work.workId) &&
                work.attempt.queueId === undefined &&
                work.status === "running" &&
                work.ownerInstanceId !== this.instanceId;
            if (work.status !== "waiting" && !deadRunning) continue;
            let didInterrupt = false;
            const next = await this.store.mutate(work.workId, (current) => {
                if (current.attempt.attemptId !== work.attempt.attemptId) return undefined;
                const now = this.now();
                let stopped: WorkRecord | undefined;
                if (work.status === "waiting") {
                    if (
                        current.status !== "waiting" ||
                        current.waiting?.toolCallId !== work.waiting?.toolCallId ||
                        current.waiting?.sessionId !== work.waiting?.sessionId ||
                        current.expiresAt !== work.expiresAt
                    )
                        return undefined;
                    const timed = withWaitingDeadline(current);
                    stopped = expireWaiting(timed, now);
                    if (!stopped) return timed === current ? undefined : timed;
                } else {
                    if (current.status !== "running" || current.ownerInstanceId === this.instanceId)
                        return undefined;
                    stopped = interrupt(current, {
                        reason:
                            current.kind === "scheduled"
                                ? "the process that was running this stopped before it finished; " +
                                  "the job runs again at its next scheduled time"
                                : "the process that was running this stopped before it finished; " +
                                  "continue the subagent to finish it",
                        now,
                    });
                }
                if (!stopped) return undefined;
                didInterrupt = true;
                // The user who launched this is on the other end of a channel and
                // has no other way to learn it stopped. Queue the notice now: the
                // target was frozen at launch precisely for this case.
                return withInterruptionNotice(stopped, now);
            });
            if (next?.changed) {
                this.onChange(work.workId);
                if (didInterrupt) {
                    interrupted++;
                    if (next.record.delivery) void this.deliverer.deliver(work.workId);
                }
            }
        }
        const pruned = await this.prune(await this.store.list());
        return { interrupted, pruned };
    }

    async reconcileTargets(
        resolve: (
            workspace: string,
            sessionId: string,
        ) => Promise<"available" | "missing" | "unknown">,
    ): Promise<number> {
        let marked = 0;
        for (const work of await this.store.list()) {
            if (!work.workspace || work.sessionState === "deleted") continue;
            const state = await resolve(work.workspace, work.parentSessionId).catch(
                () => "unknown" as const,
            );
            if (state !== "missing") continue;
            const changed = await this.store.mutate(work.workId, (current) =>
                current.sessionState === "deleted"
                    ? undefined
                    : { ...current, sessionState: "deleted", updatedAt: this.now() },
            );
            if (changed?.changed) {
                marked++;
                this.onChange(work.workId);
            }
        }
        return marked;
    }

    private async prune(all: readonly WorkRecord[]): Promise<number> {
        const doomed = pruneTargets(all, this.now());
        let count = 0;
        for (const record of all)
            if (doomed.has(record.workId) && (await this.store.deleteIfUnchanged(record))) count++;
        if (count > 0) log.info("pruned finished work", { count });
        return count;
    }

    /** Keep one job's finished fires within its own budget. */
    private async pruneJob(jobId: string): Promise<void> {
        const fires = (await this.store.list()).filter((w) => w.jobId === jobId);
        const doomed = pruneTargets(fires, this.now());
        for (const record of fires) {
            if (doomed.has(record.workId) && (await this.store.deleteIfUnchanged(record)))
                this.onChange(record.workId);
        }
    }
}

/**
 * Finished Works past their retention, by kind: subagents share one budget,
 * each scheduled job has its own. A Work with a notice still pending stays,
 * whatever its age — removing it would lose a message someone is owed.
 */
function pruneTargets(all: readonly WorkRecord[], now: number): Set<string> {
    const removable = all
        .filter((w) => isTerminal(w.status) && w.delivery?.status !== "pending")
        .sort((a, b) => b.createdAt - a.createdAt);
    const doomed = new Set<string>();
    for (const w of removable) {
        if (now - w.createdAt > WORK_RETENTION_MS) doomed.add(w.workId);
    }
    const subagents = removable.filter((w) => w.kind !== "scheduled");
    for (const w of subagents.slice(WORK_RETENTION_COUNT)) doomed.add(w.workId);
    const byJob = new Map<string, WorkRecord[]>();
    for (const w of removable) {
        if (w.kind !== "scheduled" || w.jobId === undefined) continue;
        const fires = byJob.get(w.jobId) ?? [];
        fires.push(w);
        byJob.set(w.jobId, fires);
    }
    for (const fires of byJob.values()) {
        for (const w of fires.slice(SCHEDULED_WORK_RETENTION_PER_JOB)) doomed.add(w.workId);
    }
    return doomed;
}

function summarize(text: string): string {
    const flat = text.replace(/\s+/g, " ").trim();
    return flat.length <= SUMMARY_CHARS ? flat : `${flat.slice(0, SUMMARY_CHARS - 1)}…`;
}

function excerpt(text: string): string {
    const trimmed = text.trim();
    if (trimmed.length <= TEMPLATE_EXCERPT_CHARS) return trimmed;
    return `${trimmed.slice(0, TEMPLATE_EXCERPT_CHARS - 1)}…`;
}

interface TemplateArgs {
    readonly agentType: string;
    readonly title: string;
    readonly outcome: SettleOutcome;
    readonly completeness: "full" | "partial" | "unavailable";
    readonly excerpt: string;
    readonly reason?: string;
    readonly path?: string;
}

const MAX_NOTICE_REASON_CHARS = 200;

/**
 * Strip local filesystem paths and obvious credentials before placing a Work
 * failure reason onto an IM notice (phones cannot use local paths, and raw
 * errors may originate outside RPC's `redactUpstreamMessage`).
 */
function sanitizeNoticeReason(reason: string): string {
    let s = reason.replace(/\s+/g, " ").trim();
    if (s === "") return "";
    s = s
        .replace(/[A-Za-z]:[\\/][^\s"'`,;)\]]+/g, "[path]")
        .replace(/\\\\[^\s"'`,;)\]]+/g, "[path]")
        .replace(/(?<![A-Za-z0-9_])~\/[^\s"'`,;)\]]+/g, "[path]")
        .replace(
            /(?<![A-Za-z0-9:/])\/(?:(?:Users|home|tmp|var|etc|opt|private|Volumes|mnt|root|usr|bin|Library|Applications)(?:\/[^\s"'`,;)\]]*)?|[^\s"'`,;)\]]+\/[^\s"'`,;)\]]+)/g,
            "[path]",
        )
        .replace(
            /(?:\b(?:sk|pk|rk|ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9_-]{8,}|\bsk-[A-Za-z0-9_-]{16,}|\bxox[baprs]-[A-Za-z0-9-]{8,})/g,
            "[redacted]",
        )
        .replace(/\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/gi, "Bearer [redacted]");
    return s.length <= MAX_NOTICE_REASON_CHARS ? s : `${s.slice(0, MAX_NOTICE_REASON_CHARS - 1)}…`;
}

/**
 * The fallback notice. Plain text, no local paths: the peer is on a phone and
 * a filesystem path on the user's machine means nothing there (and says
 * something about the machine it should not).
 */
export function templateNotice(args: TemplateArgs): string {
    const label = args.title.trim() === "" ? args.agentType : args.title.trim();
    const headline =
        args.outcome === "completed"
            ? `Background task finished: ${label}`
            : args.outcome === "aborted"
              ? `Background task was stopped: ${label}`
              : `Background task failed: ${label}`;
    const lines = [headline];
    if (args.completeness === "partial") {
        lines.push("The answer below is partial: the task did not run to completion.");
    }
    if (args.excerpt !== "") {
        lines.push("", args.excerpt);
    } else if (args.outcome === "error") {
        const detail = args.reason ? sanitizeNoticeReason(args.reason) : "";
        lines.push("", detail !== "" ? `Reason: ${detail}` : "No output was produced.");
    } else {
        lines.push("", "No output was produced.");
    }
    return lines.join("\n");
}

/** The notice sent when the process driving a Work died before it settled. */
function interruptionNotice(args: { title: string; agentType?: string }): string {
    const label = args.title.trim() === "" ? (args.agentType ?? "") : args.title.trim();
    return [
        `Background task was interrupted: ${label}`,
        "",
        "The process running it stopped before it finished. If its conversation is still " +
            "available, continuing the subagent can finish the task.",
    ].join("\n");
}

/**
 * Attach a ready-to-send interruption notice. Frozen here rather than at send
 * time so a restart with the channel down still has something to retry with.
 */
function withInterruptionNotice(record: WorkRecord, now: number): WorkRecord {
    if (record.delivery || !record.deliveryTarget) return record;
    const cap = record.maxMessageLength ?? 2000;
    return {
        ...record,
        delivery: {
            deliveryId: uuidv7(),
            target: record.deliveryTarget,
            status: "pending",
            chunks: chunkText(interruptionNotice(record), cap),
            source: "template",
            maxMessageLength: cap,
            confirmedChunks: 0,
            attempts: 0,
            createdAt: now,
        },
    };
}

function buildDelivery(args: {
    route: DeliveryTarget;
    now: number;
    parentWillReply: boolean;
    template: string;
    directReply?: string;
    maxMessageLength?: number;
}): WorkDelivery {
    const cap = args.maxMessageLength ?? 2000;
    const templateChunks = chunkText(args.template, cap);
    return {
        deliveryId: uuidv7(),
        target: {
            channelId: args.route.channelId,
            peerId: args.route.peerId,
            chatId: args.route.chatId,
            ...(args.route.bindingId ? { bindingId: args.route.bindingId } : {}),
        },
        status: "pending",
        confirmedChunks: 0,
        attempts: 0,
        createdAt: args.now,
        maxMessageLength: cap,
        templateChunks,
        ...(args.directReply !== undefined
            ? { chunks: chunkText(args.directReply, cap), source: "direct" as const }
            : args.parentWillReply
              ? { awaitingParentReplyUntil: args.now + PARENT_REPLY_GRACE_MS }
              : { chunks: templateChunks, source: "template" as const }),
    };
}
