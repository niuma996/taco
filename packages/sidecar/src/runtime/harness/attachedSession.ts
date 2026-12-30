/**
 * AttachedSession — binds one session to AgentHarness: forwards event/error, wraps prompt/steer/abort/setModel, delegates compaction to CompactionController and usage to ContextInfoService.
 * Hook wiring in hookWiring.ts, hook/service assembly in sessionHookOptions.ts, tool bootstrap in sessionToolBootstrap.ts, event/bookkeeping in turnBookkeeping.ts, recovery in sessionRecovery.ts, tool convergence in toolsetRefresh.ts, header checks in requestHeaders.ts. dispose() aborts harness and releases listeners/subscriptions.
 */

import { EventEmitter } from "node:events";
import type {
    InstructionsConfig,
    AgentMessage as ProtocolAgentMessage,
    SessionCompactResult,
    SessionContextInfoResult,
    SessionId,
    SupportedLocale,
    WorkspaceId,
} from "@taco-ai/protocol";
import { asSessionId } from "@taco-ai/protocol";
import type { AgentToolPolicy } from "../../agents/filterTools.ts";
import { revokeArtifactExecution } from "../../artifacts/artifactOrigin.ts";
import { sessionArtifactStagingDir } from "../../artifacts/artifactStaging.ts";
import { CheckpointManager } from "../../checkpoints/manager.ts";
import type { CheckpointStore } from "../../checkpoints/store.ts";
import type { ResolvedCompaction } from "../../config/config.ts";
import type { WorkspaceConfigSources } from "../../config/workspaceConfigSources.ts";
import type { SessionExtensionSet } from "../../extensions/activation.ts";
import type {
    ContextHookBuckets,
    ToolCallHook,
    ToolResultHookBuckets,
} from "../../extensions/index.ts";
import { disposeInOrder } from "../../lib/async.ts";
import { contextFor, harnessContext } from "../../lib/harnessContext.ts";
import { createLogger } from "../../lib/logger.ts";
import { textBlocks } from "../../lib/textBlocks.ts";
import { createTopicUsageTracker } from "../../memory/dream/usageTracker.ts";
import type { MemoryExtractorImpl, MemoryStore } from "../../memory/index.ts";
import type { MemoryContextSource } from "../../memory/types.ts";
import type {
    MutationGateUnattendedMode,
    PlanWriteApprover,
} from "../../permissions/mutationGate.ts";
import type { PlanModeState } from "../../plan/planMode.ts";
import type { SkillReinjectorHandle } from "../../skills/skillReinjector.ts";
import type { TacoSkill } from "../../skills/tacoSkill.ts";
import type {
    AssociatedWorkspacesContextSnapshot,
    AvailableBotsSnapshot,
    ImChannelContext,
} from "../../tags/index.ts";
import type { SubagentBudgetState } from "../../tags/subagentBudget.ts";
import type { TaskStore } from "../../tasks/taskTypes.ts";
import type { TacoToolContext, TacoToolContextBase } from "../../tools/context.ts";
import type { TacoTool } from "../../tools/index.ts";
import {
    type AwaitCompactionSettledOptions,
    COMPACTION_END_EVENT,
    COMPACTION_START_EVENT,
    CompactionController,
    type CompactionLifecycleEvent,
} from "../compaction/compactionController.ts";
import { TACO_COMPACTION_PROMPTS } from "../compaction/compactionSummarizer.ts";
import { ContextInfoService } from "../compaction/contextInfoService.ts";
import { PinOnceConsumer } from "../compaction/pinOnceConsumer.ts";
import type { LiteScenario } from "../models/liteModel.ts";
import { withTacoUserAgent } from "../models/requestHeaders.ts";
import type { NodeExecutionEnv } from "../pi/node.ts";
import type {
    AgentHarnessResources,
    AgentHarnessStreamOptions,
    AgentLane,
    AgentMessage,
    Api,
    ImageContent,
    Model,
    Models,
    OpenOperation,
    PromptTemplate,
    Session,
    ThinkingLevel,
} from "../pi/types.ts";
import {
    AgentHarness,
    DEFAULT_TOOL_RESULT_CAP_SETTINGS,
    isOperationReplyEntry,
    NoActiveOperation,
    resolveOperationReplyEntry,
} from "../pi/values.ts";
import { findBranchEntries, MAIN_BRANCH } from "../session/sessionBranch.ts";
import { type RecoveryOutcome, resumeOpenOperations } from "../session/sessionRecovery.ts";
import type { TitleSummarizer } from "../session/titleSummarizer.ts";
import type { DeferredToolRegistry } from "./deferredToolRegistry.ts";
import { isBusyError, toHarnessError, toMaxTurnsError, toTerminalError } from "./harnessErrors.ts";
import { wireHarnessHooks } from "./hookWiring.ts";
import {
    type CancelQueuedKind,
    cancelLaneQueued,
    enqueueLaneMessage,
    type QueueKind,
    type SteerEnqueueResult,
} from "./laneQueue.ts";
import {
    acceptAndDrivePrompt,
    claimManagedOperation,
    executePromptOperation,
    type PromptExecutionOptions,
    type PromptOperation,
} from "./operationExecution.ts";
import { buildSessionHookOptions, createSessionAuxiliaryServices } from "./sessionHookOptions.ts";
import {
    assembleInitialTools,
    createPerTurnToolsetRefresher,
    ensureLiveLaneModel,
    reconcileInitialToolState,
} from "./sessionToolBootstrap.ts";
import type { SessionToolController } from "./sessionToolController.ts";
import type { SessionToolState } from "./sessionToolState.ts";
import { createToolResultSpiller } from "./toolResultSpill.ts";
import { wireTurnBookkeeping } from "./turnBookkeeping.ts";

const log = createLogger("attachedSession");

export interface AbortResult {
    clearedSteer: AgentMessage[];
    clearedFollowUp: AgentMessage[];
}

export interface AttachedSessionOptions {
    shouldAbortOperation?: (operationId: string) => Promise<boolean>;
    session: Session;
    models: Models;
    env: NodeExecutionEnv;
    /** Harness default model; create() throws when undefined (callers must set defaultModel before attach). */
    model?: Model<Api>;
    /** System prompt; WorkspaceRuntime always supplies one via buildSystemPrompt. */
    systemPrompt: string;
    tools: TacoTool[];
    resources: AgentHarnessResources<TacoSkill, PromptTemplate>;
    streamOptions: AgentHarnessStreamOptions;
    /**
     * Initial harness thinking level; defaults to `"off"`.
     * Change it after attach via `setThinkingLevel()`.
     */
    thinkingLevel?: ThinkingLevel;
    /**
     * Context hooks contributed by extensions (built-in templates
     * and external). Each is registered with harness.on("context", hook)
     * after the protocol-level hooks (dropPolicy / stripThinking) and
     * before the debug hook. See design §6.4.
     */
    extensionContextHooks?: ContextHookBuckets;
    /** Tool-call interceptors from extensions. Registered after context hooks. */
    extensionToolCallHooks?: ToolCallHook[];
    /** Tool-result interceptors, bucketed by source. Built-ins run first in
     *  the pipeline so external hooks can post-process (or further redact)
     *  the already-builtin-scrubbed output. See design §6.4. */
    extensionToolResultHooks?: ToolResultHookBuckets;
    extensionSession?: SessionExtensionSet;
    /**
     * UI locale fallback, usually from WorkspaceRuntime config. Read by the hook
     * when prompt/steer carries no explicit uiLocale. See replyLanguage.ts.
     */
    defaultUiLocale?: SupportedLocale;
    /**
     * Thunk over the loaded skill list — forwarded to the skill body
     * reinjector hook. See `HookWiringOptions.getSkills` for why this must
     * stay a thunk rather than a captured array.
     */
    getSkills?: () => readonly TacoSkill[];
    /**
     * Auto-compaction policy. After the harness settles (with nextTurnCount=0),
     * `maybeCompact()` derives reserveTokens from `model.contextWindow * threshold`,
     * calls `shouldCompact()`, and awaits `harness.compact()` on a hit.
     * Defaults to `{ enabled: true, threshold: 0.7 }`.
     */
    compaction?: ResolvedCompaction;
    /**
     * Lazy accessor for the current `InstructionsConfig` (CLAUDE.md /
     * AGENTS.md / DESIGN.md). Invoked on every LLM call by the instructions
     * context hook so a `settings.write` patch takes effect without
     * re-attaching the session. `undefined` means "use defaults".
     */
    getInstructionsConfig?: () => InstructionsConfig | undefined;
    configSources?: WorkspaceConfigSources;
    /**
     * Lazy accessor for the current IM channel identity (platform type +
     * configured instance id), supplied by the workspace. `undefined` for
     * non-IM workspaces. Passed through to wireHarnessHooks on every LLM call
     * so a settings.write reconfiguration is reflected on the next turn.
     */
    getImChannelContext?: () => ImChannelContext | undefined;
    getAvailableBots?: () => AvailableBotsSnapshot | undefined;
    /**
     * The workspace's associated directories, resolved on every LLM call so
     * a grant added or removed mid-session reaches the next turn.
     */
    getAssociatedRoots?: () => readonly string[];
    /** Mode-aware snapshot resolver for `<associated_workspaces>` tag rendering. */
    getAssociatedWorkspacesContext?: () => AssociatedWorkspacesContextSnapshot;
    /**
     * Asks the user to approve a plan-mode write outside the plan document.
     * Absent in contexts with no approval UI; the gate then keeps refusing.
     */
    requestPlanWriteApproval?: PlanWriteApprover;
    /** Resolve effective unattended governance mode for the current turn. */
    resolveUnattendedMode?: () => MutationGateUnattendedMode;
    /** User-level memory store — drives extraction + context injection. */
    memoryStore?: MemoryStore;
    /** Read-through store for inherited context; defaults to `memoryStore`. */
    memoryContextStore?: MemoryContextSource;
    /** True for IM workspaces; disables title summarization and channel-unsafe path hints. */
    isIm?: boolean;
    isBotScope?: boolean;
    /** True when `<instructions>` is already embedded in `systemPrompt` (e.g. prepareChildAttach). */
    instructionsInSystemPrompt?: boolean;
    /** True only for the singleton Master Bot (`id === MASTER_BOT_ID`). */
    isMasterBot?: boolean;
    /**
     * Resolves the optional lightweight model for one bounded auxiliary
     * scenario. Called on each request rather than captured, so a
     * `settings.write` change to `liteModel` reaches an already-attached
     * session without a re-attach. `undefined` means "use the session model".
     */
    getLiteModel?: (scenario: LiteScenario) => Model<Api> | undefined;
    /**
     * Write the one-shot LLM-summarized title (see sessionRegistry.ts). Absent
     * disables title summarization outright (e.g. test doubles that don't
     * exercise it) — distinct from a workspace that has it but where this
     * session's `sessionKind`/`isIm` still gates it off, below.
     */
    setSummaryTitle?: (sessionId: SessionId, name: string) => Promise<boolean>;
    /**
     * Per-session task/plan state (built and hydrated at attach time). Assigned
     * onto the instance inside create() before wireHarnessHooks, so hook thunks
     * can read it.
     */
    taskStore: TaskStore;
    planState: PlanModeState;
    tasksDir: string;
    /**
     * This session's committed attachment directory. An IM session's reads are
     * fenced to the workspace; this one extra root keeps the files the sender
     * attached to the conversation readable.
     */
    attachmentsDir: string;
    /**
     * Workspace-shared checkpoint store. When present, create() builds a
     * per-session CheckpointManager so pre-write snapshots are attributable to
     * the session that made the edits.
     */
    checkpointStore?: CheckpointStore;
    /**
     * Dynamic-tool candidate directory. When provided, the session wires a resident
     * AddTools tool and can load deferred candidates on demand.
     * Absent = no dynamic-tool capability.
     */
    toolRegistry?: DeferredToolRegistry;
    /**
     * Restrictions on the tools this session may load on demand.
     *
     * Set for a subagent session: the tools its profile declared, and the
     * main-session-only names the depth guard stripped. Undefined for a main
     * session, which may load anything the registry offers.
     */
    toolLoadPolicy?: AgentToolPolicy;
    /**
     * Thunk over this session's subagent run budget. Set only on a subagent
     * session; the budget reminder hook reads it on every context build.
     */
    getSubagentBudget?: () => SubagentBudgetState | undefined;
    /**
     * Re-assemble the workspace toolset for this session. Called at the start of
     * each turn so a permission change reaches an existing conversation on its
     * next message; the session compares it with what it last installed.
     *
     * Returns the system prompt alongside the tools because the two must move
     * together: offering a tool the prompt says you lack — or the reverse —
     * is worse than either being stale.
     */
    refreshToolset?: () =>
        | { tools: TacoTool[]; systemPrompt: string }
        | Promise<{ tools: TacoTool[]; systemPrompt: string }>;
    /**
     * The workspace-owned subset of `tools` — what `refreshToolset` replaces,
     * as opposed to the session-bound agent / skill tools. Defaults to `tools`.
     */
    workspaceTools?: readonly TacoTool[];
    /**
     * Per-turn tool context provider. The harness invokes it once per
     * turn snapshot and threads the result into every tool's `execute`.
     * Workspace-supplied; lazy so future hot-reload flows (imRouting /
     * dispatchRpc swaps) take effect on the next turn without reattaching.
     *
     * Returns the workspace-level part; the session identity is added here.
     */
    getToolContext: () => TacoToolContextBase;
    /** Workspace cwd the tool context should be anchored to. */
    sessionCwd: WorkspaceId;
    /**
     * Subagent vs main-session classification, read from session facts by
     * `attachChild` and stamped onto every push frame by server.emitPush.
     * Carried on the AttachedSession rather than a parallel SessionRegistry
     * map so the runtime cache has a single writer.
     */
    sessionKind: "main" | "subagent";
}

export class AttachedSession extends EventEmitter {
    readonly session: Session;
    /**
     * open[] — operations left in flight by prior process surfaced by AgentHarness.create (empty on fresh/settled session).
     * Snapshot of what attach FOUND, not still pending (resumeOpenOperations drives immediately; outcomes in recoveryOutcomes). Logging/post-mortem only (nothing on wire/UI reads it).
     */
    resumableOperations: ReadonlyArray<OpenOperation>;
    /**
     * How each interrupted operation ended once recovery ran.
     *
     * Empty until recovery finishes (and forever, when there was nothing to
     * recover). This is the field worth looking at after a crash: it separates
     * "recovered cleanly" from "could not be recovered", which is the difference
     * between a session that works and one the user has to abort by hand.
     */
    recoveryOutcomes: ReadonlyArray<RecoveryOutcome> = [];
    readonly sessionKind: "main" | "subagent";
    /**
     * Session-wide configuration and the hook/event registries.
     *
     * pi 0.85 splits the old AgentHarness in two: the harness owns tools,
     * resources, stream options and the hook/event buses; a lane owns the
     * conversation (prompt / steer / abort / compact / model / thinking).
     * Both are needed, so both are held.
     */
    private readonly harness: AgentHarness<TacoToolContext>;
    /** The conversation lane. One per session — the harness's default "main". */
    private readonly lane: AgentLane;
    private uiLocale: SupportedLocale | undefined;
    private readonly defaultUiLocale: SupportedLocale | undefined;
    /**
     * Cached thinking level. Mirrors the lane's configuration so the
     * strip-thinking context hook can read it synchronously — pi 0.85's lane
     * getter is async. Only `setThinkingLevel` mutates it.
     */
    private thinkingLevel: ThinkingLevel;
    private unsubscribe?: () => Promise<void>;
    private extensionSession?: SessionExtensionSet;
    /**
     * In-flight recovery of operations interrupted by a previous process.
     *
     * `create()` does not await it — a resumed run takes as long as a normal
     * turn and attach must stay fast — but the lane holds the recovered
     * operation until it settles, so anything that starts a run has to wait for
     * this first or it gets `LaneBusy`. Cleared once recovery finishes.
     */
    private recovery: Promise<void> | undefined;
    /** Per-session handle to push state into the skill reinjector; undefined if no skills. */
    skillReinjector: SkillReinjectorHandle | undefined;
    /** Fire-and-forget memory extractor (undefined when no memory store). */
    private memoryExtractor: MemoryExtractorImpl | undefined;
    /** Fire-and-forget one-shot title summarizer (undefined for subagent/IM sessions). */
    private titleSummarizer: TitleSummarizer | undefined;
    private readonly compactionController: CompactionController;
    private readonly contextInfo: ContextInfoService;
    /** Turn-scoped snapshot policy; undefined when checkpoints are disabled. */
    checkpoints: CheckpointManager | undefined;
    /** Per-session task/plan state (hydrated at attach); read by hooks and pushes. */
    taskStore!: TaskStore;
    planState!: PlanModeState;
    tasksDir!: string;
    /** Converges the toolset + system prompt at the start of a turn; no-op when
     *  the workspace supplied no refresher (subagents, tests). */
    private applyToolsetRefresh?: () => Promise<void>;
    private agentToolState?: SessionToolState;
    /** Dynamic-tool controller; undefined when no toolRegistry is configured. */
    readonly toolController: SessionToolController | undefined;
    /**
     * Live budget thunk. A resumed run re-attaches to this same handle, so the
     * hook must read the *current* thunk rather than the one captured at
     * create time — otherwise every `chatToAgent` would report the previous
     * run's frozen counters.
     */
    private subagentBudgetThunk?: () => SubagentBudgetState | undefined;
    /**
     * Lazy accessor for the current `InstructionsConfig`. Stored on the
     * session so the instructions context hook can read the latest config
     * (post-`settings.write`) on every LLM call. Underscore suffix avoids
     * the public method name `getInstructionsConfig` below.
     */
    private readonly getInstructionsConfig_: () => InstructionsConfig | undefined;

    private constructor(
        session: Session,
        harness: AgentHarness<TacoToolContext>,
        lane: AgentLane,
        thinkingLevel: ThinkingLevel,
        defaultUiLocale: SupportedLocale | undefined,
        compactionController: CompactionController,
        contextInfo: ContextInfoService,
        toolController: SessionToolController | undefined,
        getInstructionsConfig: () => InstructionsConfig | undefined,
        resumableOperations: ReadonlyArray<OpenOperation>,
        sessionKind: "main" | "subagent",
        private readonly artifactWorkspace?: WorkspaceId,
    ) {
        super();
        this.session = session;
        this.harness = harness;
        this.lane = lane;
        this.thinkingLevel = thinkingLevel;
        this.defaultUiLocale = defaultUiLocale;
        this.compactionController = compactionController;
        this.contextInfo = contextInfo;
        this.toolController = toolController;
        this.getInstructionsConfig_ = getInstructionsConfig;
        this.resumableOperations = resumableOperations;
        this.sessionKind = sessionKind;
    }

    /** Delegates to compactionController.effectiveCompaction() — the pin-aware hook in hookWiring uses the same threshold. */
    effectiveCompaction() {
        return this.compactionController.effectiveCompaction();
    }

    /**
     * Read the current `InstructionsConfig` — invoked by the instructions
     * context hook on every LLM call. Returns `undefined` (= use defaults)
     * when no accessor was supplied at construction.
     */
    getInstructionsConfig(): InstructionsConfig | undefined {
        return this.getInstructionsConfig_();
    }

    /**
     * Explicitly invalidate compactionController's TTL cache. The `settings.write`
     * handler calls this per session (via workspace → sessionRegistry) after
     * writing compaction fields, so the next `effectiveCompaction()` reads disk.
     */
    invalidateCompactionCache(): void {
        this.compactionController.invalidate();
    }

    /**
     * Replace the budget thunk a resumed run shares with this handle.
     *
     * `attachChild` returns the already-mounted session, so a resume never
     * re-runs `wireHarnessHooks`; without this, the hook would keep reading
     * the budget object from the previous run and the counter would stop.
     */
    setSubagentBudget(thunk: () => SubagentBudgetState | undefined): void {
        this.subagentBudgetThunk = thunk;
    }

    /** Read the current run's budget; used by the hook and reachable for tests. */
    getSubagentBudget(): SubagentBudgetState | undefined {
        return this.subagentBudgetThunk?.();
    }

    /**
     * Apply a tightened load policy to a mounted subagent session.
     *
     * A resume that finds the session still attached never re-runs
     * `AttachedSession.create`, so a profile edited between runs would
     * otherwise keep its old, looser load surface.
     */
    async syncAgentCommunicationTools(tools: readonly TacoTool[]): Promise<void> {
        const names = new Set(["chatToAgent", "listAgentSessions"]);
        const next = tools.filter((tool) => names.has(tool.name));
        await this.agentToolState?.update((current) => ({
            tools: [...current.tools.filter((tool) => !names.has(tool.name)), ...next],
            activeNames: [
                ...current.activeNames.filter((name) => !names.has(name)),
                ...next.map((tool) => tool.name),
            ],
        }));
    }

    setToolLoadPolicy(policy: AgentToolPolicy): Promise<boolean> {
        if (!this.toolController) return Promise.resolve(false);
        return this.toolController.setLoadPolicy(policy);
    }

    /**
     * setSystemPrompt — updates system prompt used to assemble turns (needed when resuming already-mounted session where AttachedSession.create didn't rerun after profile edit).
     * Comparison-guarded: prompt is model KV-cache prefix, unchanged profile must not miss cache.
     */
    async setSystemPrompt(prompt: string): Promise<void> {
        const current = await this.harness.getSystemPrompt(harnessContext);
        if (current === prompt) return;
        await this.harness.setSystemPrompt(prompt, harnessContext);
    }

    static async create(args: AttachedSessionOptions): Promise<AttachedSession> {
        if (!args.model) {
            throw new Error(
                "no model available for harness — please configure defaultModel or pass models",
            );
        }

        // 1. Dynamic-tool assembly (before harness to avoid construction cycle).
        const { initialTools, toolController, restored } = await assembleInitialTools({
            session: args.session,
            tools: args.tools,
            toolRegistry: args.toolRegistry,
            toolLoadPolicy: args.toolLoadPolicy,
            getToolContext: args.getToolContext,
        });

        // Deferred reference for callbacks created before `attached` exists.
        const attachedCell: { current: AttachedSession | undefined } = { current: undefined };

        // 2. Construct AgentHarness and open/adopt the main lane.
        const { harness, open } = await AgentHarness.create<TacoToolContext>(
            {
                session: args.session,
                models: args.models,
                model: args.model,
                thinkingLevel: args.thinkingLevel ?? "off",
                systemPrompt: args.systemPrompt,
                tools: initialTools,
                resources: args.resources,
                compactionPrompts: TACO_COMPACTION_PROMPTS,
                compactionReasoningMode: "auto",
                toolResultCap: {
                    ...DEFAULT_TOOL_RESULT_CAP_SETTINGS,
                    onTruncate: createToolResultSpiller(args.attachmentsDir),
                },
                streamOptions: await withTacoUserAgent(
                    args.streamOptions,
                    args.models,
                    args.model.provider,
                ),
                toolContext: async () => {
                    const base = await args.getToolContext();
                    const uiLocale = attachedCell.current?.getUiLocale() ?? args.defaultUiLocale;
                    return {
                        ...base,
                        sessionId: asSessionId(args.session.metadata.id),
                        sessionKind: args.sessionKind,
                        isIm: args.isIm ?? false,
                        ...(uiLocale !== undefined ? { uiLocale } : {}),
                    };
                },
            },
            harnessContext,
        );

        if (open.length > 0) {
            log.warn("session has interrupted operations from a previous run", {
                sessionId: args.session.metadata.id,
                count: open.length,
                operations: open,
            });
        }

        const lane = await harness.lane(MAIN_BRANCH, { createAt: null }, harnessContext);
        await ensureLiveLaneModel({
            lane,
            sessionId: args.session.metadata.id,
            models: args.models,
            seedModel: args.model,
        });
        // Restored/forked lanes keep their persisted thinkingLevel, ignoring
        // the attach seed; sync the cached field from the live lane.
        const resolvedThinkingLevel = await lane.getThinkingLevel(harnessContext);

        // 3. Reconcile persisted active tool allowlist and bind tool controller.
        const toolState = await reconcileInitialToolState({
            session: args.session,
            harness,
            lane,
            tools: args.tools,
            restored,
            toolController,
            toolRegistry: args.toolRegistry,
            toolLoadPolicy: args.toolLoadPolicy,
            getToolContext: args.getToolContext,
        });

        // 4. Context info, compaction controller, and AttachedSession handle.
        const branchEntries = await findBranchEntries(args.session);
        const pinOnceConsumer = new PinOnceConsumer(branchEntries);
        const contextInfo = new ContextInfoService({ session: args.session, lane });
        const compactionController = new CompactionController({
            harness,
            lane,
            compaction: args.compaction,
            getContextUsage: () => contextInfo.getContextUsage(),
            pinOnceConsumer,
            getSessionEntries: () => findBranchEntries(args.session),
            onLifecycle: (signal) => {
                const event: CompactionLifecycleEvent =
                    signal.phase === "start"
                        ? { type: COMPACTION_START_EVENT, tokensBefore: signal.tokensBefore }
                        : {
                              type: COMPACTION_END_EVENT,
                              reason: signal.reason,
                              committed: signal.committed,
                              ...(signal.silent ? { silent: true } : {}),
                          };
                attachedCell.current?.emit("event", event);
            },
        });

        const artifactWorkspace = args.isIm ? args.getToolContext().workspace : undefined;
        const artifactStagingDir =
            args.sessionKind === "main" &&
            !args.isIm &&
            args.tools.some((t) => t.name === "publishArtifact")
                ? sessionArtifactStagingDir(
                      args.getToolContext().workspace,
                      args.session.metadata.id,
                  )
                : undefined;

        const attached = new AttachedSession(
            args.session,
            harness,
            lane,
            resolvedThinkingLevel,
            args.defaultUiLocale,
            compactionController,
            contextInfo,
            toolController,
            args.getInstructionsConfig ?? (() => undefined),
            open,
            args.sessionKind,
            artifactWorkspace,
        );
        attachedCell.current = attached;
        attached.agentToolState = toolState;
        attached.extensionSession = args.extensionSession;
        attached.subagentBudgetThunk = args.getSubagentBudget;
        attached.applyToolsetRefresh = createPerTurnToolsetRefresher({
            session: args.session,
            tools: args.tools,
            workspaceTools: args.workspaceTools,
            systemPrompt: args.systemPrompt,
            toolState,
            toolController,
            toolRegistry: args.toolRegistry,
            getToolContext: args.getToolContext,
            refreshToolset: args.refreshToolset,
        });

        // Per-session task/plan/checkpoint state must be assigned before wireHarnessHooks.
        attached.taskStore = args.taskStore;
        attached.planState = args.planState;
        attached.tasksDir = args.tasksDir;
        attached.checkpoints = args.checkpointStore
            ? new CheckpointManager({
                  store: args.checkpointStore,
                  sessionId: args.session.metadata.id,
              })
            : undefined;

        // 5. Wire harness hooks, auxiliary services, and turn bookkeeping.
        const { unsubscribe: unwireHooks, skillReinjector } = await wireHarnessHooks(
            harness,
            lane,
            buildSessionHookOptions({
                cwd: args.env.cwd,
                session: args.session,
                lane,
                models: args.models,
                sessionKind: args.sessionKind,
                isIm: args.isIm,
                isBotScope: args.isBotScope,
                isMasterBot: args.isMasterBot,
                instructionsInSystemPrompt: args.instructionsInSystemPrompt,
                configSources: args.configSources,
                attachmentsDir: args.attachmentsDir,
                artifactWorkspace,
                artifactStagingDir,
                toolState,
                toolRegistry: args.toolRegistry,
                extensionContextHooks: args.extensionContextHooks,
                extensionToolCallHooks: args.extensionToolCallHooks,
                extensionToolResultHooks: args.extensionToolResultHooks,
                getSkills: args.getSkills,
                memoryStore: args.memoryStore,
                memoryContextStore: args.memoryContextStore,
                getImChannelContext: args.getImChannelContext,
                getAvailableBots: args.getAvailableBots,
                getAssociatedRoots: args.getAssociatedRoots,
                getAssociatedWorkspacesContext: args.getAssociatedWorkspacesContext,
                hasSubagentBudget: args.getSubagentBudget !== undefined,
                requestPlanWriteApproval: args.requestPlanWriteApproval,
                resolveUnattendedMode: args.resolveUnattendedMode,
                pinOnceConsumer,
                accessors: {
                    getThinkingLevel: () => attached.getThinkingLevel(),
                    getExplicitUiLocale: () => attached.uiLocale,
                    getInstructionsConfig: () => attached.getInstructionsConfig(),
                    getSubagentBudget: () => attached.subagentBudgetThunk?.(),
                    getTaskStore: () => attached.taskStore,
                    getPlanState: () => attached.planState,
                    getCheckpoints: () => attached.checkpoints,
                },
            }),
        );
        attached.skillReinjector = skillReinjector;

        const aux = createSessionAuxiliaryServices({
            session: args.session,
            models: args.models,
            model: args.model,
            sessionKind: args.sessionKind,
            isIm: args.isIm,
            memoryStore: args.memoryStore,
            setSummaryTitle: args.setSummaryTitle,
            getLiteModel: args.getLiteModel,
        });
        attached.memoryExtractor = aux.memoryExtractor;
        attached.titleSummarizer = aux.titleSummarizer;

        const topicDir =
            args.memoryStore?.enabled && !args.isIm ? args.memoryStore.topicDir : undefined;
        const disposers = wireTurnBookkeeping({
            harness,
            session: args.session,
            emitEvent: (event) => attached.emit("event", event),
            getCheckpoints: () => attached.checkpoints,
            getExtractor: () => attached.memoryExtractor,
            getTitleSummarizer: () => attached.titleSummarizer,
            onRunEnd: (status) => args.extensionSession?.notifyRunEnd(status),
            usageTracker: topicDir
                ? createTopicUsageTracker({ topicDir, cwd: args.env.cwd })
                : undefined,
        });

        // 6. Sync compaction settings, subscribe lifecycle, and kick off crash recovery last.
        await compactionController.syncSettings();
        disposers.push(...compactionController.subscribe());
        attached.unsubscribe = () => disposeInOrder([...disposers, unwireHooks]);

        if (open.length > 0) {
            attached.recovery = resumeOpenOperations({
                lane,
                sessionId: asSessionId(args.session.metadata.id),
                open,
                shouldAbort: args.shouldAbortOperation,
            })
                .then((outcomes) => {
                    attached.recoveryOutcomes = outcomes;
                })
                .finally(() => {
                    attached.recovery = undefined;
                });
        }

        return attached;
    }

    /**
     * Block until crash recovery has released the lane. No-op in the normal
     * case — `recovery` is only set when `create()` found an open operation.
     *
     * Never rejects: `sessionRecovery.resumeOpenOperations` already contains its own
     * failures, and a caller waiting on recovery should proceed to its own
     * `prompt()` (and get that call's real error) rather than inherit a recovery
     * failure.
     */
    private async awaitRecovery(): Promise<void> {
        await this.recovery?.catch(() => undefined);
    }

    /**
     * Send a prompt and read its reply from the branch tip identified by pi's
     * operation result. A terminating toolResult (askUser / planExit) is a valid
     * reply: the protocol accepts AgentMessage and the desktop handles it.
     * Non-assistant tips without `terminate: true` remain invariant violations.
     */
    async prompt(
        text: string,
        images?: ImageContent[],
        uiLocale?: SupportedLocale,
        signal?: AbortSignal,
        operation?: PromptOperation,
        options?: PromptExecutionOptions,
    ): Promise<ProtocolAgentMessage> {
        let admitted = true;
        try {
            return await this.executePrompt(text, images, uiLocale, signal, operation, options);
        } catch (error) {
            admitted = !isBusyError(error);
            throw error;
        } finally {
            if (admitted) this.emit("prompt.settled");
        }
    }

    private async executePrompt(
        text: string,
        images?: ImageContent[],
        uiLocale?: SupportedLocale,
        signal?: AbortSignal,
        operation?: PromptOperation,
        options?: PromptExecutionOptions,
    ): Promise<ProtocolAgentMessage> {
        if (uiLocale !== undefined) {
            this.uiLocale = uiLocale;
        }
        // A recovered operation occupies the lane until it settles, so prompting
        // during recovery would fail with LaneBusy — a spurious "session is
        // busy" on the first message after a crash. Wait it out instead.
        await this.awaitRecovery();
        // Converge before the run reads the toolset: a permission granted or
        // revoked since the last message takes effect on this turn.
        await this.applyToolsetRefresh?.();
        // A child may have been stopped while recovery or tool preparation
        // held it here, before the lane had an operation for abort() to stop.
        signal?.throwIfAborted();
        const managed = claimManagedOperation(this.session.metadata.id);
        const identity = operation ?? managed;
        const context = signal ? contextFor(signal) : harnessContext;
        const useDirectAccept =
            !identity &&
            (options?.maxTurns !== undefined || Boolean(options?.abortOnSignal && signal));
        const result = identity
            ? {
                  ok: true as const,
                  value: await executePromptOperation(
                      this.lane,
                      identity,
                      text,
                      images,
                      context,
                      managed,
                      options,
                  ),
              }
            : useDirectAccept
              ? await acceptAndDrivePrompt(this.lane, text, images, context, options)
              : await this.lane.prompt(text, images, context);
        if (!result.ok) throw toHarnessError("session.prompt", result.error);

        if (result.value.status === "suspended") {
            // The run yielded without producing a terminal message (a deferred
            // provider call, or an abort landing between turns). There is no
            // reply to hand back.
            throw new Error(
                `session.prompt suspended without a reply (operationId=${result.value.operationId})`,
            );
        }

        // A run that reaches a terminal state resolves `ok: true` — reaching one
        // is not a call failure — so `status` has to be checked separately.
        // `record.error` is the only place the reason lives; without this the
        // failure surfaces as the "no reply" error below, which reports the
        // symptom and discards the cause (e.g. model_unavailable).
        if (result.value.status !== "completed") {
            throw toTerminalError("session.prompt", result.value);
        }

        // Check maxTurnsReached before resolving the reply entry: a capped run
        // can stop right after a tool batch whose branch tip is a toolResult.
        if (result.value.maxTurnsReached === true) {
            throw toMaxTurnsError("session.prompt", result.value.operationId);
        }

        const entry = await resolveOperationReplyEntry(this.session, result.value, harnessContext);
        if (!isOperationReplyEntry(entry)) {
            const reply = entry?.type === "message" ? entry.message : undefined;
            const detail =
                reply !== undefined
                    ? `role=${String((reply as { role?: unknown }).role)}`
                    : entry !== undefined
                      ? `type=${entry.type}`
                      : "role=undefined";
            throw new Error(`session.prompt expected an assistant reply, got ${detail}`);
        }
        // pi's message types carry provider-specific extras (`api`, `deferred`,
        // …) that the protocol models loosely, so a single assertion still
        // bridges the two. It is a plain cast, not a double one: the protocol's
        // `stopReason` now covers pi's whole `StopReason` union, so the two
        // shapes no longer structurally disagree.
        return entry.message as ProtocolAgentMessage;
    }

    /**
     * Enqueue a message onto one of the lane's steering queues: `steer` is
     * consumed at the next tool-batch checkpoint (interrupt and redirect),
     * `followUp` only once the run would otherwise finish (queue behind it).
     */
    async enqueue(
        kind: QueueKind,
        text: string,
        images?: ImageContent[],
        uiLocale?: SupportedLocale,
    ): Promise<SteerEnqueueResult> {
        if (uiLocale !== undefined) {
            this.uiLocale = uiLocale;
        }
        return await enqueueLaneMessage(this.lane, kind, text, images, () =>
            this.revokeArtifactExport(),
        );
    }

    /** A queued user message refreshes Git/policy capabilities before its next model request. */
    async prepareQueuedMessage(): Promise<void> {
        await this.awaitRecovery();
        await this.applyToolsetRefresh?.();
    }

    /** Remove one not-yet-consumed queue entry. "already_consumed" / "not_found" are normal outcomes. */
    async cancelQueued(entryId: string): Promise<CancelQueuedKind> {
        return await cancelLaneQueued(this.lane, entryId);
    }

    /** Effective UI locale — read by the reply_language hook on every context build. */
    getUiLocale(): SupportedLocale | undefined {
        return this.uiLocale ?? this.defaultUiLocale;
    }

    /**
     * Whether the session's current model accepts image input. Read off the
     * lane on every call, not cached: a model switch changes the answer, and
     * attachments are composed per message.
     */
    async modelSeesImages(): Promise<boolean> {
        const model = await this.lane.getModel(harnessContext);
        return model?.input.includes("image") ?? false;
    }

    /** Current model identity (async — owned by the lane). */
    async getModelIdentity(): Promise<
        { readonly provider: string; readonly modelId: string } | undefined
    > {
        const model = await this.lane.getModel(harnessContext);
        return model ? { provider: model.provider, modelId: model.id } : undefined;
    }

    /** Switch model (persisted to the session). */
    async setModel(model: Model<Api>): Promise<void> {
        // pi 0.85 takes a ModelIdentity (provider + id) rather than the full
        // model record, and resolves it against the harness's Models registry.
        await this.lane.setModel({ provider: model.provider, modelId: model.id }, harnessContext);
        // The background calls run on the session's model too: left on the
        // attach-time one, they would keep calling a model the user moved off,
        // possibly one whose provider has no key any more.
        this.memoryExtractor?.setModel(model);
        this.titleSummarizer?.setModel(model);
        // The trigger and retention are both fractions of the model window, so
        // a model switch must re-derive them or the session keeps compacting
        // against the previous model's window.
        await this.compactionController.syncSettings();
    }

    /**
     * Switch thinking level at runtime. Emits a `config_update` event, which
     * flows back to clients via session.event.
     */
    async setThinkingLevel(level: ThinkingLevel): Promise<void> {
        await this.lane.setThinkingLevel(level, harnessContext);
        this.thinkingLevel = level;
    }

    /**
     * Current thinking level.
     *
     * Served from a cached copy rather than the lane: pi 0.85 made the lane
     * getter async, but the strip-thinking context hook runs synchronously on
     * every LLM call. The cache is seeded at attach and updated by
     * `setThinkingLevel`, which is the only way it changes.
     */
    getThinkingLevel(): ThinkingLevel {
        return this.thinkingLevel;
    }

    /** Preserve the source session's model when a worktree handoff creates its successor. */
    async getModel() {
        return await this.lane.getModel(harnessContext);
    }

    /** Source recovery snapshot; the caller owns and must unsubscribe the watch. */
    async watchSnapshot() {
        return this.lane.watch(harnessContext);
    }

    /** Current lane execution state, read from pi's live operation record. */
    async getExecutionState(): Promise<"idle" | "running"> {
        const info = await this.lane.inspectExecution(harnessContext);
        return info.current?.kind === "run" ? "running" : "idle";
    }

    /**
     * Abort the current turn.
     *
     * "Nothing is running" is a normal outcome, not a failure: callers abort
     * defensively (session.abort RPC, subagent teardown, dispose) without
     * knowing whether a turn is in flight. pi 0.85 reports it as a
     * `NoActiveOperation` result, so it maps to "nothing cleared" rather than
     * a throw.
     */
    getOperationResult(operationId: string) {
        return this.lane.getResult(operationId, harnessContext);
    }

    async getOperationText(operationId: string): Promise<string> {
        const outcome = await this.getOperationResult(operationId);
        const entry = outcome
            ? await resolveOperationReplyEntry(this.session, outcome, harnessContext)
            : undefined;
        return entry?.type === "message" && entry.message.role === "assistant"
            ? textBlocks(entry.message.content).join("\n")
            : "";
    }

    async requestOperationAbort(
        operationId: string,
    ): Promise<{ outcome: "accepted" | "mismatch"; newlyRequested: boolean }> {
        const result = await this.lane.requestAbort(operationId, harnessContext);
        if (!result.ok) {
            if (result.error._tag === "OperationMismatch")
                return { outcome: "mismatch", newlyRequested: false };
            throw toHarnessError("session.requestAbort", result.error);
        }
        return { outcome: "accepted", newlyRequested: result.value.newlyRequested };
    }

    async interruptAndSendQueued(entryIds: readonly string[]): Promise<boolean> {
        const promoted = await this.lane.interruptAndPromoteSteer(entryIds, harnessContext);
        if (!promoted.ok) {
            throw toHarnessError("session.interruptAndSendQueued", promoted.error);
        }
        if (!promoted.value.promoted) return false;
        this.compactionController.cancelAutoCompaction();

        const operationId = promoted.value.admission.operationId;
        void this.lane
            .drive({ operationId, waitForRetry: true }, harnessContext)
            .then((result) => {
                if (!result.ok) {
                    if (result.error._tag !== "OperationMismatch")
                        throw toHarnessError("session.interruptAndSendQueued", result.error);
                } else if (
                    result.value.kind === "settled" &&
                    (result.value.outcome.status === "failed" ||
                        result.value.outcome.status === "declined")
                ) {
                    throw toTerminalError("session.interruptAndSendQueued", result.value.outcome);
                }
            })
            .catch((error: unknown) => {
                log.error("queued steer run failed:", error);
                if (this.listenerCount("error") > 0) this.emit("error", error);
            })
            .finally(() => this.emit("prompt.settled"));
        return true;
    }

    private revokeArtifactExport(): void {
        if (this.artifactWorkspace)
            revokeArtifactExecution(this.artifactWorkspace, this.session.metadata.id);
    }

    async abort(): Promise<AbortResult> {
        this.revokeArtifactExport();
        // Cancel checks already queued by earlier run_ends; lane.abort() owns an
        // admitted run or compaction. The aborted run's own run_end still
        // schedules a fresh check, so an over-threshold session compacts anyway.
        this.compactionController.cancelAutoCompaction();
        const result = await this.lane.abort(harnessContext);
        if (!result.ok) {
            if (NoActiveOperation.is(result.error)) {
                return { clearedSteer: [], clearedFollowUp: [] };
            }
            throw toHarnessError("session.abort", result.error);
        }
        return {
            clearedSteer: result.value.steer,
            clearedFollowUp: result.value.followUp,
        };
    }

    // ─────────── compaction / context queries (delegated) ───────────

    /** Manually trigger compaction. Delegates to CompactionController. */
    async compact(
        customInstructions?: string,
        signal?: AbortSignal,
    ): Promise<SessionCompactResult> {
        return await this.compactionController.compact(customInstructions, signal);
    }

    /** Wait for any active compaction to settle before submitting a new turn. */
    async awaitCompactionSettled(opts?: AwaitCompactionSettledOptions): Promise<boolean> {
        return await this.compactionController.awaitCompactionSettled(opts);
    }

    /** Fetch current session context info. Delegates to ContextInfoService. */
    async getContextInfo(): Promise<SessionContextInfoResult> {
        // The service owns context accounting; the thinking level lives on the
        // attached session, so it is merged here rather than threaded through.
        return {
            ...(await this.contextInfo.getContextInfo()),
            thinkingLevel: this.getThinkingLevel(),
        };
    }

    async dispose(): Promise<void> {
        this.revokeArtifactExport();
        try {
            // Returns Result.err(NoActiveOperation) when already idle, which is
            // the common case on a clean detach — not worth branching on.
            await this.lane.abort(harnessContext);
        } catch (error) {
            log.debug(
                "abort during dispose failed:",
                error instanceof Error ? error.message : String(error),
            );
        }
        const unsubscribe = this.unsubscribe;
        this.unsubscribe = undefined;
        try {
            await unsubscribe?.();
        } catch (error) {
            log.debug(
                "unsubscribe during dispose failed:",
                error instanceof Error ? error.message : String(error),
            );
        }
        try {
            await this.extensionSession?.dispose();
        } catch (error) {
            log.debug(
                "extension session dispose failed:",
                error instanceof Error ? error.message : String(error),
            );
        }
        try {
            // Releases the hook/event registries and seals the lane so late
            // callbacks reject instead of touching a torn-down session.
            await this.harness.close(harnessContext);
        } catch (error) {
            log.debug(
                "harness close during dispose failed:",
                error instanceof Error ? error.message : String(error),
            );
        }
        this.removeAllListeners();
    }
}
