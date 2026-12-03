/**
 * File-backed job store. One JSON file per id under `<jobsDir>/<id>.json`.
 *
 * Writes go through `.tmp` + `rename` for atomicity (POSIX rename is
 * atomic; on Windows it fails across mount points, which is the same
 * tradeoff the desktop's `desktop_config_write` accepts — see lib.rs's
 * `desktop_config_write`). For the scheduler we don't expect cross-mount
 * layouts; TACO_HOME is a single directory tree by convention.
 *
 * Read paths tolerate missing files (returns []), malformed files (skip
 * with a warning), and unknown ids (returns null). The store is the
 * single source of truth; the in-memory `Scheduler.handles` map is a
 * cache rebuilt from disk on `start()`.
 */

import type { Dirent } from "node:fs";
import { mkdir, readdir, readFile, unlink } from "node:fs/promises";
import { join } from "node:path";
import { IM_CWD_PREFIX } from "@taco-ai/protocol";
import { JobAlreadyExistsError } from "../lib/jobsErrors.ts";
import { createLogger } from "../lib/logger.ts";
import { writeJsonAtomic } from "../store/atomicFile.ts";
import { KeyedQueue } from "../store/serial.ts";
import { isBuiltinJob } from "./builtinJobs.ts";
import { assertSafeJobId, isSafeJobId } from "./jobId.ts";
import type { Job } from "./types.ts";

const log = createLogger("sidecar.scheduler.store");

const JSON_INDENT = 2;

export class JobStore {
    private readonly queue = new KeyedQueue();

    constructor(private readonly dir: string) {}

    /** Ensure the directory exists. Idempotent. */
    async ensureDir(): Promise<void> {
        await mkdir(this.dir, { recursive: true });
    }

    /** Read every <id>.json in `dir`, newest-write-first order is not
     *  guaranteed by readdir, so we sort by id for stable UI rendering.
     *  Skips files whose basename is not a safe job ID to contain path-
     *  traversal attempts that bypass the RPC layer. */
    async list(): Promise<Job[]> {
        await this.ensureDir();
        const entries = await readdir(this.dir, { withFileTypes: true }).catch(
            () => [] as Dirent[],
        );
        const jobs: Job[] = [];
        for (const e of entries) {
            if (!e.isFile() || !e.name.endsWith(".json")) continue;
            const id = e.name.slice(0, -".json".length);
            if (!isSafeJobId(id)) continue;
            const job = await this.readOne(e.name, id);
            if (job) jobs.push(job);
        }
        return jobs.sort((a, b) => a.id.localeCompare(b.id));
    }

    async get(id: string): Promise<Job | null> {
        assertSafeJobId(id);
        return this.readOne(`${id}.json`, id);
    }

    /** Persist `job` atomically. Writes for one job are serialized. */
    async save(job: Job): Promise<void> {
        assertSafeJobId(job.id);
        await this.queue.run(job.id, () => this.write(job));
    }

    async create(job: Job): Promise<void> {
        assertSafeJobId(job.id);
        await this.queue.run(job.id, async () => {
            if (await this.readLocked(`${job.id}.json`)) {
                throw new JobAlreadyExistsError(job.id);
            }
            await this.write(job);
        });
    }

    /** Serialized read-modify-write. Returning null deletes the job. */
    async mutate(id: string, update: (current: Job | null) => Job | null): Promise<Job | null> {
        assertSafeJobId(id);
        return this.queue.run(id, async () => {
            const current = await this.readLocked(`${id}.json`);
            const next = update(current);
            if (next === current) return current;
            if (next === null) {
                await this.unlink(id);
                return null;
            }
            if (next.id !== id)
                throw new Error(`job mutation cannot change id ${id} -> ${next.id}`);
            await this.write(next);
            return next;
        });
    }

    async delete(id: string): Promise<void> {
        assertSafeJobId(id);
        await this.queue.run(id, () => this.unlink(id));
    }

    private async write(job: Job): Promise<void> {
        assertSafeJobId(job.id);
        await this.ensureDir();
        await writeJsonAtomic(join(this.dir, `${job.id}.json`), job, { indent: JSON_INDENT });
    }

    private async unlink(id: string): Promise<void> {
        const final = join(this.dir, `${id}.json`);
        await unlink(final).catch((err: NodeJS.ErrnoException) => {
            if (err.code !== "ENOENT") throw err;
        });
    }

    /** Best-effort read in one transaction for the validated id. */
    private readOne(name: string, id: string): Promise<Job | null> {
        return this.queue.run(id, () => this.readLocked(name));
    }

    /**
     * Decode one job file while the caller holds its per-id queue, filling in
     * default runtime counters (`history`, `run_count`, `consecutive_failures`).
     */
    private async readLocked(name: string): Promise<Job | null> {
        const path = join(this.dir, name);
        let raw: string;
        try {
            raw = await readFile(path, "utf8");
        } catch (err) {
            if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
            log.warn(`failed to read ${path}: ${String(err)}`);
            return null;
        }
        try {
            const job = JSON.parse(raw) as Job;
            if (!isBuiltinJob(job) && job.command !== "agent.invoke") {
                log.warn(
                    `job ${job.id} (${path}) uses legacy unsupported command ${JSON.stringify(job.command)}; recreate it with agent.invoke`,
                );
            }
            const workspace =
                typeof job.args?.workspace === "string" ? job.args.workspace : undefined;
            if (
                workspace?.startsWith(IM_CWD_PREFIX) &&
                job.sessionStrategy !== undefined &&
                job.sessionStrategy !== "reuse"
            ) {
                log.warn(
                    `job ${job.id} (${path}) targets an IM workspace with unsupported sessionStrategy=${JSON.stringify(job.sessionStrategy)}; update it to "reuse"`,
                );
            }
            return {
                ...job,
                history: job.history ?? [],
                run_count: job.run_count ?? 0,
                consecutive_failures: job.consecutive_failures ?? 0,
            };
        } catch (err) {
            log.warn(`malformed job file ${path}: ${String(err)}`);
            return null;
        }
    }
}

/**
 * Persist the session a `pin`-strategy fire created, unless the job it belongs
 * to was deleted and recreated while the fire was running. The fire carries the
 * generation it was scheduled under; a different generation on disk means a
 * different job, and pinning onto it would hand the new job the old session.
 */
export async function pinSession(
    store: JobStore,
    jobId: string,
    sessionId: string,
    generation: string | undefined,
): Promise<void> {
    await store.mutate(jobId, (job) => {
        if (!job) return null;
        if (generation !== undefined && job.generation !== generation) return job;
        return { ...job, pinnedSessionId: sessionId };
    });
}
