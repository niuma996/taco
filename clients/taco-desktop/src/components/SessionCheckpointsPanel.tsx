/**
 * SessionCheckpointsPanel — single-session checkpoint timeline hosted in the
 * sidebar primary tab. Collapses by default to one row per turn; expanding
 * reveals per-file outcome semantics, anchor jump, and restore with an inline undo card.
 */

import type { CheckpointEntry } from "@taco-ai/protocol";
import { ChevronDown, ChevronRight, Crosshair, RefreshCw } from "lucide-react";
import { type KeyboardEvent, useEffect, useMemo, useRef, useState } from "react";
import type { UseCheckpointsPaneResult } from "../hooks/useCheckpointsPane";
import { useNow } from "../hooks/useNow";
import { useT, useUiLanguage } from "../i18n/useI18n";
import {
    checkpointTurnNumber,
    partitionSessionCheckpoints,
    relativeCheckpointPath,
} from "../lib/chat/checkpointPresentation";
import { formatRelativeTime } from "../lib/relativeTime";
import {
    CheckpointRestoreDialog,
    CheckpointRestoreResultCard,
    useCheckpointRestore,
} from "./CheckpointRestoreFlow";
import { Badge } from "./ui/Badge";
import { Button } from "./ui/Button";
import { EmptyState } from "./ui/EmptyState";
import { IconButton } from "./ui/IconButton";
import { Select } from "./ui/Select";
import { Tooltip } from "./ui/Tooltip";

export interface SessionCheckpointsPanelProps {
    workspaceCwd: string;
    activeSessionId?: string;
    /** Active session has a turn in flight — restore waits for turn end. */
    runInFlight: boolean;
    checkpoints: UseCheckpointsPaneResult;
    sessions: ReadonlyArray<{ id: string; name?: string }>;
    onSelectSession: (sessionId: string) => void;
    onLocateMessage: (anchorId: string) => Promise<boolean>;
}

export function SessionCheckpointsPanel(props: SessionCheckpointsPanelProps) {
    const {
        workspaceCwd,
        activeSessionId,
        runInFlight,
        checkpoints,
        sessions,
        onSelectSession,
        onLocateMessage,
    } = props;
    const { t } = useT();
    const lng = useUiLanguage();
    const nowMs = useNow();
    const [expandedIds, setExpandedIds] = useState<Set<string>>(() => new Set());
    const [backupsOpen, setBackupsOpen] = useState(false);
    const [locateMissed, setLocateMissed] = useState(false);
    const autoExpandedSessionRef = useRef<string | null>(null);
    const restoreFlow = useCheckpointRestore(
        checkpoints.restore,
        checkpoints.restoringId,
        runInFlight,
    );

    const checkpointsData = checkpoints.data;
    const { turns, backups } = useMemo(
        () => partitionSessionCheckpoints(checkpointsData?.checkpoints ?? []),
        [checkpointsData],
    );

    useEffect(() => {
        if (!activeSessionId || turns.length === 0) return;
        if (autoExpandedSessionRef.current === activeSessionId) return;
        autoExpandedSessionRef.current = activeSessionId;
        const latest = turns[0];
        if (latest) setExpandedIds(new Set([latest.id]));
    }, [activeSessionId, turns]);

    const toggleId = (id: string) => {
        setExpandedIds((current) => {
            const next = new Set(current);
            if (next.has(id)) next.delete(id);
            else next.add(id);
            return next;
        });
    };

    const handleListKeyDown = (event: KeyboardEvent<HTMLUListElement>): void => {
        if (!["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)) return;
        if (
            !(event.target instanceof HTMLElement) ||
            !event.target.hasAttribute("data-checkpoint-row")
        )
            return;
        const rows = Array.from(
            event.currentTarget.querySelectorAll<HTMLButtonElement>("[data-checkpoint-row]"),
        );
        if (rows.length === 0) return;
        event.preventDefault();
        const current = rows.indexOf(document.activeElement as HTMLButtonElement);
        const nextIndex =
            event.key === "Home"
                ? 0
                : event.key === "End"
                  ? rows.length - 1
                  : Math.min(
                        rows.length - 1,
                        Math.max(
                            0,
                            (current < 0 ? -1 : current) + (event.key === "ArrowDown" ? 1 : -1),
                        ),
                    );
        rows[nextIndex]?.focus();
    };

    const locateMessage = async (anchorId: string) => {
        const found = await onLocateMessage(anchorId);
        setLocateMissed(!found);
    };

    const renderItem = (entry: CheckpointEntry, kind: "turn" | "backup") => {
        const isExpanded = expandedIds.has(entry.id);
        const turnIndex = kind === "turn" ? checkpointTurnNumber(entry.label) : null;
        const title =
            turnIndex !== null
                ? t("checkpoints.turnLabel", { index: turnIndex })
                : kind === "backup"
                  ? t("checkpoints.backupItemLabel")
                  : entry.label;
        const isRestoring = checkpoints.restoringId === entry.id;
        const restoreDisabled =
            isRestoring ||
            checkpoints.restoringId !== null ||
            runInFlight ||
            entry.files.length === 0;
        const restoreBlockReason = runInFlight
            ? t("checkpoints.restoreWhileRunning")
            : entry.files.length === 0
              ? t("checkpoints.noFiles")
              : undefined;
        const restoreButton = (
            <Button
                size="sm"
                variant="default"
                disabled={restoreDisabled}
                title={restoreBlockReason ?? t("checkpoints.restore")}
                onClick={() => restoreFlow.requestRestore(entry)}
            >
                {isRestoring ? t("checkpoints.restoring") : t("checkpoints.restore")}
            </Button>
        );

        return (
            <li
                className={`session-checkpoint-item${isExpanded ? " expanded" : ""}`}
                key={entry.id}
            >
                <button
                    type="button"
                    className="session-checkpoint-row"
                    data-checkpoint-row={entry.id}
                    aria-expanded={isExpanded}
                    onClick={() => toggleId(entry.id)}
                >
                    {isExpanded ? (
                        <ChevronDown size={12} aria-hidden="true" />
                    ) : (
                        <ChevronRight size={12} aria-hidden="true" />
                    )}
                    <span className="session-checkpoint-title">{title}</span>
                    <span className="session-checkpoint-meta">
                        {formatRelativeTime(entry.createdAt, lng, nowMs) ||
                            t("checkpoints.unknownTime")}
                    </span>
                    <span className="session-checkpoint-count">
                        {t("checkpoints.fileCount", { count: entry.files.length })}
                    </span>
                </button>
                {isExpanded && (
                    <div className="checkpoint-detail">
                        <ul className="session-checkpoint-files">
                            {entry.files.map((file) => (
                                <li
                                    className="session-checkpoint-file"
                                    key={file.path}
                                    title={file.path}
                                >
                                    <span className="session-checkpoint-file-path">
                                        {relativeCheckpointPath(file.path, workspaceCwd)}
                                    </span>
                                    <Badge size="xs" tone={file.existed ? "neutral" : "warn"}>
                                        {file.existed
                                            ? t("checkpoints.fileModified")
                                            : t("checkpoints.fileCreated")}
                                    </Badge>
                                </li>
                            ))}
                        </ul>
                        {restoreFlow.results[entry.id] && (
                            <CheckpointRestoreResultCard
                                record={restoreFlow.results[entry.id]}
                                workspaceCwd={workspaceCwd}
                                runInFlight={runInFlight}
                                restoringId={checkpoints.restoringId}
                                onUndo={() => restoreFlow.undoRestore(entry.id)}
                                onDismiss={() => restoreFlow.dismissResult(entry.id)}
                            />
                        )}
                        {restoreFlow.errors[entry.id] && (
                            <p className="session-checkpoint-error" role="alert">
                                {restoreFlow.errors[entry.id]}
                            </p>
                        )}
                        <div className="session-checkpoint-actions">
                            {entry.anchorEntryId && (
                                <Button
                                    size="sm"
                                    variant="ghost"
                                    onClick={() =>
                                        void locateMessage(entry.anchorEntryId as string)
                                    }
                                >
                                    <Crosshair size={12} aria-hidden="true" />
                                    {t("checkpoints.locateMessage")}
                                </Button>
                            )}
                            {restoreBlockReason && restoreDisabled ? (
                                <Tooltip label={restoreBlockReason} side="top">
                                    <span className="session-checkpoint-restore-wrap">
                                        {restoreButton}
                                    </span>
                                </Tooltip>
                            ) : (
                                restoreButton
                            )}
                        </div>
                    </div>
                )}
            </li>
        );
    };

    return (
        <section className="session-checkpoints-panel" aria-label={t("checkpoints.title")}>
            <div className="session-checkpoints-header">
                {activeSessionId && (
                    <Select
                        value={activeSessionId}
                        onValueChange={onSelectSession}
                        options={sessions.map((session) => ({
                            value: session.id,
                            label: session.name || session.id,
                        }))}
                        label={t("checkpoints.selectSession")}
                        className="session-checkpoints-session-select"
                    />
                )}
                <IconButton
                    onClick={checkpoints.refresh}
                    disabled={checkpoints.loading}
                    title={t("checkpoints.refresh")}
                    aria-label={t("checkpoints.refresh")}
                >
                    <RefreshCw
                        size={14}
                        className={checkpoints.loading ? "spin" : undefined}
                        aria-hidden="true"
                    />
                </IconButton>
            </div>
            <div className="session-checkpoints-scroll" aria-busy={checkpoints.loading}>
                {locateMissed && (
                    <p className="session-checkpoint-locate-hint" role="status">
                        {t("checkpoints.locateMissed")}
                    </p>
                )}
                {!activeSessionId ? (
                    <EmptyState
                        title={t("checkpoints.empty")}
                        description={t("checkpoints.emptyHint")}
                    />
                ) : !checkpointsData ? (
                    checkpoints.error ? (
                        <EmptyState
                            description={checkpoints.error}
                            action={
                                <Button size="sm" onClick={checkpoints.refresh}>
                                    {t("conversationNav.retry")}
                                </Button>
                            }
                        />
                    ) : (
                        <EmptyState description={t("checkpoints.loading")} />
                    )
                ) : !checkpointsData.enabled ? (
                    <EmptyState description={t("checkpoints.disabled")} />
                ) : turns.length === 0 && backups.length === 0 ? (
                    <EmptyState
                        title={t("checkpoints.empty")}
                        description={t("checkpoints.emptyHint")}
                    />
                ) : (
                    <>
                        {turns.length === 0 ? (
                            <EmptyState description={t("checkpoints.empty")} />
                        ) : (
                            <ul className="session-checkpoint-list" onKeyDown={handleListKeyDown}>
                                {turns.map((entry) => renderItem(entry, "turn"))}
                            </ul>
                        )}
                        {backups.length > 0 && (
                            <section className="session-checkpoint-backups">
                                <button
                                    type="button"
                                    className="session-checkpoint-backup-toggle"
                                    aria-expanded={backupsOpen}
                                    onClick={() => setBackupsOpen((open) => !open)}
                                >
                                    {backupsOpen ? (
                                        <ChevronDown size={12} aria-hidden="true" />
                                    ) : (
                                        <ChevronRight size={12} aria-hidden="true" />
                                    )}
                                    <span>{t("checkpoints.backupsTitle")}</span>
                                    <Badge size="xs">{backups.length}</Badge>
                                </button>
                                {backupsOpen && (
                                    <ul
                                        className="session-checkpoint-list"
                                        onKeyDown={handleListKeyDown}
                                    >
                                        {backups.map((entry) => renderItem(entry, "backup"))}
                                    </ul>
                                )}
                            </section>
                        )}
                    </>
                )}
            </div>

            <CheckpointRestoreDialog
                controller={restoreFlow}
                workspaceCwd={workspaceCwd}
                runInFlight={runInFlight}
                restoringId={checkpoints.restoringId}
            />
        </section>
    );
}
