/**
 * WorkStore — file-backed store: <root>/<workId>/work.json authoritative snapshot, results/<resultId>.json immutable answer.
 * Per-id in-memory queue + unique temp + rename (survives mid-write process crash; no power-loss fsync claim). All paths derived from assertSafeWorkId-checked ids (no RPC path input).
 */

import { createHash } from "node:crypto";
import { mkdir, readdir, readFile, rm, stat } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { SessionTarget } from "@taco-ai/protocol";
import { WORK_STATUSES } from "@taco-ai/protocol";
import { restrictOwner } from "../lib/fsPermissions.ts";
import { createLogger } from "../lib/logger.ts";
import { writeJsonAtomic } from "../store/atomicFile.ts";
import { KeyedQueue } from "../store/serial.ts";
import {
    isTerminal,
    WORK_SCHEMA_VERSION,
    type WorkRecord,
    type WorkSettlementIntent,
} from "./workTypes.ts";

const log = createLogger("sidecar.work.store");

const JSON_INDENT = 2;
const LOAD_CONCURRENCY = 16;
const SAFE_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;

export function isSafeWorkId(id: string): boolean {
    return SAFE_ID.test(id);
}

export function assertSafeWorkId(id: string): void {
    if (!isSafeWorkId(id)) throw new Error(`unsafe work id: ${JSON.stringify(id)}`);
}

/**
 * Stable id for one source event, so a repeat launch maps to the same Work.
 * The workspace is part of the hash: two projects may hold the same session
 * id, and their source events must never share a record. A Work with no
 * workspace is addressed by the source hash alone.
 */
export function workIdForSource(sourceEventId: string, workspace?: string): string {
    const scope = workspace === undefined ? sourceEventId : `${workspace}\n${sourceEventId}`;
    return `w-${createHash("sha256").update(scope).digest("hex").slice(0, 32)}`;
}

export interface StoredResult {
    readonly resultId: string;
    readonly workId: string;
    readonly attemptId: string;
    readonly checksum: string;
    readonly text: string;
    readonly createdAt: number;
}

export function checksumOf(text: string): string {
    return createHash("sha256").update(text).digest("hex");
}

type WorkIdResolution = { kind: "found"; workId: string } | { kind: "missing" };

function deepFreeze<T>(value: T): T {
    if (value === null || typeof value !== "object" || Object.isFrozen(value)) {
        return value;
    }
    for (const key of Object.keys(value)) {
        deepFreeze((value as Record<string, unknown>)[key]);
    }
    return Object.freeze(value);
}

/**
 * Single-writer ledger per daemon/root (matching `WorkQueueStore`).
 * After the first full directory load, reads (`get`, `list`,
 * `findByChildSessionId`) are served from the in-memory write-through cache;
 * a fresh instance created on restart cold-loads from disk.
 * `createIfAbsent`, `mutate`, `markDeleted`, and `deleteIfUnchanged` still
 * validate against disk before committing.
 */
export class WorkStore {
    private readonly queue = new KeyedQueue();
    private readonly records = new Map<string, WorkRecord>();
    private readonly byChildSessionId = new Map<string, Set<string>>();
    private sortedCache: WorkRecord[] | undefined;
    private fullScanLoaded = false;
    private loadAllPromise: Promise<void> | undefined;
    // Per-workId write versions only while cold `loadAll()` is incomplete, so
    // concurrent writes/deletes cannot be overwritten by stale disk reads.
    // Cleared once `fullScanLoaded` flips to true.
    private readonly mutationVersion = new Map<string, number>();

    constructor(private readonly root: string) {}

    private bumpMutationVersion(workId: string): void {
        if (!this.fullScanLoaded) {
            this.mutationVersion.set(workId, (this.mutationVersion.get(workId) ?? 0) + 1);
        }
    }

    private unindexChildSession(childSessionId: string, workId: string): void {
        const ids = this.byChildSessionId.get(childSessionId);
        if (!ids) return;
        ids.delete(workId);
        if (ids.size === 0) this.byChildSessionId.delete(childSessionId);
    }

    private storeInCache(record: WorkRecord): void {
        const prev = this.records.get(record.workId);
        if (prev?.childSessionId !== undefined && prev.childSessionId !== record.childSessionId) {
            this.unindexChildSession(prev.childSessionId, record.workId);
        }
        this.records.set(record.workId, record);
        if (record.childSessionId !== undefined) {
            let ids = this.byChildSessionId.get(record.childSessionId);
            if (!ids) {
                ids = new Set();
                this.byChildSessionId.set(record.childSessionId, ids);
            }
            ids.add(record.workId);
        }
        this.sortedCache = undefined;
    }

    private removeFromCache(workId: string): void {
        const prev = this.records.get(workId);
        if (!prev) return;
        this.records.delete(workId);
        if (prev.childSessionId !== undefined) {
            this.unindexChildSession(prev.childSessionId, workId);
        }
        this.sortedCache = undefined;
    }

    private commitRecord(record: WorkRecord): void {
        this.bumpMutationVersion(record.workId);
        this.storeInCache(record);
    }

    private evictRecord(workId: string): void {
        this.bumpMutationVersion(workId);
        this.removeFromCache(workId);
    }

    private ensureLoaded(): Promise<void> {
        if (this.fullScanLoaded) return Promise.resolve();
        if (!this.loadAllPromise) {
            this.loadAllPromise = this.loadAll().finally(() => {
                this.loadAllPromise = undefined;
            });
        }
        return this.loadAllPromise;
    }

    private async hydrateFromDisk(workId: string): Promise<WorkRecord | undefined> {
        const beforeVersion = this.mutationVersion.get(workId) ?? 0;
        const record = await this.readSnapshot(workId);
        if (this.fullScanLoaded || (this.mutationVersion.get(workId) ?? 0) !== beforeVersion) {
            return this.records.get(workId);
        }
        if (record) this.storeInCache(record);
        return record;
    }

    private async loadAll(): Promise<void> {
        const entries = await readdir(this.root, { withFileTypes: true }).catch(() => []);
        const workIds = entries
            .filter(
                (e) =>
                    e.isDirectory() &&
                    e.name !== "deleted" &&
                    e.name !== "interactions" &&
                    isSafeWorkId(e.name),
            )
            .map((e) => e.name);
        let nextIndex = 0;
        const workerCount = Math.min(LOAD_CONCURRENCY, workIds.length);
        await Promise.all(
            Array.from({ length: workerCount }, async () => {
                while (nextIndex < workIds.length) {
                    const workId = workIds[nextIndex++];
                    if (!workId) continue;
                    if (this.mutationVersion.has(workId) || this.records.has(workId)) continue;
                    await this.hydrateFromDisk(workId);
                }
            }),
        );
        this.fullScanLoaded = true;
        this.mutationVersion.clear();
    }

    private dir(workId: string): string {
        assertSafeWorkId(workId);
        return join(this.root, workId);
    }

    /**
     * Create the Work, or return the one that already exists for this source.
     * `created` tells the caller whether it won the race.
     *
     * The record lives under its own id only. A snapshot or a deletion marker
     * already there belongs to that id, and neither is replaced.
     */
    async createIfAbsent(record: WorkRecord): Promise<{ record: WorkRecord; created: boolean }> {
        return this.withQueue(record.workId, async () => {
            if (await this.isDeleted(record.workId)) throw new Error("work source was deleted");
            const existing = await this.readSnapshot(record.workId);
            if (existing) {
                this.commitRecord(existing);
                return { record: existing, created: false };
            }
            const snapshotExists = await stat(join(this.dir(record.workId), "work.json")).then(
                () => true,
                (error: NodeJS.ErrnoException) => {
                    if (error.code === "ENOENT") return false;
                    throw error;
                },
            );
            if (snapshotExists) throw new Error("cannot replace an unrecognized work snapshot");
            const stored = deepFreeze(structuredClone(record));
            await this.write(stored);
            this.commitRecord(stored);
            return { record: stored, created: true };
        });
    }

    async get(workId: string): Promise<WorkRecord | undefined> {
        assertSafeWorkId(workId);
        const cached = this.records.get(workId);
        if (cached) return cached;
        if (this.fullScanLoaded) return undefined;
        return this.hydrateFromDisk(workId);
    }

    /**
     * The canonical id behind a possibly-stale one. Only a record stored under
     * the queried id answers to it. Unknown ids resolve to undefined. Deleted
     * owners still resolve so they cannot change projects.
     */
    async resolveId(workId: string): Promise<string | undefined> {
        const resolved = await this.resolveIdentity(workId);
        return resolved.kind === "found" ? resolved.workId : undefined;
    }

    /** Notifications distinguish an untracked source from a tracked one. */
    async resolveIdentity(workId: string): Promise<WorkIdResolution> {
        assertSafeWorkId(workId);
        // A deleted or unreadable direct owner must never retarget a different project.
        if ((await this.isDeleted(workId)) || (await this.hasSnapshot(workId)))
            return { kind: "found", workId };
        return { kind: "missing" };
    }

    /** Distinguish an absent source from an existing snapshot that could not be decoded. */
    async hasSnapshot(workId: string): Promise<boolean> {
        try {
            await stat(join(this.dir(workId), "work.json"));
            return true;
        } catch (error) {
            if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
            throw error;
        }
    }

    /**
     * WorkStore.mutate — serialized read-modify-write (undefined return leaves record unchanged).
     * Callers must check `changed` not truthiness of `record`: declined update still resolves with current snapshot (returning what's blocking); treating it as success caused no-op settle to fire push and drop delivery intent.
     */
    async mutate(
        workId: string,
        update: (current: WorkRecord) => WorkRecord | undefined,
    ): Promise<{ record: WorkRecord; changed: boolean } | undefined> {
        return this.withQueue(workId, async () => {
            const current = await this.readSnapshot(workId);
            if (!current) {
                this.evictRecord(workId);
                return undefined;
            }
            const next = update(current);
            if (!next) {
                if (!this.records.has(workId)) this.storeInCache(current);
                return { record: current, changed: false };
            }
            if (next.workId !== workId) throw new Error("work mutation cannot change workId");
            const stamped: WorkRecord = deepFreeze(
                structuredClone({ ...next, revision: current.revision + 1 }),
            );
            await this.persistInvalidatedInteraction(stamped);
            await this.write(stamped);
            this.commitRecord(stamped);
            return { record: stamped, changed: true };
        });
    }

    /**
     * The Work a child session belongs to, if any. Used to close the loop when a
     * resumed subagent finishes: `chatToAgent` has no launch tool call, so the
     * child session id is the only key back to the record.
     */
    async findByChildSessionId(
        childSessionId: string,
        workspace?: string,
    ): Promise<WorkRecord | undefined> {
        await this.ensureLoaded();
        const ids = this.byChildSessionId.get(childSessionId);
        if (!ids || ids.size === 0) return undefined;
        let best: WorkRecord | undefined;
        for (const id of ids) {
            const record = this.records.get(id);
            if (!record) continue;
            if (workspace !== undefined && record.workspace !== workspace) continue;
            if (!best || record.createdAt > best.createdAt) best = record;
        }
        return best;
    }

    async list(): Promise<WorkRecord[]> {
        await this.ensureLoaded();
        if (!this.sortedCache) {
            this.sortedCache = Array.from(this.records.values()).sort(
                (a, b) => b.createdAt - a.createdAt,
            );
        }
        return this.sortedCache.slice();
    }

    /** Publish the original outcome before writing its result or terminal snapshot. */
    stageSettlement(
        workId: string,
        intent: WorkSettlementIntent,
    ): Promise<WorkSettlementIntent | undefined> {
        return this.withQueue(workId, async () => {
            const work = await this.readSnapshot(workId);
            if (work?.status !== "running" || work.attempt.attemptId !== intent.attemptId)
                return undefined;
            const existing = await this.readSettlement(workId);
            if (existing?.attemptId === intent.attemptId) return existing;
            await this.ensureDir(this.dir(workId));
            await writeJsonAtomic(join(this.dir(workId), "settlement.json"), intent, {
                secure: true,
            });
            return intent;
        });
    }

    async readSettlement(workId: string): Promise<WorkSettlementIntent | undefined> {
        let raw: string;
        try {
            raw = await readFile(join(this.dir(workId), "settlement.json"), "utf8");
        } catch (error) {
            if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
            throw error;
        }
        const intent: WorkSettlementIntent = JSON.parse(raw);
        if (
            typeof intent?.attemptId !== "string" ||
            !intent.attemptId ||
            !["completed", "error", "aborted"].includes(intent.outcome) ||
            typeof intent.resultText !== "string" ||
            typeof intent.partial !== "boolean" ||
            (intent.path !== undefined && typeof intent.path !== "string")
        )
            throw new Error("invalid Work settlement intent");
        return intent;
    }

    clearSettlement(workId: string, attemptId: string): Promise<void> {
        return this.withQueue(workId, async () => {
            const intent = await this.readSettlement(workId);
            if (intent?.attemptId === attemptId)
                await rm(join(this.dir(workId), "settlement.json"), { force: true });
        });
    }

    async delete(workId: string): Promise<void> {
        await this.withQueue(workId, async () => {
            await rm(this.dir(workId), { recursive: true, force: true });
            this.evictRecord(workId);
        });
    }

    /** Recheck inside the same queue as mutations so pruning cannot remove a resumed run. */
    async deleteIfUnchanged(snapshot: WorkRecord): Promise<boolean> {
        return this.withQueue(snapshot.workId, async () => {
            const current = await this.readSnapshot(snapshot.workId);
            if (!current) {
                this.evictRecord(snapshot.workId);
                return false;
            }
            if (
                current.revision !== snapshot.revision ||
                current.attempt.attemptId !== snapshot.attempt.attemptId ||
                !isTerminal(current.status) ||
                current.delivery?.status === "pending"
            )
                return false;
            await this.persistInvalidatedInteraction(current);
            await rm(this.dir(current.workId), { recursive: true, force: true });
            this.evictRecord(current.workId);
            return true;
        });
    }

    private interactionPath(target: SessionTarget, toolCallId: string): string {
        const key = createHash("sha256")
            .update(JSON.stringify([target.workspace, target.sessionId, toolCallId]))
            .digest("hex");
        return join(this.root, "interactions", `${key}.json`);
    }

    async isInteractionInvalidated(target: SessionTarget, toolCallId: string): Promise<boolean> {
        try {
            await stat(this.interactionPath(target, toolCallId));
            return true;
        } catch (error) {
            if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
            throw error;
        }
    }

    private async persistInvalidatedInteraction(record: WorkRecord): Promise<void> {
        const interaction = record.expiredInteraction ?? record.invalidatedInteraction;
        if (!record.workspace || !interaction) return;
        const path = this.interactionPath(
            { workspace: record.workspace, sessionId: interaction.sessionId },
            interaction.toolCallId,
        );
        await this.ensureDir(dirname(path));
        await writeJsonAtomic(path, { invalidated: true }, { secure: true });
    }

    async isDeleted(workId: string): Promise<boolean> {
        assertSafeWorkId(workId);
        try {
            await stat(join(this.root, "deleted", `${workId}.json`));
            return true;
        } catch (error) {
            if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
            throw error;
        }
    }

    /** The compact marker outlives result cleanup so replay cannot recreate the source. */
    async markDeleted(workId: string): Promise<"deleted" | "not_found" | "running"> {
        return this.withQueue(workId, async () => {
            if (await this.isDeleted(workId)) {
                this.evictRecord(workId);
                return "deleted";
            }
            const current = await this.readSnapshot(workId);
            if (!current) {
                this.evictRecord(workId);
                return "not_found";
            }
            if (!isTerminal(current.status)) return "running";
            await this.persistInvalidatedInteraction(current);
            const dir = join(this.root, "deleted");
            await this.ensureDir(dir);
            await writeJsonAtomic(
                join(dir, `${workId}.json`),
                {
                    workId,
                    sourceEventId: current.sourceEventId,
                    workspace: current.workspace,
                    deletedAt: Date.now(),
                },
                { secure: true },
            );
            this.evictRecord(workId);
            return "deleted";
        });
    }

    async cleanupDeleted(): Promise<void> {
        const entries = await readdir(join(this.root, "deleted")).catch((error) => {
            if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
            throw error;
        });
        for (const file of entries) {
            if (!file.endsWith(".json")) continue;
            const id = file.slice(0, -5);
            if (isSafeWorkId(id)) await this.delete(id);
        }
    }

    /**
     * Write the immutable answer. The resultId is derived from the checksum, so
     * rewriting the same text is a no-op rather than a second copy.
     */
    async writeResult(args: {
        workId: string;
        attemptId: string;
        text: string;
        now: number;
    }): Promise<StoredResult> {
        return this.withQueue(args.workId, () => this.writeResultUnlocked(args));
    }

    private async writeResultUnlocked(args: {
        workId: string;
        attemptId: string;
        text: string;
        now: number;
    }): Promise<StoredResult> {
        if (await this.isDeleted(args.workId)) throw new Error("work source was deleted");
        const checksum = checksumOf(args.text);
        const resultId = `r-${checksum.slice(0, 24)}`;
        const stored: StoredResult = {
            resultId,
            workId: args.workId,
            attemptId: args.attemptId,
            checksum,
            text: args.text,
            createdAt: args.now,
        };
        const dir = join(this.dir(args.workId), "results");
        await this.ensureDir(dir);
        const final = join(dir, `${resultId}.json`);
        if (
            await stat(final).then(
                () => true,
                () => false,
            )
        )
            return stored;
        await writeJsonAtomic(final, stored, { indent: JSON_INDENT, secure: true });
        return stored;
    }

    /** Read a result and verify it still matches the record that points at it. */
    async readResult(
        workId: string,
        resultId: string,
        checksum: string,
    ): Promise<StoredResult | undefined> {
        if (!isSafeWorkId(resultId)) return undefined;
        try {
            const raw = await readFile(
                join(this.dir(workId), "results", `${resultId}.json`),
                "utf8",
            );
            const parsed = JSON.parse(raw) as StoredResult;
            if (parsed.workId !== workId || parsed.checksum !== checksum) return undefined;
            if (checksumOf(parsed.text) !== checksum) return undefined;
            return parsed;
        } catch {
            return undefined;
        }
    }

    private async write(record: WorkRecord): Promise<void> {
        await this.ensureDir(this.dir(record.workId));
        await writeJsonAtomic(join(this.dir(record.workId), "work.json"), record, {
            indent: JSON_INDENT,
            secure: true,
        });
    }

    /**
     * Owner-only, like the files inside: results are the user's own model
     * output. `mkdir`'s mode is masked by umask and skipped for directories
     * that already exist, so each level under the root is chmod'ed explicitly.
     */
    private async ensureDir(dir: string): Promise<void> {
        await mkdir(dir, { recursive: true, mode: 0o700 });
        for (let at = dir; at.startsWith(this.root); at = dirname(at)) {
            await restrictOwner(at, 0o700);
            if (at === this.root) break;
        }
    }

    private async readSnapshot(workId: string): Promise<WorkRecord | undefined> {
        if (await this.isDeleted(workId)) return undefined;
        const path = join(this.dir(workId), "work.json");
        let raw: string;
        try {
            raw = await readFile(path, "utf8");
        } catch (err) {
            if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
                log.warn(`failed to read ${path}: ${String(err)}`);
            }
            return undefined;
        }
        try {
            const parsed = JSON.parse(raw) as WorkRecord;
            if (
                parsed.schemaVersion !== WORK_SCHEMA_VERSION ||
                parsed.workId !== workId ||
                !WORK_STATUSES.includes(parsed.status) ||
                !parsed.attempt?.attemptId
            ) {
                log.warn(`ignoring work snapshot with unexpected shape: ${path}`);
                return undefined;
            }
            return deepFreeze(parsed);
        } catch (err) {
            log.warn(`malformed work snapshot ${path}: ${String(err)}`);
            return undefined;
        }
    }

    private withQueue<T>(id: string, operation: () => Promise<T>): Promise<T> {
        assertSafeWorkId(id);
        return this.queue.run(id, operation);
    }
}
