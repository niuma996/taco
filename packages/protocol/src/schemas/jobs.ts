/**
 * jobs.* TypeBox param schemas — validators for rpcContract/jobs.ts AND source of request types in protocol/jobs.ts (each field declared once).
 * Individual field schemas exported for reuse by sidecar LLM tools; model guidance lives in schema `description` (no second drifting copy in tool layer).
 */

import { Type } from "typebox";

/** Existing job ids used by updates and id-targeting methods; create ignores caller ids. */
export const jobIdSchema = Type.String({
    minLength: 1,
    maxLength: 128,
    pattern: "^[a-zA-Z0-9_-]+$",
});

/**
 * Per-call caller identity, attached to `jobs.*` params so the server can
 * enforce IM-scope (one channel/peer) vs IDE-scope (one non-IM workspace key).
 *
 * The `ide` branch carries the workspace routing key (a local filesystem path
 * or `bot://<id>`), not an opaque workspace id, so it stays an unbranded string.
 */
export const actorSchema = Type.Union([
    Type.Object({
        kind: Type.Literal("im"),
        channelId: Type.String({ minLength: 1 }),
        peerId: Type.String({ minLength: 1 }),
        chatId: Type.String({ minLength: 1 }),
    }),
    Type.Object({
        kind: Type.Literal("ide"),
        workspace: Type.String({ minLength: 1 }),
    }),
]);

/** Maximum interval accepted by Node's signed 32-bit timers (~24.85 days). */
export const MAX_JOB_INTERVAL_MS = 2_147_483_647;

/** A job's schedule — either a cron expression or a fixed interval. */
export const jobScheduleSchema = Type.Union([
    Type.Object({
        kind: Type.Literal("cron"),
        expr: Type.String({ minLength: 1 }),
        tz: Type.Optional(Type.String()),
    }),
    Type.Object({
        kind: Type.Literal("interval"),
        ms: Type.Integer({ minimum: 1, maximum: MAX_JOB_INTERVAL_MS }),
    }),
]);

/**
 * How the scheduler picks a session when an `agent.invoke` job fires.
 *
 * IM defaults to `reuse` and only permits `reuse`. Filesystem workspaces
 * default to `pin` and may explicitly select `new`.
 */
export const sessionStrategySchema = Type.Union([
    Type.Literal("new"),
    Type.Literal("reuse"),
    Type.Literal("pin"),
]);

/**
 * Cap on successful runs — the job disables itself once the cap is reached;
 * the record and its history are kept, so the outcome stays readable.
 */
export const jobMaxRunsSchema = Type.Integer({
    minimum: 1,
    description:
        "Cap on SUCCESSFUL runs, after which the job disables itself " +
        "(the record and its history are kept, so you can still read the " +
        "result). Omit for an unlimited recurring job. Use " +
        "`max_runs: 1` for a one-shot task — that is the correct way to " +
        'ask for "run this once, now": create it, call jobsRunNow (the jobs.runNow RPC), and it ' +
        "retires itself. Do NOT fake a one-shot with a long interval you " +
        "intend to delete later; a forgotten delete keeps firing forever. " +
        "Failed fires do not count toward this cap, so a run that errors " +
        "is retried on schedule.",
});

/**
 * Default budget when `max_consecutive_failures` is omitted. A timeout also
 * records a failure, so the budget tolerates a few slow model turns.
 */
export const DEFAULT_MAX_CONSECUTIVE_FAILURES = 5;

/** Circuit breaker — any successful fire resets the consecutive-failure count. */
export const jobMaxConsecutiveFailuresSchema = Type.Integer({
    minimum: 0,
    description:
        "Circuit breaker: disable the job after this many CONSECUTIVE " +
        "failed fires (any success resets the count). Omit to use the " +
        `default of ${DEFAULT_MAX_CONSECUTIVE_FAILURES}; set 0 to disable the breaker. Guards against a job ` +
        "whose command is permanently broken retrying on schedule forever.",
});

/** One past run of a job. */
export const jobHistoryEntrySchema = Type.Object({
    started_at: Type.String(),
    ended_at: Type.Optional(Type.String()),
    status: Type.Union([Type.Literal("running"), Type.Literal("ok"), Type.Literal("err")]),
    error: Type.Optional(Type.String()),
    /** One-line outcome a built-in handler reports (e.g. "merged 12→4"). */
    summary: Type.Optional(Type.String()),
    /**
     * The Work tracking this fire's turn, for `agent.invoke` jobs. `status`
     * says whether the fire was accepted in time; the Work says how the turn
     * ended, which may be later than a timed-out fire.
     */
    workId: Type.Optional(Type.String()),
});

/**
 * The job body shared by create and update.
 *
 * `id` is deliberately absent: create lets the daemon mint it, so the two
 * methods declare different bodies (see `jobCreateBody` / `jobUpdateBody`).
 */
const jobBody = {
    name: Type.String(),
    schedule: jobScheduleSchema,
    command: Type.String({ minLength: 1 }),
    args: Type.Record(Type.String(), Type.Unknown()),
    builtin: Type.Optional(Type.Boolean()),
    enabled: Type.Boolean(),
    run_on_startup: Type.Boolean(),
    max_runs: Type.Optional(jobMaxRunsSchema),
    run_count: Type.Optional(Type.Integer({ minimum: 0 })),
    max_consecutive_failures: Type.Optional(jobMaxConsecutiveFailuresSchema),
    consecutive_failures: Type.Optional(Type.Integer({ minimum: 0 })),
    disabled_reason: Type.Optional(Type.String()),
    last_run_at: Type.Optional(Type.String()),
    next_run_at: Type.Optional(Type.String()),
    history: Type.Optional(Type.Array(jobHistoryEntrySchema)),
    generation: Type.Optional(Type.String()),
    channelId: Type.Optional(Type.String()),
    peerId: Type.Optional(Type.String()),
    sessionStrategy: Type.Optional(sessionStrategySchema),
    pinnedSessionId: Type.Optional(Type.String()),
};

/**
 * A full job — `id` required.
 *
 * This is the canonical wire shape of a job: the body `jobs.update` replaces
 * an existing job with, and the shape the server returns from `jobs.list` /
 * `jobs.get`.
 */
export const jobSchema = Type.Object({
    ...jobBody,
    id: jobIdSchema,
});

/**
 * `jobs.create` body — `id` optional.
 *
 * The daemon generates the id and ignores whatever the caller sends, so the
 * field is accepted but carries no constraints: an older client that echoes
 * an id back must not be rejected for its shape.
 */
export const jobCreateBody = Type.Object({
    ...jobBody,
    id: Type.Optional(Type.String()),
});

export const jobsListSchema = Type.Object({
    actor: Type.Optional(actorSchema),
});

/** Envelope shared by every id-targeting method. */
export const jobsIdSchema = Type.Object({
    id: jobIdSchema,
    actor: Type.Optional(actorSchema),
});

/** @alias */
export const jobsGetSchema = jobsIdSchema;

export const jobsCreateSchema = Type.Object({
    job: jobCreateBody,
    actor: Type.Optional(actorSchema),
});

export const jobsUpdateSchema = Type.Object({
    job: jobSchema,
    actor: Type.Optional(actorSchema),
});

/** @alias */
export const jobsDeleteSchema = jobsIdSchema;

/** @alias */
export const jobsRunNowSchema = jobsIdSchema;

/** @alias */
export const jobsHistorySchema = jobsIdSchema;

/** Partial `memory.dream` job args; omitted keys fall back to DEFAULT_MEMORY_DREAM_ARGS at run time. */
export interface MemoryDreamArgs {
    minHours?: number;
    staleDays?: number;
    staleDaysDurable?: number;
    archiveCleanupEnabled?: boolean;
    archiveRetentionDays?: 7 | 30 | 90;
}

/** Integer ranges accepted by memory.dream job args. */
export const MEMORY_DREAM_LIMITS = {
    minHours: { min: 1, max: 720 },
    staleDays: { min: 7, max: 3650 },
    staleDaysDurable: { min: 7, max: 3650 },
} as const;

export const DEFAULT_MEMORY_DREAM_ARGS: Required<MemoryDreamArgs> = {
    minHours: 24,
    staleDays: 90,
    staleDaysDurable: 180,
    archiveCleanupEnabled: false,
    archiveRetentionDays: 7,
};

/** Validate memory.dream args, dropping unknown keys (whitelist), or return an error string. */
export function parseMemoryDreamArgs(
    args: Record<string, unknown>,
): { ok: true; args: MemoryDreamArgs } | { ok: false; error: string } {
    const out: MemoryDreamArgs = {};
    for (const key of ["minHours", "staleDays", "staleDaysDurable"] as const) {
        const value = args[key];
        if (value === undefined) continue;
        const { min, max } = MEMORY_DREAM_LIMITS[key];
        if (typeof value !== "number" || !Number.isInteger(value) || value < min || value > max) {
            return { ok: false, error: `args.${key} must be an integer in [${min}, ${max}]` };
        }
        out[key] = value;
    }
    if (args.archiveCleanupEnabled !== undefined) {
        if (typeof args.archiveCleanupEnabled !== "boolean") {
            return { ok: false, error: "args.archiveCleanupEnabled must be a boolean" };
        }
        out.archiveCleanupEnabled = args.archiveCleanupEnabled;
    }
    if (args.archiveRetentionDays !== undefined) {
        if (
            args.archiveRetentionDays !== 7 &&
            args.archiveRetentionDays !== 30 &&
            args.archiveRetentionDays !== 90
        ) {
            return { ok: false, error: "args.archiveRetentionDays must be 7, 30, or 90" };
        }
        out.archiveRetentionDays = args.archiveRetentionDays;
    }
    return { ok: true, args: out };
}
