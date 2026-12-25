import type { Job } from "@taco-ai/protocol";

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
