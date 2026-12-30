/**
 * Bot group chat & inter-bot messaging coordinator.
 *
 * Owns `BotGroupStore`, host-side `@mention` routing (3-tier wake-up matrix
 * with an optional lite-model ambient router), relay loop cutoff (`relayLimit`),
 * per-(groupId, botId) serial delta delivery, global concurrency capping,
 * `groupNoReply` silence suppression, per-pair peer-DM sessions, and
 * whole-group / single-member `abort`.
 */

import { createHash, randomUUID } from "node:crypto";
import { existsSync, rmSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import type {
    BotGroupAttention,
    BotGroupMemberStatusParams,
    BotGroupMessage,
    BotGroupMessagePushParams,
    BotGroupProfile,
    BotGroupSender,
    BotGroupsAbortResult,
    BotGroupsCreateParams,
    BotGroupsDeleteResult,
    BotGroupsHistoryParams,
    BotGroupsHistoryResult,
    BotGroupsSendParams,
    BotGroupsSendResult,
    BotGroupsUpdateParams,
    BotGroupUpdatedParams,
    BotProfile,
    SessionId,
    SupportedLocale,
} from "@taco-ai/protocol";
import { ATTACHMENT_MAX_COUNT, IMAGE_INPUT_MAX_BASE64_LENGTH } from "@taco-ai/protocol";
import { commitAttachmentsToDir } from "../attachments/attachmentStore.ts";
import { isModelImageMime } from "../attachments/mimeType.ts";
import { createLogger } from "../lib/logger.ts";
import type { ImageContent } from "../runtime/pi/types.ts";
import { SerialChain } from "../store/serial.ts";
import {
    canWriteGroupSharedWorkspace,
    currentBotGroupTurnContext,
} from "../tags/botGroupContext.ts";
import type { BotClusterToolBridge } from "../tools/botClusterTools.ts";
import type { BotDelegationWorkAdapter } from "./botDelegationService.ts";
import { evaluateGroupHandoffRequest, normalizeTurnHandoffs } from "./botGroupHandoff.ts";
import {
    botGroupAttachmentsDir,
    botGroupWorkspaceSubdir,
    makeBotGroupCwd,
} from "./botGroupPaths.ts";
import {
    extractWaveContext,
    filterSelfBotMessages,
    formatGroupDeltaPrompt,
    formatGroupLiveUpdate,
} from "./botGroupPromptFormat.ts";
import {
    createDraftDeltaCoalescer,
    GroupRelayGate,
    MAX_MEMBER_TURNS_PER_WAVE,
    resolveEffectiveTriggerDepth,
} from "./botGroupRelayGate.ts";
import { BotGroupStore, BotGroupValidationError } from "./botGroupStore.ts";
import { botSessionsRoot } from "./botPaths.ts";
import {
    type BotDirectMessageSettlement,
    BotPeerDmRouter,
    type ExternalBotCaller,
} from "./botPeerDmRouter.ts";
import { BotNotFoundError, type BotStore } from "./botStore.ts";
import { isCurrentTurnExternallyInfluenced } from "./botTurnContext.ts";
import type { BotTurnExecutor, BotTurnResult } from "./botTurnExecutor.ts";
import { parseGroupMentions } from "./groupMentions.ts";
import { type ExternalGroupWaveSettlement, GroupWaveTracker } from "./groupWaveTracker.ts";

export type { BotDirectMessageSettlement, ExternalBotCaller } from "./botPeerDmRouter.ts";
export { type BotTurnExecutor, createRuntimeBotTurnExecutor } from "./botTurnExecutor.ts";
export type { ExternalGroupWaveSettlement } from "./groupWaveTracker.ts";

const log = createLogger("bots:groupCoordinator");

const DEFAULT_MAX_CONCURRENT_BOT_TURNS = 4;
const MAX_CROSS_GROUP_HOPS = 4;
const ERROR_STATUS_RESET_MS = 8_000;
const DRAFT_DELTA_COALESCE_MS = 50;

/**
 * Resolve an `agentsMd` patch against the bot's current AGENTS.md. `append`
 * concatenates at the end so small preference updates never clobber
 * hand-written instructions; `replace` (default) keeps the historical
 * whole-file semantics.
 */
function resolveAgentsMdPatch(
    currentAgentsMd: string,
    patch: {
        readonly name?: string;
        readonly description?: string;
        readonly agentsMd?: string;
        readonly agentsMdMode?: "replace" | "append";
        readonly avatar?: string;
    },
): {
    readonly name?: string;
    readonly description?: string;
    readonly agentsMd?: string;
    readonly avatar?: string;
} {
    const { agentsMdMode, agentsMd, ...rest } = patch;
    if (agentsMd === undefined || agentsMdMode !== "append") {
        return agentsMd !== undefined ? { ...rest, agentsMd } : rest;
    }
    const base = currentAgentsMd.trimEnd();
    return {
        ...rest,
        agentsMd: base.length > 0 ? `${base}\n\n${agentsMd.trim()}\n` : `${agentsMd.trim()}\n`,
    };
}

export interface BotGroupControl {
    list(): { readonly groups: BotGroupProfile[] };
    get(groupId: string): { readonly group: BotGroupProfile };
    create(params: BotGroupsCreateParams): Promise<{ readonly group: BotGroupProfile }>;
    update(params: BotGroupsUpdateParams): Promise<{ readonly group: BotGroupProfile }>;
    delete(groupId: string): Promise<BotGroupsDeleteResult>;
    history(params: BotGroupsHistoryParams): BotGroupsHistoryResult;
    send(params: BotGroupsSendParams): Promise<BotGroupsSendResult>;
    /** Abort the whole group, or one member's running turn when `botId` is given. */
    abort(groupId: string, botId?: string): BotGroupsAbortResult;
}

export interface BotGroupCoordinatorDeps {
    readonly botStore: BotStore;
    readonly groupStore?: BotGroupStore;
    readonly executor: BotTurnExecutor;
    readonly maxConcurrency?: number;
    readonly updateBotSelf?: (
        botId: string,
        patch: {
            readonly name?: string;
            readonly description?: string;
            readonly agentsMd?: string;
            readonly avatar?: string;
        },
    ) => Promise<BotProfile>;

    readonly emitGroupUpdated: (params: BotGroupUpdatedParams) => void;
    readonly emitGroupMessage: (params: BotGroupMessagePushParams, causalTag?: string) => void;
    readonly emitMemberStatus: (params: BotGroupMemberStatusParams) => void;
    readonly getWork?: () => BotDelegationWorkAdapter | undefined;
    /**
     * Ambient-turn router: given the group, its active members and the recent
     * messages, return the member ids worth waking (0–2). Returning undefined
     * (or throwing) falls back to waking every member — the pre-router
     * behavior. Implemented by the host with a lite-model call.
     */
    readonly routeAmbientMembers?: (input: {
        readonly group: BotGroupProfile;
        readonly members: readonly BotProfile[];
        readonly recentMessages: readonly BotGroupMessage[];
    }) => Promise<readonly string[] | undefined>;
    readonly onDirectMessageSettled?: (
        settlement: BotDirectMessageSettlement,
    ) => Promise<void> | void;
    readonly onExternalGroupWaveSettled?: (
        settlement: ExternalGroupWaveSettlement,
    ) => Promise<void> | void;
}

class ConcurrencyGate {
    private active = 0;
    private readonly waiters: Array<() => void> = [];

    constructor(private readonly limit: number) {}

    async acquire(): Promise<() => void> {
        while (this.active >= this.limit) {
            await new Promise<void>((resolve) => this.waiters.push(resolve));
        }
        this.active++;
        let released = false;
        return () => {
            if (released) return;
            released = true;
            this.active--;
            const next = this.waiters.shift();
            if (next) next();
        };
    }
}

interface ActiveMemberTurn {
    readonly botId: string;
    readonly sessionId: SessionId;
    readonly steeredEntries: Array<{ readonly msgId: string; readonly entryId: string }>;
    readonly steerPending: Array<Promise<void>>;
}

/**
 * Load model-readable image attachments from the whole member delta, newest
 * message first (bounded by count and per-image base64 size). The prompt text
 * covers every message in the delta, so the images must too — a photo sent
 * one message before the @mention is still part of what the bot is asked to
 * look at.
 */
async function extractTriggerImages(
    delta: readonly BotGroupMessage[],
): Promise<ImageContent[] | undefined> {
    const images: ImageContent[] = [];
    for (let i = delta.length - 1; i >= 0 && images.length < ATTACHMENT_MAX_COUNT; i--) {
        for (const att of delta[i].attachments ?? []) {
            if (images.length >= ATTACHMENT_MAX_COUNT) break;
            if (!isModelImageMime(att.mimeType)) continue;
            try {
                const buf = await readFile(att.path);
                const data = buf.toString("base64");
                if (data.length > IMAGE_INPUT_MAX_BASE64_LENGTH) {
                    log.warn(
                        `skipping oversized group image attachment ${att.name} (${data.length} > ${IMAGE_INPUT_MAX_BASE64_LENGTH} base64 chars)`,
                    );
                    continue;
                }
                images.push({
                    type: "image",
                    data,
                    mimeType: att.mimeType,
                });
            } catch (err) {
                log.warn(`failed to read group image attachment ${att.path}: ${String(err)}`);
            }
        }
    }
    return images.length > 0 ? images : undefined;
}

export class BotGroupCoordinator {
    private readonly store: BotGroupStore;
    private readonly gate: ConcurrencyGate;
    private readonly peerDmRouter: BotPeerDmRouter;
    private readonly memberQueues = new Map<string, SerialChain>();
    private readonly activeAborts = new Map<
        string,
        Set<{ readonly botId: string; readonly controller: AbortController }>
    >();
    private readonly activeTurns = new Map<string, Map<string, ActiveMemberTurn>>();
    private readonly generations = new Map<string, number>();
    /** Per-(groupId:botId) abort generation — bumped by single-member abort. */
    private readonly memberGenerations = new Map<string, number>();
    private readonly relayGate = new GroupRelayGate();
    private readonly lastLocales = new Map<string, SupportedLocale>();
    private readonly errorResetTimers = new Map<string, ReturnType<typeof setTimeout>>();
    private readonly inflightTasks = new Set<Promise<void>>();
    private readonly waveTracker = new GroupWaveTracker();
    readonly control: BotGroupControl;

    constructor(private readonly deps: BotGroupCoordinatorDeps) {
        this.store = deps.groupStore ?? new BotGroupStore();
        this.gate = new ConcurrencyGate(deps.maxConcurrency ?? DEFAULT_MAX_CONCURRENT_BOT_TURNS);
        this.peerDmRouter = new BotPeerDmRouter({
            botStore: deps.botStore,
            executor: deps.executor,
            getWork: deps.getWork,
            onDirectMessageSettled: deps.onDirectMessageSettled,
            trackTask: (task) => this.trackTask(task),
        });
        this.control = {
            list: () => ({ groups: this.store.list().map((g) => this.enrichGroup(g)) }),
            get: (groupId) => ({ group: this.enrichGroup(this.store.get(groupId)) }),
            create: async (params) => {
                this.assertValidMembers(params.memberBotIds);
                const group = await this.store.create(params);
                this.deps.emitGroupUpdated({ reason: "created", groupId: group.id });
                return { group };
            },
            update: async (params) => {
                if (params.memberBotIds) this.assertValidMembers(params.memberBotIds);
                const prev = this.store.get(params.groupId);
                const group = await this.store.update(params);
                if (params.memberBotIds) {
                    const kept = new Set(group.memberBotIds);
                    for (const oldId of prev.memberBotIds) {
                        if (!kept.has(oldId)) this.pruneMemberState(group.id, oldId);
                    }
                }
                if (params.autoRelayPaused !== undefined) {
                    this.relayGate.onPauseChanged(group.id, params.autoRelayPaused);
                }
                this.deps.emitGroupUpdated({ reason: "updated", groupId: group.id });
                return { group };
            },
            delete: async (groupId) => {
                this.abortGroup(groupId);
                const memberStates = this.store.readMembersState(groupId);
                const res = await this.store.delete(groupId);
                this.pruneGroupState(groupId);
                for (const [botId, state] of Object.entries(memberStates)) {
                    this.removeOrphanGroupSessionFile(botId, state.sessionId);
                }
                this.deps.emitGroupUpdated({ reason: "deleted", groupId });
                return res;
            },
            history: (params) =>
                this.store.readHistory(params.groupId, {
                    beforeMsgId: params.beforeMsgId,
                    limit: params.limit,
                }),
            send: (params) => this.sendUserMessage(params),
            abort: (groupId, botId) => this.abortGroup(groupId, botId),
        };
    }

    /** Fast single-file existence check for inbound bridge routing. */
    hasGroup(groupId: string): boolean {
        return this.store.getProfileSync(groupId) !== undefined;
    }

    /** Wait for all background scheduled group/DM turns to settle (useful in tests & shutdown). */
    async drain(): Promise<void> {
        while (this.inflightTasks.size > 0) {
            await Promise.allSettled([...this.inflightTasks]);
        }
    }

    /** Abort all running group turns during server shutdown. */
    stop(): void {
        this.waveTracker.clear();
        for (const groupId of this.activeAborts.keys()) {
            this.abortGroup(groupId);
        }
        for (const timer of this.errorResetTimers.values()) {
            clearTimeout(timer);
        }
        this.errorResetTimers.clear();
    }

    /** Remove a deleted/archived bot from every group and prune its cached queues. */
    async handleBotDeleted(botId: string): Promise<void> {
        const affected = await this.store.removeBotFromAllGroups(botId);
        for (const groupId of affected) {
            this.pruneMemberState(groupId, botId);
            this.deps.emitGroupUpdated({ reason: "updated", groupId });
        }
    }

    private pruneMemberState(groupId: string, botId: string): void {
        const key = `${groupId}:${botId}`;
        this.memberQueues.delete(key);
        const timer = this.errorResetTimers.get(key);
        if (timer) {
            clearTimeout(timer);
            this.errorResetTimers.delete(key);
        }
    }

    private removeOrphanGroupSessionFile(botId: string, sessionId: SessionId): void {
        try {
            const path = join(
                botSessionsRoot(botId, this.deps.botStore.rootHome()),
                `${sessionId}.jsonl`,
            );
            if (existsSync(path)) rmSync(path, { force: true });
        } catch (err) {
            log.warn(`failed to remove orphan group session ${botId}/${sessionId}: ${String(err)}`);
        }
    }

    private pruneGroupState(groupId: string): void {
        const prefix = `${groupId}:`;
        for (const key of this.memberQueues.keys()) {
            if (key.startsWith(prefix)) this.memberQueues.delete(key);
        }
        for (const [key, timer] of this.errorResetTimers.entries()) {
            if (key.startsWith(prefix)) {
                clearTimeout(timer);
                this.errorResetTimers.delete(key);
            }
        }
        this.activeAborts.delete(groupId);
        this.activeTurns.delete(groupId);
        this.generations.delete(groupId);
        for (const key of this.memberGenerations.keys()) {
            if (key.startsWith(prefix)) this.memberGenerations.delete(key);
        }
        this.relayGate.delete(groupId);
        this.lastLocales.delete(groupId);
    }

    private clearErrorTimer(groupId: string, botId: string): void {
        const key = `${groupId}:${botId}`;
        const timer = this.errorResetTimers.get(key);
        if (timer) {
            clearTimeout(timer);
            this.errorResetTimers.delete(key);
        }
    }

    /** Return all group-scoped session IDs owned by `botId` across every group it belongs to. */
    listGroupSessionIds(botId: string): ReadonlySet<SessionId> {
        const out = new Set<SessionId>();
        for (const group of this.store.listForBot(botId)) {
            const state = this.store.readMembersState(group.id)[botId];
            if (state?.sessionId) out.add(state.sessionId);
        }
        return out;
    }

    /** Create a directory-scoped `BotClusterToolBridge` bound to one bot. */
    createToolBridge(selfBotId: string): BotClusterToolBridge {
        return {
            selfBotId,
            listPeers: () => ({
                bots: this.deps.botStore.list().map((b) => ({
                    id: b.id,
                    name: b.name,
                    handle: b.handle,
                    description: b.description,
                })),
                groups: this.store.listForBot(selfBotId).map((g) => ({
                    id: g.id,
                    name: g.name,
                    description: g.description,
                    memberBotIds: g.memberBotIds,
                })),
            }),
            sendDirectMessage: ({
                toBotId,
                text,
                relayDepth,
                title,
                waitForReply,
                sourceSessionId,
                signal,
            }) =>
                this.peerDmRouter.send(selfBotId, toBotId, text, relayDepth, {
                    title,
                    waitForReply,
                    sourceSessionId,
                    signal,
                }),
            sendToGroup: ({ groupId, text, relayDepth, sourceGroupId }) =>
                this.sendBotToGroup(selfBotId, groupId, text, relayDepth, sourceGroupId),
            readGroupHistory: ({ groupId, beforeMsgId, limit }) => {
                const group = this.store.get(groupId);
                if (!group.memberBotIds.includes(selfBotId)) {
                    throw new BotGroupValidationError(
                        `bot "${selfBotId}" is not a member of group "${groupId}"`,
                    );
                }
                return this.store.readHistory(groupId, { beforeMsgId, limit });
            },
            updateSelf: async (patch) => {
                const resolvedPatch = resolveAgentsMdPatch(
                    this.deps.botStore.get(selfBotId).agentsMd,
                    patch,
                );
                const updated = this.deps.updateBotSelf
                    ? await this.deps.updateBotSelf(selfBotId, resolvedPatch)
                    : (
                          await this.deps.botStore.update({
                              botId: selfBotId,
                              ...(resolvedPatch.name !== undefined
                                  ? { name: resolvedPatch.name }
                                  : {}),
                              ...(resolvedPatch.description !== undefined
                                  ? { description: resolvedPatch.description }
                                  : {}),
                              ...(resolvedPatch.agentsMd !== undefined
                                  ? { agentsMd: resolvedPatch.agentsMd }
                                  : {}),
                              ...(resolvedPatch.avatar !== undefined
                                  ? { avatar: resolvedPatch.avatar }
                                  : {}),
                          })
                      ).bot;
                return {
                    id: updated.id,
                    name: updated.name,
                    handle: updated.handle,
                    description: updated.description,
                    updatedAt: updated.updatedAt,
                };
            },
        };
    }

    private assertValidMembers(memberBotIds: readonly string[]): void {
        for (const botId of memberBotIds) {
            const bot = this.deps.botStore.getProfileSync(botId);
            if (!bot || bot.archived) {
                throw new BotNotFoundError(botId);
            }
        }
    }

    private activeMembersOf(group: BotGroupProfile): BotProfile[] {
        const out: BotProfile[] = [];
        for (const botId of group.memberBotIds) {
            const bot = this.deps.botStore.getProfileSync(botId);
            if (bot && !bot.archived) out.push(bot);
        }
        return out;
    }

    private memberQueue(groupId: string, botId: string): SerialChain {
        const key = `${groupId}:${botId}`;
        let chain = this.memberQueues.get(key);
        if (!chain) {
            chain = new SerialChain();
            this.memberQueues.set(key, chain);
        }
        return chain;
    }

    private trackTask(promise: Promise<void>): void {
        this.inflightTasks.add(promise);
        void promise.finally(() => {
            this.inflightTasks.delete(promise);
        });
    }

    private dispatchWaveSettlement(settlement: ExternalGroupWaveSettlement): void {
        const cb = this.deps.onExternalGroupWaveSettled;
        if (!cb) return;
        this.trackTask(
            Promise.resolve(cb(settlement)).catch((err) => {
                log.warn(
                    `external group wave settlement failed (${settlement.groupId}/${settlement.causalTag}): ${String(err)}`,
                );
            }),
        );
    }

    private finishWaveTask(causalTag?: string): void {
        const settled = this.waveTracker.endTask(causalTag);
        if (settled) this.dispatchWaveSettlement(settled);
    }

    /** Return all bot groups regardless of bot membership (used by external workspace/IM callers). */
    listAllGroups(): BotGroupProfile[] {
        return this.store.list();
    }

    /** Read group history without requiring bot membership (used by external workspace/IM callers). */
    readGroupHistoryPublic(params: {
        readonly groupId: string;
        readonly beforeMsgId?: string;
        readonly limit?: number;
    }): BotGroupsHistoryResult {
        return this.store.readHistory(params.groupId, {
            beforeMsgId: params.beforeMsgId,
            limit: params.limit,
        });
    }

    /** Send a direct message from an external workspace or IM channel session to a bot. */
    sendExternalDirectMessage(
        caller: ExternalBotCaller,
        toBotId: string,
        text: string,
        options: {
            readonly title?: string;
            readonly waitForReply?: boolean;
            readonly sourceSessionId?: SessionId;
            readonly signal?: AbortSignal;
        } = {},
    ) {
        return this.peerDmRouter.sendFromExternal(caller, toBotId, text, options);
    }

    /**
     * Send a message from an external workspace or IM channel session to a bot
     * group and (when `sourceSessionId` is provided) track the resulting wave
     * until convergence so replies can be summarized back to the caller.
     */
    async sendExternalToGroup(params: {
        readonly groupId: string;
        readonly text: string;
        readonly caller: ExternalBotCaller;
        readonly sourceSessionId?: SessionId;
        readonly uiLocale?: SupportedLocale;
    }): Promise<{ readonly msgId: string; readonly groupId: string }> {
        const group = this.store.get(params.groupId);
        if (params.text.trim().length === 0) {
            throw new BotGroupValidationError("group message requires text");
        }
        if (params.uiLocale) this.lastLocales.set(group.id, params.uiLocale);
        const senderId =
            params.caller.kind === "im"
                ? `im:${params.caller.workspace}`
                : `workspace:${createHash("sha256").update(params.caller.workspace).digest("hex").slice(0, 12)}`;
        const members = this.activeMembersOf(group);
        const mentions = parseGroupMentions(params.text, members);
        // Local workspaces and owner 1v1 IM direct chats are intentionally trusted (`desktop`);
        // external IM group chats set `caller.untrusted: true` and are clamped via `im-bridge`.
        const message = await this.store.appendMessage({
            groupId: group.id,
            sender: {
                kind: "user",
                id: senderId,
                name: params.caller.label,
                origin: params.caller.untrusted ? "im-bridge" : "desktop",
            },
            content: params.text,
            mentions,
            relayDepth: 0,
        });
        this.relayGate.onUserMessage(group.id);
        this.steerActiveTurns(group.id, message);
        if (params.sourceSessionId) {
            const causalTag = `caller:${randomUUID()}`;
            const evicted = this.waveTracker.start({
                causalTag,
                groupId: group.id,
                groupName: group.name,
                sourceWorkspace: params.caller.workspace,
                sourceSessionId: params.sourceSessionId,
                triggerMsgId: message.msgId,
            });
            for (const settled of evicted) {
                this.dispatchWaveSettlement(settled);
            }
            this.deps.emitGroupMessage({ message }, causalTag);
            this.waveTracker.beginTask(causalTag);
            try {
                this.scheduleWakeups(group, members, message, 0, causalTag);
            } finally {
                this.finishWaveTask(causalTag);
            }
        } else {
            this.deps.emitGroupMessage({ message });
            this.scheduleWakeups(group, members, message, 0);
        }
        return { msgId: message.msgId, groupId: group.id };
    }

    /** Internal send entry point allowing host bridges to attach an opaque causal tag and explicit sender origin. */
    sendInternal(
        params: BotGroupsSendParams,
        options?: { readonly causalTag?: string; readonly sender?: BotGroupSender },
    ): Promise<BotGroupsSendResult> {
        return this.sendUserMessage(params, options?.causalTag, options?.sender);
    }

    private async sendUserMessage(
        params: BotGroupsSendParams,
        causalTag?: string,
        senderOverride?: BotGroupSender,
    ): Promise<BotGroupsSendResult> {
        const group = this.store.get(params.groupId);
        const hasText = params.text.trim().length > 0;
        const hasAttachments = (params.attachments?.length ?? 0) > 0;
        if (!hasText && !hasAttachments) {
            throw new BotGroupValidationError("group message requires text or attachments");
        }
        if (params.uiLocale) this.lastLocales.set(group.id, params.uiLocale);
        const committedAttachments =
            params.attachments && params.attachments.length > 0
                ? await commitAttachmentsToDir(
                      params.attachments,
                      makeBotGroupCwd(group.id),
                      botGroupAttachmentsDir(group.id, this.store.rootHome()),
                  )
                : undefined;
        const members = this.activeMembersOf(group);
        const mentions = parseGroupMentions(params.text, members);
        const message = await this.store.appendMessage({
            groupId: group.id,
            sender: senderOverride ?? { kind: "user", id: "user", name: "User", origin: "desktop" },
            content: params.text,
            ...(committedAttachments && committedAttachments.length > 0
                ? { attachments: committedAttachments }
                : {}),
            ...(params.quotes && params.quotes.length > 0 ? { quotes: params.quotes } : {}),
            mentions,
            relayDepth: 0,
        });
        // Human intervention supersedes any stale queued bot-to-bot relays from
        // the previous wave and unlocks any prior relayLimit latch.
        this.relayGate.onUserMessage(group.id);
        this.deps.emitGroupMessage({ message }, causalTag);
        this.steerActiveTurns(group.id, message);
        this.scheduleWakeups(group, members, message, 0, causalTag);
        return { message };
    }

    private async sendBotToGroup(
        fromBotId: string,
        groupId: string,
        text: string,
        relayDepth: number,
        sourceGroupId?: string,
    ): Promise<{
        readonly msgId: string;
        readonly groupId: string;
        readonly relayTruncated?: boolean;
    }> {
        const group = this.store.get(groupId);
        if (!group.memberBotIds.includes(fromBotId)) {
            throw new BotGroupValidationError(
                `bot "${fromBotId}" is not a member of group "${groupId}"`,
            );
        }
        const senderBot = this.deps.botStore.getProfileSync(fromBotId);
        if (!senderBot || senderBot.archived) throw new BotNotFoundError(fromBotId);

        const activeCtx = currentBotGroupTurnContext();
        const sourceExternallyInfluenced = isCurrentTurnExternallyInfluenced();
        const isCrossGroup = sourceGroupId !== undefined && sourceGroupId !== group.id;
        const causalTag = !isCrossGroup ? activeCtx?.causalTag : undefined;
        const effectiveDepth = isCrossGroup ? 0 : relayDepth;
        const nextCrossGroupHops = isCrossGroup
            ? (activeCtx?.crossGroupHops ?? 0) + 1
            : (activeCtx?.crossGroupHops ?? 0);

        const members = this.activeMembersOf(group);
        const parsedMentions = parseGroupMentions(text, members);
        // Bots may never broadcast @all cross-group.
        const mentions = { all: false, botIds: parsedMentions.botIds };
        const hasTargets = mentions.botIds.some((id) => id !== fromBotId);
        const gate = this.relayGate.evaluate({
            group,
            memberCount: members.length,
            hasRelayTargets: hasTargets,
            effectiveDepth,
            isCrossGroup,
            crossGroupHops: nextCrossGroupHops,
            maxCrossGroupHops: MAX_CROSS_GROUP_HOPS,
        });

        const message = await this.store.appendMessage({
            groupId: group.id,
            sender: {
                kind: "bot",
                id: senderBot.id,
                name: senderBot.name,
                handle: senderBot.handle,
            },
            content: text,
            mentions,
            relayDepth: effectiveDepth,
            ...(gate.relayTruncated ? { relayTruncated: true } : {}),
            ...(sourceExternallyInfluenced && !group.allowExternalWrites
                ? { externallyInfluenced: true }
                : {}),
        });
        if (hasTargets && !gate.relayPaused && !gate.crossGroupTruncated && !gate.alreadyLatched) {
            this.relayGate.recordRelayTurn(group.id);
        }
        this.deps.emitGroupMessage({ message }, causalTag);
        this.steerActiveTurns(group.id, message, senderBot.id);
        if (gate.crossGroupTruncated) {
            await this.emitRelayTruncatedNotice(group.id, nextCrossGroupHops);
        } else if (gate.sameGroupTruncated) {
            await this.latchRelayLimit(group.id, effectiveDepth);
        } else if (gate.shouldScheduleWakeups) {
            this.scheduleWakeups(group, members, message, nextCrossGroupHops, causalTag);
        }
        return {
            msgId: message.msgId,
            groupId: group.id,
            ...(gate.relayTruncated ? { relayTruncated: true } : {}),
        };
    }

    private async latchRelayLimit(groupId: string, relayDepth: number): Promise<void> {
        if (this.relayGate.latch(groupId)) {
            await this.emitRelayTruncatedNotice(groupId, relayDepth);
        }
    }

    private async emitRelayTruncatedNotice(groupId: string, relayDepth: number): Promise<void> {
        const locale = this.lastLocales.get(groupId);
        const content =
            locale === "en"
                ? `Automatic relay limit reached (${relayDepth} turns). Waiting for your input.`
                : `已达自动接力上限（${relayDepth} 轮），等待你介入。`;
        const notice = await this.store.appendMessage({
            groupId,
            sender: { kind: "system", id: "system", name: "System" },
            content,
            mentions: { all: false, botIds: [] },
            relayDepth,
            relayTruncated: true,
        });
        this.deps.emitGroupMessage({ message: notice });
    }

    /** Inject a live update into every other currently running member turn in `groupId`. */
    private steerActiveTurns(
        groupId: string,
        message: BotGroupMessage,
        excludeBotId?: string,
    ): void {
        const steerFn = this.deps.executor.steerGroupTurn;
        if (!steerFn) return;
        const turns = this.activeTurns.get(groupId);
        if (!turns || turns.size === 0) return;
        // Untrusted external messages must not steer an already-running trusted
        // writable turn (they inherit its ALS write capability); let them take
        // a normal queued turn that applies read-only governance.
        const liveGroup = this.store.getProfileSync(groupId);
        if (
            !liveGroup?.allowExternalWrites &&
            (message.sender.origin === "im-bridge" || message.externallyInfluenced === true)
        ) {
            return;
        }
        const liveText = formatGroupLiveUpdate(message);
        const hasImages =
            message.attachments?.some((att) => isModelImageMime(att.mimeType)) ?? false;
        for (const turn of turns.values()) {
            if (turn.botId === excludeBotId) continue;
            const pending = (async () => {
                try {
                    const images = hasImages ? await extractTriggerImages([message]) : undefined;
                    const res = await steerFn({
                        botId: turn.botId,
                        sessionId: turn.sessionId,
                        text: liveText,
                        ...(images ? { images } : {}),
                    });
                    if (res.mode === "queued") {
                        turn.steeredEntries.push({ msgId: message.msgId, entryId: res.entryId });
                    }
                } catch (err) {
                    log.warn(
                        `failed to steer active group turn (${groupId}/${turn.botId}): ${String(err)}`,
                    );
                }
            })();
            turn.steerPending.push(pending);
        }
    }

    /**
     * 3-tier wake-up matrix:
     * 1. Explicit `@bot` (or `groupHandoff` target) → wake only targeted members, `attention: "mentioned"`.
     * 2. User `@all` / `@全体成员` → wake all active members, `attention: "all"` (bots cannot `@all`).
     * 3. No mentions + user sender → steer active bots + ambient-route idle members, `attention: "ambient"`.
     * 4. No mentions + bot sender → wake none (prevents ambient bot-broadcast storms).
     */
    private scheduleWakeups(
        group: BotGroupProfile,
        members: readonly BotProfile[],
        trigger: BotGroupMessage,
        crossGroupHops = 0,
        causalTag?: string,
    ): void {
        const senderBotId = trigger.sender.kind === "bot" ? trigger.sender.id : undefined;
        let targets: BotProfile[] = [];
        let attention: BotGroupAttention = "ambient";

        const explicitIds = trigger.mentions.botIds.filter((id) => id !== senderBotId);
        if (explicitIds.length > 0) {
            const set = new Set(explicitIds);
            targets = members.filter((m) => set.has(m.id));
            attention = "mentioned";
        } else if (trigger.mentions.all && trigger.sender.kind === "user") {
            targets = members.filter((m) => m.id !== senderBotId);
            attention = "all";
        } else if (trigger.sender.kind === "user") {
            targets = [...members];
            attention = "ambient";
        } else {
            return;
        }

        if (targets.length === 0) return;

        // Hard relay loop guard for bot-originated messages.
        if (trigger.sender.kind === "bot") {
            if (group.autoRelayPaused || this.relayGate.isLatched(group.id)) return;
            if (trigger.relayDepth >= group.relayLimit) {
                this.trackTask(
                    this.latchRelayLimit(group.id, trigger.relayDepth).catch((err) =>
                        log.warn(`failed to emit relay notice: ${String(err)}`),
                    ),
                );
                return;
            }
        }

        const scheduledGen = this.generations.get(group.id) ?? 0;
        const router = attention === "ambient" ? this.deps.routeAmbientMembers : undefined;
        if (router) {
            // Active members already received a mid-turn steer above; enqueue
            // them directly as a fallback in case steer was cancelled at the
            // end of their turn, and route only the remaining idle members.
            const activeMap = this.activeTurns.get(group.id);
            const activeTargets = activeMap ? members.filter((m) => activeMap.has(m.id)) : [];
            const idleMembers = activeMap ? members.filter((m) => !activeMap.has(m.id)) : members;
            if (activeTargets.length > 0) {
                this.wakeMembers(
                    group,
                    activeTargets,
                    attention,
                    trigger,
                    scheduledGen,
                    crossGroupHops,
                    causalTag,
                );
            }
            if (idleMembers.length === 0) return;
            // Lite-model router: decide which (0–2) idle members should actually
            // answer instead of waking everyone. A router failure keeps the
            // pre-router behavior (wake all idle) — routing is an optimization,
            // never a correctness dependency.
            const recentMessages = this.store.readHistory(group.id, { limit: 10 }).messages;
            this.waveTracker.beginTask(causalTag);
            const task = (async () => {
                try {
                    let pickedIds: readonly string[] | undefined;
                    try {
                        pickedIds = await router({
                            group,
                            members: idleMembers,
                            recentMessages,
                        });
                    } catch (err) {
                        log.warn(`ambient router failed (${group.id}): ${String(err)}`);
                    }
                    if ((this.generations.get(group.id) ?? 0) !== scheduledGen) return;
                    const picked = pickedIds
                        ? idleMembers.filter((m) => pickedIds.includes(m.id))
                        : idleMembers;
                    this.wakeMembers(
                        group,
                        picked,
                        attention,
                        trigger,
                        scheduledGen,
                        crossGroupHops,
                        causalTag,
                    );
                } finally {
                    this.finishWaveTask(causalTag);
                }
            })();
            this.trackTask(task);
            return;
        }
        this.wakeMembers(
            group,
            targets,
            attention,
            trigger,
            scheduledGen,
            crossGroupHops,
            causalTag,
        );
    }

    /** Enqueue one member turn per target on its per-(group, bot) serial chain. */
    private wakeMembers(
        group: BotGroupProfile,
        targets: readonly BotProfile[],
        attention: BotGroupAttention,
        trigger: BotGroupMessage,
        scheduledGen: number,
        crossGroupHops: number,
        causalTag: string | undefined,
    ): void {
        const isBotRelay = trigger.sender.kind === "bot";
        const scheduledRelayEpoch = this.relayGate.epoch(group.id);
        for (const target of targets) {
            const memberKey = `${group.id}:${target.id}`;
            // Snapshot the per-member generation at enqueue time: a later
            // single-member abort bumps it and cancels everything this group
            // has queued for that member.
            const scheduledMemberGen = this.memberGenerations.get(memberKey) ?? 0;
            const chain = this.memberQueue(group.id, target.id);
            this.waveTracker.recordTargetMember(causalTag, target.id);
            this.waveTracker.beginTask(causalTag);
            const task = chain
                .run(async () => {
                    if ((this.generations.get(group.id) ?? 0) !== scheduledGen) return;
                    if ((this.memberGenerations.get(memberKey) ?? 0) !== scheduledMemberGen) {
                        return;
                    }
                    if (
                        isBotRelay &&
                        this.relayGate.isBotRelayStale(group.id, scheduledRelayEpoch)
                    ) {
                        return;
                    }
                    await this.runMemberTurn(
                        group.id,
                        target,
                        attention,
                        trigger,
                        scheduledGen,
                        scheduledRelayEpoch,
                        crossGroupHops,
                        causalTag,
                    );
                })
                .catch((err) => {
                    log.warn(`bot group wakeup failed (${group.id}/${target.id}): ${String(err)}`);
                })
                .finally(() => {
                    this.finishWaveTask(causalTag);
                });
            this.trackTask(task);
        }
    }

    private async runMemberTurn(
        groupId: string,
        bot: BotProfile,
        attention: BotGroupAttention,
        trigger: BotGroupMessage,
        scheduledGen: number,
        scheduledRelayEpoch: number,
        crossGroupHops: number,
        causalTag?: string,
    ): Promise<void> {
        const group = this.store.getProfileSync(groupId);
        if (!group?.memberBotIds.includes(bot.id)) return;
        const hadSession = Boolean(this.store.readMembersState(groupId)[bot.id]?.sessionId);
        const memberState = await this.store.ensureMemberState(groupId, bot.id);
        if (!hadSession) {
            this.deps.emitGroupUpdated({ reason: "updated", groupId });
        }
        const isBotRelay = trigger.sender.kind === "bot";

        const controller = new AbortController();
        let activeSet = this.activeAborts.get(groupId);
        if (!activeSet) {
            activeSet = new Set();
            this.activeAborts.set(groupId, activeSet);
        }
        const entry = { botId: bot.id, controller };
        activeSet.add(entry);

        const release = await this.gate.acquire();
        try {
            if (
                controller.signal.aborted ||
                (this.generations.get(groupId) ?? 0) !== scheduledGen
            ) {
                this.deps.emitMemberStatus({ groupId, botId: bot.id, state: "idle" });
                return;
            }
            // Re-check latch/epoch after acquiring the gate so relays queued
            // behind the concurrency slot exit immediately once latched/paused.
            if (isBotRelay && this.relayGate.isBotRelayStale(groupId, scheduledRelayEpoch)) {
                return;
            }
            // Read the unread delta AFTER holding the concurrency slot so turns that
            // waited behind the gate see sibling replies published in the meantime
            // and inherit their causal relayDepth.
            const latestMemberState = this.store.readMembersState(groupId)[bot.id] ?? memberState;
            const { messages: rawDelta, omittedCount } = this.store.sliceMessagesAfterWithMeta(
                groupId,
                latestMemberState.lastDeliveredMsgId,
            );
            if (rawDelta.length === 0) return;
            const delta = filterSelfBotMessages(rawDelta, bot.id);
            const initialCursorMsgId = rawDelta[rawDelta.length - 1].msgId;
            let consumedThroughMsgId = initialCursorMsgId;
            if (delta.length === 0) {
                await this.store.advanceMemberCursor(groupId, bot.id, consumedThroughMsgId);
                return;
            }

            // Register activeTurn synchronously in the same tick as rawDelta
            // snapshot (before any async attachment reads) so no message can
            // slip between the snapshot and steer registration.
            const activeTurn: ActiveMemberTurn = {
                botId: bot.id,
                sessionId: memberState.sessionId,
                steeredEntries: [],
                steerPending: [],
            };
            let turnMap = this.activeTurns.get(groupId);
            if (!turnMap) {
                turnMap = new Map();
                this.activeTurns.set(groupId, turnMap);
            }
            turnMap.set(bot.id, activeTurn);

            let draftCoalescer: ReturnType<typeof createDraftDeltaCoalescer> | undefined;
            let result: BotTurnResult;
            let effectiveTriggerDepth = trigger.relayDepth;
            let externallyInfluenced = false;
            const turnGroup = this.store.getProfileSync(groupId) ?? group;
            try {
                // The trigger only schedules the turn; the model consumes every
                // message that arrived while this turn waited for its lane or a
                // concurrency slot. Derive trust from that complete input set so a
                // trusted trigger cannot launder a later external instruction.
                const untrustedInput =
                    trigger.externallyInfluenced === true ||
                    trigger.sender.origin === "im-bridge" ||
                    delta.some(
                        (message) =>
                            message.externallyInfluenced === true ||
                            message.sender.origin === "im-bridge",
                    );
                externallyInfluenced = untrustedInput && turnGroup.allowExternalWrites !== true;
                const newest = delta[delta.length - 1];
                effectiveTriggerDepth = resolveEffectiveTriggerDepth(trigger, delta);
                const members = this.activeMembersOf(turnGroup);
                const recentHistory = this.store.readHistory(groupId, { limit: 40 }).messages;
                const waveCtx = extractWaveContext(
                    recentHistory,
                    bot.id,
                    trigger,
                    turnGroup.allowExternalWrites === true,
                );
                const memberTurnCount = this.relayGate.recordMemberTurn(
                    groupId,
                    bot.id,
                    scheduledRelayEpoch,
                );
                const finalRelayTurn = this.relayGate.isFinalRelayTurn(
                    turnGroup,
                    members,
                    bot.id,
                    effectiveTriggerDepth,
                );
                const evaluateHandoff = (params: {
                    readonly toHandles: readonly string[];
                    readonly task: string;
                }) => {
                    const liveGroup = this.store.getProfileSync(groupId) ?? turnGroup;
                    return evaluateGroupHandoffRequest({
                        toHandles: params.toHandles,
                        task: params.task,
                        selfBotId: bot.id,
                        group: liveGroup,
                        members: this.activeMembersOf(liveGroup),
                        effectiveDepth: effectiveTriggerDepth,
                        scheduledEpoch: scheduledRelayEpoch,
                        relayGate: this.relayGate,
                    });
                };

                // Cancel any pending error auto-reset only once this turn is actually
                // starting (so an empty-delta / stale-relay return never strands `error`).
                this.clearErrorTimer(groupId, bot.id);
                // "thinking" only becomes honest once the concurrency slot is held —
                // before acquire() the member is queued behind others, and claiming to
                // think early misrepresents both progress and cost.
                this.deps.emitMemberStatus({
                    groupId,
                    botId: bot.id,
                    state: "thinking",
                    attention,
                });
                const senderLabel = `Group · ${turnGroup.name}`;
                const triggerImages = await extractTriggerImages(delta);
                draftCoalescer = createDraftDeltaCoalescer(
                    DRAFT_DELTA_COALESCE_MS,
                    (draftDelta) => {
                        this.deps.emitMemberStatus({
                            groupId,
                            botId: bot.id,
                            state: "speaking",
                            attention,
                            draftDelta,
                        });
                    },
                );
                result = await this.deps.executor.runGroupTurn({
                    botId: bot.id,
                    sessionId: memberState.sessionId,
                    promptText: formatGroupDeltaPrompt(
                        delta,
                        omittedCount > 0 ? { omittedCatchupCount: omittedCount } : undefined,
                    ),
                    onActiveTool: (tool) => {
                        draftCoalescer?.flush();
                        this.deps.emitMemberStatus({
                            groupId,
                            botId: bot.id,
                            state: "thinking",
                            attention,
                            activeTool: tool,
                        });
                    },
                    ...(triggerImages ? { images: triggerImages } : {}),
                    senderLabel,
                    sentAt: newest.createdAt,
                    uiLocale: this.lastLocales.get(groupId),
                    groupContext: {
                        groupId: turnGroup.id,
                        groupName: turnGroup.name,
                        groupDescription: turnGroup.description || undefined,
                        botId: bot.id,
                        attention,
                        relayDepth: effectiveTriggerDepth,
                        relayLimit: turnGroup.relayLimit,
                        crossGroupHops,
                        ...(causalTag ? { causalTag } : {}),
                        ...(externallyInfluenced ? { externallyInfluenced: true } : {}),
                        triggeredBy: waveCtx.triggeredBy,
                        ...(waveCtx.userGoal ? { userGoal: waveCtx.userGoal } : {}),
                        ...(waveCtx.userGoalUntrusted ? { userGoalUntrusted: true } : {}),
                        ...(waveCtx.waveChain.length > 0 ? { waveChain: waveCtx.waveChain } : {}),
                        ...(waveCtx.handoffTask ? { handoffTask: waveCtx.handoffTask } : {}),
                        memberTurnCount,
                        maxMemberTurnsPerWave: MAX_MEMBER_TURNS_PER_WAVE,
                        finalRelayTurn,
                        evaluateHandoff,
                        sharedWorkspace: {
                            path: botGroupWorkspaceSubdir(turnGroup.id),
                            canWrite:
                                canWriteGroupSharedWorkspace(bot.toolsPolicy) &&
                                !externallyInfluenced,
                        },
                        members: members.map((m) => ({
                            id: m.id,
                            name: m.name,
                            handle: m.handle,
                        })),
                    },
                    // Ambient turns wait until completion so a `groupNoReply` silence never flickers on screen.
                    onDraftDelta:
                        attention === "ambient"
                            ? undefined
                            : (deltaChunk) => draftCoalescer?.push(deltaChunk),
                    signal: controller.signal,
                });
                if (!controller.signal.aborted) {
                    draftCoalescer.flush();
                }
            } finally {
                draftCoalescer?.cancel();
                const currentMap = this.activeTurns.get(groupId);
                if (currentMap?.get(bot.id) === activeTurn) {
                    currentMap.delete(bot.id);
                    if (currentMap.size === 0) this.activeTurns.delete(groupId);
                }
                if (activeTurn.steerPending.length > 0) {
                    await Promise.allSettled(activeTurn.steerPending);
                }
                const cancelFn = this.deps.executor.cancelGroupSteer;
                if (cancelFn && activeTurn.steeredEntries.length > 0) {
                    const consumedSteeredIds = new Set<string>();
                    for (const steered of activeTurn.steeredEntries) {
                        try {
                            const outcome = await cancelFn({
                                botId: bot.id,
                                sessionId: memberState.sessionId,
                                entryId: steered.entryId,
                            });
                            if (outcome === "already_consumed") {
                                consumedSteeredIds.add(steered.msgId);
                            }
                        } catch (err) {
                            log.warn(
                                `failed to reconcile steered entry (${groupId}/${bot.id}/${steered.entryId}): ${String(err)}`,
                            );
                        }
                    }
                    // Advance only across the contiguous timeline prefix after
                    // initialCursorMsgId (stopping at the first unconsumed,
                    // untrusted, cancelled, or not_found message).
                    if (consumedSteeredIds.size > 0) {
                        const afterInitial = this.store.sliceMessagesAfter(
                            groupId,
                            initialCursorMsgId,
                        );
                        for (const msg of afterInitial) {
                            const isSelf = msg.sender.kind === "bot" && msg.sender.id === bot.id;
                            if (isSelf || consumedSteeredIds.has(msg.msgId)) {
                                consumedThroughMsgId = msg.msgId;
                            } else {
                                break;
                            }
                        }
                    }
                }
            }

            if (
                controller.signal.aborted ||
                (this.generations.get(groupId) ?? 0) !== scheduledGen
            ) {
                // Aborted before completion: leave cursor untouched so the next wake-up recovers the delta.
                this.deps.emitMemberStatus({ groupId, botId: bot.id, state: "idle" });
                return;
            }

            if (result.noReply || result.text.trim().length === 0) {
                // Intentionally silent after consuming the delta: advance cursor past delivered messages.
                await this.store.advanceMemberCursor(groupId, bot.id, consumedThroughMsgId);
                this.deps.emitMemberStatus({ groupId, botId: bot.id, state: "idle" });
                return;
            }

            const replyText = result.text.trim();
            const latestGroup = this.store.getProfileSync(groupId) ?? turnGroup;
            const latestMembers = this.activeMembersOf(latestGroup);
            const handoffs = normalizeTurnHandoffs(result.handoffs, latestMembers, bot.id);
            const nextRelayDepth = effectiveTriggerDepth + 1;
            const gate = this.relayGate.evaluate({
                group: latestGroup,
                memberCount: latestMembers.length,
                hasRelayTargets: handoffs.length > 0,
                effectiveDepth: nextRelayDepth,
                maxCrossGroupHops: MAX_CROSS_GROUP_HOPS,
                scheduledEpoch: scheduledRelayEpoch,
            });
            // Persist handoffs and mention chips only when wake-ups will actually
            // be scheduled, so UI and IM mirrors never show a dead handoff.
            const effectiveHandoffs = gate.shouldScheduleWakeups ? handoffs : [];
            const replyMentions = { all: false, botIds: effectiveHandoffs.map((h) => h.botId) };

            const persisted = await this.store.appendMessage({
                groupId,
                sender: { kind: "bot", id: bot.id, name: bot.name, handle: bot.handle },
                content: replyText,
                mentions: replyMentions,
                ...(effectiveHandoffs.length > 0 ? { handoffs: effectiveHandoffs } : {}),
                relayDepth: nextRelayDepth,
                ...(gate.relayTruncated ? { relayTruncated: true } : {}),
                ...(externallyInfluenced ? { externallyInfluenced: true } : {}),
            });
            if (effectiveHandoffs.length > 0) {
                this.relayGate.recordRelayTurn(groupId, scheduledRelayEpoch);
            }
            // Advance only to the last message this turn actually consumed (never
            // jumping over concurrent sibling or user messages to `persisted.msgId`).
            await this.store.advanceMemberCursor(groupId, bot.id, consumedThroughMsgId);

            this.deps.emitMemberStatus({ groupId, botId: bot.id, state: "idle" });
            this.waveTracker.recordReply(causalTag, persisted);
            this.deps.emitGroupMessage({ message: persisted }, causalTag);
            this.steerActiveTurns(groupId, persisted, bot.id);

            if (gate.sameGroupTruncated) {
                this.waveTracker.markRelayTruncated(causalTag);
                await this.latchRelayLimit(groupId, nextRelayDepth);
            } else if (gate.shouldScheduleWakeups) {
                this.scheduleWakeups(
                    latestGroup,
                    latestMembers,
                    persisted,
                    crossGroupHops,
                    causalTag,
                );
            }
        } catch (err) {
            const message = err instanceof Error ? err.message : String(err);
            log.warn(`bot group turn failed (${groupId}/${bot.id}): ${message}`);
            this.deps.emitMemberStatus({
                groupId,
                botId: bot.id,
                state: "error",
                error: message,
            });
            // Auto-reset error indicator back to idle after a short display window so UI never stays stuck.
            const key = `${groupId}:${bot.id}`;
            this.clearErrorTimer(groupId, bot.id);
            const timer = setTimeout(() => {
                this.errorResetTimers.delete(key);
                this.deps.emitMemberStatus({ groupId, botId: bot.id, state: "idle" });
            }, ERROR_STATUS_RESET_MS);
            timer.unref();
            this.errorResetTimers.set(key, timer);
        } finally {
            release();
            activeSet.delete(entry);
            if (activeSet.size === 0) this.activeAborts.delete(groupId);
        }
    }

    private enrichGroup(group: BotGroupProfile): BotGroupProfile {
        const membersState = this.store.readMembersState(group.id);
        const memberSessionIds: Record<string, SessionId> = {};
        for (const botId of group.memberBotIds) {
            const sessionId = membersState[botId]?.sessionId;
            if (sessionId) memberSessionIds[botId] = sessionId;
        }
        return Object.keys(memberSessionIds).length > 0 ? { ...group, memberSessionIds } : group;
    }

    private abortGroup(groupId: string, botId?: string): BotGroupsAbortResult {
        this.store.get(groupId);
        if (botId) {
            // Single-member abort: cancel the running turn, invalidate queued
            // wakeups for that member, mark active group waves as aborted so
            // empty settlements do not misreport silence, and report it idle.
            const memberKey = `${groupId}:${botId}`;
            this.memberGenerations.set(memberKey, (this.memberGenerations.get(memberKey) ?? 0) + 1);
            for (const settled of this.waveTracker.markMemberAborted(groupId, botId)) {
                this.dispatchWaveSettlement(settled);
            }
            const set = this.activeAborts.get(groupId);
            let aborted = false;
            if (set) {
                for (const entry of set) {
                    if (entry.botId === botId) {
                        entry.controller.abort();
                        aborted = true;
                    }
                }
            }
            if (aborted) {
                this.deps.emitMemberStatus({ groupId, botId, state: "idle" });
            }
            return { groupId, abortedBots: aborted ? 1 : 0 };
        }
        this.generations.set(groupId, (this.generations.get(groupId) ?? 0) + 1);
        for (const settled of this.waveTracker.markAbortedForGroup(groupId)) {
            this.dispatchWaveSettlement(settled);
        }
        const set = this.activeAborts.get(groupId);
        const abortedBots = set?.size ?? 0;
        if (set) {
            for (const entry of set) entry.controller.abort();
        }
        return { groupId, abortedBots };
    }

    /**
     * Append a host-authored system notice to a group timeline without waking
     * any member — used to deliver async task results (background delegation,
     * peer-DM settlements) back into the group that spawned them.
     */
    async appendSystemNotice(groupId: string, content: string): Promise<void> {
        this.store.get(groupId);
        const notice = await this.store.appendMessage({
            groupId,
            sender: { kind: "system", id: "system", name: "System" },
            content,
            mentions: { all: false, botIds: [] },
            relayDepth: 0,
        });
        this.deps.emitGroupMessage({ message: notice });
    }

    /** Reverse-lookup the group whose member session owns `sessionId`. */
    groupIdForMemberSession(sessionId: SessionId): string | undefined {
        for (const group of this.store.list()) {
            const states = this.store.readMembersState(group.id);
            for (const state of Object.values(states)) {
                if (state.sessionId === sessionId) return group.id;
            }
        }
        return undefined;
    }
}
