import { EventEmitter } from "node:events";
import { lstat, readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { createModels } from "@earendil-works/pi-ai/compat";
import type {
    BotProfile,
    CustomModelEntry,
    CustomProviderConfig,
    ImChatType,
    InstructionsConfig,
    McpServerConfig,
    RpcCall,
    SessionId,
    SkillDiagnosticEntry,
    SupportedLocale,
    WorkspaceAssociationEntry,
    WorkspaceAssociationResolution,
    WorkspaceId,
} from "@taco-ai/protocol";
import { asSessionId } from "@taco-ai/protocol";
import type { AgentDefinition, SubagentContextMode } from "../agents/types.ts";
import type { ArtifactStore } from "../artifacts/artifactStore.ts";
import {
    DEFAULT_IM_WORKSPACE_POLICY,
    type ImWorkspacePolicy,
} from "../channels/imWorkspacePolicy.ts";
import { CheckpointManager } from "../checkpoints/manager.ts";
import type { CheckpointMeta, CheckpointStore, RestoreOutcome } from "../checkpoints/store.ts";
import type { ResolvedCompaction } from "../config/config.ts";
import { defaultSessionsRoot } from "../config/config.ts";
import { DEFAULT_PRODUCT_NAME } from "../config/productIdentity.ts";
import {
    resolveWorkspaceConfigSources,
    type WorkspaceConfigSources,
} from "../config/workspaceConfigSources.ts";
import type { WorkspaceExtensionSet } from "../extensions/index.ts";
import { listGitWorktrees } from "../git/gitService.ts";
import { disposeInOrder } from "../lib/async.ts";
import { createLogger } from "../lib/logger.ts";
import type { MemoryStore } from "../memory/index.ts";
import type { MemoryContextSource } from "../memory/types.ts";
import { createCommandDecisionReviewer } from "../permissions/commandDecisionReviewer.ts";
import type { PermissionBroker } from "../permissions/permissionBroker.ts";
import {
    NoopPlanPushAdapter,
    type PlanPushAdapter,
    type PlanSnapshotPublisher,
} from "../plan/planMode.ts";
import { formatSkillAuthoringGuidance } from "../prompts/skillAuthoringGuidance.ts";
import type {
    AgentHarnessResources,
    AgentHarnessStreamOptions,
    Api,
    Entry,
    JsonlSessionMetadata,
    Model,
    MutableModels,
    PromptTemplate,
    ThinkingLevel,
} from "../runtime/pi/types.ts";
import { JsonlSessionRepo } from "../runtime/pi/values.ts";
import { createWorkspaceSandboxResolvers } from "../sandbox/policyResolver.ts";
import type { CommandResponse } from "../server/rpcTypes.ts";
import type { SkillScanResult, TacoSkill } from "../skills/tacoSkill.ts";
import type { AvailableBotsSnapshot, ImChannelContext } from "../tags/index.ts";
import {
    NoopTaskPushAdapter,
    type TaskPushAdapter,
    type TaskSnapshotPublisher,
} from "../tasks/taskPushAdapter.ts";
import type { BotClusterToolBridge } from "../tools/botClusterTools.ts";
import { WorkspaceFileAccess } from "../tools/fileAccess.ts";
import type { TacoTool } from "../tools/index.ts";
import { orderTools, toolNamesKey } from "../tools/toolOrder.ts";
import type { BackgroundWorkHooks } from "../work/workHooks.ts";
import {
    createWorkspaceStores,
    resolveWorkspaceResourceOwners,
    type WorkspaceResourceOwners,
    type WorkspaceStores,
} from "../workspace/workspaceResources.ts";
import { createWorkspaceScope, type WorkspaceScope } from "../workspace/workspaceScope.ts";
import type { WorktreeStart } from "../worktree/worktreeContext.ts";
import { worktreeCapabilityFromInventory } from "../worktree/worktreeContext.ts";
import type { AttachedSession } from "./harness/attachedSession.ts";
import type { DeferredToolRegistry } from "./harness/deferredToolRegistry.ts";
import { DefaultDeferredToolRegistry } from "./harness/deferredToolRegistry.ts";
import { resolveLiteModel } from "./models/liteModel.ts";
import { findModelById } from "./models/modelLookup.ts";
import {
    applyBuiltinProviders,
    type ModelInfo,
    ModelRegistry,
    type ProviderInfo,
} from "./models/modelRegistry.ts";
import type { ProviderKeyStore } from "./models/providerKeyStore.ts";
import { NodeExecutionEnv } from "./pi/node.ts";
import type { SessionFacts } from "./session/sessionFacts.ts";
import { type AttachOptions, SessionRegistry } from "./session/sessionRegistry.ts";
import type { SessionTaskState } from "./session/sessionTaskState.ts";
import { SkillHotReloader } from "./skillHotReload.ts";
import { AgentSpawner } from "./subagent/agentSpawner.ts";
import { settledSubagentResultIds } from "./subagent/subagentResultsDir.ts";
import {
    assembleWorkspaceTools,
    listVisibleDeferredTools,
    type ToolAccessPolicy,
    type WorkspaceToolBuilderOptions,
    type WorkspaceToolsBuilder,
} from "./toolAssembly.ts";
import {
    createWorkspaceMemoryContext,
    createWorkspacePermissionBroker,
    createWorkspacePromptAssembly,
    createWorkspaceToolContext,
    type GitEnvironmentSnapshot,
    registerExtensionTooling,
    renderParentInstructionsBlock,
    type WorkspacePromptAssembly,
} from "./workspaceAssembly.ts";
import { createWorkspaceScopePolicy, type WorkspaceScopePolicy } from "./workspaceScopePolicy.ts";

const log = createLogger("workspace");

/**
 * WorkspaceRuntime owns live state and delegates session, subagent and model operations.
 * Startup assembly lives in workspaceAssembly/toolAssembly; delegate wiring and disposal
 * stay here so construction order and ownership remain visible.
 */

export type { AttachOptions };

export type WorkspaceRuntimeOptions = WorkspaceRuntimeConfig &
    ({ scope: WorkspaceScope; cwd?: never } | { cwd: WorkspaceId; scope?: never });

interface WorkspaceRuntimeConfig {
    /** Optional host policy checked before execution; history reads remain available. */
    validateExecution?: () => Promise<void>;
    /**
     * Whether a socket connection is still open, supplied by the server.
     * Forwarded to the session registry so an attach that finishes after its
     * connection dropped does not leave a reference nothing would release.
     */
    isConnectionActive?: (connectionId: string) => boolean;
    /** Session persistence root; defaults to $TACO_HOME/sessions (~/.taco/sessions). */
    sessionsRoot?: string;
    /** Default model — either a string id or a Model object. */
    defaultModel?: string | Model<Api>;
    /** Default provider id (scopes model lookup to that provider). */
    defaultProvider?: string;
    /** Custom model registry. */
    models?: MutableModels;
    /** Custom system prompt. */
    systemPrompt?: string;
    /**
     * Instructions injection config (CLAUDE.md / AGENTS.md / DESIGN.md).
     * `undefined` = use defaults (all enabled except DESIGN.md).
     * The hook reads this lazily via the `getInstructionsConfig` thunk on
     * every LLM call, so a `settings.write` patch takes effect without
     * rebuilding the workspace.
     */
    instructionsConfig?: InstructionsConfig;
    /**
     * Product name the assistant calls itself in the system prompt.
     *
     * A startup snapshot: the server resolves it once and hands the same
     * value to every workspace it builds. Unset falls back to the default.
     */
    productName?: string;
    /**
     * Resolver from a configured channel instance id to its safe IM channel
     * identity (platform type + instance id). Supplied by the server; the
     * workspace only calls it for IM workspaces, passing the channelId from
     * its im:// route. Returns `undefined` for unknown ids. `peerId` / `chatId`
     * never reach the resolver — the boundary is enforced here.
     */
    resolveImChannel?: (channelId: string) => ImChannelContext | undefined;
    /** Persisted chatType (`"single" | "group"`) for an IM workspace, if recorded. */
    resolveImChatType?: (workspace: string) => ImChatType | undefined;
    /**
     * Work-layer hooks handed to the subagent spawner. Supplied by the server,
     * which owns the Work store; absent when the workspace is built without one
     * (tests, embedders), in which case background subagents behave as before.
     */
    workHooks?: BackgroundWorkHooks;
    /** Custom toolset. */
    tools?: TacoTool[];
    /** Custom resources (skill / prompt template). */
    resources?: AgentHarnessResources<TacoSkill, PromptTemplate>;
    /** Custom stream options. */
    streamOptions?: AgentHarnessStreamOptions;
    /** Default thinking level for new AttachedSessions; overridable via `attach(opts)`. */
    defaultThinkingLevel?: ThinkingLevel;
    /** Auto-compaction policy; every AttachedSession references this same resolved config. */
    compaction?: ResolvedCompaction;
    /**
     * Per-workspace extension contributions, produced by `activateExtensions`.
     * Holds a frozen snapshot of all contributions active in this workspace.
     * `undefined` when no extensions are configured.
     *
     * The extension registry is process-level and MUST NOT be held by
     * `WorkspaceRuntime` — workspace-level contributions come through here.
     */
    readonly extensions?: Readonly<WorkspaceExtensionSet>;
    /** Subagent definitions (loaded and injected by server.ts); [] = no subagents available. */
    agents?: AgentDefinition[];
    /**
     * UI locale fallback used by the reply_language hook when prompt/steer carries
     * no explicit uiLocale. Unset means the hook injects no <reply_language> tag.
     */
    defaultUiLocale?: SupportedLocale;
    /**
     * Process-level API key store. Required — ModelRegistry derives startup
     * setProvider from store state and hot-updates on store change events.
     * Production builds it unconditionally (see `SidecarServer`); tests
     * pass a fresh `ProviderKeyStore({})` or one seeded with the keys the
     * case needs. We never fall back to `process.env` so the test surface
     * cannot be influenced by ambient shell state.
     */
    providerKeyStore: ProviderKeyStore;
    /** Custom provider configs (registered into the catalog alongside built-ins). */
    customProviders?: readonly CustomProviderConfig[];
    /** User-added models for built-in providers (merged on top of pi's static lists). */
    providerExtraModels?: Record<string, CustomModelEntry[]>;
    /** Static model ids hidden on built-in providers (filtered out of the catalog). */
    providerHiddenModels?: Record<string, string[]>;
    /** Enable user-level memory. Default = enabled. */
    memoryEnabled?: boolean;
    /** Preconstructed stores; borrowed without initialization or disposal. */
    stores?: WorkspaceStores;
    resourceOwners?: WorkspaceResourceOwners;
    configSources?: WorkspaceConfigSources;
    /** Entry point for `tasks.updated` pushes; defaults to NoopTaskPushAdapter. */
    taskPushAdapter?: TaskPushAdapter;
    /** Entry point for `plan.state.updated` pushes; defaults to NoopPlanPushAdapter. */
    planPushAdapter?: PlanPushAdapter;
    /** Hydrate the server's per-session push replay ring before mount/rename/delete pushes. */
    beforeSessionEvent?: (sessionId: SessionId) => Promise<void>;
    /**
     * Resolved IM workspace policy. Absent for non-IM workspaces (nothing
     * filtered). When present, `executionCwd` is used for tool execution
     * while `sessionCwd` stays the storage identity.
     */
    imPolicy?: ImWorkspacePolicy;
    /**
     * Re-resolve the IM policy on demand. Supplied by the server, which owns
     * the policy store; the store reads the file per call (deliberately
     * uncached) so a hand-edited policy is visible without a restart.
     *
     * Without this the assembled toolset would freeze at construction, and a
     * permission change would only reach conversations started afterwards.
     */
    resolveImPolicy?: () => ImWorkspacePolicy | undefined;
    /** Live bot profile resolver for `bot://` workspaces. */
    resolveBotProfile?: () => BotProfile | undefined;
    /** Directory-scoped bot cluster communication bridge for `bot://` and external callers. */
    botClusterBridge?: BotClusterToolBridge;
    /** Live active bots/groups snapshot for `<available_bots>` on `local` / `im://` main sessions. */
    getAvailableBots?: () => AvailableBotsSnapshot | undefined;
    /**
     * resolveAssociations thunk — live associated dirs workspace may write and cd into (user config changes mid-session; captured list stale).
     * Widens COMMAND SCOPE only: command still checked against allow/deny rules (not auto-allowed); MCP/toolsets stay on workspace root. Per-dir agents/skills layer grants resolved separately.
     */
    resolveAssociations?: () => WorkspaceAssociationResolution;
    /** Live filesystem identities from the server registry; never IM scratch paths. */
    resolveManagedGlobalMemoryRoots?: () => readonly string[];
    /** Whether a client can answer command approvals now. See PermissionBrokerOptions.hasApprover. */
    hasApprover?: () => boolean;
    /**
     * In-process self-RPC entry (injected by SidecarServer) so the memory
     * and jobs tools can route through the sidecar's own `dispatchRpc`.
     * Omitted means those tools are wired but their `ctx.call` is undefined
     * (they throw on execute — see `tools/context.ts`).
     */
    dispatchRpc?: (req: RpcCall) => Promise<CommandResponse>;
    /** Server-owned managed handoff. Its presence opts local main sessions into per-turn probing. */
    worktreeStart?: WorktreeStart;
    /** Pre-probed async Git snapshot so workspace startup never blocks on execFileSync. */
    gitEnvironment?: GitEnvironmentSnapshot;
    artifactStore?: ArtifactStore;
    /** Whether `publishArtifact` may be injected for this workspace (default: true). */
    isPublishArtifactEnabled?: () => boolean;
    /**
     * Dynamic-tool candidate directory. When provided, each attached session wires
     * a resident AddTools tool and can load deferred candidates on demand.
     * Defaults to an empty directory (no dynamic-tool capability).
     */
    toolRegistry?: DeferredToolRegistry;
    /**
     * User-writable skill directories to watch for hot reload (from
     * `resolveWorkspaceConfigSources`, filtered to `source: "user"` — the builtin dir
     * ships with the binary and only changes on an app upgrade, i.e. a full
     * restart, so it is never watched). A watcher is only created when this
     * AND `reloadSkills` are both present; either alone leaves reload off,
     * which is the correct default for tests that construct
     * `WorkspaceRuntime` directly without a live server.
     */
    skillDirs?: readonly string[];
    /**
     * The directories to watch, resolved NOW.
     *
     * A thunk, not a value: the watched set follows the configuration, and an
     * associated directory can be granted the skills layer while the
     * workspace is already live. Takes precedence over `skillDirs`.
     */
    resolveWatchDirs?: () => readonly string[];
    /**
     * Re-scan skill directories and return the fresh list plus its load
     * diagnostics. Invoked by the fs watcher (debounced) and by
     * `reloadSkillsNow()`. Injected rather than duplicated here because the
     * scan (loadSourcedSkills → dedupe → frontmatter preload/stamp →
     * diagnostics) already exists as `SidecarServer.loadSkills` — this
     * callback is that same function bound to the workspace's `executionCwd`.
     */
    reloadSkills?: () => Promise<SkillScanResult>;
    /**
     * Load diagnostics from the cold-start scan (malformed SKILL.md, name
     * collisions). Surfaced to clients through `skills.list`. Replaced
     * wholesale on hot reload — see `reloadSkillsNow`.
     */
    skillDiagnostics?: readonly SkillDiagnosticEntry[];
}

export class WorkspaceRuntime extends EventEmitter {
    readonly scope: WorkspaceScope;
    get sessionCwd(): WorkspaceId {
        return this.scope.sessionCwd;
    }
    get executionCwd(): WorkspaceId {
        return this.scope.executionCwd;
    }
    get workspaceKey(): WorkspaceId {
        return this.scope.key;
    }
    private readonly validateExecution?: () => Promise<void>;
    readonly sessionsRoot: string;
    /** Execution environment — cwd is executionCwd. */
    readonly env: NodeExecutionEnv;
    /** Session storage environment — cwd is sessionCwd. Serves JsonlSessionRepo. */
    readonly sessionEnv: NodeExecutionEnv;
    readonly repo: JsonlSessionRepo;
    readonly models: MutableModels;
    /** Startup snapshots plus their live-input renderer. */
    private readonly promptAssembly: WorkspacePromptAssembly;
    /** Startup identity: later configuration changes never rewrite the prompt. */
    private readonly productName: string;
    // Mutable: settings.write hot-reloads the default model when the user
    // picks a provider/model after the sidecar is already running. See
    // setDefaultModel — without live update, session.create would keep using
    // the construction-time fallback (first catalog model) and fail with
    // "Provider is not configured" for the unconfigured fallback provider.
    defaultModel?: Model<Api>;
    /**
     * NOT readonly: `reloadSkillsNow()` rebuilds this (via
     * `renderSystemPrompt`) so the `<available_skills>` section reflects a
     * post-hot-reload skill list for every subsequent `attach`. An
     * already-attached session's own baked prompt is not retroactively
     * edited — same limitation `parentInstructionsBlock` accepts today.
     */
    systemPrompt: string;
    /** Not readonly: `refreshToolset()` replaces it when a policy change alters
     *  the assembled set, so the baked system prompt and the toolset the model
     *  is offered never disagree. */
    tools: TacoTool[];
    /**
     * The built-in tools the access policy removed from `tools`. The model
     * cannot call them; a listing shows them as blocked, so a restricted
     * workspace does not look like it never had those tools.
     *
     * NOT readonly: `refreshToolset()` replaces it when a policy change alters
     * the assembled set.
     */
    policyBlockedTools: TacoTool[];
    /** Re-resolves the IM policy at assembly time — see the constructor. */
    private readonly resolveImPolicy: () => ImWorkspacePolicy | undefined;
    private readonly resolveBotProfile: () => BotProfile | undefined;
    /**
     * The workspace's associated directories, resolved per use — see
     * `WorkspaceRuntimeOptions.resolveAssociations`.
     */
    private readonly resolveAssociations: () => WorkspaceAssociationResolution;
    private readonly resolveManagedGlobalMemoryRoots: () => readonly string[];
    /** Per-session tool builder, retained so refreshToolset uses the same assembly. */
    private readonly toolsBuilder: WorkspaceToolsBuilder;
    private readonly worktreeStart?: WorktreeStart;
    private worktreeAvailable = false;
    private worktreeProbe: Promise<void> | undefined;
    private worktreeProbeFingerprint: string | undefined;
    /** NOT readonly: `reloadSkillsNow()` swaps in a freshly-scanned skill list. */
    resources: AgentHarnessResources<TacoSkill, PromptTemplate>;
    readonly streamOptions: AgentHarnessStreamOptions;
    /**
     * parentInstructionsBlock — mutable (not readonly) rendered parent instructions block inherited by subagents at spawn; recomputed by updateInstructionsConfig() on settings.write (inheritToSubagents/file toggles) so next spawn gets fresh value (AgentSpawner reads via thunk, never pinned string).
     */
    parentInstructionsBlock: string;
    /**
     * Current `InstructionsConfig` for the instructions context hook. Read
     * lazily by `getInstructionsConfig()` (injected into SessionRegistry)
     * so a `settings.write` patch takes effect on the next LLM call without
     * re-attaching sessions. `updateInstructionsConfig()` swaps this in.
     */
    instructionsConfig: InstructionsConfig | undefined;
    /**
     * "Where does a new skill go, and which frontmatter does taco read" block,
     * rendered once from `executionCwd` via `resolveWorkspaceConfigSources`. Unlike
     * `parentInstructionsBlock`, no setting reachable via `settings.write`
     * affects this string, so — unlike that block — there is no
     * recompute-on-update path to mirror.
     */
    readonly skillAuthoringGuidance: string;
    defaultThinkingLevel?: ThinkingLevel;
    /**
     * Per-workspace extension contributions, produced by `activateExtensions`.
     * `undefined` when no extensions are configured.
     */
    readonly extensions?: Readonly<WorkspaceExtensionSet>;
    /** UI locale fallback; see WorkspaceRuntimeOptions.defaultUiLocale. */
    readonly defaultUiLocale?: SupportedLocale;
    /**
     * Auto-compaction policy (one shared ResolvedCompaction for all instances),
     * passed to every AttachedSession. `undefined` means the sidecar gave no
     * config and AttachedSession uses its own default (true / 0.7).
     */
    readonly compaction?: ResolvedCompaction;
    /**
     * Agent-type catalog used to render `<available_agents>`. Set at
     * construction — `renderSystemPrompt` runs before `agentSpawner` is
     * assigned, so the getter `this.agents` is not safe there — and swapped by
     * `reloadAgentsNow` after an `agents.write` / `agents.delete`.
     */
    private agentCatalog: ReadonlyArray<AgentDefinition>;
    /** Storage and configuration identities resolved independently of routing. */
    readonly resourceOwners: WorkspaceResourceOwners;
    readonly configSources: WorkspaceConfigSources;
    /** User-level memory store. */
    readonly memoryStore: MemoryStore;
    /** Context-hook view; IM workspaces may read current + inherited layers. */
    readonly memoryContextStore: MemoryContextSource;
    /** Pre-write snapshots for this workspace; undefined when FS tools are off. */
    readonly checkpointStore: CheckpointStore | undefined;
    readonly permissionBroker: PermissionBroker;
    /** Dynamic-tool candidate directory (enables AddTools when present). */
    readonly toolRegistry: DeferredToolRegistry;
    /** This workspace's extension file-access declarations. */
    readonly fileAccess: WorkspaceFileAccess;

    /** Owns the skill watcher, its debounce timer and the in-flight scan. */
    private readonly skillHotReload: SkillHotReloader;

    /**
     * Skill load warnings from the most recent scan — malformed SKILL.md files
     * and name collisions. Read by the `skills.list` handler. Replaced rather
     * than appended on each scan: these describe the current state of the skill
     * directories, not a running history.
     */
    get skillDiagnostics(): readonly SkillDiagnosticEntry[] {
        return this.skillHotReload.currentDiagnostics();
    }

    /** Resolves when chokidar has completed its initial scan; undefined when no
     *  watcher was created. Tests await this before creating a file; production
     *  need not await it because events that happen before readiness are
     *  covered by the cold-start scan. */
    get skillWatcherReady(): Promise<void> | undefined {
        return this.skillHotReload.ready;
    }

    /**
     * Workspace task push adapter — server calls publishCurrentTaskSnapshot on
     * `session.attached` so attaching an old session immediately shows its tasks.
     *
     * The task store / planState themselves are per-session (see
     * AttachedSession.taskStore); the adapter is session-agnostic and lives here.
     */
    readonly taskAdapter: TaskSnapshotPublisher;
    /**
     * Workspace plan push adapter — the plan tool pushes snapshots on state change.
     * Session-agnostic; the caller injects the concrete sessionId.
     */
    readonly planAdapter: PlanSnapshotPublisher;

    private readonly rebuildWorkspaceTools: () => {
        tools: TacoTool[];
        policyBlocked: TacoTool[];
    };
    /** The three delegate components behind this facade. */
    readonly sessionRegistry: SessionRegistry;
    readonly agentSpawner: AgentSpawner;
    readonly modelRegistry: ModelRegistry;

    /** Subagent definition registry; passes through `agentSpawner.agents`. */
    get agents(): AgentDefinition[] {
        return this.agentSpawner.agents;
    }

    /** The workspace's associated directories, resolved now (they change while it lives). */
    associatedRoots(): readonly string[] {
        return this.resolveAssociations().roots;
    }

    /**
     * The workspace's associated directories with their per-directory grants.
     *
     * Same resolution as `associatedRoots` — the grants ride along with the
     * paths, so a directory the user revoked cannot keep contributing
     * configuration.
     */
    associatedEntries(): readonly WorkspaceAssociationEntry[] {
        return this.resolveAssociations().entries;
    }

    /** Explicit filesystem sources shared by context builds and memory.list. */
    managedGlobalMemoryRoots(): readonly string[] {
        return this.resolveManagedGlobalMemoryRoots();
    }

    /** IM conversation identity, resolved with the workspace scope. */
    get imRouting(): { channelId: string; peerId: string; chatId: string } | undefined {
        return this.scope.kind === "im" ? this.scope.route : undefined;
    }

    private readonly scopePolicy: WorkspaceScopePolicy;

    /** Channels and bots opt in through policy; filesystem workspaces never inherit it here. */
    inheritsManagedGlobalMemory(): boolean {
        return this.scopePolicy.inheritsManagedGlobalMemory();
    }

    /** Expose the active IM/bot tool-access policy for live introspection (e.g. `tools.list`). */
    getToolPolicy(): ToolAccessPolicy | undefined {
        return this.scopePolicy.resolveToolPolicy();
    }

    constructor(options: WorkspaceRuntimeOptions) {
        super();
        this.validateExecution = options.validateExecution;
        this.worktreeStart = options.worktreeStart;
        this.scope = options.scope ?? createWorkspaceScope(options.cwd);
        this.resourceOwners = options.resourceOwners ?? resolveWorkspaceResourceOwners(this.scope);
        this.configSources =
            options.configSources ??
            resolveWorkspaceConfigSources(this.executionCwd, this.resourceOwners.configCwd);
        const isIm = this.scope.kind === "im";
        this.sessionsRoot = defaultSessionsRoot(options.sessionsRoot);
        // Guidance uses the same resolved sources as the workspace skill scan.
        this.skillAuthoringGuidance = formatSkillAuthoringGuidance(
            this.executionCwd,
            this.configSources,
        );
        // Two envs so storage identity and execution location cannot drift.
        this.sessionEnv = new NodeExecutionEnv({ cwd: this.sessionCwd });
        this.env = new NodeExecutionEnv({ cwd: this.executionCwd });
        this.repo = new JsonlSessionRepo({
            fileSystem: this.sessionEnv,
            sessionsRoot: this.sessionsRoot,
        });

        // Model catalog: use the caller's if given, otherwise build an empty one and
        // let applyBuiltinProviders register into it. Credentials come from
        // ProviderKeyStore (a pi CredentialStore) so pi reads keys lazily by provider
        // id rather than via env-name mapping.
        this.models = options.models ?? createModels({ credentials: options.providerKeyStore });
        if (!options.models) {
            // Register all built-in + custom providers here so the defaultModel
            // lookup below can resolve. ModelRegistry's constructor skips its own
            // registration (registerProviders=false) when we did it here.
            applyBuiltinProviders(
                this.models,
                undefined,
                options.customProviders,
                options.providerExtraModels,
                options.providerHiddenModels,
            );
        }
        this.defaultModel = this.resolveDefaultModel(options);

        // extensions (per-workspace) must be assigned before tools / systemPrompt are built.
        this.extensions = options.extensions;

        // Session-agnostic push adapters: mutation tools and
        // publishCurrentTaskSnapshot / the plan tool push through them. The task
        // store / planState are per-session, hydrated at attach time.
        this.taskAdapter = options.taskPushAdapter ?? new NoopTaskPushAdapter();
        this.planAdapter = options.planPushAdapter ?? new NoopPlanPushAdapter();

        const imPolicy = options.imPolicy ?? (isIm ? DEFAULT_IM_WORKSPACE_POLICY : undefined);
        // Tool assembly re-reads the policy through this thunk rather than
        // closing over the value above, so a policy edited after the workspace
        // was constructed is picked up on the next turn. `resolveImPolicy` is
        // supplied by the server (which owns the policy store); without it the
        // constructor-time value is reused, which is what every non-IM
        // workspace and every test wants.
        this.resolveImPolicy = options.resolveImPolicy ?? (() => imPolicy);
        this.resolveBotProfile = options.resolveBotProfile ?? (() => undefined);
        const scopePolicy = createWorkspaceScopePolicy({
            scope: this.scope,
            executionCwd: this.executionCwd,
            workspaceKey: this.workspaceKey,
            resolveImPolicy: () => this.resolveImPolicy(),
            resolveBotProfile: () => this.resolveBotProfile(),
            resolveRawAssociations: options.resolveAssociations,
            resolveImChannel: options.resolveImChannel,
            resolveImChatType: options.resolveImChatType,
            isSessionPlanActive: (sessionId) =>
                this.sessionRegistry.getAttached(sessionId)?.planState.active === true,
        });
        this.scopePolicy = scopePolicy;
        this.resolveAssociations = scopePolicy.resolveAssociations;
        this.resolveManagedGlobalMemoryRoots =
            options.resolveManagedGlobalMemoryRoots ?? (() => []);
        const sandboxResolvers = createWorkspaceSandboxResolvers({
            executionCwd: this.executionCwd,
            workspaceKey: this.workspaceKey,
            getAssociatedRoots: () => this.associatedRoots(),
            getSessionKind: (sessionId) => this.getSessionKind(asSessionId(sessionId)),
            isIm,
            isBotScope: scopePolicy.isBotScope,
            isMasterBot: scopePolicy.isMasterBot,
            isReadOnlyTurn: scopePolicy.isReadOnlyTurn,
            isUnattendedTurn: scopePolicy.isUnattendedTurn,
            getImSandboxPolicy: () => this.resolveImPolicy()?.sandbox,
        });
        this.permissionBroker = createWorkspacePermissionBroker({
            getExtensions: () => this.extensions,
            resolveDisplayContext: (sid) =>
                this.sessionRegistry.resolveDisplayContext(asSessionId(sid)),
            resolveImPolicy: () => this.resolveImPolicy(),
            executionCwd: this.executionCwd,
            resolveAssociatedRoots: () => this.associatedRoots(),
            hasApprover: options.hasApprover,
            isReadOnlyTurn: scopePolicy.isReadOnlyTurn,
            isUnattendedTurn: scopePolicy.isUnattendedTurn,
            isMasterBot: scopePolicy.isMasterBot,
            resolveGovernance: scopePolicy.resolveGovernance,
            refuseApprovals: scopePolicy.refuseApprovals,
            commandDecisionReviewer: createCommandDecisionReviewer({
                models: this.models,
                resolveSessionModel: (sid) =>
                    this.sessionRegistry.getAttachedModel(asSessionId(sid)),
                getDefaultModel: () => this.defaultModel,
            }),
            resolveSandboxContext: () => sandboxResolvers.resolveReviewerContext(),
        });
        const toolContext = createWorkspaceToolContext({
            env: this.env,
            workspaceKey: this.workspaceKey,
            imRouting: this.imRouting,
            dispatchRpc: options.dispatchRpc,
            resolveImPolicy: () => this.resolveImPolicy(),
            worktreeStart: this.worktreeStart,
        });
        const toolOptions: WorkspaceToolBuilderOptions = {
            tools: options.tools,
            executionCwd: this.executionCwd,
            taskAdapter: this.taskAdapter,
            planAdapter: this.planAdapter,
            permissionBroker: this.permissionBroker,
            extensions: this.extensions,
            resolveImPolicy: () => this.resolveImPolicy(),
            resolveToolPolicy: scopePolicy.resolveToolPolicy,
            botClusterBridge: options.botClusterBridge,
            isWorktreeAvailable: () => this.worktreeAvailable,
            artifactStore: options.artifactStore,
            isPublishArtifactEnabled: options.isPublishArtifactEnabled,
            createSessionSandboxResolver: sandboxResolvers.createSessionSandboxResolver,
        };
        // Extension declarations live in this workspace, not in a process-wide
        // table: two workspaces may declare the same tool name with different
        // metadata without either seeing the other's.
        this.fileAccess = new WorkspaceFileAccess();
        this.toolRegistry = registerExtensionTooling({
            base: options.toolRegistry ?? new DefaultDeferredToolRegistry({ candidates: [] }),
            extensions: this.extensions,
            fileAccess: this.fileAccess,
        });
        const getDeferredToolCatalog = () =>
            listVisibleDeferredTools(this.toolRegistry, scopePolicy.resolveToolPolicy);
        const { tools, policyBlocked, toolsBuilder } = assembleWorkspaceTools({
            ...toolOptions,
            fileAccess: this.fileAccess,
        });
        this.tools = tools;
        this.policyBlockedTools = policyBlocked;
        this.toolsBuilder = toolsBuilder;
        this.rebuildWorkspaceTools = () =>
            assembleWorkspaceTools({
                ...toolOptions,
                fileAccess: this.fileAccess,
            });

        this.resources = options.resources ?? {};
        this.instructionsConfig = options.instructionsConfig;
        this.productName = options.productName ?? DEFAULT_PRODUCT_NAME;
        this.agentCatalog = options.agents ?? [];
        this.promptAssembly = createWorkspacePromptAssembly({
            executionCwd: this.executionCwd,
            projectRoot: this.scope.projectRoot,
            isIm,
            defaultModel: this.defaultModel,
            systemPrompt: options.systemPrompt,
            extensions: this.extensions,
            gitEnvironment: options.gitEnvironment,
            productName: this.productName,
            hideWorkspacePath: isIm,
            resolveBotIdentity: scopePolicy.resolveBotIdentity,
            getTools: () => this.tools,
            getWorktreeAvailable: () => this.worktreeAvailable,
            getAgentCatalog: () => this.agentCatalog,
            getDeferredToolCatalog,
            resolveExtensionFileAccess: this.fileAccess.resolver,
        });
        this.parentInstructionsBlock = renderParentInstructionsBlock(
            this.executionCwd,
            options.instructionsConfig,
            this.configSources,
        );
        this.systemPrompt = this.promptAssembly.render(this.resources.skills ?? []);
        this.streamOptions = options.streamOptions ?? {};
        this.defaultThinkingLevel = options.defaultThinkingLevel;
        this.defaultUiLocale = options.defaultUiLocale;
        this.compaction = options.compaction;
        const stores =
            options.stores ??
            createWorkspaceStores(this.resourceOwners, {
                memoryEnabled: options.memoryEnabled,
                checkpointsEnabled: imPolicy ? imPolicy.tools.fsTools === "allow" : true,
            });
        this.memoryStore = stores.memory;
        this.memoryContextStore = createWorkspaceMemoryContext({
            store: this.memoryStore,
            isIm,
            layered: isIm || this.scope.kind === "bot",
            resolveAssociatedRoots: () => this.associatedRoots(),
            inheritManagedGlobal: () => this.inheritsManagedGlobalMemory(),
            resolveManagedGlobalMemoryRoots: () => this.managedGlobalMemoryRoots(),
        });

        this.checkpointStore = stores.checkpoint;

        const agents = options.agents ?? [];
        const skills = this.resources.skills ?? [];

        // ── Assemble the three components ──
        // Order matters: SessionRegistry first (it owns the attached map and
        // AgentSpawner calls its attachChild). AgentSpawner is injected into
        // SessionRegistry's spawnSubagent / spawnSkillSubagent as arrow functions so
        // it may be assigned afterwards — lazy evaluation avoids a construction-time
        // mutual-reference deadlock.
        this.sessionRegistry = new SessionRegistry({
            shouldAbortOperation: (sessionId, operationId) =>
                options.workHooks?.cancellationRequested?.(
                    this.workspaceKey,
                    sessionId,
                    operationId,
                ) ?? Promise.resolve(false),
            cwd: this.sessionCwd,
            repo: this.repo,
            sessionsRoot: this.sessionsRoot,
            env: this.env,
            models: this.models,
            defaultModel: this.defaultModel,
            getSystemPrompt: () => this.systemPrompt,
            tools: this.tools,
            resources: this.resources,
            streamOptions: this.streamOptions,
            defaultThinkingLevel: this.defaultThinkingLevel,
            extensions: this.extensions,
            defaultUiLocale: this.defaultUiLocale,
            compaction: this.compaction,
            skillAuthoringGuidance: this.skillAuthoringGuidance,
            spawnSubagent: (args) => this.agentSpawner.spawnSubagent(args),
            chatToAgent: (caller, args) => this.agentSpawner.chatToAgent(caller, args),
            listAgentSessions: (caller) => this.agentSpawner.listAgentSessions(caller),
            spawnSkillSubagent: (opts) => this.agentSpawner.spawnSkillSubagent(opts),
            abortSubagentRun: (subSessionId, forParentSessionId) =>
                this.agentSpawner.abortSubagentRun(subSessionId, forParentSessionId),
            // Descriptors, not names: the agent tool's description is the only
            // surface where the model learns what each type is for, so pass the
            // frontmatter through rather than re-describing builtins in a
            // hardcoded blurb that user overrides would silently contradict.
            availableAgentTypes: agents.map((a) => ({
                agentType: a.agentType,
                description: a.description,
                whenToUse: a.whenToUse,
                context: a.context,
            })),
            skills,
            resolveSubagentAccess: scopePolicy.resolveSubagentAccess,
            isConnectionActive: options.isConnectionActive,
            beforeSessionEvent: options.beforeSessionEvent,
            memoryStore: this.memoryStore,
            memoryContextStore: this.memoryContextStore,
            isIm,
            isBotScope: scopePolicy.isBotScope,
            isMasterBot: scopePolicy.isMasterBot(),
            getLiteModel: (scenario) => resolveLiteModel(this.models, scenario),
            checkpointStore: this.checkpointStore,
            toolRegistry: this.toolRegistry,
            toolsBuilder,
            // Pair the refreshed toolset with the prompt rebuilt from it, so a
            // session can never install one without the other.
            refreshToolset: async (sessionId, taskState) => {
                await this.prepareWorktreeTurn();
                return {
                    tools: this.refreshToolset(sessionId, taskState),
                    systemPrompt: this.systemPrompt,
                };
            },
            getInstructionsConfig: () => this.instructionsConfig,
            configSources: this.configSources,
            getToolContext: toolContext,
            getImChannelContext: scopePolicy.getImChannelContext,
            getAvailableBots: !scopePolicy.isBotScope ? options.getAvailableBots : undefined,
            getAssociatedRoots: scopePolicy.getModelAssociatedRoots,
            getAssociatedWorkspacesContext: scopePolicy.getAssociatedWorkspacesContext,
            // Plan mode is read-only except for the plan document. A write
            // outside it is put to the user through the same prompt channel
            // shell commands use, so "the user asked for this file" is decided
            // by the user, never by the model's own claim.
            requestPlanWriteApproval: async (sessionId, request) => {
                const decision = await this.permissionBroker.requestPlanWriteApproval({
                    sessionId,
                    toolCallId: request.toolCallId,
                    writePath: request.writePath,
                    signal: request.signal,
                    reason: request.reason,
                    kind: request.kind,
                });
                return { approved: decision.approved, reason: decision.denialReason };
            },
            resolveUnattendedMode: scopePolicy.resolveUnattendedMode,
        });

        this.agentSpawner = new AgentSpawner({
            cwd: this.sessionCwd,
            workspaceKey: this.workspaceKey,
            sessionsRoot: this.sessionsRoot,
            getAllowedCwds: scopePolicy.getAllowedSubagentCwds,
            checkAcpAllowed: scopePolicy.checkAcpAllowed,
            env: this.env,
            models: this.models,
            getTools: () => this.tools,
            agents,
            sessionRegistry: this.sessionRegistry,
            systemPromptContributors:
                this.promptAssembly.baseContributors.length > 0
                    ? [...this.promptAssembly.baseContributors]
                    : undefined,
            defaultModel: this.defaultModel,
            projectContext: this.promptAssembly.projectContext,
            environmentContext: this.promptAssembly.environmentContext,
            productName: this.productName,
            hideWorkspacePath: isIm,
            // Thunk, not a value: `updateInstructionsConfig()` re-renders the
            // block on settings.write, and a captured string would pin every
            // subagent to the startup config while the parent moved on.
            getParentInstructionsBlock: () => this.parentInstructionsBlock,
            // Same source as the main session's <deferred_tools> listing: a
            // subagent prompt narrows it to the tools its profile declared.
            getDeferredToolCatalog,
            resolveReadOnlySandbox: sandboxResolvers.resolveReadOnlySandbox,
            workHooks: options.workHooks,
        });

        this.modelRegistry = new ModelRegistry({
            models: this.models,
            sessionRegistry: this.sessionRegistry,
            providerKeyStore: options.providerKeyStore,
            customProviders: options.customProviders,
            providerExtraModels: options.providerExtraModels,
            providerHiddenModels: options.providerHiddenModels,
            registerProviders: false,
        });

        // ── Event forwarding: components → facade ──
        // SessionRegistry's six session.* events plus AgentSpawner's
        // subagent.spawned. ModelRegistry emits nothing (it reacts to key changes).
        // Each component removes its own listeners on dispose, so the facade does
        // not manage the forwarding subscriptions' lifetime.
        forwardEvents(this.sessionRegistry, this, [
            "session.event",
            "session.attached",
            "session.detached",
            "session.error",
            "session.deleted",
            "session.renamed",
        ]);
        // Any detach path (explicit detach, idle ephemeral reap, or delete)
        // must drop session-scoped allow_always rules so they never leak into a
        // later re-attach.
        this.sessionRegistry.on("session.detached", ({ sessionId }: { sessionId: SessionId }) => {
            this.permissionBroker.cleanupSession(sessionId);
        });
        forwardEvents(this.agentSpawner, this, [
            "subagent.spawned",
            "subagent.started",
            "subagent.settled",
            "session.event",
        ]);

        // Skill hot reload: watcher, debounce timer and the in-flight scan all
        // live in `SkillHotReloader`; the workspace only says what "apply the
        // scan" means.
        this.skillHotReload = new SkillHotReloader({
            skillDirs: options.skillDirs,
            resolveWatchDirs: options.resolveWatchDirs,
            reloadSkills: options.reloadSkills,
            initialDiagnostics: options.skillDiagnostics,
            applyScan: (skills) => {
                // Guard by comparison, not by scan frequency: a no-op rescan
                // (editor touch, unrelated skill dir) must not pay a KV-cache
                // miss for every session attached after it.
                const nextPrompt = this.promptAssembly.render(skills);
                this.resources = { ...this.resources, skills };
                this.sessionRegistry.updateSkills(skills);
                if (nextPrompt === this.systemPrompt) return;
                this.systemPrompt = nextPrompt;
            },
        });
    }

    /**
     * Resolve the construction-time default model — never throws on a bad id.
     *
     * A throw here would lock the user out of the UI (no way to fix a stale model
     * id in taco.json). Requires `this.models` to be populated.
     */
    private resolveDefaultModel(options: WorkspaceRuntimeOptions): Model<Api> | undefined {
        return this.lookupDefaultModel(options.defaultModel, options.defaultProvider);
    }

    /**
     * lookupDefaultModel — default model policy shared by constructor and setDefaultModel: unresolvable configured default (deleted provider, removed/hidden model) falls back to catalog all[0] so create/attach keep working; cleared API key does NOT fall back (catalog resident so request surfaces real 'Provider is not configured').
     * Fallback uses all[0] (not first provider with key in ProviderKeyStore, which misses env-keyed providers).
     */
    private lookupDefaultModel(
        defaultModel: string | Model<Api> | undefined,
        defaultProvider: string | undefined,
    ): Model<Api> | undefined {
        // A caller may hand over a resolved Model object instead of an id.
        if (defaultModel && typeof defaultModel !== "string") return defaultModel;
        const firstAvailable = (): Model<Api> | undefined => {
            const all = this.models.getModels();
            return all.length > 0 ? all[0] : undefined;
        };
        if (!defaultModel) return firstAvailable();
        // Prefer lookup under defaultProvider to avoid colliding with a
        // same-named model id from another provider.
        const found = defaultProvider
            ? this.models.getModel(defaultProvider, defaultModel)
            : findModelById(this.models, defaultModel);
        if (found) return found;
        const label = defaultProvider ? `${defaultProvider}/${defaultModel}` : defaultModel;
        log.error(
            `default model "${label}" not found in catalog — falling back to the first available model.`,
        );
        return firstAvailable();
    }

    /**
     * reloadSkillsNow — rescans skill dirs and applies to resources.skills, baked workspace systemPrompt, attached skill-tool lookup (SessionRegistry.updateSkills), and replaced diagnostics.
     * Already-attached session's own baked system prompt not retroactively edited (must re-attach to see brand-new skill in prompt, but can invoke by name immediately and sees frontmatter edits).
     */
    async reloadSkillsNow(): Promise<void> {
        await this.skillHotReload.reloadNow();
    }

    /**
     * Install a freshly-rescanned agent catalog: spawns (`agentSpawner`) and
     * the `<available_agents>` prompt section both pick it up. Guarded by
     * comparison like the skill rescan — an unchanged catalog must not pay a
     * KV-cache miss. Same caveat as `reloadSkillsNow`: already-attached
     * sessions keep their baked prompt until the next re-attach.
     */
    reloadAgentsNow(agents: AgentDefinition[]): void {
        this.agentSpawner.replaceAgents(agents);
        this.agentCatalog = agents;
        const nextPrompt = this.promptAssembly.render(this.resources.skills ?? []);
        if (nextPrompt !== this.systemPrompt) this.systemPrompt = nextPrompt;
    }

    /**
     * refreshToolset — assembles workspace toolset per session (session decides whether to apply by comparing to its own last installed set — workspace this.tools shared so diffing it would hide change from later sessions).
     * Cheap (~0.075ms/turn vs model call) so per-turn assembly converges live config changes without invalidation plumbing. Workspace shared set/prompt rebuilt only when tool names changed.
     */
    refreshToolset(sessionId: SessionId, taskState: SessionTaskState): TacoTool[] {
        const assembled = this.toolsBuilder(sessionId, taskState);
        const next = orderTools(assembled.tools);
        this.policyBlockedTools = assembled.policyBlocked;
        const before = this.tools.map((t) => t.name);
        const after = next.map((t) => t.name);
        if (toolNamesKey(this.tools) === toolNamesKey(next)) return next;
        this.tools = next;
        this.systemPrompt = this.promptAssembly.render(this.resources.skills ?? []);
        log.info("workspace toolset changed; rebuilt system prompt", {
            workspace: this.workspaceKey,
            added: after.filter((n) => !before.includes(n)),
            removed: before.filter((n) => !after.includes(n)),
        });
        return next;
    }

    /** Re-derive prompt and defaults after a `bots.update` mutation. */
    refreshBotProfile(
        fallbackModel?: string,
        fallbackProvider?: string,
        fallbackThinking?: ThinkingLevel,
    ): void {
        if (this.scope.kind !== "bot") return;
        const bot = this.resolveBotProfile();
        if (!bot) return;
        const rebuilt = this.rebuildWorkspaceTools();
        this.tools = rebuilt.tools;
        this.policyBlockedTools = rebuilt.policyBlocked;
        this.parentInstructionsBlock = renderParentInstructionsBlock(
            this.executionCwd,
            this.instructionsConfig,
            this.configSources,
        );
        const nextPrompt = this.promptAssembly.render(this.resources.skills ?? []);
        if (nextPrompt !== this.systemPrompt) this.systemPrompt = nextPrompt;
        const targetModel = bot.model?.modelId ?? fallbackModel;
        const targetProvider = bot.model?.provider ?? fallbackProvider;
        this.setDefaultModel(targetModel, targetProvider);
        const nextThinking = bot.thinkingLevel ?? fallbackThinking;
        this.defaultThinkingLevel = nextThinking;
        this.sessionRegistry.defaultThinkingLevel = nextThinking;
        // Defaults alone leave every already-mounted session (DM, group,
        // peer, IM) on the old model/thinking/prompt until a re-attach —
        // push the change into them too, changing values only.
        void this.sessionRegistry
            .syncAttachedProfiles({
                ...(targetModel !== undefined && targetProvider !== undefined
                    ? { model: { provider: targetProvider, modelId: targetModel } }
                    : {}),
                ...(nextThinking !== undefined ? { thinkingLevel: nextThinking } : {}),
                systemPrompt: this.systemPrompt,
            })
            .catch(() => undefined);
    }

    /** Re-probe on each user turn when Git metadata changed; failures fail closed without blocking chat. */
    private async prepareWorktreeTurn(): Promise<void> {
        const imFsTools = this.resolveImPolicy()?.tools.fsTools;
        if (
            !this.worktreeStart ||
            this.scope.kind !== "local" ||
            (imFsTools !== undefined && imFsTools !== "allow")
        ) {
            this.worktreeAvailable = false;
            this.worktreeProbeFingerprint = undefined;
            return;
        }
        const fingerprint = await gitWorktreeProbeFingerprint(this.executionCwd);
        if (fingerprint === "none") {
            this.worktreeAvailable = false;
            this.worktreeProbeFingerprint = "none";
            return;
        }
        if (fingerprint !== undefined && fingerprint === this.worktreeProbeFingerprint) {
            return;
        }
        if (!this.worktreeProbe) {
            this.worktreeProbe = (async () => {
                try {
                    this.worktreeAvailable = worktreeCapabilityFromInventory(
                        await listGitWorktrees(this.executionCwd),
                    );
                    this.worktreeProbeFingerprint = fingerprint;
                } catch {
                    this.worktreeAvailable = false;
                    this.worktreeProbeFingerprint = undefined;
                } finally {
                    this.worktreeProbe = undefined;
                }
            })();
        }
        await this.worktreeProbe;
    }

    // ─────────── session list / history (delegates to SessionRegistry) ───────────

    /** List all session metadata in this workspace (JsonlSessionRepo.list, cached). */
    async listSessions(): Promise<JsonlSessionMetadata[]> {
        return await this.sessionRegistry.listSessions();
    }

    /** Validate the host execution boundary without preventing detached history reads. */
    async assertExecutionAvailable(): Promise<void> {
        await this.validateExecution?.();
    }

    async createSession(sessionId: SessionId): Promise<JsonlSessionMetadata> {
        await this.assertExecutionAvailable();
        return await this.sessionRegistry.createSession(sessionId, undefined);
    }

    async forkSession(
        sourceSessionId: SessionId,
        opts: Parameters<SessionRegistry["forkSession"]>[1],
    ): Promise<Awaited<ReturnType<SessionRegistry["forkSession"]>>> {
        await this.assertExecutionAvailable();
        return await this.sessionRegistry.forkSession(sourceSessionId, opts);
    }

    async deleteEmptySession(sessionId: SessionId): Promise<boolean> {
        return await this.sessionRegistry.deleteEmptySession(sessionId);
    }

    invalidateListCache(): void {
        this.sessionRegistry.invalidateListCache();
    }

    /** Get an existing session instance by id. */
    async openSession(sessionId: SessionId): Promise<JsonlSessionMetadata> {
        return await this.sessionRegistry.openSession(sessionId);
    }

    /**
     * Append a new title to the session (pi-agent-core name value, append-only).
     * Semantically a rename: reads take the last name value. No attach required.
     * Marks the title as user-owned, so no auto-title write ever overwrites it.
     */
    async renameSession(sessionId: SessionId, name: string): Promise<void> {
        await this.sessionRegistry.renameSession(sessionId, name);
    }

    /**
     * Write the truncation-placeholder title. No-ops once something better
     * exists (a summary or a user rename). Returns whether the write happened.
     */
    async setPlaceholderTitle(sessionId: SessionId, name: string): Promise<boolean> {
        return await this.sessionRegistry.setPlaceholderTitle(sessionId, name);
    }

    /**
     * Write the one-shot LLM-summarized title. No-ops once the session
     * already has a summary or a user rename. Returns whether the write
     * happened. On a real write, pushes `session.renamed` — this fires long
     * after the `session.prompt` RPC that started the run has already
     * returned, so a push is the only way any client learns about it.
     */
    async setSummaryTitle(sessionId: SessionId, name: string): Promise<boolean> {
        return await this.sessionRegistry.setSummaryTitle(sessionId, name);
    }

    /** Current title of a session (last name value), or undefined. */
    async getSessionName(sessionId: SessionId): Promise<string | undefined> {
        return await this.sessionRegistry.getSessionName(sessionId);
    }

    /** Full chat tree history (from the session's leaf up to the root). */
    async getHistory(
        sessionId: SessionId,
    ): Promise<{ leafEntryId: string | null; entries: Entry[] }> {
        return await this.sessionRegistry.getHistory(sessionId);
    }

    /**
     * Durable sidecar facts for a session (kind / agentType / depth / parent
     * linkage). Replaces the free-form session metadata that pi 0.85 removed.
     */
    async getSessionFacts(sessionId: SessionId): Promise<SessionFacts> {
        return await this.sessionRegistry.getSessionFacts(sessionId);
    }

    /**
     * Last user-visible message timestamp (epoch ms), or undefined when the
     * session has no messages. The session list uses this as `updatedAt`.
     */
    async getSessionActivityAt(sessionId: SessionId): Promise<number | undefined> {
        return await this.sessionRegistry.getSessionActivityAt(sessionId);
    }

    async getSessionMessageCount(sessionId: SessionId): Promise<number | undefined> {
        return await this.sessionRegistry.getSessionMessageCount(sessionId);
    }

    // ─────────── attach / detach (delegates to SessionRegistry) ───────────

    async attach(sessionId: SessionId, opts: AttachOptions = {}): Promise<AttachedSession> {
        await this.assertExecutionAvailable();
        await this.toolRegistry.prepare?.();
        this.refreshSystemPromptIfNeeded();
        return await this.sessionRegistry.attach(sessionId, opts);
    }

    private refreshSystemPromptIfNeeded(): void {
        const next = this.promptAssembly.render(this.resources.skills ?? []);
        if (next !== this.systemPrompt) this.systemPrompt = next;
    }

    /**
     * Push the session's current task / plan snapshot to desktop.
     *
     * Covers "attached an old session / restarted desktop with no mutation tool
     * run yet": only mutation tools trigger a push, attach itself does not,
     * so without this the TaskPanel / PlanPanel would show "no tasks/plan"
     * until the next mutation.
     */
    publishCurrentTaskSnapshot(sessionId: SessionId): void {
        const attached = this.sessionRegistry.getAttached(sessionId);
        if (!attached) return;
        this.taskAdapter.publishTasksUpdated(this.sessionCwd, sessionId, attached.taskStore);
    }

    /** Push the session's current plan state snapshot to desktop. */
    publishCurrentPlanSnapshot(sessionId: SessionId): void {
        const attached = this.sessionRegistry.getAttached(sessionId);
        if (!attached) return;
        this.planAdapter.publishPlanState(this.sessionCwd, sessionId, {
            active: attached.planState.active,
            currentSlug: attached.planState.currentSlug,
        });
    }

    /**
     * Release one connection's attach reference; true when another holder
     * keeps the session mounted.
     */
    async detach(sessionId: SessionId, connectionId?: string): Promise<boolean> {
        const stillAttached = await this.sessionRegistry.detach(sessionId, connectionId);
        if (!stillAttached) this.permissionBroker.cleanupSession(sessionId);
        return stillAttached;
    }

    /** Record a connection's reference to an already-mounted session. */
    async holdAttachRef(sessionId: SessionId, connectionId: string | undefined): Promise<boolean> {
        return await this.sessionRegistry.holdAttachRef(sessionId, connectionId);
    }

    /**
     * Roll back one connection's attach reference without tearing the session
     * down, after an attach whose caller failed (conflicting MCP request or a
     * post-mount read that threw). No-op for in-process callers.
     */
    async releaseAttachRef(sessionId: SessionId, connectionId: string | undefined): Promise<void> {
        await this.sessionRegistry.releaseAttachRef(sessionId, connectionId);
    }

    /** Forget a closed connection's attach references; its sessions stay mounted. */
    releaseAttachRefs(connectionId: string): void {
        this.sessionRegistry.releaseConnection(connectionId);
    }

    /** Delete a session: detach first (if attached) to release the harness, then remove the .jsonl. */
    async deleteSession(sessionId: SessionId): Promise<void> {
        await this.sessionRegistry.deleteSession(sessionId);
        this.permissionBroker.cleanupSession(sessionId);
    }

    getAttached(sessionId: SessionId): AttachedSession | undefined {
        return this.sessionRegistry.getAttached(sessionId);
    }

    /** True when the session's live overlay was built from exactly this server list. */
    ephemeralMcpServersMatch(sessionId: SessionId, servers: readonly McpServerConfig[]): boolean {
        return this.sessionRegistry.ephemeralServersMatch(sessionId, servers);
    }

    /**
     * List restore points, newest first. Reads the store directly rather than
     * going through an attached session, so checkpoints from earlier sessions
     * remain listable after a restart.
     */
    async listCheckpoints(sessionId?: SessionId): Promise<CheckpointMeta[]> {
        if (!this.checkpointStore) return [];
        return await this.checkpointStore.list(sessionId);
    }

    /**
     * Roll the workspace back to a checkpoint. Snapshots the current state
     * first via the attached session's manager so the protection snapshot is
     * attributed to it. `sessionId` is required: an unattributed "detached"
     * label would pollute the workspace-scoped list and break the
     * sessionId-scoped listing contract.
     */
    async restoreCheckpoint(
        checkpointId: string,
        sessionId: SessionId,
    ): Promise<{ outcome: RestoreOutcome; protectionId?: string }> {
        await this.assertExecutionAvailable();
        if (!sessionId) {
            throw new Error("sessionId is required for restoreCheckpoint");
        }
        const store = this.checkpointStore;
        if (!store) throw new Error("checkpoints are disabled for this workspace");

        const attached = this.sessionRegistry.getAttached(sessionId);
        const manager = attached?.checkpoints ?? new CheckpointManager({ store, sessionId });
        const { outcome, protection } = await manager.restore(checkpointId);
        return { outcome, protectionId: protection?.id };
    }

    /**
     * Synchronously return a session's kind — server.emitPush stamps sessionKind
     * on every frame with it. Never-attached sessions (which should never push)
     * default to "main".
     */
    getSessionKind(sessionId: SessionId): "main" | "subagent" {
        return this.sessionRegistry.getSessionKind(sessionId);
    }

    // ─────────── model switching (delegates to ModelRegistry) ───────────

    /** List models currently available in this workspace (built-in catalog + registered providers). */
    listAvailableModels(provider?: string): ModelInfo[] {
        return this.modelRegistry.listAvailableModels(provider);
    }

    /** Availability view (configured + models) of built-in and custom providers, for the providers.list RPC. */
    listConfiguredProviders(): ProviderInfo[] {
        return this.modelRegistry.listConfiguredProviders();
    }

    /** Replace the custom provider set at runtime (pushed by server after settings.write). */
    setCustomProviders(next: readonly CustomProviderConfig[]): void {
        this.modelRegistry.setCustomProviders(next);
    }

    /** Replace the user's model-list edits for built-in providers at runtime (pushed by server after settings.write). */
    setProviderModelEdits(
        extras: Record<string, CustomModelEntry[]>,
        hidden: Record<string, string[]>,
    ): void {
        this.modelRegistry.setProviderModelEdits(extras, hidden);
    }

    /**
     * setDefaultModel — hot-reloads default model/provider after settings.write via lookupDefaultModel, updating runtime and SessionRegistry for NEXT create/attach (already-attached sessions keep current model).
     * Avoids workspace keeping construction-time fallback (first catalog anthropic/claude-*) causing new sessions to fail 'Provider is not configured' despite valid user default.
     */
    setDefaultModel(defaultModel?: string, defaultProvider?: string): void {
        const resolved = this.lookupDefaultModel(defaultModel, defaultProvider);
        this.defaultModel = resolved;
        this.sessionRegistry.defaultModel = resolved;
    }

    /** Hot-reload the instructions config. */
    updateInstructionsConfig(next: InstructionsConfig | undefined): void {
        this.instructionsConfig = next;
        this.parentInstructionsBlock = renderParentInstructionsBlock(
            this.executionCwd,
            next,
            this.configSources,
        );
    }

    /**
     * Invalidate the compaction cache of every attached session. Called by the
     * server after `settings.write` touches compaction fields so the next
     * `effectiveCompaction()` in every workspace reads the new value from disk.
     */
    invalidateCompactionCache(): void {
        this.sessionRegistry.invalidateAllCompactionCaches();
    }

    /** Switch a session to {provider, modelId}. */
    async setSessionModel(sessionId: SessionId, provider: string, modelId: string): Promise<void> {
        await this.modelRegistry.setSessionModel(sessionId, provider, modelId);
    }

    /** Switch the thinking level of an attached session at runtime. */
    async setSessionThinkingLevel(sessionId: SessionId, level: ThinkingLevel): Promise<void> {
        await this.modelRegistry.setSessionThinkingLevel(sessionId, level);
    }

    // ─────────── subagent (delegates to AgentSpawner) ───────────

    /** Look up a subagent definition by agentType. */
    findAgent(type: string): AgentDefinition | undefined {
        return this.agentSpawner.findAgent(type);
    }

    /**
     * Spawn a subagent via the Agent tool: validates agentType against the registry,
     * builds toolset from agent definition (whitelist + depth filter), then delegates
     * to executeSubagentSession.
     */
    async spawnSubagent(args: {
        parentSessionId: SessionId;
        parentToolCallId: string;
        agentType: string;
        prompt: string;
        context?: SubagentContextMode;
        background?: boolean;
        signal?: AbortSignal;
    }): Promise<{
        subSessionId?: SessionId;
        resultText: string;
        isError: boolean;
        background?: boolean;
    }> {
        return await this.agentSpawner.spawnSubagent(args);
    }

    /**
     * parentToolCallIds under `parentSessionId` whose subagent is running right now.
     *
     * Process-memory state, so a fresh process reports none — which is exactly what
     * lets a client tell an orphaned agent tool card (its run died with a previous
     * process) from one that is legitimately still awaiting its subagent.
     */
    inFlightAgentToolCallIds(parentSessionId: SessionId): string[] {
        return this.agentSpawner.inFlightAgentToolCallIds(parentSessionId);
    }

    /**
     * Child session ids under `parentSessionId` that already produced a result
     * file — i.e. background children known to have settled at some point,
     * including before this process started. See `settledSubagentResultIds`.
     */
    activeSubagentChatRuns(parentSessionId: SessionId) {
        return this.agentSpawner.activeSubagentChatRuns(parentSessionId);
    }

    /** Durable per-tool-call subagent timing, used to project history durations. */
    readSubagentRunTimes(parentSessionId: SessionId) {
        return this.agentSpawner.readSubagentRunTimes(parentSessionId);
    }

    async settledBackgroundSubSessionIds(parentSessionId: SessionId): Promise<string[]> {
        const facts = await this.getSessionFacts(parentSessionId).catch(() => ({}) as SessionFacts);
        const ids = [parentSessionId, ...(facts.inheritedSessionIds ?? []).map(asSessionId)];
        const lists = await Promise.all(
            ids.map((id) => settledSubagentResultIds(id, this.sessionsRoot)),
        );
        return [...new Set(lists.flat())];
    }

    /**
     * Run a skill as a sandboxed subagent session.
     *
     * Prepares the skill-specific prompt (interpolated body), toolset (allowedTools
     * whitelist + Skill removal), and optional model override, then delegates to
     * executeSubagentSession.
     */
    async runSkillSubagent(args: {
        parentSessionId?: SessionId;
        parentToolCallId: string;
        skillName: string;
        skillContent: string;
        args: string;
        allowedTools?: readonly string[];
        model?: string;
        signal?: AbortSignal;
    }): Promise<{ subSessionId?: string; resultText: string; isError: boolean }> {
        return await this.agentSpawner.runSkillSubagent(args);
    }

    async dispose(): Promise<void> {
        await disposeInOrder([
            () => {
                this.permissionBroker.cleanupAll();
            },
            () => this.agentSpawner.dispose(),
            () => this.skillHotReload.dispose(),
            () => this.sessionRegistry.dispose(),
            () => this.extensions?.dispose(),
            () => this.toolRegistry.dispose?.(),
            () => {
                this.removeAllListeners();
            },
        ]);
    }
}

/**
 * Union of workspace-level events forwarded by the facade — a typo in an event
 * name is a compile error. Sources: SessionRegistry (session.*) and AgentSpawner
 * (subagent.spawned). `forwardEvents` constrains its `events` parameter to this
 * union, so add the literal here first when a component gains a new event.
 */
type WorkspaceEvent =
    | "session.event"
    | "session.error"
    | "session.attached"
    | "session.detached"
    | "session.deleted"
    | "session.renamed"
    | "subagent.spawned"
    | "subagent.started"
    | "subagent.settled";

/**
 * Forward the given events 1:1 from source to target. Each component removes its
 * own listeners on dispose, so the facade does not manage these subscriptions.
 */
function forwardEvents(
    source: EventEmitter,
    target: EventEmitter,
    events: readonly WorkspaceEvent[],
): void {
    for (const evt of events) {
        source.on(evt, (...args: unknown[]) => target.emit(evt, ...args));
    }
}

async function statStamp(path: string): Promise<string> {
    try {
        const st = await lstat(path);
        return `${st.ino}:${st.mtimeMs}:${st.size}`;
    } catch {
        return "missing";
    }
}

/**
 * Cheap fs-only fingerprint so `prepareWorktreeTurn()` skips `git worktree list`
 * when repository metadata is unchanged, while still detecting `git init`,
 * first commit, HEAD switches, and `.git` removal immediately.
 */
async function gitWorktreeProbeFingerprint(cwd: string): Promise<string | undefined> {
    let dir = cwd;
    while (true) {
        const dotGit = join(dir, ".git");
        try {
            const st = await lstat(dotGit);
            if (!st.isDirectory()) return undefined;
            const head = await readFile(join(dotGit, "HEAD"), "utf8").catch(() => "");
            const refMatch = /^ref:\s*(.+)$/m.exec(head);
            const refPath = refMatch?.[1]?.trim();
            const [configStamp, refStamp, packedStamp] = await Promise.all([
                statStamp(join(dotGit, "config")),
                refPath ? statStamp(join(dotGit, refPath)) : Promise.resolve("detached"),
                statStamp(join(dotGit, "packed-refs")),
            ]);
            return `dir:${dir}:${st.dev}:${st.ino}:${configStamp}:${head.trim()}:${refStamp}:${packedStamp}`;
        } catch (err) {
            if ((err as NodeJS.ErrnoException).code !== "ENOENT") return undefined;
        }
        const parent = dirname(dir);
        if (parent === dir) return "none";
        dir = parent;
    }
}
