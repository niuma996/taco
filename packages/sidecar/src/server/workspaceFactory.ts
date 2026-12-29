import { existsSync, mkdirSync } from "node:fs";
import { join, resolve } from "node:path";
import {
    type BotProfile,
    type McpServerConfig,
    type PushMethodName,
    type PushParams,
    parseBotCwd,
    parseImCwd,
    type SessionId,
    type SkillDiagnosticEntry,
    type WorkspaceAssociationResolution,
    type WorkspaceId,
} from "@taco-ai/protocol";
import { loadAgents } from "../agents/loadAgents.ts";
import type { AgentDefinition } from "../agents/types.ts";
import { botGroupWorkspaceSubdir } from "../bots/botGroupPaths.ts";
import { botDir, botSessionsRoot, botWorkspaceSubdir } from "../bots/botPaths.ts";
import { BotNotFoundError } from "../bots/botStore.ts";
import { currentBotTurnGovernance } from "../bots/botTurnContext.ts";
import { isMasterBot } from "../bots/masterAccessPolicy.ts";
import type { ImWorkspacePolicy } from "../channels/imWorkspacePolicy.ts";
import type { ImWorkspacePolicyStore } from "../channels/imWorkspacePolicyStore.ts";
import { makeImSessionsRoot } from "../channels/virtualWorkspace.ts";
import { tacoHome } from "../config/tacoHome.ts";
import {
    type AssociatedConfigDirs,
    resolveAgentDirs,
    resolveSkillDirs,
    resolveWorkspaceConfigSources,
    type WorkspaceConfigSources,
} from "../config/workspaceConfigSources.ts";
import { activateExtensions } from "../extensions/activation.ts";
import type { ExtensionRegistry, WorkspaceExtensionSet } from "../extensions/index.ts";
import { resolveGitProjectRoot } from "../git/gitService.ts";
import { createLogger } from "../lib/logger.ts";
import { createPrivateMcpLease, type McpScope } from "../mcp/mcpScope.ts";
import { LocalMemoryStore, workspaceKey } from "../memory/local/store.ts";
import { checkGrantRootSafety, isSafeGroupWorkspaceRoot } from "../permissions/grantRootSafety.ts";
import { PlanPushAdapter } from "../plan/planMode.ts";
import { DefaultDeferredToolRegistry } from "../runtime/harness/deferredToolRegistry.ts";
import type { ProviderKeyStore } from "../runtime/models/providerKeyStore.ts";
import { resourceRoot } from "../runtime/runtimeResources.ts";
import { WorkspaceRuntime, type WorkspaceRuntimeOptions } from "../runtime/workspace.ts";
import { probeGitEnvironmentAsync } from "../runtime/workspaceAssembly.ts";
import { loadSkillCatalog } from "../skills/skillCatalog.ts";
import type { TacoSkill } from "../skills/tacoSkill.ts";
import { currentBotGroupTurnContext } from "../tags/botGroupContext.ts";
import { TaskPushAdapter } from "../tasks/taskPushAdapter.ts";
import { builtinToolCandidates } from "../tools/builtinCandidates.ts";
import { resolveAssociatedConfigDirs } from "../workspace/associatedConfigSources.ts";
import { createExecutionValidator } from "../workspace/executionAvailability.ts";
import {
    createWorkspaceStores,
    resolveWorkspaceResourceOwners,
} from "../workspace/workspaceResources.ts";
import { createWorkspaceScope, type WorkspaceScope } from "../workspace/workspaceScope.ts";
import type { BotSubsystems } from "./botSubsystems.ts";
import { resolveImExecutionCwd } from "./imExecutionCwd.ts";

const log = createLogger("sidecar");

type RuntimeDefaults = Pick<
    WorkspaceRuntimeOptions,
    | "sessionsRoot"
    | "defaultModel"
    | "defaultProvider"
    | "systemPrompt"
    | "defaultThinkingLevel"
    | "compaction"
    | "memoryEnabled"
    | "instructionsConfig"
    | "productName"
    | "customProviders"
    | "providerExtraModels"
    | "providerHiddenModels"
>;

export type WorkspaceDefaults = RuntimeDefaults & {
    mcpServers: readonly McpServerConfig[];
};

type RuntimeHooks = Pick<
    WorkspaceRuntimeOptions,
    | "resolveManagedGlobalMemoryRoots"
    | "hasApprover"
    | "resolveImChannel"
    | "resolveImChatType"
    | "workHooks"
    | "dispatchRpc"
    | "isConnectionActive"
    | "worktreeStart"
    | "artifactStore"
>;

interface WorkspaceFactoryOptions {
    getDefaults(): Readonly<WorkspaceDefaults>;
    providerKeyStore: ProviderKeyStore;
    imPolicyStore: ImWorkspacePolicyStore;
    mcpScope: Pick<McpScope, "acquire">;
    extensionRegistry?: ExtensionRegistry;
    runtimeHooks?: RuntimeHooks;
    botSubsystems?: Pick<
        BotSubsystems,
        | "getProfileSync"
        | "createToolBridge"
        | "resolveMasterWorkspaceRoots"
        | "resolveBotGroupWorkspaceRoots"
    > &
        Partial<Pick<BotSubsystems, "createExternalToolBridge" | "getAvailableBotsSnapshot">>;
    resolveAssociations?(key: WorkspaceId): WorkspaceAssociationResolution;
    isImArtifactDeliveryEnabled?(channelId: string): boolean;
    trackImWorkspace?(channelId: string, key: WorkspaceId): void;
    onMemoryChanged?(dirKey?: string): void;
    onImToolsEnabled?(key: WorkspaceId): void;
    emitPush?<M extends PushMethodName>(
        method: M,
        workspace: WorkspaceId,
        session: SessionId,
        params: PushParams<M>,
    ): void;
    hydrateSessionEvents?(workspace: WorkspaceId, sessionId: SessionId): Promise<void>;
    wirePush(ws: WorkspaceRuntime, key: WorkspaceId): void;
}

/** Builds runtimes and rolls back partial construction. The host owns admission and publication. */
export class WorkspaceFactory {
    // Kept per factory (one per host), not per worktree or per build.
    private readonly memoryStores = new Map<string, LocalMemoryStore>();

    constructor(private readonly options: WorkspaceFactoryOptions) {}

    /**
     * Resolve cwd to workspace construction inputs. IM workspaces keep the
     * im:// URL as key and route to an isolated per-channel scratch root;
     * fs workspaces pass through with fs tools enabled.
     */
    private async resolveWorkspacePaths(key: WorkspaceId): Promise<{
        scope: WorkspaceScope;
        sessionsRoot?: string;
        imPolicy?: ImWorkspacePolicy;
        botProfile?: BotProfile;
    }> {
        const botRoute = parseBotCwd(key);
        if (botRoute) {
            const profile = this.options.botSubsystems?.getProfileSync(botRoute.botId);
            if (!profile || profile.archived) {
                throw new BotNotFoundError(botRoute.botId);
            }
            const dir = botDir(botRoute.botId);
            const execDir = botWorkspaceSubdir(botRoute.botId);
            const sessionsRoot = botSessionsRoot(botRoute.botId);
            mkdirSync(execDir, { recursive: true });
            mkdirSync(sessionsRoot, { recursive: true });
            return {
                scope: createWorkspaceScope(key, dir, execDir, dir),
                sessionsRoot,
                botProfile: profile,
            };
        }
        const route = parseImCwd(key);
        if (!route)
            return {
                scope: createWorkspaceScope(
                    key,
                    key,
                    key,
                    (await resolveGitProjectRoot(resolve(key))) ?? key,
                ),
                sessionsRoot: this.options.getDefaults().sessionsRoot,
            };
        const sessionsRoot = makeImSessionsRoot(tacoHome(), route.channelId);
        const sessionCwd = join(sessionsRoot, "scratch");
        mkdirSync(sessionCwd, { recursive: true });
        this.options.trackImWorkspace?.(route.channelId, key);
        const imPolicy = this.options.imPolicyStore.resolve(route);
        const exec = resolveImExecutionCwd({ sessionsRoot, route, policy: imPolicy });
        if (exec.warning) log.warn(exec.warning);
        if (
            (imPolicy.tools.shell === "allow" || imPolicy.tools.fsTools !== "deny") &&
            exec.shared
        ) {
            log.warn(
                `IM chat ${key} now has local tools but shares ${exec.executionCwd} with every other ` +
                    `chat on channel ${route.channelId} — set executionDir to per-chat or custom to isolate it.`,
            );
        }
        return {
            scope: createWorkspaceScope(key, sessionCwd, exec.executionCwd),
            sessionsRoot,
            imPolicy,
        };
    }

    // Use the same source order and diagnostics at startup and on hot reload.
    private async loadSkills(
        fsCwd: string,
        sources = resolveWorkspaceConfigSources(fsCwd),
    ): Promise<{ skills: TacoSkill[]; diagnostics: SkillDiagnosticEntry[] }> {
        return loadSkillCatalog(
            fsCwd,
            this.options.extensionRegistry?.extensionSkillDirs() ?? [],
            undefined,
            sources,
        );
    }

    private async loadWorkspaceAssets(
        scope: WorkspaceScope,
        sources: WorkspaceConfigSources,
    ): Promise<{
        skills: TacoSkill[];
        skillDiagnostics: SkillDiagnosticEntry[];
        agents: AgentDefinition[];
        extensions?: Readonly<WorkspaceExtensionSet>;
    }> {
        const builtinDir = join(resourceRoot(), "agents", "builtin");
        const [{ skills, diagnostics: skillDiagnostics }, agents, extensions] = await Promise.all([
            this.loadSkills(scope.executionCwd, sources),
            loadAgents({
                builtinDir,
                userDirs: resolveAgentDirs(sources),
                // Only the user's own global scope may carry an acp definition; see
                // loadAgents for why a workspace file must not name the command.
                acpDirs: [join(tacoHome(), "agents")],
            }),
            activateExtensions(this.options.extensionRegistry, {
                cwd: scope.executionCwd,
                isIm: scope.kind === "im",
            }),
        ]);

        return { skills, skillDiagnostics, agents, extensions };
    }

    async build(cwd: WorkspaceId): Promise<WorkspaceRuntime> {
        const { scope, sessionsRoot, imPolicy, botProfile } = await this.resolveWorkspacePaths(cwd);
        const validateExecution = await createExecutionValidator(scope);
        const resourceOwners = resolveWorkspaceResourceOwners(scope);
        // The associated-directory layers are resolved per use: the grants are
        // user configuration that changes while the workspace lives.
        const resolveAssociatedDirs = (): AssociatedConfigDirs =>
            resolveAssociatedConfigDirs(this.options.resolveAssociations?.(scope.key)?.entries);
        const configSources = resolveWorkspaceConfigSources(
            scope.executionCwd,
            resourceOwners.configCwd,
            resolveAssociatedDirs,
            scope.kind === "bot"
                ? {
                      includeGlobalInstructions: () =>
                          this.options.botSubsystems?.getProfileSync(scope.botId)
                              ?.inheritGlobalInstructions ?? false,
                  }
                : undefined,
        );
        const [{ skills, skillDiagnostics, agents, extensions }, gitEnvironment] =
            await Promise.all([
                this.loadWorkspaceAssets(scope, configSources),
                probeGitEnvironmentAsync(scope.executionCwd),
            ]);

        // Construction and wiring failures must not strand the MCP lease or activators.
        let mcpLease: ReturnType<McpScope["acquire"]> | undefined;
        let ws: WorkspaceRuntime | undefined;
        try {
            // Use the workspace as the default stdio cwd only if it still exists.
            // Sessions reopened from history can outlive their original directory;
            // passing a missing cwd makes every stdio child fail with ENOENT.
            const { mcpServers } = this.options.getDefaults();
            const workspaceCwdUsable = existsSync(scope.executionCwd);
            if (!workspaceCwdUsable && mcpServers.length > 0) {
                log.warn(
                    `workspace dir missing (${scope.executionCwd}); stdio MCP servers without an explicit cwd will inherit the sidecar's`,
                );
            }
            const mcpArgs = {
                servers: mcpServers.map((s) => ({
                    ...s,
                    ...(s.cwd !== undefined
                        ? { cwd: s.cwd }
                        : workspaceCwdUsable
                          ? { cwd: scope.executionCwd }
                          : {}),
                })),
                log,
            };
            // IM workspaces never share transports: see createPrivateMcpLease.
            const lease =
                scope.kind === "im"
                    ? createPrivateMcpLease(mcpArgs)
                    : this.options.mcpScope.acquire(mcpArgs);
            mcpLease = lease;
            const mcpProvider = lease.provider;
            const toolRegistry = new DefaultDeferredToolRegistry({
                candidates: builtinToolCandidates(scope.kind),
                prepare: async () => {
                    await mcpProvider.ready();
                    return mcpProvider.candidates();
                },
                dispose: () => lease.release(),
            });
            const sharedMemory =
                this.options.getDefaults().memoryEnabled === false
                    ? undefined
                    : (this.memoryStores.get(resourceOwners.memory) ??
                      (() => {
                          const store = new LocalMemoryStore((global) =>
                              this.options.onMemoryChanged?.(
                                  global ? undefined : workspaceKey(resourceOwners.memory),
                              ),
                          );
                          store.initialize(resourceOwners.memory);
                          this.memoryStores.set(resourceOwners.memory, store);
                          return store;
                      })());
            if (scope.kind === "local" && scope.projectRoot !== scope.executionCwd && sharedMemory)
                await sharedMemory.importWorkspaceMemory(scope.executionCwd);
            const {
                mcpServers: _mcpServers,
                sessionsRoot: _defaultSessionsRoot,
                ...runtimeDefaults
            } = this.options.getDefaults();
            const stores = createWorkspaceStores(resourceOwners, {
                memoryEnabled: runtimeDefaults.memoryEnabled,
                checkpointsEnabled: imPolicy
                    ? imPolicy.tools.fsTools === "allow"
                    : botProfile
                      ? botProfile.toolsPolicy.fsTools === "allow"
                      : true,
                memoryStore: sharedMemory,
            });
            ws = new WorkspaceRuntime({
                scope,
                validateExecution,
                resourceOwners,
                stores,
                configSources,
                sessionsRoot,
                gitEnvironment,
                ...runtimeDefaults,
                ...(botProfile?.model
                    ? {
                          defaultProvider: botProfile.model.provider,
                          defaultModel: botProfile.model.modelId,
                      }
                    : {}),
                ...(botProfile?.thinkingLevel
                    ? { defaultThinkingLevel: botProfile.thinkingLevel }
                    : {}),
                ...this.options.runtimeHooks,
                extensions,
                providerKeyStore: this.options.providerKeyStore,
                agents,
                resources: { skills },
                skillDiagnostics,
                imPolicy,
                resolveBotProfile:
                    scope.kind === "bot"
                        ? () => this.options.botSubsystems?.getProfileSync(scope.botId)
                        : undefined,
                botClusterBridge:
                    scope.kind === "bot"
                        ? this.options.botSubsystems?.createToolBridge(scope.botId)
                        : this.options.botSubsystems?.createExternalToolBridge?.(scope),
                getAvailableBots:
                    scope.kind !== "bot" && this.options.botSubsystems?.getAvailableBotsSnapshot
                        ? () => this.options.botSubsystems?.getAvailableBotsSnapshot?.(scope)
                        : undefined,
                // Re-resolve per turn rather than freezing the constructor-time
                // value: the store reads the file on each call (deliberately
                // uncached), so a policy edited by hand or from another process
                // reaches a live conversation on its next message.
                resolveImPolicy: (() => {
                    const route = scope.kind === "im" ? scope.route : undefined;
                    return route ? () => this.options.imPolicyStore.resolve(route) : undefined;
                })(),
                isPublishArtifactEnabled: (() => {
                    const route = scope.kind === "im" ? scope.route : undefined;
                    return route
                        ? () => this.options.isImArtifactDeliveryEnabled?.(route.channelId) ?? false
                        : undefined;
                })(),
                // The directories associated with this workspace — the ones it
                // may write to and `cd` into, beyond the workspace's own
                // root. Resolved per use (the store is uncached), so a grant
                // added or removed reaches a live conversation on its next
                // message without rebuilding the workspace.
                resolveAssociations: () => {
                    const base = this.options.resolveAssociations?.(scope.key) ?? {
                        roots: [],
                        entries: [],
                    };
                    if (scope.kind !== "bot") return base;
                    // Group workspaces are scoped to the current group turn or,
                    // for the bot's owner in a desktop DM, every group the bot
                    // belongs to. IM, peer-DM and scheduled turns get none so a
                    // group artifact cannot leak across sessions.
                    const groupCtx = currentBotGroupTurnContext();
                    const governance = currentBotTurnGovernance();
                    let groupRoots: string[] = [];
                    if (groupCtx) {
                        if (groupCtx.botId === scope.botId) {
                            groupRoots = [
                                groupCtx.sharedWorkspace?.path ??
                                    botGroupWorkspaceSubdir(groupCtx.groupId),
                            ];
                        }
                    } else if (!governance || governance.origin === "desktop-dm") {
                        groupRoots =
                            this.options.botSubsystems?.resolveBotGroupWorkspaceRoots(
                                scope.botId,
                            ) ?? [];
                    }
                    const extra: Array<{ root: string; groupWorkspace: boolean }> = [
                        ...groupRoots.map((root) => ({ root, groupWorkspace: true })),
                        ...(isMasterBot(this.options.botSubsystems?.getProfileSync(scope.botId))
                            ? (this.options.botSubsystems?.resolveMasterWorkspaceRoots() ?? []).map(
                                  (root) => ({ root, groupWorkspace: false }),
                              )
                            : []),
                    ];
                    if (extra.length === 0) return base;
                    const seen = new Set(base.roots.map((r) => resolve(r)));
                    const mergedRoots = [...base.roots];
                    const mergedEntries = [...base.entries];
                    for (const { root, groupWorkspace } of extra) {
                        const normalized = resolve(root);
                        // Group workspaces live under $TACO_HOME by design and
                        // pass the narrow group-leaf guard; all other extra
                        // roots still go through the general safety check.
                        const safe = groupWorkspace
                            ? isSafeGroupWorkspaceRoot(normalized)
                            : checkGrantRootSafety(normalized).ok;
                        if (!safe) continue;
                        if (seen.has(normalized)) continue;
                        seen.add(normalized);
                        mergedRoots.push(normalized);
                        mergedEntries.push({ path: normalized });
                    }
                    return { roots: mergedRoots, entries: mergedEntries };
                },
                toolRegistry,
                // Hot-reload wiring: only the user-writable dirs are watched —
                // the builtin dir ships with the binary and only changes via
                // an app upgrade (a full restart), not hot-editing. Passing
                // both together is what makes WorkspaceRuntime opt into
                // watching; omitting either leaves reload off (e.g. tests that
                // construct WorkspaceRuntime directly without a live server).
                skillDirs: workspaceCwdUsable
                    ? configSources.skillDirs.filter((d) => d.source === "user").map((d) => d.path)
                    : undefined,
                // The watched set is resolved per use: a directory granted the
                // skills layer after the workspace was built must be watched
                // too, or a skill written there would never be picked up.
                resolveWatchDirs: workspaceCwdUsable
                    ? () =>
                          resolveSkillDirs(configSources)
                              .filter((d) => d.source === "user")
                              .map((d) => d.path)
                    : undefined,
                reloadSkills: workspaceCwdUsable
                    ? () => this.loadSkills(scope.executionCwd, configSources)
                    : undefined,
                // Pushes tasks.updated to the desktop TaskPanel — shares
                // emitPush with CompactionPushAdapter; sessionKind routing is
                // handled by emitPush's lookup of AttachedSession.sessionKind.
                taskPushAdapter: new TaskPushAdapter((method, workspace, session, params) =>
                    this.options.emitPush?.(method, workspace, session, params),
                ),
                planPushAdapter: new PlanPushAdapter((method, workspace, session, params) =>
                    this.options.emitPush?.(method, workspace, session, params),
                ),
                beforeSessionEvent: (() => {
                    const hydrate = this.options.hydrateSessionEvents;
                    return hydrate ? (sessionId) => hydrate(scope.key, sessionId) : undefined;
                })(),
            });

            this.options.wirePush(ws, scope.key);
        } catch (err) {
            if (ws) await ws.dispose().catch(() => undefined);
            else {
                await mcpLease?.release().catch(() => undefined);
                await extensions?.dispose().catch(() => undefined);
            }
            throw err;
        }

        // One-time notice when a chat's local tools are first enabled. Keyed by
        // workspaceKey (policy is per-chat), not sessionId, so a session switch
        // does not repeat the notice. Skipped for non-IM workspaces.
        if (imPolicy) {
            const granted = imPolicy.tools.shell === "allow" || imPolicy.tools.fsTools !== "deny";
            if (granted && !this.options.imPolicyStore.hasNotified(scope.key)) {
                this.options.onImToolsEnabled?.(scope.key);
                // A failed receipt write may repeat a notice after restart, but must not abort the build.
                try {
                    await this.options.imPolicyStore.markNotified(scope.key);
                } catch (e) {
                    log.warn(`markNotified failed for ${scope.key}: ${e}`);
                }
            }
        }
        return ws;
    }
}
