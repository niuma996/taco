import type { Job } from "@taco-ai/protocol";
import { useT } from "../../i18n/useI18n";
import { formatScheduleDisplay } from "../../lib/formatJobSchedule";
import { formatRelativeTime } from "../../lib/relativeTime";
import { autoDisabled } from "../../lib/scheduleModel";
import { Badge } from "../ui/Badge";

interface ScheduleSummaryProps {
    job: Job;
    running?: boolean;
    targetLabel?: string;
    targetDetail?: string;
    nowMs: number;
    lng: string;
}

export function ScheduleSummary({
    job,
    running = false,
    targetLabel,
    targetDetail,
    nowMs,
    lng,
}: ScheduleSummaryProps) {
    const { t } = useT();
    const alert = autoDisabled(job);
    const status =
        running || job.history?.[0]?.status === "running"
            ? "running"
            : alert
              ? "alert"
              : job.enabled
                ? "enabled"
                : "disabled";
    const schedule = formatScheduleDisplay(job.schedule, lng, (value, unit) =>
        t("schedules.intervalEvery", { value, unit: t(`schedules.intervalUnit.${unit}`) }),
    );
    const showRawCron = job.schedule.kind === "cron" && schedule.label === schedule.raw;
    const alertLabel = alert
        ? alert.kind === "maxRuns"
            ? t("schedules.autoDisabledMaxRuns", { count: alert.count, max: alert.max })
            : alert.kind === "failures"
              ? t("schedules.autoDisabledFailures", { count: alert.count })
              : alert.reason
        : null;
    const lastRun = job.last_run_at
        ? t("schedules.lastRun", { time: formatRelativeTime(job.last_run_at, lng, nowMs) })
        : t("schedules.neverRun");
    const nextRun =
        job.enabled && job.next_run_at
            ? t("schedules.nextRun", {
                  time: formatRelativeTime(job.next_run_at, lng, nowMs),
              })
            : null;
    return (
        <div className="schedule-summary">
            <span
                className={`schedule-status-dot is-${status}`}
                aria-hidden={alertLabel ? undefined : true}
                aria-label={alertLabel ?? undefined}
                title={alertLabel ?? undefined}
            />
            <div className="schedule-summary-content">
                <div className="schedule-summary-title-row">
                    <span className="schedule-summary-title" title={job.name}>
                        {job.name}
                    </span>
                    {job.builtin ? <Badge size="xs">{t("schedules.builtin")}</Badge> : null}
                    {!job.builtin && job.command !== "agent.invoke" ? (
                        <Badge size="xs" tone="warn">
                            {t("schedules.legacy")}
                        </Badge>
                    ) : null}
                </div>
                <div className="schedule-summary-sub ui-tabular">
                    {showRawCron ? (
                        <code className="schedule-summary-schedule" title={schedule.raw}>
                            {schedule.label}
                        </code>
                    ) : (
                        <span className="schedule-summary-schedule" title={schedule.raw}>
                            {schedule.label}
                        </span>
                    )}
                    {targetLabel ? <span title={targetDetail}>{targetLabel}</span> : null}
                    <span className="schedule-summary-last-run">{nextRun ?? lastRun}</span>
                </div>
            </div>
        </div>
    );
}
