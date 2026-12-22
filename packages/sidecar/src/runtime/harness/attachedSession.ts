import type { MemoryContextSource } from "../../memory/types.ts";
/**
 * AttachedSession — binds one session to an AgentHarness.
 * Forwards harness events/errors as "event"/"error", wraps prompt / steer /
 * abort / setModel, delegates compaction to CompactionController and context
 * usage to ContextInfoService. Hook wiring lives in `./hookWiring.ts`,
 * harness-event wiring + per-turn bookkeeping in `./turnBookkeeping.ts`,
 * crash recovery in `../session/sessionRecovery.ts`, toolset convergence in
 * `./toolsetRefresh.ts`; reply validation / request tagging live in
 * `./promptReply.ts` and `../models/requestHeaders.ts`.
 * dispose() aborts the harness and releases all listeners/subscriptions.
 */

import { EventEmitter } from "node:events";
import { join } from "node:path";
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
import { activeArtifactOutput, revokeArtifactExecution } from "../../artifacts/artifactOrigin.ts";
import { sessionArtifactStagingDir } from "../../artifacts/artifactStaging.ts";
import { isImBridgeSessionId } from "../../bots/botPaths.ts";
import { currentBotTurnGovernance } from "../../bots/botTurnContext.ts";
import { resolveMasterTacoHomeAccess } from "../../bots/masterAccessPolicy.ts";
import { CheckpointManager } from "../../checkpoints/manager.ts";
import type { CheckpointStore } from "../../checkpoints/store.ts";
import type { ResolvedCompaction } from "../../config/config.ts";
import { tacoHome } from "../../config/tacoHome.ts";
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
import { MemoryExtractorImpl, type MemoryStore } from "../../memory/index.ts";
import type {
    MutationGateUnattendedMode,
    PlanWriteApprover,
} from "../../permissions/mutationGate.ts";
import type { PlanModeState } from "../../plan/planMode.ts";
import type { SkillReinjectorHandle } from "../../skills/skillReinjector.ts";
import type { TacoSkill } from "../../skills/tacoSkill.ts";
import { currentBotGroupTurnContext } from "../../tags/botGroupContext.ts";
import type { AssociatedWorkspacesContextSnapshot, ImChannelContext } from "../../tags/index.ts";
import type { SubagentBudgetState } from "../../tags/subagentBudget.ts";
import type { TaskStore } from "../../tasks/taskTypes.ts";
import { createAddToolsTool } from "../../tools/addTools.ts";
import type { TacoToolContext, TacoToolContextBase } from "../../tools/context.ts";
import { isFsToolDenied } from "../../tools/fileAccess.ts";
import type { TacoTool } from "../../tools/index.ts";
import {
    COMPACTION_END_EVENT,
    COMPACTION_START_EVENT,
    CompactionController,
    type CompactionLifecycleEvent,
} from "../compaction/compactionController.ts";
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
import { AgentHarness, laneConfig, NoActiveOperation, value } from "../pi/values.ts";
import { findBranchEntries, MAIN_BRANCH } from "../session/sessionBranch.ts";
import { type RecoveryOutcome, resumeOpenOperations } from "../session/sessionRecovery.ts";
import { TitleSummarizer } from "../session/titleSummarizer.ts";
import { type DeferredToolRegistry, loadToolCandidate } from "./deferredToolRegistry.ts";
import { isBusyError, toHarnessError, toTerminalError } from "./harnessErrors.ts";
import { wireHarnessHooks } from "./hookWiring.ts";
import {
    type CancelQueuedKind,
    cancelLaneQueued,
    enqueueLaneMessage,
    type QueueKind,
    type SteerEnqueueResult,
} from "./laneQueue.ts";
import {
    claimManagedOperation,
    executePromptOperation,
    type PromptOperation,
} from "./operationExecution.ts";
import { resolveOperationTipEntry, resolvePromptReply } from "./promptReply.ts";
import {
    ADD_TOOLS_TOOL_NAME,
    DefaultSessionToolController,
    loadableCandidates,
    type SessionToolController,
} from "./sessionToolController.ts";
import { SessionToolState } from "./sessionToolState.ts";
import {
    alignActiveTools,
    createToolsetRefresher,
    pruneDeniedFsTools,
    pruneLoadRefusedTools,
    pruneUndefinedTools,
} from "./toolsetRefresh.ts";
import { wireTurnBookkeeping } from "./turnBookkeeping.ts";

const MEMORY_EXTRACTION_CURSOR = value<string>("taco.memory.extractionCursor");
const MEMORY_EXTRACTION_GATE = value<import("../../memory/types.ts").MemoryExtractionGateState>(
    "taco.memory.extractionGate",
);
/**
 * Tool names whose definitions were missing when the session attached. They are
 * removed from the lane allowlist (pi rejects a generation otherwise) but kept
 * here so the next attach can retry them; bounded so repeated renames cannot
 * grow the session file without limit.
 */
const PENDING_TOOL_NAMES = value<string[]>("taco.toolRestore.pending");
const PENDING_TOOL_NAMES_LIMIT = 64;

async function readPendingToolNames(session: Session): Promise<string[]> {
    return (await session.getValue(PENDING_TOOL_NAMES, harnessContext))?.value ?? [];
}

/**
 * Record names whose definitions are still missing.
 *
 * Only a value that actually changed is written: the steady state must not add
 * a write to every attach or turn.
 */
async function rememberUnavailableTools(
    session: Session,
    toolState: SessionToolState,
    unavailable: readonly string[],
): Promise<void> {
    if (unavailable.length === 0) return;
    const stored = await readPendingToolNames(session);
    const { tools } = await toolState.read();
    const defined = new Set(tools.map((tool) => tool.name));
    const next = [...new Set([...stored, ...unavailable])]
        .filter((name) => !defined.has(name))
        .slice(-PENDING_TOOL_NAMES_LIMIT);
    if (next.length === stored.length && next.every((name, i) => name === stored[i])) return;
    await session.setValue(PENDING_TOOL_NAMES, next, harnessContext);
}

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
     * Operations left in flight by a previous process, surfaced as `open[]`
     * by pi's `AgentHarness.create()`. Empty when the session is fresh or
     * already settled before attach.
     *
     * A snapshot of what attach *found*, not of what is still pending:
     * `resumeOpenOperations` drives these immediately afterwards, so a non-empty
     * array does NOT mean the lane is stuck. Read `recoveryOutcomes` for how
     * each one actually ended. Nothing on the wire or in the desktop UI reads
     * either field; both exist for structured logging and post-mortems.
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
    /**
     * The system-prompt cell the harness thunk reads. A resume re-attaches to
     * this mounted session without re-running create(), so a profile edited
     * between runs pushes its rebuilt prompt through here — the same
     * live-handle pattern as `subagentBudgetThunk`.
     */
    private systemPromptCell!: { current: string };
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
     * Replace the system prompt a resumed run's turns are assembled with.
     *
     * A resume that finds this session still mounted never re-runs
     * `AttachedSession.create`, so a profile edited between runs would keep
     * instructing the child with the old prompt — advertising tools the new
     * load policy refuses, or hiding ones it now permits. Guarded by
     * comparison: the prompt is the model's KV-cache prefix, so an unchanged
     * profile must not pay a cache miss.
     */
    setSystemPrompt(prompt: string): void {
        if (this.systemPromptCell.current === prompt) return;
        this.systemPromptCell.current = prompt;
    }

    static async create(args: AttachedSessionOptions): Promise<AttachedSession> {
        if (!args.model) {
            throw new Error(
                "no model available for harness — please configure defaultModel or pass models",
            );
        }

        const resolveExtension = args.toolRegistry?.resolveExtensionFileAccess;
        // The session's own tools are resident too: a deferred candidate of
        // the same name can never be loaded, so its declaration must not
        // reach the tool that won.
        args.toolRegistry?.declareResidentToolNames?.([
            ...args.tools.map(({ name }) => name),
            ADD_TOOLS_TOOL_NAME,
        ]);

        // Dynamic-tool assembly (before harness to avoid construction cycle).
        let toolController: SessionToolController | undefined;
        let initialTools = args.tools;
        let restored: TacoTool[] = [];
        if (args.toolRegistry) {
            const controller = new DefaultSessionToolController(args.toolRegistry, {
                // The load-time gate reads the same tool-context signal the
                // execution-time refusals (`refuseInIm`) see, so the two
                // verdicts cannot disagree.
                fsToolsDenied: () => {
                    const ctx = args.getToolContext();
                    return ctx.fsToolsMode ?? ctx.fsToolsDenied === true;
                },
                // A subagent may only load what its profile declared.
                ...(args.toolLoadPolicy !== undefined ? { loadPolicy: args.toolLoadPolicy } : {}),
            });
            // The active-tool list lives in the lane's persisted configuration.
            // Read it straight off the session: the lane itself does not exist
            // until the harness is built, and the harness needs these tools in
            // its initial set.
            const storedConfig = await args.session.getValue(
                laneConfig(MAIN_BRANCH),
                harnessContext,
            );
            const persistedActiveNames = storedConfig?.value.activeToolNames ?? [];
            // A release can promote a deferred candidate into the resident set.
            // Restoring that persisted name as well would install two definitions
            // and make harness construction fail before the session can continue.
            // The resident definition owns the name; the allowlist keeps it.
            const residentRestoreNames = new Set([
                ...args.tools.map((tool) => tool.name),
                ADD_TOOLS_TOOL_NAME,
            ]);
            // `pendingToolNames` were pruned from the allowlist by an earlier
            // attach because their definitions were missing then (an MCP server
            // down during discovery). Discovery never re-runs in a process, so
            // this attach is the retry.
            restored = await controller.restoreTools(
                [
                    ...new Set([
                        ...persistedActiveNames,
                        ...(await readPendingToolNames(args.session)),
                    ]),
                ].filter((name) => !residentRestoreNames.has(name)),
            );

            // `addTools` is only worth installing when something is loadable.
            // A read-only profile with no deferred tools in its whitelist would
            // otherwise hold a tool whose every call is refused.
            const loadableDeferred = loadableCandidates(
                args.toolRegistry.listDeferred(),
                controller,
            );
            const includeAddTools =
                args.toolLoadPolicy === undefined || loadableDeferred.length > 0;
            const addTools = createAddToolsTool(controller);

            // Always candidates are part of the session-start contract: a
            // builtin/MCP candidate's failure is fatal. A refused candidate is
            // skipped, not fatal — `alwaysLoaded` MCP tools are configured
            // workspace-wide, but a subagent's profile still bounds what it may
            // hold.
            const alwaysCandidates = loadableCandidates(args.toolRegistry.listAlways(), controller);
            // An extension candidate may not take the whole attach down with
            // it. A name colliding with the resident set is dropped before it
            // trips the harness's duplicate-name validation (deferred
            // candidates need no guard — addTools skips defined names), and a
            // failed load is skipped with a warning, the same treatment
            // restoreTools gives deferred candidates.
            const residentNames = new Set(args.tools.map((tool) => tool.name));
            if (includeAddTools) residentNames.add(addTools.name);
            for (const tool of restored) residentNames.add(tool.name);
            const alwaysEntries = await Promise.all(
                alwaysCandidates.map(async (candidate) => {
                    if (residentNames.has(candidate.name)) {
                        log.warn(
                            `skipping always tool candidate "${candidate.name}" from "${candidate.extensionName ?? "unknown"}": a resident tool already owns the name`,
                        );
                        return undefined;
                    }
                    if (candidate.source !== "extension") {
                        return [candidate.name, await loadToolCandidate(candidate)] as const;
                    }
                    try {
                        return [candidate.name, await loadToolCandidate(candidate)] as const;
                    } catch (error) {
                        log.warn(
                            `skipping always tool candidate "${candidate.name}" from "${candidate.extensionName ?? "unknown"}": ${error instanceof Error ? error.message : String(error)}`,
                        );
                        return undefined;
                    }
                }),
            );
            const alwaysToolMap = new Map(alwaysEntries.filter((entry) => entry !== undefined));
            initialTools = [
                ...args.tools,
                ...(includeAddTools ? [addTools] : []),
                ...restored,
                ...alwaysToolMap.values(),
            ];
            toolController = controller;
        }

        // Mutable so the per-turn refresh — or a resume's rebuilt prompt — can
        // swap it; read through the thunk handed to AgentHarness below.
        const systemPromptCell = { current: args.systemPrompt };

        // `AgentHarness.create` restores suspended operations off the session,
        // so it is async and may report work that was interrupted mid-run by a
        // previous daemon exit.
        const { harness, open } = await AgentHarness.create<TacoToolContext>(
            {
                session: args.session,
                models: args.models,
                model: args.model,
                thinkingLevel: args.thinkingLevel ?? "off",
                // A thunk, not the string: pi calls it while assembling each
                // request, so a prompt rebuilt by refreshToolset (below) is
                // picked up without having to mutate harness state. Falls back
                // to the attach-time value when no refresher is wired.
                systemPrompt: () => systemPromptCell.current,
                tools: initialTools,
                resources: args.resources,
                streamOptions: await withTacoUserAgent(
                    args.streamOptions,
                    args.models,
                    args.model.provider,
                ),
                toolContext: async () => {
                    // The workspace supplies the environment and the self-RPC
                    // entry; the session identity is added here, because a
                    // tool that changes global state must know WHO is asking —
                    // an IM conversation and a subagent are both refused.
                    const base = await args.getToolContext();
                    return {
                        ...base,
                        sessionId: asSessionId(args.session.metadata.id),
                        sessionKind: args.sessionKind,
                        isIm: args.isIm ?? false,
                    };
                },
            },
            harnessContext,
        );

        if (open.length > 0) {
            // A run was in flight when the previous process was killed. pi
            // leaves it resumable rather than rolling it back, and a restored
            // operation still occupies `state.operation` — the same field
            // `lane.prompt()` rejects on with LaneBusy. Left undriven the
            // session is permanently unusable, so this is logged here and
            // resumed once the event/hook wiring is live (see
            // `resumeOpenOperations` at the end of create()).
            log.warn("session has interrupted operations from a previous run", {
                sessionId: args.session.metadata.id,
                count: open.length,
                operations: open,
            });
        }

        // One lane per session. `createAt: null` roots a fresh branch when the
        // session has no history; an existing branch is adopted as-is.
        const lane = await harness.lane(MAIN_BRANCH, { createAt: null }, harnessContext);

        // The lane's persisted model identity outranks the attach-time seed —
        // pi restores it from the session file — so a catalog that moved on
        // (extra model renamed, static model hidden, provider deleted) leaves
        // the lane pointing at a model that no longer exists. Every turn then
        // fails with `model_unavailable` and the context panel reports an
        // empty model name and a zero window. Re-point the lane at a live
        // model when the persisted one is dead.
        const laneModel = await lane.getModel(harnessContext);
        if (laneModel === undefined) {
            // Prefer a sibling of the dead model from the same provider: the
            // common case is a model that was renamed or hidden, and that
            // provider is still there — configured, and the one the session
            // was talking to. Jumping to another provider would move the
            // session off its endpoint for no reason.
            //
            // A provider that is gone entirely falls back to the catalog's
            // first model — the same fallback the workspace uses when a
            // configured default no longer resolves (see
            // WorkspaceRuntime.lookupDefaultModel): a provider keyed through
            // the environment is invisible to ProviderKeyStore, so "first
            // provider with a key" would skip a usable one.
            const live =
                args.models.getModel(args.model.provider, args.model.id) ??
                args.models.getModels(args.model.provider)[0] ??
                args.models.getModels()[0];
            if (live === undefined) {
                log.error("session model is gone and the catalog is empty", {
                    sessionId: args.session.metadata.id,
                    modelId: args.model.id,
                    provider: args.model.provider,
                });
            } else {
                const { configuredModel } = await lane.inspectExecution(harnessContext);
                log.warn("session model is no longer in the catalog — re-pointed", {
                    sessionId: args.session.metadata.id,
                    was: `${configuredModel.provider}/${configuredModel.modelId}`,
                    now: `${live.provider}/${live.id}`,
                });
                await lane.setModel({ provider: live.provider, modelId: live.id }, harnessContext);
            }
        }

        // Every runtime change to the session's tools goes through this one
        // queue — dynamic loading, the per-turn refresh and the realignment
        // below. Definitions live on the harness, the active set on the lane.
        const toolState = new SessionToolState({
            getTools: () => harness.getTools(harnessContext),
            setTools: (tools) => harness.setTools([...tools], harnessContext),
            getActiveToolNames: () => lane.getActiveTools(harnessContext),
            setActiveToolNames: (names) => lane.setActiveTools([...names], harnessContext),
        });

        // A denied deferred fs tool is not restored, while an always candidate
        // may still have a definition. Neither may remain visible under the
        // policy. Prune before the alignment below adds anything back.
        const initialCtx = args.getToolContext();
        const fsToolsPolicy = initialCtx.fsToolsMode ?? initialCtx.fsToolsDenied === true;
        if (await pruneDeniedFsTools(toolState, fsToolsPolicy, resolveExtension)) {
            log.info("pruned policy-denied fs tools from the persisted allowlist", {
                sessionId: args.session.metadata.id,
            });
        }

        // A tool this session may not load is not restored (see restoreTools),
        // so the allowlist would name it with no definition behind it — the
        // same failure the fs prune above prevents. Only a session with a
        // load policy can refuse anything, so a main session skips the walk.
        if (
            toolController &&
            args.toolLoadPolicy !== undefined &&
            (await pruneLoadRefusedTools(
                toolState,
                (name) => toolController.loadRefusal(name) !== undefined,
            ))
        ) {
            log.info("pruned load-refused tools from the persisted allowlist", {
                sessionId: args.session.metadata.id,
            });
        }

        // A resident tool can be renamed or removed by a release, and a deferred
        // or MCP candidate can fail to restore. No persisted name may remain
        // active without a definition: the harness rejects the whole generation.
        const unavailable = await pruneUndefinedTools(toolState);
        if (unavailable.length > 0) {
            log.info(
                "pruned tools unavailable in the current process from the persisted allowlist",
                {
                    sessionId: args.session.metadata.id,
                    tools: unavailable,
                },
            );
            // Keep the names on the session so a later attach can retry them.
            // Without a registry nothing can ever load them again; the
            // alignment below restores a resident tool that comes back.
            if (toolController) {
                await rememberUnavailableTools(args.session, toolState, unavailable);
            }
        }

        // The lane's persisted allowlist predates this process's toolset;
        // converge it before the first turn rather than waiting on a refresh
        // that only fires when the workspace set changes mid-process. Restored
        // pending names are not in the allowlist yet, so they are realigned too.
        if (
            await alignActiveTools(toolState, [
                ...args.tools.map((t) => t.name),
                ...restored.map((tool) => tool.name),
            ])
        ) {
            log.info("realigned persisted active tools with the workspace toolset", {
                sessionId: args.session.metadata.id,
            });
        }

        // Controller constructed first, bound after: breaks the cycle.
        toolController?.bindHarness(toolState);

        const branchEntries = await findBranchEntries(args.session);
        const pinOnceConsumer = new PinOnceConsumer(branchEntries);

        // ContextInfoService must be constructed first — CompactionController reuses
        // its getContextUsage path so the two do not each build context + estimateTokens.
        const contextInfo = new ContextInfoService({ session: args.session, lane });
        // Deferred reference — the controller is constructed before `attached`,
        // but its lifecycle sink must publish onto `attached`'s event stream.
        // Same deferred-evaluation pattern as the skill reinjector cell below.
        const attachedCell: { current: AttachedSession | undefined } = { current: undefined };
        const compactionController = new CompactionController({
            harness,
            lane,
            compaction: args.compaction,
            getContextUsage: () => contextInfo.getContextUsage(),
            pinOnceConsumer,
            getSessionEntries: () => findBranchEntries(args.session),
            getEntry: (id) => args.session.getEntry(id, harnessContext),
            // Publish the paired compaction lifecycle onto the same "event"
            // stream the harness feeds, so the push adapter's interlock sees a
            // guaranteed start/end pair. The end signal carries `committed` —
            // that, not a `session_compact` event, is how the push layer learns
            // the compaction succeeded. pi 0.85 has no such event.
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
        // The `attached` reference must exist before wireHarnessHooks — the
        // getUiLocale / getCompactionThreshold thunks close over it.
        const attached = new AttachedSession(
            args.session,
            harness,
            lane,
            args.thinkingLevel ?? "off",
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
        attached.systemPromptCell = systemPromptCell;
        // Per-turn toolset convergence. Assigned here rather than threaded
        // through the constructor (already 11 params); the workspace refresher
        // also owns the prompt cell so the two can only move together. Policy
        // pruning runs for subagents too: their workspace set is deliberately
        // not refreshed, but a loaded dynamic file tool must still be hidden on
        // the next turn after an IM policy revocation.
        const refreshToolset = args.refreshToolset
            ? createToolsetRefresher({
                  toolState,
                  installed: {
                      tools: args.workspaceTools ?? args.tools,
                      systemPrompt: args.systemPrompt,
                  },
                  refresh: args.refreshToolset,
                  setSystemPrompt: (prompt) => {
                      systemPromptCell.current = prompt;
                  },
              })
            : undefined;
        attached.applyToolsetRefresh = async () => {
            await refreshToolset?.();
            const refreshCtx = args.getToolContext();
            const fsDenied = refreshCtx.fsToolsMode ?? refreshCtx.fsToolsDenied === true;
            await pruneDeniedFsTools(toolState, fsDenied, resolveExtension);
            const persistentNames = new Set<string>();
            if (!refreshToolset) {
                // A subagent's static profile is not rebuilt from the parent
                // workspace. Re-activate its retained definitions after a
                // deny→allow cycle without widening the original profile.
                for (const tool of args.tools) persistentNames.add(tool.name);
            }
            if (args.toolRegistry) {
                // `always` is a residency contract, not a deferred catalog entry.
                // Once a file-policy revocation is lifted, restore its active seat
                // automatically; failed or colliding candidates have no definition
                // and alignActiveTools leaves those names alone.
                for (const candidate of args.toolRegistry.listAlways()) {
                    persistentNames.add(candidate.name);
                }
            }
            if (persistentNames.size > 0) {
                const allowedPersistent = [...persistentNames].filter(
                    (name) =>
                        !isFsToolDenied(name, fsDenied, resolveExtension) &&
                        toolController?.loadRefusal(name) === undefined,
                );
                await alignActiveTools(toolState, allowedPersistent);
            }
            // Keep the active-name invariant even if a future dynamic-tool path
            // installs definitions without going through the attach-time prune.
            // A workspace tool retired during this process is remembered the
            // same way, so a later attach retries it.
            const unavailable = await pruneUndefinedTools(toolState);
            if (unavailable.length > 0 && toolController) {
                await rememberUnavailableTools(args.session, toolState, unavailable);
            }
        };

        // Per-session task/plan state must be assigned before wireHarnessHooks —
        // hook thunks read attached.taskStore / planState / tasksDir at context build.
        attached.taskStore = args.taskStore;
        attached.planState = args.planState;
        attached.tasksDir = args.tasksDir;

        // Per-session manager over the workspace-shared store, so snapshots
        // carry the session that produced them. Must be assigned before
        // wireHarnessHooks — the mutation gate closes over it.
        attached.checkpoints = args.checkpointStore
            ? new CheckpointManager({
                  store: args.checkpointStore,
                  sessionId: args.session.metadata.id,
              })
            : undefined;

        // Register all hooks (protocol context + extension + debug) — see hookWiring.ts
        const { unsubscribe: unwireHooks, skillReinjector } = await wireHarnessHooks(
            harness,
            lane,
            {
                cwd: args.env.cwd,
                models: args.models,
                sessionKind: args.sessionKind,
                instructionsInSystemPrompt: args.instructionsInSystemPrompt,
                getThinkingLevel: () => attached.getThinkingLevel(),
                getUiLocale: () => attached.uiLocale,
                // Lazy accessor — the workspace holds the resolved InstructionsConfig
                // and re-reads `taco.json` on every settings.write, so the hook
                // picks up hot-reload without re-attaching the session.
                getInstructionsConfig: () => attached.getInstructionsConfig(),
                configSources: args.configSources,
                // Lazy accessor — yields undefined for non-IM workspaces; the
                // im_channel hook injects nothing there. Attach the current
                // Taco sessionId so the model knows its own session identity.
                ...(args.getImChannelContext
                    ? {
                          getImChannelContext: () => {
                              const ctx = args.getImChannelContext?.();
                              return ctx
                                  ? { ...ctx, sessionId: ctx.sessionId ?? args.session.metadata.id }
                                  : undefined;
                          },
                      }
                    : {}),
                ...(args.sessionKind === "main"
                    ? {
                          getImReplyGuidance: async () => {
                              const mode: "im" | "im-bridge" | undefined = args.isIm
                                  ? "im"
                                  : isImBridgeSessionId(args.session.metadata.id) ||
                                      currentBotTurnGovernance()?.origin === "im-bridge" ||
                                      currentBotGroupTurnContext()?.causalTag?.startsWith("im:")
                                    ? "im-bridge"
                                    : undefined;
                              if (!mode) return undefined;
                              const { activeNames } = await toolState.read();
                              return {
                                  mode,
                                  hasAgent: activeNames.includes("agent"),
                                  hasPublishArtifact: activeNames.includes("publishArtifact"),
                              };
                          },
                      }
                    : {}),
                // Lazy accessor — yields the active turn's relative artifact
                // output directory while an authorized IM turn is running.
                ...(artifactWorkspace
                    ? {
                          getArtifactOutputDir: () =>
                              activeArtifactOutput(artifactWorkspace, args.session.metadata.id),
                      }
                    : {}),
                // The workspace's associated directories — the `<associated_workspaces>`
                // tag names them for the model.
                getAssociatedRoots: args.getAssociatedRoots,
                getAssociatedWorkspacesContext: args.getAssociatedWorkspacesContext,
                // Session-private artifact staging dir for local main sessions so
                // visual HTML reports can be written without dirtying the workspace.
                ...(artifactStagingDir ? { getArtifactStagingDir: () => artifactStagingDir } : {}),
                resolveExtensionFileAccess: resolveExtension,
                extensionContextHooks: args.extensionContextHooks,
                extensionToolCallHooks: args.extensionToolCallHooks,
                extensionToolResultHooks: args.extensionToolResultHooks,
                getSkills: args.getSkills,
                memoryStore: args.memoryContextStore ?? args.memoryStore,
                getActiveTasksState: () => ({
                    store: attached.taskStore,
                    planActive: attached.planState.active,
                    planState: attached.planState,
                }),
                // A subagent session's run budget. Read through the handle so
                // a resumed run's replacement thunk is seen without re-attach.
                ...(args.getSubagentBudget !== undefined
                    ? { getSubagentBudget: () => attached.subagentBudgetThunk?.() }
                    : {}),
                // Same root the tools resolve against — write/edit targets must stay
                // inside it, and plan mode refuses mutations at dispatch.
                mutationGateRoot: args.env.cwd,
                // Skill and agent authoring writes to $TACO_HOME. Granted to
                // local main sessions only: an IM session is driven by a third
                // party, and a subagent acts without the user watching. A
                // skill or agent written here enters every later session's
                // system prompt, which is why it is not handed out more widely.
                // $TACO_HOME itself (taco.json) stays out of reach.
                mutationGateExtraWriteRoots:
                    args.sessionKind === "main" && !args.isIm
                        ? args.isMasterBot
                            ? resolveMasterTacoHomeAccess().writableRoots
                            : !args.isBotScope
                              ? [join(tacoHome(), "skills"), join(tacoHome(), "agents")]
                              : undefined
                        : undefined,
                mutationGateAcpProtectedAgentsDir: join(tacoHome(), "agents"),
                mutationGatePlanSafeWriteRoots: artifactStagingDir
                    ? [artifactStagingDir]
                    : undefined,
                // The workspace's associated directories — they widen the set
                // of directories a write may target and a shell command may
                // `cd` into. Subagents inherit them: the grant belongs to the
                // workspace, not to one session.
                getMutationGateAssociatedRoots: args.getAssociatedRoots,
                // Both IM and bot conversations can be driven by third parties
                // or unattended triggers, so their reads are fenced to the
                // workspace's own directory plus explicitly associated roots.
                // Master Bot additionally receives tiered `$TACO_HOME` access
                // (sessions/bots/groups/work/policies read-only; workspace/skills/agents/memory writable)
                // while credential files (`taco.json`, `channels/`) stay fenced out.
                mutationGateReadRoots:
                    args.isIm || args.isBotScope
                        ? {
                              primary: args.env.cwd,
                              getAssociated: args.getAssociatedRoots,
                              extra: [
                                  args.attachmentsDir,
                                  ...(artifactStagingDir ? [artifactStagingDir] : []),
                                  ...(args.isMasterBot
                                      ? (() => {
                                            const access = resolveMasterTacoHomeAccess();
                                            return [
                                                ...access.writableRoots,
                                                ...access.readOnlyPaths,
                                            ];
                                        })()
                                      : []),
                              ],
                          }
                        : undefined,
                // Plan mode's one escape hatch: the user approves a write
                // outside the plan document through the desktop prompt.
                requestPlanWriteApproval: args.requestPlanWriteApproval,
                resolveUnattendedMode: args.resolveUnattendedMode,
                checkpointManager: attached.checkpoints,
                // Passed through, not currently read: keeps the pinOnce wiring
                // live end-to-end so a future pinOnce tag only touches its hook.
                pinOnceConsumer,
                fingerprintKey: `${args.session.metadata.id}:${lane.name}`,
            },
        );
        attached.skillReinjector = skillReinjector;

        // Main sessions only: subagents share the injected memory context, but
        // their task-specific transcripts must not create target memories.
        // IM extraction writes to that channel's own partition; inherited layers
        // remain read-only through the current store.
        attached.memoryExtractor =
            args.memoryStore?.enabled && args.model && args.sessionKind === "main"
                ? new MemoryExtractorImpl(
                      args.models,
                      args.model,
                      args.memoryStore,
                      args.session.metadata.id,
                      () => args.getLiteModel?.("memory"),
                      {
                          read: async () =>
                              (
                                  await args.session.getValue(
                                      MEMORY_EXTRACTION_CURSOR,
                                      harnessContext,
                                  )
                              )?.value,
                          write: async (entryId) => {
                              await args.session.setValue(
                                  MEMORY_EXTRACTION_CURSOR,
                                  entryId,
                                  harnessContext,
                              );
                          },
                          readGate: async () =>
                              (await args.session.getValue(MEMORY_EXTRACTION_GATE, harnessContext))
                                  ?.value,
                          writeGate: async (state) => {
                              await args.session.setValue(
                                  MEMORY_EXTRACTION_GATE,
                                  state,
                                  harnessContext,
                              );
                          },
                      },
                  )
                : undefined;

        // Build title summarizer: main sessions only (subagent titles are
        // never shown — session.list hides them) and non-IM (IM sessions
        // display the peer/chat identity, not `pi.session.name`).
        attached.titleSummarizer =
            args.setSummaryTitle && args.model && args.sessionKind === "main" && !args.isIm
                ? new TitleSummarizer(
                      args.models,
                      args.model,
                      asSessionId(args.session.metadata.id),
                      args.setSummaryTitle,
                      () => args.getLiteModel?.("title"),
                  )
                : undefined;

        // Republish the harness events the desktop consumes, plus per-turn
        // bookkeeping (checkpoint window close, incremental memory extraction,
        // one-shot title summarization).
        // Subagent reads count too: opening a topic is use, whoever does it.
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

        // Push the derived settings onto pi before any run can start, so the
        // first turn-boundary check already uses the user's threshold rather
        // than pi's defaults. Awaited: a resumed run below may compact.
        await compactionController.syncSettings();

        // Auto-compaction scheduling, plus maintaining the pinOnce consumed set
        // for pinOnce tenants (e.g. `skill_body` — see wireHooks.pinOnceConsumer).
        disposers.push(...compactionController.subscribe());

        attached.unsubscribe = () => disposeInOrder([...disposers, unwireHooks]);

        // Deliberately last: resume drives a real run, which emits immediately.
        // Every subscriber, hook and the tool surface must already be wired or
        // the recovered turn's output is lost. Not awaited — a resumed run can
        // take as long as a normal turn, and attach must not block on it.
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
    ): Promise<ProtocolAgentMessage> {
        let admitted = true;
        try {
            return await this.executePrompt(text, images, uiLocale, signal, operation);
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
                  ),
              }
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

        const entry = await resolveOperationTipEntry(
            this.session,
            result.value.tipId,
            result.value.fromTipId,
            harnessContext,
        );
        const reply = entry?.type === "message" ? entry.message : undefined;

        if (resolvePromptReply(reply, entry) === "reject") {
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
        return reply as ProtocolAgentMessage;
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
        const entry = await resolveOperationTipEntry(
            this.session,
            outcome?.tipId,
            outcome?.fromTipId,
            harnessContext,
        );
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
        const { current } = await this.lane.inspectExecution(harnessContext);
        if (current?.kind !== "run" || current.status === "aborting") return false;

        const requested = await this.lane.requestAbort(current.id, harnessContext, {
            queuedSteerIds: entryIds,
        });
        if (!requested.ok) {
            if (requested.error._tag === "OperationMismatch") return false;
            throw toHarnessError("session.interruptAndSendQueued", requested.error);
        }
        if (!requested.value.newlyRequested) return false;

        const settled = await this.lane.drive({ operationId: current.id }, harnessContext);
        if (!settled.ok) {
            if (settled.error._tag === "OperationMismatch") return false;
            throw toHarnessError("session.interruptAndSendQueued", settled.error);
        }
        if (settled.value.kind !== "settled" || settled.value.outcome.status !== "aborted")
            return false;
        this.compactionController.cancelAutoCompaction();

        const admitted = await this.lane.accept(
            {
                kind: "prompt",
                prompt: [],
                queuedSteer: { entryIds, afterOperationId: current.id },
            },
            harnessContext,
        );
        if (!admitted.ok) {
            if (admitted.error._tag === "InvalidMessage") return false;
            throw toHarnessError("session.interruptAndSendQueued", admitted.error);
        }

        const operationId = admitted.value.operationId;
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
