import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { Job } from "@taco-ai/protocol";
import {
    autoDisabled,
    isAgentJobForTarget,
    isJobForTarget,
    jobDimension,
    matchesScheduleQuery,
    matchesScheduleStatus,
    sessionStrategyKey,
} from "../../src/lib/scheduleModel.ts";

function job(over: Partial<Job> = {}): Job {
    return {
        id: "job-1",
        name: "Job 1",
        schedule: { kind: "cron", expr: "0 9 * * *" },
        command: "agent.invoke",
        args: { workspace: "/repo/a", prompt: "check" },
        enabled: true,
        run_on_startup: false,
        ...over,
    };
}

describe("autoDisabled", () => {
    it("returns null when the daemon did not record an auto-disable reason", () => {
        assert.equal(autoDisabled(job({ disabled_reason: undefined })), null);
        assert.equal(autoDisabled(job({ disabled_reason: "" })), null);
    });

    it("prefers the maxRuns explanation when run_count reached max_runs", () => {
        assert.deepEqual(
            autoDisabled(
                job({
                    disabled_reason: "completed 3 of 3 scheduled run(s)",
                    run_count: 3,
                    max_runs: 3,
                    consecutive_failures: 5,
                }),
            ),
            { kind: "maxRuns", count: 3, max: 3 },
        );
    });

    it("reports consecutive failures before falling back to the raw reason", () => {
        assert.deepEqual(
            autoDisabled(
                job({
                    disabled_reason: "disabled after 5 consecutive failure(s)",
                    run_count: 2,
                    max_runs: 10,
                    consecutive_failures: 5,
                }),
            ),
            { kind: "failures", count: 5 },
        );
        assert.deepEqual(
            autoDisabled(job({ disabled_reason: "manual circuit stop", consecutive_failures: 2 })),
            { kind: "failures", count: 2 },
        );
    });

    it("falls back to the raw reason when counters do not explain the disable", () => {
        assert.deepEqual(
            autoDisabled(job({ disabled_reason: "unsupported command", run_count: 1 })),
            { kind: "raw", reason: "unsupported command" },
        );
        assert.deepEqual(autoDisabled(job({ disabled_reason: "cap reached", max_runs: 5 })), {
            kind: "raw",
            reason: "cap reached",
        });
    });
});

describe("isAgentJobForTarget", () => {
    it("matches only agent.invoke jobs bound to the exact workspace key", () => {
        assert.equal(isAgentJobForTarget(job(), "/repo/a"), true);
        assert.equal(isAgentJobForTarget(job(), "/repo/b"), false);
        assert.equal(
            isAgentJobForTarget(job({ args: { workspace: "bot://eng" } }), "bot://eng"),
            true,
        );
    });

    it("excludes built-ins and non-agent commands even if a workspace argument is present", () => {
        assert.equal(
            isAgentJobForTarget(
                job({ command: "memory.dream", builtin: true, args: { workspace: "/repo/a" } }),
                "/repo/a",
            ),
            false,
        );
        assert.equal(isAgentJobForTarget(job({ command: "shell.exec" }), "/repo/a"), false);
    });

    it("does not treat missing workspace or prefix overlaps as matches", () => {
        assert.equal(isAgentJobForTarget(job({ args: {} }), "/repo/a"), false);
        assert.equal(isAgentJobForTarget(job(), "/repo"), false);
        assert.equal(isAgentJobForTarget(job(), "/repo/a/"), false);
    });
});

describe("schedule projection", () => {
    it("classifies builtin, workspace, IM and bot jobs by their actual routing identity", () => {
        assert.equal(
            jobDimension(job({ builtin: true, command: "memory.dream", args: {} })),
            "builtin",
        );
        assert.equal(jobDimension(job()), "workspace");
        assert.equal(jobDimension(job({ args: { workspace: "im://slack/U1/C1" } })), "im");
        assert.equal(jobDimension(job({ args: { workspace: "bot://eng" } })), "bot");
        assert.equal(jobDimension(job({ command: "legacy.command", args: {} })), "workspace");
    });

    it("matches non-builtin target jobs exactly, including legacy commands", () => {
        assert.equal(isJobForTarget(job({ command: "legacy.command" }), "/repo/a"), true);
        assert.equal(isJobForTarget(job({ builtin: true }), "/repo/a"), false);
        assert.equal(isJobForTarget(job({ args: {} }), "/repo/a"), false);
        assert.equal(isJobForTarget(job(), "/repo"), false);
    });

    it("filters enabled, disabled and auto-disabled states", () => {
        assert.equal(matchesScheduleStatus(job(), "all"), true);
        assert.equal(matchesScheduleStatus(job(), "enabled"), true);
        assert.equal(matchesScheduleStatus(job({ enabled: false }), "disabled"), true);
        assert.equal(
            matchesScheduleStatus(
                job({ enabled: false, disabled_reason: "disabled after 5 consecutive failure(s)" }),
                "alert",
            ),
            true,
        );
        assert.equal(matchesScheduleStatus(job({ enabled: false }), "alert"), false);
        assert.equal(matchesScheduleStatus(job(), "disabled"), false);
    });

    it("searches names, prompt, target, command and cron expression case-insensitively", () => {
        const candidate = job({
            name: "Daily Research",
            args: { workspace: "bot://eng", prompt: "Compile Digest" },
        });
        for (const query of ["research", "digest", "BOT://ENG", "agent.invoke", "0 9 * * *"]) {
            assert.equal(matchesScheduleQuery(candidate, query), true, query);
        }
        assert.equal(matchesScheduleQuery(candidate, "weekly"), false);
        assert.equal(matchesScheduleQuery(candidate, "  daily  "), true);
        assert.equal(matchesScheduleQuery(candidate, ""), true);
    });
});

describe("sessionStrategyKey", () => {
    it("maps pin, new and reuse to shared localized label keys", () => {
        assert.equal(sessionStrategyKey("pin"), "schedules.strategyPin");
        assert.equal(sessionStrategyKey("new"), "schedules.strategyNew");
        assert.equal(sessionStrategyKey("reuse"), "schedules.strategyReuse");
    });
});
