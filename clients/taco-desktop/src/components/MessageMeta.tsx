/**
 * MessageMeta — timestamp + copy footer rendered by caller only on turn-closing messages (isLastInTurn && !isTurnInProgress).
 * text copied is raw markdown source for assistant rows and plain text for user rows (callers pass m.text from UiMessage).
 */

import type { CheckpointEntry } from "@taco-ai/protocol";
import { Quote, RotateCcw } from "lucide-react";
import { useState } from "react";
import { useNow } from "../hooks/useNow";
import { useT, useUiLanguage } from "../i18n/useI18n";
import { formatRelativeTime } from "../lib/relativeTime";
import { ConfirmModal } from "./ConfirmModal";
import { CopyButton } from "./ui/CopyButton";

export interface MessageMetaProps {
    /** Epoch ms for the row's timestamp. */
    ts: number;
    /** Text shipped to the clipboard on copy. */
    text: string;
    /** Quote this message into the composer. */
    onQuote?: () => void;
    checkpoint?: CheckpointEntry;
    onRestoreCheckpoint?: (
        checkpointId: string,
    ) => Promise<{ ok: true; protectionId?: string } | { ok: false; reason: string }>;
}

export function MessageMeta({
    ts,
    text,
    onQuote,
    checkpoint,
    onRestoreCheckpoint,
}: MessageMetaProps) {
    const { t } = useT();
    const lng = useUiLanguage();
    const nowMs = useNow();
    const [confirmOpen, setConfirmOpen] = useState(false);
    const [busy, setBusy] = useState(false);
    const canRestore = Boolean(checkpoint && onRestoreCheckpoint && checkpoint.files.length > 0);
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
                        <Quote size={12} aria-hidden="true" />
                    </button>
                )}
                {canRestore && checkpoint && onRestoreCheckpoint && (
                    <button
                        type="button"
                        className="message-meta__checkpoint"
                        disabled={busy}
                        onClick={() => setConfirmOpen(true)}
                        title={t("message.undoEdits")}
                    >
                        <RotateCcw size={12} aria-hidden="true" />
                        {t("message.filesChanged", { count: checkpoint.files.length })}
                    </button>
                )}
            </div>
            <ConfirmModal
                open={confirmOpen}
                title={t("message.undoEditsTitle")}
                message={t("message.undoEditsMessage", { count: checkpoint?.files.length ?? 0 })}
                confirmLabel={t("message.confirmUndoEdits")}
                cancelLabel={t("message.cancelUndoEdits")}
                onCancel={() => setConfirmOpen(false)}
                onConfirm={() => {
                    if (!checkpoint || !onRestoreCheckpoint) return;
                    setBusy(true);
                    setConfirmOpen(false);
                    void onRestoreCheckpoint(checkpoint.id).finally(() => setBusy(false));
                }}
            />
        </>
    );
}
