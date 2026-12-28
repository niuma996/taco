/**
 * Session tool restoration, initial allowlist reconciliation, live-model
 * fallback, and per-turn toolset refresh helpers for `AttachedSession.create()`.
 */

import type { AgentToolPolicy } from "../../agents/filterTools.ts";
import { harnessContext } from "../../lib/harnessContext.ts";
import { createLogger } from "../../lib/logger.ts";
import { createAddToolsTool } from "../../tools/addTools.ts";
import type { TacoToolContext, TacoToolContextBase } from "../../tools/context.ts";
import { isFsToolDenied } from "../../tools/fileAccess.ts";
import type { TacoTool } from "../../tools/index.ts";
import type { AgentHarness, AgentLane, Api, Model, Models, Session } from "../pi/types.ts";
import { laneConfig, value } from "../pi/values.ts";
import { MAIN_BRANCH } from "../session/sessionBranch.ts";
import { type DeferredToolRegistry, loadToolCandidate } from "./deferredToolRegistry.ts";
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

const log = createLogger("attachedSession");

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

export interface AssembleInitialToolsArgs {
    readonly session: Session;
    readonly tools: TacoTool[];
    readonly toolRegistry?: DeferredToolRegistry;
    readonly toolLoadPolicy?: AgentToolPolicy;
    readonly getToolContext: () => TacoToolContextBase;
}

export interface AssembledInitialTools {
    readonly initialTools: TacoTool[];
    readonly toolController: SessionToolController | undefined;
    readonly restored: TacoTool[];
}

export async function assembleInitialTools(
    args: AssembleInitialToolsArgs,
): Promise<AssembledInitialTools> {
    // The session's own tools are resident too: a deferred candidate of
    // the same name can never be loaded, so its declaration must not
    // reach the tool that won.
    args.toolRegistry?.declareResidentToolNames?.([
        ...args.tools.map(({ name }) => name),
        ADD_TOOLS_TOOL_NAME,
    ]);

    if (!args.toolRegistry) {
        return { initialTools: args.tools, toolController: undefined, restored: [] };
    }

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
    const storedConfig = await args.session.getValue(laneConfig(MAIN_BRANCH), harnessContext);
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
    const restored = await controller.restoreTools(
        [
            ...new Set([...persistedActiveNames, ...(await readPendingToolNames(args.session))]),
        ].filter((name) => !residentRestoreNames.has(name)),
    );

    // `addTools` is only worth installing when something is loadable.
    // A read-only profile with no deferred tools in its whitelist would
    // otherwise hold a tool whose every call is refused.
    const loadableDeferred = loadableCandidates(args.toolRegistry.listDeferred(), controller);
    const includeAddTools = args.toolLoadPolicy === undefined || loadableDeferred.length > 0;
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
    const initialTools = [
        ...args.tools,
        ...(includeAddTools ? [addTools] : []),
        ...restored,
        ...alwaysToolMap.values(),
    ];
    return { initialTools, toolController: controller, restored };
}

/**
 * Re-point the lane at a live catalog model when its persisted model identity
 * no longer exists (e.g. extra model renamed, static model hidden, or provider deleted).
 */
export async function ensureLiveLaneModel(args: {
    readonly lane: AgentLane;
    readonly sessionId: string;
    readonly models: Models;
    readonly seedModel: Model<Api>;
}): Promise<void> {
    const laneModel = await args.lane.getModel(harnessContext);
    if (laneModel !== undefined) return;
    // Missing model fallback: prefer same-provider model before catalog first —
    // renamed/hidden model usually keeps provider+endpoint; jumping provider
    // unnecessarily moves endpoint.
    const live =
        args.models.getModel(args.seedModel.provider, args.seedModel.id) ??
        args.models.getModels(args.seedModel.provider)[0] ??
        args.models.getModels()[0];
    if (live === undefined) {
        log.error("session model is gone and the catalog is empty", {
            sessionId: args.sessionId,
            modelId: args.seedModel.id,
            provider: args.seedModel.provider,
        });
        return;
    }
    const { configuredModel } = await args.lane.inspectExecution(harnessContext);
    log.warn("session model is no longer in the catalog — re-pointed", {
        sessionId: args.sessionId,
        was: `${configuredModel.provider}/${configuredModel.modelId}`,
        now: `${live.provider}/${live.id}`,
    });
    await args.lane.setModel({ provider: live.provider, modelId: live.id }, harnessContext);
}

export async function reconcileInitialToolState(args: {
    readonly session: Session;
    readonly harness: AgentHarness<TacoToolContext>;
    readonly lane: AgentLane;
    readonly tools: readonly TacoTool[];
    readonly restored: readonly TacoTool[];
    readonly toolController: SessionToolController | undefined;
    readonly toolRegistry?: DeferredToolRegistry;
    readonly toolLoadPolicy?: AgentToolPolicy;
    readonly getToolContext: () => TacoToolContextBase;
}): Promise<SessionToolState> {
    const resolveExtension = args.toolRegistry?.resolveExtensionFileAccess;
    // Every runtime change to the session's tools goes through this one
    // queue — dynamic loading, per-turn refresh, and attach realignment.
    const toolState = new SessionToolState({
        getTools: () => args.harness.getTools(harnessContext),
        getActiveToolNames: () => args.lane.getActiveTools(harnessContext),
        commitConfiguration: (change) =>
            args.harness.setToolConfiguration(
                {
                    ...(change.tools !== undefined ? { tools: [...change.tools] } : {}),
                    ...(change.systemPrompt !== undefined
                        ? { systemPrompt: change.systemPrompt }
                        : {}),
                    ...(change.activeNames !== undefined
                        ? { activeTools: { [MAIN_BRANCH]: [...change.activeNames] } }
                        : {}),
                },
                harnessContext,
            ),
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
    const toolController = args.toolController;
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
        log.info("pruned tools unavailable in the current process from the persisted allowlist", {
            sessionId: args.session.metadata.id,
            tools: unavailable,
        });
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
            ...args.restored.map((tool) => tool.name),
        ])
    ) {
        log.info("realigned persisted active tools with the workspace toolset", {
            sessionId: args.session.metadata.id,
        });
    }

    // Controller constructed first, bound after: breaks the cycle.
    toolController?.bindHarness(toolState);

    return toolState;
}

export function createPerTurnToolsetRefresher(args: {
    readonly session: Session;
    readonly tools: readonly TacoTool[];
    readonly workspaceTools?: readonly TacoTool[];
    readonly systemPrompt: string;
    readonly toolState: SessionToolState;
    readonly toolController: SessionToolController | undefined;
    readonly toolRegistry?: DeferredToolRegistry;
    readonly getToolContext: () => TacoToolContextBase;
    readonly refreshToolset?: () =>
        | { tools: TacoTool[]; systemPrompt: string }
        | Promise<{ tools: TacoTool[]; systemPrompt: string }>;
}): () => Promise<void> {
    const resolveExtension = args.toolRegistry?.resolveExtensionFileAccess;
    // Per-turn toolset convergence commits tools, active allowlist, and
    // systemPrompt atomically through `harness.setToolConfiguration`. Policy
    // pruning runs for subagents too: their workspace set is deliberately
    // not refreshed, but a loaded dynamic file tool must still be hidden on
    // the next turn after an IM policy revocation.
    const refreshToolset = args.refreshToolset
        ? createToolsetRefresher({
              toolState: args.toolState,
              installed: {
                  tools: args.workspaceTools ?? args.tools,
                  systemPrompt: args.systemPrompt,
              },
              refresh: args.refreshToolset,
          })
        : undefined;

    return async () => {
        await refreshToolset?.();
        const refreshCtx = args.getToolContext();
        const fsDenied = refreshCtx.fsToolsMode ?? refreshCtx.fsToolsDenied === true;
        await pruneDeniedFsTools(args.toolState, fsDenied, resolveExtension);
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
                    args.toolController?.loadRefusal(name) === undefined,
            );
            await alignActiveTools(args.toolState, allowedPersistent);
        }
        // Keep the active-name invariant even if a future dynamic-tool path
        // installs definitions without going through the attach-time prune.
        // A workspace tool retired during this process is remembered the
        // same way, so a later attach retries it.
        const unavailable = await pruneUndefinedTools(args.toolState);
        if (unavailable.length > 0 && args.toolController) {
            await rememberUnavailableTools(args.session, args.toolState, unavailable);
        }
    };
}
