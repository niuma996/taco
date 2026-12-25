import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { MAX_JOB_INTERVAL_MS } from "@taco-ai/protocol";
import {
    decomposeIntervalMs,
    editorToSchedule,
    isScheduleEditorValid,
    scheduleToEditor,
    switchScheduleEditorMode,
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
        assert.deepEqual(decomposeIntervalMs(30_000), { value: 30, unit: "second" });
        assert.deepEqual(decomposeIntervalMs(123_456), { value: 123_456, unit: "ms" });
    });

    it("rejects intervals above MAX_JOB_INTERVAL_MS to prevent 32-bit timer overflow", () => {
        const base = scheduleToEditor({ kind: "interval", ms: 24 * 86_400_000 });
        assert.equal(isScheduleEditorValid(base), true);
        assert.equal(isScheduleEditorValid({ ...base, intervalValue: "30" }), false);
        assert.equal(
            isScheduleEditorValid({
                ...base,
                intervalUnit: "ms",
                intervalValue: String(MAX_JOB_INTERVAL_MS),
            }),
            true,
        );
        assert.equal(
            isScheduleEditorValid({
                ...base,
                intervalUnit: "ms",
                intervalValue: String(MAX_JOB_INTERVAL_MS + 1),
            }),
            false,
        );
    });

    it("synchronizes preset and cron fields when switching editor modes", () => {
        const initial = scheduleToEditor({ kind: "cron", expr: "0 9 * * *" });
        const edited = { ...initial, preset: "weekly" as const, weekday: 3, hour: 14, minute: 30 };
        const asCron = switchScheduleEditorMode(edited, "cron");
        assert.equal(asCron.mode, "cron");
        assert.equal(asCron.cronExpr, "30 14 * * 3");

        const backToPreset = switchScheduleEditorMode(
            { ...asCron, cronExpr: "15 6 * * 1" },
            "preset",
        );
        assert.equal(backToPreset.mode, "preset");
        assert.equal(backToPreset.preset, "weekly");
        assert.equal(backToPreset.hour, 6);
        assert.equal(backToPreset.minute, 15);
        assert.equal(backToPreset.weekday, 1);
    });

    it("keeps an unparseable cron expression when visiting preset mode without editing", () => {
        const initial = scheduleToEditor({ kind: "cron", expr: "*/13 * * * *" });
        const preset = switchScheduleEditorMode(initial, "preset");
        assert.equal(preset.mode, "preset");
        const back = switchScheduleEditorMode(preset, "cron");
        assert.equal(back.mode, "cron");
        assert.equal(back.cronExpr, "*/13 * * * *");
        assert.deepEqual(editorToSchedule(back), { kind: "cron", expr: "*/13 * * * *" });

        const edited = { ...preset, hour: 14, minute: 30, presetTouched: true };
        const synced = switchScheduleEditorMode(edited, "cron");
        assert.equal(synced.cronExpr, "30 14 * * *");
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
