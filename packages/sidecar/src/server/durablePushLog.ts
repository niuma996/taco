/**
 * DurablePushLog — JSONL disk tail per (workspace, session) at <root>/<sessionId>-<workspaceHash>.jsonl so SessionEventLog in-memory ring restores seq continuity after restart (new ring at 1 would discard client's high cursor as duplicates).
 * One ring per stream enforced in memory only — independent sidecars need separate files. Buffered appends: crash can lose unflushed window/tear last line → both handled via resetRequired snapshot, never silent seq reuse. loadTail returns complete lines only; flush() drains on shutdown.
 */

import { createHash } from "node:crypto";
import { mkdir, readdir, readFile, stat, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { ServerPush, SessionId, WorkspaceId } from "@taco-ai/protocol";
import { createLogger } from "../lib/logger.ts";
import { writeTextAtomic } from "../store/atomicFile.ts";

const log = createLogger("sidecar.durablePushLog");

const DEFAULT_FLUSH_DELAY_MS = 25;
const DEFAULT_MAX_FILE_BYTES = 1024 * 1024;
const DEFAULT_KEEP = 512;

export interface DurablePushLogOptions {
    /** Buffered flush window; a crash may lose at most this much. */
    flushDelayMs?: number;
    /** Minimum byte budget before a session file is compacted. */
    maxFileBytes?: number;
    /** Lines kept after compaction — mirror of the ring capacity. */
    keep?: number;
}

interface FileState {
    pending: string[];
    timer?: ReturnType<typeof setTimeout>;
    /** Serializes every mutation/read of this stream's file. */
    chain: Promise<void>;
    /** Streams probed but absent on disk — skip repeat ENOENT reads. */
    missing?: boolean;
    /**
     * The one ring allowed to append to this stream. Set on first append (or
     * first `loadTail`) and never reassigned while the claim is held; frames
     * from any other ring are dropped. See `claimedBy` on the class.
     */
    owner?: object;
    /** On-disk counters kept by this writer; undefined means re-measure from the file. */
    disk?: DiskState;
}

interface DiskState {
    lines: number;
    size: number;
    budget: number;
}

export class DurablePushLog {
    private readonly root: string;
    private readonly flushDelayMs: number;
    private readonly maxFileBytes: number;
    private readonly keep: number;
    private readonly files = new Map<string, FileState>();
    private readonly warnedStreams = new Set<string>();

    constructor(root: string, options: DurablePushLogOptions = {}) {
        this.root = root;
        this.flushDelayMs = options.flushDelayMs ?? DEFAULT_FLUSH_DELAY_MS;
        this.maxFileBytes = options.maxFileBytes ?? DEFAULT_MAX_FILE_BYTES;
        this.keep = options.keep ?? DEFAULT_KEEP;
    }

    /**
     * scheduleAppend buffers frame batched by timer. First ring touching stream claims owner; frames from second ring dropped (never interleaved into mixed independent seq numbering) — loser falls back to snapshot recovery (pre-tail behavior).
     */
    scheduleAppend(event: ServerPush, owner: object): void {
        // Only session-scoped frames carry a seq (SessionEventLog.append only
        // sees those); skip anything else defensively.
        if (!event.session) return;
        const key = streamKey(event.workspace, event.session);
        const state = this.stateFor(key);
        if (!this.claim(key, state, owner)) return;
        state.pending.push(JSON.stringify(event));
        if (!state.timer) {
            state.timer = setTimeout(() => {
                const s = this.files.get(key);
                if (s) s.timer = undefined;
                void this.enqueue(key, () => this.flushSync(key));
            }, this.flushDelayMs);
            state.timer.unref?.();
        }
    }

    /**
     * Read the last `limit` frames for a stream. Torn final lines (crash
     * mid-append) are truncated away and the file is repaired in place so a
     * later append cannot weld new JSON onto the broken line. Returns [] when
     * the stream has no tail (including "probed and absent" short-circuit).
     */
    async loadTail(
        workspace: WorkspaceId,
        session: SessionId,
        limit: number,
        owner: object,
    ): Promise<ServerPush[]> {
        const key = streamKey(workspace, session);
        const state = this.stateFor(key);
        // Hydrating means this ring is about to continue the stream, so it must
        // hold the append claim — otherwise it would adopt the tail's seqs and
        // then be silently unable to extend it.
        if (!this.claim(key, state, owner)) return [];
        if (state.missing) return [];
        return this.enqueue(key, async () => {
            // Flush the buffer first so the tail read includes frames that
            // have not hit their timer yet (e.g. append → hydrate in tests).
            await this.flushSync(key);
            const raw = await readFile(this.pathFor(key), "utf8").catch(
                (error: NodeJS.ErrnoException) => {
                    if (error.code === "ENOENT") {
                        state.missing = true;
                        return "";
                    }
                    throw error;
                },
            );
            if (raw === "") return [];
            const complete = raw.endsWith("\n") ? raw : raw.slice(0, raw.lastIndexOf("\n") + 1);
            if (complete !== raw) {
                // Repair the torn line before any later append lands after it.
                await writeFile(this.pathFor(key), complete, "utf8");
                state.disk = undefined;
            }
            const parsedFrames: ServerPush[] = [];
            let droppedInvalidOrStale = false;
            for (const line of complete.split("\n")) {
                if (line === "") continue;
                try {
                    const parsed = JSON.parse(line) as ServerPush & { id?: unknown };
                    if (!isValidSeq(parsed.seq)) {
                        droppedInvalidOrStale = true;
                        continue;
                    }
                    // Tails written before the JSON-RPC envelope lack `jsonrpc`
                    // and may carry a push `id`. A notification with an id makes
                    // a strict client answer it, so normalize on read.
                    const { id: _id, ...rest } = parsed;
                    parsedFrames.push({ ...rest, jsonrpc: "2.0" });
                } catch {
                    // Unparseable interior line: skip, keep the rest.
                    droppedInvalidOrStale = true;
                }
            }
            const frames = latestContiguousSuffix(parsedFrames, (frame) => frame.seq);
            if (frames.length !== parsedFrames.length) {
                droppedInvalidOrStale = true;
            }
            if (droppedInvalidOrStale) {
                // Heal non-contiguous or corrupt prefixes in place so later
                // appends cannot keep a gapped or `firstSeq > lastSeq` tail on disk.
                const repaired =
                    frames.length > 0 ? `${frames.map((f) => JSON.stringify(f)).join("\n")}\n` : "";
                await writeTextAtomic(this.pathFor(key), repaired, { durable: false });
                state.disk = undefined;
            }
            return frames.slice(-limit);
        });
    }

    /**
     * Drop a deleted stream's tail and any buffered frames.
     *
     * `pending` is cleared before the unlink is enqueued so a frame buffered
     * for a now-deleted session cannot be flushed into a file that the unlink
     * has already passed, leaving a resurrected one-line tail behind.
     */
    remove(workspace: WorkspaceId, session: SessionId): void {
        const key = streamKey(workspace, session);
        const state = this.stateFor(key);
        if (state.timer) {
            clearTimeout(state.timer);
            state.timer = undefined;
        }
        state.pending = [];
        state.missing = false;
        state.disk = undefined;
        // The stream is gone; a future session reusing this key starts fresh.
        state.owner = undefined;
        this.warnedStreams.delete(key);
        void this.enqueue(key, () =>
            unlink(this.pathFor(key)).catch((error: NodeJS.ErrnoException) => {
                if (error.code !== "ENOENT") log.warn("failed to remove push tail", { error });
            }),
        );
    }

    /**
     * Drain every buffered frame to disk and await the result.
     *
     * Called on graceful shutdown: without it a clean restart still drops the
     * last flush window, which is the exact moment seq continuity matters most
     * (the user restarting the sidecar with the desktop still open). Forces a
     * flush rather than only awaiting the chain — buffered lines whose timer
     * has not fired yet are not in the chain at all.
     */
    async flush(): Promise<void> {
        await Promise.all(
            [...this.files.keys()].map((key) =>
                this.enqueue(key, () => this.flushSync(key)).catch(() => undefined),
            ),
        );
    }

    /**
     * Grant `owner` the stream's append claim, or report that someone else
     * already holds it. Warns once per stream so a second desktop opening the
     * same session is diagnosable without flooding the log for every frame.
     */
    private claim(key: string, state: FileState, owner: object): boolean {
        state.owner ??= owner;
        if (state.owner === owner) return true;
        if (!this.warnedStreams.has(key)) {
            this.warnedStreams.add(key);
            log.warn(
                "push tail already claimed by another session log; skipping durable writes for this stream",
                { stream: key },
            );
        }
        return false;
    }

    /**
     * Release every claim held by `owner` — called when a server stops, so a
     * reconnecting client can take over the stream instead of being locked out
     * by the dead connection's claim.
     */
    releaseOwner(owner: object): void {
        for (const [key, state] of this.files) {
            if (state.owner !== owner) continue;
            state.owner = undefined;
            this.warnedStreams.delete(key);
        }
    }

    private stateFor(key: string): FileState {
        let state = this.files.get(key);
        if (!state) {
            state = { pending: [], chain: Promise.resolve() };
            this.files.set(key, state);
        }
        return state;
    }

    /**
     * Delete tails not written within `maxAgeMs`. A tail only bridges seq
     * continuity across a restart; once its client has reconnected (or gone),
     * nothing reads it again. A missing tail costs one snapshot recovery, so
     * age alone is a safe criterion. Streams this process already touched are
     * skipped: their file may be mid-write. Returns the number removed.
     */
    async prune(maxAgeMs: number, now = Date.now()): Promise<number> {
        let names: string[];
        try {
            names = await readdir(this.root);
        } catch (error) {
            if ((error as NodeJS.ErrnoException).code === "ENOENT") return 0;
            throw error;
        }
        let removed = 0;
        for (const name of names) {
            if (!name.endsWith(".jsonl") && !name.endsWith(".jsonl.tmp")) continue;
            if (this.files.has(name.replace(/\.jsonl(\.tmp)?$/, ""))) continue;
            const path = join(this.root, name);
            try {
                if (now - (await stat(path)).mtimeMs < maxAgeMs) continue;
                await unlink(path);
                removed++;
            } catch (error) {
                if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
                    log.warn("failed to prune push tail", { path, error: String(error) });
                }
            }
        }
        return removed;
    }

    /** Serialize one operation after this stream file's pending work. */
    private enqueue<T>(key: string, op: () => Promise<T>): Promise<T> {
        const state = this.stateFor(key);
        const run = state.chain.then(op, op);
        state.chain = run.then(
            () => undefined,
            (error: unknown) => {
                log.warn("push tail operation failed", { stream: key, error });
            },
        );
        return run;
    }

    private async flushSync(key: string): Promise<void> {
        const state = this.files.get(key);
        if (!state || state.pending.length === 0) return;
        const lines = state.pending;
        state.pending = [];
        const path = this.pathFor(key);
        await mkdir(this.root, { recursive: true });
        state.missing = false;
        let disk = state.disk;
        // Clear first: a failed write below leaves the counters re-measured, not stale.
        state.disk = undefined;
        let torn = false;
        let existingRaw: string | undefined;
        if (!disk) {
            existingRaw = await readTail(path);
            torn = existingRaw !== "" && !existingRaw.endsWith("\n");
            disk = this.measure(existingRaw);
        }
        const batch = `${lines.join("\n")}\n`;
        if (
            torn ||
            disk.lines + lines.length > 2 * this.keep ||
            disk.size + batch.length > disk.budget
        ) {
            // Compact: keep only the most recent contiguous `keep` lines across
            // the existing file plus this batch. Temp file + rename keeps the
            // replacement atomic against concurrent readers, and drops a torn
            // tail before new JSON could be welded onto it.
            const existing = existingRaw ?? (await readTail(path));
            const merged = latestContiguousSuffix(
                [...completeLines(existing), ...lines],
                parseLineSeq,
            );
            const kept = merged.length > 0 ? `${merged.slice(-this.keep).join("\n")}\n` : "";
            await writeTextAtomic(path, kept, { durable: false });
            state.disk = this.measure(kept);
            return;
        }
        await writeFile(path, batch, { encoding: "utf8", flag: "a" });
        state.disk = {
            lines: disk.lines + lines.length,
            size: disk.size + batch.length,
            budget: disk.budget,
        };
    }

    /**
     * Sizes are UTF-16 code units, matching how batches are measured. The budget
     * is twice the measured size, so a tail of frames larger than
     * `maxFileBytes / keep` does not trigger a full rewrite on every flush.
     */
    private measure(raw: string): DiskState {
        const complete = raw.slice(0, raw.lastIndexOf("\n") + 1);
        return {
            lines: completeLines(complete).length,
            size: complete.length,
            budget: Math.max(this.maxFileBytes, 2 * complete.length),
        };
    }

    private pathFor(key: string): string {
        return join(this.root, `${key}.jsonl`);
    }
}

const workspaceHashCache = new Map<WorkspaceId, string>();

/**
 * Filename-safe key for one (workspace, session) stream. The session id leads
 * so the directory stays greppable by session; the workspace contributes a
 * short hash because it is an absolute path (or an `im://` URL) and cannot go
 * into a filename verbatim. 12 hex chars of SHA-256 — collisions here would
 * merely merge two streams' tails, and a merged tail is discarded by the
 * client's `resetRequired` path rather than misapplied.
 */
function streamKey(workspace: WorkspaceId, session: SessionId): string {
    const safeSession = session.replace(/[^a-zA-Z0-9._-]/g, "_");
    let hash = workspaceHashCache.get(workspace);
    if (hash === undefined) {
        hash = createHash("sha256").update(workspace).digest("hex").slice(0, 12);
        workspaceHashCache.set(workspace, hash);
    }
    return `${safeSession}-${hash}`;
}

/** Newline-terminated lines only; a torn final line is dropped. Interior lines are not parsed: loadTail skips bad ones. */
function completeLines(raw: string): string[] {
    return raw
        .slice(0, raw.lastIndexOf("\n") + 1)
        .split("\n")
        .filter((line) => line !== "");
}

function readTail(path: string): Promise<string> {
    return readFile(path, "utf8").catch((error: NodeJS.ErrnoException) => {
        if (error.code === "ENOENT") return "";
        throw error;
    });
}

function isValidSeq(seq: unknown): seq is number {
    return typeof seq === "number" && Number.isSafeInteger(seq) && seq > 0;
}

function parseLineSeq(line: string): number | undefined {
    if (!line) return undefined;
    try {
        const parsed = JSON.parse(line) as { seq?: unknown };
        return isValidSeq(parsed.seq) ? parsed.seq : undefined;
    } catch {
        return undefined;
    }
}

/**
 * Keep only the latest strictly contiguous sequence run (`seq === prev + 1`).
 * Truncates both non-monotonic epoch resets (`[578, 1, 2]` -> `[1, 2]`) and
 * interior sequence gaps (`[1, 2, 4]` -> `[4]`) so replay never exposes a gap
 * or `firstSeq > lastSeq` deadlock.
 */
export function latestContiguousSuffix<T>(
    items: readonly T[],
    getSeq: (item: T) => number | undefined,
): T[] {
    const valid: Array<{ item: T; seq: number }> = [];
    for (const item of items) {
        const seq = getSeq(item);
        if (isValidSeq(seq)) valid.push({ item, seq });
    }
    if (valid.length <= 1) return valid.map((entry) => entry.item);
    let start = 0;
    let prev = valid[0]?.seq ?? 0;
    for (let i = 1; i < valid.length; i++) {
        const seq = valid[i]?.seq ?? 0;
        if (seq !== prev + 1) start = i;
        prev = seq;
    }
    return valid.slice(start).map((entry) => entry.item);
}
