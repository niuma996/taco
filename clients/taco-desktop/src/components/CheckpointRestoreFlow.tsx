/** Shared destructive-checkpoint confirmation and inline result flow. */

import type { CheckpointEntry } from "@taco-ai/protocol";
import { RotateCcwClock, X } from "lucide-react";
import { useRef, useState } from "react";
import type { RestoreResult, UseCheckpointsPaneResult } from "../hooks/useCheckpointsPane";
import { useT } from "../i18n/useI18n";
import {
    checkpointTurnNumber,
    isProtectionCheckpoint,
    relativeCheckpointPath,
} from "../lib/chat/checkpointPresentation";
import { Button } from "./ui/Button";
import { Modal } from "./ui/Modal";

type RestoreSuccess = Extract<RestoreResult, { ok: true }>;

export interface CheckpointRestoreRecord {
    result: RestoreSuccess;
    /** A failed or conflicted undo stays visible and retryable. */
    undoResult?: RestoreSuccess;
    undone: boolean;
}

export function useCheckpointRestore(
    restore: UseCheckpointsPaneResult["restore"] | undefined,
    restoringId: string | null,
    runInFlight: boolean,
) {
    const [pendingRestore, setPendingRestore] = useState<CheckpointEntry | null>(null);
    const [results, setResults] = useState<Record<string, CheckpointRestoreRecord>>({});
    const [errors, setErrors] = useState<Record<string, string>>({});

    const runRestore = async (checkpointId: string, undoFor?: string) => {
        if (!restore || runInFlight || restoringId !== null) return;
        const key = undoFor ?? checkpointId;
        setErrors((current) => {
            if (!(key in current)) return current;
            const next = { ...current };
            delete next[key];
            return next;
        });
        const res = await restore(checkpointId);
        if (!res.ok) {
            setErrors((current) => ({ ...current, [key]: res.reason }));
            return;
        }
        setResults((current) => {
            if (undoFor) {
                const original = current[undoFor];
                if (!original) return current;
                const complete = res.failed.length === 0 && res.conflicts.length === 0;
                return {
                    ...current,
                    [undoFor]: {
                        ...original,
                        undone: complete,
                        undoResult: complete ? undefined : res,
                    },
                };
            }
            return { ...current, [key]: { result: res, undone: false } };
        });
    };

    return {
        pendingRestore,
        results,
        errors,
        requestRestore: (entry: CheckpointEntry) => {
            if (runInFlight || restoringId !== null) return;
            setPendingRestore(entry);
        },
        cancelRestore: () => setPendingRestore(null),
        confirmRestore: () => {
            const target = pendingRestore;
            if (!target) return;
            setPendingRestore(null);
            void runRestore(target.id);
        },
        dismissResult: (entryId: string) =>
            setResults((current) => {
                const next = { ...current };
                delete next[entryId];
                return next;
            }),
        undoRestore: (entryId: string) => {
            const protectionId = results[entryId]?.result.protectionId;
            if (protectionId) void runRestore(protectionId, entryId);
        },
    };
}

export type CheckpointRestoreController = ReturnType<typeof useCheckpointRestore>;

export function CheckpointRestoreDialog({
    controller,
    workspaceCwd,
    runInFlight,
    restoringId,
}: {
    controller: CheckpointRestoreController;
    workspaceCwd: string;
    runInFlight: boolean;
    restoringId: string | null;
}) {
    const { t } = useT();
    const cancelButtonRef = useRef<HTMLButtonElement>(null);
    const pending = controller.pendingRestore;
    const pendingRestores = pending?.files.filter((file) => file.existed) ?? [];
    const pendingDeletes = pending?.files.filter((file) => !file.existed) ?? [];
    const turnIndex = pending ? checkpointTurnNumber(pending.label) : null;
    const pendingTitle = pending
        ? turnIndex !== null
            ? t("checkpoints.turnLabel", { index: turnIndex })
            : isProtectionCheckpoint(pending)
              ? t("checkpoints.backupItemLabel")
              : pending.label
        : "";

    return (
        <Modal
            open={pending !== null}
            onClose={controller.cancelRestore}
            title={t("checkpoints.confirmTitle", { label: pendingTitle })}
            description={t("checkpoints.confirmSkipNote")}
            size="sm"
            onOpenAutoFocus={(event) => {
                event.preventDefault();
                cancelButtonRef.current?.focus();
            }}
            actions={
                <>
                    <Button
                        ref={cancelButtonRef}
                        variant="ghost"
                        onClick={controller.cancelRestore}
                    >
                        {t("checkpoints.confirmCancel")}
                    </Button>
                    <Button
                        variant="primary"
                        disabled={runInFlight || restoringId !== null}
                        onClick={controller.confirmRestore}
                    >
                        {t("checkpoints.confirmRestore")}
                    </Button>
                </>
            }
        >
            <div className="checkpoint-confirm-groups">
                {pendingRestores.length > 0 && (
                    <CheckpointConfirmGroup
                        title={t("checkpoints.confirmRestoreGroup", {
                            count: pendingRestores.length,
                        })}
                        files={pendingRestores}
                        workspaceCwd={workspaceCwd}
                    />
                )}
                {pendingDeletes.length > 0 && (
                    <CheckpointConfirmGroup
                        danger
                        title={t("checkpoints.confirmDeleteGroup", {
                            count: pendingDeletes.length,
                        })}
                        files={pendingDeletes}
                        workspaceCwd={workspaceCwd}
                    />
                )}
                <p className="checkpoint-confirm-protection">{t("checkpoints.confirmNote")}</p>
            </div>
        </Modal>
    );
}

function CheckpointConfirmGroup({
    title,
    files,
    workspaceCwd,
    danger = false,
}: {
    title: string;
    files: CheckpointEntry["files"];
    workspaceCwd: string;
    danger?: boolean;
}) {
    return (
        <div className="checkpoint-confirm-group">
            <div className={`checkpoint-confirm-group-title${danger ? " danger" : ""}`}>
                {title}
            </div>
            <ul>
                {files.map((file) => (
                    <li key={file.path} title={file.path}>
                        {relativeCheckpointPath(file.path, workspaceCwd)}
                    </li>
                ))}
            </ul>
        </div>
    );
}

export function CheckpointRestoreResultCard({
    record,
    workspaceCwd,
    runInFlight,
    restoringId,
    onUndo,
    onDismiss,
}: {
    record: CheckpointRestoreRecord;
    workspaceCwd: string;
    runInFlight: boolean;
    restoringId: string | null;
    onUndo: () => void;
    onDismiss: () => void;
}) {
    const { t } = useT();
    const { result, undone } = record;
    const displayedResult = record.undoResult ?? result;
    const skipped = displayedResult.conflicts;
    const hasPartial = displayedResult.failed.length > 0 || skipped.length > 0;

    return (
        <div className="session-checkpoint-result" role="status">
            <div className="session-checkpoint-result-head">
                <span>
                    {undone
                        ? t("checkpoints.restoreUndone")
                        : t("checkpoints.resultSummary", {
                              restored: displayedResult.restored.length,
                              deleted: displayedResult.deleted.length,
                              skipped: skipped.length,
                          })}
                </span>
                {!undone && (
                    <button
                        type="button"
                        className="session-checkpoint-result-close"
                        aria-label={t("checkpoints.dismissResult")}
                        onClick={onDismiss}
                    >
                        <X size={12} aria-hidden="true" />
                    </button>
                )}
            </div>
            {!undone && hasPartial && (
                <ul className="session-checkpoint-result-files">
                    {displayedResult.failed.map((failure) => (
                        <li
                            className="session-checkpoint-result-failed"
                            key={`f-${failure.path}`}
                            title={failure.reason}
                        >
                            {relativeCheckpointPath(failure.path, workspaceCwd)}
                        </li>
                    ))}
                    {skipped.map((conflict) => (
                        <li key={`c-${conflict.path}`} title={conflict.reason}>
                            {relativeCheckpointPath(conflict.path, workspaceCwd)}
                        </li>
                    ))}
                </ul>
            )}
            {!undone && skipped.length > 0 && (
                <p className="session-checkpoint-result-hint">
                    {t("checkpoints.resultSkippedHint")}
                </p>
            )}
            {!undone && result.protectionId && (
                <div className="session-checkpoint-result-actions">
                    <Button
                        size="sm"
                        variant="ghost"
                        disabled={runInFlight || restoringId !== null}
                        onClick={onUndo}
                    >
                        <RotateCcwClock size={12} aria-hidden="true" />
                        {t("checkpoints.undoRestore")}
                    </Button>
                </div>
            )}
        </div>
    );
}
