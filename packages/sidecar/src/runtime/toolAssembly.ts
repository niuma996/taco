/**
 * toolAssembly — pure functions for tool set assembly.
 * Extracted from WorkspaceRuntime to make "merge builtin + extension tools with dedup" logic
 * testable in isolation without an EventEmitter context.
 */

import type { SessionId } from "@taco-ai/protocol";
import type { ArtifactStore } from "../artifacts/artifactStore.ts";
import { isBotGroupSessionId } from "../bots/botGroupPaths.ts";
import type { ImWorkspacePolicy } from "../channels/imWorkspacePolicy.ts";
import { IM_SHELL_TOOL_NAME } from "../channels/virtualWorkspace.ts";
import type { WorkspaceExtensionSet } from "../extensions/index.ts";
import { createLogger } from "../lib/logger.ts";
import type { PermissionBroker } from "../permissions/permissionBroker.ts";
import type { PlanSnapshotPublisher } from "../plan/planMode.ts";
import type { TaskSnapshotPublisher } from "../tasks/taskPushAdapter.ts";
import { type BotClusterToolBridge, createBotClusterTools } from "../tools/botClusterTools.ts";
import {
    type FsToolsPolicy,
    isFsToolDenied,
    type ResolveExtensionFileAccess,
    type WorkspaceFileAccess,
} from "../tools/fileAccess.ts";
import type { TacoTool } from "../tools/index.ts";
import { defaultToolsWithTasks } from "../tools/index.ts";
import { createPublishArtifactTool } from "../tools/publishArtifact.ts";
import type { ShellSandboxResolver } from "../tools/shellTool.ts";
import { orderTools } from "../tools/toolOrder.ts";
import { createWorktreeStartTool } from "../tools/worktreeStart.ts";
import type { DeferredToolRegistry } from "./harness/deferredToolRegistry.ts";
import type { SessionTaskState } from "./session/sessionTaskState.ts";

const log = createLogger("taco-ext");

/**
 * Append extension tools after builtin tools, with same-named extension tools overriding builtin ones.
 * AgentHarness constructor validates tool name uniqueness — spreading directly triggers a Duplicate error.
 *
 * Handles two kinds of same-name conflict (§4.3 design):
 *   - extension overrides builtin tool → logs one warn: `extension "X" overrode built-in tool "Y"`
 *   - extension vs extension same name (last-registered wins) → already warned at extensionApi.registerTool;
 *     here we only dedupe to the last version, no additional warn
 */
function dedupOverride(
    base: TacoTool[],
    overrides: Array<{ name: string; tool: TacoTool }>,
): TacoTool[] {
    // Dedupe within overrides by name (last-registered wins; registration order = push order)
    const lastByName = new Map<string, { name: string; tool: TacoTool }>();
    for (const o of overrides) lastByName.set(o.tool.name, o);
    const overrideNames = new Set(lastByName.keys());
    // Extension overrides builtin: warn explicitly
    for (const t of base) {
        if (overrideNames.has(t.name)) {
            const winner = lastByName.get(t.name);
            log.warn(`extension "${winner?.name}" overrode built-in tool "${t.name}"`);
        }
    }
    return [
        ...base.filter((t) => !overrideNames.has(t.name)),
        ...[...lastByName.values()].map((e) => e.tool),
    ];
}

/** Session-level subagent tools, filtered by `filterToolsForPolicy` and by `SessionRegistry.attach()`. */
const SUBAGENT_TOOL_NAMES = new Set([
    "agent",
    "chatToAgent",
    "listAgentSessions",
    "botDelegateToWorkspace",
]);

/** Shared tool-access gate consumed by both IM policies and bot policies. */
export interface ToolAccessPolicy {
    readonly fsTools: FsToolsPolicy;
    readonly shell: "allow" | "deny";
    readonly subagents?: "allow" | "deny";
}

export function toolBlockedReason(
    name: string,
    policy: ToolAccessPolicy | undefined,
    resolveExtension?: ResolveExtensionFileAccess,
): string | undefined {
    if (!policy) return undefined;
    if (policy.shell === "deny" && name === IM_SHELL_TOOL_NAME) {
        return "policy:shell-denied";
    }
    if (policy.subagents === "deny" && SUBAGENT_TOOL_NAMES.has(name)) {
        return "policy:subagents-denied";
    }
    if (isFsToolDenied(name, policy.fsTools, resolveExtension)) {
        return policy.fsTools === "read-only" ? "policy:fs-read-only" : "policy:fs-denied";
    }
    return undefined;
}

/**
 * Apply a tool-access policy to a fully assembled tool set.
 *
 * Runs LAST, after extension/custom tools have been merged, so a same-named
 * `shell` / `read` / `write` / `edit` / `grep` / `glob` contributed by an
 * extension cannot reintroduce a tool the policy denies.
 */
export function filterToolsForPolicy(
    tools: TacoTool[],
    policy: ToolAccessPolicy,
    resolveExtension?: ResolveExtensionFileAccess,
): TacoTool[] {
    const fsPolicy = policy.fsTools;
    const denyShell = policy.shell === "deny";
    const denySubagents = policy.subagents === "deny";
    if (
        (fsPolicy === undefined || fsPolicy === false || fsPolicy === "allow") &&
        !denyShell &&
        !denySubagents
    ) {
        return tools;
    }
    return tools.filter(
        ({ name }) => toolBlockedReason(name, policy, resolveExtension) === undefined,
    );
}

/** Apply an IM workspace policy to a fully assembled tool set. */
export function filterToolsForImPolicy(
    tools: TacoTool[],
    policy: ImWorkspacePolicy,
    resolveExtension?: ResolveExtensionFileAccess,
): TacoTool[] {
    return filterToolsForPolicy(
        tools,
        { fsTools: policy.tools.fsTools, shell: policy.tools.shell },
        resolveExtension,
    );
}

export interface WorkspaceToolBuilderOptions {
    tools?: TacoTool[];
    executionCwd: string;
    taskAdapter: TaskSnapshotPublisher;
    planAdapter: PlanSnapshotPublisher;
    permissionBroker: PermissionBroker;
    extensions?: Readonly<WorkspaceExtensionSet>;
    resolveImPolicy(): ImWorkspacePolicy | undefined;
    /** Optional unified tool policy (used by bots; falls back to `resolveImPolicy`). */
    resolveToolPolicy?: () => ToolAccessPolicy | undefined;
    /** Bot cluster communication bridge; when present, injects the 5 bot cluster tools. */
    botClusterBridge?: BotClusterToolBridge;
    /** The workspace's extension declarations; see `WorkspaceFileAccess`. */
    fileAccess?: WorkspaceFileAccess;
    isWorktreeAvailable(): boolean;
    artifactStore?: ArtifactStore;
    /** Whether `publishArtifact` may be injected for this workspace (default: true). */
    isPublishArtifactEnabled?: () => boolean;
    /** Builds the per-session OS sandbox policy resolver for the shell tool. */
    createSessionSandboxResolver?: (args: {
        sessionId: SessionId;
        isPlanActive: () => boolean;
        hasPublishArtifact: () => boolean;
    }) => ShellSandboxResolver;
}

export type WorkspaceToolsBuilder = (
    sessionId: SessionId,
    taskState: SessionTaskState,
) => AssembledToolSet;

/**
 * One assembled tool set: what the model may call, and what the access
 * policy took away.
 *
 * The two halves are computed in a single pass over the merged tool set, so a
 * listing can show a denied built-in without re-running the assembly (which
 * mutates resident-access state as it merges).
 */
interface AssembledToolSet {
    /** The tools the model may call. */
    readonly tools: TacoTool[];
    /**
     * The built-in tools the access policy removed. The model cannot call
     * them, but a listing must still show them: a policy that hides a tool is
     * indistinguishable from a tool that never existed.
     */
    readonly policyBlocked: TacoTool[];
}

/** One builder for prompt placeholders and real per-session task/plan state. */
export function createWorkspaceToolBuilder(
    options: WorkspaceToolBuilderOptions,
): WorkspaceToolsBuilder {
    const extensionTools = options.extensions?.toolsWithSource() ?? [];
    return (sessionId: SessionId, taskState: SessionTaskState): AssembledToolSet => {
        const policy = options.resolveImPolicy();
        const toolPolicy: ToolAccessPolicy | undefined =
            options.resolveToolPolicy?.() ??
            (policy ? { fsTools: policy.tools.fsTools, shell: policy.tools.shell } : undefined);
        const artifactStore = options.artifactStore;
        const publishAllowed =
            !options.tools &&
            artifactStore !== undefined &&
            (options.isPublishArtifactEnabled?.() ?? true) &&
            (!policy || policy.executionDir.mode === "per-chat") &&
            (!toolPolicy ||
                toolPolicy.fsTools === undefined ||
                toolPolicy.fsTools === false ||
                toolPolicy.fsTools === "allow");
        const resolveSandbox = options.createSessionSandboxResolver?.({
            sessionId,
            isPlanActive: () => taskState.planState.active,
            hasPublishArtifact: () => publishAllowed && artifactStore !== undefined,
        });
        const base =
            options.tools ??
            defaultToolsWithTasks(
                taskState.taskStore,
                taskState.tasksDir,
                taskState.planState,
                options.executionCwd,
                options.taskAdapter,
                options.planAdapter,
                sessionId,
                options.permissionBroker,
                undefined,
                options.artifactStore,
                resolveSandbox,
            );
        const publish =
            publishAllowed && artifactStore ? createPublishArtifactTool(artifactStore) : undefined;
        const isBotGroupSession = isBotGroupSessionId(sessionId);
        const botTools =
            !options.tools && options.botClusterBridge
                ? createBotClusterTools(options.botClusterBridge, {
                      includeGroupTurnTools: isBotGroupSession,
                  })
                : [];
        const available = [...base, ...(publish ? [publish] : []), ...botTools];
        const merged =
            extensionTools.length > 0 ? dedupOverride(available, extensionTools) : available;
        // The resident set owns these names: an extension tool that overrides
        // a built-in one keeps the built-in declaration, and a deferred
        // candidate of the same name can never be loaded — so its
        // declaration must not reach the tool that won.
        options.fileAccess?.addResidentNames(merged.map(({ name }) => name));
        // A registration without a declaration does not withdraw the
        // declaration another extension made for the same name: the metadata
        // is safety information, and only its owner may withdraw it.
        for (const entry of extensionTools) {
            if (entry.fileAccess) {
                options.fileAccess?.setResidentAccess(
                    entry.tool.name,
                    entry.fileAccess,
                    entry.name,
                );
            } else {
                options.fileAccess?.withdrawResidentAccess(entry.tool.name, entry.name);
            }
        }
        const allowedByPolicy = toolPolicy
            ? filterToolsForPolicy(merged, toolPolicy, options.fileAccess?.resolver)
            : merged;
        const allowedNames = new Set(allowedByPolicy.map(({ name }) => name));
        const blockedByPolicy = toolPolicy
            ? merged.filter(({ name }) => !allowedNames.has(name))
            : [];
        // Background bot group turns have no interactive askUser modal; strip it so
        // group turns cannot stall waiting for a UI response that will never arrive.
        // The strip is not a policy denial, so it happens before the partition:
        // a stripped tool must stay out of the listing, not reappear as blocked.
        const offered = isBotGroupSession
            ? allowedByPolicy.filter((tool) => tool.name !== "askUser")
            : allowedByPolicy;
        const policyBlocked = isBotGroupSession
            ? blockedByPolicy.filter((tool) => tool.name !== "askUser")
            : blockedByPolicy;
        const worktreeTools = options.isWorktreeAvailable() ? [createWorktreeStartTool()] : [];
        if (worktreeTools.length > 0) {
            options.fileAccess?.addResidentNames(worktreeTools.map(({ name }) => name));
        }
        return {
            tools: orderTools([...offered, ...worktreeTools]),
            policyBlocked: orderTools(policyBlocked),
        };
    };
}

/** Shared live view for the main and subagent deferred-tool prompt catalogs. */
export function listVisibleDeferredTools(
    registry: DeferredToolRegistry,
    resolvePolicy: () => ImWorkspacePolicy | ToolAccessPolicy | undefined,
): { name: string; summary: string }[] {
    const resolved = resolvePolicy();
    const fsToolsPolicy = resolved
        ? "tools" in resolved
            ? resolved.tools.fsTools
            : resolved.fsTools
        : undefined;
    return registry
        .listDeferred()
        .filter(
            (candidate) =>
                !isFsToolDenied(candidate.name, fsToolsPolicy, registry.resolveExtensionFileAccess),
        )
        .map((candidate) => ({ name: candidate.name, summary: candidate.summary }));
}

/** Workspace-level tools are prompt/filter inputs and must not mutate task state. */
export function assembleWorkspaceTools(options: WorkspaceToolBuilderOptions): {
    tools: TacoTool[];
    policyBlocked: TacoTool[];
    toolsBuilder: WorkspaceToolsBuilder;
} {
    const toolsBuilder = createWorkspaceToolBuilder(options);
    const ephemeralTaskState: SessionTaskState = {
        taskStore: { currentListId: null, lists: new Map() },
        planState: { active: false, currentSlug: null },
        tasksDir: "",
    };
    const assembled = toolsBuilder("" as SessionId, ephemeralTaskState);
    return {
        tools: assembled.tools,
        policyBlocked: assembled.policyBlocked,
        toolsBuilder,
    };
}
