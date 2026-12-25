import type { JobScheduleSpec } from "@taco-ai/protocol";
import { describeCron } from "./cronFormat.ts";
import { decomposeIntervalMs, type IntervalUnit } from "./scheduleSpecDraft.ts";

/** Format a job schedule specification (cron expression + optional tz, or interval in minutes). */
export function formatJobSchedule(
    schedule: JobScheduleSpec,
    formatEvery: (mins: number) => string,
): string {
    if (schedule.kind === "cron") {
        return schedule.tz ? `${schedule.expr} (${schedule.tz})` : schedule.expr;
    }
    const mins = Math.max(1, Math.round(schedule.ms / 60_000));
    return formatEvery(mins);
}

/** Human-readable schedule label paired with its raw representation for titles/details. */
export function formatScheduleDisplay(
    schedule: JobScheduleSpec,
    lng: string,
    formatInterval: (value: number, unit: IntervalUnit) => string,
): { label: string; raw: string } {
    if (schedule.kind === "cron") {
        const raw = schedule.tz ? `${schedule.expr} (${schedule.tz})` : schedule.expr;
        const human = describeCron(schedule.expr, lng, schedule.tz);
        const label = human ? (schedule.tz ? `${human} (${schedule.tz})` : human) : raw;
        return { label, raw };
    }
    const { value, unit } = decomposeIntervalMs(schedule.ms);
    const label = formatInterval(value, unit);
    return { label, raw: label };
}
