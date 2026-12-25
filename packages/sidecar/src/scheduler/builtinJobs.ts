/**
 * Built-in scheduled jobs — ordinary Job JSON (same store/timer/lock/history/breaker/UI) with builtin:true and command from BUILTIN_JOB_COMMANDS run by native handler.
 * Rules: seeded at boot by daemon under fixed id; cannot be deleted only disabled; command/builtin/id fixed (schedule/enabled/own args editable); no workspace so workspace-scoped model tools never see it.
 */

import { DEFAULT_MEMORY_DREAM_ARGS } from "@taco-ai/protocol";
import type { Job } from "./types.ts";

export const MEMORY_DREAM_COMMAND = "memory.dream";
export const MEMORY_DREAM_JOB_ID = "memory-dream";

/** Commands only built-in jobs may carry. */
export const BUILTIN_JOB_COMMANDS: ReadonlySet<string> = new Set([MEMORY_DREAM_COMMAND]);

export function isBuiltinJob(job: Pick<Job, "builtin" | "command">): boolean {
    return job.builtin === true && BUILTIN_JOB_COMMANDS.has(job.command);
}

/** Initial job for the daemon to seed: on by default, nightly, catch-up on boot. */
export function defaultMemoryDreamJob(): Job {
    return {
        id: MEMORY_DREAM_JOB_ID,
        name: "Memory consolidation",
        // 04:17 local: off the hour, and when the machine is likely idle.
        schedule: { kind: "cron", expr: "17 4 * * *" },
        command: MEMORY_DREAM_COMMAND,
        args: { ...DEFAULT_MEMORY_DREAM_ARGS },
        enabled: true,
        // A laptop asleep at 04:17 still consolidates on its next boot.
        run_on_startup: true,
        builtin: true,
        run_count: 0,
        consecutive_failures: 0,
        history: [],
        generation: "",
    };
}
