/**
 * Path constants for taco CLI / daemon layout under $TACO_HOME.
 *
 * Core path & Windows pipe slug algorithms live in `@taco-ai/shared/daemonPaths`
 * so CLI and sidecar never drift. This module binds the process-start defaults
 * (`TACO_HOME`, `UPGRADE_MARKER`) and exposes `ensureDirs` for `taco install`.
 */

import { chmod, mkdir, realpath, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
    resolveTacoHome,
    controlSocketPath as sharedControlSocketPath,
    defaultRuntimeDir as sharedDefaultRuntimeDir,
    ndjsonSocketPath as sharedNdjsonSocketPath,
    resolveTacoRuntimeDir as sharedResolveTacoRuntimeDir,
    runtimePidFile as sharedRuntimePidFile,
    windowsPipeSlug,
} from "@taco-ai/shared/daemonPaths";

export const TACO_HOME = resolveTacoHome();

/** Default daemon runtime directory for a user-data home. */
export function defaultRuntimeDir(home: string = TACO_HOME): string {
    return sharedDefaultRuntimeDir(home);
}

/** Resolve daemon runtime state independently from the shared user-data home. */
export function resolveTacoRuntimeDir(
    home: string = TACO_HOME,
    runtimeOverride: string | undefined = process.env.TACO_RUNTIME_DIR,
): string {
    return sharedResolveTacoRuntimeDir(home, runtimeOverride);
}

/** Current process daemon runtime directory. */
const RUNTIME_DIR = resolveTacoRuntimeDir();

export { windowsPipeSlug };

/** NDJSON socket path (Unix domain socket or Windows named pipe). */
export function ndjsonSocketPath(runtimeDir: string = RUNTIME_DIR): string {
    return sharedNdjsonSocketPath(runtimeDir);
}

/** Control socket path (Unix domain socket or Windows named pipe). */
export function controlSocketPath(runtimeDir: string = RUNTIME_DIR): string {
    return sharedControlSocketPath(runtimeDir);
}

/** Daemon pid file path inside the runtime directory. */
export function runtimePidFile(runtimeDir: string = RUNTIME_DIR): string {
    return sharedRuntimePidFile(runtimeDir);
}

/** Upgrade marker file. */
export const UPGRADE_MARKER = join(TACO_HOME, "upgrade-marker.json");

const SHARED_TEMP_ROOTS = new Set(["/tmp", "/private/tmp", "/var/tmp", "/private/var/tmp"]);

async function isSharedTempRoot(dir: string): Promise<boolean> {
    const resolved = await realpath(dir).catch(() => resolve(dir));
    const resolvedTmp = await realpath(tmpdir()).catch(() => resolve(tmpdir()));
    return (
        resolved === resolvedTmp ||
        resolve(dir) === resolve(tmpdir()) ||
        SHARED_TEMP_ROOTS.has(resolved) ||
        SHARED_TEMP_ROOTS.has(resolve(dir))
    );
}

async function tightenRuntimeDir(runtimeDir: string): Promise<void> {
    if (process.platform === "win32" || (await isSharedTempRoot(runtimeDir))) return;
    try {
        const info = await stat(runtimeDir);
        if (typeof process.getuid === "function" && info.uid !== process.getuid()) return;
        await chmod(runtimeDir, 0o700);
    } catch {
        // Best-effort hardening; keep startup resilient on unusual filesystems.
    }
}

/** Create the directory tree under $TACO_HOME that `taco install` + later PRs rely on. */
export async function ensureDirs(
    home: string = TACO_HOME,
    runtimeDir: string = resolveTacoRuntimeDir(home),
): Promise<void> {
    await mkdir(runtimeDir, { recursive: true, mode: 0o700 });
    await tightenRuntimeDir(runtimeDir);
    await mkdir(join(home, "bin"), { recursive: true, mode: 0o755 });
    await mkdir(join(home, "logs"), { recursive: true, mode: 0o755 });
    await mkdir(join(home, "staging"), { recursive: true, mode: 0o755 });
    await mkdir(join(home, "jobs"), { recursive: true, mode: 0o755 });
}
