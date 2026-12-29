import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import type { ImSandboxPolicy, TacoGlobalConfigShape } from "@taco-ai/protocol";
import { sessionArtifactStagingDir } from "../artifacts/artifactStaging.ts";
import { resolveMasterTacoHomeAccess } from "../bots/masterAccessPolicy.ts";
import { readGlobalConfig } from "../config/config.ts";
import {
    getSandboxNetworkMode,
    isSandboxEnabled,
    isToolchainCachesAllowed,
} from "../config/configValidators.ts";
import { tacoHome } from "../config/tacoHome.ts";
import type { SandboxReviewContext } from "../permissions/commandDecisionReviewer.ts";
import type { ShellSandboxResolver } from "../tools/shellTool.ts";
import {
    canonicalizeSandboxPath,
    isPathUnderRoot,
    resolveHostBuildHookDenyPaths,
    resolveHostSensitiveDirs,
    resolveLinkedWorktreeGitDirs,
    resolveLinuxEnsureCacheDirs,
    resolveTacoDeniedPaths,
    resolveTacoHomeReadOnlyDirs,
    resolveToolchainCacheRoots,
} from "./paths.ts";
import { defaultSandboxManager, type SandboxManager } from "./sandboxManager.ts";
import type { SandboxPolicy } from "./types.ts";

export interface ResolveSandboxPolicyOptions {
    readonly cwd: string;
    readonly executionCwd?: string;
    readonly getAssociatedRoots?: () => readonly string[];
    readonly sessionKind?: "main" | "subagent";
    readonly isIm?: boolean;
    readonly isBotScope?: boolean;
    readonly isMasterBot?: () => boolean;
    readonly isPlanActive?: () => boolean;
    readonly isReadOnlyTurn?: () => boolean;
    readonly isUnattendedTurn?: () => boolean;
    readonly imSandboxPolicy?: ImSandboxPolicy;
    readonly forceReadOnly?: boolean;
    readonly artifactStagingDir?: string;
    readonly readConfig?: () => TacoGlobalConfigShape;
    readonly home?: string;
    readonly userHome?: string;
    readonly platform?: NodeJS.Platform;
}

/**
 * Derive the live OS sandbox policy from global config and workspace/session
 * boundaries so toggles and directory grants apply on the next shell call.
 *
 * When `enabled` is `false`, path lists are returned empty as a fast-path
 * placeholder to skip filesystem probes; callers must check `policy.enabled`
 * before inspecting any path array.
 */
export function resolveWorkspaceSandboxPolicy(options: ResolveSandboxPolicyOptions): SandboxPolicy {
    const globalConfig = (options.readConfig ?? readGlobalConfig)();
    const enabled = isSandboxEnabled(globalConfig.sandbox);
    const readOnly = Boolean(
        options.forceReadOnly || options.isPlanActive?.() || options.isReadOnlyTurn?.(),
    );
    const network = options.imSandboxPolicy?.network ?? getSandboxNetworkMode(globalConfig.sandbox);
    const requireSandbox = Boolean(options.imSandboxPolicy?.requireSandbox);
    if (!enabled) {
        return {
            enabled: false,
            cwd: options.cwd,
            writableRoots: [],
            readOnlyDirs: [],
            denyWriteDirs: [],
            denyReadFiles: [],
            denyReadDirs: [],
            readOnly,
            network,
            requireSandbox,
        };
    }

    const home = options.home ?? tacoHome();
    const userHome = options.userHome ?? homedir();
    const platform = options.platform ?? process.platform;
    const denied = resolveTacoDeniedPaths(home);
    const hostSensitiveDirs = resolveHostSensitiveDirs(userHome);
    const denyHostCredentialReads = Boolean(options.isIm || options.isUnattendedTurn?.());
    const allowToolchainCaches = !options.isIm && isToolchainCachesAllowed(globalConfig.sandbox);

    const canonicalCache = new Map<string, string | undefined>();
    const canonicalize = (target: string): string | undefined => {
        if (canonicalCache.has(target)) return canonicalCache.get(target);
        const resolved = canonicalizeSandboxPath(target);
        canonicalCache.set(target, resolved);
        return resolved;
    };

    const writableSet = new Set<string>();
    const ensureSet = new Set<string>();
    const readOnlySet = new Set<string>(resolveTacoHomeReadOnlyDirs(home));
    const denyWriteFilesSet = new Set<string>();
    if (!readOnly) {
        const explicitCandidates: string[] = [
            options.cwd,
            ...(options.executionCwd ? [options.executionCwd] : []),
            ...(options.getAssociatedRoots?.() ?? []),
            ...(globalConfig.commandPermissions?.allowedDirectories ?? []),
        ];
        const explicitRoots: string[] = [];
        for (const candidate of explicitCandidates) {
            const canonical = canonicalize(candidate);
            if (canonical) explicitRoots.push(canonical);
        }

        const candidates: string[] = [...explicitCandidates, tmpdir()];
        if (platform !== "win32") candidates.push("/tmp");
        const ensureCandidates: string[] = [];
        if (allowToolchainCaches) {
            candidates.push(...resolveToolchainCacheRoots(userHome, platform));
            if (platform === "linux") {
                ensureCandidates.push(...resolveLinuxEnsureCacheDirs(userHome));
            }
        }
        if (options.sessionKind === "main" && !options.isIm) {
            const tacoOwned: string[] = [];
            if (options.isMasterBot?.()) {
                tacoOwned.push(...resolveMasterTacoHomeAccess(home).writableRoots);
            } else if (!options.isBotScope) {
                tacoOwned.push(join(home, "skills"), join(home, "agents"));
            }
            if (options.artifactStagingDir) {
                tacoOwned.push(options.artifactStagingDir);
            }
            candidates.push(...tacoOwned);
            if (platform === "linux") {
                ensureCandidates.push(...tacoOwned);
            }
        }

        // Allow verified linked worktrees to update only `gitDir` and shared
        // `commonDir/{objects,refs,logs}` while keeping `commonDir/config`,
        // `gitDir/config.worktree`, admin pointers, and `hooks` write-protected.
        const worktreeTargets = new Set<string>([options.cwd]);
        if (options.executionCwd) worktreeTargets.add(options.executionCwd);
        for (const target of worktreeTargets) {
            const linked = resolveLinkedWorktreeGitDirs(target);
            if (!linked) continue;
            candidates.push(...linked.writableDirs);
            for (const dir of linked.readOnlyDirs) readOnlySet.add(dir);
            for (const file of linked.denyWriteFiles) denyWriteFilesSet.add(file);
        }

        for (const candidate of candidates) {
            const canonical = canonicalize(candidate);
            if (canonical) writableSet.add(canonical);
        }
        for (const candidate of ensureCandidates) {
            const canonical = canonicalize(candidate);
            if (canonical) ensureSet.add(canonical);
        }

        // Protect host config, executable bin, and build-hook paths when reachable via an
        // ancestor writable root (e.g. `$HOME`), while respecting explicit workspaces inside them.
        const hookDeny = resolveHostBuildHookDenyPaths(userHome);
        for (const dir of hookDeny.dirs) {
            const canonicalDir = canonicalize(dir) ?? dir;
            const underWritableAncestor = [...writableSet].some(
                (root) => isPathUnderRoot(canonicalDir, root) && canonicalDir !== root,
            );
            const explicitlyAuthorized = explicitRoots.some((root) =>
                isPathUnderRoot(root, canonicalDir),
            );
            if (underWritableAncestor && !explicitlyAuthorized) {
                readOnlySet.add(dir);
            }
        }
        for (const file of hookDeny.files) {
            const canonicalFile = canonicalize(file) ?? file;
            const underWritable = [...writableSet].some((root) =>
                isPathUnderRoot(canonicalFile, root),
            );
            const explicitlyAuthorized = explicitRoots.some((root) => root === canonicalFile);
            if (underWritable && !explicitlyAuthorized) {
                denyWriteFilesSet.add(file);
            }
        }
    }

    return {
        enabled,
        cwd: canonicalize(options.cwd) ?? options.cwd,
        writableRoots: [...writableSet],
        ...(ensureSet.size > 0 ? { ensureWritableDirs: [...ensureSet] } : {}),
        readOnlyDirs: [...readOnlySet],
        denyWriteDirs: hostSensitiveDirs,
        ...(denyWriteFilesSet.size > 0 ? { denyWriteFiles: [...denyWriteFilesSet] } : {}),
        denyReadFiles: denied.files,
        denyReadDirs: [...denied.dirs, ...(denyHostCredentialReads ? hostSensitiveDirs : [])],
        readOnly,
        network,
        requireSandbox,
    };
}

export interface WorkspaceSandboxResolverOptions {
    readonly executionCwd: string;
    readonly workspaceKey: string;
    readonly getAssociatedRoots: () => readonly string[];
    readonly getSessionKind: (sessionId: string) => "main" | "subagent";
    readonly isIm: boolean;
    readonly isBotScope: boolean;
    readonly isMasterBot: () => boolean;
    readonly isReadOnlyTurn: () => boolean;
    readonly isUnattendedTurn: () => boolean;
    readonly getImSandboxPolicy: () => ImSandboxPolicy | undefined;
    readonly manager?: SandboxManager;
}

/**
 * Single workspace sandbox resolver factory shared by the permission reviewer,
 * session shell tools, and read-only subagent attach paths so all three stay
 * consistent on policy derivation.
 */
export function createWorkspaceSandboxResolvers(opts: WorkspaceSandboxResolverOptions): {
    resolveReviewerContext: () => Promise<SandboxReviewContext>;
    createSessionSandboxResolver: (session: {
        sessionId?: string;
        isPlanActive: () => boolean;
        hasPublishArtifact: () => boolean;
    }) => ShellSandboxResolver;
    resolveReadOnlySandbox: ShellSandboxResolver;
} {
    const manager = opts.manager ?? defaultSandboxManager;
    const baseOptions = () => ({
        executionCwd: opts.executionCwd,
        getAssociatedRoots: opts.getAssociatedRoots,
        isIm: opts.isIm,
        isBotScope: opts.isBotScope,
        isMasterBot: opts.isMasterBot,
        isReadOnlyTurn: opts.isReadOnlyTurn,
        isUnattendedTurn: opts.isUnattendedTurn,
        imSandboxPolicy: opts.getImSandboxPolicy(),
    });

    return {
        async resolveReviewerContext() {
            const globalConfig = readGlobalConfig();
            const enabled = isSandboxEnabled(globalConfig.sandbox);
            const network =
                opts.getImSandboxPolicy()?.network ?? getSandboxNetworkMode(globalConfig.sandbox);
            if (!enabled) {
                return { active: false, network };
            }
            const status = await manager.getStatus();
            const fullIsolation = status.available && status.isolationLevel !== "basic";
            return {
                active: fullIsolation,
                ...(status.available ? { backend: status.backend } : {}),
                network,
            };
        },
        createSessionSandboxResolver({ sessionId, isPlanActive, hasPublishArtifact }) {
            return (ctx) => {
                const sessionKind =
                    ctx.sessionKind ?? (sessionId ? opts.getSessionKind(sessionId) : "main");
                const isLocalMain = sessionKind === "main" && !opts.isIm;
                return {
                    manager,
                    policy: resolveWorkspaceSandboxPolicy({
                        cwd: ctx.env.cwd,
                        ...baseOptions(),
                        sessionKind,
                        isPlanActive,
                        ...(isLocalMain && sessionId && hasPublishArtifact()
                            ? {
                                  artifactStagingDir: sessionArtifactStagingDir(
                                      opts.workspaceKey,
                                      sessionId,
                                  ),
                              }
                            : {}),
                    }),
                };
            };
        },
        resolveReadOnlySandbox: (ctx) => ({
            manager,
            policy: resolveWorkspaceSandboxPolicy({
                cwd: ctx.env.cwd,
                ...baseOptions(),
                sessionKind: "subagent",
                forceReadOnly: true,
            }),
        }),
    };
}
