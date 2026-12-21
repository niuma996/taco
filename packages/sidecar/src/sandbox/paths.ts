import { existsSync, realpathSync } from "node:fs";
import { dirname, join, resolve, sep } from "node:path";
import { tacoHome } from "../config/tacoHome.ts";

const DENIED_FILES = ["taco.json", "desktop.json"] as const;
const DENIED_DIRS = ["channels", "signing"] as const;

export function isSafeSandboxPath(value: string): boolean {
    return value.length > 0 && !/[\0\r\n]/.test(value);
}

/**
 * Resolve `target` through its nearest existing ancestor so symlinks like
 * macOS `/tmp -> /private/tmp` and `/var -> /private/var` match kernel rules.
 */
export function canonicalizeSandboxPath(target: string): string | undefined {
    if (!isSafeSandboxPath(target)) return undefined;
    const absolute = resolve(target);
    let probe = absolute;
    const tail: string[] = [];
    while (true) {
        if (existsSync(probe)) {
            try {
                const real = realpathSync(probe);
                const resolved = resolve(real, ...tail);
                return isSafeSandboxPath(resolved) ? resolved : undefined;
            } catch {
                return absolute;
            }
        }
        const parent = dirname(probe);
        if (parent === probe) return absolute;
        tail.unshift(probe.slice(parent.length + (parent.endsWith(sep) ? 0 : 1)));
        probe = parent;
    }
}

/** Deduplicated lexical and realpath forms so deny rules cover both before creation. */
function expandPathVariants(target: string): string[] {
    if (!isSafeSandboxPath(target)) return [];
    const lexical = resolve(target);
    const out = new Set<string>();
    if (isSafeSandboxPath(lexical)) out.add(lexical);
    const canonical = canonicalizeSandboxPath(lexical);
    if (canonical) out.add(canonical);
    return [...out];
}

export function resolveTacoDeniedPaths(home: string = tacoHome()): {
    files: string[];
    dirs: string[];
} {
    const base = resolve(home);
    const files = new Set<string>();
    for (const name of DENIED_FILES) {
        for (const variant of expandPathVariants(join(base, name))) files.add(variant);
    }
    const dirs = new Set<string>();
    for (const name of DENIED_DIRS) {
        for (const variant of expandPathVariants(join(base, name))) dirs.add(variant);
    }
    return { files: [...files], dirs: [...dirs] };
}

/** Deduplicated lexical and realpath forms of `$TACO_HOME` itself for read-only remounting. */
export function resolveTacoHomeReadOnlyDirs(home: string = tacoHome()): string[] {
    return expandPathVariants(resolve(home));
}

/**
 * Pure package/build cache directories so npm, pnpm, uv, pip, go, and Playwright
 * work out of the box without exposing executable or config dirs (e.g. ~/.config,
 * ~/.local/bin, ~/.cargo/bin, ~/.ssh).
 */
export function resolveToolchainCacheRoots(userHome: string, platform: NodeJS.Platform): string[] {
    if (!isSafeSandboxPath(userHome)) return [];
    if (platform === "darwin") {
        return [
            join(userHome, "Library", "Caches"),
            join(userHome, "Library", "pnpm"),
            join(userHome, ".npm"),
            join(userHome, ".cache"),
        ];
    }
    if (platform === "linux") {
        return [
            join(userHome, ".cache"),
            join(userHome, ".npm"),
            join(userHome, ".local", "share", "pnpm"),
        ];
    }
    return [];
}
