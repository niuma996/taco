/** Per-pair peer-DM session serialization, relay depth cap, and delegation settlement. */

import { type BotProfile, makeBotCwd, type SessionId } from "@taco-ai/protocol";
import { createLogger } from "../lib/logger.ts";
import { uuidv7 } from "../runtime/pi/values.ts";
import { SerialChain } from "../store/serial.ts";
import { withBotDirectReplyTracker } from "../tools/botClusterTools.ts";
import type { BotDelegationWorkAdapter } from "./botDelegationService.ts";
import { peerDmPairSessionId } from "./botPaths.ts";
import { BotNotFoundError, type BotStore } from "./botStore.ts";
import { isCurrentTurnExternallyInfluenced } from "./botTurnContext.ts";
import type { BotTurnExecutor } from "./botTurnExecutor.ts";

const log = createLogger("bots:peerDmRouter");

const MAX_DM_RELAY_DEPTH = 4;

export interface BotDirectMessageSettlement {
    readonly sourceBotId: string;
    readonly sourceSessionId?: SessionId;
    readonly targetBotId: string;
    readonly targetHandle: string;
    readonly targetName: string;
    readonly targetSessionId: SessionId;
    readonly workId?: string;
    readonly status: "completed" | "failed" | "cancelled";
    readonly replyText?: string;
    readonly error?: string;
    readonly relayDepth: number;
    readonly externallyInfluenced?: boolean;
}

export interface BotPeerDmRouterDeps {
    readonly botStore: BotStore;
    readonly executor: Pick<BotTurnExecutor, "runDirectMessageTurn">;
    readonly getWork?: () => BotDelegationWorkAdapter | undefined;
    readonly onDirectMessageSettled?: (
        settlement: BotDirectMessageSettlement,
    ) => Promise<void> | void;
    readonly trackTask: (task: Promise<void>) => void;
}

export class BotPeerDmRouter {
    private readonly peerDmQueues = new Map<string, SerialChain>();

    constructor(private readonly deps: BotPeerDmRouterDeps) {}

    async send(
        fromBotId: string,
        toBotId: string,
        text: string,
        relayDepth: number,
        options: {
            readonly title?: string;
            readonly waitForReply?: boolean;
            readonly sourceSessionId?: SessionId;
            readonly signal?: AbortSignal;
            readonly externallyInfluenced?: boolean;
        } = {},
    ): Promise<{
        readonly delivered: boolean;
        readonly sessionId: string;
        readonly workId?: string;
        readonly async?: boolean;
        readonly status?: "running" | "completed" | "failed" | "cancelled";
        readonly replyText?: string;
        readonly error?: string;
        readonly relayTruncated?: boolean;
    }> {
        const sender = this.deps.botStore.getProfileSync(fromBotId);
        if (!sender || sender.archived) throw new BotNotFoundError(fromBotId);
        const target = this.deps.botStore.getProfileSync(toBotId);
        if (!target || target.archived) throw new BotNotFoundError(toBotId);

        // Per-(sender → target) session: deterministic id, so repeat dispatches
        // resume the same conversation while different senders never share
        // context. Delivery is serialized per session so two concurrent
        // dispatches to one pair cannot raise LaneBusy.
        const sessionId = peerDmPairSessionId(target.id, fromBotId);
        const externallyInfluenced =
            options.externallyInfluenced ?? isCurrentTurnExternallyInfluenced();
        return await this.peerDmQueue(sessionId).run(() =>
            this.doSend(fromBotId, target, text, relayDepth, sessionId, {
                ...options,
                externallyInfluenced,
            }),
        );
    }

    private peerDmQueue(sessionId: SessionId): SerialChain {
        let chain = this.peerDmQueues.get(sessionId);
        if (!chain) {
            chain = new SerialChain();
            this.peerDmQueues.set(sessionId, chain);
        }
        return chain;
    }

    private async doSend(
        fromBotId: string,
        target: BotProfile,
        text: string,
        relayDepth: number,
        sessionId: SessionId,
        options: {
            readonly title?: string;
            readonly waitForReply?: boolean;
            readonly sourceSessionId?: SessionId;
            readonly signal?: AbortSignal;
            readonly externallyInfluenced?: boolean;
        },
    ): Promise<{
        readonly delivered: boolean;
        readonly sessionId: string;
        readonly workId?: string;
        readonly async?: boolean;
        readonly status?: "running" | "completed" | "failed" | "cancelled";
        readonly replyText?: string;
        readonly error?: string;
        readonly relayTruncated?: boolean;
    }> {
        const sender = this.deps.botStore.getProfileSync(fromBotId);
        if (!sender || sender.archived) throw new BotNotFoundError(fromBotId);

        if (relayDepth >= MAX_DM_RELAY_DEPTH) {
            return { delivered: false, sessionId, relayTruncated: true };
        }

        const promptText = `[Direct message from ${sender.name} (@${sender.handle})]\n${text}`;
        const sentAt = Date.now();
        const waitForReply = options.waitForReply === true;

        const firstLine = text.trim().split(/\r?\n/, 1)[0]?.trim() ?? "";
        const excerpt = firstLine.length > 48 ? `${firstLine.slice(0, 48)}…` : firstLine;
        const workTitle =
            options.title?.trim() ||
            `@${sender.handle} → @${target.handle}${excerpt ? `: ${excerpt}` : ""}`;

        const workAdapter = this.deps.getWork?.();
        const work = workAdapter
            ? await workAdapter.startDelegation({
                  sourceEventId: `bot-dm:${fromBotId}:${target.id}:${uuidv7()}`,
                  title: workTitle,
                  workspace: makeBotCwd(target.id),
                  sessionId,
                  sourceBotId: fromBotId,
                  ...(options.sourceSessionId ? { sourceSessionId: options.sourceSessionId } : {}),
              })
            : undefined;

        const executeTurn = async (
            signal?: AbortSignal,
        ): Promise<{
            readonly status: "completed" | "failed" | "cancelled";
            readonly replyText?: string;
            readonly error?: string;
            readonly repliedToSender: boolean;
        }> => {
            let status: "completed" | "failed" | "cancelled" = "completed";
            let replyText: string | undefined;
            let errorMessage: string | undefined;
            let repliedToSender = false;

            const runCore = async (): Promise<{
                readonly outcome: "completed" | "error" | "aborted";
                readonly resultText: string;
                readonly reason?: string;
            }> => {
                try {
                    const tracked = await withBotDirectReplyTracker(fromBotId, () =>
                        this.deps.executor.runDirectMessageTurn({
                            toBotId: target.id,
                            sessionId,
                            promptText,
                            senderLabel: `${sender.name} (@${sender.handle})`,
                            sentAt,
                            relayDepth,
                            ...(options.externallyInfluenced ? { externallyInfluenced: true } : {}),
                            ...(signal ? { signal } : {}),
                        }),
                    );
                    repliedToSender = tracked.repliedToSender;
                    replyText = tracked.value?.text ?? "";
                    if (signal?.aborted) {
                        status = "cancelled";
                        return { outcome: "aborted", resultText: replyText, reason: "aborted" };
                    }
                    status = "completed";
                    return { outcome: "completed", resultText: replyText };
                } catch (err) {
                    const msg = err instanceof Error ? err.message : String(err);
                    if (signal?.aborted) {
                        status = "cancelled";
                        return { outcome: "aborted", resultText: "", reason: "aborted" };
                    }
                    status = "failed";
                    errorMessage = msg;
                    log.warn(`bot DM ${fromBotId} -> ${target.id} failed: ${msg}`);
                    return { outcome: "error", resultText: "", reason: msg };
                }
            };

            if (workAdapter && work) {
                await workAdapter.executeDelegation(work, runCore);
            } else {
                await runCore();
            }

            return {
                status,
                ...(replyText !== undefined ? { replyText } : {}),
                ...(errorMessage !== undefined ? { error: errorMessage } : {}),
                repliedToSender,
            };
        };

        if (waitForReply) {
            const outcome = await executeTurn(options.signal);
            return {
                delivered: true,
                sessionId,
                ...(work ? { workId: work.workId } : {}),
                async: false,
                status: outcome.status,
                ...(outcome.replyText !== undefined ? { replyText: outcome.replyText } : {}),
                ...(outcome.error !== undefined ? { error: outcome.error } : {}),
            };
        }

        const task = executeTurn()
            .then(async (outcome) => {
                if (
                    !outcome.repliedToSender &&
                    relayDepth + 1 < MAX_DM_RELAY_DEPTH &&
                    this.deps.onDirectMessageSettled
                ) {
                    await this.deps.onDirectMessageSettled({
                        sourceBotId: fromBotId,
                        ...(options.sourceSessionId
                            ? { sourceSessionId: options.sourceSessionId }
                            : {}),
                        targetBotId: target.id,
                        targetHandle: target.handle,
                        targetName: target.name,
                        targetSessionId: sessionId,
                        ...(work ? { workId: work.workId } : {}),
                        status: outcome.status,
                        ...(outcome.replyText !== undefined
                            ? { replyText: outcome.replyText }
                            : {}),
                        ...(outcome.error !== undefined ? { error: outcome.error } : {}),
                        relayDepth: relayDepth + 1,
                        ...(options.externallyInfluenced ? { externallyInfluenced: true } : {}),
                    });
                }
            })
            .catch((err) => {
                log.warn(`bot DM ${fromBotId} -> ${target.id} settlement failed: ${String(err)}`);
            });
        this.deps.trackTask(task);
        return {
            delivered: true,
            sessionId,
            ...(work ? { workId: work.workId } : {}),
            async: true,
            status: "running",
        };
    }
}
