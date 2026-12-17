import type { JobScheduleSpec } from "@taco-ai/protocol";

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
