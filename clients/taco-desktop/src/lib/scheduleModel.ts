import type { Job, SessionStrategy } from "@taco-ai/protocol";
import { modeForCwd, type WorkspaceMode } from "./conversationMode";

type AutoDisabled =
    | { kind: "maxRuns"; count: number; max: number }
    | { kind: "failures"; count: number }
    | { kind: "raw"; reason: string };

/** Prefer the job's counters over the daemon's free-form disabled_reason so callers can localize it. */
export function autoDisabled(job: Job): AutoDisabled | null {
    if (!job.disabled_reason) return null;
    const runCount = job.run_count ?? 0;
    const maxRuns = job.max_runs;
    if (maxRuns !== undefined && runCount >= maxRuns) {
        return { kind: "maxRuns", count: runCount, max: maxRuns };
    }
    const failures = job.consecutive_failures ?? 0;
    if (failures > 0) return { kind: "failures", count: failures };
    return { kind: "raw", reason: job.disabled_reason };
}

/** Agent jobs bind to one exact routing key (path, im:// or bot://); no directory inheritance. */
export function isAgentJobForTarget(job: Job, targetCwd: string): boolean {
    return job.command === "agent.invoke" && job.args.workspace === targetCwd;
}

export type ScheduleDimension = WorkspaceMode | "builtin";
export type ScheduleStatusFilter = "all" | "enabled" | "disabled" | "alert";

export function jobDimension(job: Job): ScheduleDimension {
    if (job.builtin === true) return "builtin";
    return modeForCwd(typeof job.args.workspace === "string" ? job.args.workspace : "");
}

/** Target views retain legacy commands for inspection and removal; only built-ins live outside targets. */
export function isJobForTarget(job: Job, targetCwd: string): boolean {
    return job.builtin !== true && job.args.workspace === targetCwd;
}

export function matchesScheduleStatus(job: Job, status: ScheduleStatusFilter): boolean {
    if (status === "all") return true;
    if (status === "enabled") return job.enabled;
    if (status === "disabled") return !job.enabled;
    return autoDisabled(job) !== null;
}

export function matchesScheduleQuery(job: Job, query: string): boolean {
    const normalized = query.trim().toLowerCase();
    if (!normalized) return true;
    const schedule =
        job.schedule.kind === "cron"
            ? job.schedule.expr
            : `${job.schedule.kind} ${job.schedule.ms}`;
    return [job.name, job.command, job.args.workspace, job.args.prompt, schedule].some(
        (value) => typeof value === "string" && value.toLowerCase().includes(normalized),
    );
}

/** Shared localized label key for sessionStrategy across detail and form. */
export function sessionStrategyKey(
    strategy: SessionStrategy,
): "schedules.strategyPin" | "schedules.strategyNew" | "schedules.strategyReuse" {
    if (strategy === "new") return "schedules.strategyNew";
    if (strategy === "reuse") return "schedules.strategyReuse";
    return "schedules.strategyPin";
}
