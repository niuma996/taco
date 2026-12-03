/** Sidecar host: owns lifecycle and admits RPCs before dispatching to registered handlers. */

import { AsyncLocalStorage } from "node:async_hooks";
import { join } from "node:path";
import type { Provider } from "@earendil-works/pi-ai";
import {
    type AgentMessage,
    asSessionId,
    asWorkspaceId,
    type ChannelStatusEntry,
    type ClientCapabilities,
    type CustomProviderApi,
    createRpcRequest,
    ErrorCodes,
    IM_CWD_PREFIX,
    makeImCwd,
    PushMethods,
    parseImCwd,
    RPC,
    type RpcRequest,
    type RpcResponse,
    type RpcValidationErrorData,
    type RpcValidationIssue,
    type SessionEventsGetResult,
    type SessionId,
    type SidecarCapabilities,
    type SupportedLocale,
    WORKSPACE_ANY,
    type WorkspaceAssociationKey,
    type WorkspaceCleanupResult,
    type WorkspaceId,
} from "@taco-ai/protocol";
import { Value } from "typebox/value";
import { loadAgents } from "../agents/loadAgents.ts";
import { ArtifactChannelSettings } from "../artifacts/artifactChannelSettings.ts";
import { ArtifactDeliverer } from "../artifacts/artifactDelivery.ts";
import { isActiveArtifactOutput, withArtifactOrigin } from "../artifacts/artifactOrigin.ts";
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
import type { ImRoute } from "../channels/imWorkspacePolicy.ts";
import {
    chatPolicyKey,
    describeImChatOverrides,
    describeImPolicyRules,
    describeImPolicySources,
    hasReadyArtifactChatOverride,
    normalizePolicyDocument,
    resolveChannelDefaultFromDocument,
} from "../channels/imWorkspacePolicy.ts";
import { ImWorkspacePolicyStore } from "../channels/imWorkspacePolicyStore.ts";
import { DefaultChannelContext, stageMedia, withUndeliveredNote } from "../channels/ingress.ts";
import type { ChannelConfig } from "../channels/registry.ts";
import { ChannelRegistry } from "../channels/registry.ts";
import type { ChannelContext, Logger } from "../channels/types.ts";
import { makeImSessionsRoot } from "../channels/virtualWorkspace.ts";
import {
    defaultSessionsRoot,
    readGlobalConfig,
    validateCommandPermissions,
} from "../config/config.ts";
import { tacoHome } from "../config/tacoHome.ts";
import { resolveAgentDirs } from "../config/workspaceConfigSources.ts";
import { activateExtensions } from "../extensions/activation.ts";
import type { ExtensionRegistry, WorkspaceExtensionSet } from "../extensions/index.ts";
import { InboxStore } from "../inbox/inboxStore.ts";
import { disposeInOrder } from "../lib/async.ts";
import { createLogger } from "../lib/logger.ts";
import { McpScope } from "../mcp/mcpScope.ts";
import { workspaceKey } from "../memory/local/store.ts";
import { createQueuedWatch, type QueuedWatch } from "../runtime/harness/queuedWatch.ts";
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
import { withInboundMessageMeta } from "../tags/messageMeta.ts";
import { promptTitle } from "../tags/policy/visibility.ts";
import type { WorkQueueEntry } from "../work/workQueueTypes.ts";
import { workRuntimeAdapter } from "../work/workRuntimeAdapter.ts";
import type { QueueScheduledWork } from "../work/workService.ts";
import { WorkService } from "../work/workService.ts";
import { associatedRootsWithGrant } from "../workspace/associatedConfigSources.ts";
import { AssociationFileWatcher } from "../workspace/associationFileWatcher.ts";
import {
    associationAffectsWorkspace,
    WorkspaceAssociationStore,
    workspaceAssociationsPath,
} from "../workspace/associationStore.ts";
import { resolveMemoryRoot } from "../workspace/memoryRoot.ts";
import { type ChannelControlSurface, createChannelControl } from "./channelControl.ts";
import { ClientSinkRegistry } from "./clientSinkRegistry.ts";
import { CommandIdempotencyGate } from "./commandIdempotency.ts";
import { ConnectionServer } from "./connectionServer.ts";
import type { DurablePushLog } from "./durablePushLog.ts";
import { getRegisteredMethod, listRegisteredMethods, type MethodCtx } from "./methodRegistry.ts";
import { registerBuiltinMethods } from "./methods.ts";
import { makePushFrame, SIDECAR_INSTANCE_ID } from "./push.ts";
import {
    err,
    getTurnKey,
    normalizeError,
    ok,
    toCommandOutcome,
    withRequestId,
} from "./rpcResponse.ts";
import { RuntimeConfiguration, type RuntimeConfigurationOptions } from "./runtimeConfiguration.ts";
import { SessionEventLog } from "./sessionEventLog.ts";
import { StdioTransport } from "./stdioTransport.ts";
import type { Transport } from "./transport.ts";
import { parseJsonPointer } from "./validation.ts";
import { WorkPushAdapter } from "./workPushAdapter.ts";
import { WorkspaceCleanupService } from "./workspaceCleanup.ts";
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

/**
 * Per-locale notice sent once per IM workspace when local tools are first
 * enabled. Keyed by the client's `uiLocale` from `initialize`. Anything not in
 * the table (including undefined locale before handshake) falls back to
 * English. Adding a new locale is one map entry plus one translation.
 */
const IM_TOOLS_ENABLED_NOTICES: Readonly<Record<SupportedLocale, string>> = {
    en: "Local tools are enabled for this chat. Commands run inside the authorised directory and are gated by the admin rule set.",
    zh: "此对话已启用本地工具。命令将在已授权目录执行,并受管理员规则限制。",
};

function imToolsEnabledNotice(locale: SupportedLocale | undefined): string {
    return IM_TOOLS_ENABLED_NOTICES[locale ?? "en"] ?? IM_TOOLS_ENABLED_NOTICES.en;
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
    private readonly associationWatcher: AssociationFileWatcher;
    private readonly associationSnapshots = new Map<WorkspaceId, AssociationSnapshot>();
    private associationRefresh: Promise<void> = Promise.resolve();
    readonly artifacts: ArtifactStore;
    private readonly artifactDeliverer: ArtifactDeliverer;
    private readonly artifactSettings = new ArtifactChannelSettings();

    canQueueArtifactDelivery(channelId: string): boolean {
        return (
            this.artifactSettings.enabled(channelId) &&
            Boolean(this.channelRegistry.maxAttachmentBytes(channelId))
        );
    }
    private readonly cleanupGate = new WorkspaceCleanupGate((key) => {
        const runtime = this.workspaces?.get(asWorkspaceId(key));
        const route = parseImCwd(key);
        const policy = route ? this.imPolicyStore.resolve(route) : undefined;
        return [
            ...(runtime
                ? [runtime.executionCwd, ...runtime.associatedRoots()]
                : this.associationStore.resolve(asWorkspaceId(key)).roots),
            ...(policy?.executionDir.mode === "custom" && policy.executionDir.path
                ? [policy.executionDir.path]
                : []),
        ];
    });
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
    /**
     * Workspace directory associations — the directories a workspace may
     * reach beyond its own root. Read on every use (the store is uncached),
     * so a change made by one client reaches every other workspace in the
     * process without a rebuild.
     */
    readonly associationStore: WorkspaceAssociationStore;
    private readonly clientContext = new AsyncLocalStorage<ClientCapabilities>();

    private get requestUiLocale(): SupportedLocale | undefined {
        return this.clientContext.getStore()?.uiLocale;
    }
    /**
     * Snapshot of the channel ids that actually started during the most
     * recent `start()`. The `initialize` response surfaces this set so the
     * client can gate channel-aware UI on it. Empty until `start()` runs.
     */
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
    dispatchRpc(req: RpcRequest): Promise<RpcResponse> {
        return this.handleRpcRequest(req);
    }

    dispatchClientRpc(req: RpcRequest, capabilities: ClientCapabilities): Promise<RpcResponse> {
        return this.clientContext.run(capabilities, () => this.handleRpcRequest(req));
    }

    supportsClientCapability(name: string): boolean {
        // In-process callers are current sidecar code and can consume the full shape.
        return (
            this.clientContext.getStore()?.[name] === true ||
            this.clientContext.getStore() === undefined
        );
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
        this.associationWatcher = new AssociationFileWatcher({
            filePath: workspaceAssociationsPath(),
            onChange: () => this.refreshExternalAssociations(),
        });
        this.sessionEvents = new SessionEventLog(512, options.pushLog);
        this.clientSinkRegistry = options.clientSinkRegistry ?? new ClientSinkRegistry();
        this.channelRegistry = new ChannelRegistry();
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
            (record) => {
                const target = record.delivery?.target;
                if (!target || !this.artifactSettings.enabled(target.channelId)) return false;
                const route = this.conversationRouter?.findRouteByWorkspace(
                    record.workspace,
                    record.sessionId,
                );
                if (
                    !route ||
                    route.channelId !== target.channelId ||
                    route.peerId !== target.peerId ||
                    route.chatId !== target.chatId
                )
                    return false;
                const policy = this.imPolicyStore.resolve(route);
                return policy.tools.fsTools === "allow" && policy.executionDir.mode === "per-chat";
            },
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
        this.workPush = new WorkPushAdapter((frame) => this.workspacePush.sendToClients(frame));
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
                execute: (entry) => this.executeQueuedWork(entry),
                recover: async (entry) => {
                    await this.dispatchQueueRpc(
                        createRpcRequest(`${entry.queueId}:recover`, RPC.sessionAttach, {
                            workspace: asWorkspaceId(entry.workspace),
                            sessionId: asSessionId(entry.sessionId),
                        }),
                    );
                },
            },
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
        // Explicitly register all builtin method handlers instead of relying on module-level side-effect imports.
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
                worktreeStart: this.worktreeHandoff,
                artifactStore: this.artifacts,
            },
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
                }),
        });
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
        void this.notifyMemoryConsumers(dirKey).catch((error) =>
            log.warn("memory notification failed", error),
        );
    }

    private async notifyMemoryConsumers(dirKey?: string): Promise<void> {
        await Promise.all(
            this.workspaces.list().map(async (workspace) => {
                if (
                    dirKey !== undefined &&
                    workspaceKey(workspace.resourceOwners.memory) !== dirKey
                ) {
                    if (workspace.scope.kind !== "im") return;
                    const roots = () => [
                        ...workspace.associatedRoots(),
                        ...(workspace.inheritsManagedGlobalMemory()
                            ? this.managedGlobalMemoryRoots()
                            : []),
                    ];
                    const candidates = roots();
                    const owners = await Promise.all(candidates.map(resolveMemoryRoot));
                    const current = new Set(roots());
                    if (
                        !owners.some(
                            (owner, index) =>
                                current.has(candidates[index]) && workspaceKey(owner) === dirKey,
                        )
                    )
                        return;
                }
                if (this.workspaces.get(workspace.workspaceKey) === workspace)
                    this.workspacePush.emit(
                        PushMethods.MemoryChanged,
                        workspace.workspaceKey,
                        undefined,
                        {},
                    );
            }),
        );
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
        this.captureAssociationSnapshots();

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
        const startWatcher = this.associationWatcher
            .start()
            .then(async () => {
                if (this.stopped) await this.associationWatcher.stop();
            })
            .catch((err: unknown) => {
                log.warn(`association watcher failed to start: ${String(err)}`);
            });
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
    private conversationActivityTimer: ReturnType<typeof setTimeout> | undefined;
    private readonly onRouterConversation = () => this.broadcastConversationsChanged();
    private readonly onRouterActivity = () => {
        if (this.conversationActivityTimer !== undefined) return;
        // A fixed window bounds restoration latency even during continuous traffic.
        this.conversationActivityTimer = setTimeout(() => {
            this.conversationActivityTimer = undefined;
            this.broadcastConversationsChanged();
        }, 100);
        this.conversationActivityTimer.unref?.();
    };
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
        await this.associationWatcher.stop();
        await this.associationRefresh;
        this.channelBindBroker.off("status", this.onBrokerStatus);
        this.conversationRouter?.off("conversation", this.onRouterConversation);
        this.conversationRouter?.off("activity", this.onRouterActivity);
        if (this.conversationActivityTimer !== undefined)
            clearTimeout(this.conversationActivityTimer);
        this.conversationActivityTimer = undefined;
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
            this.channelLogger(channelId),
            this.inbox,
            () => this.channelRegistry.getDeliveryBinding(channelId),
            async (message, target, batch) => {
                if (!message.bindingId) throw new Error("inbound binding is missing");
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
                    await this.work.enqueueInbound({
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

    private async executeQueuedWork(entry: WorkQueueEntry): Promise<AgentMessage> {
        let createSession = entry.createSession === true;
        if (entry.kind === "scheduled" && createSession) {
            const existing = await this.dispatchRpc(
                createRpcRequest(`${entry.queueId}:probe`, RPC.sessionHistory, {
                    workspace: asWorkspaceId(entry.workspace),
                    sessionId: asSessionId(entry.sessionId),
                }),
            );
            if (existing.ok) createSession = false;
            else if (existing.error.code !== ErrorCodes.NotFound)
                throw Object.assign(new Error(existing.error.message), {
                    code: existing.error.code,
                });
        }
        if (entry.kind === "scheduled" && createSession) {
            const result = await this.dispatchQueueRpc(
                createRpcRequest(entry.queueId, RPC.sessionCreate, {
                    workspace: asWorkspaceId(entry.workspace),
                    sessionId: asSessionId(entry.sessionId),
                    initialPrompt: entry.payload.text,
                }),
            );
            return this.queuedReply(result);
        }
        if (!createSession)
            await this.dispatchQueueRpc(
                createRpcRequest(`${entry.queueId}:attach`, RPC.sessionAttach, {
                    workspace: asWorkspaceId(entry.workspace),
                    sessionId: asSessionId(entry.sessionId),
                }),
            );
        let text = entry.payload.text;
        let attachments: string[] | undefined;
        if (entry.kind === "inbound") {
            const staged = await stageMedia(entry.payload.media, entry.workspace);
            text = withUndeliveredNote(text, staged);
            attachments = staged.ids;
        }
        const target = entry.deliveryTarget;
        const inboundPeerId =
            entry.kind === "inbound"
                ? (target?.peerId ?? parseImCwd(entry.workspace)?.peerId)
                : undefined;
        const dispatch = () => {
            const run = () =>
                this.dispatchQueueRpc(
                    createRpcRequest(entry.queueId, RPC.sessionPrompt, {
                        workspace: asWorkspaceId(entry.workspace),
                        sessionId: asSessionId(entry.sessionId),
                        text,
                        ...(attachments ? { attachments } : {}),
                    }),
                );
            return withInboundMessageMeta(
                entry.workspace,
                entry.sessionId,
                { sender: inboundPeerId, sentAt: entry.enqueuedAt },
                run,
            );
        };
        const result =
            entry.kind === "inbound" && target?.bindingId
                ? await withArtifactOrigin(
                      {
                          workspace: entry.workspace,
                          sessionId: entry.sessionId,
                          target: { ...target, bindingId: target.bindingId },
                      },
                      dispatch,
                  )
                : await dispatch();
        return this.queuedReply(result);
    }

    private async dispatchQueueRpc(request: RpcRequest): Promise<RpcResponse> {
        // The persisted operation id already supplies getResult/accept/drive
        // recovery. A commandId would additionally cache session_busy and
        // replay that transient failure instead of admitting the retry.
        const response = await this.dispatchRpc(request);
        if (!response.ok)
            throw Object.assign(new Error(response.error.message), { code: response.error.code });
        return response;
    }

    private queuedReply(response: RpcResponse): AgentMessage {
        if (!response.ok) throw new Error("queue response changed after validation");
        const message = (response.result as { assistantMessage?: AgentMessage } | undefined)
            ?.assistantMessage;
        if (!message) throw new Error("queued session returned no assistant message");
        return message;
    }

    /** Channel logger — scope carries the channelId; satisfies channels' Logger. */
    private channelLogger(channelId: string): Logger {
        return createLogger(`channel:${channelId}`);
    }

    // ─────────── internals ───────────

    /**
     * Handles an RpcRequest via the same path as NDJSON dispatch — handler
     * registry + middleware + RpcHandlerError -> RpcResponse.error translation
     * are all preserved. Used by in-process tools that self-RPC (see
     * `RpcDispatch.call` on the sidecar side) to avoid splitting RPC across
     * processes. No `not_initialized` gate here: in-process callers have no
     * handshake to perform. ConnectionServer gates both stdio and socket clients.
     */
    async handleRpcRequest(req: RpcRequest): Promise<RpcResponse> {
        const reg = getRegisteredMethod(req.method);
        if (!reg) {
            return err(req.id, ErrorCodes.UnknownMethod, `unknown method: ${req.method}`);
        }

        // Schema validation — only when the registration declared a typebox
        // schema. Failures short-circuit with `invalid_params` carrying the
        // JSON-pointer paths so clients and logs can diagnose the offending
        // field without exposing the raw request payload.
        if (reg.schema) {
            const errors = Value.Errors(reg.schema, req.params);
            if (errors.length > 0) {
                const issues: RpcValidationIssue[] = errors.map((e) => ({
                    path: parseJsonPointer(e.instancePath),
                    message: e.message ?? "validation error",
                    schema: e.schemaPath,
                }));
                return err(req.id, ErrorCodes.InvalidParams, "parameter validation failed", {
                    issues,
                } satisfies RpcValidationErrorData);
            }
        }

        if (!reg.options.command || req.commandId === undefined) {
            return await this.executeRpcRequest(req, reg);
        }
        if (typeof req.commandId !== "string" || req.commandId.length === 0) {
            return err(req.id, ErrorCodes.InvalidParams, "commandId must be a non-empty string");
        }

        // Key/fingerprint extraction stays here (the gate knows nothing
        // about RpcRequest); error frames are minted here too — their
        // message strings are wire contract asserted verbatim by
        // commandIdempotency.test.ts.
        const key = `${req.method}\u0000${req.commandId}`;
        const fingerprint = JSON.stringify(req.params ?? null);
        const turnKey = reg.options.turnStart ? getTurnKey(req.params) : undefined;
        const result = this.idempotency.run(key, fingerprint, turnKey, () =>
            this.executeRpcRequest(req, reg).then(toCommandOutcome),
        );
        if (result === "conflict") {
            return err(
                req.id,
                ErrorCodes.CommandIdConflict,
                "commandId was already used with different request parameters",
            );
        }
        if (result === "busy") {
            return err(
                req.id,
                ErrorCodes.SessionBusy,
                "a turn command is already active for this session",
            );
        }
        return withRequestId(req.id, await result);
    }

    private async executeRpcRequest(
        req: RpcRequest,
        reg: NonNullable<ReturnType<typeof getRegisteredMethod>>,
    ): Promise<RpcResponse> {
        const params = (req.params ?? {}) as Record<string, unknown>;
        const cwd = params[reg.routeParam ?? "workspace"];
        if (
            typeof cwd !== "string" ||
            req.method === RPC.workspaceCleanup ||
            req.method === RPC.workspaceCleanupPreview ||
            req.method === RPC.worktreeRemove ||
            req.method === RPC.worktreeCleanup
        ) {
            return this.executeAdmittedRpcRequest(req, reg);
        }
        try {
            return await this.cleanupGate.run(cwd, () => this.executeAdmittedRpcRequest(req, reg));
        } catch (error) {
            return normalizeError(req.id, error);
        }
    }

    private async executeAdmittedRpcRequest(
        req: RpcRequest,
        reg: NonNullable<ReturnType<typeof getRegisteredMethod>>,
    ): Promise<RpcResponse> {
        try {
            let workspace: WorkspaceRuntime | undefined;
            let cwd: WorkspaceId = WORKSPACE_ANY;
            if (reg.routeParam) {
                const params = (req.params ?? {}) as Record<string, unknown>;
                const route = params[reg.routeParam];
                if (typeof route !== "string" || route.length === 0) {
                    return err(
                        req.id,
                        ErrorCodes.InvalidParams,
                        `missing required field: ${reg.routeParam}`,
                    );
                }
                cwd = asWorkspaceId(route);
            }
            if (reg.ensureWorkspace) {
                if (!reg.routeParam || cwd === WORKSPACE_ANY) {
                    return err(
                        req.id,
                        ErrorCodes.InvalidParams,
                        `missing required field: ${reg.routeParam ?? "workspace"}`,
                    );
                }
                // ensureWorkspace always resolves a runtime (failures throw, caught by outer normalizeError)
                workspace = await this.ensureWorkspace(cwd);
            }
            const ctx: MethodCtx<unknown, boolean> = {
                id: req.id,
                workspace,
                cwd,
                server: this,
                params: req.params,
            };
            const result = await reg.handler(ctx);
            return ok(req.id, result);
        } catch (e) {
            return normalizeError(req.id, e);
        }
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
            if (!wasLive) this.captureAssociationSnapshot(cwd);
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

    /**
     * Drop every cached IM workspace for a channel after an admin policy write.
     * Without this, `ensureWorkspace` early-returns from the workspace cache
     * and the new policy would not take effect until a sidecar restart.
     *
     * TRADEOFF: this releases attached sessions and interrupts any in-flight
     * turn on those workspaces. Acceptable for a low-frequency admin action;
     * must not be wired into a hot path (e.g. every inbound message).
     */
    async invalidateImWorkspaces(channelId: string): Promise<void> {
        const keys = this.channelRegistry.workspacesForChannel(channelId);
        // Enqueue the notice BEFORE dispose: disposeWorkspace clears
        // sessionEvents and tears down listeners, so the frame must be
        // enqueued first to reach the client at all. This is enqueue-ordering
        // only — emitPush uses a fire-and-forget async write, so dispose is
        // intentionally not awaited on it. interruptedCount is hardcoded to 1:
        // each IM workspace currently hosts a single live conversation. If IM
        // ever supports parallel turns per workspace, count from sessionEvents
        // or the router instead.
        for (const key of keys) {
            this.workspacePush.emit(
                PushMethods.ImWorkspacesInvalidated,
                asWorkspaceId(key),
                undefined,
                {
                    channelId,
                    interruptedCount: 1,
                },
            );
        }
        for (const key of keys) {
            await this.disposeWorkspace(asWorkspaceId(key));
        }
    }

    /**
     * Server-side policy write entry points. Persist via the store, then drop
     * every cached workspace for that channel so the next ensureWorkspace
     * constructs a WorkspaceRuntime with the new policy. Without this step
     * the new policy would only take effect on sidecar restart.
     *
     * After invalidating, broadcast an `im.policy_changed` push so any open
     * desktop editor re-pulls `imPolicy.get` on the same tick. The broadcast
     * is best-effort — a handler error must not abort the write.
     *
     */
    async setImChannelDefault(
        channelId: string,
        patch: Parameters<ImWorkspacePolicyStore["setChannelDefault"]>[1],
    ): Promise<void> {
        await this.imPolicyStore.setChannelDefault(channelId, patch);
        await this.invalidateImWorkspaces(channelId);
        this.broadcastImPolicyChanged(channelId);
        this.broadcastChannelStatus(
            this.channelControl.toStatusEntry(this.channelBindBroker.status(channelId)),
        );
    }

    async setImChatOverride(
        route: Parameters<ImWorkspacePolicyStore["setChatOverride"]>[0],
        patch: Parameters<ImWorkspacePolicyStore["setChatOverride"]>[1],
    ): Promise<void> {
        await this.imPolicyStore.setChatOverride(route, patch);
        await this.invalidateImWorkspaces(route.channelId);
        this.broadcastImPolicyChanged(route.channelId);
        this.broadcastChannelStatus(
            this.channelControl.toStatusEntry(this.channelBindBroker.status(route.channelId)),
        );
    }

    async clearImChatOverride(
        input: { route: ImRoute } | { chatKey: string },
        channelId: string,
    ): Promise<void> {
        if ("route" in input) {
            await this.imPolicyStore.clearChatOverride(input.route);
        } else {
            await this.imPolicyStore.clearChatOverrideByKey(channelId, input.chatKey);
        }
        await this.invalidateImWorkspaces(channelId);
        this.broadcastImPolicyChanged(channelId);
        this.broadcastChannelStatus(
            this.channelControl.toStatusEntry(this.channelBindBroker.status(channelId)),
        );
    }

    /** Resolve a registered provider's endpoint for model discovery (provider.listModels "saved" branch). */
    getProviderEndpoint(
        providerId: string,
    ): { baseUrl: string; api: CustomProviderApi } | undefined {
        return this.configuration.getProviderEndpoint(providerId);
    }

    /** Build the pi Provider for a registered id (provider.testConnection "saved" branch). */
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
        for (const ws of this.workspaces.list()) {
            ws.reloadAgentsNow(
                await loadAgents({
                    builtinDir,
                    userDirs: resolveAgentDirs(ws.configSources),
                }),
            );
        }
    }

    /** Update MCP defaults for future builds; live sessions retain their toolset until release. */
    async reloadMcpServers(): Promise<void> {
        this.configuration.reloadMcpServers();
    }

    /** IM channel control surface consumed by the `channels.*` handlers.
     *  A data property rather than a getter: tests stub the whole surface to
     *  drive bind error paths, and `readonly` is compile-time only. */
    readonly channels: ChannelControl;

    /**
     * The global rules an IM workspace on `channelId` evaluates against: the
     * user's `commandPermissions` plus extension allow-rules, merged the same
     * way the workspace permission thunk does. A malformed taco.json yields no
     * global rules instead of failing the whole policy editor.
     */
    private async imPolicyGlobalRules(
        channelId: string,
    ): Promise<{ allow: string[]; deny: string[] }> {
        let allow: string[] = [];
        let deny: string[] = [];
        try {
            const base = validateCommandPermissions(
                readGlobalConfig().commandPermissions,
                "taco.json",
            );
            allow = base.allow ?? base.rules ?? [];
            deny = base.deny ?? [];
        } catch (e) {
            log.warn(`imPolicy.get: ignoring invalid commandPermissions: ${String(e)}`);
        }
        const extensions = await activateExtensions(this.extensionRegistry, {
            cwd: join(makeImSessionsRoot(tacoHome(), channelId), "scratch"),
            isIm: true,
        });
        try {
            return {
                allow: Array.from(new Set([...allow, ...extensions.commandPermissionRules()])),
                deny,
            };
        } finally {
            await extensions.dispose();
        }
    }

    /** IM workspace policy control surface consumed by the `imPolicy.*` handlers. */
    readonly imPolicy: ImPolicyControl = {
        get: async (params) => {
            const channelId = params.channelId;
            // The stored document may still hold legacy `binding` /
            // `perChatScratch` fields; normalize on read so the editor only
            // ever sees the canonical `executionDir` shape.
            const doc = normalizePolicyDocument(this.imPolicyStore.readDocument(channelId));
            const conversations = this.conversationRouter?.listAll(channelId) ?? [];
            const overrides = describeImChatOverrides(doc, channelId, conversations);
            const peerId = params.peerId;
            const chatId = params.chatId;
            const wantsChat = !!(peerId && chatId);
            const chatOverride = wantsChat
                ? (doc.chats?.[
                      chatPolicyKey({
                          channelId,
                          peerId: peerId as string,
                          chatId: chatId as string,
                      })
                  ] ?? null)
                : null;
            const resolved = wantsChat
                ? this.imPolicyStore.resolve({
                      channelId,
                      peerId: peerId as string,
                      chatId: chatId as string,
                  })
                : resolveChannelDefaultFromDocument(doc);
            const route: ImRoute | null = wantsChat
                ? {
                      channelId,
                      peerId: peerId as string,
                      chatId: chatId as string,
                  }
                : null;
            const commandPermissions = await this.imPolicyGlobalRules(channelId);
            return {
                channelId,
                scope: wantsChat ? "chat" : "channel",
                channelDefault: doc.default ?? {},
                resolved,
                chatOverride,
                hasOverride: chatOverride !== null,
                overrides,
                sources: describeImPolicySources(doc, route),
                rules: describeImPolicyRules(doc, route, commandPermissions),
            };
        },
        setChannelDefault: (channelId, patch) => this.setImChannelDefault(channelId, patch),
        setChatOverride: (route, patch) => this.setImChatOverride(route, patch),
        clearChatOverride: (input, channelId) => this.clearImChatOverride(input, channelId),
    };

    /**
     * Workspace directory-association control surface, consumed by the
     * `workspace.associations.*` handlers.
     *
     * The store is file-backed and read on every use, while live catalogs need
     * an explicit refresh after a write. The server owns that refresh and the
     * push fan-out: affected workspaces must be addressed by the server that
     * owns them, and in daemon mode the IM workspaces live on the resident host
     * rather than on the connection server that received the request.
     */
    readonly associations: WorkspaceAssociationsControl = {
        get: (key) => this.associationStore.get(key),
        set: async (key, write) => {
            const stored = await this.associationStore.set(key, write);
            await this.refreshAssociationsFor(key);
            this.broadcastAssociationsChanged(key);
            return stored;
        },
        resolve: (workspace) => this.associationStore.resolve(workspace),
        broadcastChanged: (key) => this.broadcastAssociationsChanged(key),
    };

    /**
     * Re-scan the catalogs of every workspace whose associations changed.
     *
     * The store is uncached, so the next scan already sees the new grants;
     * what the server owns is the *trigger* — a live workspace holds a
     * frozen skill catalog and a frozen agent catalog, and only the server
     * knows which workspaces a key affects (conversation / peer / channel
     * inheritance).
     */
    private refreshAssociationsFor(key: WorkspaceAssociationKey): Promise<void> {
        return this.enqueueAssociationRefresh(async () => {
            const builtinDir = join(resourceRoot(), "agents", "builtin");
            for (const cwd of this.workspaces.keys()) {
                if (!associationAffectsWorkspace(cwd, key)) continue;
                const ws = this.workspaces.get(cwd);
                if (!ws) continue;
                await this.refreshAssociationWorkspace(cwd, ws, builtinDir);
            }
        });
    }

    private captureAssociationSnapshots(): void {
        for (const cwd of this.workspaces.keys()) this.captureAssociationSnapshot(cwd);
    }

    private captureAssociationSnapshot(cwd: WorkspaceId): void {
        this.associationSnapshots.set(
            cwd,
            snapshotAssociationResolution(this.associationStore.resolve(cwd)),
        );
    }

    private refreshExternalAssociations(): Promise<void> {
        return this.enqueueAssociationRefresh(() => this.refreshExternalAssociationsOnce());
    }

    private enqueueAssociationRefresh(task: () => Promise<void>): Promise<void> {
        const next = this.associationRefresh.then(task);
        this.associationRefresh = next.catch((error) => {
            log.warn(`association refresh failed: ${String(error)}`);
        });
        return next;
    }

    private async refreshExternalAssociationsOnce(): Promise<void> {
        const builtinDir = join(resourceRoot(), "agents", "builtin");
        for (const cwd of this.workspaces.keys()) {
            const ws = this.workspaces.get(cwd);
            if (!ws) continue;
            const previous = this.associationSnapshots.get(cwd);
            const currentResolution = this.associationStore.resolve(cwd);
            const current = snapshotAssociationResolution(currentResolution);
            if (sameAssociationSnapshot(previous, current)) continue;
            try {
                await this.refreshAssociationWorkspace(cwd, ws, builtinDir, current);
            } catch (error) {
                log.warn(`association refresh failed for ${cwd}: ${String(error)}`);
                continue;
            }
            const keys = [previous?.source, current.source].filter(isAssociationKey);
            if (keys.length === 0) {
                this.broadcastAssociationsChangedForWorkspace(cwd, {
                    scope: "workspace",
                    id: cwd,
                });
            } else {
                for (const key of uniqueAssociationKeys(keys)) {
                    this.broadcastAssociationsChangedForWorkspace(cwd, key);
                }
            }
        }
    }

    private async refreshAssociationWorkspace(
        cwd: WorkspaceId,
        ws: WorkspaceRuntime,
        builtinDir: string,
        current = snapshotAssociationResolution(this.associationStore.resolve(cwd)),
    ): Promise<void> {
        const previous = this.associationSnapshots.get(cwd);
        const previousEntries = previous?.entries ?? [];
        const skillsChanged =
            orderedGrantRoots(previousEntries, "skills") !==
            orderedGrantRoots(current.entries, "skills");
        const agentsChanged =
            orderedGrantRoots(previousEntries, "agents") !==
            orderedGrantRoots(current.entries, "agents");
        if (skillsChanged) await ws.reloadSkillsNow();
        if (agentsChanged) {
            ws.reloadAgentsNow(
                await loadAgents({
                    builtinDir,
                    userDirs: resolveAgentDirs(ws.configSources),
                }),
            );
        }
        this.associationSnapshots.set(cwd, current);
    }

    private broadcastAssociationsChangedForWorkspace(
        workspace: WorkspaceId,
        key: WorkspaceAssociationKey,
    ): void {
        this.workspacePush.emit(PushMethods.WorkspaceAssociationsChanged, workspace, undefined, {
            key,
        });
    }

    /** Fans a channel binding transition out to every workspace. Binding is
     *  process-level, but push frames are workspace-routed, so each open
     *  workspace gets a copy — the client dedupes by channelId. IM workspaces
     *  are skipped for the same reason as broadcastConversationsChanged: they
     *  scale with conversation count and never render the Channels pane. */
    broadcastChannelStatus(channel: ChannelStatusEntry): void {
        for (const cwd of this.workspaces.keys()) {
            if (cwd.startsWith(IM_CWD_PREFIX)) continue;
            this.workspacePush.emit(PushMethods.ChannelStatusChanged, cwd, undefined, { channel });
        }
    }

    /** One process-wide refresh reaches clients even with no local runtime. */
    broadcastConversationsChanged(): void {
        if (this.conversationActivityTimer !== undefined)
            clearTimeout(this.conversationActivityTimer);
        this.conversationActivityTimer = undefined;
        const frame = makePushFrame({
            method: PushMethods.ConversationsChanged,
            workspace: WORKSPACE_ANY,
            params: {},
        });
        void this.workspacePush
            .sendToClients(frame)
            .catch((error) => log.warn("conversation refresh failed", error));
    }

    broadcastModelsChanged(): void {
        // Workspace-dimensioned push (no session) — desktop re-pulls
        // providers.list / session.listModels for this workspace. IM workspaces
        // don't render a model picker, so skip them like the other broadcasts.
        for (const cwd of this.workspaces.keys()) {
            if (cwd.startsWith(IM_CWD_PREFIX)) continue;
            this.workspacePush.emit(PushMethods.ModelsChanged, cwd, undefined, {});
        }
    }

    /**
     * Workspace-dimensioned invalidate: a policy write landed for `channelId`.
     * Non-IM workspaces host the Channels pane (where the editor lives), so
     * they get the push; IM workspaces are skipped because they don't render
     * the Channels pane and the policy takes effect on the next ensureWorkspace.
     *
     * Intentionally not scoped by channel on the receiving end: each
     * non-IM workspace sees the push, and the client filters by channelId
     * in `useImPolicy.onImPolicyChanged`. A typical desktop has 1–2 fs
     * workspaces, so the wasted frame is negligible vs. plumbing a
     * channel→workspaces registry for a one-line saving.
     */
    broadcastImPolicyChanged(channelId: string): void {
        for (const cwd of this.workspaces.keys()) {
            if (cwd.startsWith(IM_CWD_PREFIX)) continue;
            this.workspacePush.emit(PushMethods.ImPolicyChanged, cwd, undefined, { channelId });
        }
    }

    /**
     * Fan out association changes only to workspaces whose effective roots may change.
     * The frame names the affected workspace; the key retains the caller's spelling
     * so editors can match their request. associationAffectsWorkspace normalizes both
     * sides for routing, including channel and peer inheritance.
     */
    broadcastAssociationsChanged(key: WorkspaceAssociationKey): void {
        for (const cwd of this.workspaces.keys()) {
            if (!associationAffectsWorkspace(cwd, key)) continue;
            this.workspacePush.emit(PushMethods.WorkspaceAssociationsChanged, cwd, undefined, {
                key,
            });
        }
    }
}

interface AssociationSnapshot {
    readonly entries: readonly { path: string; grants?: { agents?: boolean; skills?: boolean } }[];
    readonly source?: WorkspaceAssociationKey;
}

function snapshotAssociationResolution(resolution: {
    readonly entries: AssociationSnapshot["entries"];
    readonly source?: WorkspaceAssociationKey;
}): AssociationSnapshot {
    return {
        entries: resolution.entries.map((entry) => ({
            path: entry.path,
            ...(entry.grants ? { grants: { ...entry.grants } } : {}),
        })),
        ...(resolution.source ? { source: { ...resolution.source } } : {}),
    };
}

function sameAssociationSnapshot(
    previous: AssociationSnapshot | undefined,
    current: AssociationSnapshot,
): boolean {
    return JSON.stringify(previous) === JSON.stringify(current);
}

function orderedGrantRoots(
    entries: AssociationSnapshot["entries"],
    grant: "agents" | "skills",
): string {
    return JSON.stringify(associatedRootsWithGrant(entries, grant));
}

function isAssociationKey(value: unknown): value is WorkspaceAssociationKey {
    if (!value || typeof value !== "object") return false;
    const key = value as { scope?: unknown; id?: unknown };
    return (
        (key.scope === "workspace" || key.scope === "peer" || key.scope === "channel") &&
        typeof key.id === "string"
    );
}

function uniqueAssociationKeys(
    keys: readonly WorkspaceAssociationKey[],
): WorkspaceAssociationKey[] {
    const seen = new Set<string>();
    return keys.filter((key) => {
        const identity = `${key.scope}:${key.id}`;
        if (seen.has(identity)) return false;
        seen.add(identity);
        return true;
    });
}
