import type { JobScheduleSpec } from "@taco-ai/protocol";
import { isValidCron, parseCronInt, splitCronFields } from "./cronFormat.ts";

export const DEFAULT_CRON_EXPR = "0 9 * * *";

export type IntervalUnit = "second" | "minute" | "hour" | "day" | "ms";
type ScheduleEditorMode = "preset" | "interval" | "cron";
export type SchedulePresetKind = "hourly" | "daily" | "weekly";

export interface ScheduleEditorState {
    mode: ScheduleEditorMode;
    preset: SchedulePresetKind;
    hour: number;
    minute: number;
    weekday: number;
    intervalValue: string;
    intervalUnit: IntervalUnit;
    cronExpr: string;
    cronTz: string;
}

const UNIT_MS: Record<IntervalUnit, number> = {
    ms: 1,
    second: 1_000,
    minute: 60_000,
    hour: 3_600_000,
    day: 86_400_000,
};

function baseEditorState(expr: string, tz?: string): ScheduleEditorState {
    return {
        mode: "cron",
        preset: "daily",
        hour: 9,
        minute: 0,
        weekday: 1,
        intervalValue: "1",
        intervalUnit: "hour",
        cronExpr: expr,
        cronTz: tz ?? "",
    };
}

function presetOrCron(expr: string, tz: string | undefined): ScheduleEditorState {
    const base = baseEditorState(expr, tz);
    const parts = splitCronFields(expr);
    if (!parts) return base;
    const minute = parseCronInt(parts[0], 59);
    if (minute === null) return base;

    if (parts[1] === "*" && parts[2] === "*" && parts[3] === "*" && parts[4] === "*") {
        return { ...base, mode: "preset", preset: "hourly", minute };
    }
    const hour = parseCronInt(parts[1], 23);
    if (hour !== null && parts[2] === "*" && parts[3] === "*") {
        if (parts[4] === "*") {
            return { ...base, mode: "preset", preset: "daily", hour, minute };
        }
        if (/^[0-7]$/.test(parts[4])) {
            const rawDay = Number(parts[4]);
            return {
                ...base,
                mode: "preset",
                preset: "weekly",
                hour,
                minute,
                weekday: rawDay === 7 ? 0 : rawDay,
            };
        }
    }
    return base;
}

export function scheduleToEditor(schedule: JobScheduleSpec): ScheduleEditorState {
    if (schedule.kind === "cron") return presetOrCron(schedule.expr, schedule.tz);
    const ms = schedule.ms;
    const unitOrder: IntervalUnit[] = ["day", "hour", "minute", "second"];
    for (const unit of unitOrder) {
        if (ms > 0 && ms % UNIT_MS[unit] === 0) {
            return {
                ...baseEditorState(DEFAULT_CRON_EXPR),
                mode: "interval",
                intervalValue: String(ms / UNIT_MS[unit]),
                intervalUnit: unit,
            };
        }
    }
    return {
        ...baseEditorState(DEFAULT_CRON_EXPR),
        mode: "interval",
        intervalValue: String(ms),
        intervalUnit: "ms",
    };
}

export function editorToSchedule(draft: ScheduleEditorState): JobScheduleSpec | null {
    if (draft.mode === "interval") {
        const raw = draft.intervalValue.trim();
        if (!/^\d+$/.test(raw)) return null;
        const value = Number(raw);
        const ms = value * UNIT_MS[draft.intervalUnit];
        if (!Number.isSafeInteger(value) || value < 1 || !Number.isSafeInteger(ms) || ms < 1) {
            return null;
        }
        return { kind: "interval", ms };
    }
    const tz = draft.cronTz.trim();
    if (draft.mode === "cron") {
        const expr = draft.cronExpr.trim();
        if (!isValidCron(expr, tz || undefined)) return null;
        return { kind: "cron", expr, ...(tz ? { tz } : {}) };
    }
    const { hour, minute, weekday } = draft;
    if (!Number.isInteger(minute) || minute < 0 || minute > 59) return null;
    if (!Number.isInteger(hour) || hour < 0 || hour > 23) return null;
    let expr: string;
    if (draft.preset === "hourly") {
        expr = `${minute} * * * *`;
    } else if (draft.preset === "daily") {
        expr = `${minute} ${hour} * * *`;
    } else {
        if (!Number.isInteger(weekday) || weekday < 0 || weekday > 6) return null;
        expr = `${minute} ${hour} * * ${weekday}`;
    }
    return { kind: "cron", expr, ...(tz ? { tz } : {}) };
}

export function isScheduleEditorValid(draft: ScheduleEditorState): boolean {
    return editorToSchedule(draft) !== null;
}
