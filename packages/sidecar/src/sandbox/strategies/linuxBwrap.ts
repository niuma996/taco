import { execFile } from "node:child_process";
import { existsSync, mkdirSync } from "node:fs";
import { promisify } from "node:util";
import { commandOnPath } from "../../lib/commandOnPath.ts";
import { scrubbedProcessEnv } from "../../runtime/models/providerKeyStore.ts";
import { isSafeSandboxPath } from "../paths.ts";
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

function isPathUnderRoot(target: string, root: string): boolean {
    if (!isSafeSandboxPath(target) || !isSafeSandboxPath(root)) return false;
    if (target === root) return true;
    const prefix = root === "/" ? "/" : `${root}/`;
    return target.startsWith(prefix);
}

export function createLinuxBwrapStrategy(deps?: {
    resolveBinary?: () => string | undefined;
    runProbe?: (bin: string) => Promise<{ ok: boolean; detail?: string }>;
    pathExists?: (p: string) => boolean;
    ensureDir?: (p: string) => void;
}): SandboxStrategy {
    const resolveBinary =
        deps?.resolveBinary ?? (() => (commandOnPath("bwrap") ? "bwrap" : undefined));
    const runProbe = deps?.runProbe ?? defaultRunProbe;
    const pathExists = deps?.pathExists ?? existsSync;
    const ensureDir =
        deps?.ensureDir ?? ((p: string) => mkdirSync(p, { recursive: true, mode: 0o700 }));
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
                // so bwrap can immediately lock them with --ro-bind or --tmpfs.
                const sensitiveDirs = [...(policy.denyWriteDirs ?? []), ...policy.denyReadDirs];
                for (const dir of sensitiveDirs) {
                    if (!isSafeSandboxPath(dir) || pathExists(dir)) continue;
                    if (!policy.writableRoots.some((root) => isPathUnderRoot(dir, root))) continue;
                    try {
                        ensureDir(dir);
                    } catch {
                        // Best-effort: continue with existing mount protections.
                    }
                }
            }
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
            };
        },
    };
}
