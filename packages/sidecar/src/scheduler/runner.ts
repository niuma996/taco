/**
 * Scheduler — picks up jobs from the store on startup, schedules each
 * enabled one via croner / setInterval, and routes the fire callback
 * through `runJob` which writes history + invokes the user-supplied
 * command handler.
 *
 * Concurrency: each job gets a `<id>.lock` file acquired via `wx` (write-
 * exclusive). If a previous run hasn't finished when the schedule fires
 * again, the new fire is dropped — better than letting model turns
 * stack up. The lock is released in `finally` even on error.
 *
 * A job the current dispatcher cannot route is never fired — see
 * `unsupportedJobReason`. Its file stays on disk so the user can edit or
 * delete it.
 *
 * The `invoke` callback is supplied by the daemon (not owned by this
 * module) so the scheduler doesn't have to know how `agent.invoke`
 * dispatches into the workspace runtime. Returning a rejected promise
 * counts as a run with status=err; the error message lands in history.
 */

import { randomUUID } from "node:crypto";
import { readdir, readFile, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { isPidAlive } from "@taco-ai/shared/daemonPaths";
import { createLogger } from "../lib/logger.ts";
import type { ScheduledHandle } from "./cronerAdapter.ts";
import { nextFireAfter, scheduleNext } from "./cronerAdapter.ts";
import { unsupportedJobReason } from "./jobSupport.ts";
import {
    DEFAULT_MAX_CONSECUTIVE_FAILURES,
    HISTORY_LIMIT,
    type Job,
    type JobHistoryEntry,
    type JobRunResult,
} from "./types.ts";

const log = createLogger("sidecar.scheduler");

/** Post-fire counter state, plus the retirement verdict.
 *
 *  Split out as a pure function so the policy is testable without a store,
 *  timers or a live fire. */
export interface RunOutcomeUpdate {
    run_count: number;
    consecutive_failures: number;
    /** Set only when this fire exhausted a cap — the caller flips
     *  `enabled: false` and detaches the timer. */
    disabled_reason?: string;
}

/**
 * Fold one fire's result into the job's counters and decide whether the job
 * retires itself.
 *
 * Counters are derived from `latest` — the freshly re-read stored copy —
 * never from the snapshot the fire captured, because a concurrent write
 * (the pin strategy's `onPinnedSessionCreated`, a UI edit) may have landed
 * mid-fire. Incrementing a stale counter would silently under-count and let
 * a `max_runs: 1` job fire twice.
 *
 * "ok" here means the dispatcher accepted the fire, not that the model turn
 * completed — on a busy session the dispatcher degrades to a `followUp`
 * enqueue (see dispatcher.ts) and reports success the moment the enqueue
 * lands. `run_count` therefore counts accepted fires, not completed turns.
 */
export function applyRunOutcome(latest: Job, ok: boolean): RunOutcomeUpdate {
    const run_count = (latest.run_count ?? 0) + (ok ? 1 : 0);
    // Any success clears the breaker: the target is *consecutive* trouble,
    // so a job that alternates ok/err is healthy enough to keep running.
    const consecutive_failures = ok ? 0 : (latest.consecutive_failures ?? 0) + 1;

    const maxRuns = latest.max_runs;
    if (maxRuns !== undefined && run_count >= maxRuns) {
        return {
            run_count,
            consecutive_failures,
            disabled_reason: `completed ${run_count} of ${maxRuns} scheduled run(s)`,
        };
    }
    // An explicit 0 opts out of the breaker entirely.
    const budget = latest.max_consecutive_failures ?? DEFAULT_MAX_CONSECUTIVE_FAILURES;
    if (budget > 0 && consecutive_failures >= budget) {
        return {
            run_count,
            consecutive_failures,
            disabled_reason: `disabled after ${consecutive_failures} consecutive failure(s)`,
        };
    }
    return { run_count, consecutive_failures };
}

/** Function signature for the command dispatcher — the daemon supplies an
 *  implementation that routes the job's `command` to the existing RPC
 *  pipeline (e.g. agent.invoke → session.create + session.prompt). The
 *  dispatcher receives the whole job so it can read sessionStrategy /
 *  pinnedSessionId without the runner having to unpack them. */
/** What a fire may report back. `summary` lands on the history entry. */
export interface InvokeResult {
    summary?: string;
    /** The Work tracking this fire's turn. */
    workId?: string;
}

/** Per-fire context handed to the invoker. */
export interface FireContext {
    /** Unique per fire, so two fires of one job are two Works. */
    readonly fireId: string;
    /**
     * Called once the fire's Work exists, before its turn runs. The entry must
     * know its Work even when the fire times out and the result never returns.
     */
    readonly onWork: (workId: string) => void;
}

type CommandInvoker = (job: Job, fire?: FireContext) => Promise<InvokeResult | undefined>;

export interface SchedulerOptions {
    store: {
        list: () => Promise<Job[]>;
        save: (job: Job) => Promise<void>;
        // Required — the runner uses `mutate` as its sole read-modify-
        // write primitive to avoid races with concurrent dispatcher
        // callbacks (see JobsController's update + onPinnedSessionCreated
        // paths). JobStore implements it; callers that supply a custom
        // store MUST implement it too. The earlier optional-fallback
        // branch to `get + save` is gone because that path has the
        // exact ABA problem `mutate`'s queue solves.
        mutate: (id: string, update: (current: Job | null) => Job | null) => Promise<Job | null>;
        get: (id: string) => Promise<Job | null>;
        delete: (id: string) => Promise<void>;
    };
    /** Root for <id>.lock files; defaults to the store's directory. */
    lockDir?: string;
    invoke: CommandInvoker;
    /** Override `Date.now` / `new Date()` for deterministic tests. */
    now?: () => Date;
    /** Per-fire timeout. If `invoke` doesn't settle in this window it is
     *  rejected with a "fire timeout" error so the runner's finally block
     *  can land the history entry + clear the lock. Default 5 min — long
     *  enough for a model turn with reasoning, short enough that a hung
     *  push frame doesn't wedge the schedule forever. */
    fireTimeoutMs?: number;
    /** A lock file older than this is considered abandoned and removed at
     *  start(). A lock from a process that crashed won't be reaped by the
     *  OS — only by this heuristic. Default 1 h. */
    staleLockMs?: number;
}

const DEFAULT_FIRE_TIMEOUT_MS = 5 * 60_000;
const DEFAULT_STALE_LOCK_MS = 60 * 60_000;
/** Grace on top of the fire timeout before a lock lease is considered dead. */
const LOCK_LEASE_GRACE_MS = 60_000;
/** How often abandoned lock leases are swept while the daemon is running. */
const LOCK_SWEEP_MS = 5 * 60_000;

/**
 * Put this fire's entry back where its "running" record is, or at the head when
 * the start write never landed. Working from the latest history keeps anything
 * another writer added while the invoke ran.
 */
function overlayHistoryEntry(
    history: readonly JobHistoryEntry[],
    entry: JobHistoryEntry,
): JobHistoryEntry[] {
    const index = history.findIndex(
        (candidate) => candidate.started_at === entry.started_at && candidate.status === "running",
    );
    if (index < 0) return [entry, ...history].slice(0, HISTORY_LIMIT);
    const next = [...history];
    next[index] = entry;
    return next;
}

class FireTimeoutError extends Error {
    constructor(timeoutMs: number) {
        super(`fire timeout after ${Math.round(timeoutMs / 60_000)}m`);
        this.name = "FireTimeoutError";
    }
}

export class Scheduler {
    private readonly handles = new Map<string, ScheduledHandle>();
    private running = false;
    private bootReplayed = false;
    private sweepTimer: ReturnType<typeof setInterval> | undefined;

    constructor(private readonly opts: SchedulerOptions) {}

    /** Walk the store, schedules each enabled job, and replays any
     *  run_on_startup jobs that missed a fire window on first boot.
     *  Idempotent: re-calling drops existing timers first (so a hot
     *  reload of jobs doesn't accumulate). */
    async start(): Promise<void> {
        if (this.running) return;
        this.running = true;
        await this.cleanStaleLocks();
        // A fire whose invoke hangs never releases its lock; the sweep is what
        // brings the job back without waiting for a restart.
        this.sweepTimer = setInterval(() => {
            void this.cleanStaleLocks();
        }, LOCK_SWEEP_MS);
        this.sweepTimer.unref?.();
        const jobs = await this.opts.store.list();
        const supported = jobs.filter((job) => job.enabled && this.isSupported(job));
        if (!this.bootReplayed) {
            this.bootReplayed = true;
            for (const job of supported) {
                if (job.run_on_startup && this.shouldReplayMissedRun(job)) {
                    // Fire-and-forget — `start()` must not block on user prompts.
                    // The first regular schedule fire is independent; it will fire
                    // at its normal cadence.
                    void this.runJob(job).catch((err: unknown) => {
                        log.error(`missed-run for ${job.id} failed: ${String(err)}`);
                    });
                }
            }
        }
        for (const job of supported) {
            this.attach(job);
        }
        log.info(`scheduler started with ${this.handles.size} job(s)`);
    }

    /** Stop all timers and forget them. The OS will reap any in-flight
     *  invocations — they hold their own locks and finish naturally. */
    stop(): void {
        for (const handle of this.handles.values()) handle.stop();
        this.handles.clear();
        if (this.sweepTimer !== undefined) clearInterval(this.sweepTimer);
        this.sweepTimer = undefined;
        this.running = false;
    }

    /** Tear down the timer for `id` (if any) and re-attach from the latest
     *  store copy. Called by the file-watcher when the UI edits a job. */
    async reload(id: string): Promise<void> {
        this.detach(id);
        const job = await this.opts.store.get(id);
        if (!job?.enabled) return;
        if (!this.isSupported(job)) return;
        this.attach(job);
    }

    /** Force-fire a job immediately, bypassing the schedule. Used by
     *  `jobs.runNow` RPC. Returns the fire outcome — `skipped` when an
     *  existing fire holds the lock (dropped, not queued), `ok` on a
     *  completed run, `failed` with the invocation error otherwise. */
    async runNow(id: string): Promise<JobRunResult> {
        const job = await this.opts.store.get(id);
        if (!job) return { status: "failed", error: "job not found" };
        if (!this.isSupported(job)) return { status: "failed", error: "unsupported job" };
        return this.runJob(job);
    }

    /** Tear down every timer and forget them. The Scheduler can be
     *  `start()`-ed again afterwards. */
    detachAll(): void {
        this.stop();
    }

    private attach(job: Job): void {
        const handle = scheduleNext(job.schedule, () => {
            void this.runJob(job).catch((err) => {
                log.error(`unhandled error in scheduled fire for ${job.id}: ${String(err)}`);
            });
        });
        this.handles.set(job.id, handle);
    }

    private detach(id: string): void {
        const existing = this.handles.get(id);
        if (existing) {
            existing.stop();
            this.handles.delete(id);
        }
    }

    /**
     * Whether the scheduler may fire `job`.
     *
     * A job the current dispatcher cannot route is refused here rather than
     * dropped by the store: the file stays on disk so the user can edit or
     * delete it, but the job never fires. One warning per refusal, naming the
     * job and the reason — never the file path.
     */
    private isSupported(job: Job): boolean {
        const reason = unsupportedJobReason(job);
        if (reason === undefined) return true;
        log.warn(`job ${job.id} is not fired: ${reason}`);
        return false;
    }

    private async runJob(job: Job): Promise<JobRunResult> {
        if (!this.isSupported(job)) return { status: "failed", error: "unsupported job" };
        const lockPath = join(this.opts.lockDir ?? ".", `${job.id}.lock`);
        try {
            // `wx` → create-only; EEXIST means another invocation holds the lock.
            // The lease is the fallback for an invoke that never returns: the
            // lock becomes removable at fire timeout + grace even though this
            // process is still alive and still holding the old invocation.
            const leaseMs =
                (this.opts.fireTimeoutMs ?? DEFAULT_FIRE_TIMEOUT_MS) + LOCK_LEASE_GRACE_MS;
            await writeFile(
                lockPath,
                JSON.stringify({
                    pid: process.pid,
                    started_at: this.nowString(),
                    expires_at: new Date(this.nowMs() + leaseMs).toISOString(),
                }),
                { flag: "wx" },
            );
        } catch (err) {
            if ((err as NodeJS.ErrnoException).code === "EEXIST") {
                log.info(`job ${job.id} still running; skipping overlapping fire`);
                return { status: "skipped" };
            }
            throw err;
        }

        const entry: JobHistoryEntry = {
            started_at: this.nowString(),
            status: "running",
        };
        // Persist "running" before invoking. Without this the disk only ever
        // sees the terminal entry (the finally block rewrites it), so
        // `markRunningAsErr` had nothing to repair after a crash and the UI
        // could not show an in-flight run.
        await this.opts.store
            .mutate(job.id, (latest) => {
                if (!latest || latest.generation !== job.generation) return latest;
                return {
                    ...latest,
                    history: [entry, ...(latest.history ?? [])].slice(0, HISTORY_LIMIT),
                };
            })
            .catch((err) => {
                log.error(`failed to record running history for ${job.id}: ${String(err)}`);
            });

        const fire: FireContext = {
            fireId: randomUUID(),
            onWork: (workId) => {
                entry.workId = workId;
                // Tag this fire's entry in place, whatever its status: if the
                // Work arrived after the fire timed out, the entry is already
                // final, and an overlay would add a second row for one fire.
                void this.opts.store
                    .mutate(job.id, (latest) => {
                        if (!latest || latest.generation !== job.generation) return latest;
                        return {
                            ...latest,
                            history: (latest.history ?? []).map((candidate) =>
                                candidate.started_at === entry.started_at
                                    ? { ...candidate, workId }
                                    : candidate,
                            ),
                        };
                    })
                    .catch((err) => {
                        log.error(`failed to record work id for ${job.id}: ${String(err)}`);
                    });
            },
        };

        let releaseLockAfterInvocation = true;
        let completion: Promise<unknown> | undefined;
        try {
            const invocation = this.invokeWithTimeout(job, fire);
            completion = invocation.completion;
            const outcome = await invocation.result;
            entry.status = "ok";
            if (outcome && typeof outcome.summary === "string") entry.summary = outcome.summary;
            if (outcome?.workId !== undefined) entry.workId = outcome.workId;
        } catch (err) {
            entry.status = "err";
            entry.error = err instanceof Error ? err.message : String(err);
            if (err instanceof FireTimeoutError && completion) {
                releaseLockAfterInvocation = false;
                void completion
                    .catch(() => undefined)
                    .finally(() => {
                        void unlink(lockPath).catch(() => undefined);
                    });
            }
            log.warn(`job ${job.id} failed: ${entry.error}`);
        } finally {
            entry.ended_at = this.nowString();
            job.last_run_at = entry.ended_at;
            // Re-read before writing. `job` was captured before invoke ran,
            // and invoke legitimately mutates the stored copy mid-fire — the
            // pin strategy's onPinnedSessionCreated writes `pinnedSessionId`
            // while we're awaiting. Saving our stale snapshot would drop that
            // field, so every subsequent fire would re-enter the "no pinned
            // session yet" branch and create another session (we found 9
            // duplicate jsonl files for one pin job this way). Only the two
            // fields this fire owns are layered onto the latest copy.
            // Counters ride the same mutate: one atomic read-modify-write per
            // fire, so the increment can't race the history append.
            //
            // NOTE on "ok" semantics: when the dispatcher degraded a busy
            // `session.prompt` to a `session.followUp` enqueue (see
            // dispatcher.ts promptWithBusyFallback), `entry.status = "ok"`
            // here means the fire was ACCEPTED, not that the model turn
            // completed. `run_count` therefore increments on enqueue, not on
            // completion — a self-fired `max_runs: 1` job retires itself
            // before its own work finishes, and the actual agent loop runs
            // asynchronously at the next `may_finish` boundary. Documented
            // in the jobsRunNow tool summary (tools/jobs.ts).
            let retired: string | undefined;
            await this.opts.store
                .mutate(job.id, (latest) => {
                    if (!latest || latest.generation !== job.generation) return latest;
                    const counters = applyRunOutcome(latest, entry.status === "ok");
                    retired = counters.disabled_reason;
                    return {
                        ...latest,
                        // Overlay this fire's entry onto the LATEST history, not
                        // the snapshot taken at fire time: a concurrent write
                        // (markRunningAsErr, or another repair) must not be
                        // dropped by this fire finishing.
                        history: overlayHistoryEntry(latest.history ?? [], entry),
                        last_run_at: entry.ended_at,
                        run_count: counters.run_count,
                        consecutive_failures: counters.consecutive_failures,
                        ...(counters.disabled_reason
                            ? { enabled: false, disabled_reason: counters.disabled_reason }
                            : {}),
                    };
                })
                .catch((err) => {
                    log.error(`failed to persist history for ${job.id}: ${String(err)}`);
                    // The timer must not be torn down on a failed write —
                    // the counter never committed, so the job is still live.
                    retired = undefined;
                });
            // Stop the timer only after the disable durably landed, otherwise
            // a restart would rearm a job the store still thinks is enabled.
            if (retired) {
                log.info(`job ${job.id} retired itself: ${retired}`);
                this.detach(job.id);
            }
            if (releaseLockAfterInvocation) {
                await unlink(lockPath).catch(() => {
                    /* lock may have been removed by another process — fine */
                });
            }
        }
        const work = entry.workId !== undefined ? { workId: entry.workId } : {};
        return entry.status === "ok"
            ? { status: "ok", ...work }
            : { status: "failed", error: entry.error, ...work };
    }

    private nowString(): string {
        return (this.opts.now ?? (() => new Date()))().toISOString();
    }

    private nowMs(): number {
        return this.opts.now ? this.opts.now().getTime() : Date.now();
    }

    /**
     * Whether a `run_on_startup` job missed a fire during downtime: the next
     * scheduled fire after `last_run_at` has already passed. A job that never
     * ran replays unconditionally — arming the flag asks for a run at boot.
     * The 5s skew grace keeps a clock jump from double-firing a run that just
     * completed as the process shut down.
     */
    private shouldReplayMissedRun(job: Job): boolean {
        if (!job.last_run_at) return true;
        const lastRunMs = Date.parse(job.last_run_at);
        if (!Number.isFinite(lastRunMs)) return false;
        const expected = nextFireAfter(job.schedule, new Date(lastRunMs));
        if (!expected) return false;
        // The scheduled fire time has passed during downtime AND we're
        // outside the skew grace. The grace keeps clock drift between
        // the scheduler and the host from double-firing.
        return this.nowMs() - expected.getTime() > 5_000;
    }

    /** Bound a fire so a hung agent.invoke (e.g. a pinned session stuck
     *  waiting for push frames nobody is subscribed to) can't trap the
     *  history + lock forever. The timeout rejects with an Error so the
     *  caller's catch path turns it into `status: "err"` exactly like any
     *  other failure. The underlying invoke keeps running in the
     *  background — we can't cancel it from this layer, but we don't need
     *  to: when it finally settles, its then/catch is detached and the
     *  process holds no more state for the job than its own promise. */
    private invokeWithTimeout(
        job: Job,
        context: FireContext,
    ): {
        result: Promise<InvokeResult | undefined>;
        completion: Promise<unknown>;
    } {
        const timeoutMs = this.opts.fireTimeoutMs ?? DEFAULT_FIRE_TIMEOUT_MS;
        const fire = Promise.resolve().then(() => this.opts.invoke(job, context));
        let timer: NodeJS.Timeout | undefined;
        const timeout = new Promise<never>((_, reject) => {
            timer = setTimeout(() => reject(new FireTimeoutError(timeoutMs)), timeoutMs);
            // Don't keep the event loop alive just for the watchdog.
            timer.unref();
        });
        const result = Promise.race([fire, timeout]).finally(() => {
            if (timer) clearTimeout(timer);
        });
        return { result, completion: fire };
    }

    /** Remove lock files that nobody is going to release: either the
     *  owning pid is dead, or the lock is older than `staleLockMs`.
     *  Without this, a daemon that crashed mid-fire leaves a `<id>.lock`
     *  on disk and the next process's `start()` sees the schedule as
     *  permanently busy. We deliberately don't touch locks held by a
     *  live pid — even if it's been held "a while", the owner might
     *  just be a slow model turn. */
    private async cleanStaleLocks(): Promise<void> {
        const lockDir = this.opts.lockDir;
        if (!lockDir) return;
        const staleMs = this.opts.staleLockMs ?? DEFAULT_STALE_LOCK_MS;
        const cutoff = this.nowMs() - staleMs;
        let entries: string[];
        try {
            entries = await readdir(lockDir);
        } catch (err) {
            if ((err as NodeJS.ErrnoException).code === "ENOENT") return;
            log.warn(`could not scan ${lockDir} for stale locks: ${String(err)}`);
            return;
        }
        for (const entry of entries) {
            if (!entry.endsWith(".lock")) continue;
            const path = join(lockDir, entry);
            try {
                const raw = await readFile(path, "utf-8").catch(() => null);
                let owner: { pid?: number; started_at?: string; expires_at?: string } | null = null;
                if (raw) {
                    try {
                        owner = JSON.parse(raw) as {
                            pid?: number;
                            started_at?: string;
                            expires_at?: string;
                        };
                    } catch {
                        owner = null;
                    }
                }
                const startedMs = owner?.started_at ? Date.parse(owner.started_at) : NaN;
                const ageExpired = Number.isFinite(startedMs) && startedMs < cutoff;
                const expiresMs = owner?.expires_at ? Date.parse(owner.expires_at) : NaN;
                // A lease past its deadline means the invoke it guards hung.
                // Removing it lets the schedule resume; the hung invocation may
                // still finish later and overwrite history, which is the price
                // of not wedging the job forever.
                const leaseExpired = Number.isFinite(expiresMs) && expiresMs < this.nowMs();
                const pidDead = owner?.pid !== undefined && !isPidAlive(owner.pid);
                if (leaseExpired || ageExpired || pidDead || !owner) {
                    await unlink(path).catch(() => {
                        /* raced with another process — fine */
                    });
                    log.warn(
                        `removed stale lock ${path} ` +
                            `(pidDead=${pidDead} ageExpired=${ageExpired} leaseExpired=${leaseExpired})`,
                    );
                }
            } catch (err) {
                log.warn(`failed to inspect lock ${path}: ${String(err)}`);
            }
        }
    }
}
