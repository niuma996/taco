import { strict as assert } from "node:assert";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, test } from "node:test";
import { scheduleNext } from "../../src/scheduler/cronerAdapter.ts";
import { JobsController } from "../../src/scheduler/jobsController.ts";
import { Scheduler } from "../../src/scheduler/runner.ts";
import { JobStore } from "../../src/scheduler/store.ts";
import type { Job } from "../../src/scheduler/types.ts";

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
    for (const fn of cleanups.splice(0)) await fn();
});

async function tmp(): Promise<string> {
    const dir = await mkdtemp(join(tmpdir(), "taco-next-run-"));
    cleanups.push(() => rm(dir, { recursive: true, force: true }));
    return dir;
}

function makeJob(over: Partial<Job> = {}): Job {
    return {
        id: "job-a",
        name: "Job A",
        schedule: { kind: "cron", expr: "17 4 * * *" },
        command: "agent.invoke",
        args: { workspace: "/repo", prompt: "hi" },
        enabled: true,
        run_on_startup: false,
        run_count: 0,
        consecutive_failures: 0,
        history: [],
        generation: "gen-1",
        ...over,
    };
}

describe("next_run_at projection", () => {
    test("interval handle nextRun stays stable across repeated reads instead of drifting forward", async () => {
        const handle = scheduleNext({ kind: "interval", ms: 60_000 }, () => {});
        cleanups.push(() => handle.stop());
        const first = handle.nextRun()?.getTime();
        await new Promise((resolve) => setTimeout(resolve, 25));
        const second = handle.nextRun()?.getTime();
        assert.ok(first && first > Date.now());
        assert.equal(second, first);
    });

    test("Scheduler.nextRunAt reflects attached timers and returns undefined when detached", async () => {
        const dir = await tmp();
        const store = new JobStore(dir);
        await store.create(makeJob());
        const scheduler = new Scheduler({
            store,
            lockDir: dir,
            invoke: async () => ({}),
        });
        cleanups.push(() => scheduler.stop());
        await scheduler.reload("job-a");
        const iso = scheduler.nextRunAt("job-a");
        assert.ok(iso && Date.parse(iso) > Date.now(), `expected future ISO, got ${iso}`);
        await scheduler.reload("missing");
        assert.equal(scheduler.nextRunAt("missing"), undefined);

        await store.mutate("job-a", (current) => (current ? { ...current, enabled: false } : null));
        await scheduler.reload("job-a");
        assert.equal(scheduler.nextRunAt("job-a"), undefined);
    });

    test("JobsController enriches list/get only and never persists next_run_at to disk", async () => {
        const dir = await tmp();
        const store = new JobStore(dir);
        const stored = makeJob();
        await store.create(stored);
        const scheduler = {
            reload: async () => {},
            nextRunAt: (id: string) => (id === "job-a" ? "2026-12-26T04:17:00.000Z" : undefined),
        } as unknown as Scheduler;
        const controller = new JobsController(store, scheduler, dir);

        const listed = await controller.list();
        assert.equal(listed[0]?.next_run_at, "2026-12-26T04:17:00.000Z");
        const fetched = await controller.get("job-a");
        assert.equal(fetched?.next_run_at, "2026-12-26T04:17:00.000Z");

        const firstJob = listed[0];
        assert.ok(firstJob);
        const updated = await controller.update({ ...firstJob, name: "Renamed" });
        assert.equal(updated.next_run_at, undefined);
        assert.equal((await controller.list())[0]?.next_run_at, "2026-12-26T04:17:00.000Z");

        const raw = JSON.parse(await readFile(join(dir, "job-a.json"), "utf8")) as Record<
            string,
            unknown
        >;
        assert.equal(
            raw.next_run_at,
            undefined,
            "derived next_run_at must never land in the job file",
        );
    });
});
