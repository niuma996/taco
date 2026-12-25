import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { Job } from "@taco-ai/protocol";
import { autoDisabled, isAgentJobForTarget } from "../../src/lib/scheduleModel.ts";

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
