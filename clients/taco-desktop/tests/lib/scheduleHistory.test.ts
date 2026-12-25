import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { type JobHistoryEntry, WORK_REASON_MERGED, type WorkSummary } from "@taco-ai/protocol";
import { formatDreamFailureReason, runState } from "../../src/lib/scheduleHistory.ts";

function entry(status: JobHistoryEntry["status"]): JobHistoryEntry {
    return { started_at: "2026-12-24T00:00:00.000Z", status };
}

function work(status: WorkSummary["status"], reason?: string): WorkSummary {
    return { status, reason } as WorkSummary;
}

describe("runState", () => {
    it("prefers the tracked Work outcome when a Work record exists", () => {
        assert.equal(runState(entry("ok"), work("running")), "running");
        assert.equal(runState(entry("err"), work("running")), "timedOutRunning");
        assert.equal(runState(entry("err"), work("completed")), "completed");
        assert.equal(runState(entry("ok"), work("completed", WORK_REASON_MERGED)), "merged");
        assert.equal(runState(entry("ok"), work("waiting")), "waiting");
        assert.equal(runState(entry("ok"), work("failed")), "failed");
        assert.equal(runState(entry("ok"), work("interrupted")), "interrupted");
        assert.equal(runState(entry("ok"), work("cancelled")), "cancelled");
    });

    it("falls back to the scheduler history entry when no Work exists", () => {
        assert.equal(runState(entry("running"), undefined), "running");
        assert.equal(runState(entry("ok"), undefined), "completed");
        assert.equal(runState(entry("err"), undefined), "failed");
    });
});

describe("formatDreamFailureReason", () => {
    const t = (key: string) => key;

    it("returns the localized unknown failure label when reason is empty", () => {
        assert.equal(formatDreamFailureReason(undefined, t), "schedules.history.unknownFailure");
        assert.equal(formatDreamFailureReason("", t), "schedules.history.unknownFailure");
    });

    it("labels known dream failure categories while keeping raw detail", () => {
        assert.equal(
            formatDreamFailureReason("fire timeout after 5m", t),
            "schedules.history.failure.fireTimeout: fire timeout after 5m",
        );
        assert.equal(
            formatDreamFailureReason("model call timed out", t),
            "schedules.history.failure.modelTimeout: model call timed out",
        );
        assert.equal(
            formatDreamFailureReason("rejected plan: topic does not exist", t),
            "schedules.history.failure.invalidReference: rejected plan: topic does not exist",
        );
        assert.equal(
            formatDreamFailureReason("no parseable plan", t),
            "schedules.history.failure.invalidOutput: no parseable plan",
        );
    });

    it("leaves unrecognized reasons unchanged", () => {
        assert.equal(
            formatDreamFailureReason("rejected plan: invalid merge", t),
            "rejected plan: invalid merge",
        );
        assert.equal(
            formatDreamFailureReason("skipped: memory disabled", t),
            "skipped: memory disabled",
        );
    });
});
