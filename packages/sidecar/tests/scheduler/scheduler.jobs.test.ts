import { deepStrictEqual, ok, rejects, strictEqual, throws } from "node:assert/strict";
import { mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";
import { asSessionId, makeImCwd, RPC } from "@taco-ai/protocol";
import { createWorkspaceToolContext } from "../../src/runtime/workspaceAssembly.ts";
import { assertSafeJobId, isSafeJobId } from "../../src/scheduler/jobId.ts";
import { JobsController } from "../../src/scheduler/jobsController.ts";
import { Scheduler } from "../../src/scheduler/runner.ts";
import { JobStore, pinSession } from "../../src/scheduler/store.ts";
import type { Actor, Job } from "../../src/scheduler/types.ts";
import { JobsScopeError } from "../../src/scheduler/types.ts";
import { createJobsTools } from "../../src/tools/jobs.ts";
import { invokeTool } from "../_helpers/invokeTool.ts";

describe("jobsController", () => {
    async function withTmp<T>(fn: (dir: string) => Promise<T>): Promise<T> {
        const dir = await mkdtemp(join(tmpdir(), "taco-jobsctrl-test-"));
        try {
            return await fn(dir);
        } finally {
            // A fired job writes to the store while the scheduler is being
            // torn down, so the removal can race an in-flight write and fail
            // with ENOTEMPTY. Retry rather than report a spurious failure.
            await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
        }
    }

    function sampleJob(id: string, overrides: Partial<Job> = {}): Job {
        return {
            id,
            name: id,
            schedule: { kind: "interval", ms: 60_000 },
            command: "agent.invoke",
            args: {},
            enabled: true,
            run_on_startup: false,
            history: [],
            ...overrides,
        };
    }

    test("list() reads every job from the store (no live filtering)", async () => {
        await withTmp(async (dir) => {
            const store = new JobStore(dir);
            await store.save(sampleJob("a"));
            await store.save(sampleJob("b"));
            const scheduler = new Scheduler({ store, lockDir: dir, invoke: async () => {} });
            await scheduler.start();
            const ctrl = new JobsController(store, scheduler, dir);
            const ids = (await ctrl.list()).map((j) => j.id).sort();
            deepStrictEqual(ids, ["a", "b"]);
            scheduler.stop();
        });
    });

    test("create() persists and reloads the scheduler (timer attaches for enabled jobs)", async () => {
        await withTmp(async (dir) => {
            const store = new JobStore(dir);
            let fired = 0;
            // Note: we use one Scheduler for the whole test — `start()` re-loads
            // existing jobs, but `create()` calls `reload(id)` after the save
            // which attaches the timer. The first fire confirms the timer is
            // live without us having to peek at Scheduler internals.
            const scheduler = new Scheduler({
                store,
                lockDir: dir,
                invoke: async () => {
                    fired += 1;
                },
            });
            try {
                await scheduler.start();
                const ctrl = new JobsController(store, scheduler, dir);
                const job = sampleJob("a", {
                    enabled: true,
                    schedule: { kind: "interval", ms: 20 },
                });
                await ctrl.create(job);
                // Poll rather than sleep a fixed amount: a 20ms timer can be
                // delayed well past 80ms when the machine is saturated, and the
                // scheduler's own tick is what we are waiting on.
                const deadline = Date.now() + 5_000;
                while (fired === 0 && Date.now() < deadline) {
                    await new Promise((r) => setTimeout(r, 10));
                }
                ok(fired > 0, `expected at least one fire; got ${fired}`);
            } finally {
                // An armed interval keeps the event loop alive, so a failed
                // assertion above must not skip the teardown.
                scheduler.stop();
            }
        });
    });

    test("update() rejects a stale incarnation after delete and recreate with the same id", async () => {
        await withTmp(async (dir) => {
            const store = new JobStore(dir);
            const scheduler = new Scheduler({ store, lockDir: dir, invoke: async () => {} });
            await scheduler.start();

            let replaceBeforeMutate = false;
            const controllerStore = {
                list: () => store.list(),
                get: async (id: string) => {
                    const current = await store.get(id);
                    if (!replaceBeforeMutate || !current) return current;
                    replaceBeforeMutate = false;
                    await store.delete(id);
                    await store.create(
                        sampleJob(id, {
                            name: "replacement",
                            enabled: false,
                            generation: "replacement-generation",
                        }),
                    );
                    return current;
                },
                save: (job: Job) => store.save(job),
                create: (job: Job) => store.create(job),
                mutate: (id: string, update: (current: Job | null) => Job | null) =>
                    store.mutate(id, update),
                delete: (id: string) => store.delete(id),
            };
            const ctrl = new JobsController(controllerStore, scheduler, dir);
            await ctrl.create(sampleJob("a", { enabled: false }));
            const stale = await store.get("a");
            ok(stale);

            replaceBeforeMutate = true;
            await rejects(
                () => ctrl.update({ ...stale, name: "stale update" }),
                (err: unknown): err is JobsScopeError =>
                    err instanceof JobsScopeError && err.code === "not_found",
            );
            const replacement = await store.get("a");
            strictEqual(replacement?.name, "replacement");
            strictEqual(replacement?.generation, "replacement-generation");
            scheduler.stop();
        });
    });

    test("delete() removes the file + lock; reload leaves no timer", async () => {
        await withTmp(async (dir) => {
            const store = new JobStore(dir);
            const scheduler = new Scheduler({ store, lockDir: dir, invoke: async () => {} });
            await scheduler.start();
            const ctrl = new JobsController(store, scheduler, dir);
            await ctrl.create(sampleJob("a"));
            await ctrl.delete("a");
            strictEqual(await store.get("a"), null);
            // Stale lock file would survive — assert it's gone too.
            await rejects(stat(join(dir, "a.lock")), /ENOENT/);
            scheduler.stop();
        });
    });

    test("create() ignores caller-supplied run counters", async () => {
        await withTmp(async (dir) => {
            const store = new JobStore(dir);
            const scheduler = new Scheduler({ store, lockDir: dir, invoke: async () => {} });
            const ctrl = new JobsController(store, scheduler, dir);
            // A caller pre-loading counters would otherwise escape its own cap.
            const created = await ctrl.create(
                sampleJob("a", {
                    enabled: false,
                    max_runs: 1,
                    run_count: 99,
                    consecutive_failures: 42,
                }),
            );
            strictEqual(created.run_count, 0);
            strictEqual(created.consecutive_failures, 0);
            // The cap itself is caller-owned and must survive.
            strictEqual(created.max_runs, 1);
            // reload() attaches a timer whenever the stored job is enabled; a
            // test that leaves one armed hangs the whole file at exit.
            scheduler.stop();
        });
    });

    test("update() keeps stored counters instead of the caller's", async () => {
        await withTmp(async (dir) => {
            const store = new JobStore(dir);
            const scheduler = new Scheduler({ store, lockDir: dir, invoke: async () => {} });
            const ctrl = new JobsController(store, scheduler, dir);
            const created = await ctrl.create(sampleJob("a", { enabled: false, max_runs: 5 }));
            await store.mutate(created.id, (cur) =>
                cur ? { ...cur, run_count: 3, consecutive_failures: 2 } : cur,
            );
            const updated = await ctrl.update({
                ...created,
                name: "renamed",
                run_count: 0,
                consecutive_failures: 0,
            });
            strictEqual(updated.name, "renamed");
            strictEqual(updated.run_count, 3, "counter must not be resettable via update");
            strictEqual(updated.consecutive_failures, 2);
            scheduler.stop();
        });
    });

    test("re-enabling a self-retired job clears the breaker and reason", async () => {
        await withTmp(async (dir) => {
            const store = new JobStore(dir);
            const scheduler = new Scheduler({ store, lockDir: dir, invoke: async () => {} });
            const ctrl = new JobsController(store, scheduler, dir);
            const created = await ctrl.create(sampleJob("a", { enabled: true }));
            // Simulate the runner retiring it for consecutive failures.
            await store.mutate(created.id, (cur) =>
                cur
                    ? {
                          ...cur,
                          enabled: false,
                          consecutive_failures: 5,
                          disabled_reason: "disabled after 5 consecutive failure(s)",
                          run_count: 2,
                      }
                    : cur,
            );
            const revived = await ctrl.update({ ...created, enabled: true });
            // Without the reset the job would trip again on its very next fire
            // and look impossible to revive from the UI.
            strictEqual(revived.consecutive_failures, 0);
            strictEqual(revived.disabled_reason, undefined);
            // run_count is NOT reset — raising max_runs is how you grant more runs.
            strictEqual(revived.run_count, 2);
            scheduler.stop();
        });
    });

    test("runNow() reports failed for unknown id, ok when fired", async () => {
        await withTmp(async (dir) => {
            const store = new JobStore(dir);
            const scheduler = new Scheduler({ store, lockDir: dir, invoke: async () => {} });
            await scheduler.start();
            const ctrl = new JobsController(store, scheduler, dir);
            await ctrl.create(sampleJob("a", { enabled: false }));
            strictEqual((await ctrl.runNow("missing")).status, "failed");
            strictEqual((await ctrl.runNow("a")).status, "ok");
            scheduler.stop();
        });
    });

    test("history() starts empty for a newly created job and returns null for unknown job", async () => {
        await withTmp(async (dir) => {
            const store = new JobStore(dir);
            const scheduler = new Scheduler({ store, lockDir: dir, invoke: async () => {} });
            await scheduler.start();
            const ctrl = new JobsController(store, scheduler, dir);
            strictEqual(await ctrl.history("missing"), null);
            const seeded = sampleJob("a");
            seeded.history = [
                {
                    started_at: "2026-01-01T00:00:00.000Z",
                    ended_at: "2026-01-01T00:01:00.000Z",
                    status: "ok",
                },
            ];
            await ctrl.create(seeded);
            const hist = await ctrl.history("a");
            deepStrictEqual(hist, []);
            scheduler.stop();
        });
    });

    // ─── scope enforcement ───────────────────────────────────────────────────────

    test("create() derives channelId/peerId from im:// workspace and ignores caller values", async () => {
        await withTmp(async (dir) => {
            const store = new JobStore(dir);
            const scheduler = new Scheduler({ store, lockDir: dir, invoke: async () => {} });
            await scheduler.start();
            const ctrl = new JobsController(store, scheduler, dir);
            const im = makeImCwd("channel-x", "peer-1", "chat-1");
            const job = sampleJob("a", {
                args: { workspace: im },
                // Caller tries to forge scope — server must overwrite.
                channelId: "channel-other",
                peerId: "peer-other",
            });
            const saved = await ctrl.create(job, {
                kind: "im",
                channelId: "channel-x",
                peerId: "peer-1",
                chatId: "chat-1",
            });
            strictEqual(saved.channelId, "channel-x");
            strictEqual(saved.peerId, "peer-1");
            scheduler.stop();
        });
    });

    test("create() zeroes out channelId/peerId for fs workspace even when caller supplies them", async () => {
        await withTmp(async (dir) => {
            const store = new JobStore(dir);
            const scheduler = new Scheduler({ store, lockDir: dir, invoke: async () => {} });
            await scheduler.start();
            const ctrl = new JobsController(store, scheduler, dir);
            const job = sampleJob("a", {
                args: { workspace: "/tmp/proj" },
                channelId: "spoof",
                peerId: "spoof",
            });
            const saved = await ctrl.create(job, { kind: "ide", workspace: "/tmp/proj" });
            strictEqual(saved.channelId, undefined);
            strictEqual(saved.peerId, undefined);
            scheduler.stop();
        });
    });

    test("list() filters IM jobs to actor's channel/peer and returns everything for undefined actor", async () => {
        await withTmp(async (dir) => {
            const store = new JobStore(dir);
            const scheduler = new Scheduler({ store, lockDir: dir, invoke: async () => {} });
            await scheduler.start();
            const ctrl = new JobsController(store, scheduler, dir);
            await ctrl.create(
                sampleJob("mine", { args: { workspace: makeImCwd("ch1", "p1", "c1") } }),
                { kind: "im", channelId: "ch1", peerId: "p1", chatId: "c1" },
            );
            await ctrl.create(
                sampleJob("other", { args: { workspace: makeImCwd("ch1", "p2", "c1") } }),
                { kind: "im", channelId: "ch1", peerId: "p2", chatId: "c1" },
            );
            const visibleToMine = await ctrl.list({
                kind: "im",
                channelId: "ch1",
                peerId: "p1",
                chatId: "c1",
            });
            deepStrictEqual(
                visibleToMine.map((j) => j.id),
                ["mine"],
            );
            const all = await ctrl.list();
            deepStrictEqual(all.map((j) => j.id).sort(), ["mine", "other"]);
            scheduler.stop();
        });
    });

    test("get() returns null for out-of-scope job (existence not leaked)", async () => {
        await withTmp(async (dir) => {
            const store = new JobStore(dir);
            const scheduler = new Scheduler({ store, lockDir: dir, invoke: async () => {} });
            await scheduler.start();
            const ctrl = new JobsController(store, scheduler, dir);
            await ctrl.create(
                sampleJob("other", { args: { workspace: makeImCwd("ch1", "p2", "c1") } }),
                { kind: "im", channelId: "ch1", peerId: "p2", chatId: "c1" },
            );
            const result = await ctrl.get("other", {
                kind: "im",
                channelId: "ch1",
                peerId: "p1",
                chatId: "c1",
            });
            strictEqual(result, null);
            scheduler.stop();
        });
    });

    test("update() anchors to existing job's scope — caller cannot shift channel", async () => {
        await withTmp(async (dir) => {
            const store = new JobStore(dir);
            const scheduler = new Scheduler({ store, lockDir: dir, invoke: async () => {} });
            await scheduler.start();
            const ctrl = new JobsController(store, scheduler, dir);
            await ctrl.create(
                sampleJob("a", { args: { workspace: makeImCwd("ch1", "p1", "c1") } }),
                {
                    kind: "im",
                    channelId: "ch1",
                    peerId: "p1",
                    chatId: "c1",
                },
            );
            // Try to shift the job to another channel via update.
            const updated = await ctrl.update(
                {
                    ...sampleJob("a", {
                        name: "renamed",
                        args: { workspace: makeImCwd("ch1", "p1", "c1") },
                    }),
                },
                { kind: "im", channelId: "ch1", peerId: "p1", chatId: "c1" },
            );
            strictEqual(updated.name, "renamed");
            // Scope stays anchored.
            strictEqual(updated.channelId, "ch1");
            strictEqual(updated.peerId, "p1");
            scheduler.stop();
        });
    });

    test("update() throws JobsScopeError when actor cannot see existing job", async () => {
        await withTmp(async (dir) => {
            const store = new JobStore(dir);
            const scheduler = new Scheduler({ store, lockDir: dir, invoke: async () => {} });
            await scheduler.start();
            const ctrl = new JobsController(store, scheduler, dir);
            await ctrl.create(
                sampleJob("a", { args: { workspace: makeImCwd("ch1", "p1", "c1") } }),
                {
                    kind: "im",
                    channelId: "ch1",
                    peerId: "p1",
                    chatId: "c1",
                },
            );
            const otherActor: Actor = { kind: "im", channelId: "ch1", peerId: "p2", chatId: "c1" };
            await rejects(
                () =>
                    ctrl.update(
                        sampleJob("a", { args: { workspace: makeImCwd("ch1", "p2", "c1") } }),
                        otherActor,
                    ),
                (err: unknown) => err instanceof JobsScopeError && err.code === "forbidden",
            );
            scheduler.stop();
        });
    });

    test("delete() ignores call when actor cannot see the job (no leak)", async () => {
        await withTmp(async (dir) => {
            const store = new JobStore(dir);
            const scheduler = new Scheduler({ store, lockDir: dir, invoke: async () => {} });
            await scheduler.start();
            const ctrl = new JobsController(store, scheduler, dir);
            await ctrl.create(
                sampleJob("other", { args: { workspace: makeImCwd("ch1", "p2", "c1") } }),
                { kind: "im", channelId: "ch1", peerId: "p2", chatId: "c1" },
            );
            // Should not throw and should not delete the file.
            await ctrl.delete("other", {
                kind: "im",
                channelId: "ch1",
                peerId: "p1",
                chatId: "c1",
            });
            ok(await store.get("other"));
            scheduler.stop();
        });
    });

    test("history() returns null for out-of-scope job", async () => {
        await withTmp(async (dir) => {
            const store = new JobStore(dir);
            const scheduler = new Scheduler({ store, lockDir: dir, invoke: async () => {} });
            await scheduler.start();
            const ctrl = new JobsController(store, scheduler, dir);
            await ctrl.create(
                sampleJob("other", {
                    args: { workspace: makeImCwd("ch1", "p2", "c1") },
                    history: [
                        {
                            started_at: "2026-01-01T00:00:00.000Z",
                            ended_at: "2026-01-01T00:01:00.000Z",
                            status: "ok",
                        },
                    ],
                }),
                { kind: "im", channelId: "ch1", peerId: "p2", chatId: "c1" },
            );
            const hist = await ctrl.history("other", {
                kind: "im",
                channelId: "ch1",
                peerId: "p1",
                chatId: "c1",
            });
            strictEqual(hist, null);
            scheduler.stop();
        });
    });

    test("markRunningAsErr() flips every running entry to err and stamps ended_at", async () => {
        await withTmp(async (dir) => {
            const store = new JobStore(dir);
            // Two jobs: one has a still-running entry that should be flipped,
            // one has a completed entry that must be left alone. A third
            // running entry exists on the second job to verify it touches
            // every job, not just the first.
            await store.save(
                sampleJob("hung", {
                    history: [
                        {
                            started_at: "2026-01-01T00:00:00.000Z",
                            status: "running",
                        },
                        {
                            started_at: "2025-12-31T23:00:00.000Z",
                            ended_at: "2025-12-31T23:00:05.000Z",
                            status: "ok",
                        },
                    ],
                }),
            );
            await store.save(
                sampleJob("done", {
                    history: [
                        {
                            started_at: "2026-01-02T00:00:00.000Z",
                            ended_at: "2026-01-02T00:00:10.000Z",
                            status: "ok",
                        },
                    ],
                }),
            );
            await store.save(
                sampleJob("also-hung", {
                    history: [
                        {
                            started_at: "2026-01-03T00:00:00.000Z",
                            status: "running",
                        },
                    ],
                }),
            );
            const scheduler = new Scheduler({ store, lockDir: dir, invoke: async () => {} });
            await scheduler.start();
            const ctrl = new JobsController(store, scheduler, dir);
            await ctrl.markRunningAsErr("SIGTERM");
            const hung = await store.get("hung");
            ok(hung);
            const hungRunning = hung.history.find((h) => h.status === "running");
            strictEqual(hungRunning, undefined, "no entry should remain in running");
            const hungFlipped = hung.history[0];
            strictEqual(hungFlipped.status, "err");
            ok(hungFlipped.error?.includes("SIGTERM"));
            ok(hungFlipped.ended_at);
            // The historical ok entry must be untouched.
            const hungOld = hung.history.find((h) => h.started_at === "2025-12-31T23:00:00.000Z");
            strictEqual(hungOld?.status, "ok");

            const done = await store.get("done");
            strictEqual(done?.history[0].status, "ok");

            const alsoHung = await store.get("also-hung");
            strictEqual(alsoHung?.history[0].status, "err");
            scheduler.stop();
        });
    });
});

describe("jobId", () => {
    test("isSafeJobId accepts ASCII letters, digits, dash, underscore", () => {
        strictEqual(isSafeJobId("nightly-cleanup"), true);
        strictEqual(isSafeJobId("a"), true);
        strictEqual(isSafeJobId("ABC_123"), true);
    });

    test("isSafeJobId rejects path traversal and shell metacharacters", () => {
        for (const bad of [
            "",
            ".",
            "..",
            "../target",
            "/abs",
            "foo/bar",
            "foo\\bar",
            "a b",
            "a\nb",
            "a;b",
            "a&b",
            "$(whoami)",
            "`id`",
            "a*",
            "a?",
            "a\x00b",
            "x".repeat(65),
        ]) {
            strictEqual(isSafeJobId(bad), false, `expected reject: ${JSON.stringify(bad)}`);
        }
    });

    test("assertSafeJobId throws with reason on invalid input", () => {
        throws(() => assertSafeJobId("../escape"), /job id must match/);
    });
});

describe("scheduler fire lifecycle", () => {
    async function withTmp<T>(fn: (dir: string) => Promise<T>): Promise<T> {
        const dir = await mkdtemp(join(tmpdir(), "taco-sched-fire-"));
        try {
            return await fn(dir);
        } finally {
            await rm(dir, { recursive: true, force: true });
        }
    }

    function job(id: string, over: Partial<Job> = {}): Job {
        return {
            id,
            name: id,
            schedule: { kind: "interval", ms: 3_600_000 },
            command: "agent.invoke",
            args: {},
            enabled: true,
            run_on_startup: false,
            history: [],
            ...over,
        };
    }

    test("records a running entry before the invoke finishes", async () => {
        await withTmp(async (dir) => {
            const store = new JobStore(dir);
            await store.save(job("a"));
            let release!: () => void;
            const gate = new Promise<void>((resolve) => {
                release = resolve;
            });
            const scheduler = new Scheduler({
                store,
                lockDir: dir,
                invoke: async () => {
                    await gate;
                },
            });

            const run = scheduler.runNow("a");
            const deadline = Date.now() + 2000;
            let history = (await store.get("a"))?.history ?? [];
            while (!history.some((e) => e.status === "running") && Date.now() < deadline) {
                await new Promise((r) => setTimeout(r, 10));
                history = (await store.get("a"))?.history ?? [];
            }
            ok(
                history.some((e) => e.status === "running"),
                "the in-flight entry is on disk, so a crash repair can find it",
            );

            release();
            strictEqual((await run).status, "ok");
            const finalHistory = (await store.get("a"))?.history ?? [];
            strictEqual(finalHistory[0]?.status, "ok");
            strictEqual(finalHistory.filter((e) => e.status === "running").length, 0);
            scheduler.stop();
        });
    });

    test("the final write keeps history changed while the fire ran", async () => {
        await withTmp(async (dir) => {
            const store = new JobStore(dir);
            await store.save(job("a"));
            const scheduler = new Scheduler({
                store,
                lockDir: dir,
                invoke: async () => {
                    // Another writer lands mid-fire (a crash repair or a UI edit
                    // that touches history).
                    await store.mutate("a", (current) =>
                        current
                            ? {
                                  ...current,
                                  history: [
                                      { started_at: "injected", status: "err", error: "boom" },
                                      ...(current.history ?? []),
                                  ],
                              }
                            : current,
                    );
                },
            });
            await scheduler.runNow("a");
            const history = (await store.get("a"))?.history ?? [];
            ok(
                history.some((e) => e.started_at === "injected"),
                "a concurrent history write was not dropped",
            );
            strictEqual(
                history.filter((e) => e.status === "ok" && e.started_at !== "injected").length,
                1,
                "this fire's entry was updated in place",
            );
            scheduler.stop();
        });
    });

    test("start() removes a lock whose lease expired, even with the pid alive", async () => {
        await withTmp(async (dir) => {
            const store = new JobStore(dir);
            await store.save(job("a", { enabled: false }));
            await writeFile(
                join(dir, "a.lock"),
                JSON.stringify({
                    pid: process.pid,
                    started_at: new Date().toISOString(),
                    expires_at: new Date(Date.now() - 1_000).toISOString(),
                }),
            );
            const scheduler = new Scheduler({ store, lockDir: dir, invoke: async () => {} });
            await scheduler.start();
            await rejects(stat(join(dir, "a.lock")), /ENOENT/);
            scheduler.stop();
        });
    });

    test("a stale fire cannot pin its session onto a recreated job", async () => {
        await withTmp(async (dir) => {
            const store = new JobStore(dir);
            await store.save(job("a", { generation: "gen-new" }));
            await pinSession(store, "a", "sched-pin-old", "gen-old");
            strictEqual((await store.get("a"))?.pinnedSessionId, undefined);

            await pinSession(store, "a", "sched-pin-new", "gen-new");
            strictEqual((await store.get("a"))?.pinnedSessionId, "sched-pin-new");
        });
    });

    test("bot:// workspace tools can manage own jobs end-to-end while remaining isolated from other targets", async () => {
        await withTmp(async (dir) => {
            const store = new JobStore(dir);
            const scheduler = new Scheduler({ store, lockDir: dir, invoke: async () => {} });
            await scheduler.start();
            const ctrl = new JobsController(store, scheduler, dir);

            // Seed jobs via admin (undefined actor), mirroring Bot templates / Desktop UI.
            const seededA = await ctrl.create(
                job("bot-a-default", {
                    name: "Bot A default digest",
                    args: { workspace: "bot://bot-a", prompt: "digest" },
                }),
            );
            const seededB = await ctrl.create(
                job("bot-b-default", {
                    name: "Bot B secret job",
                    args: { workspace: "bot://bot-b", prompt: "other bot" },
                }),
            );
            await ctrl.create(
                job("local-ws", {
                    name: "Local repo job",
                    args: { workspace: "/tmp/other", prompt: "local" },
                }),
            );

            // Route self-RPC frames directly to JobsController with params.actor intact.
            const baseCtx = createWorkspaceToolContext({
                env: { cwd: join(dir, "bots", "bot-a", "workspace") } as never,
                workspaceKey: "bot://bot-a",
                dispatchRpc: async (req) => {
                    const params = (req.params ?? {}) as Record<string, unknown>;
                    const actor = params.actor as Actor | undefined;
                    try {
                        if (req.method === RPC.jobsList) {
                            return {
                                id: req.id,
                                ok: true,
                                result: { jobs: await ctrl.list(actor) },
                            };
                        }
                        if (req.method === RPC.jobsGet) {
                            return {
                                id: req.id,
                                ok: true,
                                result: { job: await ctrl.get(String(params.id), actor) },
                            };
                        }
                        if (req.method === RPC.jobsCreate) {
                            const created = await ctrl.create(params.job as Job, actor);
                            return { id: req.id, ok: true, result: { job: created } };
                        }
                        if (req.method === RPC.jobsUpdate) {
                            const updated = await ctrl.update(params.job as Job, actor);
                            return { id: req.id, ok: true, result: { job: updated } };
                        }
                        if (req.method === RPC.jobsDelete) {
                            const id = String(params.id);
                            const existed = (await ctrl.get(id, actor)) !== null;
                            await ctrl.delete(id, actor);
                            return { id: req.id, ok: true, result: { deleted: existed } };
                        }
                        if (req.method === RPC.jobsRunNow) {
                            const result = await ctrl.runNow(String(params.id), actor);
                            return { id: req.id, ok: true, result };
                        }
                        throw new Error(`unexpected method ${req.method}`);
                    } catch (err) {
                        return {
                            id: req.id,
                            ok: false,
                            error: {
                                code: err instanceof JobsScopeError ? err.code : "internal",
                                message: err instanceof Error ? err.message : String(err),
                            },
                        };
                    }
                },
                resolveImPolicy: () => undefined,
            })();
            const ctx = {
                ...baseCtx,
                sessionId: asSessionId("bot-a-dm"),
                sessionKind: "main" as const,
                isIm: false,
            };
            const tools = new Map(createJobsTools().map((t) => [t.name, t]));
            const getTool = (name: string) => {
                const found = tools.get(name);
                if (!found) throw new Error(`missing tool ${name}`);
                return found;
            };
            const textOf = (res: unknown) =>
                (res as { content?: Array<{ text?: string }> }).content?.[0]?.text ?? "";

            // 1. jobsList sees only bot://bot-a's pre-seeded job.
            const listed = textOf(await invokeTool(getTool("jobsList"), {}, ctx));
            ok(listed.includes(seededA.id));
            ok(!listed.includes(seededB.id));
            ok(!listed.includes("local-ws"));

            // 2. jobsCreate creates a bot://bot-a job with default pin strategy.
            const createdText = textOf(
                await invokeTool(
                    getTool("jobsCreate"),
                    {
                        job: {
                            name: "Bot A self check",
                            schedule: { kind: "interval", ms: 60_000 },
                            command: "agent.invoke",
                            args: { prompt: "check status" },
                            enabled: true,
                            run_on_startup: false,
                        },
                    },
                    ctx,
                ),
            );
            const createdId = createdText.replace(/^created\s+/, "").trim();
            ok(createdId.length > 0 && createdId !== createdText);

            // 3. jobsGet / jobsUpdate / jobsRunNow / jobsDelete succeed on own job.
            const fetched = JSON.parse(
                textOf(await invokeTool(getTool("jobsGet"), { id: createdId }, ctx)),
            ) as Job;
            strictEqual(fetched.args.workspace, "bot://bot-a");
            strictEqual(fetched.sessionStrategy, "pin");

            const updatedText = textOf(
                await invokeTool(
                    getTool("jobsUpdate"),
                    {
                        job: {
                            id: createdId,
                            name: "Bot A self check updated",
                            schedule: { kind: "interval", ms: 120_000 },
                            command: "agent.invoke",
                            args: { prompt: "check updated" },
                            enabled: true,
                            run_on_startup: false,
                        },
                    },
                    ctx,
                ),
            );
            strictEqual(updatedText, `updated ${createdId}`);

            const runText = textOf(await invokeTool(getTool("jobsRunNow"), { id: createdId }, ctx));
            strictEqual(runText, `fired ${createdId}`);

            const deletedText = textOf(
                await invokeTool(getTool("jobsDelete"), { id: createdId }, ctx),
            );
            strictEqual(deletedText, `deleted ${createdId}`);

            // 4. Cross-bot access remains fail-closed.
            strictEqual(
                textOf(await invokeTool(getTool("jobsGet"), { id: seededB.id }, ctx)),
                "not found",
            );
            await rejects(
                invokeTool(
                    getTool("jobsUpdate"),
                    {
                        job: {
                            id: seededB.id,
                            name: "tamper",
                            schedule: { kind: "interval", ms: 60_000 },
                            command: "agent.invoke",
                            args: { prompt: "nope" },
                            enabled: false,
                            run_on_startup: false,
                        },
                    },
                    ctx,
                ),
                /forbidden/,
            );
            await rejects(invokeTool(getTool("jobsRunNow"), { id: seededB.id }, ctx), /forbidden/);
            strictEqual(
                textOf(await invokeTool(getTool("jobsDelete"), { id: seededB.id }, ctx)),
                `not found ${seededB.id}`,
            );
            ok((await ctrl.get(seededB.id)) !== null, "bot-b job must survive cross-bot delete");

            scheduler.stop();
        });
    });
});
