import { existsSync, lstatSync, readFileSync, realpathSync, statSync } from "node:fs";
import { basename, dirname, join, resolve, sep } from "node:path";
import { tacoHome } from "../config/tacoHome.ts";
import { commandOnPath } from "../lib/commandOnPath.ts";

const DENIED_FILES = ["taco.json", "desktop.json"] as const;
const DENIED_DIRS = ["channels", "signing"] as const;
const HOST_SENSITIVE_CREDENTIAL_DIRS = [".ssh", ".aws", ".gnupg", ".kube"] as const;
const HOST_BUILD_HOOK_DENY_DIRS = [
    ".config",
    join(".local", "bin"),
    join("go", "bin"),
    join(".cargo", "bin"),
    join(".gradle", "init.d"),
] as const;
const HOST_BUILD_HOOK_DENY_FILES = [
    join(".cargo", "config.toml"),
    join(".cargo", "config"),
    ".bashrc",
    ".zshrc",
    ".zprofile",
    ".profile",
    ".gitconfig",
] as const;

export function isSafeSandboxPath(value: string): boolean {
    return value.length > 0 && !/[\0\r\n]/.test(value);
}

/** True when `target` equals `root` or lies strictly beneath `root` on POSIX/Windows separators. */
export function isPathUnderRoot(target: string, root: string): boolean {
    if (!isSafeSandboxPath(target) || !isSafeSandboxPath(root)) return false;
    const normTarget = target.length > 1 ? target.replace(/[\\/]+$/, "") : target;
    const normRoot = root.length > 1 ? root.replace(/[\\/]+$/, "") : root;
    if (normTarget === normRoot) return true;
    const prefix = normRoot === "/" ? "/" : `${normRoot}/`;
    const winPrefix = normRoot.endsWith("\\") ? normRoot : `${normRoot}\\`;
    return normTarget.startsWith(prefix) || normTarget.startsWith(winPrefix);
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

/** Host config, executable bin, and build-hook paths kept read-only when an ancestor (e.g. `$HOME`) is writable. */
export function resolveHostBuildHookDenyPaths(userHome: string): {
    dirs: string[];
    files: string[];
} {
    if (!isSafeSandboxPath(userHome)) return { dirs: [], files: [] };
    const base = resolve(userHome);
    const dirs = new Set<string>();
    for (const rel of HOST_BUILD_HOOK_DENY_DIRS) {
        for (const variant of expandPathVariants(join(base, rel))) dirs.add(variant);
    }
    const files = new Set<string>();
    for (const rel of HOST_BUILD_HOOK_DENY_FILES) {
        for (const variant of expandPathVariants(join(base, rel))) files.add(variant);
    }
    return { dirs: [...dirs], files: [...files] };
}

export interface LinkedWorktreeSandboxPaths {
    readonly writableDirs: string[];
    readonly readOnlyDirs: string[];
    readonly denyWriteFiles: string[];
}

function isRegularFile(path: string): boolean {
    return existsSync(path) && lstatSync(path).isFile();
}

function isExistingDir(path: string): boolean {
    return existsSync(path) && statSync(path).isDirectory();
}

/**
 * Resolve sandbox paths for an authentic linked Git worktree (`.git` file
 * pointing to `<commonDir>/worktrees/<leaf>` with a matching back-pointer).
 * Fails closed on symlinks, arbitrary `gitdir` targets, or mismatched
 * `commondir` layouts, and exposes only narrow mutable subpaths so
 * `.git/config`, `config.worktree`, `.git/hooks`, and main checkout state
 * remain write-protected.
 */
export function resolveLinkedWorktreeGitDirs(cwd: string): LinkedWorktreeSandboxPaths | undefined {
    if (!isSafeSandboxPath(cwd)) return undefined;
    try {
        let dir = canonicalizeSandboxPath(cwd) ?? resolve(cwd);
        while (true) {
            const dotGit = join(dir, ".git");
            if (existsSync(dotGit)) {
                const dotGitStat = lstatSync(dotGit);
                if (dotGitStat.isSymbolicLink() || dotGitStat.isDirectory()) return undefined;
                if (!dotGitStat.isFile()) return undefined;

                const text = readFileSync(dotGit, "utf8");
                const match = /^gitdir:\s*(.+)$/m.exec(text);
                const rawGitDir = match?.[1]?.trim();
                if (!rawGitDir || !isSafeSandboxPath(rawGitDir)) return undefined;

                const resolvedGitDir = resolve(dir, rawGitDir);
                if (!isExistingDir(resolvedGitDir)) return undefined;
                const gitDir = canonicalizeSandboxPath(resolvedGitDir);
                if (!gitDir || gitDir === "/") return undefined;

                const commondirFile = join(gitDir, "commondir");
                const gitdirBackFile = join(gitDir, "gitdir");
                const wtHeadFile = join(gitDir, "HEAD");
                if (
                    !isRegularFile(commondirFile) ||
                    !isRegularFile(gitdirBackFile) ||
                    !isRegularFile(wtHeadFile)
                ) {
                    return undefined;
                }

                // Bidirectional back-pointer ensures `.git` cannot adopt an unrelated repo's gitDir.
                const rawBack = readFileSync(gitdirBackFile, "utf8").trim();
                if (!rawBack || !isSafeSandboxPath(rawBack)) return undefined;
                const backDotGit = canonicalizeSandboxPath(resolve(gitDir, rawBack));
                const expectedDotGit = canonicalizeSandboxPath(dotGit);
                if (!backDotGit || !expectedDotGit || backDotGit !== expectedDotGit) {
                    return undefined;
                }

                const rawCommon = readFileSync(commondirFile, "utf8").trim();
                if (!rawCommon || !isSafeSandboxPath(rawCommon)) return undefined;
                const resolvedCommon = resolve(gitDir, rawCommon);
                if (!isExistingDir(resolvedCommon)) return undefined;
                const commonDir = canonicalizeSandboxPath(resolvedCommon);
                if (!commonDir || commonDir === "/") return undefined;

                // Structural containment: gitDir must live directly under `<commonDir>/worktrees/<leaf>`.
                if (
                    basename(dirname(gitDir)) !== "worktrees" ||
                    dirname(dirname(gitDir)) !== commonDir ||
                    isPathUnderRoot(dir, commonDir)
                ) {
                    return undefined;
                }

                // Authentic Git commonDir markers.
                if (
                    !isRegularFile(join(commonDir, "HEAD")) ||
                    !isExistingDir(join(commonDir, "objects")) ||
                    !isExistingDir(join(commonDir, "refs"))
                ) {
                    return undefined;
                }

                const readOnlyDirs = new Set<string>();
                for (const variant of expandPathVariants(join(gitDir, "hooks"))) {
                    readOnlyDirs.add(variant);
                }
                for (const variant of expandPathVariants(join(commonDir, "hooks"))) {
                    readOnlyDirs.add(variant);
                }

                const denyWriteFiles = new Set<string>();
                const protectedFiles = [
                    join(gitDir, "config"),
                    join(gitDir, "config.lock"),
                    join(gitDir, "config.worktree"),
                    join(gitDir, "config.worktree.lock"),
                    join(gitDir, "commondir"),
                    join(gitDir, "gitdir"),
                    join(commonDir, "config"),
                    join(commonDir, "config.lock"),
                ];
                for (const file of protectedFiles) {
                    for (const variant of expandPathVariants(file)) {
                        denyWriteFiles.add(variant);
                    }
                }

                return {
                    writableDirs: [
                        gitDir,
                        join(commonDir, "objects"),
                        join(commonDir, "refs"),
                        join(commonDir, "logs"),
                    ],
                    readOnlyDirs: [...readOnlyDirs],
                    denyWriteFiles: [...denyWriteFiles],
                };
            }
            const parent = dirname(dir);
            if (parent === dir) return undefined;
            dir = parent;
        }
    } catch {
        return undefined;
    }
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

const COMMAND_ON_PATH_TTL_MS = 30_000;
const COMMAND_ON_PATH_MAX_ENTRIES = 64;
const commandOnPathCache = new Map<string, { value: boolean; expiresAt: number }>();

function cachedCommandOnPath(bin: string): boolean {
    const key = `${process.env.PATH ?? ""}\0${bin}`;
    const now = Date.now();
    const hit = commandOnPathCache.get(key);
    if (hit && hit.expiresAt > now) return hit.value;
    if (commandOnPathCache.size >= COMMAND_ON_PATH_MAX_ENTRIES) {
        for (const [entryKey, entry] of commandOnPathCache) {
            if (entry.expiresAt <= now) commandOnPathCache.delete(entryKey);
        }
        if (commandOnPathCache.size >= COMMAND_ON_PATH_MAX_ENTRIES) {
            const oldestKey = commandOnPathCache.keys().next().value;
            if (oldestKey !== undefined) commandOnPathCache.delete(oldestKey);
        }
    }
    const value = commandOnPath(bin);
    commandOnPathCache.set(key, { value, expiresAt: now + COMMAND_ON_PATH_TTL_MS });
    return value;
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
    const useGlobalCache = hasCommand === commandOnPath;
    const binCache = new Map<string, boolean>();
    const isInstalled = (bin: string | undefined): boolean => {
        if (!bin) return false;
        let hit = binCache.get(bin);
        if (hit === undefined) {
            hit = useGlobalCache ? cachedCommandOnPath(bin) : hasCommand(bin);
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
