import type { Job, JobScheduleSpec, SessionStrategy } from "@taco-ai/protocol";
import {
    type DreamOptionsDraft,
    dreamArgsToDraft,
    dreamDraftToArgs,
} from "../../lib/dreamDraft.ts";
import {
    DEFAULT_CRON_EXPR,
    editorToSchedule,
    type ScheduleEditorState,
    scheduleToEditor,
} from "../../lib/scheduleSpecDraft.ts";

export type ScheduleFormKind = "agent" | "builtinDream" | "legacy";

export interface ScheduleDraft {
    name: string;
    prompt: string;
    scheduleSpec: ScheduleEditorState;
    dream: DreamOptionsDraft;
    enabled: boolean;
    run_on_startup: boolean;
    sessionStrategy: SessionStrategy;
    maxRunsInput: string;
    maxConsecutiveFailuresInput: string;
}

export interface ScheduleSubmit {
    name: string;
    schedule: JobScheduleSpec;
    command: string;
    args: Record<string, unknown>;
    enabled: boolean;
    run_on_startup: boolean;
    sessionStrategy: SessionStrategy;
    /** Omitted entirely when the field is empty (unlimited). */
    max_runs?: number;
    max_consecutive_failures?: number;
}

export function formKindFor(job?: Job): ScheduleFormKind {
    if (job?.builtin === true) return "builtinDream";
    if (job && job.command !== "agent.invoke") return "legacy";
    return "agent";
}

export function scheduleDefaults(job?: Job): ScheduleDraft {
    const defaultSchedule: JobScheduleSpec = { kind: "cron", expr: DEFAULT_CRON_EXPR };
    const prompt = typeof job?.args.prompt === "string" ? job.args.prompt : "";
    return {
        name: job?.name ?? "",
        prompt,
        scheduleSpec: scheduleToEditor(job?.schedule ?? defaultSchedule),
        dream: dreamArgsToDraft(job?.builtin === true ? (job.args ?? {}) : {}),
        enabled: job?.enabled ?? true,
        run_on_startup: job?.run_on_startup ?? false,
        sessionStrategy:
            job?.sessionStrategy === "new"
                ? "new"
                : job?.sessionStrategy === "reuse"
                  ? "reuse"
                  : "pin",
        maxRunsInput: job?.max_runs != null ? String(job.max_runs) : "",
        maxConsecutiveFailuresInput:
            job?.max_consecutive_failures != null ? String(job.max_consecutive_failures) : "",
    };
}

export function jobWorkspace(existing?: Job, defaultWorkspace?: string): string {
    return (
        (typeof existing?.args.workspace === "string" ? existing.args.workspace : undefined) ??
        defaultWorkspace ??
        ""
    );
}

const POSITIVE_INT_RE = /^[1-9]\d*$/;
const NON_NEGATIVE_INT_RE = /^\d+$/;

export function isValidMaxRunsInput(raw: string): boolean {
    const trimmed = raw.trim();
    return trimmed === "" || POSITIVE_INT_RE.test(trimmed);
}

export function isValidBreakerInput(raw: string): boolean {
    const trimmed = raw.trim();
    return trimmed === "" || NON_NEGATIVE_INT_RE.test(trimmed);
}

function parseOptionalPositiveInt(raw: string): number | undefined {
    return isValidMaxRunsInput(raw) && raw.trim() !== ""
        ? Number.parseInt(raw.trim(), 10)
        : undefined;
}

function parseNonNegativeInt(raw: string): number | undefined {
    return isValidBreakerInput(raw) && raw.trim() !== ""
        ? Number.parseInt(raw.trim(), 10)
        : undefined;
}

/** Called only after field validation; server-managed job fields never enter this payload. */
export function scheduleSubmit(
    values: ScheduleDraft,
    kind: ScheduleFormKind,
    existing?: Job,
    defaultWorkspace?: string,
): ScheduleSubmit {
    const schedule = editorToSchedule(values.scheduleSpec) ?? { kind: "interval", ms: 60_000 };
    if (kind === "builtinDream" && existing) {
        return {
            name: existing.name,
            schedule,
            command: existing.command,
            args: { ...existing.args, ...dreamDraftToArgs(values.dream) },
            enabled: values.enabled,
            run_on_startup: existing.run_on_startup,
            sessionStrategy: existing.sessionStrategy ?? "pin",
        };
    }
    const workspace = jobWorkspace(existing, defaultWorkspace);
    const isIm = workspace.startsWith("im://");
    const sessionStrategy: SessionStrategy = isIm
        ? "reuse"
        : values.sessionStrategy === "new"
          ? "new"
          : "pin";
    const maxRuns = parseOptionalPositiveInt(values.maxRunsInput);
    const maxFailures = parseNonNegativeInt(values.maxConsecutiveFailuresInput);
    return {
        name: values.name.trim(),
        schedule,
        command: "agent.invoke",
        args: {
            ...(existing?.args ?? {}),
            workspace,
            prompt: values.prompt.trim(),
        },
        enabled: values.enabled,
        run_on_startup: values.run_on_startup,
        sessionStrategy,
        ...(maxRuns === undefined ? {} : { max_runs: maxRuns }),
        ...(maxFailures === undefined ? {} : { max_consecutive_failures: maxFailures }),
    };
}
