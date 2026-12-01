/** Construction inputs and dependency composition for WorkspaceRuntime. */
import { execFileSync } from "node:child_process";
import { resolve } from "node:path";
import type {
    InstructionsConfig,
    RpcMethodName,
    RpcMethodParams,
    RpcMethodResult,
    RpcRequest,
    RpcResponse,
    WorkspaceId,
} from "@taco-ai/protocol";
import { asWorkspaceId } from "@taco-ai/protocol";
import { writeCapability } from "../agents/filterTools.ts";
import type { AgentDefinition } from "../agents/types.ts";
import type { ImWorkspacePolicy } from "../channels/imWorkspacePolicy.ts";
import { readGlobalConfig, validateCommandPermissions } from "../config/config.ts";
import { renderInstructionBlock, resolveInstructions } from "../config/instructions.ts";
import type { WorkspaceConfigSources } from "../config/workspaceConfigSources.ts";
import type { WorkspaceExtensionSet } from "../extensions/index.ts";
import { createLogger } from "../lib/logger.ts";
import {
    buildLayeredMemoryBlock,
    prepareMemorySources,
    resolveMemorySources,
} from "../memory/sources.ts";
import type { MemoryContextSource, MemoryStore } from "../memory/types.ts";
import { PermissionBroker, type PermissionBrokerOptions } from "../permissions/permissionBroker.ts";
import {
    formatAgentsForSystemPrompt,
    formatDeferredToolsForSystemPrompt,
} from "../prompts/formatCatalogForSystemPrompt.ts";
import {
    buildSystemPrompt,
    type EnvironmentContext,
    formatSkillsForSystemPrompt,
    projectContextForPrompt,
    type SystemPromptContributor,
} from "../prompts/index.ts";
import type { TacoSkill } from "../skills/tacoSkill.ts";
import type { SelfRpcCall, TacoToolContextBase } from "../tools/context.ts";
import type { ResolveExtensionFileAccess, WorkspaceFileAccess } from "../tools/fileAccess.ts";
import type { TacoTool } from "../tools/index.ts";
import { orderTools } from "../tools/toolOrder.ts";
import { buildWorktreeGuidance } from "../worktree/capability.ts";
import type { WorktreeStart } from "../worktree/handoff.ts";
import {
    CompositeDeferredToolRegistry,
    type DeferredToolRegistry,
} from "./harness/deferredToolRegistry.ts";
import type { NodeExecutionEnv } from "./pi/node.ts";
import type { Api, Model } from "./pi/types.ts";

const log = createLogger("workspace");

interface WorkspacePromptSnapshots {
    readonly baseContributors: readonly SystemPromptContributor[];
    readonly modelIdentity?: string;
    readonly projectContext: string;
    readonly environmentContext: EnvironmentContext;
}

interface PromptSnapshotOptions {
    executionCwd: string;
    projectRoot: string;
    isIm: boolean;
    defaultModel?: Model<Api>;
    systemPrompt?: string;
    extensions?: Readonly<WorkspaceExtensionSet>;
}

/** Capture only inputs whose lifecycle is the workspace, never a hot refresh. */
function assembleWorkspacePromptSnapshots(
    options: PromptSnapshotOptions,
): WorkspacePromptSnapshots {
    const baseContributors: SystemPromptContributor[] = [];
    if (options.systemPrompt) baseContributors.push({ append: options.systemPrompt });
    baseContributors.push(...(options.extensions?.systemPromptContributors() ?? []));
    let projectContext = "";
    try {
        projectContext = projectContextForPrompt({
            cwd: options.executionCwd,
            hideCwd: options.isIm,
        });
    } catch (error) {
        log.warn(
            `failed to read .gitignore for system prompt: ${error instanceof Error ? error.message : String(error)}`,
        );
    }
    return {
        baseContributors,
        modelIdentity: options.defaultModel
            ? `${options.defaultModel.provider}/${options.defaultModel.id}`
            : undefined,
        projectContext,
        environmentContext: {
            cwd: options.executionCwd,
            ...(!options.isIm && resolve(options.executionCwd) !== resolve(options.projectRoot)
                ? { projectRoot: options.projectRoot, isWorktree: true }
                : {}),
            platform: process.platform,
            shell: process.platform === "win32" ? "powershell" : (process.env.SHELL ?? "unknown"),
            ...probeGitEnvironment(options.executionCwd),
        },
    };
}

interface PromptRendererOptions {
    snapshots: WorkspacePromptSnapshots;
    productName: string;
    hideWorkspacePath: boolean;
    getTools(): readonly TacoTool[];
    getWorktreeAvailable(): boolean;
    getAgentCatalog(): readonly AgentDefinition[];
    resolveExtensionFileAccess?: ResolveExtensionFileAccess;
    getDeferredToolCatalog(): readonly { name: string; summary: string }[];
}

export interface WorkspacePromptAssembly extends WorkspacePromptSnapshots {
    render(skills: readonly TacoSkill[]): string;
}

export type WorkspacePromptAssemblyOptions = PromptSnapshotOptions &
    Omit<PromptRendererOptions, "snapshots">;

/** One owner for construction snapshots and the renderer that consumes them. */
export function createWorkspacePromptAssembly(
    options: WorkspacePromptAssemblyOptions,
): WorkspacePromptAssembly {
    const snapshots = assembleWorkspacePromptSnapshots(options);
    return {
        ...snapshots,
        render: createWorkspacePromptRenderer({ ...options, snapshots }),
    };
}

/** Render against live tools/catalogs without repeating startup filesystem probes. */
function createWorkspacePromptRenderer(
    options: PromptRendererOptions,
): (skills: readonly TacoSkill[]) => string {
    const { snapshots } = options;
    return (skills) => {
        const tools = options.getTools();
        const contributors = [...snapshots.baseContributors];
        if (options.getWorktreeAvailable()) contributors.push({ append: buildWorktreeGuidance() });
        const toolNames = new Set(tools.map((tool) => tool.name));
        const skillsPrompt = formatSkillsForSystemPrompt([...skills], {
            // Absolute skill locations are not useful or safe for a read-only channel.
            includeLocation: toolNames.has("read") || toolNames.has("shell"),
        });
        if (skillsPrompt) contributors.push({ append: skillsPrompt, requires: ["skills"] });
        const deferredPrompt = formatDeferredToolsForSystemPrompt(options.getDeferredToolCatalog());
        if (deferredPrompt) contributors.push({ append: deferredPrompt });
        const agentsPrompt = formatAgentsForSystemPrompt(
            options.getAgentCatalog().map((agent) => ({
                agentType: agent.agentType,
                description: agent.description,
                whenToUse: agent.whenToUse,
                context: agent.context,
                readOnly: isReadOnlyProfile(agent, options.resolveExtensionFileAccess),
            })),
        );
        if (agentsPrompt) contributors.push({ append: agentsPrompt });
        return buildSystemPrompt({
            tools: orderTools(tools),
            modelIdentity: snapshots.modelIdentity,
            projectContext: snapshots.projectContext,
            environmentContext: snapshots.environmentContext,
            productName: options.productName,
            contributors: contributors.length > 0 ? contributors : undefined,
            sessionKind: { role: "main", depth: 0 },
            hideWorkspacePath: options.hideWorkspacePath,
        });
    };
}

interface ToolContextOptions {
    env: NodeExecutionEnv;
    workspaceKey: string;
    sessionCwd: string;
    imRouting?: { channelId: string; peerId: string; chatId: string };
    dispatchRpc?: (req: RpcRequest) => Promise<RpcResponse>;
    resolveImPolicy(): ImWorkspacePolicy | undefined;
    worktreeStart?: WorktreeStart;
}

/** Build per-turn context; routing is fixed but permissions remain live. */
export function createWorkspaceToolContext(options: ToolContextOptions): () => TacoToolContextBase {
    const dispatchRpc = options.dispatchRpc;
    const selfRpc: SelfRpcCall | undefined = dispatchRpc
        ? async <M extends RpcMethodName>(
              method: M,
              _ws: WorkspaceId,
              params: NoInfer<RpcMethodParams<M>>,
          ): Promise<RpcMethodResult<M>> => {
              const req: RpcRequest = {
                  id: `self-${crypto.randomUUID().toLowerCase()}`,
                  method,
                  params,
              };
              const resp = await dispatchRpc(req);
              if (resp.ok) return resp.result as RpcMethodResult<M>;
              throw new Error(`${resp.error.code}: ${resp.error.message}`);
          }
        : undefined;
    const imRouting = options.imRouting;
    const actor = imRouting
        ? ({
              kind: "im",
              channelId: imRouting.channelId,
              peerId: imRouting.peerId,
              chatId: imRouting.chatId,
          } as const)
        : dispatchRpc
          ? ({ kind: "ide", workspace: options.sessionCwd } as const)
          : undefined;
    return () => {
        const fsTools = options.resolveImPolicy()?.tools.fsTools;
        return {
            env: options.env,
            workspace: asWorkspaceId(options.workspaceKey),
            ...(selfRpc ? { call: selfRpc } : {}),
            ...(actor ? { actor } : {}),
            ...(fsTools === "deny" ? { fsToolsDenied: true } : {}),
            ...(fsTools !== undefined ? { fsToolsMode: fsTools } : {}),
            ...(options.worktreeStart ? { worktreeStart: options.worktreeStart } : {}),
        };
    };
}

/** Resolve declarations alongside tool precedence, after workspace activation. */
export function registerExtensionTooling(options: {
    base: DeferredToolRegistry;
    extensions?: Readonly<WorkspaceExtensionSet>;
    fileAccess?: WorkspaceFileAccess;
}): DeferredToolRegistry {
    const candidates = (options.extensions?.toolCandidates() ?? []).map(({ name, candidate }) => ({
        ...candidate,
        source: "extension" as const,
        extensionName: name,
    }));
    return new CompositeDeferredToolRegistry(options.base, candidates, options.fileAccess);
}

/** User rules are re-read from disk; extension rules remain live in memory. */
export function createWorkspaceCommandPermissionResolver(
    getExtensions: () => Readonly<WorkspaceExtensionSet> | undefined,
) {
    return () => {
        const base = validateCommandPermissions(readGlobalConfig().commandPermissions, "taco.json");
        const extensionRules = getExtensions()?.commandPermissionRules() ?? [];
        if (extensionRules.length === 0) return base;
        return {
            ...base,
            allow: Array.from(new Set([...(base.allow ?? base.rules ?? []), ...extensionRules])),
        };
    };
}

/** Compose the broker while retaining all runtime-owned dynamic lookups. */
export function createWorkspacePermissionBroker(options: {
    getExtensions(): Readonly<WorkspaceExtensionSet> | undefined;
    resolveDisplayContext: PermissionBrokerOptions["resolveDisplayContext"];
    resolveImPolicy(): ImWorkspacePolicy | undefined;
    executionCwd: string;
    resolveAssociatedRoots(): readonly string[];
    hasApprover?: () => boolean;
    refuseApprovals: boolean;
}): PermissionBroker {
    return new PermissionBroker(createWorkspaceCommandPermissionResolver(options.getExtensions), {
        resolveDisplayContext: options.resolveDisplayContext,
        imCommandPolicy: () => options.resolveImPolicy()?.commands,
        commandContext: () => ({
            cwd: options.executionCwd,
            allowedRoots: [options.executionCwd, ...options.resolveAssociatedRoots()],
        }),
        hasApprover: options.hasApprover,
        refuseApprovals: options.refuseApprovals,
    });
}

/** IM reads associated/global layers live; local workspaces retain the direct store. */
export function createWorkspaceMemoryContext(options: {
    store: MemoryStore;
    isIm: boolean;
    resolveAssociatedRoots(): readonly string[];
    inheritManagedGlobal(): boolean;
    resolveManagedGlobalMemoryRoots(): readonly string[];
}): MemoryContextSource {
    const { store } = options;
    if (!options.isIm || !store.enabled) return store;
    return {
        buildMemoryBlock: async () =>
            buildLayeredMemoryBlock(
                resolveMemorySources(
                    await prepareMemorySources(() => ({
                        store,
                        target: "channel",
                        associatedRoots: options.resolveAssociatedRoots(),
                        inheritManagedGlobal: options.inheritManagedGlobal(),
                        managedGlobalRoots: options.resolveManagedGlobalMemoryRoots(),
                    })),
                ),
            ),
    };
}

export function renderParentInstructionsBlock(
    cwd: string,
    config: InstructionsConfig | undefined,
    sources: WorkspaceConfigSources,
): string {
    const resolution = resolveInstructions({ cwd, config, sources });
    for (const { name, message } of resolution.errors) {
        log.warn(`failed to read ${name}: ${message}`);
    }
    if (resolution.blocks.length === 0) return "";
    return resolution.blocks.map(renderInstructionBlock).join("\n");
}

function isReadOnlyProfile(
    definition: AgentDefinition,
    resolveExtension?: ResolveExtensionFileAccess,
): boolean {
    if (definition.runtime === "claude-code") return false;
    return (
        writeCapability(definition.tools, definition.agentType, resolveExtension) === "read-only"
    );
}

/** Git probing is best-effort: an unavailable repository never blocks startup. */
function probeGitEnvironment(
    cwd: string,
): Pick<EnvironmentContext, "isGitRepository" | "currentBranch" | "defaultBranch"> {
    try {
        execFileSync("git", ["-C", cwd, "rev-parse", "--is-inside-work-tree"], {
            encoding: "utf8",
            timeout: 2000,
        });
    } catch {
        return { isGitRepository: false };
    }
    let currentBranch: string | undefined;
    try {
        currentBranch = execFileSync("git", ["-C", cwd, "rev-parse", "--abbrev-ref", "HEAD"], {
            encoding: "utf8",
            timeout: 2000,
        }).trim();
    } catch {
        // A repository with no readable HEAD still has a useful environment snapshot.
    }
    let defaultBranch: string | undefined;
    try {
        defaultBranch = execFileSync(
            "git",
            ["-C", cwd, "rev-parse", "--abbrev-ref", "origin/HEAD"],
            { encoding: "utf8", timeout: 2000 },
        )
            .trim()
            .replace(/^origin\//, "");
    } catch {
        // init.defaultBranch is not this repository's default branch; leave it unset.
    }
    return { isGitRepository: true, currentBranch, defaultBranch };
}
