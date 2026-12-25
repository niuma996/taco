import {
    DEFAULT_MAX_CONSECUTIVE_FAILURES,
    DEFAULT_MEMORY_DREAM_ARGS,
    type Job,
    parseMemoryDreamArgs,
} from "@taco-ai/protocol";
import { ExternalLink, LoaderCircle, Pencil, Play, Trash } from "lucide-react";
import type { ConfigModalSection } from "../../hooks/useConfigModalState";
import { useNow } from "../../hooks/useNow";
import { useT, useUiLanguage } from "../../i18n/useI18n";
import type { TacoClient } from "../../lib/clients/tacoClient";
import { formatScheduleDisplay } from "../../lib/formatJobSchedule";
import { formatRelativeTime } from "../../lib/relativeTime";
import { autoDisabled, sessionStrategyKey } from "../../lib/scheduleModel";
import { Badge } from "../ui/Badge";
import { Button } from "../ui/Button";
import { Callout } from "../ui/Callout";
import { EmptyState } from "../ui/EmptyState";
import { ScheduleIconAction } from "./ScheduleIconAction";
import { SchedulesHistoryList } from "./SchedulesHistoryList";
import type { ScheduleTargetInfo } from "./scheduleTypes";

interface SchedulesDetailProps {
    client: TacoClient;
    job: Job | null;
    target?: ScheduleTargetInfo;
    running: boolean;
    onRunNow: (job: Job) => void;
    onEdit: (job: Job) => void;
    onReenable: (job: Job) => void;
    onDelete: (job: Job) => void;
    onOpenSession: (workspace: string, sessionId: string) => void;
    onJumpSection: (section: ConfigModalSection) => void;
}

export function SchedulesDetail({
    client,
    job,
    target,
    running,
    onRunNow,
    onEdit,
    onReenable,
    onDelete,
    onOpenSession,
    onJumpSection,
}: SchedulesDetailProps) {
    const { t } = useT();
    const lng = useUiLanguage();
    const nowMs = useNow();
    if (!job) return <EmptyState title={t("schedules.detailEmpty")} />;
    const alert = autoDisabled(job);
    const alertLabel = alert
        ? alert.kind === "maxRuns"
            ? t("schedules.autoDisabledMaxRuns", { count: alert.count, max: alert.max })
            : alert.kind === "failures"
              ? t("schedules.autoDisabledFailures", { count: alert.count })
              : alert.reason
        : null;
    const schedule = formatScheduleDisplay(job.schedule, lng, (value, unit) =>
        t("schedules.intervalEvery", { value, unit: t(`schedules.intervalUnit.${unit}`) }),
    );
    const isBuiltin = job.builtin === true;
    const isAgent = !isBuiltin && job.command === "agent.invoke";
    const isLegacy = !isBuiltin && !isAgent;
    const workspace = typeof job.args.workspace === "string" ? job.args.workspace : undefined;
    const prompt = typeof job.args.prompt === "string" ? job.args.prompt : undefined;
    const strategy = job.sessionStrategy ?? (workspace?.startsWith("im://") ? "reuse" : "pin");
    const parsedDream = isBuiltin ? parseMemoryDreamArgs(job.args) : undefined;
    const dreamArgs = {
        ...DEFAULT_MEMORY_DREAM_ARGS,
        ...(parsedDream?.ok ? parsedDream.args : {}),
    };
    const breakerLimit = job.max_consecutive_failures ?? DEFAULT_MAX_CONSECUTIVE_FAILURES;
    const executionOptions = [
        t(
            job.run_on_startup
                ? "schedules.optionRunOnStartupOn"
                : "schedules.optionRunOnStartupOff",
        ),
        job.max_runs !== undefined
            ? t("schedules.optionRuns", { count: job.run_count ?? 0, max: job.max_runs })
            : t("schedules.optionRunsUnlimited", { count: job.run_count ?? 0 }),
        breakerLimit === 0
            ? t("schedules.optionBreakerOff")
            : t("schedules.optionBreaker", {
                  count: job.consecutive_failures ?? 0,
                  limit: breakerLimit,
              }),
    ].join(" · ");

    return (
        <div className="schedules-detail">
            <div className="schedules-detail-header">
                <div>
                    <h2>{job.name}</h2>
                    <div className="schedules-detail-badges">
                        {isBuiltin ? (
                            <>
                                <Badge size="xs">{t("schedules.builtin")}</Badge>
                                <Badge size="xs" tone="info">
                                    {t("schedules.globalShared")}
                                </Badge>
                            </>
                        ) : null}
                        {isLegacy ? (
                            <Badge size="xs" tone="warn">
                                {t("schedules.legacy")}
                            </Badge>
                        ) : null}
                    </div>
                </div>
                <div className="schedules-detail-actions">
                    <ScheduleIconAction
                        label={running ? t("schedules.runningNow") : t("schedules.actionRunNow")}
                        icon={
                            running ? (
                                <LoaderCircle size={14} className="spin" aria-hidden="true" />
                            ) : (
                                <Play size={14} aria-hidden="true" />
                            )
                        }
                        disabled={running}
                        onClick={() => onRunNow(job)}
                    />
                    <ScheduleIconAction
                        label={t("schedules.actionEdit")}
                        icon={<Pencil size={14} aria-hidden="true" />}
                        onClick={() => onEdit(job)}
                    />
                    <ScheduleIconAction
                        label={
                            isBuiltin ? t("schedules.deleteDisabled") : t("schedules.actionDelete")
                        }
                        icon={<Trash size={14} aria-hidden="true" />}
                        danger
                        disabled={isBuiltin}
                        onClick={() => onDelete(job)}
                    />
                </div>
            </div>
            {alertLabel ? (
                <Callout
                    tone="warn"
                    action={
                        alert?.kind === "failures" ? (
                            <Button size="sm" onClick={() => onReenable(job)}>
                                {t("schedules.reenableAction")}
                            </Button>
                        ) : alert?.kind === "maxRuns" ? (
                            <Button size="sm" onClick={() => onEdit(job)}>
                                {t("schedules.raiseMaxRunsAction")}
                            </Button>
                        ) : undefined
                    }
                >
                    {alertLabel}
                </Callout>
            ) : null}
            {isBuiltin ? (
                <Callout
                    tone="info"
                    action={
                        <Button size="sm" variant="ghost" onClick={() => onJumpSection("memory")}>
                            {t("schedules.openMemoryConsolidation")}
                        </Button>
                    }
                >
                    {t("schedules.builtinNote")}
                </Callout>
            ) : null}
            <dl className="ui-detail-card schedules-detail-card">
                <div className="ui-detail-kv">
                    <dt className="ui-detail-kv__key">{t("schedules.detailTarget")}</dt>
                    <dd className="ui-detail-kv__val" title={target?.detail ?? workspace}>
                        {isBuiltin ? t("schedules.targetGlobal") : (target?.label ?? workspace)}
                    </dd>
                </div>
                <div className="ui-detail-kv">
                    <dt className="ui-detail-kv__key">{t("schedules.detailSchedule")}</dt>
                    <dd className="ui-detail-kv__val schedules-detail-schedule-val">
                        <span>{schedule.label}</span>
                        {job.schedule.kind === "cron" && schedule.label !== schedule.raw ? (
                            <code className="schedules-detail-cron">{schedule.raw}</code>
                        ) : null}
                    </dd>
                </div>
                <div className="ui-detail-kv">
                    <dt className="ui-detail-kv__key">{t("schedules.nextRunLabel")}</dt>
                    <dd className="ui-detail-kv__val" title={job.next_run_at}>
                        {job.enabled && job.next_run_at
                            ? formatRelativeTime(job.next_run_at, lng, nowMs)
                            : t("schedules.nextRunNever")}
                    </dd>
                </div>
                {!isBuiltin ? (
                    <div className="ui-detail-kv">
                        <dt className="ui-detail-kv__key">{t("schedules.detailSession")}</dt>
                        <dd className="ui-detail-kv__val schedules-detail-session-val">
                            <span>{t(sessionStrategyKey(strategy))}</span>
                            {isAgent && job.pinnedSessionId && workspace ? (
                                <Button
                                    size="sm"
                                    variant="ghost"
                                    onClick={() =>
                                        onOpenSession(workspace, job.pinnedSessionId as string)
                                    }
                                >
                                    <ExternalLink size={12} aria-hidden="true" />
                                    {t("schedules.openPinnedSession")}
                                </Button>
                            ) : null}
                        </dd>
                    </div>
                ) : null}
                {isAgent ? (
                    <div className="ui-detail-kv">
                        <dt className="ui-detail-kv__key">{t("schedules.detailOptions")}</dt>
                        <dd className="ui-detail-kv__val ui-tabular">{executionOptions}</dd>
                    </div>
                ) : null}
                {isLegacy ? (
                    <div className="ui-detail-kv">
                        <dt className="ui-detail-kv__key">{t("schedules.columnCommand")}</dt>
                        <dd className="ui-detail-kv__val">
                            <code>{job.command}</code>
                        </dd>
                    </div>
                ) : null}
            </dl>
            {job.history?.[0]?.summary ? (
                <div className="schedule-detail-latest" title={job.history[0].summary}>
                    {job.history[0].summary}
                </div>
            ) : null}
            {isBuiltin ? (
                <section className="schedules-prompt">
                    <h3>{t("schedules.detailDreamOptions")}</h3>
                    <dl className="ui-detail-card schedules-detail-card schedules-dream-card">
                        <div className="ui-detail-kv">
                            <dt className="ui-detail-kv__key">{t("memory.dream.minHours")}</dt>
                            <dd className="ui-detail-kv__val ui-tabular">{dreamArgs.minHours}</dd>
                        </div>
                        <div className="ui-detail-kv">
                            <dt className="ui-detail-kv__key">{t("memory.dream.staleDays")}</dt>
                            <dd className="ui-detail-kv__val ui-tabular">{dreamArgs.staleDays}</dd>
                        </div>
                        <div className="ui-detail-kv">
                            <dt className="ui-detail-kv__key">
                                {t("memory.dream.staleDaysDurable")}
                            </dt>
                            <dd className="ui-detail-kv__val ui-tabular">
                                {dreamArgs.staleDaysDurable}
                            </dd>
                        </div>
                        <div className="ui-detail-kv">
                            <dt className="ui-detail-kv__key">
                                {t("memory.dream.archiveCleanup")}
                            </dt>
                            <dd className="ui-detail-kv__val">
                                {dreamArgs.archiveCleanupEnabled
                                    ? t(
                                          `memory.dream.archiveRetention${dreamArgs.archiveRetentionDays}`,
                                      )
                                    : t("schedules.archiveCleanupOff")}
                            </dd>
                        </div>
                    </dl>
                </section>
            ) : prompt ? (
                <section className="schedules-prompt">
                    <h3>{t("schedules.detailPrompt")}</h3>
                    <pre className="ui-code-preview">{prompt}</pre>
                </section>
            ) : (
                <section className="schedules-prompt">
                    <h3>{t("schedules.fieldArgs")}</h3>
                    <pre className="ui-code-preview">{JSON.stringify(job.args, null, 2)}</pre>
                </section>
            )}
            <SchedulesHistoryList client={client} job={job} onOpenSession={onOpenSession} />
        </div>
    );
}
