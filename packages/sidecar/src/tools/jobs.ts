/**
 * jobs.* model tools — thin self-RPC wrappers over jobs.* RPCs. workspace + actor + call injected by harness via toolContext (schema carries only business fields so model never handles scope rules — server enforces once).
 * Six tools (list/get/create/update/delete/runNow); history intentionally has no tool (rarely needed by model, UI surfaces it; saves context). Same self-RPC pattern as memory.ts.
 */

import type { Job, SessionStrategy } from "@taco-ai/protocol";
import {
    jobIdSchema,
    jobMaxConsecutiveFailuresSchema,
    jobMaxRunsSchema,
    jobScheduleSchema,
    RPC,
    sessionStrategySchema,
} from "@taco-ai/protocol";
import type { Static } from "typebox";
import { Type } from "typebox";
import type { AgentHarnessTool } from "../runtime/pi/types.ts";
import { withJobCaller } from "../scheduler/invocationContext.ts";
import type { TacoToolContext } from "./context.ts";
import { defineSelfRpcTool } from "./defineTool.ts";

// ─── schema ──────────────────────────────────────────────────────────────────

const jobSchema = Type.Object({
    id: Type.Optional(jobIdSchema),
    name: Type.String({ minLength: 1, maxLength: 120 }),
    schedule: jobScheduleSchema,
    // The scheduler dispatcher only routes `agent.invoke` to a fresh agent
    // session — every fire spins up the agent with this command's `args.prompt`
    // as the initial user message. Any shell-style command you want to run
    // (e.g. `mmx search ...`) belongs in `args.prompt`; the agent will pick
    // the right tool from its catalog and route it through the workspace's
    // permission policy. Pinning a shell command into `command` would only
    // re-route through the agent again, so the tool whitelists `agent.invoke`
    // to set that expectation up front.
    command: Type.Literal("agent.invoke"),
    // `workspace` (the job's routing key) is filled in by the runtime from
    // toolContext — the model never specifies it. For IM sessions this is
    // the im:// URL; for local and Bot sessions it's the workspace key (local
    // path or bot://<id>). Server-side `assertJob` still requires the field on
    // the wire (desktop UI / scripts bypass the tool layer) and fills it in
    // from the actor if missing.
    args: Type.Object(
        {
            prompt: Type.String({
                minLength: 1,
                description:
                    "Required prompt the agent receives on every fire. " +
                    "Use plain language describing the task; embed any shell-style " +
                    'calls (e.g. `mmx search query --q "..."`) and the agent will ' +
                    "route them through the appropriate tool.",
            }),
        },
        {
            additionalProperties: true,
            description:
                "Free-form argument bag passed verbatim to `agent.invoke`. `workspace` is filled in by the runtime from the session target.",
        },
    ),
    enabled: Type.Boolean(),
    run_on_startup: Type.Boolean(),
    max_runs: Type.Optional(jobMaxRunsSchema),
    max_consecutive_failures: Type.Optional(jobMaxConsecutiveFailuresSchema),
    sessionStrategy: Type.Optional(sessionStrategySchema),
    pinnedSessionId: Type.Optional(Type.String()),
});

const jobsListSchema = Type.Object({});

const jobsGetSchema = Type.Object({
    id: jobIdSchema,
});

const jobsCreateSchema = Type.Object({
    job: jobSchema,
});

const jobsUpdateSchema = Type.Object({
    job: Type.Object({
        ...jobSchema.properties,
        id: jobIdSchema,
    }),
});

const jobsDeleteSchema = Type.Object({
    id: jobIdSchema,
});

const jobsRunNowSchema = Type.Object({
    id: jobIdSchema,
});

type JobsListInput = Static<typeof jobsListSchema>;
type JobsGetInput = Static<typeof jobsGetSchema>;
export type JobsCreateInput = Static<typeof jobsCreateSchema>;
type JobsUpdateInput = Static<typeof jobsUpdateSchema>;
type JobsDeleteInput = Static<typeof jobsDeleteSchema>;
type JobsRunNowInput = Static<typeof jobsRunNowSchema>;

// ─── six tools ───────────────────────────────────────────────────────────────

export function createJobsListTool(): AgentHarnessTool<TacoToolContext> {
    return defineSelfRpcTool<"jobs.list", JobsListInput>({
        name: "jobsList",
        summary:
            "List every scheduled job visible to the current session — IM jobs filtered to the current channel/peer, IDE jobs to the current workspace. Use before create/update to discover existing ids and avoid collisions.",
        mutates: false,
        schema: jobsListSchema,
        rpcMethod: RPC.jobsList,
        buildParams: () => ({}),
        render: (_input, result, ctx) => {
            if (result.jobs.length === 0) return "no jobs";
            return result.jobs
                .map((j) => {
                    const schedule = formatSchedule(j);
                    // Use the actor-aware default so the listing matches what
                    // `jobsCreate`/`jobsUpdate` will fill in for an unset
                    // sessionStrategy — the LLM should never see "new" on
                    // its own scope's default.
                    const strategy = j.sessionStrategy ?? defaultStrategyFor(ctx);
                    return `${j.id} (${j.enabled ? "enabled" : "disabled"}, ${schedule}, strategy=${strategy})`;
                })
                .join("\n");
        },
    });
}

function createJobsGetTool(): AgentHarnessTool<TacoToolContext> {
    return defineSelfRpcTool<"jobs.get", JobsGetInput>({
        name: "jobsGet",
        summary:
            "Read one scheduled job by id — returns the full record (schedule, args, and recent run history). Use when the list summary is too terse to decide the next action.",
        mutates: false,
        schema: jobsGetSchema,
        rpcMethod: RPC.jobsGet,
        buildParams: (input) => ({ id: input.id }),
        render: (_input, result, _ctx) =>
            result.job ? JSON.stringify(result.job, null, 2) : "not found",
    });
}

export function createJobsCreateTool(): AgentHarnessTool<TacoToolContext> {
    return defineSelfRpcTool<"jobs.create", JobsCreateInput>({
        name: "jobsCreate",
        summary:
            "Create a new scheduled job in this session's scope. The daemon generates the globally unique id. Channel sessions default to reuse the current conversation; non-channel sessions default to pin a dedicated session and may explicitly choose new.",
        mutates: true,
        schema: jobsCreateSchema,
        rpcMethod: RPC.jobsCreate,
        buildParams: (input, ctx) => ({
            job: {
                ...input.job,
                // Inject `args.workspace` from the runtime. The schema no longer
                // requires the model to pass it (and an IM session would not
                // know the im:// URL), but server-side `assertJob` still
                // requires it on the wire — the tool layer is the trusted
                // boundary that fills it in. Any value the model sends is
                // overwritten; we don't trust caller-supplied scope fields.
                args: {
                    ...input.job.args,
                    workspace: ctx.workspace,
                },
                sessionStrategy: resolveSessionStrategy(input.job.sessionStrategy, ctx, "create"),
            },
        }),
        render: (_input, result, _ctx) => `created ${result.job.id}`,
    });
}

export function createJobsUpdateTool(): AgentHarnessTool<TacoToolContext> {
    return defineSelfRpcTool<"jobs.update", JobsUpdateInput>({
        name: "jobsUpdate",
        summary:
            "Replace an existing scheduled job by id. The scope cannot be changed. Channel jobs only use reuse; non-channel jobs default to pin and may explicitly choose new.",
        mutates: true,
        schema: jobsUpdateSchema,
        rpcMethod: RPC.jobsUpdate,
        buildParams: (input, ctx) => ({
            job: {
                ...input.job,
                args: {
                    ...input.job.args,
                    workspace: ctx.workspace,
                },
                sessionStrategy: resolveSessionStrategy(input.job.sessionStrategy, ctx, "update"),
            },
        }),
        render: (_input, result, _ctx) => `updated ${result.job.id}`,
    });
}

function createJobsDeleteTool(): AgentHarnessTool<TacoToolContext> {
    return defineSelfRpcTool<"jobs.delete", JobsDeleteInput>({
        name: "jobsDelete",
        summary:
            "Remove a scheduled job by id. The daemon also drops its in-flight lock file, so any currently running fire finishes naturally without leaking state.",
        mutates: true,
        schema: jobsDeleteSchema,
        rpcMethod: RPC.jobsDelete,
        buildParams: (input) => ({ id: input.id }),
        render: (input, result, _ctx) => `${result.deleted ? "deleted" : "not found"} ${input.id}`,
    });
}

export function createJobsRunNowTool(): AgentHarnessTool<TacoToolContext> {
    return defineSelfRpcTool<"jobs.runNow", JobsRunNowInput>({
        name: "jobsRunNow",
        summary:
            'Force-fire a job immediately, outside its schedule. When the job targets this session, status="ok" means durably ACCEPTED: the returned workId tracks the independent execution after this turn releases the session. A self-fired max_runs:1 job may retire before that execution finishes; inspect its Work for the eventual outcome. Other targets wait for completion or a question requiring input. status="skipped" means an overlapping fire held the lock. status="failed" carries the invocation error.',
        mutates: true,
        schema: jobsRunNowSchema,
        rpcMethod: RPC.jobsRunNow,
        buildParams: (input) => ({ id: input.id }),
        // A runNow is recorded against the calling session so the Work it
        // produces can be traced back to this turn.
        invoke: (input, ctx, call) => {
            const run = () =>
                call(RPC.jobsRunNow, ctx.workspace, { id: input.id, actor: ctx.actor });
            return ctx.sessionId
                ? withJobCaller({ workspace: ctx.workspace, sessionId: ctx.sessionId }, run)
                : run();
        },
        render: (input, result, _ctx) => {
            if (result.status === "ok") {
                return result.workId
                    ? `fired ${input.id} (work ${result.workId})`
                    : `fired ${input.id}`;
            }
            if (result.status === "skipped") {
                return `not fired ${input.id}: another fire holds the lock`;
            }
            return `fire failed ${input.id}: ${result.error ?? "unknown error"}`;
        },
    });
}

/** Single barrel so workspace.ts can push all six with one call. */
export function createJobsTools(): AgentHarnessTool<TacoToolContext>[] {
    return [
        createJobsListTool(),
        createJobsGetTool(),
        createJobsCreateTool(),
        createJobsUpdateTool(),
        createJobsDeleteTool(),
        createJobsRunNowTool(),
    ];
}

// ─── helpers (internal) ──────────────────────────────────────────────────────

function formatSchedule(job: Job): string {
    if (job.schedule.kind === "cron") {
        return job.schedule.tz
            ? `cron(${job.schedule.expr} ${job.schedule.tz})`
            : `cron(${job.schedule.expr})`;
    }
    return `every ${job.schedule.ms}ms`;
}

/**
 * defaultStrategyFor — default sessionStrategy by actor: IM → reuse (continue channel conversation), IDE or undefined admin → pin (dedicated session; callers may choose new).
 * Schema keeps all three names for one vocabulary; tool fills default and rejects mismatches early (dispatcher also enforces server-side) so LLM never round-trips known-failing request.
 */
function defaultStrategyFor(ctx: TacoToolContext): SessionStrategy {
    if (!ctx.actor) return "pin";
    return ctx.actor.kind === "im" ? "reuse" : "pin";
}

function resolveSessionStrategy(
    raw: SessionStrategy | undefined,
    ctx: TacoToolContext,
    verb: "create" | "update",
): SessionStrategy {
    const { actor } = ctx;
    if (!actor) {
        return raw ?? "pin";
    }
    if (actor.kind === "im") {
        if (raw === undefined || raw === "reuse") return "reuse";
        throw new Error(`jobs.${verb}: channel jobs only support sessionStrategy="reuse"`);
    }
    if (raw === undefined || raw === "pin" || raw === "new") return raw ?? "pin";
    throw new Error(`jobs.${verb}: reuse strategy requires a channel workspace`);
}
