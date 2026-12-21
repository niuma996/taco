import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import type { ImSandboxPolicy, TacoGlobalConfigShape } from "@taco-ai/protocol";
import { resolveMasterTacoHomeAccess } from "../bots/masterAccessPolicy.ts";
import { readGlobalConfig } from "../config/config.ts";
import {
    getSandboxNetworkMode,
    isSandboxEnabled,
    isToolchainCachesAllowed,
} from "../config/configValidators.ts";
import { tacoHome } from "../config/tacoHome.ts";
import {
    canonicalizeSandboxPath,
    resolveHostSensitiveDirs,
    resolveLinuxEnsureCacheDirs,
    resolveTacoDeniedPaths,
    resolveTacoHomeReadOnlyDirs,
    resolveToolchainCacheRoots,
} from "./paths.ts";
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
 */
export function resolveWorkspaceSandboxPolicy(options: ResolveSandboxPolicyOptions): SandboxPolicy {
    const globalConfig = (options.readConfig ?? readGlobalConfig)();
    const enabled = isSandboxEnabled(globalConfig.sandbox);
    const home = options.home ?? tacoHome();
    const userHome = options.userHome ?? homedir();
    const platform = options.platform ?? process.platform;
    const readOnly = Boolean(
        options.forceReadOnly || options.isPlanActive?.() || options.isReadOnlyTurn?.(),
    );
    const denied = resolveTacoDeniedPaths(home);
    const hostSensitiveDirs = resolveHostSensitiveDirs(userHome);
    const denyHostCredentialReads = Boolean(options.isIm || options.isUnattendedTurn?.());
    const allowToolchainCaches = !options.isIm && isToolchainCachesAllowed(globalConfig.sandbox);
    const network = options.imSandboxPolicy?.network ?? getSandboxNetworkMode(globalConfig.sandbox);
    const requireSandbox = Boolean(options.imSandboxPolicy?.requireSandbox);

    const writableSet = new Set<string>();
    const ensureSet = new Set<string>();
    if (!readOnly) {
        const candidates: string[] = [
            options.cwd,
            ...(options.executionCwd ? [options.executionCwd] : []),
            ...(options.getAssociatedRoots?.() ?? []),
            ...(globalConfig.commandPermissions?.allowedDirectories ?? []),
            tmpdir(),
        ];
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
        for (const candidate of candidates) {
            const canonical = canonicalizeSandboxPath(candidate);
            if (canonical) writableSet.add(canonical);
        }
        for (const candidate of ensureCandidates) {
            const canonical = canonicalizeSandboxPath(candidate);
            if (canonical) ensureSet.add(canonical);
        }
    }

    return {
        enabled,
        cwd: canonicalizeSandboxPath(options.cwd) ?? options.cwd,
        writableRoots: [...writableSet],
        ...(ensureSet.size > 0 ? { ensureWritableDirs: [...ensureSet] } : {}),
        readOnlyDirs: resolveTacoHomeReadOnlyDirs(home),
        denyWriteDirs: hostSensitiveDirs,
        denyReadFiles: denied.files,
        denyReadDirs: [...denied.dirs, ...(denyHostCredentialReads ? hostSensitiveDirs : [])],
        readOnly,
        network,
        requireSandbox,
    };
}
