/**
 * toolAssembly — pure functions for tool set assembly.
 * Extracted from WorkspaceRuntime to make "merge builtin + extension tools with dedup" logic
 * testable in isolation without an EventEmitter context.
 */

import type { SessionId } from "@taco-ai/protocol";
import type { ArtifactStore } from "../artifacts/artifactStore.ts";
import type { ImWorkspacePolicy } from "../channels/imWorkspacePolicy.ts";
import { IM_SHELL_TOOL_NAME } from "../channels/virtualWorkspace.ts";
import type { WorkspaceExtensionSet } from "../extensions/index.ts";
import { createLogger } from "../lib/logger.ts";
import type { PermissionBroker } from "../permissions/permissionBroker.ts";
import type { PlanSnapshotPublisher } from "../plan/planPushAdapter.ts";
import type { TaskSnapshotPublisher } from "../tasks/taskPushAdapter.ts";
import {
    isFsToolDenied,
    type ResolveExtensionFileAccess,
    type WorkspaceFileAccess,
} from "../tools/fileAccess.ts";
import type { TacoTool } from "../tools/index.ts";
import { defaultToolsWithTasks } from "../tools/index.ts";
import { createPublishArtifactTool } from "../tools/publishArtifact.ts";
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

/**
 * Apply an IM workspace policy to a fully assembled tool set.
 *
 * Runs LAST, after extension/custom tools have been merged, so a same-named
 * `shell` / `read` / `write` / `edit` / `grep` / `glob` contributed by an
 * extension cannot reintroduce a tool the policy denies. Non-fs tools
 * (agent, skill, todo_write, memory, ask_user) are never removed.
 */
export function filterToolsForImPolicy(
    tools: TacoTool[],
    policy: ImWorkspacePolicy,
    resolveExtension?: ResolveExtensionFileAccess,
): TacoTool[] {
    const fsPolicy = policy.tools.fsTools;
    const denyShell = policy.tools.shell === "deny";
    if (fsPolicy === "allow" && !denyShell) return tools;
    return tools.filter(
        ({ name }) =>
            !(denyShell && name === IM_SHELL_TOOL_NAME) &&
            !isFsToolDenied(name, fsPolicy, resolveExtension),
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
    /** The workspace's extension declarations; see `WorkspaceFileAccess`. */
    fileAccess?: WorkspaceFileAccess;
    isWorktreeAvailable(): boolean;
    artifactStore?: ArtifactStore;
    /** Whether `publishArtifact` may be injected for this workspace (default: true). */
    isPublishArtifactEnabled?: () => boolean;
}

export type WorkspaceToolsBuilder = (
    sessionId: SessionId,
    taskState: SessionTaskState,
) => TacoTool[];

/** One builder for prompt placeholders and real per-session task/plan state. */
export function createWorkspaceToolBuilder(
    options: WorkspaceToolBuilderOptions,
): WorkspaceToolsBuilder {
    const extensionTools = options.extensions?.toolsWithSource() ?? [];
    return (sessionId: SessionId, taskState: SessionTaskState): TacoTool[] => {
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
            );
        const policy = options.resolveImPolicy();
        const artifactStore = options.artifactStore;
        const publishAllowed =
            !options.tools &&
            artifactStore !== undefined &&
            (options.isPublishArtifactEnabled?.() ?? true) &&
            (!policy || policy.executionDir.mode === "per-chat");
        const publish =
            publishAllowed && artifactStore ? createPublishArtifactTool(artifactStore) : undefined;
        const available = publish ? [...base, publish] : base;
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
        const filtered = policy
            ? filterToolsForImPolicy(merged, policy, options.fileAccess?.resolver)
            : merged;
        const worktreeTools = options.isWorktreeAvailable() ? [createWorktreeStartTool()] : [];
        if (worktreeTools.length > 0) {
            options.fileAccess?.addResidentNames(worktreeTools.map(({ name }) => name));
        }
        return orderTools([...filtered, ...worktreeTools]);
    };
}

/** Shared live view for the main and subagent deferred-tool prompt catalogs. */
export function listVisibleDeferredTools(
    registry: DeferredToolRegistry,
    resolveImPolicy: () => ImWorkspacePolicy | undefined,
): { name: string; summary: string }[] {
    const fsToolsPolicy = resolveImPolicy()?.tools.fsTools;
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
    toolsBuilder: WorkspaceToolsBuilder;
} {
    const toolsBuilder = createWorkspaceToolBuilder(options);
    const ephemeralTaskState: SessionTaskState = {
        taskStore: { currentListId: null, lists: new Map() },
        planState: { active: false, currentSlug: null },
        tasksDir: "",
    };
    return {
        tools: toolsBuilder("" as SessionId, ephemeralTaskState),
        toolsBuilder,
    };
}
