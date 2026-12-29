/**
 * ChatComposer — isolated composer leaf for `ChatPane`.
 *
 * ConnectedChatComposer subscribes to ConversationDrafts directly so keystrokes,
 * attachment staging, and quote edits never re-render App, AppChatStage, or the
 * message transcript above it. ControlledChatComposer stays available for tests
 * that drive draft props directly.
 */

import type { MessageQuoteInput, ThinkingLevel } from "@taco-ai/protocol";
import { BOT_CWD_PREFIX } from "@taco-ai/protocol";
import { Paperclip } from "lucide-react";
import type { Dispatch, ReactNode, RefObject, SetStateAction } from "react";
import { useId, useLayoutEffect, useRef, useState } from "react";
import { CommandPermissionModeSelector } from "../components/CommandPermissionModeSelector";
import { ContextIndicator } from "../components/ContextIndicator";
import { ComposerAttachments, ComposerDropHint } from "../components/composer/ComposerAttachments";
import { ComposerSendButton } from "../components/composer/ComposerSendButton";
import { QuoteBar } from "../components/composer/QuoteBar";
import { ModelMenu } from "../components/settings/ModelMenu";
import type { ModelOption, ModelSelection } from "../components/settings/ModelPicker";
import { Button } from "../components/ui/Button";
import { WorkspaceGitStatus } from "../components/WorkspaceGitStatus";
import { useAttachments } from "../hooks/primitives/useAttachments";
import { useConversationDrafts } from "../hooks/useConversationDrafts";
import { useT } from "../i18n/useI18n";
import { ATTACHMENT_MAX_COUNT, type StagedAttachment, type StageFn } from "../lib/attachments";
import type { QueuedUiItem } from "../lib/chat/chatUtils";
import type {
    ConversationDrafts,
    ConversationTarget,
    DraftSubmission,
} from "../lib/chat/conversationDrafts";
import type { TacoClient } from "../lib/clients/tacoClient";
import { defaultThinkingLevelForNewSession, getGlobalConfig } from "../lib/globalConfig";
import type { ChatPaneProps } from "./ChatPane";

export interface ComposerRecoveryItem {
    readonly id: number;
    readonly input: string;
    readonly uncertain?: boolean;
}

interface ChatComposerSharedProps {
    client: TacoClient;
    notify?: (message: string) => void;
    workspaceCwd?: string;
    activeSessionId?: string;
    hasWorkspace: boolean;
    isIm?: boolean;
    isEmptyChat: boolean;
    loadingSession: boolean;
    composerLocked: boolean;
    busy: boolean;
    runInFlight: boolean;
    compacting: boolean;
    queuedItems: QueuedUiItem[];
    onInterruptAndSendQueued?: (entryIds: readonly string[]) => Promise<void>;
    onStageAttachment: StageFn;
    onAbort: () => void;
    onBeforeSend?: () => void;
    activeLevel: ThinkingLevel | null;
    onLevelChange: (next: ThinkingLevel) => void;
    activeModel: ModelSelection | null;
    onModelChange: (next: ModelSelection) => void;
    modelOptions: ModelOption[];
    onRefreshModels?: () => void;
    contextIndicator: ChatPaneProps["contextIndicator"];
    textareaRef: RefObject<HTMLTextAreaElement | null>;
    worktreePicker?: ReactNode;
    /** Status notices placed between the steer batch bar and draft recovery banners. */
    afterSteerNotices?: ReactNode;
}

export interface ChatComposerViewProps extends ChatComposerSharedProps {
    input: string;
    attachments: StagedAttachment[];
    quotes: MessageQuoteInput[];
    onInputChange: (next: string) => void;
    onAttachmentsChange: Dispatch<SetStateAction<StagedAttachment[]>>;
    onQuotesChange?: Dispatch<SetStateAction<MessageQuoteInput[]>>;
    recoveries?: readonly ComposerRecoveryItem[];
    onRecoverDraft?: (id: number) => void;
    onDismissRecovery?: (id: number) => void;
    onSend: () => void;
    onEnter: () => void;
}

export function ChatComposerView(props: ChatComposerViewProps) {
    const {
        client,
        notify,
        workspaceCwd,
        activeSessionId,
        hasWorkspace,
        isIm,
        isEmptyChat,
        loadingSession,
        composerLocked,
        busy,
        runInFlight,
        compacting,
        queuedItems,
        onInterruptAndSendQueued,
        onStageAttachment,
        onAbort,
        onBeforeSend,
        activeLevel,
        onLevelChange,
        activeModel,
        onModelChange,
        modelOptions,
        onRefreshModels,
        contextIndicator,
        textareaRef,
        worktreePicker,
        afterSteerNotices,
        input,
        attachments,
        quotes,
        onInputChange,
        onAttachmentsChange,
        onQuotesChange,
        recoveries,
        onRecoverDraft,
        onDismissRecovery,
        onSend,
        onEnter,
    } = props;
    const { t } = useT();
    const { pick, handlePaste, removeAttachment, dragging } = useAttachments(
        attachments,
        onAttachmentsChange,
        onStageAttachment,
        hasWorkspace && !compacting && !loadingSession,
    );

    const canSend =
        !composerLocked && (input.trim().length > 0 || attachments.length > 0 || quotes.length > 0);
    const showRunning = runInFlight && !loadingSession;
    const showInterrupt = showRunning && !composerLocked;
    const steerItems = queuedItems.filter((item) => item.kind === "steer");
    const showSteerBatch = showInterrupt && steerItems.length > 0;
    const batchTarget = JSON.stringify([workspaceCwd, activeSessionId]);
    const inFlightBatches = useRef(new Set<string>());
    const [pendingBatches, setPendingBatches] = useState<ReadonlySet<string>>(new Set());
    const batchPending = pendingBatches.has(batchTarget);
    const canSendBatch =
        showSteerBatch && !!onInterruptAndSendQueued && !steerItems.some((item) => item.optimistic);
    const batchReady = canSendBatch && !batchPending;
    const showSteerHint = batchReady && !canSend;
    const steerHintId = useId();

    async function interruptAndSendBatch() {
        if (!canSendBatch || !onInterruptAndSendQueued || inFlightBatches.current.has(batchTarget))
            return;
        inFlightBatches.current.add(batchTarget);
        setPendingBatches(new Set(inFlightBatches.current));
        try {
            await onInterruptAndSendQueued(steerItems.map((item) => item.id));
        } finally {
            inFlightBatches.current.delete(batchTarget);
            setPendingBatches(new Set(inFlightBatches.current));
        }
    }

    const composerSendsBatch =
        !composerLocked &&
        !canSend &&
        (batchPending || (showSteerBatch && !!onInterruptAndSendQueued));
    const showComposerStop =
        !loadingSession && (compacting || (busy && !canSend && !composerSendsBatch));
    const sendActionLabel = t(
        showComposerStop
            ? "input.stop"
            : composerSendsBatch
              ? "input.interruptAndSend"
              : showInterrupt
                ? "input.sendSteer"
                : "input.send",
    );

    function submitDraft(submit: () => void) {
        // Reset before React renders to avoid a one-frame multiline flicker.
        const el = textareaRef.current;
        if (el) el.style.height = "auto";
        onBeforeSend?.();
        submit();
    }

    // Sync textarea height and scrollbar visibility whenever draft text changes
    // (typing, session switch, fork seeding, recovery, abort-restore, or send clear).
    // biome-ignore lint/correctness/useExhaustiveDependencies: textareaRef is stable; input changes the textarea content and scrollHeight.
    useLayoutEffect(() => {
        const el = textareaRef.current;
        if (!el) return;
        el.style.height = "auto";
        el.style.height = `${el.scrollHeight}px`;
        // +1px guard against sub-pixel jitter when comparing scrollHeight vs clientHeight
        const overflowing = el.scrollHeight > el.clientHeight + 1;
        el.style.overflowY = overflowing ? "auto" : "hidden";
    }, [input]);

    return (
        <>
            {showSteerBatch && (
                <div className="input-steer-actions">
                    {showSteerHint && (
                        <p className="input-steer-hint" id={steerHintId}>
                            {t("input.steerHint")}
                        </p>
                    )}
                    {!onInterruptAndSendQueued && (
                        <p className="input-steer-hint">{t("input.steerUnavailable")}</p>
                    )}
                    <Button
                        variant="ghost"
                        className="input-steer-button"
                        size="sm"
                        disabled={!canSendBatch}
                        loading={batchPending}
                        onClick={() => void interruptAndSendBatch()}
                    >
                        {t("input.interruptAndSendQueued")}
                    </Button>
                </div>
            )}
            {afterSteerNotices}
            {recoveries?.map((item) => (
                <div key={item.id} className="input-status input-status--recovery" role="status">
                    <span>{t(item.uncertain ? "input.deliveryUnknown" : "input.unsentDraft")}</span>
                    <div className="input-status__actions">
                        <Button variant="ghost" size="sm" onClick={() => onRecoverDraft?.(item.id)}>
                            {t("input.recoverDraft")}
                        </Button>
                        {onDismissRecovery && (
                            <Button
                                variant="ghost"
                                size="sm"
                                onClick={() => onDismissRecovery(item.id)}
                            >
                                {t("input.dismissRecovery")}
                            </Button>
                        )}
                    </div>
                </div>
            ))}
            <div className="composer-dock">
                <div className="composer-input-stack">
                    <div className="input-card">
                        <ComposerDropHint dragging={dragging} />
                        <QuoteBar
                            quotes={quotes}
                            disabled={composerLocked}
                            onRemove={
                                onQuotesChange
                                    ? (i) =>
                                          onQuotesChange((prev) =>
                                              prev.filter((_, idx) => idx !== i),
                                          )
                                    : undefined
                            }
                        />
                        <ComposerAttachments
                            attachments={attachments}
                            disabled={composerLocked}
                            onRemove={removeAttachment}
                        />
                        <textarea
                            ref={textareaRef}
                            rows={1}
                            value={input}
                            onChange={(e) => onInputChange(e.target.value)}
                            onPaste={handlePaste}
                            disabled={composerLocked}
                            aria-describedby={showSteerHint ? steerHintId : undefined}
                            onKeyDown={(e) => {
                                // While an IME composition (CJK) is active, Enter confirms a candidate, not a submit.
                                // keyCode === 229 is a WebKit legacy fallback for older versions.
                                if (e.nativeEvent.isComposing || e.keyCode === 229) return;
                                if (e.key === "Enter" && !e.shiftKey) {
                                    e.preventDefault();
                                    if (canSend) {
                                        submitDraft(onEnter);
                                    } else if (!e.repeat) {
                                        void interruptAndSendBatch();
                                    }
                                }
                            }}
                            placeholder={
                                compacting
                                    ? t("input.placeholderCompacting")
                                    : showInterrupt
                                      ? t("input.placeholderRunning")
                                      : t("input.placeholderIdle")
                            }
                        />
                        <div className="input-controls">
                            <button
                                type="button"
                                className="prompt-button attach"
                                aria-label={t("input.attachFiles")}
                                title={t("input.attachFiles")}
                                onClick={() => void pick()}
                                // Unlocked during a run: steer carries attachments too.
                                // Compaction still locks — its handler refuses new input
                                // until the compaction settles.
                                disabled={
                                    composerLocked || attachments.length >= ATTACHMENT_MAX_COUNT
                                }
                            >
                                <Paperclip size={16} aria-hidden="true" />
                            </button>
                            {activeModel && (
                                <ModelMenu
                                    value={activeModel}
                                    options={modelOptions}
                                    onModelChange={onModelChange}
                                    thinkingValue={
                                        activeLevel ??
                                        defaultThinkingLevelForNewSession(getGlobalConfig().global)
                                    }
                                    onThinkingChange={onLevelChange}
                                    // Model and thinking level are per-session settings:
                                    // while another session opens, `ws` is still the old one.
                                    disabled={busy || loadingSession}
                                    pendingNote={busy}
                                    onOpen={onRefreshModels}
                                    compact
                                />
                            )}
                            <CommandPermissionModeSelector client={client} />
                            <div className="input-right">
                                {!isEmptyChat && (
                                    <ContextIndicator
                                        info={contextIndicator.info}
                                        loading={contextIndicator.loading}
                                        compacting={contextIndicator.compacting}
                                        threshold={contextIndicator.threshold}
                                        onCompact={contextIndicator.onCompact}
                                        sessionBusy={contextIndicator.sessionBusy}
                                        className="input-context-indicator"
                                    />
                                )}
                                <ComposerSendButton
                                    mode={showComposerStop ? "stop" : "send"}
                                    label={sendActionLabel}
                                    onClick={
                                        showComposerStop
                                            ? onAbort
                                            : composerSendsBatch
                                              ? () => void interruptAndSendBatch()
                                              : () => submitDraft(onSend)
                                    }
                                    disabled={!showComposerStop && !canSend && !batchReady}
                                />
                            </div>
                        </div>
                    </div>
                </div>
                {workspaceCwd && !isIm && !workspaceCwd.startsWith(BOT_CWD_PREFIX) && (
                    <WorkspaceGitStatus
                        key={workspaceCwd}
                        client={client}
                        cwd={workspaceCwd}
                        notify={notify}
                        worktreePicker={worktreePicker}
                    />
                )}
            </div>
        </>
    );
}

export interface ConnectedChatComposerProps extends ChatComposerSharedProps {
    draftStore: ConversationDrafts;
    composerTarget: ConversationTarget | null;
    onSubmitDraft: (snapshot: DraftSubmission) => Promise<void>;
}

export function ConnectedChatComposer(props: ConnectedChatComposerProps) {
    const { draftStore, composerTarget, onSubmitDraft, ...shared } = props;
    const drafts = useConversationDrafts(composerTarget, null, draftStore);

    const submit = () => {
        const snapshot = drafts.beginSubmission();
        if (
            !snapshot ||
            (!snapshot.input.trim() &&
                snapshot.attachments.length === 0 &&
                snapshot.quotes.length === 0)
        ) {
            if (snapshot) drafts.completeSubmission(snapshot, false);
            return;
        }
        drafts.setInput("");
        drafts.setAttachments([]);
        drafts.setQuotes([]);
        void onSubmitDraft(snapshot);
    };

    return (
        <ChatComposerView
            {...shared}
            input={drafts.input}
            attachments={drafts.attachments}
            quotes={drafts.quotes}
            onInputChange={drafts.setInput}
            onAttachmentsChange={drafts.setAttachments}
            onQuotesChange={drafts.setQuotes}
            recoveries={drafts.recoveries}
            onRecoverDraft={drafts.recoverSubmission}
            onDismissRecovery={drafts.dismissRecovery}
            onSend={submit}
            onEnter={submit}
        />
    );
}
