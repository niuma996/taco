/**
 * Atomic file publishing for the sidecar's document stores.
 *
 * `writeTextAtomic` / `writeTextAtomicSync` write a unique temp file in the
 * target's directory, fsync it by default (`durable: true`), and rename it into
 * place. POSIX rename is atomic; on Windows it fails across mount points, which
 * is why the temp file never leaves that directory.
 */
import { randomUUID } from "node:crypto";
import {
    closeSync,
    copyFileSync,
    fsyncSync,
    openSync,
    renameSync,
    unlinkSync,
    writeFileSync,
} from "node:fs";
import { copyFile, open, readFile, rename, unlink, writeFile } from "node:fs/promises";
import { restrictOwner, restrictOwnerSync } from "../lib/fsPermissions.ts";
import { createLogger } from "../lib/logger.ts";

const log = createLogger("sidecar.atomicFile");

export interface AtomicWriteOptions {
    /** Restrict the temp file (and rotated `.bak.1`) to owner-only before publishing. */
    readonly secure?: boolean;
    /** POSIX mode when `secure`; defaults to 0o600. */
    readonly mode?: number;
    /** Pretty-print JSON at this indent; omit for compact output. */
    readonly indent?: number;
    /** Append a trailing newline when serializing JSON. */
    readonly trailingNewline?: boolean;
    /** Fsync the temp file before renaming into place. Defaults to true. */
    readonly durable?: boolean;
    /** Keep up to N rolling `.bak.1..N` backups of the previous file. Defaults to 0. */
    readonly backupCount?: number;
}

export interface BackupReadResult<T> {
    readonly value: T;
    /** Undefined when loaded from the primary path; otherwise the `.bak.N` path used. */
    readonly recoveredFrom?: string;
}

export interface BackupReadOptions {
    readonly maxBackups?: number;
    readonly onPrimaryError?: (error: unknown) => void;
}

function serializeJson(value: unknown, options: AtomicWriteOptions): string {
    const json = JSON.stringify(value, null, options.indent);
    return options.trailingNewline ? `${json}\n` : json;
}

function backupPath(final: string, index: number): string {
    return `${final}.bak.${index}`;
}

function isEnoent(error: unknown): boolean {
    return (error as NodeJS.ErrnoException)?.code === "ENOENT";
}

async function rotateBackups(final: string, options: AtomicWriteOptions): Promise<void> {
    const count = Math.floor(options.backupCount ?? 0);
    if (count <= 0) return;
    try {
        // Copy final -> .bak.1 without moving final, so the primary path is
        // never absent between rotation and the atomic rename.
        for (let i = count - 1; i >= 1; i--) {
            await rename(backupPath(final, i), backupPath(final, i + 1)).catch((err: unknown) => {
                if (!isEnoent(err)) throw err;
            });
        }
        const first = backupPath(final, 1);
        await copyFile(final, first);
        if (options.secure) await restrictOwner(first, options.mode ?? 0o600);
    } catch (error) {
        if (!isEnoent(error)) {
            log.warn("failed to rotate backup files", { path: final, error: String(error) });
        }
    }
}

function rotateBackupsSync(final: string, options: AtomicWriteOptions): void {
    const count = Math.floor(options.backupCount ?? 0);
    if (count <= 0) return;
    try {
        for (let i = count - 1; i >= 1; i--) {
            try {
                renameSync(backupPath(final, i), backupPath(final, i + 1));
            } catch (err) {
                if (!isEnoent(err)) throw err;
            }
        }
        const first = backupPath(final, 1);
        copyFileSync(final, first);
        if (options.secure) restrictOwnerSync(first, options.mode ?? 0o600);
    } catch (error) {
        if (!isEnoent(error)) {
            log.warn("failed to rotate backup files", { path: final, error: String(error) });
        }
    }
}

/** Write `body` to `final` via a unique temp file and `rename`. */
export async function writeTextAtomic(
    final: string,
    body: string,
    options: AtomicWriteOptions = {},
): Promise<void> {
    const tmp = `${final}.${process.pid}.${randomUUID()}.tmp`;
    const mode = options.mode ?? 0o600;
    const durable = options.durable !== false;
    try {
        // `mode` at creation matters: a chmod after the write leaves a window
        // where a credential-bearing temp file is world-readable.
        if (durable) {
            const fh = await open(tmp, "w", options.secure ? mode : undefined);
            try {
                await fh.writeFile(body, "utf8");
                await fh.sync();
            } finally {
                await fh.close();
            }
        } else {
            await writeFile(tmp, body, options.secure ? { encoding: "utf8", mode } : "utf8");
        }
        if (options.secure) await restrictOwner(tmp, mode);
        await rotateBackups(final, options);
        await rename(tmp, final);
    } finally {
        await unlink(tmp).catch(() => undefined);
    }
}

/** Serialize `value` and publish it with {@link writeTextAtomic}. */
export function writeJsonAtomic(
    final: string,
    value: unknown,
    options: AtomicWriteOptions = {},
): Promise<void> {
    return writeTextAtomic(final, serializeJson(value, options), options);
}

/** Synchronous counterpart to {@link writeTextAtomic}. */
export function writeTextAtomicSync(
    final: string,
    body: string,
    options: AtomicWriteOptions = {},
): void {
    const tmp = `${final}.${process.pid}.${randomUUID()}.tmp`;
    const mode = options.mode ?? 0o600;
    const durable = options.durable !== false;
    try {
        if (durable) {
            const fd = openSync(tmp, "w", options.secure ? mode : undefined);
            try {
                writeFileSync(fd, body, "utf8");
                fsyncSync(fd);
            } finally {
                closeSync(fd);
            }
        } else {
            writeFileSync(tmp, body, options.secure ? { encoding: "utf8", mode } : "utf8");
        }
        if (options.secure) restrictOwnerSync(tmp, mode);
        rotateBackupsSync(final, options);
        renameSync(tmp, final);
    } finally {
        try {
            unlinkSync(tmp);
        } catch {
            // ignore cleanup failure (already renamed or removed)
        }
    }
}

/** Serialize `value` and publish it with {@link writeTextAtomicSync}. */
export function writeJsonAtomicSync(
    final: string,
    value: unknown,
    options: AtomicWriteOptions = {},
): void {
    writeTextAtomicSync(final, serializeJson(value, options), options);
}

/**
 * Read and parse `final`, falling back to `${final}.bak.1..N` only when the
 * primary file exists but is unreadable or fails to parse. A missing primary
 * (`ENOENT`) returns `undefined` so deleted files are never resurrected.
 */
export async function readWithBackupFallback<T>(
    final: string,
    parse: (raw: string) => T,
    options: BackupReadOptions = {},
): Promise<BackupReadResult<T> | undefined> {
    try {
        const raw = await readFile(final, "utf8");
        return { value: parse(raw) };
    } catch (error) {
        if (isEnoent(error)) return undefined;
        options.onPrimaryError?.(error);
    }
    const maxBackups = Math.max(0, Math.floor(options.maxBackups ?? 3));
    for (let i = 1; i <= maxBackups; i++) {
        const bak = backupPath(final, i);
        try {
            const raw = await readFile(bak, "utf8");
            return { value: parse(raw), recoveredFrom: bak };
        } catch {
            // Continue searching older backups.
        }
    }
    return undefined;
}
