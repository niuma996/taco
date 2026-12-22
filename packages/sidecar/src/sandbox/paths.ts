import { existsSync, realpathSync } from "node:fs";
import { dirname, join, resolve, sep } from "node:path";
import { tacoHome } from "../config/tacoHome.ts";
import { commandOnPath } from "../lib/commandOnPath.ts";

const DENIED_FILES = ["taco.json", "desktop.json"] as const;
const DENIED_DIRS = ["channels", "signing"] as const;
const HOST_SENSITIVE_CREDENTIAL_DIRS = [".ssh", ".aws", ".gnupg", ".kube"] as const;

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

/** Deduplicated lexical and realpath forms of host credential dirs under `userHome`. */
export function resolveHostSensitiveDirs(userHome: string): string[] {
    if (!isSafeSandboxPath(userHome)) return [];
    const base = resolve(userHome);
    const out = new Set<string>();
    for (const name of HOST_SENSITIVE_CREDENTIAL_DIRS) {
        for (const variant of expandPathVariants(join(base, name))) out.add(variant);
    }
    return [...out];
}

interface ToolCacheEntry {
    readonly relPath: string;
    /** Top-level tool home relative to userHome whose presence indicates the tool is used. */
    readonly toolHomeRel: string;
    /** CLI binary name whose presence on PATH indicates the tool is installed. */
    readonly bin?: string;
}

const COMMON_TOOL_CACHE_ENTRIES: readonly ToolCacheEntry[] = [
    { relPath: ".npm", toolHomeRel: ".npm", bin: "npm" },
    { relPath: join(".bun", "install", "cache"), toolHomeRel: ".bun", bin: "bun" },
    { relPath: join(".yarn", "berry", "cache"), toolHomeRel: ".yarn", bin: "yarn" },
    { relPath: join("go", "pkg"), toolHomeRel: "go", bin: "go" },
    { relPath: join(".cargo", "registry"), toolHomeRel: ".cargo", bin: "cargo" },
    { relPath: join(".cargo", "git"), toolHomeRel: ".cargo", bin: "cargo" },
    { relPath: join(".m2", "repository"), toolHomeRel: ".m2", bin: "mvn" },
    { relPath: join(".gradle", "caches"), toolHomeRel: ".gradle", bin: "gradle" },
    { relPath: join(".gradle", "wrapper"), toolHomeRel: ".gradle", bin: "gradle" },
    { relPath: join(".gradle", "daemon"), toolHomeRel: ".gradle", bin: "gradle" },
    { relPath: join(".ivy2", "cache"), toolHomeRel: ".ivy2", bin: "sbt" },
    { relPath: join(".sbt", "boot"), toolHomeRel: ".sbt", bin: "sbt" },
    { relPath: join(".nuget", "packages"), toolHomeRel: ".nuget", bin: "dotnet" },
    { relPath: join(".bundle", "cache"), toolHomeRel: ".bundle", bin: "bundle" },
    { relPath: join(".composer", "cache"), toolHomeRel: ".composer", bin: "composer" },
    { relPath: join(".conda", "pkgs"), toolHomeRel: ".conda", bin: "conda" },
];

const LINUX_EXTRA_TOOL_CACHE_ENTRIES: readonly ToolCacheEntry[] = [
    {
        relPath: join(".local", "share", "pnpm"),
        toolHomeRel: join(".local", "share", "pnpm"),
        bin: "pnpm",
    },
];

/**
 * Pure package/build cache directories across common ecosystems so toolchains
 * work out of the box without exposing executable (`bin`) or config/hook dirs
 * (e.g. `~/.config`, `~/.local/bin`, `~/.cargo/bin`, `~/.cargo/config.toml`,
 * `~/go/bin`, `~/.gradle/init.d`, `~/.ssh`).
 */
export function resolveToolchainCacheRoots(
    userHome: string,
    platform: NodeJS.Platform,
    env: NodeJS.ProcessEnv = process.env,
): string[] {
    if (!isSafeSandboxPath(userHome)) return [];
    const common = [
        join(userHome, ".cache"),
        ...COMMON_TOOL_CACHE_ENTRIES.map((entry) => join(userHome, entry.relPath)),
    ];
    if (platform === "darwin") {
        return [
            join(userHome, "Library", "Caches"),
            join(userHome, "Library", "pnpm"),
            join(userHome, ".matplotlib"),
            ...common,
        ];
    }
    if (platform === "linux") {
        return [
            ...common,
            ...LINUX_EXTRA_TOOL_CACHE_ENTRIES.map((entry) => join(userHome, entry.relPath)),
        ];
    }
    if (platform === "win32") {
        const localAppData =
            env.LOCALAPPDATA && isSafeSandboxPath(env.LOCALAPPDATA)
                ? env.LOCALAPPDATA
                : join(userHome, "AppData", "Local");
        const appData =
            env.APPDATA && isSafeSandboxPath(env.APPDATA)
                ? env.APPDATA
                : join(userHome, "AppData", "Roaming");
        return [
            join(localAppData, "npm-cache"),
            join(appData, "npm-cache"),
            join(localAppData, "pnpm", "store"),
            join(localAppData, "pip", "Cache"),
            join(localAppData, "uv", "cache"),
            join(localAppData, "go-build"),
            ...common,
        ];
    }
    return [];
}

/**
 * Linux cache directories to create (`0o700`) before `bwrap` bind-mounting.
 * Always ensures `~/.cache`; ecosystem-specific caches are created only when
 * their tool home already exists or their CLI is on `PATH`.
 */
export function resolveLinuxEnsureCacheDirs(
    userHome: string,
    pathExists: (p: string) => boolean = existsSync,
    hasCommand: (bin: string) => boolean = commandOnPath,
): string[] {
    if (!isSafeSandboxPath(userHome)) return [];
    const out = new Set<string>([join(userHome, ".cache")]);
    const binCache = new Map<string, boolean>();
    const isInstalled = (bin: string | undefined): boolean => {
        if (!bin) return false;
        let hit = binCache.get(bin);
        if (hit === undefined) {
            hit = hasCommand(bin);
            binCache.set(bin, hit);
        }
        return hit;
    };
    for (const entry of [...COMMON_TOOL_CACHE_ENTRIES, ...LINUX_EXTRA_TOOL_CACHE_ENTRIES]) {
        const target = join(userHome, entry.relPath);
        if (pathExists(target)) continue;
        if (pathExists(join(userHome, entry.toolHomeRel)) || isInstalled(entry.bin)) {
            out.add(target);
        }
    }
    return [...out];
}
