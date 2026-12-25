import { type JobHistoryEntry, WORK_REASON_MERGED, type WorkSummary } from "@taco-ai/protocol";

/** What a history row shows after joining the scheduler entry with its tracked Work. */
export type RunState =
    | "waiting"
    | "running"
    | "completed"
    | "merged"
    | "failed"
    | "interrupted"
    | "cancelled"
    /** The fire stopped waiting, but its turn is still going. */
    | "timedOutRunning";

/**
 * The Work is the better witness when there is one: a fire that timed out
 * still has a turn that may complete, and an accepted fire may have failed.
 */
export function runState(entry: JobHistoryEntry, work: WorkSummary | undefined): RunState {
    if (work) {
        if (work.status === "running") {
            return entry.status === "err" ? "timedOutRunning" : "running";
        }
        if (work.status === "completed") {
            return work.reason === WORK_REASON_MERGED ? "merged" : "completed";
        }
        return work.status;
    }
    if (entry.status === "running") return "running";
    return entry.status === "ok" ? "completed" : "failed";
}

export function formatDreamFailureReason(
    reason: string | undefined,
    t: (key: string) => string,
): string {
    if (!reason) return t("schedules.history.unknownFailure");
    if (reason.includes("fire timeout"))
        return `${t("schedules.history.failure.fireTimeout")}: ${reason}`;
    if (reason.includes("model call timed out"))
        return `${t("schedules.history.failure.modelTimeout")}: ${reason}`;
    if (reason.includes("rejected plan") && reason.includes("does not exist"))
        return `${t("schedules.history.failure.invalidReference")}: ${reason}`;
    if (reason.includes("no parseable plan"))
        return `${t("schedules.history.failure.invalidOutput")}: ${reason}`;
    return reason;
}
