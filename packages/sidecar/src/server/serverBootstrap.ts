/**
 * Subsystem bootstrap factory for SidecarServer.
 *
 * Isolates constructor-time instantiation and cross-subsystem callback wiring
 * from `server.ts` so `SidecarServer` stays focused on lifecycle orchestration
 * and the `ServerRpcSurface` facade.
 */

import { join } from "node:path";
import {
    asWorkspaceId,
    type ChannelStatusEntry,
    PushMethods,
    type RpcCall,
    type SupportedLocale,
    type WorkspaceId,
    type WorktreeBase,
} from "@taco-ai/protocol";
import type { ArtifactChannelSettings } from "../artifacts/artifactChannelSettings.ts";
import { ArtifactDeliverer } from "../artifacts/artifactDelivery.ts";
import type { ArtifactStore } from "../artifacts/artifactStore.ts";
import { ChannelBindBroker } from "../channels/channelBindBroker.ts";
import { ChannelFactory } from "../channels/channelFactory.ts";
import {
    type ChannelTypeRegistry,
    createBuiltinChannelTypeRegistry,
    registerExtensionChannelTypes,
} from "../channels/channelTypeRegistry.ts";
import type { ConversationRouter } from "../channels/conversationRouter.ts";
import {
    hasReadyArtifactChatOverride,
    resolveChannelDefaultFromDocument,
} from "../channels/imWorkspacePolicy.ts";
import type { ImWorkspacePolicyStore } from "../channels/imWorkspacePolicyStore.ts";
import type { ChannelConfig, ChannelRegistry } from "../channels/registry.ts";
import { tacoHome } from "../config/tacoHome.ts";
import type { ExtensionRegistry } from "../extensions/index.ts";
import { InboxStore } from "../inbox/inboxStore.ts";
import type { McpScope } from "../mcp/mcpScope.ts";
import type { ProviderKeyStore } from "../runtime/models/providerKeyStore.ts";
import type { JobsControl, ServerRpcSurface } from "../runtime/serverRpcSurface.ts";
import type { WorkspaceRuntime } from "../runtime/workspace.ts";
import { workRuntimeAdapter } from "../work/workRuntimeAdapter.ts";
import { WorkService } from "../work/workService.ts";
import type { WorkspaceAssociationStore } from "../workspace/associationStore.ts";
import { AssociationCoordinator } from "./associationCoordinator.ts";
import { type BotSubsystems, createBotSubsystems } from "./botSubsystems.ts";
import { type ChannelControlSurface, createChannelControl } from "./channelControl.ts";
import type { ClientSinkRegistry } from "./clientSinkRegistry.ts";
import type { CommandIdempotencyGate } from "./commandIdempotency.ts";
import type { DurablePushLog } from "./durablePushLog.ts";
import { submitSessionAnswers } from "./handlers/sessionTurn.ts";
import { ImAskUserBridge } from "./imAskUserBridge.ts";
import { ImPolicyCoordinator, imToolsEnabledNotice } from "./imPolicyCoordinator.ts";
import { SIDECAR_INSTANCE_ID } from "./push.ts";
import { RpcDispatcher } from "./rpcDispatch.ts";
import type { CommandResponse } from "./rpcTypes.ts";
import type { RuntimeConfiguration } from "./runtimeConfiguration.ts";
import { ServerBroadcasts } from "./serverBroadcasts.ts";
import { SessionEventLog } from "./sessionEventLog.ts";
import type { Transport } from "./transport.ts";
import { WorkPushAdapter } from "./workPushAdapter.ts";
import { WorkQueueExecutor } from "./workQueueExecutor.ts";
import type { WorkspaceCleanupGate } from "./workspaceCleanupGate.ts";
import { WorkspaceFactory } from "./workspaceFactory.ts";
import { WorkspacePush } from "./workspacePush.ts";
import type { WorkspaceRegistry } from "./workspaceRegistry.ts";
import type { createWorktreeHandoff } from "./worktreeHandoff.ts";

export interface BootstrapServerSubsystemsDeps {
    readonly server: ServerRpcSurface;
    readonly configuration: RuntimeConfiguration;
    readonly artifacts: ArtifactStore;
    readonly artifactSettings: ArtifactChannelSettings;
    readonly workspaces: WorkspaceRegistry;
    readonly idempotency: CommandIdempotencyGate;
    readonly cleanupGate: WorkspaceCleanupGate;
    readonly extensionRegistry?: ExtensionRegistry;
    readonly providerKeyStore: ProviderKeyStore;
    readonly mcpScope: McpScope;
    readonly imPolicyStore: ImWorkspacePolicyStore;
    readonly associationStore: WorkspaceAssociationStore;
    readonly channelRegistry: ChannelRegistry;
    readonly clientSinkRegistry: ClientSinkRegistry;
    readonly activeConnections: ReadonlySet<string>;
    readonly worktreeHandoff: ReturnType<typeof createWorktreeHandoff>;
    readonly pushLog?: DurablePushLog;
    readonly getTransport: () => Transport | undefined;
    readonly getConversationRouter: () => ConversationRouter | undefined;
    readonly getChannelConfigs: () => readonly ChannelConfig[];
    readonly getFailedChannels: () => readonly { channelId: string; error: string }[];
    readonly getJobs: () => JobsControl | undefined;
    readonly getRequestUiLocale: () => SupportedLocale | undefined;
    readonly ensureWorkspace: (cwd: WorkspaceId) => Promise<WorkspaceRuntime>;
    readonly disposeWorkspace: (cwd: WorkspaceId) => Promise<void>;
    readonly createWorktree: (
        cwd: string,
        name: string,
        base?: WorktreeBase,
    ) => Promise<{ readonly path: string; readonly branch: string }>;
    readonly removeWorktree: (cwd: string, path: string) => Promise<void>;
    readonly canQueueArtifactDelivery: (channelId: string) => boolean;
    readonly managedGlobalMemoryRoots: () => string[];
    readonly handleRpcRequest: (req: RpcCall) => Promise<CommandResponse>;
    readonly broadcastChannelStatus: (channel: ChannelStatusEntry) => void;
    readonly broadcastImPolicyChanged: (channelId: string) => void;
    readonly broadcastMemoryChanged: (dirKey?: string) => void;
    readonly broadcastConversationsChanged: () => void;
}

export interface BootstrappedServerSubsystems {
    readonly sessionEvents: SessionEventLog;
    readonly channelTypes: ChannelTypeRegistry;
    readonly associationCoordinator: AssociationCoordinator;
    readonly botSubsystems: BotSubsystems;
    readonly artifactDeliverer: ArtifactDeliverer;
    readonly channelBindBroker: ChannelBindBroker;
    readonly workspacePush: WorkspacePush;
    readonly broadcasts: ServerBroadcasts;
    readonly workPush: WorkPushAdapter;
    readonly work: WorkService;
    readonly imAskUserBridge: ImAskUserBridge;
    readonly inbox: InboxStore;
    readonly channelFactory: ChannelFactory;
    readonly channelControl: ChannelControlSurface;
    readonly imPolicyCoordinator: ImPolicyCoordinator;
    readonly rpcDispatcher: RpcDispatcher;
    readonly workspaceFactory: WorkspaceFactory;
}

export function bootstrapServerSubsystems(
    deps: BootstrapServerSubsystemsDeps,
): BootstrappedServerSubsystems {
    const sessionEvents = new SessionEventLog(512, deps.pushLog);
    const channelTypes = createBuiltinChannelTypeRegistry();
    if (deps.extensionRegistry) {
        registerExtensionChannelTypes(channelTypes, deps.extensionRegistry.listChannelTypes());
    }
    const channelBindBroker = new ChannelBindBroker();

    let work!: WorkService;
    let imAskUserBridge!: ImAskUserBridge;
    let broadcasts!: ServerBroadcasts;
    let imPolicyCoordinator!: ImPolicyCoordinator;

    const workspacePush = new WorkspacePush({
        events: sessionEvents,
        clientSinks: deps.clientSinkRegistry,
        getTransport: deps.getTransport,
        getSessionKind: (workspace, session) =>
            deps.workspaces.get(workspace)?.getSessionKind(session),
        work: {
            ownsInboundReply: (workspace, session) => work.ownsInboundReply(workspace, session),
            controller: {
                isHoldingReplies: (session, workspace) =>
                    work.controller.isHoldingReplies(session, workspace),
            },
        },
        pushChannel: (channelId, frame) => deps.channelRegistry.push(channelId, frame),
    });

    broadcasts = new ServerBroadcasts({
        workspaces: deps.workspaces,
        workspacePush,
        managedGlobalMemoryRoots: deps.managedGlobalMemoryRoots,
    });

    const associationCoordinator = new AssociationCoordinator({
        store: deps.associationStore,
        workspaces: deps.workspaces,
        emitPush: (workspace, key) =>
            workspacePush.emit(PushMethods.WorkspaceAssociationsChanged, workspace, undefined, {
                key,
            }),
    });

    const botSubsystems = createBotSubsystems({
        workspaces: deps.workspaces,
        associations: deps.associationStore,
        ensureWorkspace: deps.ensureWorkspace,
        disposeWorkspace: deps.disposeWorkspace,
        createWorktree: deps.createWorktree,
        removeWorktree: deps.removeWorktree,
        getWork: () => work,
        getJobs: deps.getJobs,
        enqueueInboundWork: (req) => imAskUserBridge.enqueueInbound(req),
        channels: deps.channelRegistry,
        getUiLocale: deps.getRequestUiLocale,
        listKnownConversations: () => deps.getConversationRouter()?.listAll() ?? [],
        resolveImChatType: (workspace) => deps.getConversationRouter()?.lookupChatType(workspace),
        dispatchRpc: deps.handleRpcRequest,
        getFallbackDefaults: () => deps.configuration.workspaceDefaults,
        getBroadcasts: () => broadcasts,
    });

    const artifactDeliverer = new ArtifactDeliverer(
        deps.artifacts,
        deps.channelRegistry,
        (record) => imPolicyCoordinator.canDeliverArtifact(record, deps.artifactSettings),
    );

    const workPush = new WorkPushAdapter((frame) => workspacePush.sendToClients(frame));
    const workQueueExecutor = new WorkQueueExecutor({
        dispatchRpc: deps.handleRpcRequest,
    });
    work = new WorkService({
        operations: workRuntimeAdapter((workspace) =>
            deps.ensureWorkspace(asWorkspaceId(workspace)),
        ),
        root: join(tacoHome(), "work"),
        instanceId: SIDECAR_INSTANCE_ID,
        channels: deps.channelRegistry,
        getUiLocale: deps.getRequestUiLocale,
        resolveRoute: (sessionId, workspace) =>
            workspace !== undefined
                ? deps.getConversationRouter()?.findRouteByWorkspace(workspace, sessionId)
                : deps.getConversationRouter()?.findRouteBySessionId(sessionId),
        onChange: () => workPush.changed(),
        onProjectionChange: () => workPush.changed(),
        resolveTargetState: async (workspace, sessionId) => {
            const runtime = await deps
                .ensureWorkspace(asWorkspaceId(workspace))
                .catch(() => undefined);
            if (!runtime) return "unknown";
            const sessions = await runtime.listSessions().catch(() => undefined);
            if (!sessions) return "unknown";
            return sessions.some((session) => session.id === sessionId) ? "available" : "missing";
        },
        queue: {
            root: join(tacoHome(), "work-queue"),
            execute: (entry) => workQueueExecutor.execute(entry),
            recover: (entry) => workQueueExecutor.recover(entry),
        },
    });

    imAskUserBridge = new ImAskUserBridge({
        ensureWorkspace: deps.ensureWorkspace,
        enqueueInbound: (req) => work.enqueueInbound(req),
        isInteractionInvalidated: (target, toolCallId) =>
            work.store.isInteractionInvalidated(target, toolCallId),
        submitAnswers: (input) => submitSessionAnswers({ server: deps.server, ...input }),
    });

    const inbox = new InboxStore(join(tacoHome(), "inbox"));
    const channelFactory = new ChannelFactory(
        {
            broker: channelBindBroker,
            resolveRoute: (sessionId) =>
                deps.getConversationRouter()?.findRouteBySessionId(sessionId),
            listPeers: (channelId) =>
                deps
                    .getConversationRouter()
                    ?.listAll(channelId)
                    .map((e) => e.peerId) ?? [],
        },
        channelTypes,
    );

    const channelControl = createChannelControl({
        channelRegistry: deps.channelRegistry,
        channelBindBroker,
        channelTypes,
        getConversationRouter: deps.getConversationRouter,
        getChannelConfigs: deps.getChannelConfigs,
        getFailedChannels: deps.getFailedChannels,
        artifactSettings: deps.artifactSettings,
        resolveChannelPolicy: (channelId) => {
            const doc = deps.imPolicyStore.readDocument(channelId);
            return {
                channelDefault: resolveChannelDefaultFromDocument(doc),
                hasReadyChatOverride: hasReadyArtifactChatOverride(doc),
            };
        },
        onArtifactDeliveryChanged: async (channel) => {
            deps.broadcastChannelStatus(channel);
            void artifactDeliverer.drain();
        },
    });

    imPolicyCoordinator = new ImPolicyCoordinator({
        store: deps.imPolicyStore,
        channelRegistry: deps.channelRegistry,
        extensionRegistry: deps.extensionRegistry,
        getConversationRouter: deps.getConversationRouter,
        disposeWorkspace: deps.disposeWorkspace,
        emitWorkspacesInvalidated: (workspace, channelId) =>
            workspacePush.emit(PushMethods.ImWorkspacesInvalidated, workspace, undefined, {
                channelId,
                interruptedCount: 1,
            }),
        broadcastPolicyChanged: deps.broadcastImPolicyChanged,
        broadcastChannelStatusForId: (channelId) =>
            deps.broadcastChannelStatus(
                channelControl.toStatusEntry(channelBindBroker.status(channelId)),
            ),
    });

    const rpcDispatcher = new RpcDispatcher({
        idempotency: deps.idempotency,
        cleanupGate: deps.cleanupGate,
        server: deps.server,
        ensureWorkspace: deps.ensureWorkspace,
    });

    const workspaceFactory = new WorkspaceFactory({
        getDefaults: () => deps.configuration.workspaceDefaults,
        providerKeyStore: deps.providerKeyStore,
        imPolicyStore: deps.imPolicyStore,
        extensionRegistry: deps.extensionRegistry,
        mcpScope: deps.mcpScope,
        runtimeHooks: {
            resolveManagedGlobalMemoryRoots: deps.managedGlobalMemoryRoots,
            hasApprover: () => deps.clientSinkRegistry.hasClient(),
            resolveImChannel: (channelId) => channelControl.resolveImChannel(channelId),
            resolveImChatType: (workspace) =>
                deps.getConversationRouter()?.lookupChatType(workspace),
            workHooks: work,
            dispatchRpc: deps.handleRpcRequest,
            isConnectionActive: (connectionId) => deps.activeConnections.has(connectionId),
            worktreeStart: deps.worktreeHandoff,
            artifactStore: deps.artifacts,
        },
        botSubsystems,
        resolveAssociations: (key) => deps.associationStore.resolve(key),
        isImArtifactDeliveryEnabled: deps.canQueueArtifactDelivery,
        trackImWorkspace: (channelId, key) => deps.channelRegistry.trackWorkspace(channelId, key),
        onMemoryChanged: deps.broadcastMemoryChanged,
        onImToolsEnabled: (key) =>
            workspacePush.emit(PushMethods.ImToolsEnabled, key, undefined, {
                text: imToolsEnabledNotice(deps.getRequestUiLocale()),
            }),
        emitPush: (method, workspace, session, params) =>
            workspacePush.emit(method, workspace, session, params),
        hydrateSessionEvents: (workspace, sessionId) =>
            deps.server.hydrateSessionEvents(workspace, sessionId),
        wirePush: (runtime, key) =>
            workspacePush.wire(runtime, key, {
                work,
                uiLocale: deps.getRequestUiLocale,
                onImSessionRenamed: deps.broadcastConversationsChanged,
                onBotSessionEvent: (botId, sessionId, event) =>
                    botSubsystems.reportSessionEvent(botId, sessionId, event),
                onBotSessionError: (botId, sessionId, message) =>
                    botSubsystems.reportSessionError(botId, sessionId, message),
                onBotSessionEnded: (botId, sessionId) =>
                    botSubsystems.reportSessionEnded(botId, sessionId),
            }),
    });

    return {
        sessionEvents,
        channelTypes,
        associationCoordinator,
        botSubsystems,
        artifactDeliverer,
        channelBindBroker,
        workspacePush,
        broadcasts,
        workPush,
        work,
        imAskUserBridge,
        inbox,
        channelFactory,
        channelControl,
        imPolicyCoordinator,
        rpcDispatcher,
        workspaceFactory,
    };
}
