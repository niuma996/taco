import type { Job } from "@taco-ai/protocol";
import { LocateFixed, Trash } from "lucide-react";
import { useMemo, useState } from "react";
import { useNow } from "../../hooks/useNow";
import { useT, useUiLanguage } from "../../i18n/useI18n";
import {
    autoDisabled,
    jobDimension,
    matchesScheduleQuery,
    matchesScheduleStatus,
    type ScheduleDimension,
    type ScheduleStatusFilter,
} from "../../lib/scheduleModel";
import { Badge } from "../ui/Badge";
import { EmptyState } from "../ui/EmptyState";
import { FilterChips } from "../ui/FilterChips";
import { Modal } from "../ui/Modal";
import { SearchInput } from "../ui/SearchInput";
import { Switch } from "../ui/Switch";
import { ScheduleIconAction } from "./ScheduleIconAction";
import { ScheduleSummary } from "./ScheduleSummary";
import type { ScheduleTargets } from "./scheduleTypes";

type DimensionFilter = "all" | ScheduleDimension;

interface AllSchedulesDrawerProps {
    open: boolean;
    jobs: readonly Job[];
    targets: ScheduleTargets;
    canLocateJob: (job: Job) => boolean;
    onClose: () => void;
    onLocateJob: (job: Job) => void;
    onToggleJob: (job: Job, enabled: boolean) => void;
    onDeleteJob: (job: Job) => void;
}

export function AllSchedulesDrawer({
    open,
    jobs,
    targets,
    canLocateJob,
    onClose,
    onLocateJob,
    onToggleJob,
    onDeleteJob,
}: AllSchedulesDrawerProps) {
    const { t } = useT();
    const nowMs = useNow();
    const lng = useUiLanguage();
    const [query, setQuery] = useState("");
    const [dimension, setDimension] = useState<DimensionFilter>("all");
    const [status, setStatus] = useState<ScheduleStatusFilter>("all");
    const filtered = useMemo(
        () =>
            jobs
                .filter(
                    (job) =>
                        (dimension === "all" || jobDimension(job) === dimension) &&
                        matchesScheduleStatus(job, status) &&
                        matchesScheduleQuery(job, query),
                )
                .sort((a, b) => a.name.localeCompare(b.name)),
        [jobs, dimension, status, query],
    );
    const enabled = jobs.filter((job) => job.enabled).length;
    const alerts = jobs.filter((job) => autoDisabled(job) !== null).length;
    return (
        <Modal
            open={open}
            onClose={onClose}
            layer="nested"
            title={t("schedules.overviewTitle")}
            description={t("schedules.overviewSummary", {
                enabled,
                alerts,
                total: jobs.length,
            })}
            showClose
            closeLabel={t("app.dismiss")}
            className="all-schedules-drawer"
        >
            <div className="all-schedules-content">
                <div className="all-schedules-toolbar">
                    <SearchInput
                        size="sm"
                        value={query}
                        onValueChange={setQuery}
                        placeholder={t("pane.searchPlaceholder")}
                        aria-label={t("pane.searchLabel")}
                        clearLabel={t("pane.clearSearch")}
                        className="all-schedules-search"
                    />
                    <Badge size="xs" tone="accent" tabular>
                        {query.trim() ? `${filtered.length}/${jobs.length}` : jobs.length}
                    </Badge>
                </div>
                <div className="all-schedules-filters">
                    <FilterChips
                        label={t("schedules.dimensionLabel")}
                        value={dimension}
                        onChange={setDimension}
                        options={(["all", "workspace", "im", "bot", "builtin"] as const).map(
                            (value) => ({ value, label: t(`schedules.dimension.${value}`) }),
                        )}
                    />
                    <FilterChips
                        label={t("schedules.filterLabel")}
                        value={status}
                        onChange={setStatus}
                        options={(["all", "enabled", "disabled", "alert"] as const).map(
                            (value) => ({ value, label: t(`schedules.filter.${value}`) }),
                        )}
                    />
                </div>
                {filtered.length === 0 ? (
                    <EmptyState title={t("schedules.empty")} />
                ) : (
                    <ul className="schedule-list all-schedules-list">
                        {filtered.map((job) => {
                            const workspace =
                                typeof job.args.workspace === "string"
                                    ? job.args.workspace
                                    : undefined;
                            const target = workspace ? targets[workspace] : undefined;
                            return (
                                <li className="schedule-row all-schedules-row" key={job.id}>
                                    <div className="schedule-row-main">
                                        <ScheduleSummary
                                            job={job}
                                            targetLabel={
                                                job.builtin
                                                    ? t("schedules.targetGlobal")
                                                    : (target?.label ?? workspace)
                                            }
                                            targetDetail={target?.detail ?? workspace}
                                            nowMs={nowMs}
                                            lng={lng}
                                        />
                                    </div>
                                    <div className="all-schedules-actions">
                                        <Switch
                                            checked={job.enabled}
                                            onChange={(next) => onToggleJob(job, next)}
                                            label={`${t("schedules.toggleAria")}: ${job.name}`}
                                        />
                                        <ScheduleIconAction
                                            label={t("schedules.locate")}
                                            tooltip={
                                                canLocateJob(job)
                                                    ? t("schedules.locate")
                                                    : t("schedules.orphanTarget")
                                            }
                                            icon={<LocateFixed size={13} aria-hidden="true" />}
                                            disabled={!canLocateJob(job)}
                                            onClick={() => onLocateJob(job)}
                                        />
                                        <ScheduleIconAction
                                            label={
                                                job.builtin
                                                    ? t("schedules.deleteDisabled")
                                                    : t("schedules.actionDelete")
                                            }
                                            icon={<Trash size={13} aria-hidden="true" />}
                                            danger
                                            disabled={job.builtin === true}
                                            onClick={() => onDeleteJob(job)}
                                        />
                                    </div>
                                </li>
                            );
                        })}
                    </ul>
                )}
            </div>
        </Modal>
    );
}
