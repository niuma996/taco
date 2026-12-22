import { execFile } from "node:child_process";
import {
    closeSync,
    existsSync,
    constants as fsConstants,
    fstatSync,
    lstatSync,
    mkdirSync,
    openSync,
    rmdirSync,
    unlinkSync,
} from "node:fs";
import { dirname } from "node:path";
import { promisify } from "node:util";
import { commandOnPath } from "../../lib/commandOnPath.ts";
import { scrubbedProcessEnv } from "../../runtime/models/providerKeyStore.ts";
import { canonicalizeSandboxPath, isPathUnderRoot, isSafeSandboxPath } from "../paths.ts";
import type { SandboxPolicy, SandboxStrategy, SpawnSpec } from "../types.ts";

const execFileAsync = promisify(execFile);
const PROBE_TIMEOUT_MS = 3_000;
const BASE_NAMESPACE_ARGS = [
    "--unshare-pid",
    "--unshare-ipc",
    "--unshare-uts",
    "--die-with-parent",
] as const;

function sortedUniqueExisting(
    paths: readonly string[],
    pathExists: (p: string) => boolean,
): string[] {
    return [...new Set(paths.filter((p) => isSafeSandboxPath(p) && pathExists(p)))].sort(
        (a, b) => a.length - b.length,
    );
}

/**
 * Build bubblewrap argv with isolated PID/IPC/UTS namespaces, a read-only root,
 * depth-sorted mounts (so read-only `$TACO_HOME` locks ancestors before explicit
 * writable subdirs are re-bound), and credential masks applied last.
 */
export function buildBwrapArgs(
    spec: SpawnSpec,
    policy: SandboxPolicy,
    pathExists: (p: string) => boolean = existsSync,
): string[] {
    const args: string[] = [
        "--ro-bind",
        "/",
        "/",
        "--dev",
        "/dev",
        "--proc",
        "/proc",
        ...BASE_NAMESPACE_ARGS,
    ];

    if (policy.network === "deny") {
        args.push("--unshare-net");
    }

    if (!policy.readOnly) {
        type MountEntry = { kind: "bind" | "ro-bind"; path: string };
        const seen = new Set<string>();
        const mounts: MountEntry[] = [];
        const addMount = (kind: MountEntry["kind"], raw: string) => {
            if (!isSafeSandboxPath(raw) || !pathExists(raw)) return;
            const key = `${kind}:${raw}`;
            if (seen.has(key)) return;
            seen.add(key);
            mounts.push({ kind, path: raw });
        };
        for (const root of policy.writableRoots) addMount("bind", root);
        for (const dir of policy.readOnlyDirs ?? []) addMount("ro-bind", dir);
        // Sort by path depth; on ties put "bind" before "ro-bind" so read-only wins.
        mounts.sort((a, b) => {
            if (a.path.length !== b.path.length) return a.path.length - b.path.length;
            if (a.kind === b.kind) return 0;
            return a.kind === "bind" ? -1 : 1;
        });
        for (const mount of mounts) {
            args.push(mount.kind === "bind" ? "--bind" : "--ro-bind", mount.path, mount.path);
        }
        // Remount host credential dirs read-only after writable roots so writes stay blocked.
        for (const dir of sortedUniqueExisting(policy.denyWriteDirs ?? [], pathExists)) {
            args.push("--ro-bind", dir, dir);
        }
        // Bind existing config/hook files onto themselves read-only (never `/dev/null`,
        // which would mask reads and wipe e.g. `~/.cargo/config.toml`).
        for (const file of sortedUniqueExisting(policy.denyWriteFiles ?? [], pathExists)) {
            args.push("--ro-bind", file, file);
        }
    }

    for (const dir of sortedUniqueExisting(policy.denyReadDirs, pathExists)) {
        args.push("--tmpfs", dir);
    }

    for (const file of sortedUniqueExisting(policy.denyReadFiles, pathExists)) {
        args.push("--ro-bind", "/dev/null", file);
    }

    if (isSafeSandboxPath(spec.cwd) && pathExists(spec.cwd)) {
        args.push("--chdir", spec.cwd);
    }

    const inner =
        spec.args === null ? ["/bin/sh", "-c", spec.command] : [spec.command, ...spec.args];
    args.push("--", ...inner);
    return args;
}

function defaultRunProbe(bin: string): Promise<{ ok: boolean; detail?: string }> {
    return execFileAsync(
        bin,
        [
            "--ro-bind",
            "/",
            "/",
            "--dev",
            "/dev",
            "--proc",
            "/proc",
            ...BASE_NAMESPACE_ARGS,
            "--",
            "sh",
            "-c",
            "true",
        ],
        { timeout: PROBE_TIMEOUT_MS, env: scrubbedProcessEnv() },
    )
        .then(() => ({ ok: true }))
        .catch((error) => ({
            ok: false,
            detail: error instanceof Error ? error.message.split("\n")[0] : String(error),
        }));
}

type PlaceholderIdentity = { readonly dev: bigint; readonly ino: bigint };

function createRealPlaceholderFile(path: string, mode: number): PlaceholderIdentity {
    const fd = openSync(
        path,
        fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_WRONLY,
        mode,
    );
    try {
        const stat = fstatSync(fd, { bigint: true });
        return { dev: stat.dev, ino: stat.ino };
    } finally {
        closeSync(fd);
    }
}

function createRealPlaceholderDir(path: string, mode: number): PlaceholderIdentity | undefined {
    mkdirSync(path, { mode });
    try {
        const stat = lstatSync(path, { bigint: true });
        return stat.isDirectory() ? { dev: stat.dev, ino: stat.ino } : undefined;
    } catch {
        return undefined;
    }
}

export function createLinuxBwrapStrategy(deps?: {
    resolveBinary?: () => string | undefined;
    runProbe?: (bin: string) => Promise<{ ok: boolean; detail?: string }>;
    pathExists?: (p: string) => boolean;
    ensureDir?: (p: string) => void;
    createExclusiveDir?: (p: string, mode: number) => void;
    createExclusiveFile?: (p: string, mode: number) => void;
    removeDir?: (p: string) => void;
    removeFile?: (p: string) => void;
}): SandboxStrategy {
    const resolveBinary =
        deps?.resolveBinary ?? (() => (commandOnPath("bwrap") ? "bwrap" : undefined));
    const runProbe = deps?.runProbe ?? defaultRunProbe;
    const useRealFs = deps?.pathExists === undefined;
    const pathExists = deps?.pathExists ?? existsSync;
    const ensureDir =
        deps?.ensureDir ?? ((p: string) => mkdirSync(p, { recursive: true, mode: 0o700 }));
    // When callers inject a mocked `pathExists` without custom creators, skip
    // ephemeral host filesystem writes so unit tests never touch fake paths.
    const canCreatePlaceholders =
        useRealFs ||
        (deps?.createExclusiveDir !== undefined && deps?.createExclusiveFile !== undefined);
    const createExclusiveDir = (p: string, mode: number): PlaceholderIdentity | undefined => {
        if (deps?.createExclusiveDir) {
            deps.createExclusiveDir(p, mode);
            return undefined;
        }
        return createRealPlaceholderDir(p, mode);
    };
    const createExclusiveFile = (p: string, mode: number): PlaceholderIdentity | undefined => {
        if (deps?.createExclusiveFile) {
            deps.createExclusiveFile(p, mode);
            return undefined;
        }
        return createRealPlaceholderFile(p, mode);
    };
    const removeDir = deps?.removeDir ?? ((p: string) => rmdirSync(p));
    const removeFile = deps?.removeFile ?? ((p: string) => unlinkSync(p));
    interface PlaceholderEntry {
        readonly kind: "file" | "dir";
        count: number;
        readonly identity?: PlaceholderIdentity;
    }
    interface AcquiredPlaceholder {
        readonly target: string;
        readonly entry: PlaceholderEntry;
    }
    const placeholderRefs = new Map<string, PlaceholderEntry>();
    const isUntouchedPlaceholder = (
        path: string,
        ref: Pick<PlaceholderEntry, "kind" | "identity">,
    ): boolean => {
        if (!useRealFs || !ref.identity) return true;
        try {
            const stat = lstatSync(path, { bigint: true });
            if (ref.kind === "file") {
                return (
                    stat.isFile() &&
                    stat.size === 0n &&
                    stat.dev === ref.identity.dev &&
                    stat.ino === ref.identity.ino
                );
            }
            return (
                stat.isDirectory() && stat.dev === ref.identity.dev && stat.ino === ref.identity.ino
            );
        } catch {
            return false;
        }
    };
    const reuseIfUntouched = (
        target: string,
        acquired: AcquiredPlaceholder[],
        seenAcquired: Set<string>,
    ): void => {
        const entry = placeholderRefs.get(target);
        if (!entry) return;
        if (!isUntouchedPlaceholder(target, entry)) {
            placeholderRefs.delete(target);
            return;
        }
        entry.count += 1;
        acquired.push({ target, entry });
        seenAcquired.add(target);
    };
    const keyFor = (target: string): string =>
        useRealFs ? (canonicalizeSandboxPath(target) ?? target) : target;
    const isAlreadyExists = (err: unknown): boolean =>
        (err as { code?: string } | null)?.code === "EEXIST";
    const acquireEphemeralPath = (
        rawTarget: string,
        kind: "file" | "dir",
        enclosingRoot: string,
        acquired: AcquiredPlaceholder[],
        seenAcquired: Set<string>,
    ): void => {
        const target = keyFor(rawTarget);
        if (seenAcquired.has(target)) return;
        if (pathExists(target)) {
            reuseIfUntouched(target, acquired, seenAcquired);
            return;
        }
        const root = keyFor(enclosingRoot);
        const parents: string[] = [];
        let cursor = dirname(target);
        while (cursor !== root && isPathUnderRoot(cursor, root)) {
            parents.push(cursor);
            const next = dirname(cursor);
            if (next === cursor) break;
            cursor = next;
        }
        parents.reverse();
        for (const parent of parents) {
            if (seenAcquired.has(parent)) continue;
            if (pathExists(parent)) {
                reuseIfUntouched(parent, acquired, seenAcquired);
                continue;
            }
            try {
                const identity = createExclusiveDir(parent, 0o700);
                const entry: PlaceholderEntry = { kind: "dir", count: 1, identity };
                placeholderRefs.set(parent, entry);
                acquired.push({ target: parent, entry });
                seenAcquired.add(parent);
            } catch (err) {
                if (isAlreadyExists(err)) {
                    reuseIfUntouched(parent, acquired, seenAcquired);
                    continue;
                }
                return;
            }
        }
        try {
            const identity =
                kind === "dir"
                    ? createExclusiveDir(target, 0o500)
                    : createExclusiveFile(target, 0o400);
            const entry: PlaceholderEntry = { kind, count: 1, identity };
            placeholderRefs.set(target, entry);
            acquired.push({ target, entry });
            seenAcquired.add(target);
        } catch (err) {
            if (isAlreadyExists(err)) {
                reuseIfUntouched(target, acquired, seenAcquired);
            }
        }
    };
    let cachedBinary: string | undefined;

    return {
        id: "bwrap",
        async probe() {
            const bin = resolveBinary();
            if (!bin) {
                cachedBinary = undefined;
                return { backend: "bwrap", available: false, reason: "bwrap_not_found" };
            }
            const result = await runProbe(bin);
            if (result.ok) {
                cachedBinary = bin;
                return { backend: "bwrap", available: true, isolationLevel: "full" };
            }
            cachedBinary = undefined;
            return {
                backend: "bwrap",
                available: false,
                reason: "bwrap_userns_blocked",
                ...(result.detail ? { detail: result.detail } : {}),
            };
        },
        async wrap(spec: SpawnSpec, policy: SandboxPolicy) {
            const bin = cachedBinary ?? resolveBinary();
            if (!bin) return { applied: false, backend: "none", spec };
            const acquired: AcquiredPlaceholder[] = [];
            if (!policy.readOnly) {
                for (const dir of policy.ensureWritableDirs ?? []) {
                    if (!isSafeSandboxPath(dir) || pathExists(dir)) continue;
                    try {
                        ensureDir(dir);
                    } catch {
                        // Best-effort: leave unmounted if creation fails.
                    }
                }
                // Materialize missing protected dirs when an ancestor (e.g. $HOME) is writable
                // so bwrap can immediately lock them with --ro-bind or --tmpfs. Skip paths already
                // covered by a read-only parent mount (e.g. `$TACO_HOME/channels`).
                const readOnlyDirs = policy.readOnlyDirs ?? [];
                const sensitiveDirs = [...(policy.denyWriteDirs ?? []), ...policy.denyReadDirs];
                for (const dir of sensitiveDirs) {
                    if (!isSafeSandboxPath(dir) || pathExists(dir)) continue;
                    if (!policy.writableRoots.some((root) => isPathUnderRoot(dir, root))) continue;
                    if (readOnlyDirs.some((roDir) => isPathUnderRoot(dir, roDir))) continue;
                    try {
                        ensureDir(dir);
                    } catch {
                        // Best-effort: continue with existing mount protections.
                    }
                }

                // Bind missing `readOnlyDirs` and `denyWriteFiles` under writable roots using
                // ref-counted ephemeral placeholders so commands cannot create them while active,
                // and remove them when all concurrent commands using them exit.
                if (canCreatePlaceholders) {
                    const seenAcquired = new Set<string>();
                    const writableRoots = policy.writableRoots.map(keyFor);
                    const findEnclosingRoot = (raw: string): string | undefined => {
                        const target = keyFor(raw);
                        return writableRoots.find(
                            (root) => isPathUnderRoot(target, root) && target !== root,
                        );
                    };
                    const sortedReadOnly = [...new Set(readOnlyDirs.filter(isSafeSandboxPath))]
                        .map(keyFor)
                        .sort((a, b) => a.length - b.length);
                    const coveredReadOnlyDirs: string[] = [];
                    for (const dir of sortedReadOnly) {
                        const enclosingRoot = findEnclosingRoot(dir);
                        if (!enclosingRoot) {
                            if (pathExists(dir)) coveredReadOnlyDirs.push(dir);
                            continue;
                        }
                        if (
                            coveredReadOnlyDirs.some(
                                (parent) => isPathUnderRoot(dir, parent) && dir !== parent,
                            )
                        ) {
                            continue;
                        }
                        acquireEphemeralPath(dir, "dir", enclosingRoot, acquired, seenAcquired);
                        if (pathExists(dir)) coveredReadOnlyDirs.push(dir);
                    }
                    for (const rawFile of policy.denyWriteFiles ?? []) {
                        if (!isSafeSandboxPath(rawFile)) continue;
                        const file = keyFor(rawFile);
                        const enclosingRoot = findEnclosingRoot(file);
                        if (!enclosingRoot) continue;
                        if (coveredReadOnlyDirs.some((dir) => isPathUnderRoot(file, dir))) continue;
                        acquireEphemeralPath(file, "file", enclosingRoot, acquired, seenAcquired);
                    }
                }
            }
            let cleaned = false;
            const cleanup =
                acquired.length > 0
                    ? () => {
                          if (cleaned) return;
                          cleaned = true;
                          for (let i = acquired.length - 1; i >= 0; i--) {
                              const item = acquired[i];
                              if (!item) continue;
                              // Ignore stale cleanups if a newer generation replaced this entry.
                              if (placeholderRefs.get(item.target) !== item.entry) continue;
                              item.entry.count -= 1;
                              if (item.entry.count > 0) continue;
                              placeholderRefs.delete(item.target);
                              if (!isUntouchedPlaceholder(item.target, item.entry)) continue;
                              try {
                                  if (item.entry.kind === "file") removeFile(item.target);
                                  else removeDir(item.target);
                              } catch {
                                  // Ignore ENOENT / ENOTEMPTY if user files appeared in a parent dir.
                              }
                          }
                      }
                    : undefined;
            return {
                applied: true,
                backend: "bwrap",
                isolationLevel: "full",
                spec: {
                    command: bin,
                    args: buildBwrapArgs(spec, policy, pathExists),
                    cwd: spec.cwd,
                    env: spec.env,
                },
                ...(cleanup ? { cleanup } : {}),
            };
        },
    };
}
