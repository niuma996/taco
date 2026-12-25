import type { Job } from "@taco-ai/protocol";
import { Plus } from "lucide-react";
import { useT } from "../../i18n/useI18n";
import type { ScheduleStatusFilter } from "../../lib/scheduleModel";
import { PaneHeader } from "../PaneHeader";
import { Button } from "../ui/Button";
import { EmptyState } from "../ui/EmptyState";
import { FilterChips } from "../ui/FilterChips";
import { Switch } from "../ui/Switch";
import { ScheduleSummary } from "./ScheduleSummary";

interface SchedulesListProps {
    jobs: readonly Job[];
    totalCount: number;
    selectedId: string | null;
    runningId: string | null;
    query: string;
    status: ScheduleStatusFilter;
    nowMs: number;
    lng: string;
    createDisabled: boolean;
    emptyNotice?: string;
    onQueryChange: (query: string) => void;
    onStatusChange: (status: ScheduleStatusFilter) => void;
    onSelect: (id: string) => void;
    onToggle: (job: Job, enabled: boolean) => void;
    onCreate: () => void;
}

export function SchedulesList({
    jobs,
    totalCount,
    selectedId,
    runningId,
    query,
    status,
    nowMs,
    lng,
    createDisabled,
    emptyNotice,
    onQueryChange,
    onStatusChange,
    onSelect,
    onToggle,
    onCreate,
}: SchedulesListProps) {
    const { t } = useT();
    return (
        <>
            <PaneHeader
                title={t("activity.schedules")}
                count={totalCount}
                shownCount={jobs.length}
                query={query}
                onQueryChange={onQueryChange}
                note={emptyNotice}
            >
                <Button size="sm" variant="primary" disabled={createDisabled} onClick={onCreate}>
                    <Plus size={13} aria-hidden="true" />
                    {t("schedules.addButton")}
                </Button>
            </PaneHeader>
            <div className="schedules-list-controls">
                <FilterChips
                    label={t("schedules.filterLabel")}
                    value={status}
                    onChange={onStatusChange}
                    options={(["all", "enabled", "disabled", "alert"] as const).map((value) => ({
                        value,
                        label: t(`schedules.filter.${value}`),
                    }))}
                />
            </div>
            <div className="schedules-list-body">
                {jobs.length === 0 ? <EmptyState title={t("schedules.empty")} /> : null}
                {jobs.length > 0 && (
                    <ul className="schedule-list">
                        {jobs.map((job) => (
                            <li
                                className={`schedule-row${selectedId === job.id ? " is-selected" : ""}`}
                                key={job.id}
                            >
                                <button
                                    type="button"
                                    className="schedule-row-main"
                                    onClick={() => onSelect(job.id)}
                                >
                                    <ScheduleSummary
                                        job={job}
                                        running={runningId === job.id}
                                        nowMs={nowMs}
                                        lng={lng}
                                    />
                                </button>
                                <Switch
                                    checked={job.enabled}
                                    onChange={(enabled) => onToggle(job, enabled)}
                                    label={`${t("schedules.toggleAria")}: ${job.name}`}
                                />
                            </li>
                        ))}
                    </ul>
                )}
            </div>
        </>
    );
}
