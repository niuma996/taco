import type { AgentChatArgs, AgentChatResult } from "../../agents/agentConversationTypes.ts";
import type { WorkspaceConfigSources } from "../../config/workspaceConfigSources.ts";
import { disposeInOrder } from "../../lib/async.ts";
import type { MemoryContextSource } from "../../memory/types.ts";
import { createChatToAgentTool } from "../../tools/chatToAgent.ts";
import { createListAgentSessionsTool } from "../../tools/listAgentSessions.ts";
/**
 * SessionRegistry — owns session lifecycle and state within a workspace.
 *
 * Responsibilities: holds repo / attached map / session facts cache;
 * session CRUD: list / open / rename / getHistory / delete;
 * attach / detach / attachChild (used by AgentSpawner);
 * forwards AttachedSession events as workspace-level `session.*` events.
 *
 * Not in this class: subagent spawn (AgentSpawner), model switching (ModelRegistry),
 * JSONL title/facts scanning (sessionMetadataReader), id-prefix resolution (sessionLookup).
 */

import { EventEmitter } from "node:events";
import { existsSync } from "node:fs";
import type {
    InstructionsConfig,
    McpServerConfig,
    SessionId,
    SupportedLocale,
    WorkspaceId,
} from "@taco-ai/protocol";
import { asSessionId } from "@taco-ai/protocol";
import type { AgentToolPolicy } from "../../agents/filterTools.ts";
import type {
    SubagentContextMode,
    SubagentProgressSink,
    SubagentSpawnContext,
} from "../../agents/types.ts";
import { sessionAttachmentsDir } from "../../attachments/attachmentStore.ts";
import type { CheckpointStore } from "../../checkpoints/store.ts";
import type { ResolvedCompaction } from "../../config/config.ts";
import type { SessionExtensionSet, WorkspaceExtensionSet } from "../../extensions/index.ts";
import { harnessContext } from "../../lib/harnessContext.ts";
import { createLogger } from "../../lib/logger.ts";
import { stableJson } from "../../lib/stableJson.ts";
import { SessionMcpToolRegistry } from "../../mcp/sessionMcpRegistry.ts";
import type { MemoryStore } from "../../memory/index.ts";
import type {
    MutationGateUnattendedMode,
    PlanWriteApprovalDecision,
    PlanWriteApprovalRequest,
} from "../../permissions/mutationGate.ts";
import type { SkillReinjectorHandle } from "../../skills/skillReinjector.ts";
import type { SpawnSkillSubagentOptions } from "../../skills/skillTool.ts";
import { createSkillTool } from "../../skills/skillTool.ts";
import type { TacoSkill } from "../../skills/tacoSkill.ts";
import type { AssociatedWorkspacesContextSnapshot, ImChannelContext } from "../../tags/index.ts";
import type { SubagentBudgetState } from "../../tags/subagentBudget.ts";
import { type AgentTypeDescriptor, createAgentTool } from "../../tools/agent.ts";
import { createAgentAbortTool } from "../../tools/agentAbort.ts";
import type { TacoToolContextBase } from "../../tools/context.ts";
import type { TacoTool } from "../../tools/index.ts";
import { AttachedSession } from "../harness/attachedSession.ts";
import type { DeferredToolRegistry } from "../harness/deferredToolRegistry.ts";
import type { LiteScenario } from "../models/liteModel.ts";
import { FileError, type NodeExecutionEnv } from "../pi/node.ts";
import type {
    AgentHarnessResources,
    AgentHarnessStreamOptions,
    Api,
    Entry,
    JsonlSessionMetadata,
    JsonlSessionRepo,
    Model,
    Models,
    PromptTemplate,
    Session,
    ThinkingLevel,
} from "../pi/types.ts";
import type { WorkspaceToolsBuilder } from "../toolAssembly.ts";
import { findBranchEntries, findBranchTipId } from "./sessionBranch.ts";
import { readSessionFacts, type SessionFacts, writeSessionFactsIfAbsent } from "./sessionFacts.ts";
import { SessionNotFoundError } from "./sessionLookup.ts";
import {
    loadSessionMetadataIndex,
    type PersistedSessionMetadata,
    saveSessionMetadataIndex,
    sessionMetadataIndexPath,
} from "./sessionMetadataIndex.ts";
import { readSessionMetadataFromDisk } from "./sessionMetadataReader.ts";
import { buildSessionTaskState, type SessionTaskState } from "./sessionTaskState.ts";
import { type TitleSource, writeTitleSource } from "./sessionTitleSource.ts";

const log = createLogger("sidecar.sessionRegistry");

/** Only a vanished child file is transient; a missing directory is still an error. */
function isVanishedSessionFile(error: unknown): boolean {
    const seen = new Set<unknown>();
    while (error instanceof Error && !seen.has(error)) {
        seen.add(error);
        if (error instanceof FileError) {
            return error.code === "not_found" && /\.jsonl(?:\.tmp)?$/.test(error.path ?? "");
        }
        error = error.cause;
    }
    return false;
}

/** `attach()` per-call override parameters — same shape as WorkspaceRuntime.AttachOptions */
export interface AttachOptions {
    thinkingLevel?: ThinkingLevel;
    /** Optional model override (subagent path lets frontmatter.model take effect) */
    model?: Model<Api>;
    /**
     * Restrictions on the tools this session may load on demand.
     *
     * Set on the subagent path: the tools its profile declared, plus the
     * main-session-only names the depth guard stripped. Absent for a main
     * session, which may load anything the registry offers.
     */
    toolLoadPolicy?: AgentToolPolicy;
    /**
     * Thunk over this session's subagent run budget. Set only on the
     * subagent path; the budget reminder hook reads it on every context
     * build so the model can be warned as the run nears its limit.
     */
    getSubagentBudget?: () => SubagentBudgetState | undefined;
    /**
     * MCP servers owned by this attach alone (the ACP bridge forwards the
     * IDE's `mcpServers` here). Mounted as a session-scoped overlay on the
     * workspace registry and released on detach. An already-attached session
     * keeps its current registry — the overlay applies only when this call
     * performs the attach.
     */
    ephemeralMcpServers?: readonly McpServerConfig[];
    /**
     * True when the caller already embedded `<instructions>` into `systemPrompt`
     * (e.g. `prepareChildAttach` on subagent spawn/resume).
     */
    instructionsInSystemPrompt?: boolean;
    /**
     * Connection holding a reference to this attach. References are counted
     * per connection so one client's detach cannot unmount a session another
     * client is still driving.
     */
    connectionId?: string;
}

export interface SessionRegistryOptions {
    shouldAbortOperation?: (sessionId: string, operationId: string) => Promise<boolean>;
    readonly cwd: WorkspaceId;
    readonly repo: JsonlSessionRepo;
    /** Root dir the repo's sessions live under — task state persists alongside it. */
    readonly sessionsRoot: string;
    readonly env: NodeExecutionEnv;
    readonly models: Models;
    readonly defaultModel?: Model<Api>;
    /**
     * A thunk, not a value: `WorkspaceRuntime.refreshToolset()` and
     * `reloadSkillsNow()` both rebuild the workspace's baked prompt after
     * construction. A captured string would leave a session attached after
     * one of those rebuilds with the *previous* prompt — the same tool/prompt
     * mismatch `refreshToolset` exists to prevent, just on the attach path
     * instead of the per-turn one.
     */
    readonly getSystemPrompt: () => string;
    readonly tools: TacoTool[];
    readonly resources: AgentHarnessResources<TacoSkill, PromptTemplate>;
    readonly streamOptions: AgentHarnessStreamOptions;
    /** Fallback thinking level for new sessions when no override is supplied. */
    defaultThinkingLevel?: ThinkingLevel;
    readonly extensionRegistry?: never;
    /**
     * Per-workspace extension contributions, produced by `activateExtensions`.
     * `undefined` when no extensions are configured.
     */
    readonly extensions?: Readonly<WorkspaceExtensionSet>;
    readonly defaultUiLocale?: SupportedLocale;
    readonly compaction?: ResolvedCompaction;
    /**
     * Workspace-shared checkpoint store. Shared rather than per-session so a
     * restore can reach snapshots taken by an earlier session in the same
     * workspace; attribution is preserved by `CheckpointMeta.sessionId`.
     */
    readonly checkpointStore?: CheckpointStore;
    /**
     * Spawn callback injected by the facade — lets attach()'s TacoTool spawn
     * subagents without SessionRegistry importing AgentSpawner directly.
     * Arrow-function deferred evaluation allows AgentSpawner to be assigned
     * after SessionRegistry.
     */
    readonly spawnSubagent: (args: {
        parentSessionId: SessionId;
        parentToolCallId: string;
        agentType: string;
        prompt: string;
        /** Task label echoed on the background completion notice. */
        description?: string;
        context?: SubagentContextMode;
        background?: boolean;
        signal?: AbortSignal;
        onUpdate?: SubagentProgressSink;
    }) => Promise<{
        subSessionId?: SessionId;
        resultText: string;
        isError: boolean;
        background?: boolean;
    }>;
    /** Resume an existing child session for the chatToAgent conversation layer. */
    readonly chatToAgent?: (caller: SessionId, args: AgentChatArgs) => Promise<AgentChatResult>;
    readonly listAgentSessions?: (
        caller: SessionId,
    ) => Promise<import("@taco-ai/protocol").AgentSessionDescriptor[]>;
    /** Skill subagent spawn callback (same deferred AgentSpawner pattern). */
    readonly spawnSkillSubagent: (
        opts: SpawnSkillSubagentOptions,
    ) => Promise<{ subSessionId?: string; resultText: string; isError: boolean }>;
    /**
     * Stop a running subagent by child session id. Same deferred AgentSpawner
     * pattern as the spawn callbacks; `forParentSessionId` restricts the
     * `agentAbort` tool to stopping the calling session's own children.
     * Optional so test harnesses that never abort can omit it (the tool then
     * reports "not running").
     */
    readonly abortSubagentRun?: (subSessionId: string, forParentSessionId?: SessionId) => boolean;
    /**
     * Subagent access gate consulted at every `attach()`: when it returns
     * false, the session-level subagent tools (`agent`, `chatToAgent`,
     * `listAgentSessions`, `agentAbort`) are not mounted and the `skill` tool
     * refuses `runAs: subagent` skills. The workspace resolves this from the
     * active tool policy (`toolsPolicy.subagents`) plus any delegated-run
     * override carried in the bot governance context, so
     * `subagents: "deny"` is enforced at the same single boundary as the
     * workspace-level `filterToolsForPolicy`. Defaults to allowed.
     */
    readonly resolveSubagentAccess?: () => boolean;
    /**
     * Whether a socket connection is still open. Consulted when an attach
     * finishes: a connection that dropped mid-attach must not leave a
     * reference behind, because `releaseConnection` already ran and no
     * later call would ever clear it. In-process callers pass no connection
     * id, so the check never runs for them.
     */
    readonly isConnectionActive?: (connectionId: string) => boolean;
    /**
     * Available agent types — which agentTypes the agent tool can invoke, plus
     * the frontmatter the model needs to choose between them. Descriptors, not
     * bare names: the tool description is the only place the model sees agent
     * capabilities, so a name alone makes user-defined agents unpickable.
     */
    readonly availableAgentTypes: readonly AgentTypeDescriptor[];
    /** Available skills — injected into SkillTool. */
    readonly skills: readonly TacoSkill[];
    /**
     * "Where does a new skill go" + taco-private frontmatter contract, appended
     * to the skill tool's description. Rendered once by WorkspaceRuntime from
     * `executionCwd`; SessionRegistry only forwards it. Empty string is a valid
     * value (workspace construction never actually produces one, but no caller
     * should crash if it does) — `createSkillTool` treats falsy as "omit".
     */
    readonly skillAuthoringGuidance?: string;
    /** Current-target memory store — drives extraction and writable operations. */
    readonly memoryStore?: MemoryStore;
    /** Read-through store used only by the context hook; may include inherited layers. */
    readonly memoryContextStore?: MemoryContextSource;
    /** True for IM workspaces; disables turn title summaries there. */
    readonly isIm?: boolean;
    /** True for `bot://` workspaces; enforces read fencing and withholds global skill/agent writes. */
    readonly isBotScope?: boolean;
    /** True only for the singleton Master Bot (`id === MASTER_BOT_ID`). */
    readonly isMasterBot?: boolean;
    /**
     * Resolves the optional lightweight model for a bounded auxiliary scenario.
     * A thunk, not a value: `settings.write` may change `liteModel` while
     * sessions stay attached.
     */
    readonly getLiteModel?: (scenario: LiteScenario) => Model<Api> | undefined;
    /**
     * Per-session tool factory: takes a sessionId and the session's hydrated
     * taskState, returns tools with sessionId injected. WorkspaceRuntime uses
     * this to attach sessionId-scoped task/plan tools on attach. When absent,
     * SessionRegistry.attach falls back to this.tools (workspace-static set).
     */
    readonly toolsBuilder?: WorkspaceToolsBuilder;
    /** Per-turn toolset re-assembly with the prompt built from it. Supplied
     *  by WorkspaceRuntime (which owns the prompt it rebuilds); the session
     *  decides whether anything changed. */
    readonly refreshToolset?: (
        sessionId: SessionId,
        taskState: SessionTaskState,
    ) =>
        | { tools: TacoTool[]; systemPrompt: string }
        | Promise<{ tools: TacoTool[]; systemPrompt: string }>;
    /** Dynamic-tool candidate directory; forwarded to AttachedSession.create to wire AddTools and restore. */
    readonly toolRegistry?: DeferredToolRegistry;
    /**
     * Lazy accessor for the current `InstructionsConfig`. The instructions
     * context hook reads this on every LLM call, so a `settings.write` patch
     * takes effect without re-attaching the session. WorkspaceRuntime wires
     * the thunk from the latest `taco.json: instructions` after each patch.
     */
    readonly getInstructionsConfig?: () => InstructionsConfig | undefined;
    readonly configSources?: WorkspaceConfigSources;
    /**
     * Lazy accessor for the current IM channel identity (platform type +
     * configured instance id). `undefined` for non-IM workspaces. Forwarded
     * to every AttachedSession so the im_channel context hook can read it on
     * each LLM call.
     */
    readonly getImChannelContext?: () => ImChannelContext | undefined;
    /**
     * The workspace's associated directories, resolved on every use so a
     * grant added or removed mid-session reaches the next turn. Forwarded to
     * every AttachedSession so the `<associated_workspaces>` context hook can
     * read it on each LLM call.
     */
    readonly getAssociatedRoots?: () => readonly string[];
    /**
     * Mode-aware snapshot resolver for `<associated_workspaces>` tag rendering.
     * Kept separate from `getAssociatedRoots` so tool-layer path checks stay
     * unchanged while channels render `names-only` / `labeled-paths`.
     */
    readonly getAssociatedWorkspacesContext?: (
        sessionId: SessionId,
    ) => AssociatedWorkspacesContextSnapshot;
    /**
     * Asks the user to approve a plan-mode write outside the plan document.
     * WorkspaceRuntime binds this to the workspace's permission broker;
     * absent (tests, no approval UI) leaves the gate refusing such writes.
     */
    readonly requestPlanWriteApproval?: (
        sessionId: SessionId,
        request: PlanWriteApprovalRequest,
    ) => Promise<PlanWriteApprovalDecision>;
    /** Resolve effective unattended governance mode for the current turn. */
    readonly resolveUnattendedMode?: () => MutationGateUnattendedMode;
    /**
     * Per-turn tool context provider. Threaded straight through to every
     * AttachedSession's harness — the harness calls it once per turn to
     * resolve the `TacoToolContext` snapshot for that turn's tool calls.
     * WorkspaceRuntime wires this from `sessionCwd` + `dispatchRpc` +
     * `imRouting`; tests can pass an inline closure.
     *
     * Returns the workspace-level part only. The session identity is added
     * by the AttachedSession, which is the layer that knows it.
     */
    readonly getToolContext: () => TacoToolContextBase;
}

export class SessionRegistry extends EventEmitter {
    readonly sessionCwd: WorkspaceId;
    readonly repo: JsonlSessionRepo;
    readonly sessionsRoot: string;
    readonly env: NodeExecutionEnv;
    readonly models: Models;
    // Mutable: settings.write can change the default model at runtime (e.g. the
    // user configures a provider after the sidecar started). New attaches read
    // the current value; already-attached sessions keep their own model until
    // switched. See WorkspaceRuntime.setDefaultModel.
    defaultModel?: Model<Api>;
    private readonly getSystemPrompt: () => string;
    readonly tools: TacoTool[];
    /** NOT readonly: `updateSkills()` replaces this so every attach after a
     *  hot reload gives its new harness the same fresh skill resources that
     *  WorkspaceRuntime exposes through `workspace.resources`. */
    resources: AgentHarnessResources<TacoSkill, PromptTemplate>;
    readonly streamOptions: AgentHarnessStreamOptions;
    /** Fallback thinking level for new sessions when no override is supplied. */
    defaultThinkingLevel?: ThinkingLevel;
    readonly extensionRegistry?: never;
    /**
     * Per-workspace extension contributions, produced by `activateExtensions`.
     * `undefined` when no extensions are configured.
     */
    readonly extensions?: Readonly<WorkspaceExtensionSet>;
    readonly defaultUiLocale?: SupportedLocale;
    readonly compaction?: ResolvedCompaction;
    readonly checkpointStore?: CheckpointStore;
    readonly toolRegistry?: DeferredToolRegistry;
    /** Lazy accessor for the current `InstructionsConfig` (see options below). */
    readonly getInstructionsConfig?: () => InstructionsConfig | undefined;
    readonly configSources?: WorkspaceConfigSources;
    /** Lazy accessor for the current IM channel identity (see options below). */
    readonly getImChannelContext?: () => ImChannelContext | undefined;
    /**
     * The workspace's associated directories, resolved on every use so a
     * grant added or removed mid-session reaches the next turn.
     */
    readonly getAssociatedRoots?: () => readonly string[];
    readonly getAssociatedWorkspacesContext?: (
        sessionId: SessionId,
    ) => AssociatedWorkspacesContextSnapshot;
    /** Plan-mode write approval, bound to the workspace's permission broker. */
    readonly requestPlanWriteApproval?: (
        sessionId: SessionId,
        request: PlanWriteApprovalRequest,
    ) => Promise<PlanWriteApprovalDecision>;
    readonly resolveUnattendedMode?: () => MutationGateUnattendedMode;
    /** Per-turn tool context provider (see options below). */
    readonly getToolContext: () => TacoToolContextBase;

    /** cwd → workspace metadata cache, based on list for this cwd */
    private _metadataCache: JsonlSessionMetadata[] | null = null;

    /** Own successful creates already know their path; sibling cache invalidation must not lose it. */
    private readonly createdMetadata = new Map<SessionId, JsonlSessionMetadata>();

    /**
     * sessionId → user-defined title (last name value written).
     * Same lifecycle as _metadataCache: create/delete go through
     * invalidateListCache; rename updates a single entry in place via
     * renameSession (avoids N repo.open calls on next list).
     */
    private readonly _nameCache = new Map<SessionId, string | undefined>();
    private readonly shouldAbortOperation?: SessionRegistryOptions["shouldAbortOperation"];

    /**
     * sessionId → last facts record written. Populated together with the
     * name cache by the single-pass JSONL scan, so `session.list` pays one
     * stream scan per session rather than one for the title and another for
     * the facts.
     */
    private readonly _factsCache = new Map<SessionId, SessionFacts>();

    /**
     * sessionId → who last set the session's title ("auto" truncation/summary
     * vs explicit "user" rename). Same single-pass scan as name/facts.
     * `undefined` (cache miss aside) means no provenance was ever recorded —
     * treated as "user" by callers so a pre-existing title from before this
     * feature shipped is never silently overwritten.
     */
    private readonly _titleSourceCache = new Map<SessionId, TitleSource | undefined>();

    /**
     * sessionId → last user-visible message timestamp (epoch ms). Same scan
     * as name/facts; the list sorts on this instead of file mtime, which a
     * v3→v4 rewrite would otherwise bump.
     */
    private readonly _activityCache = new Map<SessionId, number | undefined>();

    /** sessionId → message records in the file. Same scan; see getSessionMessageCount. */
    private readonly _messageCountCache = new Map<SessionId, number>();

    /**
     * Disk-backed copy of the scan caches above, loaded lazily and validated
     * per entry against the session file's current mtime, so a cold daemon
     * only rescans files that changed since the last run. See
     * sessionMetadataIndex.ts for the trust model.
     */
    private _metadataIndexPromise: Promise<Map<SessionId, PersistedSessionMetadata>> | undefined;
    private _metadataIndex: Map<SessionId, PersistedSessionMetadata> | undefined;
    private _metadataIndexSaveTimer: ReturnType<typeof setTimeout> | undefined;
    private _metadataIndexDirty = false;

    /** Currently attached session map. */
    private readonly attached = new Map<SessionId, AttachedSession>();

    /**
     * Session-scoped MCP overlays (the ACP bridge's per-session `mcpServers`).
     * Kept beside `attached` because their lifetime is the attach, not the
     * workspace: the lease's transports close on detach.
     */
    private readonly ephemeralRegistries = new Map<SessionId, SessionMcpToolRegistry>();
    /** The server list each live overlay was built from, for idempotent re-attach. */
    private readonly ephemeralServers = new Map<SessionId, readonly McpServerConfig[]>();

    /**
     * Connections holding an attach reference, per session. A session stays
     * mounted until its last holder detaches, so one client closing cannot
     * tear down a harness another client is still driving.
     */
    private readonly attachRefs = new Map<SessionId, Set<string>>();

    /**
     * Tail of the serialized pi-handle queue for each session id.
     *
     * pi's repo allows one open handle per id, so every path that would open
     * one — a detached read or an attach — queues here rather than only the
     * reads. The attach path is the one that made this necessary: a spawn
     * publishes `subagent.spawned` before it attaches, and the desktop asks for
     * that child's history as soon as it has the id, which used to open the
     * file under the attach and throw "Session is already open".
     *
     * Holds a rejection-swallowing promise, so it is a barrier only — never the
     * value a caller awaits. Entries are removed as each queue drains.
     */
    private readonly sessionSlots = new Map<SessionId, Promise<void>>();

    /**
     * Run `task` with exclusive use of `sessionId`'s pi handle slot.
     *
     * Not reentrant: a task already holding the slot must not call back into
     * `withSession`/`attachChild` for the same id and await the result, or it
     * waits on itself. Fire-and-forget callbacks started by an attach (crash
     * recovery, title summarization) are fine — they queue and run once the
     * attach releases the slot.
     */
    private async withSlot<T>(sessionId: SessionId, task: () => Promise<T>): Promise<T> {
        const previous = this.sessionSlots.get(sessionId);
        const run = (previous ?? Promise.resolve()).then(task);
        const settled = run.then(
            () => undefined,
            () => undefined,
        );
        this.sessionSlots.set(sessionId, settled);
        try {
            return await run;
        } finally {
            // Only the last link clears the entry, or a queue that is still
            // draining would lose its tail and let a new task run in parallel.
            if (this.sessionSlots.get(sessionId) === settled) {
                this.sessionSlots.delete(sessionId);
            }
        }
    }

    private readonly spawnSubagent: SessionRegistryOptions["spawnSubagent"];
    private readonly chatAgent: SessionRegistryOptions["chatToAgent"];
    private readonly listAgentInstances: SessionRegistryOptions["listAgentSessions"];
    private readonly abortSubagentRun: (
        subSessionId: string,
        forParentSessionId?: SessionId,
    ) => boolean;
    private readonly spawnSkillSubagent: SessionRegistryOptions["spawnSkillSubagent"];
    private readonly resolveSubagentAccess: () => boolean;
    private readonly isConnectionActive: (connectionId: string) => boolean;
    private readonly availableAgentTypes: readonly AgentTypeDescriptor[];
    /**
     * Per-session tool factory: takes a sessionId and returns tools with that
     * sessionId injected. When WorkspaceRuntime owns task/plan tools and
     * wants push events routed through the sidecar global stream, this builder
     * constructs per-sessionId copies (sharing task store / plan state).
     * Falls back to this.tools (workspace-static set) when absent.
     */
    private readonly toolsBuilder: WorkspaceToolsBuilder | undefined;
    private readonly refreshToolset: SessionRegistryOptions["refreshToolset"];
    /** NOT readonly: `updateSkills()` swaps this in on hot reload. */
    private skills: readonly TacoSkill[];
    private readonly skillAuthoringGuidance?: string;
    private readonly memoryStore?: MemoryStore;
    private readonly memoryContextStore?: MemoryContextSource;
    private readonly isIm?: boolean;
    private readonly isBotScope?: boolean;
    private readonly isMasterBot?: boolean;
    private readonly getLiteModel?: (scenario: LiteScenario) => Model<Api> | undefined;

    constructor(options: SessionRegistryOptions) {
        super();
        this.shouldAbortOperation = options.shouldAbortOperation;
        this.sessionCwd = options.cwd;
        this.repo = options.repo;
        this.sessionsRoot = options.sessionsRoot;
        this.env = options.env;
        this.models = options.models;
        this.defaultModel = options.defaultModel;
        this.getSystemPrompt = options.getSystemPrompt;
        this.tools = options.tools;
        this.resources = options.resources;
        this.streamOptions = options.streamOptions;
        this.defaultThinkingLevel = options.defaultThinkingLevel;
        this.extensions = options.extensions;
        this.defaultUiLocale = options.defaultUiLocale;
        this.compaction = options.compaction;
        this.checkpointStore = options.checkpointStore;
        this.toolRegistry = options.toolRegistry;
        this.getInstructionsConfig = options.getInstructionsConfig;
        this.configSources = options.configSources;
        this.getImChannelContext = options.getImChannelContext;
        this.getAssociatedRoots = options.getAssociatedRoots;
        this.getAssociatedWorkspacesContext = options.getAssociatedWorkspacesContext;
        this.requestPlanWriteApproval = options.requestPlanWriteApproval;
        this.resolveUnattendedMode = options.resolveUnattendedMode;
        this.getToolContext = options.getToolContext;
        this.spawnSubagent = options.spawnSubagent;
        this.chatAgent = options.chatToAgent;
        this.listAgentInstances = options.listAgentSessions;
        this.abortSubagentRun = options.abortSubagentRun ?? (() => false);
        this.spawnSkillSubagent = options.spawnSkillSubagent;
        this.availableAgentTypes = options.availableAgentTypes;
        this.resolveSubagentAccess = options.resolveSubagentAccess ?? (() => true);
        this.isConnectionActive = options.isConnectionActive ?? (() => true);
        this.skills = options.skills;
        this.skillAuthoringGuidance = options.skillAuthoringGuidance;
        this.memoryStore = options.memoryStore;
        this.memoryContextStore = options.memoryContextStore;
        this.isIm = options.isIm;
        this.isBotScope = options.isBotScope;
        this.isMasterBot = options.isMasterBot;
        this.getLiteModel = options.getLiteModel;
        this.toolsBuilder = options.toolsBuilder;
        this.refreshToolset = options.refreshToolset;
    }

    getListingTools(): TacoTool[] {
        const listing: TacoTool[] = [];
        const listingCtx: SubagentSpawnContext = {
            spawn: () => Promise.reject(new Error("tools.list stub: not executable")),
            abortSubagent: () => ({ stopped: false }),
        };
        listing.push(createAgentTool(listingCtx, [...this.availableAgentTypes]));
        listing.push(...this.conversationTools(asSessionId("tools-list")));
        listing.push(createAgentAbortTool(listingCtx));
        listing.push(
            createSkillTool(() => this.skills, {
                parentSessionId: "",
                getReinjector: () => undefined,
                skillAuthoringGuidance: this.skillAuthoringGuidance,
            }),
        );
        return listing;
    }

    // ─────────── session list / history (pull API) ───────────

    /** List all session metadata for the workspace (via JsonlSessionRepo.list, cached). */
    async listSessions(): Promise<JsonlSessionMetadata[]> {
        if (!this._metadataCache) {
            try {
                let list: JsonlSessionMetadata[];
                try {
                    list = await this.repo.list({ cwd: this.sessionCwd }, harnessContext);
                } catch (error) {
                    if (!isVanishedSessionFile(error)) throw error;
                    log.debug("retrying session list after a file disappeared", error);
                    list = await this.repo.list({ cwd: this.sessionCwd }, harnessContext);
                }
                // Empty result is not cached: repo.list silently skips unparseable .jsonl files (invalid_session),
                // and sidecar restart / fs-not-ready transient jitter may return an empty batch.
                // If an empty array were cached, _metadataCache would become truthy and never refetch,
                // locking the session list at empty even though the files are still there.
                // Empty → treat as "not ready", refetch on next call; only non-empty results are cached.
                if (list.length > 0) {
                    this._metadataCache = list;
                }
                return list;
            } catch (e) {
                const errMsg = e instanceof Error ? e.message : String(e);
                throw new Error(`failed to list sessions: ${errMsg}`, { cause: e });
            }
        }
        return this._metadataCache;
    }

    invalidateListCache(): void {
        this._metadataCache = null;
        this._nameCache.clear();
        this._factsCache.clear();
        this._activityCache.clear();
        this._titleSourceCache.clear();
        this._messageCountCache.clear();
    }

    /** Get an existing session instance by id. */
    async openSession(sessionId: SessionId): Promise<JsonlSessionMetadata> {
        const known = this.createdMetadata.get(sessionId);
        if (known) {
            const info = await this.env.fileInfo(known.path, harnessContext);
            if (info.ok) return { ...known, modifiedAt: info.value.mtimeMs };
            if (info.error.code !== "not_found") throw info.error;
            this.createdMetadata.delete(sessionId);
            this._metadataCache = null;
        }
        let meta = (await this.listSessions()).find((m) => m.id === sessionId);
        if (!meta) {
            // A miss is only proof of absence against a fresh, non-empty read:
            // the cache can predate a session another writer created, and an
            // empty list is how a transient repo.list failure looks (see
            // listSessions). Clients prune rows on SessionNotFoundError.
            this._metadataCache = null;
            const fresh = await this.listSessions();
            meta = fresh.find((m) => m.id === sessionId);
            if (!meta) {
                if (fresh.length === 0) {
                    throw new Error(`session not found: ${sessionId} (session list empty)`);
                }
                throw new SessionNotFoundError(sessionId);
            }
        }
        return meta;
    }

    /**
     * Create a session file under the same per-id slot as reads and attaches.
     *
     * pi registers the id in its open-session map from `create()` until the
     * returned handle closes, and a background spawn's launch receipt names its
     * child before that window ends. A reader that resolves the id early queues
     * here instead of racing the open — and instead of winning the slot first,
     * which makes `create()` fail and delete the file it just wrote.
     */
    async createSession(
        id: SessionId,
        parentSessionId: SessionId | undefined,
        writeFacts: (session: Session) => Promise<void>,
    ): Promise<JsonlSessionMetadata> {
        const metadata = await this.withSlot(id, async () => {
            const session = await this.repo.create(
                { id, cwd: this.sessionCwd, parentSessionId },
                harnessContext,
            );
            let metadata: JsonlSessionMetadata;
            try {
                await writeFacts(session);
                metadata = session.metadata;
            } finally {
                // The handle owns pi's slot; a failed facts write must not
                // leave it open for the rest of the process.
                await session.close(harnessContext);
            }
            this.createdMetadata.set(id, metadata);
            return metadata;
        });
        this.invalidateListCache();
        return metadata;
    }

    /** Roll back an empty create without publishing a user-visible deletion. */
    async deleteEmptySession(sessionId: SessionId): Promise<boolean> {
        return this.withSlot(sessionId, async () => {
            await this.detachLocked(sessionId);
            // The failed turn may have written messages since the metadata cache warmed.
            this.invalidateListCache();
            const meta = (await this.listSessions()).find((entry) => entry.id === sessionId);
            if (!meta) return false;
            const { activityAt, messageCount } = await readSessionMetadataFromDisk(meta.path);
            if (activityAt !== undefined || messageCount > 0) return false;
            await this.repo.delete(meta, harnessContext);
            this.createdMetadata.delete(asSessionId(meta.id));
            this.invalidateListCache();
            return true;
        });
    }

    /**
     * Run a read against a session without leaking pi's open-session slot.
     *
     * `JsonlSessionRepo.open()` registers the session in an internal
     * `openSessions` map and throws "Session is already open" on a second open
     * of the same id. An attached session already holds that slot for its whole
     * lifetime, so a one-shot reader must reuse the attached handle when there
     * is one and close its own handle when there isn't — otherwise the first
     * read permanently locks the id and the next `attach()` fails.
     *
     * A detached read queues behind any in-flight attach of the same id (and
     * vice versa): an attach opens the handle before it becomes visible in
     * `attached`, and a spawn announces its child before that, so the desktop's
     * history pull routinely lands inside that window. The attached path is
     * deliberately left unserialized: it opens nothing, and it is on the hot
     * path of every spawn.
     */
    async withSession<T>(sessionId: SessionId, read: (session: Session) => Promise<T>): Promise<T> {
        const attached = this.attached.get(sessionId);
        if (attached) return read(attached.session);
        return this.withSlot(sessionId, async () => {
            // The attach we queued behind may have finished; its handle is the
            // one to read — opening our own would hit the same guard.
            const nowAttached = this.attached.get(sessionId);
            if (nowAttached) return read(nowAttached.session);
            return this.readPersistedSession(sessionId, read);
        });
    }

    /** `withSession`'s detached branch: open, read, always release the slot. */
    private async readPersistedSession<T>(
        sessionId: SessionId,
        read: (session: Session) => Promise<T>,
    ): Promise<T> {
        const session = await this.openPersistedSession(sessionId);
        try {
            return await read(session);
        } finally {
            await session.close(harnessContext);
        }
    }

    /**
     * Open a session file and backfill the facts of a child session whose
     * facts write was interrupted.
     *
     * Header `parentSessionId` (atomic with `repo.create()`) is the only
     * recovery source: it says the session is a child, so `kind` and
     * `parentSessionId` are written back before anyone reads them.
     */
    private async openPersistedSession(sessionId: SessionId): Promise<Session> {
        const meta = await this.openSession(sessionId);
        const session = await this.repo.open(meta, harnessContext);
        try {
            const facts =
                meta.parentSessionId !== undefined
                    ? { kind: "subagent" as const, parentSessionId: meta.parentSessionId }
                    : undefined;
            if (facts !== undefined) {
                const wrote = await writeSessionFactsIfAbsent(session, facts);
                this._factsCache.set(sessionId, wrote ? facts : await readSessionFacts(session));
            }
            return session;
        } catch (error) {
            // From here on the handle owns pi's slot. A facts write can fail on
            // a read-only or full disk, and leaving the handle open would fail
            // every later read and attach of this id for the rest of the
            // process. Close failures must not mask the real error.
            await session.close(harnessContext).catch(() => undefined);
            throw error;
        }
    }

    /**
     * Resolve the root display context for a session — the topmost ancestor
     * session and the toolCallId of the root's direct agent tool call.
     *
     * Main session (no parentSessionId): returns itself + undefined tcid.
     * Subagent chain S2 → S1 → R: returns { R, R_A } where R_A is the
     * toolCallId R used to spawn its direct child. Lookup failure falls back
     * to the input session + current rootToolCallId; never throws.
     */
    async resolveDisplayContext(
        sessionId: SessionId,
    ): Promise<{ displaySessionId: SessionId; displayToolCallId: string | undefined }> {
        let current: SessionId = sessionId;
        let rootToolCallId: string | undefined;
        const seen = new Set<string>();
        for (;;) {
            if (seen.has(current)) break;
            seen.add(current);
            let meta: JsonlSessionMetadata;
            try {
                meta = await this.openSession(current);
            } catch {
                break;
            }
            // `parentSessionId` is standard 0.85 metadata; `parentToolCallId`
            // is a taco fact, so it comes from the values store.
            const facts = await this.withSession(current, (session) => readSessionFacts(session));
            const parent = (meta.parentSessionId ?? facts.parentSessionId) as SessionId | undefined;
            if (!parent) break;
            if (facts.parentToolCallId) rootToolCallId = facts.parentToolCallId;
            current = parent;
        }
        return { displaySessionId: current, displayToolCallId: rootToolCallId };
    }

    /**
     * Append a new title to a session (pi-agent-core name value,
     * append-only). Semantically a "rename": readers take the last
     * name value. Does not require attach. Updates _nameCache in place
     * after write, so callers don't need invalidateListCache (metadata unchanged).
     *
     * Always records provenance as "user" — this is the RPC an explicit
     * rename goes through (desktop rename modal, `session.rename`). Callers
     * that write an auto-generated title (truncation placeholder, LLM
     * summary) must not go through this method; see `setPlaceholderTitle` /
     * `setSummaryTitle`.
     */
    async renameSession(sessionId: SessionId, name: string): Promise<void> {
        await this.writeTitle(sessionId, name, "user");
    }

    /**
     * Write the truncation-placeholder title (first ~60 chars of the latest
     * message), but only while nothing better exists yet.
     *
     * A session with no name yet has no titleSource either — that
     * combination is "never titled," not "owned by someone else," and must
     * accept the placeholder. What must block the write is an *existing
     * name* with a source other than "placeholder": a user rename, an LLM
     * summary (TitleSummarizer, strictly better than a raw truncation of
     * whatever the user typed most recently), or a name written before this
     * feature shipped (no titleSource recorded at all) — none of those may
     * be silently overwritten by a later message's truncation.
     *
     * Returns whether the write happened, so callers can skip the
     * `_nameCache` update / list invalidation on a no-op.
     */
    async setPlaceholderTitle(sessionId: SessionId, name: string): Promise<boolean> {
        const [existingName, source] = await Promise.all([
            this.getSessionName(sessionId),
            this.getTitleSource(sessionId),
        ]);
        if (existingName !== undefined && source !== "placeholder") return false;
        return await this.writeTitle(sessionId, name, "placeholder");
    }

    /**
     * Write the LLM-generated summary title (TitleSummarizer, triggered on
     * every completed `run_end`).
     *
     * Re-summarizing is the point: a title derived from the opening message
     * stops describing a conversation that has moved on. So "summary" is an
     * accepted prior source, unlike in `setPlaceholderTitle`. Only "user"
     * refuses — an explicit rename is permanent, and re-deriving over it
     * would discard a deliberate choice.
     *
     * An unchanged name short-circuits in `writeTitle`, so a stable topic
     * costs no append and fires no push.
     *
     * Returns whether the write happened.
     */
    async setSummaryTitle(sessionId: SessionId, name: string): Promise<boolean> {
        const source = await this.getTitleSource(sessionId);
        if (source === "user") return false;
        return await this.writeTitle(sessionId, name, "summary");
    }

    /**
     * Shared write path for every title source.
     *
     * Skips the append when name and source both already hold — the session
     * log is append-only, so re-running summarization on a conversation whose
     * topic has not moved would otherwise add one record per turn and push a
     * `session.renamed` frame that changes nothing. Reads go through
     * `getSessionName` / `getTitleSource` rather than the caches directly, so
     * a cold cache hydrates from disk instead of comparing against
     * `undefined` and always writing.
     *
     * Returns whether the write happened.
     */
    private async writeTitle(
        sessionId: SessionId,
        name: string,
        source: TitleSource,
    ): Promise<boolean> {
        const [currentName, currentSource] = await Promise.all([
            this.getSessionName(sessionId),
            this.getTitleSource(sessionId),
        ]);
        if (currentName === name && currentSource === source) return false;
        await this.withSession(sessionId, async (session) => {
            await session.setName(name, harnessContext);
            await writeTitleSource(session, source, harnessContext);
        });
        this._nameCache.set(sessionId, name);
        this._titleSourceCache.set(sessionId, source);
        // Same forward-to-facade path as the other session.* events: the server
        // turns this into a `session.renamed` push. Emitted for every source,
        // including "user" — a second client window did not make that rename
        // and has no other way to learn about it.
        this.emit("session.renamed", { sessionId, name });
        return true;
    }

    /** Read the current title of a session (last name value), or undefined. Cache-hit avoids disk I/O. */
    async getSessionName(sessionId: SessionId): Promise<string | undefined> {
        if (this._nameCache.has(sessionId)) {
            return this._nameCache.get(sessionId);
        }
        await this.hydrateSessionMetadata(sessionId);
        return this._nameCache.get(sessionId);
    }

    /** Who last set this session's title — see `_titleSourceCache` for the `undefined` contract. */
    async getTitleSource(sessionId: SessionId): Promise<TitleSource | undefined> {
        if (this._titleSourceCache.has(sessionId)) {
            return this._titleSourceCache.get(sessionId);
        }
        await this.hydrateSessionMetadata(sessionId);
        return this._titleSourceCache.get(sessionId);
    }

    /**
     * Read the sidecar's durable facts for a session (kind / agentType / depth /
     * parent linkage).
     *
     * pi 0.85 fixed the session metadata shape, so these live in the value
     * store on disk and are read via the same JSONL stream as the session
     * title. Both populate a per-session cache so a `session.list` that needs
     * both pays one scan per session rather than two.
     */
    async getSessionFacts(sessionId: SessionId): Promise<SessionFacts> {
        if (this._factsCache.has(sessionId)) {
            return this._factsCache.get(sessionId) ?? {};
        }
        await this.hydrateSessionMetadata(sessionId);
        return this._factsCache.get(sessionId) ?? {};
    }

    /**
     * Last user-visible message timestamp for a session, in epoch ms.
     *
     * Used as `updatedAt` on the session list so a format rewrite cannot
     * masquerade as recent activity. `undefined` when the file has no
     * messages — callers fall back to `createdAt`.
     */
    async getSessionActivityAt(sessionId: SessionId): Promise<number | undefined> {
        if (this._activityCache.has(sessionId)) {
            return this._activityCache.get(sessionId);
        }
        await this.hydrateSessionMetadata(sessionId);
        return this._activityCache.get(sessionId);
    }

    /**
     * Message records in the session file, from the same scan. An estimate
     * for client loading placeholders: it counts abandoned branches too.
     */
    async getSessionMessageCount(sessionId: SessionId): Promise<number | undefined> {
        if (this._messageCountCache.has(sessionId)) {
            return this._messageCountCache.get(sessionId);
        }
        await this.hydrateSessionMetadata(sessionId);
        return this._messageCountCache.get(sessionId);
    }

    /** One JSONL scan fills name, facts, activity, title-source and count caches together. */
    private async hydrateSessionMetadata(sessionId: SessionId): Promise<void> {
        const meta = await this.openSession(sessionId);
        // Persisted index hit: every mutation path bumps the file mtime, so an
        // entry recorded with the file's current mtime cannot be stale. meta
        // comes from repo.list / fileInfo captured before this scan would run,
        // so its mtime is never newer than the content — a mid-scan mutation
        // lands in the safe direction (mismatch → rescan next time).
        const index = await this.metadataIndex();
        const persisted = index.get(sessionId);
        if (persisted && persisted.modifiedAt === meta.modifiedAt) {
            this._nameCache.set(sessionId, persisted.name);
            this._factsCache.set(sessionId, persisted.facts);
            this._activityCache.set(sessionId, persisted.activityAt);
            this._messageCountCache.set(sessionId, persisted.messageCount);
            this._titleSourceCache.set(sessionId, persisted.titleSource);
            return;
        }
        const { name, facts, activityAt, titleSource, messageCount } =
            await readSessionMetadataFromDisk(meta.path);
        this._nameCache.set(sessionId, name);
        this._factsCache.set(sessionId, facts);
        this._activityCache.set(sessionId, activityAt);
        this._messageCountCache.set(sessionId, messageCount);
        this._titleSourceCache.set(sessionId, titleSource);
        index.set(sessionId, {
            name,
            facts,
            activityAt,
            titleSource,
            messageCount,
            modifiedAt: meta.modifiedAt,
        });
        this.scheduleMetadataIndexSave();
    }

    private metadataIndex(): Promise<Map<SessionId, PersistedSessionMetadata>> {
        // Single shared promise: session.list hydrates every session
        // concurrently, and each must await the same one-file read rather
        // than pile up N reads of the same index.
        this._metadataIndexPromise ??= loadSessionMetadataIndex(
            sessionMetadataIndexPath(this.sessionsRoot, this.sessionCwd),
        ).then((map) => {
            this._metadataIndex = map;
            return map;
        });
        return this._metadataIndexPromise;
    }

    /**
     * Debounced, unref'd persist: a session.list scan marks hundreds of
     * entries dirty in one tick, and the daemon must be able to exit without
     * flushing (a lost write only means the next cold start rescans).
     */
    private scheduleMetadataIndexSave(): void {
        this._metadataIndexDirty = true;
        if (this._metadataIndexSaveTimer) return;
        this._metadataIndexSaveTimer = setTimeout(() => {
            this._metadataIndexSaveTimer = undefined;
            if (!this._metadataIndexDirty || !this._metadataIndex) return;
            this._metadataIndexDirty = false;
            // Prune entries whose session file is gone — deletes never rewrite
            // the file, so mtime validation alone keeps them forever. The
            // cached list is the full set when present; without it we keep
            // everything rather than risk dropping live entries.
            const keepIds = this._metadataCache
                ? new Set<string>(this._metadataCache.map((m) => m.id))
                : undefined;
            void saveSessionMetadataIndex(
                sessionMetadataIndexPath(this.sessionsRoot, this.sessionCwd),
                this._metadataIndex,
                keepIds,
            ).catch((err) => log.warn("failed to persist session metadata index", err));
        }, 250);
        this._metadataIndexSaveTimer.unref?.();
    }

    /** Get the full chat tree history (from session leaf up to root). */
    async getHistory(
        sessionId: SessionId,
    ): Promise<{ leafEntryId: string | null; entries: Entry[] }> {
        return this.withSession(sessionId, async (session) => {
            // Branch walk, not a whole-log scan: history is the conversation as
            // it currently stands, so entries on abandoned branches stay out.
            const [leafId, entries] = await Promise.all([
                findBranchTipId(session),
                findBranchEntries(session),
            ]);
            return { leafEntryId: leafId, entries };
        });
    }

    // ─────────── attach / detach (required before session use) ───────────

    async attach(sessionId: SessionId, opts: AttachOptions = {}): Promise<AttachedSession> {
        return this.withSlot(sessionId, async () => {
            // Return existing — do not overwrite a session's thinking level
            // (stable state wins; use `setSessionThinkingLevel()` to switch).
            const existing = this.attached.get(sessionId);
            if (existing) {
                if (
                    opts.connectionId !== undefined &&
                    !this.isConnectionActive(opts.connectionId)
                ) {
                    throw new Error("connection closed during session attach");
                }
                this.warnIgnoredEphemeral(sessionId, opts);
                this.addAttachRef(sessionId, opts.connectionId);
                return existing;
            }
            const attached = await this.attachNew(sessionId, opts);
            if (opts.connectionId !== undefined && !this.isConnectionActive(opts.connectionId)) {
                // The connection dropped mid-attach; `releaseConnection` already
                // ran and will not run again. Undo this attach rather than pin
                // the session to a dead connection forever.
                await this.detachLocked(sessionId);
                throw new Error("connection closed during session attach");
            }
            return attached;
        });
    }

    /** `attach` body for a not-yet-mounted session; the caller must hold the id's slot. */
    private async attachNew(sessionId: SessionId, opts: AttachOptions): Promise<AttachedSession> {
        // Per-session task/plan state: built and hydrated from disk on attach
        // (each session independent). Must precede tool construction —
        // toolsBuilder closure reads taskState.taskStore/planState/tasksDir.
        const taskState = await buildSessionTaskState(sessionId, this.sessionsRoot);
        // Per-session tools built from sessionId + taskState (task store
        // independent; adapter + sessionId injected via factory closure —
        // task push routes through sidecar global push stream).
        const baseTools = this.toolsForSession(sessionId, taskState);
        // Per-session standard tools + agent tool (spawn context bound to this session).
        const spawnContext: SubagentSpawnContext = {
            spawn: (args) =>
                this.spawnSubagent({
                    parentSessionId: sessionId,
                    parentToolCallId: args.parentToolCallId,
                    agentType: args.agentType,
                    prompt: args.prompt,
                    // Dropping this silently stripped the background completion
                    // notice of its task label — forward everything the context
                    // type declares.
                    description: args.description,
                    context: args.context,
                    background: args.background,
                    signal: args.signal,
                    onUpdate: args.onUpdate,
                }),
            // Restricted to this session's own children: the model knows only
            // its own subagent ids, but a guessed id must not stop another
            // session's run.
            abortSubagent: (args) => ({
                stopped: this.abortSubagentRun(args.subSessionId, sessionId),
            }),
        };
        // Mutable cell captured by SkillTool's getReinjector thunk — populated
        // after attachChild wires harness hooks and exposes skillReinjector.
        const reinjectorCell = {
            current: undefined as SkillReinjectorHandle | undefined,
        };
        // Subagent access is decided per attach: a denied session never sees
        // the spawn/chat/abort tools, so `subagents: "deny"` cannot be
        // bypassed by tools appended after `filterToolsForPolicy` ran. The
        // `skill` tool stays mounted (inline skills are not subagents) but
        // refuses `runAs: subagent` through the same gate.
        const subagentsAllowed = this.resolveSubagentAccess();
        const sessionTools = [
            ...baseTools,
            ...(subagentsAllowed
                ? [
                      createAgentTool(spawnContext, [...this.availableAgentTypes]),
                      ...this.conversationTools(sessionId),
                      createAgentAbortTool(spawnContext),
                  ]
                : []),
            createSkillTool(() => this.skills, {
                parentSessionId: sessionId,
                getReinjector: () => reinjectorCell.current,
                spawnSkillSubagent: (opts) => this.spawnSkillSubagent(opts),
                skillAuthoringGuidance: this.skillAuthoringGuidance,
                isSubagentAllowed: () => this.resolveSubagentAccess(),
            }),
        ];
        const attached = await this.attachChild(
            sessionId,
            opts,
            sessionTools,
            taskState,
            undefined,
            baseTools,
            true,
        );
        reinjectorCell.current = attached.skillReinjector;
        this.addAttachRef(sessionId, opts.connectionId);
        return attached;
    }

    /**
     * Record a connection's reference to an already-mounted session, inside
     * its slot. A caller that only pulls state (a read RPC) must not race a
     * peer's teardown: the slot makes the ref land before or after the
     * detach lock, never on a session being disposed.
     */
    async holdAttachRef(sessionId: SessionId, connectionId: string | undefined): Promise<boolean> {
        if (connectionId === undefined) return this.attached.has(sessionId);
        return this.withSlot(sessionId, () => {
            if (!this.attached.has(sessionId)) return Promise.resolve(false);
            if (!this.isConnectionActive(connectionId)) {
                throw new Error("connection closed during session attach");
            }
            this.addAttachRef(sessionId, connectionId);
            return Promise.resolve(true);
        });
    }

    /**
     * Add the reference itself. The caller must hold the id's slot:
     * `detachLocked` clears the ref map before awaiting disposal, so an
     * unguarded hold could re-seed a session being torn down.
     */
    private addAttachRef(sessionId: SessionId, connectionId: string | undefined): void {
        if (connectionId === undefined) return;
        const refs = this.attachRefs.get(sessionId) ?? new Set<string>();
        refs.add(connectionId);
        this.attachRefs.set(sessionId, refs);
    }

    /**
     * Build the workspace tool set for a session (task + plan tools) from
     * sessionId + taskState. taskState is hydrated by attach() before this
     * call; each attach injects sessionId + an independent task store / plan
     * state into the new session.
     */
    private toolsForSession(sessionId: SessionId, taskState: SessionTaskState): TacoTool[] {
        if (this.toolsBuilder) {
            return this.toolsBuilder(sessionId, taskState).tools;
        }
        return this.tools;
    }

    /**
     * Build child-session tools plus the taskState they were built from.
     * Returns both so the caller can hand the same taskState to attachChild —
     * otherwise the tools' closures and attached.taskStore would hold two
     * independent TaskStore instances and diverge on task mutation.
     */
    conversationTools(sessionId: SessionId): TacoTool[] {
        const chat = this.chatAgent;
        const list = this.listAgentInstances;
        if (!chat || !list) return [];
        const context = {
            chat: (args: AgentChatArgs) => chat(sessionId, args),
            list: () => list(sessionId),
        };
        return [createChatToAgentTool(context), createListAgentSessionsTool(context)];
    }

    /**
     * Push a bot-profile change into every session already mounted on this
     * runtime. Each field is applied only when the mounted value differs, so
     * an unchanged profile never pays a system-prompt KV-cache miss. Failures
     * are logged, not thrown — a hot update must not break the update RPC.
     */
    async syncAttachedProfiles(patch: {
        readonly model?: { readonly provider: string; readonly modelId: string };
        readonly thinkingLevel?: ThinkingLevel;
        readonly systemPrompt?: string;
    }): Promise<void> {
        for (const attached of this.attached.values()) {
            try {
                if (patch.systemPrompt !== undefined) {
                    attached.setSystemPrompt(patch.systemPrompt);
                }
                if (
                    patch.thinkingLevel !== undefined &&
                    attached.getThinkingLevel() !== patch.thinkingLevel
                ) {
                    await attached.setThinkingLevel(patch.thinkingLevel);
                }
                if (patch.model !== undefined) {
                    const current = await attached.getModelIdentity();
                    if (
                        current?.provider !== patch.model.provider ||
                        current?.modelId !== patch.model.modelId
                    ) {
                        const resolved = this.models.getModel(
                            patch.model.provider,
                            patch.model.modelId,
                        );
                        if (resolved) await attached.setModel(resolved);
                    }
                }
            } catch (err) {
                log.warn(`failed to sync attached session profile: ${String(err)}`);
            }
        }
    }

    async toolsForChildSession(sessionId: SessionId): Promise<{
        tools: TacoTool[];
        taskState: SessionTaskState;
    }> {
        const taskState = await buildSessionTaskState(sessionId, this.sessionsRoot);
        return {
            tools: [
                ...this.toolsForSession(sessionId, taskState),
                ...this.conversationTools(sessionId),
            ],
            taskState,
        };
    }

    /**
     * attach() underlying impl: builds an AttachedSession from caller-supplied
     * tools and does event/error forwarding + attached-map registration + push
     * events. Used by both attach() (mounts main-session tools incl. agent)
     * and AgentSpawner.spawnSubagent() (mounts depth-filtered subagent tools
     * excluding agent), so child-session events flow back via `session.event`.
     */
    async attachChild(
        sessionId: SessionId,
        opts: AttachOptions,
        tools: TacoTool[],
        taskState?: SessionTaskState,
        systemPrompt?: string,
        /** The workspace-owned subset of `tools` — the per-turn refresh's first baseline. */
        workspaceTools?: TacoTool[],
        /**
         * True when the caller already holds this id's slot (`attach()`).
         * `withSlot` is not reentrant, so the body must not re-acquire it.
         */
        slotHeld = false,
    ): Promise<AttachedSession> {
        const updateExisting = async (attached: AttachedSession): Promise<void> => {
            this.warnIgnoredEphemeral(sessionId, opts);
            await attached.syncAgentCommunicationTools?.(tools);
            // A resume re-attaches to the mounted session. The harness hooks
            // were wired at create time, so any run-scoped control the caller
            // brought must be pushed onto the live handle or it is ignored.
            if (systemPrompt !== undefined) {
                attached.setSystemPrompt(systemPrompt);
            }
            if (opts.toolLoadPolicy !== undefined) {
                await attached.setToolLoadPolicy(opts.toolLoadPolicy);
            }
            if (opts.getSubagentBudget !== undefined) {
                attached.setSubagentBudget(opts.getSubagentBudget);
            }
        };
        const existing = this.attached.get(sessionId);
        if (existing) {
            await updateExisting(existing);
            return existing;
        }

        // attach() builds and passes taskState; AgentSpawner subagent path
        // doesn't, so re-build here (subagent sessions also have independent
        // task/plan state). Kept outside the slot: it is directory I/O and
        // never touches pi's handle.
        const resolvedTaskState =
            taskState ?? (await buildSessionTaskState(sessionId, this.sessionsRoot));

        // Serialized with detached reads: the spawn announces its child before
        // this runs, so the desktop's `session.history` pull queues here and
        // reuses the attached handle instead of racing the open. Skipped when
        // the caller already holds the slot (`attach()`), which is not reentrant.
        const run = async (): Promise<AttachedSession> => {
            // A queued read may have attached it, or another attach may have
            // won the slot while this one waited.
            const nowExisting = this.attached.get(sessionId);
            if (nowExisting) {
                // The winner may have been a read or an older resume. This
                // caller's newer policy/prompt/budget still has to reach the
                // handle; returning it untouched can run with the old allowlist.
                await updateExisting(nowExisting);
                return nowExisting;
            }

            // Warm the session's MCP overlay before opening the pi handle: a
            // discovery failure must not leave the handle open (later attaches
            // would fail with "Session is already open").
            const ephemeral = await this.createEphemeralRegistry(opts.ephemeralMcpServers);
            let session: Session;
            try {
                session = await this.openPersistedSession(sessionId);
            } catch (error) {
                await ephemeral?.registry.dispose().catch(() => undefined);
                throw error;
            }
            let attached: AttachedSession;
            let extensionSession: SessionExtensionSet | undefined;
            try {
                const facts = await readSessionFacts(session);
                const sessionKind: "main" | "subagent" =
                    facts.kind === "subagent" ? "subagent" : "main";
                const refreshToolset = this.refreshToolset;
                const requestPlanWriteApproval = this.requestPlanWriteApproval;
                extensionSession = await this.extensions?.activateSession({
                    cwd: this.env.cwd,
                    sessionId,
                    sessionKind,
                    isIm: this.isIm === true,
                    config: {},
                });
                attached = await AttachedSession.create({
                    session,
                    models: this.models,
                    env: this.env,
                    model: opts.model ?? this.defaultModel,
                    systemPrompt: systemPrompt ?? this.getSystemPrompt(),
                    tools,
                    resources: this.resources,
                    streamOptions: this.streamOptions,
                    thinkingLevel: opts.thinkingLevel ?? this.defaultThinkingLevel,
                    compaction: this.compaction,
                    extensionContextHooks: this.extensions?.contextHooks(),
                    extensionToolCallHooks: this.extensions?.toolCallHooks(),
                    extensionToolResultHooks: this.extensions?.toolResultHooks(),
                    extensionSession,
                    defaultUiLocale: this.defaultUiLocale,
                    getSkills: () => this.skills,
                    memoryStore: this.memoryStore,
                    memoryContextStore: this.memoryContextStore,
                    isIm: this.isIm,
                    isBotScope: this.isBotScope,
                    isMasterBot: this.isMasterBot,
                    setSummaryTitle: (id, name) => this.setSummaryTitle(id, name),
                    getLiteModel: this.getLiteModel,
                    taskStore: resolvedTaskState.taskStore,
                    planState: resolvedTaskState.planState,
                    tasksDir: resolvedTaskState.tasksDir,
                    attachmentsDir: sessionAttachmentsDir(this.sessionsRoot, sessionId),
                    checkpointStore: this.checkpointStore,
                    toolRegistry: ephemeral?.registry ?? this.toolRegistry,
                    // A subagent may only load the tools its profile declared.
                    ...(opts.toolLoadPolicy !== undefined
                        ? { toolLoadPolicy: opts.toolLoadPolicy }
                        : {}),
                    ...(opts.getSubagentBudget !== undefined
                        ? { getSubagentBudget: opts.getSubagentBudget }
                        : {}),
                    // Main sessions only: a subagent's toolset is deliberately narrowed
                    // by its caller (depth-filtered, `agent` removed), so re-imposing
                    // the workspace set on it would widen it back.
                    // Also needs the workspace subset as its baseline: taking
                    // the full set would retire the session-bound tools.
                    refreshToolset:
                        sessionKind === "main" && refreshToolset && workspaceTools
                            ? () => refreshToolset(sessionId, resolvedTaskState)
                            : undefined,
                    workspaceTools,
                    getInstructionsConfig: this.getInstructionsConfig,
                    configSources: this.configSources,
                    getImChannelContext: this.getImChannelContext,
                    getAssociatedRoots: this.getAssociatedRoots,
                    getAssociatedWorkspacesContext: (() => {
                        const resolver = this.getAssociatedWorkspacesContext;
                        return resolver ? () => resolver(sessionId) : undefined;
                    })(),
                    requestPlanWriteApproval: requestPlanWriteApproval
                        ? (request) => requestPlanWriteApproval(sessionId, request)
                        : undefined,
                    resolveUnattendedMode: this.resolveUnattendedMode,
                    getToolContext: this.getToolContext,
                    sessionCwd: this.sessionCwd,
                    sessionKind,
                    ...(opts.instructionsInSystemPrompt !== undefined
                        ? { instructionsInSystemPrompt: opts.instructionsInSystemPrompt }
                        : {}),
                    shouldAbortOperation: (operationId) =>
                        this.shouldAbortOperation?.(sessionId, operationId) ??
                        Promise.resolve(false),
                });
            } catch (error) {
                await extensionSession?.dispose();
                await ephemeral?.registry.dispose().catch(() => undefined);
                // The handle owns pi's slot until it closes. A failed attach
                // that left it open would make every later read and attach of
                // this id fail with "Session is already open".
                await session.close(harnessContext).catch(() => undefined);
                throw error;
            }

            this.attached.set(sessionId, attached);
            if (ephemeral) {
                this.ephemeralRegistries.set(sessionId, ephemeral.registry);
                this.ephemeralServers.set(sessionId, ephemeral.servers);
            }

            // Forward harness events to workspace-level events
            attached.on("event", (e) => this.emit("session.event", { sessionId, event: e }));
            attached.on("error", (e) => this.emit("session.error", { sessionId, error: e }));
            attached.on("prompt.settled", () => this.emit("session.idle", { sessionId }));

            // Emit a one-shot attached push event
            this.emit("session.attached", { sessionId });

            return attached;
        };
        return slotHeld ? run() : this.withSlot(sessionId, run);
    }

    /**
     * Release one connection's attach reference and report whether the session
     * is still mounted. Only the last holder tears the harness down; a caller
     * holding no reference cannot unmount a session another connection drives.
     */
    async detach(sessionId: SessionId, connectionId?: string): Promise<boolean> {
        return this.withSlot(sessionId, async () => {
            const refs = this.attachRefs.get(sessionId);
            if (refs && refs.size > 0) {
                if (connectionId === undefined || !refs.delete(connectionId)) return true;
                if (refs.size > 0) return true;
                this.attachRefs.delete(sessionId);
            }
            // An in-process driver (IM channel, scheduler, bot) may be running a
            // turn on this session and holds no reference. Tearing the harness
            // down mid-turn would cut off a run this connection does not own, so
            // defer: reap once the turn settles, if nothing re-attached.
            if (await this.isTurnRunning(sessionId)) {
                this.reapWhenIdle(sessionId);
                return true;
            }
            await this.detachLocked(sessionId);
            return false;
        });
    }

    /**
     * Forget a closed connection's references. A session that loses its last
     * reference is reaped when idle only if it carries an ephemeral MCP
     * overlay — a bridge that died without detaching must not leave the
     * editor's child processes running. Sessions without an overlay keep the
     * pre-existing "stays mounted" behaviour, because an in-process driver may
     * still be using them without holding a reference.
     */
    releaseConnection(connectionId: string): void {
        const emptied: SessionId[] = [];
        for (const [sessionId, refs] of this.attachRefs) {
            refs.delete(connectionId);
            if (refs.size === 0) {
                this.attachRefs.delete(sessionId);
                emptied.push(sessionId);
            }
        }
        for (const sessionId of emptied) {
            void this.reapIfIdle(sessionId).catch((err) =>
                log.warn(`idle reap failed for ${sessionId}: ${String(err)}`),
            );
        }
    }

    /** True when the session's harness reports a turn in flight. */
    private async isTurnRunning(sessionId: SessionId): Promise<boolean> {
        const attached = this.attached.get(sessionId);
        if (!attached) return false;
        try {
            return (await attached.getExecutionState?.()) === "running";
        } catch {
            // A failed probe must not force a teardown decision either way.
            return false;
        }
    }

    /** Sessions already waiting on `prompt.settled` for an idle reap. */
    private readonly pendingReaps = new Set<SessionId>();

    /** Reap `sessionId` once its current turn settles, if still unheld. */
    private reapWhenIdle(sessionId: SessionId): void {
        if (this.pendingReaps.has(sessionId)) return;
        const attached = this.attached.get(sessionId);
        if (!attached?.once) return;
        this.pendingReaps.add(sessionId);
        attached.once("prompt.settled", () => {
            this.pendingReaps.delete(sessionId);
            void this.reapIfIdle(sessionId).catch((err) =>
                log.warn(`idle reap failed for ${sessionId}: ${String(err)}`),
            );
        });
    }

    /** Tear down an unheld, idle session that carries an ephemeral MCP overlay. */
    private async reapIfIdle(sessionId: SessionId): Promise<void> {
        if (!this.ephemeralRegistries.has(sessionId)) return;
        await this.withSlot(sessionId, async () => {
            if (this.attachRefs.has(sessionId)) return;
            if (!this.attached.has(sessionId)) return;
            if (await this.isTurnRunning(sessionId)) {
                this.reapWhenIdle(sessionId);
                return;
            }
            await this.detachLocked(sessionId);
        });
    }

    /**
     * Drop one connection's reference without tearing the session down. Used
     * to roll back an attach whose caller went on to fail (a conflicting
     * ephemeral MCP request, or a read that threw after the mount): the
     * reference this call took must not outlive the failed request. Reports
     * whether the session is still mounted.
     */
    async releaseAttachRef(sessionId: SessionId, connectionId: string | undefined): Promise<void> {
        if (connectionId === undefined) return;
        await this.withSlot(sessionId, () => {
            const refs = this.attachRefs.get(sessionId);
            if (!refs) return Promise.resolve();
            refs.delete(connectionId);
            if (refs.size === 0) this.attachRefs.delete(sessionId);
            return Promise.resolve();
        });
    }

    /** `detach` body; the caller must hold the id's slot. */
    private async detachLocked(sessionId: SessionId): Promise<void> {
        const attached = this.attached.get(sessionId);
        this.attachRefs.delete(sessionId);
        if (!attached) return;
        const ephemeral = this.ephemeralRegistries.get(sessionId);
        this.ephemeralRegistries.delete(sessionId);
        this.ephemeralServers.delete(sessionId);
        // A failing harness dispose must not strand the MCP lease or leave the
        // entry attached — neither would ever be retried.
        try {
            await attached.dispose();
        } finally {
            // Close the session's own MCP transports only after the harness
            // that may still call them has been torn down.
            await ephemeral?.dispose();
            this.attached.delete(sessionId);
            this.emit("session.detached", { sessionId });
        }
    }

    /** True when the session's live overlay was built from exactly this server list. */
    ephemeralServersMatch(sessionId: SessionId, servers: readonly McpServerConfig[]): boolean {
        const mounted = this.ephemeralServers.get(sessionId);
        return mounted !== undefined && sameServerList(mounted, this.withDefaultMcpCwd(servers));
    }

    /**
     * Build and warm the session-scoped MCP overlay. Discovery runs before the
     * harness is constructed so always-loaded ephemeral tools join the initial
     * toolset instead of being pruned as missing.
     */
    private async createEphemeralRegistry(
        servers: readonly McpServerConfig[] | undefined,
    ): Promise<
        { registry: SessionMcpToolRegistry; servers: readonly McpServerConfig[] } | undefined
    > {
        if (!servers || servers.length === 0) return undefined;
        const normalized = this.withDefaultMcpCwd(servers);
        const registry = new SessionMcpToolRegistry(this.toolRegistry, normalized, { log });
        try {
            await registry.prepare();
        } catch (error) {
            await registry.dispose().catch(() => undefined);
            throw error;
        }
        return { registry, servers: normalized };
    }

    /** A workspace directory that no longer exists must not make every stdio
     *  child fail with ENOENT — default to the execution cwd, matching the
     *  workspace registry. */
    private withDefaultMcpCwd(servers: readonly McpServerConfig[]): McpServerConfig[] {
        const usableCwd = existsSync(this.env.cwd) ? this.env.cwd : undefined;
        return servers.map((server) =>
            server.cwd === undefined && usableCwd !== undefined
                ? { ...server, cwd: usableCwd }
                : server,
        );
    }

    private warnIgnoredEphemeral(sessionId: SessionId, opts: AttachOptions): void {
        if (!opts.ephemeralMcpServers || opts.ephemeralMcpServers.length === 0) return;
        // Re-attaching the same list is the bridge's idempotent "make sure my
        // servers are still mounted" path — not something to warn about.
        if (this.ephemeralServersMatch(sessionId, opts.ephemeralMcpServers)) return;
        log.warn(
            `session ${sessionId} is already attached; ephemeral MCP servers from this request are ignored`,
        );
    }

    /** Delete a session: detach first (if attached) to release the harness, then delete the underlying .jsonl. */
    async deleteSession(sessionId: SessionId): Promise<void> {
        // Detach and removal share one slot: releasing it between them lets an
        // attach queued behind the detach reopen the handle, and pi's `delete`
        // then throws "Session is open".
        await this.withSlot(sessionId, async () => {
            await this.detachLocked(sessionId);
            const meta = await this.openSession(sessionId);
            await this.repo.delete(meta, harnessContext);
            this.createdMetadata.delete(asSessionId(meta.id));
        });
        this.invalidateListCache();
        this.emit("session.deleted", { sessionId });
    }

    getAttached(sessionId: SessionId): AttachedSession | undefined {
        return this.attached.get(sessionId);
    }

    /** Attached main and child sessions retain the execution directory until detached. */
    get attachedCount(): number {
        return this.attached.size;
    }

    /**
     * Iterate currently-attached sessions and invalidate each compaction cache.
     * Called by the workspace → server chain after `settings.write` updates the
     * compaction field, so changes apply at ns scale without waiting for TTL.
     */
    invalidateAllCompactionCaches(): void {
        for (const session of this.attached.values()) {
            session.invalidateCompactionCache();
        }
    }

    /**
     * Swap in a freshly-loaded skill list. Called by WorkspaceRuntime on
     * skill hot reload. Already-built `skill` tools pick this up on their
     * next `execute()` — `createSkillTool` closes over `() => this.skills`,
     * not a snapshot array, so no already-attached session needs its tools
     * rebuilt for skill *invocation* to see the new list. New attaches also
     * receive an updated `resources` object, so their AgentHarness uses the
     * same fresh skill list as `workspace.resources`. (Skill *discovery*
     * — the `<available_skills>` system-prompt section — is a separate,
     * baked-at-attach string this method does not touch; see
     * WorkspaceRuntime.reloadSkillsNow.)
     */
    updateSkills(skills: readonly TacoSkill[]): void {
        this.skills = skills;
        this.resources = { ...this.resources, skills: [...skills] };
    }

    /** Let a non-harness child (claude-code) mark itself as a subagent for push routing. */
    noteSessionKind(sessionId: SessionId, kind: "main" | "subagent"): void {
        this._factsCache.set(sessionId, {
            ...(this._factsCache.get(sessionId) ?? {}),
            kind,
        });
    }

    /**
     * Synchronously classify a session for server.emitPush's frame stamping.
     * Attached sessions use their live harness kind; non-harness children use
     * the kind cached when their facts were written.
     */
    getSessionKind(sessionId: SessionId): "main" | "subagent" {
        const attached = this.attached.get(sessionId);
        if (attached) return attached.sessionKind;
        // A claude-code subagent never attaches — there is no pi harness — so
        // its kind only lives in the facts cache, populated when the spawner
        // writes facts or when a read path hydrates the session. Fall back to
        // it so frames pushed for that session still route as "subagent".
        const facts = this._factsCache.get(sessionId);
        if (facts?.kind === "subagent") return "subagent";
        return "main";
    }

    /** Return the live catalog model for an attached session, if any. */
    async getAttachedModel(sessionId: SessionId): Promise<Model<Api> | undefined> {
        const attached = this.attached.get(sessionId);
        if (!attached) return undefined;
        try {
            const identity = await attached.getModelIdentity();
            if (!identity) return undefined;
            return this.models.getModel(identity.provider, identity.modelId);
        } catch {
            return undefined;
        }
    }

    async dispose(): Promise<void> {
        await disposeInOrder([
            ...[...this.attached.keys()].map(
                (sessionId) => () => this.withSlot(sessionId, () => this.detachLocked(sessionId)),
            ),
            () => {
                this.createdMetadata.clear();
                this.removeAllListeners();
            },
        ]);
    }
}

/** Compare two ephemeral server lists regardless of object key insertion order. */
function sameServerList(a: readonly McpServerConfig[], b: readonly McpServerConfig[]): boolean {
    return stableJson(a) === stableJson(b);
}
