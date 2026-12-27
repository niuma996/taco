/**
 * Lossless spill handler for `pi-harness`'s `toolResultCap.onTruncate`.
 * Writes the full untruncated text output to `<attachmentsDir>/tool-output/<toolCallId>.txt`
 * and appends a short pointer note so the model can inspect omitted regions with `read`/`grep`.
 */

import { createHash } from "node:crypto";
import { mkdir, readdir, stat, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { restrictOwner } from "../../lib/fsPermissions.ts";
import { createLogger } from "../../lib/logger.ts";
import type { ToolResultTruncatedEvent, ToolResultTruncateEffect } from "../pi/types.ts";

const log = createLogger("toolResultSpill");

const DEFAULT_MAX_SESSION_SPILL_BYTES = 50 * 1024 * 1024;

export interface ToolResultSpillerOptions {
    readonly maxBytesPerSession?: number;
}

function sanitizeFileStem(raw: string): string {
    const cleaned = raw.replace(/[^a-zA-Z0-9._-]/g, "_");
    if (cleaned.length > 0 && cleaned === raw && cleaned.length <= 64) return cleaned;
    const suffix = createHash("sha256").update(raw).digest("hex").slice(0, 8);
    const prefix = cleaned.slice(0, 64);
    return prefix.length > 0 ? `${prefix}-${suffix}` : `output-${suffix}`;
}

function originalTextOf(content: ToolResultTruncatedEvent["originalContent"]): string {
    return content
        .filter((part): part is { type: "text"; text: string } => part.type === "text")
        .map((part) => part.text)
        .join("\n");
}

async function evictOldSpillFiles(
    dir: string,
    targetFileName: string,
    incomingBytes: number,
    maxBytes: number,
): Promise<void> {
    const names = await readdir(dir);
    const entries: Array<{ path: string; size: number; mtimeMs: number }> = [];
    let totalBytes = 0;
    for (const name of names) {
        if (!name.endsWith(".txt") || name === targetFileName) continue;
        const filePath = join(dir, name);
        try {
            const info = await stat(filePath);
            if (!info.isFile()) continue;
            totalBytes += info.size;
            entries.push({ path: filePath, size: info.size, mtimeMs: info.mtimeMs });
        } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        }
    }
    if (totalBytes + incomingBytes <= maxBytes) return;
    entries.sort((a, b) => a.mtimeMs - b.mtimeMs);
    for (const entry of entries) {
        if (totalBytes + incomingBytes <= maxBytes) break;
        try {
            await unlink(entry.path);
            totalBytes -= entry.size;
        } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        }
    }
}

export function createToolResultSpiller(
    attachmentsDir: string,
    options?: ToolResultSpillerOptions,
) {
    const maxBytes = options?.maxBytesPerSession ?? DEFAULT_MAX_SESSION_SPILL_BYTES;
    return async (
        event: ToolResultTruncatedEvent,
    ): Promise<ToolResultTruncateEffect | undefined> => {
        const payload = originalTextOf(event.originalContent);
        const payloadBytes = Buffer.byteLength(payload, "utf8");
        if (payloadBytes > maxBytes) {
            log.warn("tool output exceeds per-session spill budget; skipping spill", {
                toolName: event.toolName,
                toolCallId: event.toolCallId,
                payloadBytes,
                maxBytes,
            });
            return undefined;
        }
        const dir = join(attachmentsDir, "tool-output");
        const fileName = `${sanitizeFileStem(event.toolCallId)}.txt`;
        const spillPath = join(dir, fileName);
        try {
            await mkdir(dir, { recursive: true, mode: 0o700 });
            await restrictOwner(dir, 0o700);
            await evictOldSpillFiles(dir, fileName, payloadBytes, maxBytes);
            await writeFile(spillPath, payload, { encoding: "utf8", mode: 0o600 });
            await restrictOwner(spillPath, 0o600);
            log.info("tool_result truncated", {
                toolName: event.toolName,
                toolCallId: event.toolCallId,
                origChars: event.originalChars,
                cappedChars: event.cappedChars,
                spillPath,
            });
            return {
                note:
                    `[Full untruncated output (${event.originalChars} chars) saved to ${spillPath}. ` +
                    "Use `read` (with offset/limit) or `grep` on that path to inspect the omitted middle.]",
            };
        } catch (error) {
            log.warn("failed to spill truncated tool output", {
                toolName: event.toolName,
                toolCallId: event.toolCallId,
                spillPath,
                error: error instanceof Error ? error.message : String(error),
            });
            return undefined;
        }
    };
}
