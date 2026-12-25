import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { Job } from "@taco-ai/protocol";
import {
    isValidBreakerInput,
    isValidMaxRunsInput,
    jobWorkspace,
    scheduleDefaults,
    scheduleSubmit,
} from "../../src/components/settings/scheduleFormValues.ts";
import { scheduleToEditor } from "../../src/lib/scheduleSpecDraft.ts";

function job(over: Partial<Job> = {}): Job {
    return {
        id: "job-1",
        name: "Daily check",
        schedule: { kind: "cron", expr: "0 9 * * *" },
        command: "agent.invoke",
        args: { workspace: "/repo/a", prompt: "Old prompt", extraFlag: true },
        enabled: true,
        run_on_startup: false,
        max_consecutive_failures: 7,
        ...over,
    };
}

describe("structured scheduleSubmit", () => {
    it("shares numeric input validators and workspace fallback rules", () => {
        assert.equal(isValidMaxRunsInput(""), true);
        assert.equal(isValidMaxRunsInput("10"), true);
        assert.equal(isValidMaxRunsInput("0"), false);
        assert.equal(isValidBreakerInput("0"), true);
        assert.equal(isValidBreakerInput("-1"), false);
        assert.equal(jobWorkspace(job(), "/fallback"), "/repo/a");
        assert.equal(jobWorkspace(undefined, "/fallback"), "/fallback");
        assert.equal(jobWorkspace(undefined), "");
    });
    it("builds a clean agent.invoke payload from structured fields without leaking unknown args", () => {
        const base = scheduleDefaults(undefined);
        const payload = scheduleSubmit(
            {
                ...base,
                name: "  Morning report ",
                prompt: "  Summarize overnight commits ",
                scheduleSpec: scheduleToEditor({ kind: "interval", ms: 1_800_000 }),
            },
            "agent",
            undefined,
            "/repo/a",
        );
        assert.deepEqual(payload, {
            name: "Morning report",
            schedule: { kind: "interval", ms: 1_800_000 },
            command: "agent.invoke",
            args: { workspace: "/repo/a", prompt: "Summarize overnight commits" },
            enabled: true,
            run_on_startup: false,
            sessionStrategy: "pin",
        });
    });

    it("forces reuse on IM targets and pin on non-IM targets when a stale reuse leaks in", () => {
        const imJob = job({ args: { workspace: "im://slack/U1/C1", prompt: "hi" } });
        const imPayload = scheduleSubmit(
            { ...scheduleDefaults(imJob), sessionStrategy: "pin" },
            "agent",
            imJob,
        );
        assert.equal(imPayload.sessionStrategy, "reuse");

        const localPayload = scheduleSubmit(
            { ...scheduleDefaults(job()), sessionStrategy: "reuse" },
            "agent",
            job(),
        );
        assert.equal(localPayload.sessionStrategy, "pin");
    });

    it("preserves existing non-form args keys and reads max_runs / breaker inputs", () => {
        const existing = job();
        const draft = {
            ...scheduleDefaults(existing),
            prompt: "New prompt",
            maxRunsInput: "5",
            maxConsecutiveFailuresInput: "0",
        };
        const payload = scheduleSubmit(draft, "agent", existing);
        assert.deepEqual(payload.args, {
            workspace: "/repo/a",
            prompt: "New prompt",
            extraFlag: true,
        });
        assert.equal(payload.max_runs, 5);
        assert.equal(payload.max_consecutive_failures, 0);

        const unlimited = scheduleSubmit(
            { ...draft, maxRunsInput: "", maxConsecutiveFailuresInput: "" },
            "agent",
            existing,
        );
        assert.equal("max_runs" in unlimited, false);
        assert.equal("max_consecutive_failures" in unlimited, false);
    });

    it("keeps built-in dream identity, startup flag and merged DreamOptions args", () => {
        const existing = job({
            id: "memory-dream",
            name: "Memory consolidation",
            command: "memory.dream",
            builtin: true,
            run_on_startup: true,
            args: { minHours: 24, staleDays: 90, customNote: "keep-me" },
        });
        const draft = scheduleDefaults(existing);
        draft.dream = { ...draft.dream, minHours: "36" };
        const payload = scheduleSubmit(draft, "builtinDream", existing);
        assert.equal(payload.name, "Memory consolidation");
        assert.equal(payload.command, "memory.dream");
        assert.equal(payload.run_on_startup, true);
        assert.equal(payload.args.minHours, 36);
        assert.equal(payload.args.customNote, "keep-me");
        assert.equal(payload.args.staleDays, 90);
    });
});
