import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import type { TacoGlobalConfigShape } from "@taco-ai/protocol";
import { resolveMasterTacoHomeAccess } from "../bots/masterAccessPolicy.ts";
import { readGlobalConfig } from "../config/config.ts";
import { isSandboxEnabled } from "../config/configValidators.ts";
import { tacoHome } from "../config/tacoHome.ts";
import {
    canonicalizeSandboxPath,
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
    const platform = options.platform ?? process.platform;
    const readOnly = Boolean(
        options.forceReadOnly || options.isPlanActive?.() || options.isReadOnlyTurn?.(),
    );
    const denied = resolveTacoDeniedPaths(home);

    const writableSet = new Set<string>();
    if (!readOnly) {
        const candidates: string[] = [
            options.cwd,
            ...(options.executionCwd ? [options.executionCwd] : []),
            ...(options.getAssociatedRoots?.() ?? []),
            ...(globalConfig.commandPermissions?.allowedDirectories ?? []),
            tmpdir(),
        ];
        if (platform !== "win32") candidates.push("/tmp");
        if (!options.isIm) {
            candidates.push(...resolveToolchainCacheRoots(options.userHome ?? homedir(), platform));
        }
        if (options.sessionKind === "main" && !options.isIm) {
            if (options.isMasterBot?.()) {
                candidates.push(...resolveMasterTacoHomeAccess(home).writableRoots);
            } else if (!options.isBotScope) {
                candidates.push(join(home, "skills"), join(home, "agents"));
            }
            if (options.artifactStagingDir) {
                candidates.push(options.artifactStagingDir);
            }
        }
        for (const candidate of candidates) {
            const canonical = canonicalizeSandboxPath(candidate);
            if (canonical) writableSet.add(canonical);
        }
    }

    return {
        enabled,
        cwd: canonicalizeSandboxPath(options.cwd) ?? options.cwd,
        writableRoots: [...writableSet],
        readOnlyDirs: resolveTacoHomeReadOnlyDirs(home),
        denyReadFiles: denied.files,
        denyReadDirs: denied.dirs,
        readOnly,
        network: "allow",
    };
}
