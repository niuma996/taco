import type { Job } from "@taco-ai/protocol";
import { LoaderCircle, Pencil, Play, Trash } from "lucide-react";
import { useNow } from "../../hooks/useNow";
import { useT, useUiLanguage } from "../../i18n/useI18n";
import type { TacoClient } from "../../lib/clients/tacoClient";
import { formatJobSchedule } from "../../lib/formatJobSchedule";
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
    const schedule = formatJobSchedule(job.schedule, (mins) =>
        t("bots.scheduleEveryMinutes", { count: mins }),
    );
    const workspace = typeof job.args.workspace === "string" ? job.args.workspace : undefined;
    const prompt = typeof job.args.prompt === "string" ? job.args.prompt : undefined;
    const strategy = job.sessionStrategy ?? (workspace?.startsWith("im://") ? "reuse" : "pin");
    return (
        <div className="schedules-detail">
            <div className="schedules-detail-header">
                <div>
                    <h2>{job.name}</h2>
                    <div className="schedules-detail-badges">
                        {job.builtin ? (
                            <>
                                <Badge size="xs">{t("schedules.builtin")}</Badge>
                                <Badge size="xs" tone="info">
                                    {t("schedules.globalShared")}
                                </Badge>
                            </>
                        ) : null}
                        {!job.builtin && job.command !== "agent.invoke" ? (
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
                            job.builtin
                                ? t("schedules.deleteDisabled")
                                : t("schedules.actionDelete")
                        }
                        icon={<Trash size={14} aria-hidden="true" />}
                        danger
                        disabled={job.builtin === true}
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
            {job.builtin ? <Callout tone="info">{t("schedules.builtinNote")}</Callout> : null}
            <dl className="ui-detail-card schedules-detail-card">
                <div className="ui-detail-kv">
                    <dt className="ui-detail-kv__key">{t("schedules.detailTarget")}</dt>
                    <dd className="ui-detail-kv__val" title={target?.detail ?? workspace}>
                        {job.builtin ? t("schedules.targetGlobal") : (target?.label ?? workspace)}
                    </dd>
                </div>
                <div className="ui-detail-kv">
                    <dt className="ui-detail-kv__key">{t("schedules.detailSchedule")}</dt>
                    <dd className="ui-detail-kv__val">
                        <code>{schedule}</code>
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
                <div className="ui-detail-kv">
                    <dt className="ui-detail-kv__key">{t("schedules.detailSession")}</dt>
                    <dd className="ui-detail-kv__val">{t(sessionStrategyKey(strategy))}</dd>
                </div>
                <div className="ui-detail-kv">
                    <dt className="ui-detail-kv__key">{t("schedules.columnCommand")}</dt>
                    <dd className="ui-detail-kv__val">
                        <code>{job.command}</code>
                    </dd>
                </div>
            </dl>
            {job.history?.[0]?.summary ? (
                <div className="schedule-detail-latest" title={job.history[0].summary}>
                    {job.history[0].summary}
                </div>
            ) : null}
            {prompt ? (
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
