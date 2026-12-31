/**
 * MessageMeta — timestamp + copy footer rendered by caller only on turn-closing messages (isLastInTurn && !isTurnInProgress).
 * text copied is raw markdown source for assistant rows and plain text for user rows (callers pass m.text from UiMessage).
 */

import type { CheckpointEntry } from "@taco-ai/protocol";
import { GitFork, RefreshCw, Reply, RotateCcw } from "lucide-react";
import type { UseCheckpointsPaneResult } from "../hooks/useCheckpointsPane";
import { useNow } from "../hooks/useNow";
import { useT, useUiLanguage } from "../i18n/useI18n";
import { formatRelativeTime } from "../lib/relativeTime";
import {
    CheckpointRestoreDialog,
    CheckpointRestoreResultCard,
    useCheckpointRestore,
} from "./CheckpointRestoreFlow";
import { CopyButton } from "./ui/CopyButton";

export interface MessageMetaProps {
    /** Epoch ms for the row's timestamp. */
    ts: number;
    /** Text shipped to the clipboard for assistant markdown and user plain text. */
    text: string;
    /** Quote this message into the composer. */
    onQuote?: () => void;
    /** Fork a new session from this message. */
    onFork?: () => void;
    /** Disable the fork control while a fork request is in flight. */
    forking?: boolean;
    /** Retry the failed or aborted trailing turn. */
    onRetry?: () => void;
    /** Disable the retry control while a retry submission is in flight. */
    retrying?: boolean;
    checkpoint?: CheckpointEntry;
    onRestoreCheckpoint?: UseCheckpointsPaneResult["restore"];
    checkpointRestoringId?: string | null;
    runInFlight?: boolean;
    workspaceCwd?: string;
}

export function MessageMeta({
    ts,
    text,
    onQuote,
    onFork,
    forking = false,
    onRetry,
    retrying = false,
    checkpoint,
    onRestoreCheckpoint,
    checkpointRestoringId = null,
    runInFlight = false,
    workspaceCwd = "",
}: MessageMetaProps) {
    const { t } = useT();
    const lng = useUiLanguage();
    const nowMs = useNow();
    const restoreFlow = useCheckpointRestore(
        onRestoreCheckpoint,
        checkpointRestoringId,
        runInFlight,
    );
    const canRestore = Boolean(checkpoint && onRestoreCheckpoint && checkpoint.files.length > 0);
    const result = checkpoint ? restoreFlow.results[checkpoint.id] : undefined;
    return (
        <>
            <div className="message-meta">
                <time className="message-meta__time" dateTime={new Date(ts).toISOString()}>
                    {formatRelativeTime(ts, lng, nowMs)}
                </time>
                <CopyButton
                    value={text}
                    className="message-meta__copy"
                    labels={{
                        idle: t("message.copy"),
                        copied: t("message.copied"),
                        failed: t("message.copyFailed"),
                    }}
                />
                {onQuote && (
                    <button
                        type="button"
                        className="message-meta__quote"
                        onClick={onQuote}
                        aria-label={t("message.quoteAction")}
                        title={t("message.quoteAction")}
                    >
                        <Reply size={13} strokeWidth={1.6} aria-hidden="true" />
                    </button>
                )}
                {onFork && (
                    <button
                        type="button"
                        className="message-meta__fork"
                        onClick={onFork}
                        disabled={forking}
                        aria-label={t("message.forkAction")}
                        title={t("message.forkAction")}
                    >
                        <GitFork size={12} aria-hidden="true" />
                    </button>
                )}
                {onRetry && (
                    <button
                        type="button"
                        className="message-meta__retry"
                        onClick={onRetry}
                        disabled={retrying}
                        aria-label={t("message.retryAction")}
                        title={t("message.retryAction")}
                    >
                        <RefreshCw size={12} aria-hidden="true" />
                    </button>
                )}
                {canRestore && checkpoint && onRestoreCheckpoint && (
                    <button
                        type="button"
                        className="message-meta__checkpoint"
                        disabled={runInFlight || checkpointRestoringId !== null}
                        onClick={() => restoreFlow.requestRestore(checkpoint)}
                        title={
                            runInFlight
                                ? t("checkpoints.restoreWhileRunning")
                                : t("message.undoEdits")
                        }
                    >
                        <RotateCcw size={12} aria-hidden="true" />
                        {t("message.filesChanged", { count: checkpoint.files.length })}
                    </button>
                )}
            </div>
            {checkpoint && result && (
                <CheckpointRestoreResultCard
                    record={result}
                    workspaceCwd={workspaceCwd}
                    runInFlight={runInFlight}
                    restoringId={checkpointRestoringId}
                    onUndo={() => restoreFlow.undoRestore(checkpoint.id)}
                    onDismiss={() => restoreFlow.dismissResult(checkpoint.id)}
                />
            )}
            {checkpoint && restoreFlow.errors[checkpoint.id] && (
                <p className="session-checkpoint-error" role="alert">
                    {restoreFlow.errors[checkpoint.id]}
                </p>
            )}
            <CheckpointRestoreDialog
                controller={restoreFlow}
                workspaceCwd={workspaceCwd}
                runInFlight={runInFlight}
                restoringId={checkpointRestoringId}
            />
        </>
    );
}
