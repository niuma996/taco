/**
 * Composition root for the sidecar's bot cluster subsystem (`bots.*`,
 * `botGroups.*`, `botTemplates.*`, `botChannels.*`), living in `server/` so
 * the `bots/` domain layer does not import server-layer types.
 */

import { existsSync, mkdirSync } from "node:fs";
import { join, resolve } from "node:path";
import {
    BOT_CWD_PREFIX,
    type BotProfile,
    type BotStatusOrigin,
    deriveImChatType,
    IM_CWD_PREFIX,
    type ImChatType,
    type ImConversationEntry,
    MASTER_BOT_ID,
    makeBotCwd,
    parseImCwd,
    type RpcCall,
    type SessionId,
    type SupportedLocale,
    type WorkspaceId,
    type WorktreeBase,
} from "@taco-ai/protocol";
import { routeAmbientMembersWithLiteModel } from "../bots/ambientRouter.ts";
import { BotActivityTracker } from "../bots/botActivityTracker.ts";
import {
    BotChannelBridge,
    type BotChannelRegistryPort,
    type BotChannelsControl,
} from "../bots/botChannelBridge.ts";
import { type BotControl, BotCoordinator } from "../bots/botCoordinator.ts";
import {
    BotDelegationService,
    type BotDelegationWorkAdapter,
} from "../bots/botDelegationService.ts";
import {
    type BotGroupControl,
    BotGroupCoordinator,
    createRuntimeBotTurnExecutor,
} from "../bots/botGroupCoordinator.ts";
import { botGroupsRoot, isBotGroupSessionId } from "../bots/botGroupPaths.ts";
import { BotGroupStore } from "../bots/botGroupStore.ts";
import { botsRoot, isImBridgeSessionId } from "../bots/botPaths.ts";
import type { BotTemplateControl } from "../bots/botTemplateStore.ts";
import { isMasterBot } from "../bots/masterAccessPolicy.ts";
import type { ChannelInboundMessage } from "../channels/types.ts";
import { tacoHome } from "../config/tacoHome.ts";
import type { InboxBatch } from "../inbox/inboxTypes.ts";
import { createLogger } from "../lib/logger.ts";
import type { ThinkingLevel } from "../runtime/pi/types.ts";
import type { JobsControl } from "../runtime/serverRpcSurface.ts";
import type { WorkspaceRuntime } from "../runtime/workspace.ts";
import type { AvailableBotsSnapshot } from "../tags/index.ts";
import type { BotClusterToolBridge } from "../tools/botClusterTools.ts";
import type { QueueInboundWork } from "../work/workService.ts";
import type { WorkspaceAssociationStore } from "../workspace/associationStore.ts";
import { OpenedWorkspacesStore } from "../workspace/openedWorkspacesStore.ts";
import type { WorkspaceScope } from "../workspace/workspaceScope.ts";
import {
    formatCallerFromScope,
    formatExternalGroupWaveSettlementNotice,
    mapBotSessionEventToState,
} from "./botNoticeFormatters.ts";
import { createBotSettlementDeliverers } from "./botSettlementDelivery.ts";
import type { CommandResponse } from "./rpcTypes.ts";
import type { ServerBroadcasts } from "./serverBroadcasts.ts";
import type { WorkspaceRegistry } from "./workspaceRegistry.ts";

const log = createLogger("bots:subsystems");

export interface BotSubsystems {
    readonly bots: BotControl;
    readonly botGroups: BotGroupControl;
    readonly botTemplates: BotTemplateControl;
    readonly botChannels: BotChannelsControl;
    getProfileSync(botId: string): BotProfile | undefined;
    getAvailableBotsSnapshot(
        scope?: Extract<WorkspaceScope, { kind: "local" | "im" }>,
    ): AvailableBotsSnapshot;
    createToolBridge(botId: string): BotClusterToolBridge;
    createExternalToolBridge(
        scope: Extract<WorkspaceScope, { kind: "local" | "im" }>,
    ): BotClusterToolBridge;
    /** Effective directory roots for the global Master Bot (all local workspaces + bots + groups + IM). */
    resolveMasterWorkspaceRoots(): string[];
    /** Shared workspace directories of every group the bot currently belongs to (live: membership changes apply on next use). */
    resolveBotGroupWorkspaceRoots(botId: string): string[];
    /** Update the sidecar-owned opened local workspaces inventory (`workspace.reportOpened`). */
    reportOpenedWorkspaces(roots: readonly string[]): Promise<string[]>;
    /** Pre-resolve destination `{ workspace, sessionId }` for bound IM channels to avoid ghost `im://` sessions. */
    resolveInboundChannelRoute(
        message: Pick<ChannelInboundMessage, "channelId" | "peerId" | "chatId">,
    ): { workspace: string; sessionId: string } | undefined;
    /** Route an inbound IM message when a channel <-> bot/group binding matches; undefined keeps default `im://`. */
    handleInboundChannelMessage(
        message: ChannelInboundMessage,
        batch?: Pick<InboxBatch, "batchId" | "memberReceiptIds">,
    ): Promise<{ sessionId: string; failed?: boolean } | undefined>;
    /** Forward a non-group bot workspace session event into the process-wide activity tracker. */
    reportSessionEvent(botId: string, sessionId: SessionId, event: unknown): void;
    /** Forward a non-group bot workspace session error into the process-wide activity tracker. */
    reportSessionError(botId: string, sessionId: SessionId, message: string): void;
    /** Clear any live activity slot for a detached or deleted non-group bot session. */
    reportSessionEnded(botId: string, sessionId: SessionId): void;
    stop(): void;
}

export interface CreateBotSubsystemsDeps {
    readonly workspaces: WorkspaceRegistry;
    readonly associations: WorkspaceAssociationStore;
    readonly ensureWorkspace: (cwd: WorkspaceId) => Promise<WorkspaceRuntime>;
    readonly disposeWorkspace: (cwd: WorkspaceId) => Promise<void>;
    readonly createWorktree?: (
        cwd: string,
        name: string,
        base?: WorktreeBase,
    ) => Promise<{ readonly path: string; readonly branch: string }>;
    readonly removeWorktree?: (cwd: string, path: string) => Promise<void>;
    readonly getWork?: () => BotDelegationWorkAdapter | undefined;
    readonly getJobs?: () => JobsControl | undefined;
    readonly enqueueInboundWork?: (request: QueueInboundWork) => Promise<{ queueId: string }>;
    readonly channels: BotChannelRegistryPort;
    readonly getUiLocale?: () => SupportedLocale | undefined;
    readonly listKnownConversations?: () => readonly ImConversationEntry[];
    readonly resolveImChatType?: (workspace: WorkspaceId) => ImChatType | undefined;
    readonly dispatchRpc?: (req: RpcCall) => Promise<CommandResponse>;
    readonly getFallbackDefaults: () => {
        readonly defaultModel?: string | { readonly id: string };
        readonly defaultProvider?: string;
        readonly defaultThinkingLevel?: ThinkingLevel;
    };
    readonly getBroadcasts: () => Pick<
        ServerBroadcasts,
        | "botsUpdated"
        | "botStatus"
        | "botChannelBindingsUpdated"
        | "botGroupUpdated"
        | "botGroupMessage"
        | "botGroupMemberStatus"
    >;
}

export function createBotSubsystems(deps: CreateBotSubsystemsDeps): BotSubsystems {
    // Ensure managed directories once at startup rather than performing write syscalls
    // inside the per-turn read-only `resolveMasterWorkspaceRoots` thunk.
    const initHome = tacoHome();
    for (const dir of [
        botsRoot(initHome),
        botGroupsRoot(initHome),
        join(initHome, "sessions", "im"),
    ]) {
        mkdirSync(dir, { recursive: true });
    }

    const openedWorkspaces = new OpenedWorkspacesStore();
    const activityTracker = new BotActivityTracker({
        emit: (params) => deps.getBroadcasts().botStatus(params),
    });

    const inferSessionOrigin = (botId: string, sessionId: string): BotStatusOrigin => {
        if (botCoordinator.isOnboardingSession(botId, sessionId)) return "onboarding";
        if (sessionId.startsWith("sched-")) return "scheduled-job";
        if (isImBridgeSessionId(sessionId)) return "im-bridge";
        if (sessionId.startsWith("peer-")) return "peer-dm";
        return "desktop-dm";
    };

    const resolveMasterLocalWorkspaceRoots = (): string[] => {
        const liveLocal = [...deps.workspaces.keys()].filter(
            (key) =>
                !key.startsWith(IM_CWD_PREFIX) &&
                !key.startsWith(BOT_CWD_PREFIX) &&
                existsSync(key),
        );
        const reportedLocal = openedWorkspaces.list();
        const defaultWorkspace = join(tacoHome(), "workspace");
        const associatedWorkspaceKeys = deps.associations.listLocalWorkspaceKeys();
        const seen = new Set<string>();
        const out: string[] = [];
        for (const candidate of [
            ...liveLocal,
            ...reportedLocal,
            ...(existsSync(defaultWorkspace) ? [defaultWorkspace] : []),
            ...associatedWorkspaceKeys,
        ]) {
            if (!existsSync(candidate)) continue;
            const normalized = resolve(candidate);
            if (seen.has(normalized)) continue;
            seen.add(normalized);
            out.push(normalized);
        }
        return out;
    };

    // Master Bot's writable associated roots are strictly safe local project workspaces
    // (never `$TACO_HOME/bots`, `bot-groups`, or `sessions/im`, which hold policies & keys).
    const resolveMasterWorkspaceRoots = (): string[] => resolveMasterLocalWorkspaceRoots();

    let groupCoordinator: BotGroupCoordinator | undefined;
    let channelBridge: BotChannelBridge | undefined;

    const botCoordinator = new BotCoordinator({
        workspaces: deps.workspaces,
        associations: deps.associations,
        ensureWorkspace: deps.ensureWorkspace,
        disposeWorkspace: deps.disposeWorkspace,
        listGroupSessionIds: (botId) => groupCoordinator?.listGroupSessionIds(botId) ?? new Set(),
        onBotDeleted: async (botId) => {
            activityTracker.clear(botId);
            await groupCoordinator?.handleBotDeleted(botId);
            await channelBridge?.handleBotDeleted(botId);
        },
        instantiateDefaultJobs: async (botId, defaultJobs) => {
            const jobs = deps.getJobs?.();
            if (!jobs) {
                log.warn(
                    `scheduler not running; skipping ${defaultJobs.length} defaultJobs for bot ${botId}`,
                );
                return;
            }
            const botCwd = makeBotCwd(botId);
            for (const tplJob of defaultJobs) {
                try {
                    await jobs.create({
                        id: "",
                        name: tplJob.name,
                        schedule: tplJob.schedule,
                        command: "agent.invoke",
                        args: { workspace: botCwd, prompt: tplJob.prompt },
                        enabled: tplJob.enabled ?? false,
                        run_on_startup: tplJob.runOnStartup ?? false,
                        sessionStrategy: tplJob.sessionStrategy ?? "pin",
                        history: [],
                    });
                } catch (err) {
                    log.warn(
                        `failed to create template defaultJob "${tplJob.name}" for bot ${botId}: ${String(err)}`,
                    );
                }
            }
        },
        disableBotJobs: async (botId) => {
            const jobs = deps.getJobs?.();
            if (!jobs) return;
            const botCwd = makeBotCwd(botId);
            const all = await jobs.list();
            for (const job of all) {
                if (
                    job.enabled &&
                    job.command === "agent.invoke" &&
                    job.args.workspace === botCwd
                ) {
                    await jobs.update({ ...job, enabled: false }).catch((err) => {
                        log.warn(
                            `failed to disable scheduled job ${job.id} for archived bot ${botId}: ${String(err)}`,
                        );
                    });
                }
            }
        },
        deleteBotJobs: async (botId) => {
            const jobs = deps.getJobs?.();
            if (!jobs) return;
            const botCwd = makeBotCwd(botId);
            const all = await jobs.list();
            for (const job of all) {
                if (job.command === "agent.invoke" && job.args.workspace === botCwd) {
                    await jobs.delete(job.id).catch((err) => {
                        log.warn(
                            `failed to delete scheduled job ${job.id} for purged bot ${botId}: ${String(err)}`,
                        );
                    });
                }
            }
        },
        resolveMasterWorkspaceRoots,
        getFallbackDefaults: deps.getFallbackDefaults,
        emitBotsUpdated: (params) => deps.getBroadcasts().botsUpdated(params),
        getLiveStates: () => activityTracker.snapshot(),
    });

    const groupStoreForRoots = new BotGroupStore();
    const resolveBotGroupWorkspaceRoots = (botId: string): string[] =>
        groupStoreForRoots.sharedWorkspaceRootsForBot(botId);

    const settlementDeliverers = createBotSettlementDeliverers({
        ensureWorkspace: deps.ensureWorkspace,
        channels: deps.channels,
        dispatchRpc: deps.dispatchRpc,
        getGroupCoordinator: () => groupCoordinator,
    });

    const delegationService = new BotDelegationService({
        getBotProfile: (botId) => botCoordinator.getProfileSync(botId),
        resolveBotAssociatedRoots: (botId) => deps.associations.resolve(makeBotCwd(botId)).roots,
        resolveMasterLocalWorkspaceRoots,
        ensureWorkspace: deps.ensureWorkspace,
        createWorktree: deps.createWorktree,
        removeWorktree: deps.removeWorktree,
        getWork: deps.getWork,
        onDelegationStatus: (botId, workId, state, error) => {
            activityTracker.set({ botId, origin: "delegation", slotId: workId }, state, error);
        },
        onBackgroundSettled: settlementDeliverers.onBackgroundDelegationSettled,
    });

    const isImGroupWorkspace = (workspace: WorkspaceId): boolean => {
        const route = parseImCwd(workspace);
        if (!route) return false;
        return (deps.resolveImChatType?.(workspace) ?? deriveImChatType(route)) === "group";
    };

    const isImGroupScope = (scope: Extract<WorkspaceScope, { kind: "local" | "im" }>): boolean =>
        scope.kind === "im" && isImGroupWorkspace(scope.key);

    groupCoordinator = new BotGroupCoordinator({
        botStore: botCoordinator.store,
        executor: createRuntimeBotTurnExecutor(deps.ensureWorkspace),
        updateBotSelf: async (botId, patch) => {
            const updated = await botCoordinator.control.update({
                botId,
                ...(patch.name !== undefined ? { name: patch.name } : {}),
                ...(patch.description !== undefined ? { description: patch.description } : {}),
                ...(patch.agentsMd !== undefined ? { agentsMd: patch.agentsMd } : {}),
                ...(patch.avatar !== undefined ? { avatar: patch.avatar } : {}),
            });
            return updated.bot;
        },
        emitGroupUpdated: (params) => {
            if (params.reason === "deleted") {
                void channelBridge?.handleGroupDeleted(params.groupId).catch((err) => {
                    log.warn(
                        `failed to prune channel bindings for deleted group ${params.groupId}: ${String(err)}`,
                    );
                });
            }
            deps.getBroadcasts().botGroupUpdated(params);
        },
        emitGroupMessage: (params, causalTag) => {
            channelBridge?.onGroupMessagePublished(
                params.message.groupId,
                params.message,
                causalTag,
            );
            deps.getBroadcasts().botGroupMessage(params);
        },
        emitMemberStatus: (params) => {
            deps.getBroadcasts().botGroupMemberStatus(params);
            activityTracker.set(
                { botId: params.botId, origin: "bot-group", slotId: params.groupId },
                params.state,
                params.error,
            );
        },
        getWork: deps.getWork,
        routeAmbientMembers: async (input) => {
            try {
                const ws = await deps.ensureWorkspace(makeBotCwd(MASTER_BOT_ID));
                return await routeAmbientMembersWithLiteModel(ws.models, input);
            } catch (err) {
                log.warn(`ambient router unavailable: ${String(err)}`);
                return undefined;
            }
        },
        onExternalGroupWaveSettled: (wave) =>
            settlementDeliverers.deliverCallerSettlement(
                wave.sourceWorkspace,
                wave.sourceSessionId,
                formatExternalGroupWaveSettlementNotice(wave, {
                    allowGroupHistory: !isImGroupWorkspace(wave.sourceWorkspace),
                }),
                `Bot group · ${wave.groupName}`,
            ),
        onDirectMessageSettled: settlementDeliverers.onDirectMessageSettled,
    });

    const activeGroupCoordinator = groupCoordinator;
    const bridge = new BotChannelBridge({
        getBotProfile: (botId) => botCoordinator.getProfileSync(botId),
        groupExists: (groupId) => activeGroupCoordinator.hasGroup(groupId),
        ensureWorkspace: deps.ensureWorkspace,
        sendGroupMessage: ({ groupId, text, attachments, causalTag, sender }) =>
            activeGroupCoordinator.sendInternal(
                { groupId, text, ...(attachments ? { attachments } : {}) },
                { causalTag, sender },
            ),
        enqueueInboundWork: deps.enqueueInboundWork,
        channels: deps.channels,
        getUiLocale: deps.getUiLocale,
        listKnownConversations: deps.listKnownConversations,
        emitBindingsUpdated: (params) => deps.getBroadcasts().botChannelBindingsUpdated(params),
    });
    channelBridge = bridge;

    const botTemplates: BotTemplateControl = {
        list: () => ({ templates: botCoordinator.templateStore.list() }),
        saveFromBot: async (params) => ({
            template: await botCoordinator.templateStore.saveFromBot(
                botCoordinator.store,
                params,
                async (botCwd) => {
                    const jobs = deps.getJobs?.();
                    if (!jobs) return [];
                    const all = await jobs.list();
                    return all.filter(
                        (j) => j.command === "agent.invoke" && j.args.workspace === botCwd,
                    );
                },
            ),
        }),
        importDir: async (params) => ({
            template: await botCoordinator.templateStore.importDir(params),
        }),
        delete: (templateId) => botCoordinator.templateStore.delete(templateId),
    };

    const workLedgerHelpers = {
        getWorkStatus: async (workId: string) => {
            const work = deps.getWork?.();
            if (!work?.get) return undefined;
            const res = await work.get(workId);
            const record = res.work;
            if (!record) return undefined;
            return {
                workId: record.workId,
                title: record.title,
                status: record.status,
                kind: record.kind,
                workspace: record.workspace,
                resultText: res.resultText,
                updatedAt: record.updatedAt,
            };
        },
        cancelWork: async (workId: string) => {
            const work = deps.getWork?.();
            if (!work?.get || !work.cancel) return undefined;
            const res = await work.get(workId);
            if (!res.work) return undefined;
            const outcome = await work.cancel(workId, res.work.attemptId ?? "");
            return { workId, cancelled: outcome.newlyRequested, status: outcome.outcome };
        },
    };

    const enrichBots = <
        T extends {
            readonly id: string;
            readonly name: string;
            readonly handle: string;
            readonly description: string;
        },
    >(
        bots: readonly T[],
        options?: {
            readonly includeWorkspaces?: boolean;
            readonly includeCapabilities?: boolean;
        },
    ) => {
        const includeWorkspaces = options?.includeWorkspaces !== false;
        const includeCapabilities = options?.includeCapabilities !== false;
        const liveStates = activityTracker.snapshot();
        return bots.map((b) => {
            const profile = botCoordinator.getProfileSync(b.id);
            const roots = includeWorkspaces
                ? isMasterBot(b.id)
                    ? resolveMasterLocalWorkspaceRoots()
                    : deps.associations.resolve(makeBotCwd(b.id)).roots
                : [];
            return {
                ...b,
                liveState: liveStates[b.id],
                ...(includeCapabilities
                    ? {
                          capabilities: profile
                              ? {
                                    fsTools: profile.toolsPolicy.fsTools,
                                    shell: profile.toolsPolicy.shell,
                                    subagents: profile.toolsPolicy.subagents,
                                }
                              : undefined,
                      }
                    : {}),
                ...(includeWorkspaces
                    ? { workspaces: roots.map((r) => r.split("/").filter(Boolean).pop() ?? r) }
                    : {}),
            };
        });
    };

    return {
        bots: botCoordinator.control,
        botGroups: activeGroupCoordinator.control,
        botTemplates,
        botChannels: bridge.control,
        getProfileSync: (botId) => botCoordinator.getProfileSync(botId),
        getAvailableBotsSnapshot: (scope) => {
            const bots = botCoordinator.store.list();
            const handleById = new Map(bots.map((b) => [b.id, b.handle]));
            const groups = activeGroupCoordinator.listAllGroups();
            const trusted = scope ? !isImGroupScope(scope) : true;
            return {
                bots: bots.map((b) => ({
                    id: b.id,
                    name: b.name,
                    handle: b.handle,
                    description: b.description,
                })),
                groups: groups.map((g) => ({
                    id: g.id,
                    name: g.name,
                    description: g.description,
                    memberHandles: g.memberBotIds
                        .map((id) => handleById.get(id))
                        .filter((h): h is string => typeof h === "string"),
                })),
                allowGroupHistory: trusted,
                allowWorkTools: trusted,
                allowPeerDetails: trusted,
            };
        },
        createExternalToolBridge: (scope) => {
            const isUntrustedGroup = () => isImGroupScope(scope);
            return {
                isExternalCaller: true,
                allowGroupHistory: () => !isUntrustedGroup(),
                allowWorkTools: () => !isUntrustedGroup(),
                allowPeerDetails: () => !isUntrustedGroup(),
                listPeers: () => ({
                    bots: enrichBots(
                        botCoordinator.store.list().map((b) => ({
                            id: b.id,
                            name: b.name,
                            handle: b.handle,
                            description: b.description,
                        })),
                        {
                            includeWorkspaces: !isUntrustedGroup(),
                            includeCapabilities: !isUntrustedGroup(),
                        },
                    ),
                    groups: activeGroupCoordinator.listAllGroups().map((g) => ({
                        id: g.id,
                        name: g.name,
                        description: g.description,
                        memberBotIds: g.memberBotIds,
                    })),
                }),
                sendDirectMessage: ({
                    toBotId,
                    text,
                    title,
                    waitForReply,
                    sourceSessionId,
                    signal,
                }) =>
                    activeGroupCoordinator.sendExternalDirectMessage(
                        formatCallerFromScope(scope, isUntrustedGroup()),
                        toBotId,
                        text,
                        {
                            title,
                            waitForReply,
                            sourceSessionId,
                            signal,
                        },
                    ),
                sendToGroup: ({ groupId, text, sourceSessionId, uiLocale }) =>
                    activeGroupCoordinator.sendExternalToGroup({
                        groupId,
                        text,
                        caller: formatCallerFromScope(scope, isUntrustedGroup()),
                        sourceSessionId,
                        uiLocale,
                    }),
                readGroupHistory: ({ groupId, beforeMsgId, limit }) => {
                    if (isUntrustedGroup()) {
                        throw new Error(
                            "groupReadHistory is not available from external IM group chats",
                        );
                    }
                    return activeGroupCoordinator.readGroupHistoryPublic({
                        groupId,
                        beforeMsgId,
                        limit,
                    });
                },
                getWorkStatus: async (workId) => {
                    if (isUntrustedGroup()) {
                        throw new Error(
                            "botWorkStatus is not available from external IM group chats",
                        );
                    }
                    return workLedgerHelpers.getWorkStatus(workId);
                },
                cancelWork: async (workId) => {
                    if (isUntrustedGroup()) {
                        throw new Error(
                            "botWorkCancel is not available from external IM group chats",
                        );
                    }
                    return workLedgerHelpers.cancelWork(workId);
                },
            };
        },
        createToolBridge: (botId) => {
            const base = activeGroupCoordinator.createToolBridge(botId);
            return {
                ...base,
                delegateToWorkspace: (params) =>
                    delegationService.delegate({ ...params, sourceBotId: botId }),
                hasDelegatableWorkspaces: () => {
                    if (botCoordinator.getProfileSync(botId)?.toolsPolicy.fsTools === "deny") {
                        return false;
                    }
                    if (isMasterBot(botId)) return resolveMasterLocalWorkspaceRoots().length > 0;
                    return deps.associations.resolve(makeBotCwd(botId)).roots.length > 0;
                },
                groupCount: () =>
                    activeGroupCoordinator.control
                        .list()
                        .groups.filter((g) => g.memberBotIds.includes(botId)).length,
                ...workLedgerHelpers,
                isChannelOutboundAllowed: () =>
                    botCoordinator.getProfileSync(botId)?.toolsPolicy.channels?.mode ===
                    "allowlist",
                listAllowedChannelTargets: () => bridge.listAllowedChannelTargets(botId),
                sendToChannel: (params) => bridge.sendOutboundFromBot(botId, params),
                listPeers: () => {
                    const peers = base.listPeers();
                    return {
                        ...peers,
                        bots: enrichBots(peers.bots),
                    };
                },
            };
        },
        resolveMasterWorkspaceRoots,
        resolveBotGroupWorkspaceRoots,
        reportOpenedWorkspaces: (roots) => openedWorkspaces.report(roots),
        resolveInboundChannelRoute: (message) => bridge.resolveInboundRoute(message),
        handleInboundChannelMessage: (message, batch) => bridge.handleInbound(message, batch),
        reportSessionEvent: (botId, sessionId, rawEvent) => {
            if (isBotGroupSessionId(sessionId)) return;
            const mapped = mapBotSessionEventToState(rawEvent);
            if (!mapped) return;
            activityTracker.set(
                { botId, origin: inferSessionOrigin(botId, sessionId), slotId: sessionId },
                mapped.state,
                mapped.error,
            );
        },
        reportSessionError: (botId, sessionId, message) => {
            if (isBotGroupSessionId(sessionId)) return;
            activityTracker.set(
                { botId, origin: inferSessionOrigin(botId, sessionId), slotId: sessionId },
                "error",
                message,
            );
        },
        reportSessionEnded: (botId, sessionId) => {
            if (isBotGroupSessionId(sessionId)) return;
            activityTracker.set(
                { botId, origin: inferSessionOrigin(botId, sessionId), slotId: sessionId },
                "idle",
            );
        },
        stop: () => {
            activityTracker.stop();
            delegationService.stop();
            groupCoordinator.stop();
        },
    };
}
