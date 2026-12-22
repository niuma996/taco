/**
 * hookWiring — hook assembly for `AgentHarness`, extracted from
 * `AttachedSession.create()`.
 *
 * Registration order matters — see the inline "HOOK ORDERING" comments.
 *
 * Returns unsubscribe + any handles the caller needs further. This module
 * owns no `AttachedSession` state, so hook assembly is independently
 * unit-testable.
 */

import type { InstructionsConfig, SupportedLocale } from "@taco-ai/protocol";
import type { CheckpointManager } from "../../checkpoints/manager.ts";
import type { WorkspaceConfigSources } from "../../config/workspaceConfigSources.ts";
import type {
    ContextEvent,
    ContextHookBuckets,
    ContextResult,
    ToolCallEvent,
    ToolCallHook,
    ToolCallResult,
    ToolResultEvent,
    ToolResultHookBuckets,
    ToolResultPatch,
} from "../../extensions/index.ts";
import { withDeadline } from "../../lib/async.ts";
import { harnessContext } from "../../lib/harnessContext.ts";
import { createLogger } from "../../lib/logger.ts";
import { redactString } from "../../lib/secretRedaction.ts";
import { buildMemoryContextHook } from "../../memory/memoryTag.ts";
import type { MemoryContextSource } from "../../memory/types.ts";
import {
    createMutationGateHook,
    type MutationGateOptions,
    type MutationGateUnattendedMode,
    type PlanWriteApprover,
} from "../../permissions/mutationGate.ts";
import { readSkillFrontmatter } from "../../skills/skillFrontmatter.ts";
import { buildSkillReinjector, type SkillReinjectorHandle } from "../../skills/skillReinjector.ts";
import {
    type AssociatedWorkspacesContextSnapshot,
    buildArtifactOutputContextHook,
    buildArtifactStagingContextHook,
    buildAssociatedWorkspacesContextHook,
    buildBotGroupContextHook,
    buildCoalesceTailTagsContextHook,
    buildCompactionReminderHook,
    buildDropPolicyContextHook,
    buildEnvContextHook,
    buildImChannelContextHook,
    buildImReplyGuidanceContextHook,
    buildInstructionsContextHook,
    buildPinAwareCompactHook,
    buildPlanModeContextHook,
    buildReplyLanguageContextHook,
    buildStripThinkingContextHook,
    type ImChannelContext,
    type ImReplyGuidanceContext,
} from "../../tags/index.ts";
import {
    buildSubagentBudgetContextHook,
    type SubagentBudgetState,
} from "../../tags/subagentBudget.ts";
import { type ActiveTasksState, buildActiveTasksContextHook } from "../../tasks/activeTasksTag.ts";
import { buildTodoWriteReminderContextHook } from "../../tasks/todoWriteReminder.ts";
import {
    estimateCjkAwareMessageTokens,
    estimateCjkAwareStringTokens,
} from "../compaction/compactionSummarizer.ts";
import type { PinOnceConsumer } from "../compaction/pinOnceConsumer.ts";
import type {
    AgentHarness,
    AgentLane,
    AgentMessage,
    AgentToolResult,
    ExecutionToolContext,
    JsonValue,
    Models,
    Skill,
    ThinkingLevel,
} from "../pi/types.ts";
import { isContextOverflow } from "../pi/values.ts";
import { recordPromptCacheFingerprint } from "./promptCacheFingerprint.ts";
import { capToolResult, measureToolResult } from "./toolResultCap.ts";

const log = createLogger("taco-ext");

/**
 * An extension hook that hangs (an await that never settles) would block the
 * harness call chain forever — emitHook awaits each handler in order. Bound the
 * wait so a buggy hook degrades to `undefined` instead of wedging the session.
 * The hook's own work keeps running in the background (we can't cancel an
 * arbitrary async fn); only the wait is bounded. Cleared on settle so fast
 * hooks don't pile up timers.
 */
export const HOOK_TIMEOUT_MS = 2_000;

/**
 * Thin wrapper over `withDeadline` for extension hooks. Keeps the original
 * `(promise, label)` signature so existing call sites and tests do not
 * change; the underlying timer / signal / cleanup logic now lives in one
 * place (`lib/async.withDeadline`) and is shared with MCP, shell, and
 * future capability callers.
 *
 * The trailing " hook" on the label preserves the original error message
 * (`"foo hook timed out after 2000ms"`) so downstream log scrapers and
 * error-string assertions keep working.
 */
function withHookTimeout<T>(
    promise: Promise<T>,
    label: string,
    timeoutMs = HOOK_TIMEOUT_MS,
): Promise<T> {
    return withDeadline(promise, {
        timeoutMs,
        code: "HOOK_TIMEOUT",
        label: `${label} hook`,
    });
}

/**
 * The mutation gate can wait for a person: a plan-write approval is a desktop
 * prompt, and the broker's own timeout bounds it (10 minutes by default).
 * The hook deadline has to outlast that, or the gate would report a timeout
 * while the prompt is still on screen.
 */
const PLAN_WRITE_APPROVAL_HOOK_TIMEOUT_MS = 10 * 60_000 + 30_000;

export interface HookWiringOptions {
    /** Workspace cwd — used by the instructions (CLAUDE.md) hook. */
    cwd: string;
    /** Thunk that reads the current UI locale live (supplied by AttachedSession). */
    getUiLocale?: () => SupportedLocale | undefined;
    /**
     * Lazy accessor for the current IM channel identity (platform type +
     * configured instance id). `undefined` for non-IM workspaces — the hook
     * injects nothing. Invoked on every LLM call so a settings.write that
     * reconfigures a channel is reflected on the next turn.
     */
    getImChannelContext?: () => ImChannelContext | undefined;
    /**
     * Lazy accessor for IM reply formatting / async-subagent guidance. Fires on
     * direct IM sessions and IM-bridged bot turns (including IM-triggered groups)
     * without affecting desktop bot DMs.
     */
    getImReplyGuidance?: () =>
        | ImReplyGuidanceContext
        | undefined
        | Promise<ImReplyGuidanceContext | undefined>;
    /**
     * True when the caller already baked `<instructions>` into the session's
     * system prompt (e.g. `prepareChildAttach` on subagent spawn/resume). When
     * false/undefined, `buildInstructionsContextHook` runs even for subagents
     * attached directly via `session.attach`.
     */
    instructionsInSystemPrompt?: boolean;
    /**
     * Lazy accessor for the active turn's private artifact output directory
     * (relative to workspace cwd). `undefined` outside an authorized IM turn or
     * once outbound delivery is revoked — the hook injects nothing.
     */
    getArtifactOutputDir?: () => string | undefined;
    /**
     * Lazy accessor for a local main session's private artifact staging
     * directory (under `$TACO_HOME/artifact-staging/`). `undefined` for IM or
     * subagent sessions — the hook injects nothing.
     */
    getArtifactStagingDir?: () => string | undefined;
    /**
     * The workspace's associated directories, resolved on every LLM call so
     * a grant added or removed mid-session reaches the next turn. The
     * `<associated_workspaces>` context tag names them for the model.
     */
    getAssociatedRoots?: () => readonly string[];
    /** Mode-aware snapshot resolver for `<associated_workspaces>` tag rendering. */
    getAssociatedWorkspacesContext?: () => AssociatedWorkspacesContextSnapshot;
    /** Extension context hooks (builtins + external); undefined treated as empty. */
    extensionContextHooks?: ContextHookBuckets;
    /** Extension tool_call interceptors; undefined treated as empty. */
    extensionToolCallHooks?: ToolCallHook[];
    /** Extension tool_result interceptors (builtins + external); undefined treated as empty. */
    extensionToolResultHooks?: ToolResultHookBuckets;
    /**
     * Thunk over the loaded skill list — used by the reinjector hook in
     * SkillTool. A thunk, not a snapshot array: `SessionRegistry.skills` is
     * mutable (`updateSkills()` swaps it on hot reload), and the reinjector
     * runs on every context build for the lifetime of the harness, so a
     * captured array would keep restoring bodies from whatever skill set
     * existed when the session attached.
     */
    getSkills?: () => readonly Skill[];
    /**
     * Thunk reading the current thinking level. Supplied by AttachedSession,
     * which caches it — pi 0.85's `lane.getThinkingLevel()` is async but this
     * hook has to decide synchronously on every context build.
     */
    getThinkingLevel: () => ThinkingLevel;
    /**
     * Model registry, used by the pin-aware compaction hook to resolve the
     * summarisation model. Was `harness.models` pre-0.85; the harness no longer
     * exposes it, so the caller passes it through.
     */
    models: Models;
    /**
     * Thunk returning the current `InstructionsConfig` (resolved from
     * `taco.json` / CLI). Lazy so a `settings.write` patch takes effect on
     * the next LLM call without a sidecar restart. Falls back to "all
     * default-enabled" when unset (the documented behavior for callers
     * that don't yet pass it through).
     */
    getInstructionsConfig?: () => InstructionsConfig | undefined;
    configSources?: WorkspaceConfigSources;
    /** Session role. Defaults to main when omitted; subagents skip `<instructions>` tail injection because `AgentSpawner` inherits them via the system prompt. */
    readonly sessionKind?: "main" | "subagent";
    /** User-level memory store — injects `<memory>` tag on every context build. */
    memoryStore?: MemoryContextSource;
    /** Thunk returning the current session's task / plan state, used by the active_tasks hook. */
    getActiveTasksState?: () => ActiveTasksState;
    /**
     * Thunk over this session's subagent budget, set only on a subagent
     * session. The budget reminder hook reads it on every context build and
     * injects a `<subagent_budget>` tag once the run nears a limit, so the
     * model can deliver its findings instead of being cut off mid-turn.
     */
    getSubagentBudget?: () => SubagentBudgetState | undefined;
    /**
     * Workspace root for the mutation gate. When set, `write` / `edit` targets
     * must resolve inside it, and plan mode blocks mutating calls at dispatch
     * rather than relying on the injected directive.
     */
    mutationGateRoot?: string;
    resolveExtensionFileAccess?: MutationGateOptions["resolveExtensionFileAccess"];
    /**
     * Extra `write` / `edit` roots outside `mutationGateRoot` (see
     * `MutationGateOptions.extraWriteRoots`). The caller decides who gets
     * them; AttachedSession grants them to local main sessions only.
     */
    mutationGateExtraWriteRoots?: readonly string[];
    /** Global agents dir whose `runtime: acp` definitions cannot be written/edited by model tools. */
    mutationGateAcpProtectedAgentsDir?: string;
    /** Session-private write roots allowed even in plan mode (e.g. artifact staging). */
    mutationGatePlanSafeWriteRoots?: readonly string[];
    /**
     * The workspace's associated directories (see
     * `MutationGateOptions.getAssociatedRoots`). They widen the set of
     * directories a write may target and a shell command may `cd` into.
     */
    getMutationGateAssociatedRoots?: () => readonly string[];
    /**
     * Where a read-only tool may reach (see `MutationGateOptions.readRoots`).
     *
     * Set for IM workspaces: a conversation driven by a third party may read
     * only inside the workspace's own directory and the directories the user
     * associated with it. Absent for local sessions, whose reads stay
     * unfenced.
     */
    mutationGateReadRoots?: {
        readonly primary: string;
        readonly getAssociated?: () => readonly string[];
        readonly extra?: readonly string[];
    };
    /**
     * Asks the user to approve a plan-mode write outside the plan document
     * (see `MutationGateOptions.requestPlanWriteApproval`). Absent in
     * contexts with no approval UI, where the gate keeps refusing.
     */
    requestPlanWriteApproval?: PlanWriteApprover;
    /** Resolve effective unattended mode for non-interactive bot/delegated turns. */
    resolveUnattendedMode?: () => MutationGateUnattendedMode;
    /**
     * Turn-scoped pre-write snapshots. When present, the mutation gate captures
     * each allowed `write` / `edit` target before it changes, so a turn's edits
     * can be rolled back. Absent → no snapshots (the gate still enforces
     * containment and plan mode).
     */
    checkpointManager?: CheckpointManager;
    /**
     * Wiring point for `pinOnce` tags: a tag whose content is injected ONCE as
     * persisted conversation content, folded verbatim into the summary by the
     * first compaction, and retired afterwards unless re-activated (`skill_body`
     * uses this via `buildPinAwareCompactHook`; `CompactionController` refreshes
     * it on `compaction_end`).
     */
    pinOnceConsumer?: PinOnceConsumer;
    /**
     * Stable key for prompt-cache fingerprints (`sessionId:lane`). Without it
     * the tracker falls back to the lane name, which collides across sessions
     * in one sidecar.
     */
    fingerprintKey?: string;
}

/**
 * What a `transform_context` handler may return.
 *
 * pi 0.85 chains these handlers: each one receives the previous handler's
 * `messages`, and `undefined` means "no change". The pre-0.85 bus was
 * last-writer-wins over the ORIGINAL messages, which is why the old wiring
 * needed a trailing safety-net hook to re-assert in-place mutations. Chaining
 * makes that unnecessary.
 */
type ContextHookResult = { messages?: AgentMessage[] } | undefined;

/**
 * Wraps a user-supplied context hook so a throwing / rejecting extension
 * cannot fail the LLM call. Returns undefined on any error. The wrapper MUST
 * be async + await to catch both sync throws AND rejected promises — a
 * sync-only try/catch lets async rejections escape and fail the call.
 *
 * Built-in protocol hooks are NOT wrapped (they are trusted). Only
 * extension-supplied hooks flow through this guard.
 */
function wrapContextHook(
    hook: (event: ContextEvent) => ContextResult | undefined | Promise<ContextResult | undefined>,
    label: string,
): (event: ContextEvent) => Promise<ContextHookResult> {
    return async (event) => {
        try {
            return await withHookTimeout(Promise.resolve(hook(event)), label);
        } catch (e) {
            log.error(`${label} context hook failed:`, e);
            return undefined;
        }
    };
}

/**
 * Wrap an extension-supplied hook (tool_call / tool_result) so sync throws
 * AND async rejections are caught and logged, never failing the harness call.
 * Also bounds the wait — a hung hook times out instead of blocking the harness
 * chain. Same pattern as wrapContextHook above.
 *
 * `onFailure` supplies the fallback result. It defaults to `undefined`
 * ("no opinion"), which is right for tool_result but NOT for tool_call, where
 * `undefined` means "allow": a hook whose whole job is to block a dangerous
 * command must not fail open just because it was slow. See the tool_call
 * registration below, which passes a fail-closed fallback.
 */
export function wrapHook<T, R>(
    fn: (e: T) => R | Promise<R>,
    label: string,
    onFailure?: (err: unknown) => R | undefined,
    options?: { readonly timeoutMs?: number },
): (e: T) => Promise<R | undefined> {
    return async (e) => {
        try {
            return await withHookTimeout(Promise.resolve(fn(e)), label, options?.timeoutMs);
        } catch (err) {
            log.error(`${label} hook failed:`, err);
            return onFailure?.(err);
        }
    };
}

/**
 * Registers every hook (protocol + extension + debug) on the harness and
 * returns unsubscribe + any handles the caller needs further (e.g. the
 * skill reinjector handle, written to by SkillTool).
 *
 * - protocol context hooks first (trusted, not wrapped)
 * - extension context / tool_call / tool_result hooks next (wrapped, errors → undefined)
 * - debug hook gated by TACO_DEBUG_LLM_PAYLOAD=1, off by default
 */
export interface WireHarnessResult {
    /** Unsubscribe all hooks — call on session dispose. */
    unsubscribe: () => void;
    /** Handle to push state into the skill reinjector (undefined if no skills registered). */
    skillReinjector?: SkillReinjectorHandle;
}

interface HookAdapters {
    onContext: (
        hook: (event: ContextEvent) => ContextHookResult | Promise<ContextHookResult>,
    ) => () => void;
    onToolCall: (
        hook: (
            event: ToolCallEvent,
        ) => ToolCallResult | undefined | Promise<ToolCallResult | undefined>,
    ) => () => void;
    onToolResult: (
        hook: (
            event: ToolResultEvent,
            runId: string,
        ) => ToolResultPatch | undefined | Promise<ToolResultPatch | undefined>,
    ) => () => void;
}

function createHookAdapters(harness: AgentHarness<ExecutionToolContext>): HookAdapters {
    /**
     * Adapt a sidecar context hook to pi's `transform_context` contract.
     * Returning just `messages` leaves `systemPrompt` to whichever hook owns it.
     */
    const onContext: HookAdapters["onContext"] = (hook) =>
        harness.hooks.on("transform_context", async (event) => {
            const result = await hook({ messages: event.messages });
            return result?.messages === undefined ? undefined : { messages: result.messages };
        });

    /**
     * Adapt a sidecar tool-call hook to pi's `before_tool` contract (`input` vs
     * `args`, flat `{block, reason}` vs nested `{block: {reason}}`).
     */
    const onToolCall: HookAdapters["onToolCall"] = (hook) =>
        harness.hooks.on("before_tool", async (event, context) => {
            const signal = (context as { abortSignal?: AbortSignal } | undefined)?.abortSignal;
            const result = await hook({
                type: "tool_call",
                toolCallId: event.toolCallId,
                toolName: event.toolName,
                input: event.args,
                ...(signal === undefined ? {} : { signal }),
            });
            if (result?.block !== true) return undefined;
            return { block: { reason: result.reason ?? "blocked" } };
        });

    /**
     * Adapt a sidecar tool-result hook to pi's `after_tool` contract.
     */
    const onToolResult: HookAdapters["onToolResult"] = (hook) =>
        harness.hooks.on("after_tool", async (event) => {
            const result = await hook(
                {
                    type: "tool_result",
                    toolCallId: event.toolCallId,
                    toolName: event.toolName,
                    input: event.args,
                    content: event.content as ToolResultEvent["content"],
                    details: event.details,
                    isError: event.isError,
                    ...(event.usage === undefined ? {} : { usage: event.usage }),
                },
                event.runId,
            );
            if (result === undefined) return undefined;
            return {
                ...(result.content === undefined
                    ? {}
                    : { content: result.content as AgentToolResult<unknown>["content"] }),
                ...(result.details === undefined ? {} : { details: result.details as JsonValue }),
                ...(result.isError === undefined ? {} : { isError: result.isError }),
                ...(result.usage === undefined ? {} : { usage: result.usage }),
                ...(result.terminate === undefined ? {} : { terminate: result.terminate }),
            };
        });

    return { onContext, onToolCall, onToolResult };
}

function wireProtocolContextHooks(
    opts: HookWiringOptions,
    onContext: HookAdapters["onContext"],
): { disposers: Array<() => void>; skillReinjector?: SkillReinjectorHandle } {
    const disposers: Array<() => void> = [];
    let skillReinjector: SkillReinjectorHandle | undefined;

    // 1. strip `drop` policy tags before LLM conversion
    disposers.push(onContext(buildDropPolicyContextHook()));
    // 2. append `<instructions>` (CLAUDE.md) when missing or changed unless the
    // caller already embedded them in the system prompt (e.g. prepareChildAttach).
    if (!opts.instructionsInSystemPrompt) {
        disposers.push(
            onContext(
                buildInstructionsContextHook({
                    cwd: opts.cwd,
                    sources: opts.configSources,
                    getConfig: opts.getInstructionsConfig ?? (() => undefined),
                }),
            ),
        );
    }
    // 3a. append `<associated_workspaces>` and `<artifact_staging>`
    if (opts.getAssociatedRoots || opts.getAssociatedWorkspacesContext) {
        disposers.push(
            onContext(
                buildAssociatedWorkspacesContextHook({
                    getRoots: opts.getAssociatedRoots,
                    getContext: opts.getAssociatedWorkspacesContext,
                }),
            ),
        );
    }
    if (opts.getArtifactStagingDir) {
        disposers.push(onContext(buildArtifactStagingContextHook(opts.getArtifactStagingDir)));
    }
    // 3b. append `<im_channel>`, `<im_reply_guidance>`, and `<bot_group>`
    if (opts.getImChannelContext) {
        disposers.push(onContext(buildImChannelContextHook(opts.getImChannelContext)));
    }
    if (opts.getImReplyGuidance) {
        disposers.push(onContext(buildImReplyGuidanceContextHook(opts.getImReplyGuidance)));
    }
    disposers.push(onContext(buildBotGroupContextHook()));
    // 4. append `<reply_language>` whenever getUiLocale() returns a value.
    if (opts.getUiLocale) {
        disposers.push(onContext(buildReplyLanguageContextHook(opts.getUiLocale)));
    }
    // 5. strip signature-bearing ThinkingContent blocks when thinkingLevel === "off"
    disposers.push(onContext(buildStripThinkingContextHook(opts.getThinkingLevel)));
    // 6. plan mode directive
    const getActiveTasksState = opts.getActiveTasksState;
    if (getActiveTasksState) {
        disposers.push(onContext(buildPlanModeContextHook(() => getActiveTasksState().planState)));
    }
    // 7. skill body reinjection: drain pending queue + restore compacted-away skill bodies
    const getSkills = opts.getSkills;
    if (getSkills) {
        const { hook, handle } = buildSkillReinjector({
            get skills() {
                return getSkills();
            },
        });
        disposers.push(onContext(hook));
        skillReinjector = handle;
    }

    return { disposers, skillReinjector };
}

function wireCompactionHooks(
    harness: AgentHarness<ExecutionToolContext>,
    lane: AgentLane,
    opts: HookWiringOptions,
    skillReinjector: SkillReinjectorHandle | undefined,
): {
    disposers: Array<() => void>;
    compactionReminderHook: ReturnType<typeof buildCompactionReminderHook>["hook"];
} {
    const disposers: Array<() => void> = [];
    const compactionReminder = buildCompactionReminderHook();
    const pinAwareCompact = buildPinAwareCompactHook({
        models: opts.models,
        getModel: () => lane.getModel(harnessContext),
        getRetryPolicy: () => harness.getRetryPolicy(harnessContext),
        pinOnceConsumer: opts.pinOnceConsumer,
        isSkillFreshlyInvoked: (name) => skillReinjector?.isFreshlyInvoked?.(name) ?? false,
        getRetiringSkills: () => skillReinjector?.getRetiringSkills?.() ?? [],
    });
    disposers.push(
        harness.hooks.on("before_compaction", async (event) => {
            const result = await pinAwareCompact(event);
            if (result && "compaction" in result) {
                compactionReminder.notify();
            }
            return result;
        }),
    );
    if (skillReinjector) {
        const reinjector = skillReinjector;
        disposers.push(
            harness.events.on("compaction_end", (event) => {
                if (event.status === "completed") reinjector.onCompaction?.();
            }),
        );
    }
    return { disposers, compactionReminderHook: compactionReminder.hook };
}

function wireTailContextHooks(
    opts: HookWiringOptions,
    onContext: HookAdapters["onContext"],
    compactionReminderHook: ReturnType<typeof buildCompactionReminderHook>["hook"],
): Array<() => void> {
    const disposers: Array<() => void> = [];

    if (opts.memoryStore) {
        disposers.push(onContext(buildMemoryContextHook(opts.memoryStore)));
    }
    if (opts.getActiveTasksState) {
        const getState = opts.getActiveTasksState;
        disposers.push(onContext(buildActiveTasksContextHook(getState)));
        disposers.push(onContext(buildTodoWriteReminderContextHook(() => getState().store)));
    }
    if (opts.getSubagentBudget) {
        disposers.push(onContext(buildSubagentBudgetContextHook(opts.getSubagentBudget)));
    }

    const extCtxHooks = opts.extensionContextHooks ?? { builtins: [], external: [] };
    const allExtCtxHooks = [
        ...extCtxHooks.builtins.map((h) => wrapContextHook(h, "ext-builtin")),
        ...extCtxHooks.external.map((h) => wrapContextHook(h, "ext-external")),
    ];
    for (const wrapped of allExtCtxHooks) {
        disposers.push(onContext(wrapped));
    }

    if (opts.getArtifactOutputDir) {
        disposers.push(onContext(buildArtifactOutputContextHook(opts.getArtifactOutputDir)));
    }
    disposers.push(onContext(buildEnvContextHook()));
    disposers.push(onContext(compactionReminderHook));
    // Registered LAST so all protocol, task, and extension tail tags share
    // one framing header per source instead of emitting 6-10 user messages.
    disposers.push(onContext(buildCoalesceTailTagsContextHook()));

    return disposers;
}

function wireToolCallHooks(
    harness: AgentHarness<ExecutionToolContext>,
    opts: HookWiringOptions,
    onToolCall: HookAdapters["onToolCall"],
): Array<() => void> {
    const disposers: Array<() => void> = [];
    // before_tool fails CLOSED: a gatekeeper hook that hangs or throws blocks
    // the tool call instead of silently allowing it.
    for (const hook of opts.extensionToolCallHooks ?? []) {
        disposers.push(
            onToolCall(
                wrapHook(hook, "tool_call", () => ({
                    block: true,
                    reason: "tool_call hook failed or timed out; blocking to fail closed",
                })),
            ),
        );
    }
    const getActiveTasksState = opts.getActiveTasksState;
    if (opts.mutationGateRoot && getActiveTasksState) {
        const checkpoints = opts.checkpointManager;
        const gate = createMutationGateHook({
            root: opts.mutationGateRoot,
            resolveExtensionFileAccess: opts.resolveExtensionFileAccess,
            extraWriteRoots: opts.mutationGateExtraWriteRoots,
            acpProtectedAgentsDir: opts.mutationGateAcpProtectedAgentsDir,
            planSafeWriteRoots: opts.mutationGatePlanSafeWriteRoots,
            getAssociatedRoots: opts.getMutationGateAssociatedRoots,
            readRoots: opts.mutationGateReadRoots,
            getPlanState: () => getActiveTasksState().planState,
            requestPlanWriteApproval: opts.requestPlanWriteApproval,
            resolveUnattendedMode: opts.resolveUnattendedMode,
            captureBeforeWrite: checkpoints
                ? (path) => checkpoints.captureBeforeWrite(path)
                : undefined,
            onSnapshotFailure: (path, reason) => {
                log.error(`checkpoint snapshot failed for ${path}: ${reason}`);
            },
            isKnownReadOnly: async (toolName) => {
                const tools = await harness.getTools(harnessContext);
                return tools.find((t) => t.name === toolName)?.taco?.mutates === false;
            },
            isAllowedInReadOnlyTurn: async (toolName, input) => {
                if (toolName === "botSendMessage" || toolName === "botSendToGroup") {
                    return true;
                }
                if (toolName === "agent" || toolName === "chatToAgent") {
                    const tools = await harness.getTools(harnessContext);
                    return tools.some((t) => t.name === toolName);
                }
                if (toolName === "skill") {
                    const requested = typeof input.skill === "string" ? input.skill : "";
                    const skill = opts.getSkills?.().find((s) => s.name === requested);
                    if (!skill) return true;
                    const runAs = readSkillFrontmatter(skill.filePath).runAs ?? "inline";
                    if (runAs !== "subagent") return true;
                    const tools = await harness.getTools(harnessContext);
                    return tools.some((t) => t.name === "agent");
                }
                return false;
            },
        });
        disposers.push(
            onToolCall(
                wrapHook(
                    gate,
                    "mutation-gate",
                    () => ({
                        block: true,
                        reason: "mutation gate failed or timed out; blocking to fail closed",
                    }),
                    {
                        timeoutMs: opts.requestPlanWriteApproval
                            ? PLAN_WRITE_APPROVAL_HOOK_TIMEOUT_MS
                            : undefined,
                    },
                ),
            ),
        );
    }
    return disposers;
}

function wireToolResultHooks(
    harness: AgentHarness<ExecutionToolContext>,
    lane: AgentLane,
    opts: HookWiringOptions,
    onToolResult: HookAdapters["onToolResult"],
): Array<() => void> {
    const disposers: Array<() => void> = [];

    // Bridge agent failure details through the explicit patch channel before extensions run.
    disposers.push(
        harness.hooks.on("after_tool", (event) => {
            if (event.toolName !== "agent") return undefined;
            const details = event.details;
            if (
                details !== null &&
                typeof details === "object" &&
                !Array.isArray(details) &&
                (details.status === "error" || details.status === "aborted")
            ) {
                return { isError: true };
            }
            return undefined;
        }),
    );

    const extToolResultHooks = opts.extensionToolResultHooks ?? { builtins: [], external: [] };
    const runScoped = extToolResultHooks.runScopedBuiltins ?? [];
    if (runScoped.length > 0) {
        let run: { id: string; enabled: boolean[] } | undefined;
        disposers.push(
            harness.hooks.on("before_drive", (event) => {
                if (
                    event.lane === lane.name &&
                    event.operation === "run" &&
                    run?.id !== event.runId
                ) {
                    run = { id: event.runId, enabled: runScoped.map((entry) => entry.isEnabled()) };
                }
            }),
        );
        runScoped.forEach(({ hook }, index) => {
            const wrapped = wrapHook(hook, "tool_result:builtin");
            disposers.push(
                onToolResult((event, runId) =>
                    run?.id === runId && run.enabled[index] ? wrapped(event) : undefined,
                ),
            );
        });
    }
    for (const hook of extToolResultHooks.builtins) {
        disposers.push(onToolResult(wrapHook(hook, "tool_result:builtin")));
    }
    for (const hook of extToolResultHooks.external) {
        disposers.push(onToolResult(wrapHook(hook, "tool_result:external")));
    }
    // Registered last so nothing after it can re-inflate the tool result.
    disposers.push(
        onToolResult((event) => {
            const orig = measureToolResult(event);
            const patch = capToolResult(event);
            if (patch || orig.cjkEstTokens >= 10_000) {
                const capped = patch?.content
                    ? measureToolResult({ content: patch.content })
                    : orig;
                log.info("tool_result size", {
                    toolName: event.toolName,
                    origChars: orig.chars,
                    cappedChars: capped.chars,
                    charsDiv4Tokens: orig.charsDiv4Tokens,
                    cjkEstTokens: orig.cjkEstTokens,
                    capped: Boolean(patch),
                });
            }
            return patch;
        }),
    );

    return disposers;
}

const RESPONSE_DIAG_RATIO_THRESHOLD = 0.85;
const RESPONSE_DIAG_OVERCOUNT_RATIO = 1.8;
const RESPONSE_DIAG_ERROR_PREVIEW_CHARS = 200;

/**
 * Read-only diagnostics for anomalous responses (errors, length stops, context
 * overflow, high window pressure, or usage/estimate divergence).
 */
function wireResponseDiagnosticsHooks(
    harness: AgentHarness<ExecutionToolContext>,
    opts: HookWiringOptions,
): Array<() => void> {
    let lastRequestContext: { messages: AgentMessage[]; systemPrompt: string } | undefined;

    const offTransform = harness.hooks.on("transform_context", (event) => {
        lastRequestContext = { messages: event.messages, systemPrompt: event.systemPrompt };
        return undefined;
    });

    const offResponse = harness.hooks.on("after_response", (event) => {
        try {
            const msg = event.message;
            const usage = msg.usage;
            const resolvedModel =
                typeof opts.models?.getModel === "function"
                    ? opts.models.getModel(msg.provider, msg.model)
                    : undefined;
            const contextWindow =
                resolvedModel &&
                "contextWindow" in resolvedModel &&
                typeof resolvedModel.contextWindow === "number"
                    ? resolvedModel.contextWindow
                    : 0;
            const input = usage?.input ?? 0;
            const output = usage?.output ?? 0;
            const cacheRead = usage?.cacheRead ?? 0;
            const cacheWrite = usage?.cacheWrite ?? 0;
            const totalTokens = usage?.totalTokens || input + output + cacheRead + cacheWrite;
            const usageRatio = contextWindow > 0 ? totalTokens / contextWindow : 0;
            const overflow = isContextOverflow(msg, contextWindow > 0 ? contextWindow : undefined);

            const shouldLog =
                msg.stopReason === "error" ||
                msg.stopReason === "length" ||
                overflow ||
                usageRatio > RESPONSE_DIAG_RATIO_THRESHOLD ||
                (cacheRead > 0 && input >= cacheRead && usageRatio > 0.5);
            if (!shouldLog) return undefined;

            let localCjkEstTokens = 0;
            if (lastRequestContext) {
                if (lastRequestContext.systemPrompt) {
                    localCjkEstTokens += estimateCjkAwareStringTokens(
                        lastRequestContext.systemPrompt,
                    );
                }
                for (const m of lastRequestContext.messages) {
                    localCjkEstTokens += estimateCjkAwareMessageTokens(m);
                }
            }

            let errorPreview: string | undefined;
            if (msg.errorMessage) {
                const [scrubbed] = redactString(msg.errorMessage);
                errorPreview =
                    scrubbed.length > RESPONSE_DIAG_ERROR_PREVIEW_CHARS
                        ? `${scrubbed.slice(0, RESPONSE_DIAG_ERROR_PREVIEW_CHARS)}…`
                        : scrubbed;
            }

            const hint =
                localCjkEstTokens > 0 &&
                totalTokens / localCjkEstTokens > RESPONSE_DIAG_OVERCOUNT_RATIO &&
                cacheRead > 0 &&
                input >= cacheRead
                    ? "provider_usage_exceeds_local_estimate"
                    : undefined;

            log.warn("response diagnostic", {
                provider: msg.provider,
                modelId: msg.model,
                api: msg.api,
                ...(event.status === undefined ? {} : { status: event.status }),
                stopReason: msg.stopReason,
                ...(msg.rawStopReason === undefined ? {} : { rawStopReason: msg.rawStopReason }),
                input,
                output,
                cacheRead,
                cacheWrite,
                totalTokens,
                contextWindow,
                usageRatio: Number(usageRatio.toFixed(3)),
                localCjkEstTokens,
                overflow,
                ...(hint ? { hint } : {}),
                ...(errorPreview ? { errorPreview } : {}),
            });
        } catch (e) {
            log.debug("response diagnostic hook failed:", e);
        }
        return undefined;
    });

    return [offTransform, offResponse];
}

function wirePayloadHooks(
    harness: AgentHarness<ExecutionToolContext>,
    opts: HookWiringOptions,
): Array<() => void> {
    const disposers: Array<() => void> = [];

    disposers.push(
        harness.hooks.on("before_payload", (event) => {
            const key = opts.fingerprintKey ?? event.lane;
            recordPromptCacheFingerprint(key, event.payload);
            return undefined;
        }),
    );

    // Debug hook (gated by TACO_DEBUG_LLM_PAYLOAD=1): writes single-line
    // redacted `[taco:llm]` records directly to stderr for the desktop Debug panel.
    if (process.env.TACO_DEBUG_LLM_PAYLOAD) {
        disposers.push(
            harness.hooks.on("before_payload", (event) => {
                const payload = event.payload as {
                    system?: string | unknown[];
                    messages?: Array<{ role: string; content: string | unknown[] }>;
                };
                const fold = (s: string): string => s.replace(/\r/g, "\\r").replace(/\n/g, "\\n");
                const render = (c: string | unknown[]): string => {
                    const raw = typeof c === "string" ? c : JSON.stringify(c);
                    const capped = raw.length > 2000 ? `${raw.slice(0, 2000)}…` : raw;
                    const [scrubbed] = redactString(capped);
                    return fold(scrubbed);
                };
                const dump = (s: string): void => {
                    process.stderr.write(`[taco:llm] ${s}\n`);
                };
                dump("=== payload to model ===");
                if (payload.system !== undefined) {
                    dump(`[system] ${render(payload.system)}`);
                }
                for (const [i, msg] of (payload.messages ?? []).entries()) {
                    dump(`[${i}] ${msg.role}: ${render(msg.content)}`);
                }
                return undefined;
            }),
        );
    }

    return disposers;
}

export async function wireHarnessHooks(
    harness: AgentHarness<ExecutionToolContext>,
    lane: AgentLane,
    opts: HookWiringOptions,
): Promise<WireHarnessResult> {
    const adapters = createHookAdapters(harness);
    const protocol = wireProtocolContextHooks(opts, adapters.onContext);
    const compaction = wireCompactionHooks(harness, lane, opts, protocol.skillReinjector);
    const disposers: Array<() => void> = [
        ...protocol.disposers,
        ...compaction.disposers,
        ...wireTailContextHooks(opts, adapters.onContext, compaction.compactionReminderHook),
        ...wireToolCallHooks(harness, opts, adapters.onToolCall),
        ...wireToolResultHooks(harness, lane, opts, adapters.onToolResult),
        ...wireResponseDiagnosticsHooks(harness, opts),
        ...wirePayloadHooks(harness, opts),
    ];

    return {
        unsubscribe: () => {
            for (const off of disposers) off();
        },
        skillReinjector: protocol.skillReinjector,
    };
}
