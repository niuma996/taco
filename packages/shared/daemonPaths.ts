/**
 * Shared Node-only daemon path, install-id, PID-file, and upgrade-marker helpers.
 *
 * Consumed by both `@taco-ai/sidecar` and `@taco-ai/cli` so algorithms that
 * must stay byte-for-byte identical (such as `computeInstallId` and
 * `windowsPipeSlug`) have a single source of truth instead of mirrored copies.
 */

import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";

// ─── paths ──────────────────────────────────────────────────────────────────

/**
 * Resolve the absolute `$TACO_HOME` directory (`TACO_HOME` env > `$HOME/.taco`).
 * Blank/whitespace env is treated as unset; relative paths resolve against cwd
 * to match Rust's `resolve_taco_home`.
 */
export function resolveTacoHome(env: NodeJS.ProcessEnv = process.env): string {
    const raw = env.TACO_HOME?.trim();
    if (raw) return resolve(raw);
    return resolve(homedir(), ".taco");
}

/** Default daemon runtime directory for a user-data home. */
export function defaultRuntimeDir(home: string = resolveTacoHome()): string {
    return join(home, "run");
}

/** Resolve daemon runtime state independently from the shared user-data home. */
export function resolveTacoRuntimeDir(
    home: string = resolveTacoHome(),
    runtimeOverride: string | undefined = process.env.TACO_RUNTIME_DIR,
): string {
    const raw = runtimeOverride?.trim();
    return raw && raw.length > 0 ? raw : defaultRuntimeDir(home);
}

/**
 * Normalize a runtime directory so debug/release/verbatim Windows paths hash
 * to the same pipe slug. Slash direction, trailing separators, and the `\\?\`
 * prefix must not produce a second daemon for the same directory. Step order
 * and ASCII-only case folding must match Rust's `paths.rs::windows_pipe_slug`
 * byte for byte.
 */
export function windowsPipeSlug(runtimeDir: string): string {
    let normalized = runtimeDir.replace(/\//g, "\\");
    if (normalized.startsWith("\\\\?\\")) normalized = normalized.slice(4);
    normalized = normalized.replace(/\\+$/, "").replace(/[A-Z]/g, (c) => c.toLowerCase());
    return createHash("sha256").update(normalized, "utf8").digest("hex").slice(0, 16);
}

/** NDJSON socket path (Unix domain socket or Windows named pipe). */
export function ndjsonSocketPath(runtimeDir: string = resolveTacoRuntimeDir()): string {
    if (process.platform === "win32") {
        return `\\\\.\\pipe\\taco-sidecar-${windowsPipeSlug(runtimeDir)}`;
    }
    return join(runtimeDir, "sidecar.sock");
}

/** Control socket path (Unix domain socket or Windows named pipe). */
export function controlSocketPath(runtimeDir: string = resolveTacoRuntimeDir()): string {
    if (process.platform === "win32") {
        return `\\\\.\\pipe\\taco-sidecar-ctl-${windowsPipeSlug(runtimeDir)}`;
    }
    return join(runtimeDir, "sidecar-ctl.sock");
}

/** Daemon PID file path inside the runtime directory. */
export function runtimePidFile(runtimeDir: string = resolveTacoRuntimeDir()): string {
    return join(runtimeDir, "sidecar.pid");
}

// ─── install id & pid records ───────────────────────────────────────────────

/**
 * Stable identifier for one taco install on one machine.
 *
 * Two anchors are hashed: `resourcesRoot` (this installation's bundle dir) and
 * `tacoHome` (so a relocatable install stays unique even if symlinked). Must
 * stay byte-for-byte compatible with Rust's `daemon_reap::compute_install_id`.
 */
export function computeInstallId(resourcesRoot: string, tacoHome: string): string {
    const h = createHash("sha256");
    h.update(resourcesRoot);
    h.update("\0");
    h.update(tacoHome);
    return h.digest("hex").slice(0, 16);
}

/** Shape of the JSON record the daemon writes to `<runtimeDir>/sidecar.pid`. */
export interface SidecarPidRecord {
    /** Schema version. Bump on any field rename/remove. */
    version: 1;
    /** Daemon pid. Same value as `process.pid` at write time. */
    pid: number;
    /** Install id produced by `computeInstallId`. */
    install_id: string;
    /** ISO-8601 timestamp of when the daemon bound both sockets. */
    started_at: string;
    /** Sidecar code version the daemon is running (`sidecarVersion()`). */
    sidecar_version?: string;
}

/** Build the pid-file payload. */
export function buildSidecarPidRecord(
    pid: number,
    installId: string,
    sidecarVersion?: string,
    now: () => Date = () => new Date(),
): SidecarPidRecord {
    return {
        version: 1,
        pid,
        install_id: installId,
        started_at: now().toISOString(),
        ...(sidecarVersion !== undefined ? { sidecar_version: sidecarVersion } : {}),
    };
}

/** Parsed JSON record from `<runtimeDir>/sidecar.pid`. */
export interface ParsedPidFile {
    pid: number;
    installId: string | null;
    startedAt: string | null;
    version: number;
    /** `sidecar_version` from the JSON record; null when absent. */
    sidecarVersion: string | null;
}

/**
 * Parse the JSON record in `sidecar.pid`. Returns null when absent, malformed,
 * unknown schema version, or invalid PID so callers never signal an unowned pid.
 */
export function parsePidFile(contents: string): ParsedPidFile | null {
    const trimmed = contents.trim();
    if (!trimmed.startsWith("{")) return null;
    try {
        const parsed = JSON.parse(trimmed) as Record<string, unknown>;
        if (parsed.version !== 1) return null;
        const pid = typeof parsed.pid === "number" ? parsed.pid : Number.NaN;
        const installId = typeof parsed.install_id === "string" ? parsed.install_id : null;
        const startedAt = typeof parsed.started_at === "string" ? parsed.started_at : null;
        const sidecarVersion =
            typeof parsed.sidecar_version === "string" ? parsed.sidecar_version : null;
        if (!Number.isFinite(pid) || pid <= 0) return null;
        return { pid, installId, startedAt, version: 1, sidecarVersion };
    } catch {
        return null;
    }
}

/**
 * Decide whether a serving daemon should be reaped for running stale code.
 * Foreign `install_id` and unparseable records are never reaped.
 */
export function pidRecordIsStale(
    parsed: ParsedPidFile | null,
    ownInstallId: string,
    expectedVersion: string,
): boolean {
    if (parsed === null) return false;
    if (parsed.installId !== null && parsed.installId !== ownInstallId) return false;
    return parsed.sidecarVersion !== expectedVersion;
}

/**
 * Probe whether a PID currently exists. Rejects non-positive/non-integer PIDs
 * and treats `EPERM` as alive (the process exists under another user/privilege).
 */
export function isPidAlive(pid: number): boolean {
    if (!Number.isSafeInteger(pid) || pid <= 0) return false;
    try {
        process.kill(pid, 0);
        return true;
    } catch (error) {
        return (error as NodeJS.ErrnoException)?.code === "EPERM";
    }
}

// ─── upgrade marker ─────────────────────────────────────────────────────────

/** On-disk contract between `taco upgrade` (CLI) and the daemon's upgrader. */
export interface UpgradeMarker {
    /** Target version (e.g. "0.2.0"). Surfaces in the UI's "daemon upgrading" notice. */
    version: string;
    /** Absolute path to the staging dir holding the new bundle contents. */
    staging_dir: string;
    /** Absolute path to the live dir the staging should replace. */
    live_dir: string;
    /** Wall-clock ISO when the marker was written; used for diagnostics only. */
    written_at: string;
}

const UPGRADE_MARKER_INDENT = 2;

/**
 * Compare two install-root paths for equality after `path.resolve`.
 * Windows compares case-insensitively (NTFS).
 */
export function sameInstallPath(a: string, b: string): boolean {
    const na = resolve(a);
    const nb = resolve(b);
    return process.platform === "win32" ? na.toLowerCase() === nb.toLowerCase() : na === nb;
}

/** Read + parse an upgrade marker. Missing or malformed returns null. */
export async function readUpgradeMarker(
    filePath: string,
    onWarn?: (message: string) => void,
): Promise<UpgradeMarker | null> {
    let raw: string;
    try {
        raw = await readFile(filePath, "utf8");
    } catch (err) {
        if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
        onWarn?.(`failed to read marker ${filePath}: ${String(err)}`);
        return null;
    }
    try {
        return JSON.parse(raw) as UpgradeMarker;
    } catch (err) {
        onWarn?.(`malformed marker ${filePath}: ${String(err)}`);
        return null;
    }
}

/** Persist an upgrade marker atomically via a unique temp file and rename. */
export async function writeUpgradeMarker(filePath: string, marker: UpgradeMarker): Promise<void> {
    await mkdir(dirname(filePath), { recursive: true });
    const tmp = `${filePath}.${process.pid}.${randomUUID()}.tmp`;
    try {
        await writeFile(tmp, JSON.stringify(marker, null, UPGRADE_MARKER_INDENT), "utf8");
        await rename(tmp, filePath);
    } finally {
        await unlink(tmp).catch(() => undefined);
    }
}

/** Delete an upgrade marker (idempotent on ENOENT). */
export async function clearUpgradeMarker(filePath: string): Promise<void> {
    await unlink(filePath).catch((err: NodeJS.ErrnoException) => {
        if (err.code !== "ENOENT") throw err;
    });
}
