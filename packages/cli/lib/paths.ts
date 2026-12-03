/**
 * Path constants for taco CLI / daemon layout under $TACO_HOME.
 *
 * Core path & Windows pipe slug algorithms live in `@taco-ai/shared/daemonPaths`
 * so CLI and sidecar never drift. This module binds the process-start defaults
 * (`TACO_HOME`, `UPGRADE_MARKER`) and exposes `ensureDirs` for `taco install`.
 */

import { mkdir } from "node:fs/promises";
import { join } from "node:path";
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

/** Create the directory tree under $TACO_HOME that `taco install` + later PRs rely on. */
export async function ensureDirs(
    home: string = TACO_HOME,
    runtimeDir: string = resolveTacoRuntimeDir(home),
): Promise<void> {
    await mkdir(runtimeDir, { recursive: true, mode: 0o755 });
    await mkdir(join(home, "bin"), { recursive: true, mode: 0o755 });
    await mkdir(join(home, "logs"), { recursive: true, mode: 0o755 });
    await mkdir(join(home, "staging"), { recursive: true, mode: 0o755 });
    await mkdir(join(home, "jobs"), { recursive: true, mode: 0o755 });
}
