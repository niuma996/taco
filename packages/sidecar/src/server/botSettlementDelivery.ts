/**
 * Async settlement delivery callbacks for the sidecar bot subsystem:
 * delivers external caller dispatches (workspace / IM), group-originated
 * background delegations, and peer DM settlements back to their origin sessions.
 */

import { randomUUID } from "node:crypto";
import {
    createRpcRequest,
    ErrorCodes,
    makeBotCwd,
    parseImCwd,
    RPC,
    type RpcCall,
    type SessionId,
    type WorkspaceId,
} from "@taco-ai/protocol";
import { withArtifactOrigin } from "../artifacts/artifactOrigin.ts";
import type { BotChannelRegistryPort } from "../bots/botChannelBridge.ts";
import {
    type BotDelegateToWorkspaceResult,
    formatDelegationGroupNotice,
    formatDelegationSettlementNotice,
} from "../bots/botDelegationService.ts";
import type {
    BotDirectMessageSettlement,
    BotGroupCoordinator,
} from "../bots/botGroupCoordinator.ts";
import { isBotGroupSessionId } from "../bots/botGroupPaths.ts";
import { withBotTurnGovernance } from "../bots/botTurnContext.ts";
import { createLogger } from "../lib/logger.ts";
import { isBusyError } from "../runtime/harness/harnessErrors.ts";
import type { WorkspaceRuntime } from "../runtime/workspace.ts";
import { withInboundMessageMeta } from "../tags/messageMeta.ts";
import { withBotDirectRelayDepth } from "../tools/botClusterTools.ts";
import {
    formatExternalDmSettlementNotice,
    formatPeerDmSettlementNotice,
    formatPeerGroupSettlementNotice,
} from "./botNoticeFormatters.ts";
import type { CommandResponse } from "./rpcTypes.ts";

const log = createLogger("bots:subsystems");

export interface BotSettlementDeliveryDeps {
    readonly ensureWorkspace: (cwd: WorkspaceId) => Promise<WorkspaceRuntime>;
    readonly channels: BotChannelRegistryPort;
    readonly dispatchRpc?: (req: RpcCall) => Promise<CommandResponse>;
    readonly getGroupCoordinator: () => BotGroupCoordinator | undefined;
}

export function createBotSettlementDeliverers(deps: BotSettlementDeliveryDeps) {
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
            // Lightweight fallback when dispatchRpc is absent (e.g. standalone unit tests).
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

    const onBackgroundDelegationSettled = async (event: {
        readonly sourceBotId: string;
        readonly sourceSessionId?: SessionId;
        readonly result: BotDelegateToWorkspaceResult;
    }): Promise<void> => {
        const { sourceBotId, sourceSessionId, result } = event;
        if (!sourceSessionId) return;
        if (isBotGroupSessionId(sourceSessionId)) {
            const coordinator = deps.getGroupCoordinator();
            const groupId = coordinator?.groupIdForMemberSession(sourceSessionId);
            if (!coordinator || !groupId) return;
            try {
                await coordinator.appendSystemNotice(
                    groupId,
                    formatDelegationGroupNotice(sourceBotId, result),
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
    };

    const onDirectMessageSettled = async (
        settlement: BotDirectMessageSettlement,
    ): Promise<void> => {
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
            const coordinator = deps.getGroupCoordinator();
            const groupId = coordinator?.groupIdForMemberSession(settlement.sourceSessionId);
            if (!coordinator || !groupId) return;
            try {
                await coordinator.appendSystemNotice(
                    groupId,
                    formatPeerGroupSettlementNotice(settlement),
                );
            } catch (err) {
                log.warn(
                    `failed to deliver peer settlement to group ${groupId} (${settlement.targetBotId} -> ${settlement.sourceBotId}): ${String(err)}`,
                );
            }
            return;
        }
        if (!settlement.sourceSessionId) return;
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
                        attached.prompt(formatPeerDmSettlementNotice(settlement)),
                    ),
            );
        } catch (err) {
            log.warn(
                `failed to deliver peer DM settlement (${settlement.targetBotId} -> ${settlement.sourceBotId}): ${String(err)}`,
            );
        }
    };

    return {
        deliverCallerSettlement,
        onBackgroundDelegationSettled,
        onDirectMessageSettled,
    };
}
