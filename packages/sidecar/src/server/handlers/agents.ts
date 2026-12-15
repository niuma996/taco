/**
 * agents.* RPC handlers.
 *
 * agents.list    — return available agent types (built-in + user-defined)
 * agents.content — return a single agent's systemPrompt + metadata by agentType
 * agents.write   — create/edit one definition (global or workspace scope)
 * agents.delete  — remove one editable definition
 */

import { join, resolve } from "node:path";
import type {
    AgentsContentResult,
    AgentsDeleteResult,
    AgentsInstallRuntimeResult,
    AgentsListResult,
    AgentsRuntimeStatusResult,
    AgentsWriteResult,
    CatalogScope,
} from "@taco-ai/protocol";
import { loadAgentDir } from "../../agents/loadAgents.ts";
import { createLogger } from "../../lib/logger.ts";
import { resourceRoot } from "../../runtime/runtimeResources.ts";
import type { ServerRpcSurface } from "../../runtime/serverRpcSurface.ts";
import {
    getCodexRuntimeStatus,
    installCodexRuntime,
} from "../../runtime/subagent/codex/codexRuntimeInstall.ts";
import type { WorkspaceRuntime } from "../../runtime/workspace.ts";
import { associatedRootsWithGrant } from "../../workspace/associatedConfigSources.ts";
import {
    catalogSelection,
    editableSelection,
    resolveConfigurationLayer,
} from "../configurationLayer.ts";
import { RpcHandlerError, registerMethod } from "../methodRegistry.ts";
import {
    type AgentScopeContext,
    agentLayerRoots,
    agentScopeOf,
    deleteUserAgent,
    readAssociatedAgents,
    readWorkspaceAgents,
    userAgentsDir,
    writeUserAgent,
} from "./agentsWrite.ts";

const log = createLogger("agents");

async function reloadAgents(server: ServerRpcSurface): Promise<void> {
    try {
        await server.reloadAgents?.();
    } catch (error) {
        log.warn("agent catalog hot reload failed", { error: String(error) });
    }
}

/**
 * The project directory a workspace-scoped definition lives under: the one the
 * catalog was scanned from (`executionCwd`, see `reloadAgents`). IM
 * conversations have none — their cwd is a scratch directory, not a project.
 */
function scopeContext(workspace: WorkspaceRuntime): AgentScopeContext {
    const allowedCwds = [workspace.executionCwd, ...workspace.associatedRoots()];
    // The associated directories that carry the `agents` grant — the ones
    // whose `.taco/agents` this workspace may read and write.
    const associatedAgentDirs = associatedRootsWithGrant(
        workspace.associatedEntries(),
        "agents",
    ).map((root) => ({ root, dir: join(root, ".taco", "agents") }));
    return workspace.imRouting !== undefined
        ? { allowedCwds, associatedAgentDirs }
        : {
              workspaceDir: workspace.executionCwd,
              workspaceAgentDirs: workspace.configSources.workspaceAgentDirs,
              associatedAgentDirs,
              allowedCwds,
          };
}

async function readAgentCatalog(
    workspace: WorkspaceRuntime,
    ctx: AgentScopeContext,
    scope: CatalogScope | undefined,
    dir: string | undefined,
) {
    if (scope === undefined) {
        // Runtime winners keep unlayered compatibility sources visible; scoped scans restore losers.
        const agents = [...workspace.agents];
        const paths = new Set(agents.map((agent) => resolve(agent.filePath)));
        const layers = await Promise.all([
            readWorkspaceAgents({ ...ctx, associatedAgentDirs: [] }),
            readAssociatedAgents(ctx),
            // The global scope is where an acp definition lives, so the
            // catalog must show it there.
            loadAgentDir(userAgentsDir(), "user", { allowAcp: true }),
            loadAgentDir(join(resourceRoot(), "agents", "builtin"), "builtin"),
        ]);
        for (const definition of layers.flat()) {
            const path = resolve(definition.filePath);
            if (paths.has(path)) continue;
            paths.add(path);
            agents.push(definition);
        }
        return agents;
    }
    if (scope === "workspace") return readWorkspaceAgents(ctx);
    if (scope === "associated" && dir === undefined) return readAssociatedAgents(ctx);
    let path: string;
    if (scope === "associated") {
        const root = ctx.associatedAgentDirs?.find(
            (entry) => dir !== undefined && resolve(entry.root) === resolve(dir),
        );
        if (!root)
            throw new RpcHandlerError(
                "invalid_params",
                `not an associated directory with the agents grant: ${dir}`,
            );
        path = root.dir;
    } else {
        path = scope === "global" ? userAgentsDir() : join(resourceRoot(), "agents", "builtin");
    }
    // The global scope carries the acp definitions; the workspace and
    // associated scopes must not.
    const definitions = await loadAgentDir(
        path,
        scope === "builtin" ? "builtin" : "user",
        scope === "global" ? { allowAcp: true } : undefined,
    );
    return [...new Map(definitions.map((def) => [def.agentType, def])).values()];
}

export function registerAgentsHandlers(): void {
    registerMethod("agentsList", true, async ({ workspace, params }): Promise<AgentsListResult> => {
        const ctx = scopeContext(workspace);
        const { scope, dir } = catalogSelection(params);
        const scopedAgents = await readAgentCatalog(workspace, ctx, scope, dir);
        const roots = agentLayerRoots(ctx);
        const winners = new Map(
            workspace.agents.map((w) => [
                w.agentType,
                {
                    filePath: w.filePath,
                    resolvedFilePath: resolve(w.filePath),
                    layer: resolveConfigurationLayer(w, roots).layer,
                },
            ]),
        );
        const agents = scopedAgents.map((a) => {
            const provenance = resolveConfigurationLayer(
                a,
                roots,
                scope === "workspace" ? undefined : scope,
            );
            const winner = winners.get(a.agentType);
            const isShadowed =
                winner !== undefined &&
                winner.layer !== undefined &&
                resolve(a.filePath) !== winner.resolvedFilePath;
            return {
                agentType: a.agentType,
                description: a.description,
                whenToUse: a.whenToUse,
                context: a.context,
                runtime: a.runtime,
                filePath: a.filePath,
                ...provenance,
                ...(isShadowed
                    ? {
                          shadowed: true,
                          // The source of the shadow is the same in every
                          // view: name the file that won, not only the
                          // layer that holds it.
                          shadowedBy:
                              winner.layer !== undefined
                                  ? { ...winner.layer, filePath: winner.filePath }
                                  : winner.layer,
                      }
                    : {}),
            };
        });
        return {
            agents,
            cwdChoices: [...(ctx.allowedCwds ?? [])],
            associatedDirs: (ctx.associatedAgentDirs ?? []).map((entry) => entry.root),
        };
    });

    registerMethod(
        "agentsContent",
        true,
        async ({ workspace, params }): Promise<AgentsContentResult> => {
            const { scope, dir } = catalogSelection(params);
            const ctx = scopeContext(workspace);
            const def =
                scope === undefined
                    ? workspace.findAgent(params.agentType)
                    : (
                          await readAgentCatalog(
                              workspace,
                              // An exact workspace ref reads the workspace's own
                              // directories only — the effective view's associated
                              // fallbacks belong to a different layer.
                              scope === "workspace" ? { ...ctx, associatedAgentDirs: [] } : ctx,
                              scope,
                              dir,
                          )
                      ).find((agent) => agent.agentType === params.agentType);
            if (!def) {
                throw new Error(`agent not found: ${params.agentType}`);
            }
            return {
                agentType: def.agentType,
                systemPrompt: def.systemPrompt,
                description: def.description,
                whenToUse: def.whenToUse,
                context: def.context,
                runtime: def.runtime,
                maxTurns: def.maxTurns,
                timeoutMinutes: def.timeoutMinutes,
                ...(def.tools !== undefined ? { tools: def.tools } : {}),
                ...(def.permissionMode !== undefined ? { permissionMode: def.permissionMode } : {}),
                ...(def.runtime === "claude-code" && def.cwd !== undefined ? { cwd: def.cwd } : {}),
                ...(def.runtime === "codex" && def.codex !== undefined ? { codex: def.codex } : {}),
                ...(def.runtime === "acp" && def.acp !== undefined ? { acp: def.acp } : {}),
                ...resolveConfigurationLayer(def, agentLayerRoots(ctx), scope),
            };
        },
    );

    registerMethod(
        "agentsWrite",
        true,
        async ({ server, workspace, params }): Promise<AgentsWriteResult> => {
            const ctx = scopeContext(workspace);
            const previous = workspace.agents.find(
                (agent) => agent.agentType === params.previousAgentType,
            );
            const previousScope =
                editableSelection(params.previousLayer).scope ??
                (previous && agentScopeOf(previous, ctx));
            // A write into a project directory — the workspace's own or a
            // granted associated one — is a filesystem write, so an IM
            // conversation whose filesystem is denied must not make one.
            const targetScope = editableSelection(params.layer).scope ?? previousScope;
            if (targetScope === "workspace" || targetScope === "associated") {
                await workspace.assertExecutionAvailable();
            }
            await writeUserAgent(params, workspace.agents, ctx);
            await reloadAgents(server);
            return { ok: true };
        },
    );

    registerMethod(
        "agentsDelete",
        true,
        async ({ server, workspace, params }): Promise<AgentsDeleteResult> => {
            const ctx = scopeContext(workspace);
            const existing = workspace.agents.find((agent) => agent.agentType === params.agentType);
            const { scope: requestedScope, dir: requestedDir } = editableSelection(params.layer);
            const targetScope = requestedScope ?? (existing && agentScopeOf(existing, ctx));
            if (targetScope === "workspace" || targetScope === "associated") {
                await workspace.assertExecutionAvailable();
            }
            await deleteUserAgent(
                params.agentType,
                workspace.agents,
                scopeContext(workspace),
                requestedScope,
                requestedDir,
            );
            await reloadAgents(server);
            return { ok: true };
        },
    );

    /** Process-scoped Codex runtime status; never executes a paid model turn. */
    registerMethod(
        "agentsRuntimeStatus",
        false,
        async ({ params }): Promise<AgentsRuntimeStatusResult> => {
            void params.runtime;
            return getCodexRuntimeStatus();
        },
    );

    /** Process-scoped install of exactly the pinned managed Codex SDK. */
    registerMethod(
        "agentsInstallRuntime",
        false,
        async ({ params }): Promise<AgentsInstallRuntimeResult> => {
            void params.runtime;
            return installCodexRuntime();
        },
        { command: true },
    );
}
