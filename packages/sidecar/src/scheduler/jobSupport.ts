/**
 * Which stored jobs the scheduler still refuses to fire.
 *
 * A job file survives every migration — the store never rewrites or deletes
 * one just because it is old. That leaves jobs the current dispatcher cannot
 * route: a command from before `agent.invoke` was the only one, or an IM
 * workspace whose session strategy the IM path cannot honour. The file stays
 * so the user can edit or delete it, but the scheduler must not run it.
 */

import { IM_CWD_PREFIX } from "@taco-ai/protocol";
import { isBuiltinJob } from "./builtinJobs.ts";
import type { Job } from "./types.ts";

/**
 * Why a job cannot be fired, or undefined when it is supported.
 *
 * A built-in job is always supported — it runs through a native handler, not
 * the command dispatcher.
 */
export function unsupportedJobReason(job: Job): string | undefined {
    if (!isBuiltinJob(job) && job.command !== "agent.invoke") {
        return `unsupported command ${JSON.stringify(job.command)}`;
    }
    const workspace = typeof job.args?.workspace === "string" ? job.args.workspace : undefined;
    if (
        workspace?.startsWith(IM_CWD_PREFIX) &&
        job.sessionStrategy !== undefined &&
        job.sessionStrategy !== "reuse"
    ) {
        return `unsupported sessionStrategy ${JSON.stringify(job.sessionStrategy)} for an IM workspace`;
    }
    return undefined;
}
