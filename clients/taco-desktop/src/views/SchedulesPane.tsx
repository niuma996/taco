import type { BotProfile, Job } from "@taco-ai/protocol";
import { useQuery } from "@tanstack/react-query";
import { LayoutList } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ConfirmModal } from "../components/ConfirmModal";
import { AllSchedulesDrawer } from "../components/schedules/AllSchedulesDrawer";
import { SchedulesDetail } from "../components/schedules/SchedulesDetail";
import { SchedulesList } from "../components/schedules/SchedulesList";
import type { ScheduleTargets } from "../components/schedules/scheduleTypes";
import { ScheduleFormDialog, type ScheduleSubmit } from "../components/settings/ScheduleFormDialog";
import { Button } from "../components/ui/Button";
import { Callout } from "../components/ui/Callout";
import { SourceTabsBar } from "../components/ui/SourceTabsBar";
import type { ConfigModalSection } from "../hooks/useConfigModalState";
import { useJobMutations } from "../hooks/useJobMutations";
import { useNow } from "../hooks/useNow";
import { useT, useUiLanguage } from "../i18n/useI18n";
import type { TacoClient } from "../lib/clients/tacoClient";
import type { WorkspaceMode } from "../lib/conversationMode";
import { jobsListQuery } from "../lib/queries/jobsQueries";
import { queryError } from "../lib/queries/queryClient";
import {
    isJobForTarget,
    matchesScheduleQuery,
    matchesScheduleStatus,
    type ScheduleStatusFilter,
} from "../lib/scheduleModel";

type ScheduleTab = "current" | "dedicated" | "builtin";
type DialogMode =
    | { kind: "closed" }
    | { kind: "create"; lastError: string | null }
    | { kind: "edit"; job: Job; lastError: string | null };
type PendingGlobalDisable =
    | { kind: "toggle"; job: Job }
    | { kind: "edit"; job: Job; submit: ScheduleSubmit; generation: number };

const EMPTY_DIALOG: DialogMode = { kind: "closed" };

export interface SchedulesPaneProps {
    client: TacoClient;
    mode: WorkspaceMode;
    targetCwd: string | undefined;
    targetLabel: string | undefined;
    targets: ScheduleTargets;
    bot?: BotProfile;
    focusJobId?: string;
    focusSeq?: number;
    focusOpenOverview?: boolean;
    canLocateJob: (job: Job) => boolean;
    onOpenSession: (workspace: string, sessionId: string) => void;
    onLocateJob: (job: Job) => void;
    onJumpSection: (section: ConfigModalSection) => void;
}

export function SchedulesPane({
    client,
    mode,
    targetCwd,
    targetLabel,
    targets,
    bot,
    focusJobId,
    focusSeq,
    focusOpenOverview,
    canLocateJob,
    onOpenSession,
    onLocateJob,
    onJumpSection,
}: SchedulesPaneProps) {
    const { t } = useT();
    const nowMs = useNow();
    const lng = useUiLanguage();
    const listQuery = useQuery(jobsListQuery(client));
    const mutations = useJobMutations(client);
    const jobs = useMemo(() => listQuery.data ?? [], [listQuery.data]);
    const [tab, setTab] = useState<ScheduleTab>("current");
    const [selectedId, setSelectedId] = useState<string | null>(focusJobId ?? null);
    const [query, setQuery] = useState("");
    const [status, setStatus] = useState<ScheduleStatusFilter>("all");
    const [dialog, setDialog] = useState<DialogMode>(EMPTY_DIALOG);
    const [runningId, setRunningId] = useState<string | null>(null);
    const [pendingDelete, setPendingDelete] = useState<Job | null>(null);
    const [pendingGlobalDisable, setPendingGlobalDisable] = useState<PendingGlobalDisable | null>(
        null,
    );
    const [overviewOpen, setOverviewOpen] = useState(focusOpenOverview ?? false);
    const [actionError, setActionError] = useState<string | null>(null);
    const dialogGeneration = useRef(0);

    useEffect(() => {
        if (focusSeq === undefined || !focusJobId) return;
        setTab("current");
        setSelectedId(focusJobId);
    }, [focusSeq, focusJobId]);

    useEffect(() => {
        if (focusSeq !== undefined && focusOpenOverview) setOverviewOpen(true);
    }, [focusSeq, focusOpenOverview]);

    const targetJobs = useMemo(
        () =>
            jobs.filter((job) => {
                if (tab === "builtin") return job.builtin === true;
                if (job.builtin === true) return tab === "current";
                return targetCwd ? isJobForTarget(job, targetCwd) : false;
            }),
        [jobs, tab, targetCwd],
    );
    const filtered = useMemo(
        () =>
            targetJobs
                .filter(
                    (job) => matchesScheduleStatus(job, status) && matchesScheduleQuery(job, query),
                )
                .sort(
                    (a, b) =>
                        Number(a.builtin === true) - Number(b.builtin === true) ||
                        a.name.localeCompare(b.name),
                ),
        [targetJobs, status, query],
    );
    const selected = filtered.find((job) => job.id === selectedId) ?? filtered[0] ?? null;
    const selectedWorkspace =
        selected && typeof selected.args.workspace === "string"
            ? selected.args.workspace
            : undefined;
    const selectedTarget = selectedWorkspace ? targets[selectedWorkspace] : undefined;

    const counts = useMemo(
        () => ({
            current: jobs.filter(
                (job) =>
                    job.builtin === true || (targetCwd ? isJobForTarget(job, targetCwd) : false),
            ).length,
            dedicated: jobs.filter(
                (job) =>
                    job.builtin !== true && (targetCwd ? isJobForTarget(job, targetCwd) : false),
            ).length,
            builtin: jobs.filter((job) => job.builtin === true).length,
        }),
        [jobs, targetCwd],
    );

    const openCreate = useCallback(() => {
        dialogGeneration.current++;
        setActionError(null);
        setDialog({ kind: "create", lastError: null });
    }, []);
    const openEdit = useCallback((job: Job) => {
        dialogGeneration.current++;
        setActionError(null);
        setDialog({ kind: "edit", job, lastError: null });
    }, []);
    const closeDialog = useCallback(() => {
        dialogGeneration.current++;
        setDialog(EMPTY_DIALOG);
    }, []);

    const handleSave = useCallback(
        (mode: DialogMode, submit: ScheduleSubmit) => {
            if (mode.kind === "closed") return;
            const generation = dialogGeneration.current;
            if (
                mode.kind === "edit" &&
                mode.job.builtin === true &&
                mode.job.enabled &&
                !submit.enabled
            ) {
                setPendingGlobalDisable({ kind: "edit", job: mode.job, submit, generation });
                return;
            }
            setDialog((prev) => (prev.kind === "closed" ? prev : { ...prev, lastError: null }));
            const rpc =
                mode.kind === "edit"
                    ? mutations.update({
                          id: mode.job.id,
                          ...submit,
                          ...(mode.job.builtin ? { builtin: true } : {}),
                      })
                    : mutations.create(submit);
            return rpc
                .then(() => {
                    if (dialogGeneration.current === generation) setDialog(EMPTY_DIALOG);
                })
                .catch((error: unknown) => {
                    if (dialogGeneration.current !== generation) return;
                    const message = error instanceof Error ? error.message : String(error);
                    setDialog((prev) =>
                        prev.kind === "closed" ? prev : { ...prev, lastError: message },
                    );
                });
        },
        [mutations],
    );

    const performToggle = useCallback(
        async (job: Job, enabled: boolean) => {
            try {
                await mutations.update({ ...job, enabled });
            } catch (error) {
                setActionError(error instanceof Error ? error.message : String(error));
            }
        },
        [mutations],
    );
    const requestToggle = useCallback(
        (job: Job, enabled: boolean) => {
            if (job.builtin && !enabled) {
                setPendingGlobalDisable({ kind: "toggle", job });
                return;
            }
            void performToggle(job, enabled);
        },
        [performToggle],
    );

    const handleRunNow = useCallback(
        async (job: Job) => {
            setRunningId(job.id);
            try {
                const result = await mutations.runNow(job.id);
                if (result.status === "skipped") {
                    setActionError(t("schedules.busy"));
                } else if (result.status === "failed") {
                    setActionError(result.error ?? t("schedules.runFailed"));
                } else {
                    setActionError(null);
                }
            } catch (error) {
                setActionError(error instanceof Error ? error.message : String(error));
            } finally {
                setRunningId((prev) => (prev === job.id ? null : prev));
            }
        },
        [mutations, t],
    );

    const confirmDelete = useCallback(() => {
        const job = pendingDelete;
        setPendingDelete(null);
        if (!job) return;
        void mutations.delete(job.id).catch((error: unknown) => {
            setActionError(error instanceof Error ? error.message : String(error));
        });
    }, [mutations, pendingDelete]);

    return (
        <div className="schedules-pane">
            <div className="schedules-pane-tabs">
                <SourceTabsBar
                    label={t("activity.schedules")}
                    value={tab}
                    items={(["current", "dedicated", "builtin"] as const).map((value) => ({
                        value,
                        label: t(`schedules.tabs.${value}`),
                        count: counts[value],
                    }))}
                    onValueChange={setTab}
                >
                    <Button size="sm" variant="default" onClick={() => setOverviewOpen(true)}>
                        <LayoutList size={13} aria-hidden="true" />
                        {t("schedules.overview")} ({jobs.filter((job) => job.enabled).length})
                    </Button>
                </SourceTabsBar>
            </div>
            {mode === "im" || mode === "bot" ? (
                <div className="schedules-policy-bar">
                    <div className="schedules-policy-copy">
                        {mode === "im" ? (
                            <span>{t("schedules.policyIm")}</span>
                        ) : (
                            <>
                                <span>
                                    {t("schedules.policyBot", {
                                        policy:
                                            bot?.toolsPolicy.unattendedPolicy === "queue-approval"
                                                ? t("bots.unattendedQueueApproval")
                                                : bot?.toolsPolicy.unattendedPolicy ===
                                                    "allow-scoped"
                                                  ? t("bots.unattendedAllowScoped")
                                                  : t("bots.unattendedReadOnly"),
                                    })}
                                </span>
                                <span>{t("schedules.policyBotGroup")}</span>
                            </>
                        )}
                    </div>
                    <Button size="sm" variant="ghost" onClick={() => onJumpSection("tools")}>
                        {t("activity.tools")}
                    </Button>
                </div>
            ) : null}
            {listQuery.error ? (
                <Callout tone="warn" role="alert">
                    {queryError(listQuery.error)?.message}
                </Callout>
            ) : null}
            {actionError ? (
                <Callout
                    tone="warn"
                    role="alert"
                    action={
                        <button
                            type="button"
                            className="schedules-error-dismiss"
                            aria-label={t("schedules.actionDismiss")}
                            onClick={() => setActionError(null)}
                        >
                            ×
                        </button>
                    }
                >
                    {actionError}
                </Callout>
            ) : null}
            <div className="schedules-catalog catalog-pane">
                <div className="schedules-list catalog-list">
                    <SchedulesList
                        jobs={filtered}
                        totalCount={targetJobs.length}
                        selectedId={selected?.id ?? null}
                        runningId={runningId}
                        query={query}
                        status={status}
                        nowMs={nowMs}
                        lng={lng}
                        createDisabled={!targetCwd}
                        emptyNotice={
                            !targetCwd && tab !== "builtin" ? t("schedules.noTarget") : undefined
                        }
                        onQueryChange={setQuery}
                        onStatusChange={setStatus}
                        onSelect={setSelectedId}
                        onToggle={requestToggle}
                        onCreate={openCreate}
                    />
                </div>
                <div className="schedules-detail catalog-detail">
                    <SchedulesDetail
                        client={client}
                        job={selected}
                        target={
                            selectedTarget ??
                            (selectedWorkspace
                                ? {
                                      label:
                                          selectedWorkspace === targetCwd
                                              ? (targetLabel ?? selectedWorkspace)
                                              : selectedWorkspace,
                                      detail: selectedWorkspace,
                                  }
                                : undefined)
                        }
                        running={selected ? runningId === selected.id : false}
                        onRunNow={(job) => void handleRunNow(job)}
                        onEdit={openEdit}
                        onReenable={(job) => void performToggle(job, true)}
                        onDelete={setPendingDelete}
                        onOpenSession={onOpenSession}
                        onJumpSection={onJumpSection}
                    />
                </div>
            </div>
            <ScheduleFormDialog
                open={dialog.kind !== "closed"}
                existing={dialog.kind === "edit" ? dialog.job : undefined}
                defaultWorkspace={targetCwd}
                errorMessage={dialog.kind === "closed" ? null : dialog.lastError}
                onSave={(submit) => handleSave(dialog, submit)}
                onCancel={closeDialog}
            />
            <ConfirmModal
                open={pendingDelete !== null}
                title={t("schedules.deleteConfirmTitle")}
                message={pendingDelete?.name ?? ""}
                confirmLabel={t("schedules.actionDeleteConfirm")}
                cancelLabel={t("schedules.actionCancel")}
                tone="danger"
                onConfirm={confirmDelete}
                onCancel={() => setPendingDelete(null)}
            />
            <ConfirmModal
                open={pendingGlobalDisable !== null}
                title={t("schedules.disableGlobalTitle")}
                message={t("schedules.disableGlobalBody")}
                confirmLabel={t("schedules.actionDisable")}
                cancelLabel={t("schedules.actionCancel")}
                tone="danger"
                onConfirm={() => {
                    const pending = pendingGlobalDisable;
                    setPendingGlobalDisable(null);
                    if (!pending) return;
                    if (pending.kind === "toggle") {
                        void performToggle(pending.job, false);
                        return;
                    }
                    setDialog((prev) =>
                        prev.kind === "closed" ? prev : { ...prev, lastError: null },
                    );
                    void mutations
                        .update({ id: pending.job.id, ...pending.submit, builtin: true })
                        .then(() => {
                            if (dialogGeneration.current === pending.generation) {
                                setDialog(EMPTY_DIALOG);
                            }
                        })
                        .catch((error: unknown) => {
                            if (dialogGeneration.current !== pending.generation) return;
                            const message = error instanceof Error ? error.message : String(error);
                            setDialog((prev) =>
                                prev.kind === "closed" ? prev : { ...prev, lastError: message },
                            );
                        });
                }}
                onCancel={() => setPendingGlobalDisable(null)}
            />
            <AllSchedulesDrawer
                open={overviewOpen}
                jobs={jobs}
                targets={targets}
                canLocateJob={canLocateJob}
                onClose={() => setOverviewOpen(false)}
                onLocateJob={(job) => {
                    setOverviewOpen(false);
                    onLocateJob(job);
                }}
                onToggleJob={requestToggle}
                onDeleteJob={setPendingDelete}
            />
        </div>
    );
}
