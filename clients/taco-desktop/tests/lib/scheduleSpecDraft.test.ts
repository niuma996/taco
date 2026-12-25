import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
    editorToSchedule,
    isScheduleEditorValid,
    scheduleToEditor,
} from "../../src/lib/scheduleSpecDraft.ts";

describe("scheduleSpecDraft round-trip", () => {
    it("round-trips known daily and weekly cron presets with timezone", () => {
        for (const spec of [
            { kind: "cron" as const, expr: "17 4 * * *" },
            { kind: "cron" as const, expr: "0 9 * * 1", tz: "Asia/Shanghai" },
            { kind: "cron" as const, expr: "30 * * * *" },
        ]) {
            const draft = scheduleToEditor(spec);
            assert.equal(draft.mode, "preset");
            assert.deepEqual(editorToSchedule(draft), spec);
        }
    });

    it("keeps complex or non-preset cron expressions in custom cron mode", () => {
        for (const expr of ["*/13 * * * *", "0 9 1,15 * *", "15 2 * * 1-5"]) {
            const draft = scheduleToEditor({ kind: "cron", expr });
            assert.equal(draft.mode, "cron");
            assert.equal(draft.cronExpr, expr);
            assert.deepEqual(editorToSchedule(draft), { kind: "cron", expr });
        }
    });

    it("picks an exact interval unit and preserves sub-second intervals losslessly", () => {
        for (const ms of [900, 5_000, 90_000, 7_200_000, 2 * 86_400_000, 123_456]) {
            const draft = scheduleToEditor({ kind: "interval", ms });
            assert.equal(draft.mode, "interval");
            const roundTrip = editorToSchedule(draft);
            assert.deepEqual(roundTrip, { kind: "interval", ms });
        }
    });

    it("rejects non-positive intervals and invalid cron input", () => {
        const base = scheduleToEditor({ kind: "interval", ms: 60_000 });
        assert.equal(isScheduleEditorValid({ ...base, intervalValue: "0" }), false);
        assert.equal(isScheduleEditorValid({ ...base, intervalValue: "1.5" }), false);
        assert.equal(isScheduleEditorValid({ ...base, intervalValue: "-5" }), false);
        assert.equal(editorToSchedule({ ...base, intervalValue: "abc" }), null);

        const cron = scheduleToEditor({ kind: "cron", expr: "0 9 * * *" });
        assert.equal(isScheduleEditorValid({ ...cron, mode: "cron", cronExpr: "bad cron" }), false);
        assert.equal(isScheduleEditorValid({ ...cron, mode: "cron", cronExpr: "  " }), false);
    });
});
