/**
 * MemoryDreamPanel — the consolidation view that owns the memory pane's right
 * column while it is open.
 *
 * Workspace-level controls (schedule switch, manual run, preview, history) live
 * here rather than above the reading view: they act on the whole memory set,
 * not on whichever entry happened to be selected.
 */

import type {
    MemoryDreamAction,
    MemoryDreamCounts,
    MemoryDreamReportSummary,
    MemoryDreamState,
    MemoryTopicEntry,
} from "@taco-ai/protocol";
import { LoaderCircle, Settings2, Sparkles, X } from "lucide-react";
import { useState } from "react";
import type { DreamBusy, MemoryDreamConfig } from "../../hooks/useMemoryPane";
import { useNow } from "../../hooks/useNow";
import { useT, useUiLanguage } from "../../i18n/useI18n";
import { formatRelativeTime } from "../../lib/relativeTime";
import { AssistantMarkdown } from "../AssistantMarkdown";
import { ConfirmModal } from "../ConfirmModal";
import { Button } from "../ui/Button";
import { Callout } from "../ui/Callout";
import { IconButton } from "../ui/IconButton";
import { SettingsRow, SettingsSection } from "../ui/SettingsSection";
import { Switch } from "../ui/Switch";
import { DreamSettings } from "./DreamSettings";

/** Dream actions; a `false` result means it failed and was already notified. */
export interface MemoryDreamActions {
    busy: DreamBusy | null;
    onRun: () => unknown;
    onApply: (previewId: string) => unknown;
    onDiscard: () => unknown;
    onUndo: (reportId: string) => unknown;
    onRestoreTopic: (id: string) => boolean | Promise<boolean>;
    onScheduleToggle: (enabled: boolean) => unknown;
    dreamConfig: MemoryDreamConfig | null;
    onSaveConfig: (config: MemoryDreamConfig) => boolean | Promise<boolean>;
}

interface MemoryDreamPanelProps extends Omit<MemoryDreamActions, "onRestoreTopic"> {
    state?: MemoryDreamState;
    scheduled?: boolean;
    /** Why the scheduler switched the job off by itself; shown as a warning. */
    pausedReason?: string;
    /** Live topics, so plan actions can name the entries they touch. */
    topics?: readonly MemoryTopicEntry[];
    onClose: () => void;
}

function Counts({ counts }: { counts: MemoryDreamCounts }) {
    const { t } = useT();
    return (
        <span className="memory-dream-counts">
            {t("memory.dream.merged")} {counts.merged}→{counts.mergedInto} ·{" "}
            {t("memory.dream.archived")} {counts.archived} · {t("memory.dream.rewritten")}{" "}
            {counts.rewritten}
        </span>
    );
}

function buildTopicNames(topics: readonly MemoryTopicEntry[]) {
    return new Map(topics.map((topic) => [topic.id, topic.name]));
}

function topicLabel(id: string, names: ReadonlyMap<string, string>): string {
    return names.get(id) ?? id;
}

function ActionDetails({
    action,
    names,
}: {
    action: MemoryDreamAction;
    names: ReadonlyMap<string, string>;
}) {
    const { t } = useT();
    if (action.action === "merge") {
        return (
            <details className="memory-dream-action">
                <summary>
                    {action.sourceIds.map((sourceId) => topicLabel(sourceId, names)).join(" + ")} →{" "}
                    {action.name}
                </summary>
                <div className="memory-dream-action-body">
                    <strong>{action.name}</strong>
                    <p>{action.description}</p>
                    <AssistantMarkdown className="md-assistant" text={action.content} />
                </div>
            </details>
        );
    }
    if (action.action === "rewrite") {
        return (
            <details className="memory-dream-action">
                <summary>{topicLabel(action.id, names)}</summary>
                <div className="memory-dream-action-body">
                    {action.name ? <strong>{action.name}</strong> : null}
                    {action.description !== undefined ? <p>{action.description}</p> : null}
                    <AssistantMarkdown className="md-assistant" text={action.content} />
                </div>
            </details>
        );
    }
    return (
        <div className="memory-dream-action memory-dream-action-archive">
            <span>
                {topicLabel(action.id, names)}: {action.reason}
            </span>
            {action.supersededBy ? (
                <small>
                    {t("memory.dream.supersededBy")} {topicLabel(action.supersededBy, names)}
                </small>
            ) : null}
        </div>
    );
}

function ActionGroup({
    label,
    actions,
    names,
}: {
    label: string;
    actions: readonly MemoryDreamAction[];
    names: ReadonlyMap<string, string>;
}) {
    if (actions.length === 0) return null;
    return (
        <div className="memory-dream-group">
            <div className="memory-dream-group-label">
                {label} ({actions.length})
            </div>
            {actions.map((action, index) => (
                <ActionDetails
                    key={`${action.action}-${action.id}-${index}`}
                    action={action}
                    names={names}
                />
            ))}
        </div>
    );
}

function PendingPreview({
    preview,
    names,
    busy,
    onApply,
    onDiscard,
}: {
    preview: NonNullable<MemoryDreamState["pending"]>;
    names: ReadonlyMap<string, string>;
    busy: DreamBusy | null;
    onApply: MemoryDreamActions["onApply"];
    onDiscard: MemoryDreamActions["onDiscard"];
}) {
    const { t } = useT();
    const merges = preview.actions.filter((action) => action.action === "merge");
    const rewrites = preview.actions.filter((action) => action.action === "rewrite");
    const archives = preview.actions.filter((action) => action.action === "archive");
    return (
        <section className="memory-dream-preview" aria-label={t("memory.dream.pendingTitle")}>
            <div className="memory-dream-section-heading">
                <strong>{t("memory.dream.pendingTitle")}</strong>
                <span>{t("memory.dream.pendingHint")}</span>
            </div>
            <Counts counts={preview.counts} />
            <div className="memory-dream-actions-list">
                <ActionGroup label={t("memory.dream.actionMerge")} actions={merges} names={names} />
                <ActionGroup
                    label={t("memory.dream.actionRewrite")}
                    actions={rewrites}
                    names={names}
                />
                <ActionGroup
                    label={t("memory.dream.actionArchive")}
                    actions={archives}
                    names={names}
                />
            </div>
            <div className="memory-dream-preview-actions">
                <Button
                    size="sm"
                    variant="primary"
                    disabled={busy !== null}
                    onClick={() => onApply(preview.id)}
                >
                    {busy === "apply" ? t("memory.dream.applying") : t("memory.dream.apply")}
                </Button>
                <Button size="sm" variant="ghost" disabled={busy !== null} onClick={onDiscard}>
                    {t("memory.dream.discard")}
                </Button>
            </div>
        </section>
    );
}

function ReportHistory({
    reports,
    busy,
    onUndo,
}: {
    reports: readonly MemoryDreamReportSummary[];
    busy: DreamBusy | null;
    onUndo: MemoryDreamActions["onUndo"];
}) {
    const { t } = useT();
    const lng = useUiLanguage();
    const nowMs = useNow();
    const undoExpiry = (report: MemoryDreamReportSummary): string | undefined =>
        "undoExpiredAt" in report && typeof report.undoExpiredAt === "string"
            ? report.undoExpiredAt
            : undefined;
    return (
        <details className="memory-dream-history">
            <summary>
                {t("memory.dream.history")} ({reports.length})
            </summary>
            <ul>
                {reports.map((report) => (
                    <li key={report.id} className="memory-dream-report">
                        <div className="memory-dream-report-meta">
                            <span>
                                {formatRelativeTime(report.appliedAt, lng, nowMs)} ·{" "}
                                <Counts counts={report.counts} />
                            </span>
                            {report.skipped > 0 ? (
                                <small>
                                    {t("memory.dream.skipped")} {report.skipped}
                                </small>
                            ) : null}
                            {report.undoneAt ? (
                                <small>{t("memory.dream.undone")}</small>
                            ) : undoExpiry(report) !== undefined &&
                              Date.parse(undoExpiry(report) as string) <= nowMs ? (
                                <small>
                                    {t("memory.dream.undoExpired")}
                                    {" · "}
                                    {formatRelativeTime(undoExpiry(report) as string, lng, nowMs)}
                                </small>
                            ) : report.id === reports[0]?.id ? (
                                <Button
                                    size="sm"
                                    variant="ghost"
                                    className="memory-dream-undo"
                                    disabled={busy !== null}
                                    onClick={() => onUndo(report.id)}
                                >
                                    {busy === "undo"
                                        ? t("memory.dream.undoing")
                                        : t("memory.dream.undo")}
                                </Button>
                            ) : null}
                        </div>
                    </li>
                ))}
            </ul>
        </details>
    );
}

export function MemoryDreamPanel({
    state,
    scheduled,
    pausedReason,
    topics = [],
    busy,
    onRun,
    onApply,
    onDiscard,
    onUndo,
    onScheduleToggle,
    dreamConfig,
    onSaveConfig,
    onClose,
}: MemoryDreamPanelProps) {
    const { t } = useT();
    const lng = useUiLanguage();
    const nowMs = useNow();
    const names = buildTopicNames(topics);
    const [settingsOpen, setSettingsOpen] = useState(false);
    const [confirmDisableOpen, setConfirmDisableOpen] = useState(false);

    return (
        <section className="memory-dream-view" aria-label={t("memory.dream.title")}>
            <div className="memory-dream-header">
                <div>
                    <h2>{t("memory.dream.title")}</h2>
                </div>
                <IconButton aria-label={t("memory.dream.close")} onClick={onClose}>
                    <X size={14} aria-hidden="true" />
                </IconButton>
            </div>

            <SettingsSection
                title={t("configModal.dreamSectionRunTitle")}
                action={
                    <Button
                        size="sm"
                        variant="primary"
                        aria-label={
                            busy === "run" ? t("memory.dream.running") : t("memory.dream.run")
                        }
                        title={busy === "run" ? t("memory.dream.running") : t("memory.dream.run")}
                        aria-busy={busy === "run"}
                        disabled={busy !== null}
                        onClick={onRun}
                    >
                        {busy === "run" ? (
                            <LoaderCircle size={13} className="spin" aria-hidden="true" />
                        ) : (
                            <Sparkles size={13} aria-hidden="true" />
                        )}
                        {busy === "run" ? t("memory.dream.running") : t("memory.dream.run")}
                    </Button>
                }
            >
                <SettingsRow
                    title={t("memory.dream.lastRun")}
                    description={
                        state?.lastRunAt
                            ? formatRelativeTime(state.lastRunAt, lng, nowMs)
                            : t("memory.dream.neverRun")
                    }
                />
            </SettingsSection>

            <SettingsSection
                title={t("configModal.dreamSectionScheduleTitle")}
                action={
                    dreamConfig ? (
                        <IconButton
                            aria-label={t("memory.dream.settings")}
                            title={t("memory.dream.settings")}
                            aria-expanded={settingsOpen}
                            onClick={() => setSettingsOpen((open) => !open)}
                        >
                            <Settings2 size={14} aria-hidden="true" />
                        </IconButton>
                    ) : undefined
                }
            >
                <SettingsRow
                    title={t("memory.dream.schedule")}
                    description={
                        scheduled === undefined
                            ? t("memory.dream.scheduleUnavailable")
                            : t("memory.dream.scheduleNote")
                    }
                    control={
                        <Switch
                            label={t("memory.dream.schedule")}
                            checked={scheduled ?? false}
                            disabled={scheduled === undefined || busy !== null}
                            onChange={(next) => {
                                if (next) onScheduleToggle(true);
                                else setConfirmDisableOpen(true);
                            }}
                        />
                    }
                />
            </SettingsSection>

            {dreamConfig ? (
                <DreamSettings
                    config={dreamConfig}
                    onSave={onSaveConfig}
                    open={settingsOpen}
                    onSaved={() => setSettingsOpen(false)}
                />
            ) : null}
            {pausedReason ? (
                // Turned off by the failure breaker, not by the user: the
                // switch alone would look like a choice they made.
                <Callout tone="warn" role="status">
                    {t("memory.dream.pausedReason")}: {pausedReason}
                </Callout>
            ) : null}

            {state?.pending ? (
                <PendingPreview
                    preview={state.pending}
                    names={names}
                    busy={busy}
                    onApply={onApply}
                    onDiscard={onDiscard}
                />
            ) : (
                <p className="memory-dream-idle">{t("memory.dream.idle")}</p>
            )}

            {state && state.reports.length > 0 ? (
                <ReportHistory reports={state.reports} busy={busy} onUndo={onUndo} />
            ) : null}

            <ConfirmModal
                open={confirmDisableOpen}
                title={t("schedules.disableGlobalTitle")}
                message={t("schedules.disableGlobalBody")}
                confirmLabel={t("schedules.actionDisable")}
                cancelLabel={t("schedules.actionCancel")}
                tone="danger"
                onConfirm={() => {
                    setConfirmDisableOpen(false);
                    onScheduleToggle(false);
                }}
                onCancel={() => setConfirmDisableOpen(false)}
            />
        </section>
    );
}
