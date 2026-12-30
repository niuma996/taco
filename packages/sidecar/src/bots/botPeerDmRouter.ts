/** Per-pair peer-DM session serialization, relay depth cap, and delegation settlement. */

import { createHash } from "node:crypto";
import { type BotProfile, makeBotCwd, type SessionId, type WorkspaceId } from "@taco-ai/protocol";
import { createLogger } from "../lib/logger.ts";
import { uuidv7 } from "../runtime/pi/values.ts";
import { SerialChain } from "../store/serial.ts";
import { escapeTagText, tagWrap } from "../tags/builder.ts";
import { withBotDirectReplyTracker } from "../tools/botClusterTools.ts";
import type { BotDelegationWorkAdapter } from "./botDelegationService.ts";
import { externalCallerBotSessionId, peerDmPairSessionId } from "./botPaths.ts";
import { BotNotFoundError, type BotStore } from "./botStore.ts";
import { isCurrentTurnExternallyInfluenced } from "./botTurnContext.ts";
import type { BotTurnExecutor } from "./botTurnExecutor.ts";

const log = createLogger("bots:peerDmRouter");

const MAX_DM_RELAY_DEPTH = 4;

export interface ExternalBotCaller {
    readonly kind: "workspace" | "im";
    readonly workspace: WorkspaceId;
    readonly label: string;
    /** True for untrusted external callers (e.g. IM group chats); clamps target bots to read-only. */
    readonly untrusted?: boolean;
}

export interface BotDirectMessageSettlement {
    readonly sourceBotId?: string;
    readonly sourceWorkspace?: WorkspaceId;
    readonly sourceSessionId?: SessionId;
    readonly callerLabel?: string;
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

    /** Send a direct message from an external workspace or IM channel session to a bot. */
    async sendFromExternal(
        caller: ExternalBotCaller,
        toBotId: string,
        text: string,
        options: {
            readonly title?: string;
            readonly waitForReply?: boolean;
            readonly sourceSessionId?: SessionId;
            readonly signal?: AbortSignal;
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
        const target = this.deps.botStore.getProfileSync(toBotId);
        if (!target || target.archived) throw new BotNotFoundError(toBotId);

        const sessionId = externalCallerBotSessionId(target.id, caller.workspace);
        return await this.peerDmQueue(sessionId).run(() =>
            this.doSendExternal(caller, target, text, sessionId, options),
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

        const header = tagWrap(
            "bot_direct_message",
            `From: ${escapeTagText(sender.name)} (@${escapeTagText(sender.handle)})`,
            {
                from_kind: "bot",
                from_name: sender.name,
                from_handle: sender.handle,
            },
        );
        const promptText = `${header}\n\n${text}`;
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
                            workTracked: work !== undefined,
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
                        sourceWorkspace: makeBotCwd(fromBotId),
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

    private async doSendExternal(
        caller: ExternalBotCaller,
        target: BotProfile,
        text: string,
        sessionId: SessionId,
        options: {
            readonly title?: string;
            readonly waitForReply?: boolean;
            readonly sourceSessionId?: SessionId;
            readonly signal?: AbortSignal;
        },
    ): Promise<{
        readonly delivered: boolean;
        readonly sessionId: string;
        readonly workId?: string;
        readonly async?: boolean;
        readonly status?: "running" | "completed" | "failed" | "cancelled";
        readonly replyText?: string;
        readonly error?: string;
    }> {
        const header = tagWrap(
            "bot_direct_message",
            [
                `From: ${escapeTagText(caller.label)}`,
                "Reply directly in your final response; it will be delivered back to the caller.",
            ].join("\n"),
            {
                from_kind: caller.kind,
                from_name: caller.label,
            },
        );
        const promptText = `${header}\n\n${text}`;
        const sentAt = Date.now();
        const waitForReply = options.waitForReply === true;

        const firstLine = text.trim().split(/\r?\n/, 1)[0]?.trim() ?? "";
        const excerpt = firstLine.length > 48 ? `${firstLine.slice(0, 48)}…` : firstLine;
        const workTitle =
            options.title?.trim() ||
            `${caller.label} → @${target.handle}${excerpt ? `: ${excerpt}` : ""}`;
        const callerHash = createHash("sha256").update(caller.workspace).digest("hex").slice(0, 12);

        const workAdapter = this.deps.getWork?.();
        const work = workAdapter
            ? await workAdapter.startDelegation({
                  sourceEventId: `ext-dm:${callerHash}:${target.id}:${uuidv7()}`,
                  title: workTitle,
                  workspace: makeBotCwd(target.id),
                  sessionId,
                  ...(options.sourceSessionId ? { sourceSessionId: options.sourceSessionId } : {}),
              })
            : undefined;

        const executeTurn = async (
            signal?: AbortSignal,
        ): Promise<{
            readonly status: "completed" | "failed" | "cancelled";
            readonly replyText?: string;
            readonly error?: string;
        }> => {
            let status: "completed" | "failed" | "cancelled" = "completed";
            let replyText: string | undefined;
            let errorMessage: string | undefined;

            const runCore = async (): Promise<{
                readonly outcome: "completed" | "error" | "aborted";
                readonly resultText: string;
                readonly reason?: string;
            }> => {
                try {
                    const res = await this.deps.executor.runDirectMessageTurn({
                        toBotId: target.id,
                        sessionId,
                        promptText,
                        senderLabel: caller.label,
                        sentAt,
                        relayDepth: 0,
                        workTracked: work !== undefined,
                        ...(caller.untrusted ? { externallyInfluenced: true } : {}),
                        ...(signal ? { signal } : {}),
                    });
                    replyText = res?.text ?? "";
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
                    log.warn(`external DM ${caller.label} -> ${target.id} failed: ${msg}`);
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
                if (this.deps.onDirectMessageSettled) {
                    await this.deps.onDirectMessageSettled({
                        sourceWorkspace: caller.workspace,
                        ...(options.sourceSessionId
                            ? { sourceSessionId: options.sourceSessionId }
                            : {}),
                        callerLabel: caller.label,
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
                        relayDepth: 1,
                        ...(caller.untrusted ? { externallyInfluenced: true } : {}),
                    });
                }
            })
            .catch((err) => {
                log.warn(
                    `external DM ${caller.label} -> ${target.id} settlement failed: ${String(err)}`,
                );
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
