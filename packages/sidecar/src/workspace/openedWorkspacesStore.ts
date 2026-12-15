/**
 * Sidecar-owned inventory of client-reported opened local workspace roots
 * (`$TACO_HOME/known-workspaces.json`).
 *
 * Replaces reading client-private `desktop.json`: clients report their opened
 * local workspace directories via `workspace.reportOpened`, and the sidecar
 * validates, normalizes, and persists them under its own contract. Reads go
 * straight to disk (matching `WorkspaceAssociationStore`) so multiple sidecar
 * processes sharing `$TACO_HOME` never serve stale roots.
 */

import { existsSync, readFileSync, statSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import { BOT_CWD_PREFIX, IM_CWD_PREFIX } from "@taco-ai/protocol";
import { tacoHome } from "../config/tacoHome.ts";
import { createLogger } from "../lib/logger.ts";
import { checkGrantRootSafety } from "../permissions/grantRootSafety.ts";
import { writeJsonAtomic } from "../store/atomicFile.ts";
import { SerialChain } from "../store/serial.ts";

const log = createLogger("workspace:opened");

const STORE_VERSION = 1;
const MAX_KNOWN_WORKSPACES = 200;

interface KnownWorkspacesDocument {
    readonly version: typeof STORE_VERSION;
    readonly roots: readonly string[];
}

export function knownWorkspacesPath(home: string = tacoHome()): string {
    return join(home, "known-workspaces.json");
}

function isExistingLocalDirectory(candidate: string): boolean {
    if (
        typeof candidate !== "string" ||
        candidate.length === 0 ||
        candidate.startsWith(IM_CWD_PREFIX) ||
        candidate.startsWith(BOT_CWD_PREFIX) ||
        !isAbsolute(candidate)
    ) {
        return false;
    }
    try {
        return statSync(candidate).isDirectory();
    } catch {
        return false;
    }
}

function normalizeLocalRoots(roots: readonly string[]): string[] {
    const seen = new Set<string>();
    const out: string[] = [];
    for (const raw of roots) {
        if (!isExistingLocalDirectory(raw)) continue;
        if (!checkGrantRootSafety(raw).ok) continue;
        const normalized = resolve(raw);
        if (seen.has(normalized)) continue;
        seen.add(normalized);
        out.push(normalized);
        if (out.length >= MAX_KNOWN_WORKSPACES) break;
    }
    return out;
}

export class OpenedWorkspacesStore {
    private readonly writes = new SerialChain();

    constructor(private readonly home?: string) {}

    private filePath(): string {
        return knownWorkspacesPath(this.home ?? tacoHome());
    }

    /** Current known local workspace directories read live from disk. */
    list(): string[] {
        return this.readFromDisk();
    }

    /** Merge validated local directories into the tracked set so multiple clients never wipe each other. */
    async report(roots: readonly string[]): Promise<string[]> {
        const incoming = normalizeLocalRoots(roots);
        return this.writes.run(async () => {
            const existing = this.readFromDisk();
            const merged = normalizeLocalRoots([...incoming, ...existing]);
            const doc: KnownWorkspacesDocument = { version: STORE_VERSION, roots: merged };
            await writeJsonAtomic(this.filePath(), doc);
            return merged;
        });
    }

    private readFromDisk(): string[] {
        const path = this.filePath();
        if (!existsSync(path)) return [];
        try {
            const parsed = JSON.parse(readFileSync(path, "utf8")) as { roots?: unknown };
            if (!Array.isArray(parsed.roots)) return [];
            return normalizeLocalRoots(
                parsed.roots.filter((item): item is string => typeof item === "string"),
            );
        } catch (err) {
            log.warn(`known-workspaces.json unreadable, ignoring: ${String(err)}`);
            return [];
        }
    }
}
