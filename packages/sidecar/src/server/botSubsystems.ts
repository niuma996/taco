/**
 * Composition root for the sidecar's bot cluster subsystem (`bots.*`,
 * `botGroups.*`, `botTemplates.*`, `botChannels.*`), living in `server/` so
 * the `bots/` domain layer does not import server-layer types.
 */

import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import {
    BOT_CWD_PREFIX,
    type BotLiveState,
    type BotProfile,
    type BotStatusOrigin,
    createRpcRequest,
    deriveImChatType,
    ErrorCodes,
    IM_CWD_PREFIX,
    type ImChatType,
    type ImConversationEntry,
    MASTER_BOT_ID,
    makeBotCwd,
    parseImCwd,
    RPC,
    type RpcCall,
    type SessionId,
    type WorkspaceId,
    type WorktreeBase,
} from "@taco-ai/protocol";
import { withArtifactOrigin } from "../artifacts/artifactOrigin.ts";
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
    type ExternalBotCaller,
    type ExternalGroupWaveSettlement,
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
import { isBusyError } from "../runtime/harness/harnessErrors.ts";
import type { ThinkingLevel } from "../runtime/pi/types.ts";
import type { JobsControl } from "../runtime/serverRpcSurface.ts";
import type { WorkspaceRuntime } from "../runtime/workspace.ts";
import { escapeTagText, tagWrap } from "../tags/builder.ts";
import type { AvailableBotsSnapshot } from "../tags/index.ts";
import { withInboundMessageMeta } from "../tags/messageMeta.ts";
import { type BotClusterToolBridge, withBotDirectRelayDepth } from "../tools/botClusterTools.ts";
import type { QueueInboundWork } from "../work/workService.ts";
import type { WorkspaceAssociationStore } from "../workspace/associationStore.ts";
import { OpenedWorkspacesStore } from "../workspace/openedWorkspacesStore.ts";
import type { WorkspaceScope } from "../workspace/workspaceScope.ts";
import type { CommandResponse } from "./rpcTypes.ts";
import type { ServerBroadcasts } from "./serverBroadcasts.ts";
import type { WorkspaceRegistry } from "./workspaceRegistry.ts";

const log = createLogger("bots:subsystems");

const EXTERNAL_DM_REPLY_MAX_CHARS = 4000;
const EXTERNAL_GROUP_REPLY_MAX_CHARS = 2000;
const EXTERNAL_GROUP_TOTAL_MAX_CHARS = 6000;

export function truncateForNotice(
    text: string,
    maxChars: number,
): { readonly text: string; readonly truncated: boolean } {
    if (text.length <= maxChars) return { text, truncated: false };
    return { text: `${text.slice(0, maxChars)}…`, truncated: true };
}

function formatCallerFromScope(
    scope: Extract<WorkspaceScope, { kind: "local" | "im" }>,
    untrusted: boolean,
): ExternalBotCaller {
    if (scope.kind === "im") {
        const label = scope.route.peerId
            ? `IM · ${scope.route.channelId} · ${scope.route.peerId}`
            : `IM · ${scope.route.channelId}`;
        return {
            kind: "im",
            workspace: scope.key,
            label,
            ...(untrusted ? { untrusted: true } : {}),
        };
    }
    const base = basename(scope.executionCwd) || scope.executionCwd;
    return {
        kind: "workspace",
        workspace: scope.key,
        label: `Workspace · ${base}`,
    };
}

export function formatExternalDmSettlementNotice(settlement: BotDirectMessageSettlement): string {
    const excerpt = settlement.replyText
        ? truncateForNotice(settlement.replyText, EXTERNAL_DM_REPLY_MAX_CHARS)
        : undefined;
    const lines = [
        `Bot ${escapeTagText(settlement.targetName)} (@${settlement.targetHandle}) finished your dispatched task.`,
        `Status: ${settlement.status}${settlement.workId ? ` (Work: ${settlement.workId})` : ""}`,
        `Session: ${settlement.targetSessionId}`,
        ...(settlement.error ? [`Error: ${escapeTagText(settlement.error)}`] : []),
        ...(excerpt ? ["", "Reply:", escapeTagText(excerpt.text)] : []),
        "",
        "Summarize or relay the bot's response to the user.",
    ];
    return tagWrap("bot_dispatch_result", lines.join("\n"), {
        kind: "bot-dm",
        bot: settlement.targetBotId,
        status: settlement.status,
    });
}

export function formatExternalGroupWaveSettlementNotice(
    wave: ExternalGroupWaveSettlement,
    options?: { readonly allowGroupHistory?: boolean },
): string {
    const status = wave.aborted ? "aborted" : "completed";
    const hasAbortedMembers = (wave.abortedBotIds?.length ?? 0) > 0;
    const lines = [
        `Bot group "${escapeTagText(wave.groupName)}" (id: ${wave.groupId}) discussion ${status}.`,
        ...(wave.relayTruncated ? ["Note: automatic relay limit was reached."] : []),
        ...(wave.replies.length > 0 && !wave.aborted && hasAbortedMembers
            ? ["Note: some member turns were cancelled."]
            : []),
    ];
    if (wave.replies.length === 0) {
        lines.push(
            "",
            wave.aborted
                ? "The group discussion was aborted before any member replied."
                : hasAbortedMembers
                  ? "No group members replied (some member turns were cancelled; others chose to stay silent)."
                  : "No group members replied (they chose to stay silent).",
        );
    } else {
        lines.push("", "Replies:");
        let remaining = EXTERNAL_GROUP_TOTAL_MAX_CHARS;
        let anyTruncated = false;
        for (const reply of wave.replies) {
            if (remaining <= 0) {
                anyTruncated = true;
                continue;
            }
            const speaker = reply.botHandle
                ? `${escapeTagText(reply.botName)} (@${reply.botHandle})`
                : escapeTagText(reply.botName);
            const snippet = truncateForNotice(
                reply.content,
                Math.min(EXTERNAL_GROUP_REPLY_MAX_CHARS, remaining),
            );
            if (snippet.truncated) anyTruncated = true;
            remaining -= Math.min(reply.content.length, remaining);
            lines.push(`[${speaker}]: ${escapeTagText(snippet.text)}`);
        }
        if (anyTruncated) {
            lines.push(
                "",
                options?.allowGroupHistory === false
                    ? "Some replies were truncated."
                    : `Some replies were truncated. Call \`groupReadHistory\` with groupId "${wave.groupId}" for full history.`,
            );
        }
    }
    lines.push("", "Summarize the group's conclusions or answers for the user.");
    return tagWrap("bot_dispatch_result", lines.join("\n"), {
        kind: "bot-group",
        group: wave.groupId,
        status,
    });
}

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

    const isImGroupWorkspace = (workspace: WorkspaceId): boolean => {
        const route = parseImCwd(workspace);
        if (!route) return false;
        return (deps.resolveImChatType?.(workspace) ?? deriveImChatType(route)) === "group";
    };

    const isImGroupScope = (scope: Extract<WorkspaceScope, { kind: "local" | "im" }>): boolean =>
        scope.kind === "im" && isImGroupWorkspace(scope.key);

    const deliverCallerSettlement = async (
        workspace: WorkspaceId,
        sessionId: SessionId,
        notice: string,
        senderLabel: string,
    ): Promise<void> => {
        const imRoute = parseImCwd(workspace);
        const bindingId = imRoute
            ? deps.channels.getDeliveryBinding?.(imRoute.channelId)
            : undefined;
        const runWithArtifactOrigin = <T>(fn: () => Promise<T>): Promise<T> =>
            imRoute && bindingId
                ? withArtifactOrigin(
                      { workspace, sessionId, target: { ...imRoute, bindingId } },
                      fn,
                  )
                : fn();
        const withMeta = <T>(fn: () => Promise<T>): Promise<T> =>
            withInboundMessageMeta(
                workspace,
                sessionId,
                { sender: senderLabel, sentAt: Date.now() },
                fn,
            );
        try {
            const dispatchRpc = deps.dispatchRpc;
            if (dispatchRpc) {
                const params = { workspace, sessionId, text: notice };
                const promptViaRpc = () =>
                    withMeta(() =>
                        runWithArtifactOrigin(() =>
                            dispatchRpc(
                                createRpcRequest(
                                    `bot-settlement:${randomUUID()}`,
                                    RPC.sessionPrompt,
                                    params,
                                ),
                            ),
                        ),
                    );
                const resp = await promptViaRpc();
                if (resp.ok) return;
                if (resp.error.code === ErrorCodes.SessionBusy) {
                    // Route through RPC.sessionFollowUp so requireCompactionSettled,
                    // prepareQueuedMessage, and composeForSession (<message_meta>) run.
                    // Note: queued follow-ups join the active turn (text still fans out
                    // to IM via workspacePush, whereas private withArtifactExecution
                    // scopes only fresh sessionPrompt runs).
                    const queued = await withMeta(() =>
                        dispatchRpc(
                            createRpcRequest(
                                `bot-settlement-followup:${randomUUID()}`,
                                RPC.sessionFollowUp,
                                params,
                            ),
                        ),
                    );
                    if (!queued.ok) {
                        log.warn(
                            `failed to queue bot dispatch settlement to ${workspace}/${sessionId}: ${queued.error.code} ${queued.error.message}`,
                        );
                        return;
                    }
                    const mode = (queued.result as { mode?: string } | undefined)?.mode;
                    if (mode === "idle") {
                        const retry = await promptViaRpc();
                        if (!retry.ok) {
                            log.warn(
                                `failed to retry bot dispatch settlement to ${workspace}/${sessionId}: ${retry.error.code} ${retry.error.message}`,
                            );
                        }
                    }
                    return;
                }
                log.warn(
                    `failed to deliver bot dispatch settlement to ${workspace}/${sessionId}: ${resp.error.code} ${resp.error.message}`,
                );
                return;
            }
            // Lightweight fallback when dispatchRpc is absent (e.g. standalone unit tests);
            // bypasses composeForSession, so inboundMessageMeta is not applicable here.
            await runWithArtifactOrigin(async () => {
                const runtime = await deps.ensureWorkspace(workspace);
                const attached = await runtime.attach(sessionId);
                try {
                    await attached.prompt(notice);
                } catch (err) {
                    if (!isBusyError(err)) throw err;
                    await (
                        attached as { prepareQueuedMessage?: () => Promise<void> }
                    ).prepareQueuedMessage?.();
                    const queued = await attached.enqueue("followUp", notice);
                    if (queued.mode === "idle") {
                        await attached.prompt(notice);
                    }
                }
            });
        } catch (err) {
            log.warn(
                `failed to deliver bot dispatch settlement to ${workspace}/${sessionId}: ${String(err)}`,
            );
        }
    };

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
        onExternalGroupWaveSettled: (wave) =>
            deliverCallerSettlement(
                wave.sourceWorkspace,
                wave.sourceSessionId,
                formatExternalGroupWaveSettlementNotice(wave, {
                    allowGroupHistory: !isImGroupWorkspace(wave.sourceWorkspace),
                }),
                `Bot group · ${wave.groupName}`,
            ),
        onDirectMessageSettled: async (settlement: BotDirectMessageSettlement) => {
            if (!settlement.sourceBotId) {
                if (settlement.sourceWorkspace && settlement.sourceSessionId) {
                    await deliverCallerSettlement(
                        settlement.sourceWorkspace,
                        settlement.sourceSessionId,
                        formatExternalDmSettlementNotice(settlement),
                        `${settlement.targetName} (@${settlement.targetHandle})`,
                    );
                }
                return;
            }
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
