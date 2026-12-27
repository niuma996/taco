/** Sidecar host: owns lifecycle and coordinates RPC, channel, association, IM policy, and work subsystems. */

import { AsyncLocalStorage } from "node:async_hooks";
import { join } from "node:path";
import type { Provider } from "@earendil-works/pi-ai";
import {
    asSessionId,
    asWorkspaceId,
    type ChannelStatusEntry,
    type ClientCapabilities,
    IM_CWD_PREFIX,
    makeImCwd,
    PushMethods,
    parseImCwd,
    type RpcCall,
    type SessionEventsGetResult,
    type SessionId,
    type SidecarCapabilities,
    type SupportedLocale,
    WORKSPACE_ANY,
    type WorkspaceCleanupResult,
    type WorkspaceId,
} from "@taco-ai/protocol";
import { loadAgents } from "../agents/loadAgents.ts";
import { ArtifactChannelSettings } from "../artifacts/artifactChannelSettings.ts";
import { ArtifactDeliverer } from "../artifacts/artifactDelivery.ts";
import { isActiveArtifactOutput } from "../artifacts/artifactOrigin.ts";
import { ArtifactStore } from "../artifacts/artifactStore.ts";
import type { ChannelBindStatus } from "../channels/channelBindBroker.ts";
import { ChannelBindBroker } from "../channels/channelBindBroker.ts";
import { FileChannelConfigStore } from "../channels/channelConfigStore.ts";
import { ChannelFactory } from "../channels/channelFactory.ts";
import {
    type ChannelTypeRegistry,
    createBuiltinChannelTypeRegistry,
    registerExtensionChannelTypes,
} from "../channels/channelTypeRegistry.ts";
import { ConversationRouter } from "../channels/conversationRouter.ts";
import {
    hasReadyArtifactChatOverride,
    type ImRoute,
    resolveChannelDefaultFromDocument,
} from "../channels/imWorkspacePolicy.ts";
import { ImWorkspacePolicyStore } from "../channels/imWorkspacePolicyStore.ts";
import { DefaultChannelContext } from "../channels/ingress.ts";
import type { ChannelConfig } from "../channels/registry.ts";
import { ChannelRegistry } from "../channels/registry.ts";
import type { ChannelContext } from "../channels/types.ts";
import { defaultSessionsRoot } from "../config/config.ts";
import { tacoHome } from "../config/tacoHome.ts";
import { resolveAgentDirs } from "../config/workspaceConfigSources.ts";
import type { ExtensionRegistry, WorkspaceExtensionSet } from "../extensions/index.ts";
import { InboxStore } from "../inbox/inboxStore.ts";
import { disposeInOrder } from "../lib/async.ts";
import { createLogger } from "../lib/logger.ts";
import { McpScope } from "../mcp/mcpScope.ts";
import { createQueuedWatch, type QueuedWatch } from "../runtime/harness/queuedWatch.ts";
import type { ProviderDiscoveryApi } from "../runtime/models/modelRegistry.ts";
import type { ProviderKeyStore } from "../runtime/models/providerKeyStore.ts";
import { resourceRoot } from "../runtime/runtimeResources.ts";
import type {
    ChannelControl,
    ImPolicyControl,
    JobsControl,
    ServerRpcSurface,
    WorkspaceAssociationsControl,
} from "../runtime/serverRpcSurface.ts";
import type { WorkspaceRuntime } from "../runtime/workspace.ts";
import { promptTitle } from "../tags/policy/visibility.ts";
import { workRuntimeAdapter } from "../work/workRuntimeAdapter.ts";
import type { QueueScheduledWork } from "../work/workService.ts";
import { WorkService } from "../work/workService.ts";
import { WorkspaceAssociationStore } from "../workspace/associationStore.ts";
import { AssociationCoordinator } from "./associationCoordinator.ts";
import { type BotSubsystems, createBotSubsystems } from "./botSubsystems.ts";
import { type ChannelControlSurface, createChannelControl } from "./channelControl.ts";
import { ClientSinkRegistry } from "./clientSinkRegistry.ts";
import { CommandIdempotencyGate } from "./commandIdempotency.ts";
import { ConnectionServer } from "./connectionServer.ts";
import type { DurablePushLog } from "./durablePushLog.ts";
import { submitSessionAnswers } from "./handlers/sessionTurn.ts";
import { ImAskUserBridge } from "./imAskUserBridge.ts";
import { ImPolicyCoordinator, imToolsEnabledNotice } from "./imPolicyCoordinator.ts";
import { listRegisteredMethods } from "./methodRegistry.ts";
import { registerBuiltinMethods } from "./methods.ts";
import { SIDECAR_INSTANCE_ID } from "./push.ts";
import { RpcDispatcher } from "./rpcDispatch.ts";
import type { CommandResponse } from "./rpcTypes.ts";
import { RuntimeConfiguration, type RuntimeConfigurationOptions } from "./runtimeConfiguration.ts";
import { ServerBroadcasts } from "./serverBroadcasts.ts";
import { SessionEventLog } from "./sessionEventLog.ts";
import { StdioTransport } from "./stdioTransport.ts";
import type { Transport } from "./transport.ts";
import { WorkPushAdapter } from "./workPushAdapter.ts";
import { WorkQueueExecutor } from "./workQueueExecutor.ts";
import { collectWorkspaceCleanupRoots, WorkspaceCleanupService } from "./workspaceCleanup.ts";
import { WorkspaceCleanupGate } from "./workspaceCleanupGate.ts";
import { WorkspaceFactory } from "./workspaceFactory.ts";
import { WorkspacePush } from "./workspacePush.ts";
import { WorkspaceRegistry } from "./workspaceRegistry.ts";
import { createWorktreeControl } from "./worktreeControl.ts";
import { createWorktreeHandoff } from "./worktreeHandoff.ts";

const log = createLogger("sidecar");

const PUSH_METHOD_NAMES = Object.values(PushMethods).sort();

export interface SidecarServerOptions extends RuntimeConfigurationOptions {
    /** Disk tail for sequenced pushes, owned by the daemon's single event log. */
    pushLog?: DurablePushLog;
    /** Process-wide extension registry — shared across all workspaces */
    extensionRegistry?: ExtensionRegistry;
    /** Process-level MCP transport ownership shared by workspace runtimes. */
    mcpScope?: McpScope;
    /** Maximum number of settled command outcomes retained; values below 1 clamp to 1. */
    commandRecordLimit?: number;
    /**
     * How long a command outcome stays eligible for idempotent replay
     * (retry window). Records older than this are treated as absent so a
     * retry re-executes the command. In-flight records are reclaimed too,
     * which bounds the map against a never-settling RPC.
     */
    commandRecordTtlMs?: number;
    /** Monotonic clock for TTL decisions. Defaults to performance.now(). */
    now?: () => number;
    /** Optional workspace registry injection for isolated server tests. */
    workspaceRegistry?: WorkspaceRegistry;
    /** Transport instance; defaults to StdioTransport. */
    transport?: Transport;
    /** Scheduler control shared by client and background RPCs. */
    jobs?: JobsControl;
    /** Optional router injection for tests and daemon startup. */
    conversationRouter?: ConversationRouter;
    /** Delivers runtime pushes to initialized daemon connections. */
    clientSinkRegistry?: ClientSinkRegistry;
}

export class SidecarServer implements ServerRpcSurface {
    /**
     * Replay ring for sequenced pushes. The disk tail behind it —
     * `hydrateSessionEvents` reads it back after a restart so client cursors
     * keep seeing contiguous seqs — is injected rather than constructed here:
     * a daemon runs several servers and they must share one writer per stream
     * file. See `DurablePushLog`'s "One writer per stream".
     */
    private readonly sessionEvents: SessionEventLog;
    /** Live workspace table + cold-start single-flight — see workspaceRegistry.ts. */
    private readonly workspaces: WorkspaceRegistry;
    private readonly workspaceFactory: WorkspaceFactory;
    private readonly associationCoordinator: AssociationCoordinator;
    private readonly botSubsystems: BotSubsystems;
    private readonly imPolicyCoordinator: ImPolicyCoordinator;
    private readonly rpcDispatcher: RpcDispatcher;
    /**
     * Socket connections seen by `dispatchClientRpc` and not yet closed. An
     * attach that finishes after its connection dropped consults this set and
     * undoes its own mount, so a dead connection never pins a session.
     */
    private readonly activeConnections = new Set<string>();
    private readonly workQueueExecutor: WorkQueueExecutor;
    private readonly broadcasts: ServerBroadcasts;
    readonly artifacts: ArtifactStore;
    private readonly artifactDeliverer: ArtifactDeliverer;
    private readonly artifactSettings = new ArtifactChannelSettings();

    canQueueArtifactDelivery(channelId: string): boolean {
        return (
            this.artifactSettings.enabled(channelId) &&
            Boolean(this.channelRegistry.maxAttachmentBytes(channelId))
        );
    }

    private readonly cleanupGate = new WorkspaceCleanupGate((key) =>
        collectWorkspaceCleanupRoots(
            key,
            this.workspaces?.get(asWorkspaceId(key)),
            this.imPolicyStore,
            this.associationStore,
        ),
    );
    readonly worktrees = createWorktreeControl({
        gate: this.cleanupGate,
        runtimes: () => this.workspaces.list(),
        hasActiveWork: (key) =>
            this.work.hasActiveWorkspaceWork(key, true, (workspace) =>
                this.cleanupGate.accessRoots(workspace),
            ),
        dispose: (key) => this.disposeWorkspace(key, { preserveSessionEvents: true }),
        onChange: (params) =>
            this.workspacePush.emit(PushMethods.WorktreeChanged, WORKSPACE_ANY, undefined, params),
    });
    private readonly worktreeHandoff = createWorktreeHandoff({
        ensureWorkspace: (cwd) => this.ensureWorkspace(cwd),
        create: (cwd, name, base) => this.worktrees.create(cwd, name, base),
        run: (cwd, operation) => this.cleanupGate.run(cwd, operation),
        emit: (params) =>
            this.workspacePush.emit(PushMethods.WorktreeHandoff, WORKSPACE_ANY, undefined, params),
    });
    private readonly configuration: RuntimeConfiguration;
    private readonly startupTransport?: Transport;
    /** Command-idempotency cache + turn gate — see commandIdempotency.ts. */
    private readonly idempotency: CommandIdempotencyGate;
    /** IM workspace policy store — admin-granted, survives channel unbind. */
    readonly imPolicyStore: ImWorkspacePolicyStore;
    /** Workspace directory associations — uncached file-backed store shared across clients. */
    readonly associationStore: WorkspaceAssociationStore;
    private readonly clientContext = new AsyncLocalStorage<ClientCapabilities>();

    private get requestUiLocale(): SupportedLocale | undefined {
        return this.clientContext.getStore()?.uiLocale;
    }

    /** Channel ids started during the most recent `start()`, surfaced by `initialize`. */
    private startedChannelIds: readonly string[] = [];
    readonly extensionRegistry?: ExtensionRegistry;
    private readonly mcpScope: McpScope;
    readonly providerKeyStore: ProviderKeyStore;
    /** Scheduler controller — exposed to `jobs.*` handlers via ServerRpcSurface.
     *  Mutable via `setJobsControl()` so the daemon can mount the controller
     *  after the resident's `start()` finishes (the controller's
     *  Scheduler/JobStore depend on the resident, so it's a chicken/egg). */
    private _jobs: JobsControl | undefined;
    get jobs(): JobsControl | undefined {
        return this._jobs;
    }
    setJobsControl(next: JobsControl | undefined): void {
        this._jobs = next;
    }
    readonly channelRegistry: ChannelRegistry;
    readonly channelTypes: ChannelTypeRegistry;
    /** Process-level Work ledger and its delivery. */
    readonly work: WorkService;
    private readonly imAskUserBridge: ImAskUserBridge;
    readonly inbox: InboxStore;
    private readonly workPush: WorkPushAdapter;
    readonly channelBindBroker: ChannelBindBroker;
    /** Resolved by the ctor after the broker + router exist. */
    private readonly channelFactory: ChannelFactory;
    private conversationRouter?: ConversationRouter;
    /** Router inspection for integration tests. */
    get conversationRouterView(): ConversationRouter | undefined {
        return this.conversationRouter;
    }

    removeSessionArtifacts(workspace: string, sessionId: string): Promise<void> {
        return this.artifactDeliverer.removeSession(workspace, sessionId);
    }

    async removeConversationRoute(workspace: string, expectedSessionId?: string): Promise<boolean> {
        return (await this.conversationRouter?.remove(workspace, expectedSessionId)) ?? false;
    }

    /** Process-level fan-out registry for all shared workspace pushes. */
    private readonly clientSinkRegistry: ClientSinkRegistry;
    /** taco.json channel instances, kept so channels.list can report the
     *  configured set independently of which ones actually started. */
    private channelConfigs: readonly ChannelConfig[] = [];
    private failedChannels: readonly { channelId: string; error: string }[] = [];
    /** IM channel control surface — see `channelControl.ts`. */
    private readonly channelControl: ChannelControlSurface;
    /** IM channel control surface consumed by the `channels.*` handlers.
     *  A data property rather than a getter: tests stub the whole surface to
     *  drive bind error paths, and `readonly` is compile-time only. */
    readonly channels: ChannelControl;
    /** IM workspace policy control surface consumed by the `imPolicy.*` handlers. */
    readonly imPolicy: ImPolicyControl;
    /** Workspace directory-association control surface consumed by `workspace.associations.*`. */
    readonly associations: WorkspaceAssociationsControl;
    readonly bots: BotSubsystems["bots"];
    readonly botGroups: BotSubsystems["botGroups"];
    readonly botTemplates: BotSubsystems["botTemplates"];
    readonly botChannels: BotSubsystems["botChannels"];
    readonly reportOpenedWorkspaces: BotSubsystems["reportOpenedWorkspaces"];
    private transport?: Transport;
    private connection?: ConnectionServer;
    /**
     * True once stop() has run. Rejects new workspace requests after shutdown. The registry handles
     * builds that were already in progress.
     */
    private stopped = false;

    private readonly workspacePush: WorkspacePush;

    /**
     * Whether the given (cwd, sessionId) is currently compacting.
     * Forwarded to CompactionPushAdapter, kept as a ServerRpcSurface public API.
     */
    isCompressing(cwd: WorkspaceId, sessionId: SessionId): boolean {
        return this.workspacePush.compaction.isCompressing(cwd, sessionId);
    }

    /**
     * Wait for the current compaction to finish. Forwarded to
     * CompactionPushAdapter, kept as a ServerRpcSurface public API.
     */
    awaitCompactionEnd(cwd: WorkspaceId, sessionId: SessionId, timeoutMs = 1500): Promise<boolean> {
        return this.workspacePush.compaction.awaitCompactionEnd(cwd, sessionId, timeoutMs);
    }

    /**
     * `ServerRpcSurface.dispatchRpc` — routes the request through the in-process
     * handler registry, skipping NDJSON parse/write. See
     * `ServerRpcSurface.dispatchRpc` JSDoc.
     */
    dispatchRpc(req: RpcCall): Promise<CommandResponse> {
        return this.handleRpcRequest(req);
    }

    dispatchClientRpc(
        req: RpcCall,
        capabilities: ClientCapabilities,
        connectionId: string,
    ): Promise<CommandResponse> {
        this.activeConnections.add(connectionId);
        return this.clientContext.run(capabilities, () => this.handleRpcRequest(req, connectionId));
    }

    /** A closed connection's attach references go away; its sessions stay mounted. */
    releaseConnectionRefs(connectionId: string): void {
        // Mark dead first: an attach that is still in flight re-checks this set
        // when it finishes, and undoes its own mount rather than pin a session
        // to a connection that can never release it.
        this.activeConnections.delete(connectionId);
        for (const workspace of this.workspaces.list()) workspace.releaseAttachRefs(connectionId);
    }

    lookupRoute(workspace: string): { sessionId: string } | undefined {
        return this.conversationRouter?.lookupByWorkspace(workspace);
    }

    /**
     * Start buffering a session's queue events so a prompt queued later can be
     * followed to its outcome. Call before sending the prompt: the watcher must
     * exist before the entry can be consumed.
     */
    queueWatch(workspace: string, sessionId: string): QueuedWatch | undefined {
        const runtime = this.workspaces.get(asWorkspaceId(workspace));
        const attached = runtime?.getAttached(asSessionId(sessionId));
        if (!runtime || !attached) return undefined;
        return createQueuedWatch(runtime, attached, sessionId);
    }

    /** Authoritative capability advertisement returned by `initialize`. */
    getServerCapabilities(): SidecarCapabilities {
        return {
            methods: listRegisteredMethods(),
            pushes: PUSH_METHOD_NAMES,
            channels: this.startedChannelIds,
        };
    }

    constructor(options: SidecarServerOptions) {
        this.configuration = new RuntimeConfiguration(options, {
            runtimes: () => this.workspaces.list(),
            onModelsChanged: () => this.broadcastModelsChanged(),
        });
        this.artifacts = new ArtifactStore(join(tacoHome(), "artifacts"), {
            home: tacoHome(),
            retentionDays: () => this.configuration.artifactRetentionDays,
            isOutputActive: isActiveArtifactOutput,
        });
        this.startupTransport = options.transport;
        // WorkspaceFactory is wired below because it depends on Work, channel
        // controls and push hooks. WorkspaceRegistry only invokes this callback
        // from its deferred ensure() build, never during construction.
        this.workspaces =
            options.workspaceRegistry ??
            new WorkspaceRegistry((cwd) => this.workspaceFactory.build(cwd));
        this.idempotency = new CommandIdempotencyGate({
            ttlMs: options.commandRecordTtlMs,
            limit: options.commandRecordLimit,
            now: options.now,
        });
        this.extensionRegistry = options.extensionRegistry;
        this.providerKeyStore = options.providerKeyStore;
        this._jobs = options.jobs;
        this.mcpScope = options.mcpScope ?? new McpScope();
        this.imPolicyStore = new ImWorkspacePolicyStore();
        this.associationStore = new WorkspaceAssociationStore();
        this.associationCoordinator = new AssociationCoordinator({
            store: this.associationStore,
            workspaces: this.workspaces,
            emitPush: (workspace, key) =>
                this.workspacePush.emit(
                    PushMethods.WorkspaceAssociationsChanged,
                    workspace,
                    undefined,
                    { key },
                ),
        });
        this.associations = this.associationCoordinator.control;
        this.channelRegistry = new ChannelRegistry();
        this.botSubsystems = createBotSubsystems({
            workspaces: this.workspaces,
            associations: this.associationStore,
            ensureWorkspace: (cwd) => this.ensureWorkspace(cwd),
            disposeWorkspace: (cwd) => this.disposeWorkspace(cwd),
            createWorktree: (cwd, name, base) => this.worktrees.create(cwd, name, base),
            removeWorktree: (cwd, path) =>
                this.worktrees.remove(cwd, path, true).then(() => undefined),
            getWork: () => this.work,
            getJobs: () => this.jobs,
            enqueueInboundWork: (req) => this.imAskUserBridge.enqueueInbound(req),
            channels: this.channelRegistry,
            listKnownConversations: () => this.conversationRouter?.listAll() ?? [],
            resolveImChatType: (workspace) => this.conversationRouter?.lookupChatType(workspace),
            dispatchRpc: (req) => this.handleRpcRequest(req),
            getFallbackDefaults: () => this.configuration.workspaceDefaults,
            getBroadcasts: () => this.broadcasts,
        });
        ({
            bots: this.bots,
            botGroups: this.botGroups,
            botTemplates: this.botTemplates,
            botChannels: this.botChannels,
            reportOpenedWorkspaces: this.reportOpenedWorkspaces,
        } = this.botSubsystems);
        this.sessionEvents = new SessionEventLog(512, options.pushLog);
        this.clientSinkRegistry = options.clientSinkRegistry ?? new ClientSinkRegistry();
        this.channelTypes = createBuiltinChannelTypeRegistry();
        if (this.extensionRegistry) {
            registerExtensionChannelTypes(
                this.channelTypes,
                this.extensionRegistry.listChannelTypes(),
            );
        }
        this.artifactDeliverer = new ArtifactDeliverer(
            this.artifacts,
            this.channelRegistry,
            (record) => this.imPolicyCoordinator.canDeliverArtifact(record, this.artifactSettings),
        );
        this.channelBindBroker = new ChannelBindBroker();
        this.conversationRouter = options.conversationRouter;
        this.workspacePush = new WorkspacePush({
            events: this.sessionEvents,
            clientSinks: this.clientSinkRegistry,
            getTransport: () => this.transport,
            getSessionKind: (workspace, session) =>
                this.workspaces.get(workspace)?.getSessionKind(session),
            work: {
                ownsInboundReply: (workspace, session) =>
                    this.work.ownsInboundReply(workspace, session),
                controller: {
                    isHoldingReplies: (session, workspace) =>
                        this.work.controller.isHoldingReplies(session, workspace),
                },
            },
            pushChannel: (channelId, frame) => this.channelRegistry.push(channelId, frame),
        });
        this.broadcasts = new ServerBroadcasts({
            workspaces: this.workspaces,
            workspacePush: this.workspacePush,
            managedGlobalMemoryRoots: () => this.managedGlobalMemoryRoots(),
        });
        this.workPush = new WorkPushAdapter((frame) => this.workspacePush.sendToClients(frame));
        this.workQueueExecutor = new WorkQueueExecutor({
            dispatchRpc: (req) => this.dispatchRpc(req),
        });
        this.work = new WorkService({
            operations: workRuntimeAdapter((workspace) =>
                this.ensureWorkspace(asWorkspaceId(workspace)),
            ),
            root: join(tacoHome(), "work"),
            instanceId: SIDECAR_INSTANCE_ID,
            channels: this.channelRegistry,
            // Work records carry their workspace, so routing is scoped to it:
            // a bare session-id scan could pick a route another conversation
            // recreated. The bare scan stays only for records old enough to
            // have no workspace at all.
            resolveRoute: (sessionId, workspace) =>
                workspace !== undefined
                    ? this.conversationRouter?.findRouteByWorkspace(workspace, sessionId)
                    : this.conversationRouter?.findRouteBySessionId(sessionId),
            onChange: () => this.workPush.changed(),
            onProjectionChange: () => this.workPush.changed(),
            resolveTargetState: async (workspace, sessionId) => {
                // Target reconciliation is intentionally bounded to Work's
                // distinct workspace keys and happens after normal runtime
                // startup, so a missing session can be distinguished from a
                // transient read failure.
                const runtime = await this.ensureWorkspace(asWorkspaceId(workspace)).catch(
                    () => undefined,
                );
                if (!runtime) return "unknown";
                const sessions = await runtime.listSessions().catch(() => undefined);
                if (!sessions) return "unknown";
                return sessions.some((session) => session.id === sessionId)
                    ? "available"
                    : "missing";
            },
            queue: {
                root: join(tacoHome(), "work-queue"),
                execute: (entry) => this.workQueueExecutor.execute(entry),
                recover: (entry) => this.workQueueExecutor.recover(entry),
            },
        });
        this.imAskUserBridge = new ImAskUserBridge({
            ensureWorkspace: (cwd) => this.ensureWorkspace(cwd),
            enqueueInbound: (req) => this.work.enqueueInbound(req),
            isInteractionInvalidated: (target, toolCallId) =>
                this.work.store.isInteractionInvalidated(target, toolCallId),
            submitAnswers: (input) => submitSessionAnswers({ server: this, ...input }),
        });
        this.inbox = new InboxStore(join(tacoHome(), "inbox"));
        this.channelFactory = new ChannelFactory(
            {
                broker: this.channelBindBroker,
                // Resolved at push time: the router only knows a route once the
                // peer's first message has created the session.
                //
                // findRouteBySessionId already returns the full (channelId,
                // peerId, chatId) triple; channels consume the slice they need
                // (wechat → peerId, wecom → chatId). Keeping one resolver avoids
                // the two overlapping seams a separate resolvePeer would create.
                resolveRoute: (sessionId) =>
                    this.conversationRouter?.findRouteBySessionId(sessionId),
                // Broadcast a workspace-dimensioned notice (e.g. the policy
                // interrupt notice) to every peer routed through a channel.
                listPeers: (channelId) =>
                    this.conversationRouter?.listAll(channelId).map((e) => e.peerId) ?? [],
            },
            this.channelTypes,
        );
        this.channelControl = createChannelControl({
            channelRegistry: this.channelRegistry,
            channelBindBroker: this.channelBindBroker,
            channelTypes: this.channelTypes,
            getConversationRouter: () => this.conversationRouter,
            getChannelConfigs: () => this.channelConfigs,
            getFailedChannels: () => this.failedChannels,
            artifactSettings: this.artifactSettings,
            resolveChannelPolicy: (channelId) => {
                const doc = this.imPolicyStore.readDocument(channelId);
                return {
                    channelDefault: resolveChannelDefaultFromDocument(doc),
                    hasReadyChatOverride: hasReadyArtifactChatOverride(doc),
                };
            },
            onArtifactDeliveryChanged: async (channel) => {
                // Main sessions rebuild their tools on the next turn; sending checks the live setting.
                this.broadcastChannelStatus(channel);
                void this.artifactDeliverer.drain();
            },
        });
        this.channels = this.channelControl.channels;
        this.imPolicyCoordinator = new ImPolicyCoordinator({
            store: this.imPolicyStore,
            channelRegistry: this.channelRegistry,
            extensionRegistry: this.extensionRegistry,
            getConversationRouter: () => this.conversationRouter,
            disposeWorkspace: (cwd) => this.disposeWorkspace(cwd),
            emitWorkspacesInvalidated: (workspace, channelId) =>
                // `interruptedCount` is 1 because each IM workspace currently hosts a single
                // live conversation; if parallel turns are ever added, count from sessionEvents.
                this.workspacePush.emit(PushMethods.ImWorkspacesInvalidated, workspace, undefined, {
                    channelId,
                    interruptedCount: 1,
                }),
            broadcastPolicyChanged: (channelId) => this.broadcastImPolicyChanged(channelId),
            broadcastChannelStatusForId: (channelId) =>
                this.broadcastChannelStatus(
                    this.channelControl.toStatusEntry(this.channelBindBroker.status(channelId)),
                ),
        });
        this.imPolicy = this.imPolicyCoordinator.control;
        this.rpcDispatcher = new RpcDispatcher({
            idempotency: this.idempotency,
            cleanupGate: this.cleanupGate,
            server: this,
            ensureWorkspace: (cwd) => this.ensureWorkspace(cwd),
        });
        this.workspaceFactory = new WorkspaceFactory({
            getDefaults: () => this.configuration.workspaceDefaults,
            providerKeyStore: this.providerKeyStore,
            imPolicyStore: this.imPolicyStore,
            extensionRegistry: this.extensionRegistry,
            mcpScope: this.mcpScope,
            runtimeHooks: {
                resolveManagedGlobalMemoryRoots: () => this.managedGlobalMemoryRoots(),
                hasApprover: () => this.clientSinkRegistry.hasClient(),
                resolveImChannel: (channelId) => this.channelControl.resolveImChannel(channelId),
                resolveImChatType: (workspace) =>
                    this.conversationRouter?.lookupChatType(workspace),
                workHooks: this.work,
                dispatchRpc: (req) => this.handleRpcRequest(req),
                isConnectionActive: (connectionId) => this.activeConnections.has(connectionId),
                worktreeStart: this.worktreeHandoff,
                artifactStore: this.artifacts,
            },
            botSubsystems: this.botSubsystems,
            resolveAssociations: (key) => this.associationStore.resolve(key),
            isImArtifactDeliveryEnabled: (channelId) => this.canQueueArtifactDelivery(channelId),
            trackImWorkspace: (channelId, key) =>
                this.channelRegistry.trackWorkspace(channelId, key),
            onMemoryChanged: (dirKey) => this.broadcastMemoryChanged(dirKey),
            onImToolsEnabled: (key) =>
                this.workspacePush.emit(PushMethods.ImToolsEnabled, key, undefined, {
                    text: imToolsEnabledNotice(this.requestUiLocale),
                }),
            emitPush: (method, workspace, session, params) =>
                this.workspacePush.emit(method, workspace, session, params),
            wirePush: (runtime, key) =>
                this.workspacePush.wire(runtime, key, {
                    work: this.work,
                    uiLocale: () => this.requestUiLocale,
                    onImSessionRenamed: () => this.broadcastConversationsChanged(),
                    onBotSessionEvent: (botId, sessionId, event) =>
                        this.botSubsystems.reportSessionEvent(botId, sessionId, event),
                    onBotSessionError: (botId, sessionId, message) =>
                        this.botSubsystems.reportSessionError(botId, sessionId, message),
                    onBotSessionEnded: (botId, sessionId) =>
                        this.botSubsystems.reportSessionEnded(botId, sessionId),
                }),
        });
        // Explicitly register all builtin method handlers instead of relying on module-level side-effect imports.
        registerBuiltinMethods();
    }

    workspaceExtensions(cwd: string): Readonly<WorkspaceExtensionSet> | undefined {
        return this.workspaces.get(asWorkspaceId(cwd))?.extensions;
    }

    /** For method handlers / tests — list cwd of currently active workspaces */
    workspaceIds(): WorkspaceId[] {
        return this.workspaces.keys();
    }

    /** Resolve source identities from local runtimes, never from hashed memory directories. */
    managedGlobalMemoryRoots(): string[] {
        return [
            ...new Set(
                this.workspaces
                    .list()
                    .flatMap((workspace) =>
                        workspace.scope.kind === "local" ? [workspace.scope.projectRoot] : [],
                    ),
            ),
        ];
    }

    /** Notifications never change the result of an already committed memory write. */
    broadcastMemoryChanged(dirKey?: string): void {
        this.broadcasts.memoryChanged(dirKey);
    }

    getSessionEvents(
        workspace: WorkspaceId,
        sessionId: SessionId,
        afterSeq: number,
    ): SessionEventsGetResult {
        return this.sessionEvents.replay(workspace, sessionId, afterSeq);
    }

    getSessionLastSeq(workspace: WorkspaceId, sessionId: SessionId): number {
        return this.sessionEvents.lastSeq(workspace, sessionId);
    }

    clearSessionEvents(workspace: WorkspaceId, sessionId: SessionId): void {
        this.sessionEvents.clearSession(workspace, sessionId);
    }

    hydrateSessionEvents(workspace: WorkspaceId, sessionId: SessionId): Promise<void> {
        return this.sessionEvents.hydrate(workspace, sessionId);
    }

    /** Start the service — read stdin (NDJSON), write push events to stdout */
    async start(
        transport: Transport = this.startupTransport ?? new StdioTransport(),
        channelConfigs: readonly ChannelConfig[] = this.configuration.startupChannels ?? [],
        options: { readonly deferBackground?: boolean } = {},
    ): Promise<void> {
        this.stopped = false;
        this.workspaces.start();
        this.transport = transport;
        this.connection = new ConnectionServer(this, transport, this.clientSinkRegistry);
        await this.connection.start();
        this.associationCoordinator.captureSnapshots();

        this.conversationRouter ??= await ConversationRouter.load(tacoHome());
        this.conversationRouter.on("conversation", this.onRouterConversation);
        this.conversationRouter.on("activity", this.onRouterActivity);
        this.channelConfigs = channelConfigs;
        this.channelBindBroker.on("status", this.onBrokerStatus);
        this.artifactDeliverer.start();
        this.artifacts.startMaintenance();
        this.idempotency.startSweeper();

        if (!options.deferBackground) {
            await this.startBackgroundSubsystems();
        }
    }

    /**
     * Start non-critical / potentially slow subsystems (filesystem watcher,
     * inbox recovery, IM channel network connections, work service).
     *
     * In daemon mode this runs AFTER the NDJSON socket is bound so a slow IM
     * channel or watcher error can never block desktop startup. Each subsystem
     * is isolated so one failure does not prevent the others from starting.
     */
    async startBackgroundSubsystems(): Promise<void> {
        if (this.stopped) return;
        const startWatcher = this.associationCoordinator.start(() => this.stopped);
        const cleanupInbox = this.inbox
            .cleanup()
            .catch(() => log.error("inbox recovery or cleanup failed"));
        const startChannels = (async () => {
            const startedChannelIds: string[] = [];
            if (this.channelConfigs.length > 0) {
                const result = await this.channelRegistry.loadAndStart(
                    this.channelConfigs,
                    async (name) => this.channelFactory.create(name),
                    (id, config) => this.buildChannelContext(id, config),
                );
                this.failedChannels = result.failed;
                for (const f of result.failed) {
                    log.error(`channel ${f.channelId} failed to start: ${f.error}`);
                }
                for (const id of result.started) {
                    startedChannelIds.push(id);
                }
            }
            this.startedChannelIds = startedChannelIds;
        })().catch((err: unknown) => {
            log.error(`channels failed to start: ${String(err)}`);
        });
        const startWork = this.work.start().catch((err: unknown) => {
            log.error(`work service failed to start: ${String(err)}`);
        });
        await Promise.all([startWatcher, cleanupInbox, startChannels, startWork]);
    }

    /** Named refs for stop() to off() — see start() for why this matters. */
    private readonly onRouterConversation = () => this.broadcastConversationsChanged();
    private readonly onRouterActivity = () => this.broadcasts.scheduleConversationsChanged();
    private readonly onBrokerStatus = (s: ChannelBindStatus) => {
        // A channel coming up is the signal that held-back Work notices can go.
        if (s.state === "connected") {
            this.work.onChannelConnected();
            void this.artifactDeliverer.drain();
        }
        // Broker frames are the raw transition; the wire entry adds the
        // config-derived name and the on-disk configured flag. Building it
        // here keeps the push payload identical to `channels.list` output —
        // the client replaces the entry wholesale on applyChannelStatus.
        this.broadcastChannelStatus(this.channelControl.toStatusEntry(s));
    };

    /** Stop — close all harnesses held by runtimes */
    async stop(): Promise<void> {
        this.stopped = true;
        await this.associationCoordinator.stop();
        this.channelBindBroker.off("status", this.onBrokerStatus);
        this.conversationRouter?.off("conversation", this.onRouterConversation);
        this.conversationRouter?.off("activity", this.onRouterActivity);
        this.broadcasts.stop();
        this.botSubsystems.stop();
        this.idempotency.stop();
        const resources = disposeInOrder([
            () => this.connection?.stop(),
            () => {
                this.channelBindBroker.cancelAll();
            },
            () => {
                this.workPush.close();
                this.work.stop();
            },
            () => this.artifacts.stopMaintenance(),
            () => this.artifactDeliverer.stop(),
            () => this.channelRegistry.stopAll(),
            () => this.workspaces.stop(),
            () => this.mcpScope.dispose(),
        ]);
        // Finish resetting connection state even if a resource rejects during teardown.
        let failure: unknown;
        try {
            await resources;
        } catch (error) {
            failure = error;
        }
        // Drain the push tail BEFORE dropping the ring: a graceful restart is
        // exactly when seq continuity matters, and the buffered window would
        // otherwise be lost — leaving the restarted server to hydrate a seq
        // lower than the client's cursor and discard live frames as duplicates.
        // Best-effort: a failed flush degrades to the snapshot-recovery path,
        // so it must not block shutdown.
        await this.sessionEvents.flushDurable().catch((err: unknown) => {
            log.warn(`push tail flush on shutdown failed: ${String(err)}`);
        });
        this.sessionEvents.clear();
        this.startedChannelIds = [];
        if (failure) throw failure;
    }

    /** Builds a ChannelContext for the given channelId.
     *  @throws if called before start() (conversationRouter not initialized). */
    buildChannelContext(channelId: string, config: Record<string, unknown> = {}): ChannelContext {
        if (!this.conversationRouter) {
            throw new Error("conversationRouter not initialized — call start() first");
        }
        const router = this.conversationRouter;
        return new DefaultChannelContext(
            channelId,
            this,
            this.conversationRouter,
            new FileChannelConfigStore(channelId, config),
            createLogger(`channel:${channelId}`),
            this.inbox,
            () => this.channelRegistry.getDeliveryBinding(channelId),
            async (message, target, batch) => {
                if (!message.bindingId) throw new Error("inbound binding is missing");
                const bridged = await this.botSubsystems.handleInboundChannelMessage(
                    message,
                    batch,
                );
                if (bridged) return bridged;
                const workspace = makeImCwd(message.channelId, message.peerId, message.chatId);
                let currentTarget = target;
                await this.cleanupGate.run(workspace, async () => {
                    // Frozen/recovered inbox targets may predate a completed cleanup.
                    currentTarget = await router.route(
                        this,
                        message.channelId,
                        message.peerId,
                        message.chatId,
                        undefined,
                        { chatType: message.chatType },
                    );
                    await this.imAskUserBridge.enqueueInbound({
                        batchId: batch.batchId,
                        memberReceiptIds: batch.memberReceiptIds,
                        title: promptTitle(message.text) || "IM media",
                        workspace: currentTarget.workspace,
                        sessionId: currentTarget.sessionId,
                        text: message.text,
                        ...(message.media ? { media: message.media } : {}),
                        deliveryTarget: {
                            channelId: message.channelId,
                            peerId: message.peerId,
                            chatId: message.chatId,
                            bindingId: message.bindingId,
                        },
                    });
                });
                return { sessionId: currentTarget.sessionId };
            },
            (message) => this.botSubsystems.resolveInboundChannelRoute(message),
        );
    }

    queueScheduled(
        request: QueueScheduledWork,
        onWork?: (workId: string) => void,
    ): Promise<{ workId?: string; status: string; reason?: string }> {
        return this.cleanupGate.run(request.workspace, () =>
            this.work.queueScheduled(request, onWork),
        );
    }

    /**
     * Handles an RpcCall via the same path as NDJSON dispatch — handler
     * registry + middleware + RpcHandlerError -> CommandResponse.error translation
     * are all preserved. Used by in-process tools that self-RPC (see
     * `RpcDispatch.call` on the sidecar side) to avoid splitting RPC across
     * processes. No `not_initialized` gate here: in-process callers have no
     * handshake to perform. ConnectionServer gates both stdio and socket clients.
     */
    handleRpcRequest(req: RpcCall, connectionId?: string): Promise<CommandResponse> {
        return this.rpcDispatcher.handle(req, connectionId);
    }

    /**
     * For handlers / method layer — lazily created on first access.
     *
     * `refreshConfig: false` skips the per-call config re-read for batch callers
     * that have already refreshed once (e.g. a read listing several cwds).
     */
    async ensureWorkspace(
        cwd: WorkspaceId,
        options: { refreshConfig?: boolean } = {},
    ): Promise<WorkspaceRuntime> {
        if (this.stopped) throw new Error("sidecar is stopped");
        return this.cleanupGate.run(cwd, async () => {
            if (options.refreshConfig !== false) await this.refreshConfiguration();
            const wasLive = this.workspaces.get(cwd) !== undefined;
            const workspace = await this.workspaces.ensure(cwd);
            if (!wasLive) this.associationCoordinator.captureSnapshot(cwd);
            return workspace;
        });
    }

    /** Apply effective configuration once; construction-only settings wait for a new workspace. */
    async refreshConfiguration(): Promise<void> {
        const config = this.configuration.refresh();
        if (config)
            this.extensionRegistry?.refreshRunScopedToggles(
                config.disabledExtensions === undefined ? [] : config.disabledExtensions,
            );
    }

    assertWorkspaceAvailable(cwd: string): void {
        this.cleanupGate.assertAvailable(cwd);
    }

    withWorkspaceAdmission<T>(cwd: string, operation: () => Promise<T>): Promise<T> {
        return this.cleanupGate.run(cwd, operation);
    }

    cleanupWorkspace(cwd: WorkspaceId, preview: boolean): Promise<WorkspaceCleanupResult> {
        const inspectOrClean = () =>
            new WorkspaceCleanupService({
                home: tacoHome(),
                sessionsRoot: defaultSessionsRoot(
                    this.configuration.workspaceDefaults.sessionsRoot,
                ),
                runtimes: () => this.workspaces.list(),
                router: this.conversationRouter,
                policy: this.imPolicyStore,
                associations: this.associationStore,
                hasActiveWork: (key) => this.work.hasActiveWorkspaceWork(key),
                dispose: (key) => this.disposeWorkspace(key, { preserveSessionEvents: true }),
                beforeSessionDeleted: async (key, sessionId) => {
                    await this.work.sessionDeleted({
                        workspace: key,
                        sessionId: asSessionId(sessionId),
                    });
                    await this.sessionEvents.hydrate(key, asSessionId(sessionId));
                },
                onSessionDeleted: async (key, sessionId) => {
                    await this.removeSessionArtifacts(key, sessionId).catch(() =>
                        log.warn("could not remove deleted session artifacts"),
                    );
                    this.workspacePush.sessionDeleted(key, asSessionId(sessionId));
                },
            }).run(cwd, preview);
        // Read-only previews may overlap (including StrictMode effect replays).
        // They still hold admission so destructive cleanup cannot start mid-inspection.
        return preview
            ? this.cleanupGate.run(cwd, inspectOrClean)
            : this.cleanupGate.cleanup(cwd, inspectOrClean);
    }

    /** For handlers / method layer */
    async disposeWorkspace(
        cwd: WorkspaceId,
        options: { preserveSessionEvents?: boolean } = {},
    ): Promise<void> {
        const disposed = await this.workspaces.remove(cwd);
        if (!disposed) return;
        if (!options.preserveSessionEvents) this.sessionEvents.clearWorkspace(cwd);
        // Clean the channel → workspace reverse index so dispose does not leave
        // stale keys (memory leak across channel lifetime).
        if (cwd.startsWith(IM_CWD_PREFIX)) {
            const parsed = parseImCwd(cwd);
            if (parsed) this.channelRegistry.untrackWorkspace(parsed.channelId, cwd);
        }
    }

    /** Drop every cached IM workspace for a channel after an admin policy write. */
    invalidateImWorkspaces(channelId: string): Promise<void> {
        return this.imPolicyCoordinator.invalidateWorkspaces(channelId);
    }

    setImChannelDefault(
        channelId: string,
        patch: Parameters<ImWorkspacePolicyStore["setChannelDefault"]>[1],
    ): Promise<void> {
        return this.imPolicyCoordinator.setChannelDefault(channelId, patch);
    }

    setImChatOverride(
        route: Parameters<ImWorkspacePolicyStore["setChatOverride"]>[0],
        patch: Parameters<ImWorkspacePolicyStore["setChatOverride"]>[1],
    ): Promise<void> {
        return this.imPolicyCoordinator.setChatOverride(route, patch);
    }

    clearImChatOverride(
        input: { route: ImRoute } | { chatKey: string },
        channelId: string,
    ): Promise<void> {
        return this.imPolicyCoordinator.clearChatOverride(input, channelId);
    }

    /** Resolve a registered provider's endpoint for model discovery (providers.listModels "saved" branch). */
    getProviderEndpoint(
        providerId: string,
    ): { baseUrl: string; api: ProviderDiscoveryApi } | undefined {
        return this.configuration.getProviderEndpoint(providerId);
    }

    /** Build the pi Provider for a registered id (providers.testConnection "saved" branch). */
    buildProvider(providerId: string): Provider | undefined {
        return this.configuration.buildProvider(providerId);
    }

    invalidateCompactionCaches(): void {
        this.configuration.invalidateCompactionCaches();
    }

    /**
     * Rescan agent definitions for every workspace after an `agents.write` /
     * `agents.delete` without replacing live workspaces or interrupting sessions.
     */
    async reloadAgents(): Promise<void> {
        const builtinDir = join(resourceRoot(), "agents", "builtin");
        // Only the user's own global scope may carry an acp definition; the
        // rescan must enforce the same rule as the initial load.
        const acpDirs = [join(tacoHome(), "agents")];
        for (const ws of this.workspaces.list()) {
            ws.reloadAgentsNow(
                await loadAgents({
                    builtinDir,
                    userDirs: resolveAgentDirs(ws.configSources),
                    acpDirs,
                }),
            );
        }
    }

    /** Update MCP defaults for future builds; live sessions retain their toolset until release. */
    async reloadMcpServers(): Promise<void> {
        this.configuration.reloadMcpServers();
    }

    /** Fans a channel binding transition out to every non-IM workspace. */
    broadcastChannelStatus(channel: ChannelStatusEntry): void {
        this.broadcasts.channelStatus(channel);
    }

    /** One process-wide refresh reaches clients even with no local runtime. */
    broadcastConversationsChanged(): void {
        this.broadcasts.conversationsChanged();
    }

    broadcastModelsChanged(): void {
        this.broadcasts.modelsChanged();
    }

    broadcastImPolicyChanged(channelId: string): void {
        this.broadcasts.imPolicyChanged(channelId);
    }
}
