import { deepStrictEqual, ok, rejects, strictEqual } from "node:assert/strict";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";
import { InvalidJobIdError } from "../../src/scheduler/jobId.ts";
import { JobStore } from "../../src/scheduler/store.ts";
import type { Job } from "../../src/scheduler/types.ts";
import { JobAlreadyExistsError } from "../../src/scheduler/types.ts";
import { KeyedQueue } from "../../src/store/serial.ts";

describe("store", () => {
    async function withTmp<T>(fn: (dir: string) => Promise<T>): Promise<T> {
        const dir = await mkdtemp(join(tmpdir(), "taco-scheduler-test-"));
        try {
            return await fn(dir);
        } finally {
            await rm(dir, { recursive: true, force: true });
        }
    }

    function sampleJob(overrides: Partial<Job> = {}): Job {
        return {
            id: "abc-123",
            name: "nightly-cleanup",
            schedule: { kind: "cron", expr: "0 3 * * *", tz: "UTC" },
            command: "agent.invoke",
            args: { prompt: "wipe /tmp/scratch" },
            enabled: true,
            run_on_startup: false,
            history: [],
            ...overrides,
        };
    }

    test("save + get round-trip preserves all fields", async () => {
        await withTmp(async (dir) => {
            const store = new JobStore(dir);
            const job = sampleJob();
            await store.save(job);
            const round = await store.get(job.id);
            // Reads seed the run counters when absent (see readOne), so the
            // round-trip is the saved job plus those two zeroes. The caps stay
            // absent: unlimited runs, breaker resolved at read time.
            deepStrictEqual(round, { ...job, run_count: 0, consecutive_failures: 0 });
        });
    });

    test("reading a legacy job seeds run counters without inventing caps", async () => {
        await withTmp(async (dir) => {
            const store = new JobStore(dir);
            // A job file written before the counters existed.
            await writeFile(
                join(dir, "legacy.json"),
                JSON.stringify({
                    id: "legacy",
                    name: "old",
                    schedule: { kind: "interval", ms: 60_000 },
                    command: "agent.invoke",
                    args: { prompt: "x" },
                    enabled: true,
                    run_on_startup: false,
                }),
            );
            const round = await store.get("legacy");
            strictEqual(round?.run_count, 0);
            strictEqual(round?.consecutive_failures, 0);
            // Absent caps must NOT be materialized — writing today's default
            // into the file would freeze the job to this release's number.
            strictEqual(round?.max_runs, undefined);
            strictEqual(round?.max_consecutive_failures, undefined);
        });
    });

    test("list returns jobs sorted by id (stable UI order)", async () => {
        await withTmp(async (dir) => {
            const store = new JobStore(dir);
            await store.save(sampleJob({ id: "zzz" }));
            await store.save(sampleJob({ id: "aaa" }));
            await store.save(sampleJob({ id: "mmm" }));
            const ids = (await store.list()).map((j) => j.id);
            deepStrictEqual(ids, ["aaa", "mmm", "zzz"]);
        });
    });

    test("save overwrites the existing file atomically (no leftover .tmp)", async () => {
        await withTmp(async (dir) => {
            const store = new JobStore(dir);
            await store.save(sampleJob({ name: "first" }));
            await store.save(sampleJob({ name: "second" }));
            const round = await store.get("abc-123");
            strictEqual(round?.name, "second");
            // .tmp must not survive a successful save — leaving it behind would
            // suggest a half-finished write that future saves would clobber.
            const tmpPath = join(dir, "abc-123.json.tmp");
            await rejects(stat(tmpPath), /ENOENT/);
        });
    });

    test("concurrent saves for one job serialize without temp-file collisions", async () => {
        await withTmp(async (dir) => {
            const store = new JobStore(dir);
            await Promise.all(
                Array.from({ length: 20 }, (_, index) =>
                    store.save(sampleJob({ name: `write-${index}` })),
                ),
            );
            const saved = await store.get("abc-123");
            ok(saved);
            ok(/^write-\d+$/.test(saved.name));
        });
    });

    test("create is exclusive and never overwrites an existing job", async () => {
        await withTmp(async (dir) => {
            const store = new JobStore(dir);
            await store.create(sampleJob({ name: "first" }));
            await rejects(
                () => store.create(sampleJob({ name: "second" })),
                (err: unknown) => err instanceof JobAlreadyExistsError,
            );
            strictEqual((await store.get("abc-123"))?.name, "first");
        });
    });

    test("delete is idempotent: missing files don't throw", async () => {
        await withTmp(async (dir) => {
            const store = new JobStore(dir);
            await store.delete("does-not-exist");
            await store.save(sampleJob());
            await store.delete("abc-123");
            strictEqual(await store.get("abc-123"), null);
        });
    });

    test("list ignores malformed job files but keeps valid ones", async () => {
        await withTmp(async (dir) => {
            const store = new JobStore(dir);
            await store.save(sampleJob({ id: "good" }));
            await store.ensureDir();
            await writeBad(dir, "bad.json", "{not-json");
            const jobs = await store.list();
            deepStrictEqual(
                jobs.map((j) => j.id),
                ["good"],
            );
        });
    });

    test("save persists history entries verbatim (no implicit truncation)", async () => {
        await withTmp(async (dir) => {
            const store = new JobStore(dir);
            const entries = Array.from({ length: 25 }, (_, i) => ({
                started_at: `2026-01-${(i + 1).toString().padStart(2, "0")}T00:00:00.000Z`,
                ended_at: `2026-01-${(i + 1).toString().padStart(2, "0")}T00:01:00.000Z`,
                status: "ok" as const,
            }));
            await store.save(sampleJob({ history: entries }));
            const round = await store.get("abc-123");
            // The store is dumb storage — the HISTORY_LIMIT cap is enforced by
            // the runner, not here. We test that the cap is NOT silently
            // applied at the persistence layer (otherwise the runner's
            // truncation would race with re-reads on reload).
            strictEqual(round?.history.length, 25);
        });
    });

    test("JobStore rejects traversal IDs even when no RPC layer is involved", async () => {
        await withTmp(async (dir) => {
            const store = new JobStore(dir);
            await rejects(
                () =>
                    store.save({
                        id: "../escape",
                        name: "x",
                        schedule: { kind: "interval", ms: 1000 },
                        command: "agent.invoke",
                        args: {},
                        enabled: true,
                        run_on_startup: false,
                        history: [],
                    }),
                (e: unknown) => e instanceof InvalidJobIdError,
            );
            await rejects(
                () => store.get("../escape"),
                (e: unknown) => e instanceof InvalidJobIdError,
            );
            await rejects(
                () => store.delete("../escape"),
                (e: unknown) => e instanceof InvalidJobIdError,
            );
        });
    });

    for (const replacement of [null, "recreated"] as const) {
        test(`a queued migration preserves an earlier ${replacement === null ? "deletion" : "replacement"}`, async (t) => {
            await withTmp(async (dir) => {
                const store = new JobStore(dir);
                const job = sampleJob({ command: "old command", generation: "old" });
                await writeFile(join(dir, `${job.id}.json`), JSON.stringify(job));
                const run = KeyedQueue.prototype.run;
                let change: Promise<void> | undefined;
                t.mock.method(KeyedQueue.prototype, "run", function <
                    T,
                >(this: KeyedQueue, key: string, operation: () => Promise<T>): Promise<T> {
                    if (!change) {
                        change = Promise.resolve();
                        change = (async () => {
                            await store.delete(job.id);
                            if (replacement)
                                await store.create(
                                    sampleJob({ generation: replacement, name: "new job" }),
                                );
                        })();
                    }
                    return run.call(this, key, operation) as Promise<T>;
                });
                await store.get(job.id);
                await change;
                if (replacement) {
                    const disk = JSON.parse(
                        await readFile(join(dir, `${job.id}.json`), "utf8"),
                    ) as Job;
                    strictEqual(disk.generation, replacement);
                    strictEqual(disk.name, "new job");
                    strictEqual(disk.command, "agent.invoke");
                } else {
                    await rejects(stat(join(dir, `${job.id}.json`)), /ENOENT/);
                }
            });
        });
    }

    test("migration never writes an unsafe embedded job id", async () => {
        await withTmp(async (dir) => {
            const jobsDir = join(dir, "jobs");
            const store = new JobStore(jobsDir);
            await store.ensureDir();
            await writeFile(
                join(jobsDir, "safe.json"),
                JSON.stringify(
                    sampleJob({
                        id: "../outside",
                        command: "legacy command",
                    }),
                ),
            );
            await store.get("safe");
            await rejects(stat(join(dir, "outside.json")), /ENOENT/);
        });
    });

    test("JobStore.list filters tampered entries whose basenames are not safe IDs", async () => {
        await withTmp(async (dir) => {
            const store = new JobStore(dir);
            await writeFile(join(dir, "good-id.json"), JSON.stringify({ id: "good-id" }));
            await writeFile(join(dir, "../escape.json"), JSON.stringify({ id: "../escape" }));
            await writeFile(join(dir, "not-json"), "garbage");
            const jobs = await store.list();
            strictEqual(jobs.length, 1);
            strictEqual(jobs[0].id, "good-id");
        });
    });

    test("get() normalizes a job file without history or run counters to defaults", async () => {
        await withTmp(async (dir) => {
            const raw = {
                id: "legacy",
                name: "legacy",
                schedule: { kind: "interval", ms: 60_000 },
                command: "agent.invoke",
                args: { workspace: "im://ch/p/c" },
                enabled: true,
                run_on_startup: false,
                sessionStrategy: "reuse",
                channelId: "ch",
                peerId: "p",
            };
            await writeFile(join(dir, "legacy.json"), JSON.stringify(raw));
            const store = new JobStore(dir);
            const loaded = await store.get("legacy");
            ok(loaded);
            deepStrictEqual(loaded.history, []);
            strictEqual(loaded.run_count, 0);
            strictEqual(loaded.consecutive_failures, 0);
            strictEqual(loaded.id, "legacy");
            strictEqual(loaded.sessionStrategy, "reuse");
            strictEqual(loaded.channelId, "ch");
        });
    });

    test("list() normalizes missing history identical to get()", async () => {
        await withTmp(async (dir) => {
            await writeFile(
                join(dir, "legacy.json"),
                JSON.stringify({
                    id: "legacy",
                    name: "legacy",
                    schedule: { kind: "interval", ms: 60_000 },
                    command: "agent.invoke",
                    args: { workspace: "im://ch/p/c" },
                    enabled: true,
                    run_on_startup: false,
                }),
            );
            const store = new JobStore(dir);
            const jobs = await store.list();
            strictEqual(jobs.length, 1);
            strictEqual(jobs[0].history?.length, 0);
        });
    });

    test("get() leaves agent.invoke jobs untouched", async () => {
        await withTmp(async (dir) => {
            await writeFile(
                join(dir, "fresh.json"),
                JSON.stringify({
                    id: "fresh",
                    name: "fresh",
                    schedule: { kind: "interval", ms: 60_000 },
                    command: "agent.invoke",
                    args: { workspace: "/tmp/repo", prompt: "summarize the latest commits" },
                    enabled: true,
                    run_on_startup: false,
                }),
            );
            const store = new JobStore(dir);
            const loaded = await store.get("fresh");
            ok(loaded);
            strictEqual(loaded.command, "agent.invoke");
            strictEqual(loaded.args.prompt, "summarize the latest commits");
        });
    });

    test("get() leaves empty command alone (dispatcher rejects it later)", async () => {
        await withTmp(async (dir) => {
            await writeFile(
                join(dir, "empty.json"),
                JSON.stringify({
                    id: "empty",
                    name: "empty",
                    schedule: { kind: "interval", ms: 60_000 },
                    command: "",
                    args: { workspace: "/tmp/repo" },
                    enabled: true,
                    run_on_startup: false,
                }),
            );
            const store = new JobStore(dir);
            const loaded = await store.get("empty");
            ok(loaded);
            strictEqual(loaded.command, "");
        });
    });

    async function writeBad(dir: string, name: string, contents: string): Promise<void> {
        const { writeFile } = await import("node:fs/promises");
        await writeFile(join(dir, name), contents, "utf8");
        ok(true);
    }
});
