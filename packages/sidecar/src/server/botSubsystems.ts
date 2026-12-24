/**
 * Composition root for the sidecar's bot cluster subsystem (`bots.*`,
 * `botGroups.*`, `botTemplates.*`, `botChannels.*`), living in `server/` so
 * the `bots/` domain layer does not import server-layer types.
 */

import { existsSync, mkdirSync } from "node:fs";
import { join, resolve } from "node:path";
import {
    BOT_CWD_PREFIX,
    type BotLiveState,
    type BotProfile,
    type BotStatusOrigin,
    IM_CWD_PREFIX,
    type ImConversationEntry,
    MASTER_BOT_ID,
    makeBotCwd,
    type SessionId,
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
    formatDelegationSettlementNotice,
} from "../bots/botDelegationService.ts";
import {
    type BotDirectMessageSettlement,
    type BotGroupControl,
    BotGroupCoordinator,
    createRuntimeBotTurnExecutor,
} from "../bots/botGroupCoordinator.ts";
import { botGroupsRoot, isBotGroupSessionId } from "../bots/botGroupPaths.ts";
import { BotGroupStore } from "../bots/botGroupStore.ts";
import { botsRoot, isImBridgeSessionId } from "../bots/botPaths.ts";
import type { BotTemplateControl } from "../bots/botTemplateStore.ts";
import { withBotTurnGovernance } from "../bots/botTurnContext.ts";
import { isMasterBot } from "../bots/masterAccessPolicy.ts";
import type { ChannelInboundMessage } from "../channels/types.ts";
import { tacoHome } from "../config/tacoHome.ts";
import type { InboxBatch } from "../inbox/inboxTypes.ts";
import { createLogger } from "../lib/logger.ts";
import type { ThinkingLevel } from "../runtime/pi/types.ts";
import type { JobsControl } from "../runtime/serverRpcSurface.ts";
import type { WorkspaceRuntime } from "../runtime/workspace.ts";
import { type BotClusterToolBridge, withBotDirectRelayDepth } from "../tools/botClusterTools.ts";
import type { QueueInboundWork } from "../work/workService.ts";
import type { WorkspaceAssociationStore } from "../workspace/associationStore.ts";
import { OpenedWorkspacesStore } from "../workspace/openedWorkspacesStore.ts";
import type { ServerBroadcasts } from "./serverBroadcasts.ts";
import type { WorkspaceRegistry } from "./workspaceRegistry.ts";

const log = createLogger("bots:subsystems");

/**
 * Map a harness session event onto a `BotLiveState` transition for non-group bot
 * sessions. Matches `@taco-ai/pi-harness` `run_end` shape (`status` + `error.message`).
 */
export function mapBotSessionEventToState(
    rawEvent: unknown,
): { readonly state: BotLiveState; readonly error?: string } | undefined {
    const evt = rawEvent as
        | {
              type?: string;
              status?: string;
              error?: { message?: string } | string;
              assistantMessageEvent?: { type?: string };
          }
        | undefined;
    if (!evt?.type) return undefined;
    if (evt.type === "run_start") {
        return { state: "thinking" };
    }
    if (evt.type === "message_update" && evt.assistantMessageEvent?.type === "text_delta") {
        return { state: "speaking" };
    }
    if (evt.type === "run_end") {
        if (evt.status === "failed") {
            const msg =
                typeof evt.error === "string"
                    ? evt.error
                    : typeof evt.error?.message === "string"
                      ? evt.error.message
                      : undefined;
            return msg !== undefined ? { state: "error", error: msg } : { state: "error" };
        }
        return { state: "idle" };
    }
    return undefined;
}

export interface BotSubsystems {
    readonly bots: BotControl;
    readonly botGroups: BotGroupControl;
    readonly botTemplates: BotTemplateControl;
    readonly botChannels: BotChannelsControl;
    getProfileSync(botId: string): BotProfile | undefined;
    createToolBridge(botId: string): BotClusterToolBridge;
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
    /** Route an inbound IM message when a channel ↔ bot/group binding matches; undefined keeps default `im://`. */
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
    readonly listKnownConversations?: () => readonly ImConversationEntry[];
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

    const resolveMasterWorkspaceRoots = (): string[] => {
        // Master Bot's writable associated roots are strictly safe local project workspaces
        // (never `$TACO_HOME/bots`, `bot-groups`, or `sessions/im`, which hold policies & keys).
        return resolveMasterLocalWorkspaceRoots();
    };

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
    // Live membership: joining a group grants its shared workspace, leaving or
    // deleting the group revokes it — no persisted per-bot grant to synchronize.
    const resolveBotGroupWorkspaceRoots = (botId: string): string[] =>
        groupStoreForRoots.sharedWorkspaceRootsForBot(botId);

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
        onBackgroundSettled: async ({ sourceBotId, sourceSessionId, result }) => {
            if (!sourceSessionId) return;
            if (isBotGroupSessionId(sourceSessionId)) {
                // Background task spawned from a group turn: deliver the
                // settlement back into that group's timeline (as a system
                // notice that wakes no one) instead of dropping it.
                const coordinator = groupCoordinator;
                const groupId = coordinator?.groupIdForMemberSession(sourceSessionId);
                if (!coordinator || !groupId) return;
                try {
                    await coordinator.appendSystemNotice(
                        groupId,
                        `[Background task · @${sourceBotId}] ${formatDelegationSettlementNotice(result)}`,
                    );
                } catch (err) {
                    log.warn(
                        `failed to deliver background settlement (${result.workId}) to group ${groupId}: ${String(err)}`,
                    );
                }
                return;
            }
            try {
                const botRuntime = await deps.ensureWorkspace(makeBotCwd(sourceBotId));
                const attached = await botRuntime.attach(sourceSessionId);
                const notice = formatDelegationSettlementNotice(result);
                await withBotTurnGovernance({ origin: "delegation", botId: sourceBotId }, () =>
                    attached.prompt(notice),
                );
            } catch (err) {
                log.warn(
                    `failed to deliver background delegation notice (${result.workId}) to bot ${sourceBotId}: ${String(err)}`,
                );
            }
        },
    });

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
            // Routed on the Master bot's workspace model registry; a missing
            // lite model makes the router return undefined (wake everyone).
            try {
                const ws = await deps.ensureWorkspace(makeBotCwd(MASTER_BOT_ID));
                return await routeAmbientMembersWithLiteModel(ws.models, input);
            } catch (err) {
                log.warn(`ambient router unavailable: ${String(err)}`);
                return undefined;
            }
        },
        onDirectMessageSettled: async (settlement: BotDirectMessageSettlement) => {
            if (settlement.sourceSessionId && isBotGroupSessionId(settlement.sourceSessionId)) {
                // Async peer task spawned from a group turn: deliver the
                // outcome back into that group's timeline instead of dropping it.
                const coordinator = groupCoordinator;
                const groupId = coordinator?.groupIdForMemberSession(settlement.sourceSessionId);
                if (!coordinator || !groupId) return;
                const excerpt = settlement.replyText
                    ? settlement.replyText.length > 400
                        ? `${settlement.replyText.slice(0, 400)}…`
                        : settlement.replyText
                    : undefined;
                const lines = [
                    `[Peer task · @${settlement.targetHandle}] Status: ${settlement.status}${settlement.workId ? ` (Work: ${settlement.workId})` : ""}`,
                    ...(settlement.error ? [`Error: ${settlement.error}`] : []),
                    ...(excerpt ? ["", excerpt] : []),
                ];
                try {
                    await coordinator.appendSystemNotice(groupId, lines.join("\n"));
                } catch (err) {
                    log.warn(
                        `failed to deliver peer settlement to group ${groupId} (${settlement.targetBotId} -> ${settlement.sourceBotId}): ${String(err)}`,
                    );
                }
                return;
            }
            if (!settlement.sourceSessionId) return;
            const excerpt = settlement.replyText
                ? settlement.replyText.length > 1200
                    ? `${settlement.replyText.slice(0, 1200)}…`
                    : settlement.replyText
                : undefined;
            const lines = [
                `[Peer DM update from ${settlement.targetName} (@${settlement.targetHandle})]`,
                `Status: ${settlement.status}${settlement.workId ? ` (Work: ${settlement.workId})` : ""}`,
                `Peer session: ${settlement.targetSessionId}`,
                ...(settlement.error ? [`Error: ${settlement.error}`] : []),
                ...(excerpt ? ["", excerpt] : []),
            ];
            try {
                const botRuntime = await deps.ensureWorkspace(makeBotCwd(settlement.sourceBotId));
                const attached = await botRuntime.attach(settlement.sourceSessionId);
                await withBotTurnGovernance(
                    {
                        origin: "bot-dm",
                        botId: settlement.sourceBotId,
                        ...(settlement.externallyInfluenced ? { externallyInfluenced: true } : {}),
                    },
                    () =>
                        withBotDirectRelayDepth(settlement.relayDepth, () =>
                            attached.prompt(lines.join("\n")),
                        ),
                );
            } catch (err) {
                log.warn(
                    `failed to deliver peer DM settlement (${settlement.targetBotId} -> ${settlement.sourceBotId}): ${String(err)}`,
                );
            }
        },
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
    return {
        bots: botCoordinator.control,
        botGroups: activeGroupCoordinator.control,
        botTemplates,
        botChannels: bridge.control,
        getProfileSync: (botId) => botCoordinator.getProfileSync(botId),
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
                getWorkStatus: async (workId) => {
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
                cancelWork: async (workId) => {
                    const work = deps.getWork?.();
                    if (!work?.get || !work.cancel) return undefined;
                    const res = await work.get(workId);
                    if (!res.work) return undefined;
                    const outcome = await work.cancel(workId, res.work.attemptId ?? "");
                    return { workId, cancelled: outcome.newlyRequested, status: outcome.outcome };
                },
                isChannelOutboundAllowed: () =>
                    botCoordinator.getProfileSync(botId)?.toolsPolicy.channels?.mode ===
                    "allowlist",
                listAllowedChannelTargets: () => bridge.listAllowedChannelTargets(botId),
                sendToChannel: (params) => bridge.sendOutboundFromBot(botId, params),
                listPeers: () => {
                    const peers = base.listPeers();
                    const liveStates = activityTracker.snapshot();
                    return {
                        ...peers,
                        bots: peers.bots.map((b) => {
                            const profile = botCoordinator.getProfileSync(b.id);
                            const roots = isMasterBot(b.id)
                                ? resolveMasterLocalWorkspaceRoots()
                                : deps.associations.resolve(makeBotCwd(b.id)).roots;
                            return {
                                ...b,
                                liveState: liveStates[b.id],
                                capabilities: profile
                                    ? {
                                          fsTools: profile.toolsPolicy.fsTools,
                                          shell: profile.toolsPolicy.shell,
                                          subagents: profile.toolsPolicy.subagents,
                                      }
                                    : undefined,
                                workspaces: roots.map(
                                    (r) => r.split("/").filter(Boolean).pop() ?? r,
                                ),
                            };
                        }),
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
