/**
 * ChatPane — top session-info bar + message stream (messages map + ThinkingBlock)
 * + bottom input. Pure view: takes WorkspaceState and send/thinking callbacks.
 * Holds no business state (the parent owns the controlled textarea value).
 * Message rendering, attachment logic, model menu and thinking slider live in
 * their own modules; this file keeps only the layout shell.
 */

import type {
    CheckpointEntry,
    CommandPermissionScope,
    MessageQuoteInput,
    SessionContextInfoResult,
    ThinkingLevel,
} from "@taco-ai/protocol";
import { BOT_CWD_PREFIX } from "@taco-ai/protocol";
import { ArrowUp, Paperclip, Square, X } from "lucide-react";
import type { Dispatch, ReactNode, RefObject, SetStateAction } from "react";
import { useCallback, useEffect, useId, useRef, useState } from "react";
import { AttachmentChip } from "../components/AttachmentChip";
import { CommandPermissionModeSelector } from "../components/CommandPermissionModeSelector";
import { ContextIndicator } from "../components/ContextIndicator";
import { EmptyChatState } from "../components/EmptyChatState";
import { Message } from "../components/Message";
import { QueueBar } from "../components/QueueBar";
import { SessionInfo } from "../components/SessionInfo";
import { ModelMenu } from "../components/settings/ModelMenu";
import type { ModelOption, ModelSelection } from "../components/settings/ModelPicker";
import { UserMessageGuide } from "../components/UserMessageGuide";
import { Button } from "../components/ui/Button";
import { WorkspaceGitStatus } from "../components/WorkspaceGitStatus";
import { useAttachments } from "../hooks/primitives/useAttachments";
import { useDelayedFlag } from "../hooks/primitives/useDelayedFlag";
import { useStickToBottom } from "../hooks/primitives/useStickToBottom";
import type { UseCheckpointsPaneResult } from "../hooks/useCheckpointsPane";
import { useMessageNavigation } from "../hooks/useMessageNavigation";
import { useMessageWindow } from "../hooks/useMessageWindow";
import { useStableUserMessageGuide } from "../hooks/useStableUserMessageGuide";
import type { WorkspaceState } from "../hooks/useWorkspaces";
import { useT } from "../i18n/useI18n";
import { ATTACHMENT_MAX_COUNT, type StagedAttachment, type StageFn } from "../lib/attachments";
import type { QueuedUiItem, UiMessage } from "../lib/chat/chatUtils";
import {
    checkpointForMessage,
    findQuotedMessageIndex,
    isLastInTurn,
    isTurnInProgress,
} from "../lib/chat/chatUtils";
import { getSessionState } from "../lib/chat/sessionState";
import type { TacoClient } from "../lib/clients/tacoClient";
import { defaultThinkingLevelForNewSession, getGlobalConfig } from "../lib/globalConfig";

export interface ChatPaneProps {
    /** External request (e.g. checkpoint anchor) to jump to a message via native navigation. */
    messageJumpRequest?: { id: string; onSettled: (found: boolean) => void } | null;
    client: TacoClient;
    notify?: (message: string) => void;
    ws: WorkspaceState | undefined;
    checkpoints: CheckpointEntry[];
    onRestoreCheckpoint: UseCheckpointsPaneResult["restore"];
    checkpointsRestoringId?: string | null;
    input: string;
    attachments: StagedAttachment[];
    quotes?: MessageQuoteInput[];
    /** Stage a file against the active workspace; resolves with the id a prompt sends back. */
    onStageAttachment: StageFn;
    /**
     * The active session is running or background agent-tool cards are streaming.
     */
    busy: boolean;
    /**
     * The active session has a turn in flight (run_start without its run_end).
     * Unlocks the composer: Enter / the send button deliver the text as an
     * in-run steer instead of starting a new turn.
     */
    runInFlight: boolean;
    /** Not-yet-consumed steer/followUp entries for the active session (QueueBar). */
    queuedItems: QueuedUiItem[];
    /** Cancel one queued entry (QueueBar row cancel button). */
    onCancelQueued: (item: QueuedUiItem) => void;
    onInterruptAndSendQueued?: (entryIds: readonly string[]) => Promise<void>;
    /**
     * Backend auto-compaction in progress (compaction_started push received, finished not yet).
     * Disables input/Enter submit during compaction and shows a "compacting" badge — paired with
     * the server-side `awaitCompactionEnd` so users never hit pi's AgentHarnessError("busy").
     */
    compacting: boolean;
    contextIndicator: {
        info: SessionContextInfoResult | null;
        loading: boolean;
        compacting?: boolean;
        threshold?: number;
        onCompact?: () => void;
        sessionBusy?: boolean;
    };
    onInputChange: (next: string) => void;
    onAttachmentsChange: Dispatch<SetStateAction<StagedAttachment[]>>;
    onQuotesChange?: Dispatch<SetStateAction<MessageQuoteInput[]>>;
    recoveries?: readonly {
        readonly id: number;
        readonly input: string;
        readonly uncertain?: boolean;
    }[];
    onRecoverDraft?: (id: number) => void;
    onDismissRecovery?: (id: number) => void;
    onSend: () => void;
    onAbort: () => void;
    onEnter: () => void;
    activeLevel: ThinkingLevel | null;
    onLevelChange: (next: ThinkingLevel) => void;
    activeModel: ModelSelection | null;
    onModelChange: (next: ModelSelection) => void;
    modelOptions: ModelOption[];
    /** Force-refresh the model list when the menu opens. */
    onRefreshModels?: () => void;
    textareaRef: RefObject<HTMLTextAreaElement | null>;
    onCopySessionId: (sid: string) => void;
    copiedSessionId: string | null;
    onCommandPermission: (
        requestId: string,
        approved: boolean,
        scope: CommandPermissionScope,
    ) => void;
    /** Show / hide the file-tree drawer — surfaced as a button on the
     *  session-info bar. Suppressed for IM conversations by the caller. */
    onToggleFiles?: () => void;
    filesOpen?: boolean;
    onToggleCheckpoints?: () => void;
    checkpointsOpen?: boolean;
    /** Show / hide the task panel — surfaced as a button on the
     *  session-info bar. */
    onToggleTasks?: () => void;
    tasksOpen?: boolean;
    /** Show / hide the subagent panel — surfaced as a button on the
     *  session-info bar. */
    onToggleSubagents?: () => void;
    subagentsOpen?: boolean;
    subagentDot?: "none" | "idle" | "active";
    onToggleBotConfig?: () => void;
    botConfigOpen?: boolean;
    /** Start a new session — same action as the topbar "new chat" chip. */
    onNewSession?: () => void;
    /** Disable the new-session button (no workspace / IM conversation). */
    newSessionDisabled?: boolean;
    /** When true, suppress the file-tree button (no filesystem to browse). */
    isIm?: boolean;
    /** Opaque floating overlay anchored above the input footer (currently the
     *  LLM dump dock). Composed by the caller; the pane only places it. */
    llmDumpDock?: ReactNode;
    /** Current workspace/channel identity shown in SessionInfo. */
    workspaceContext?: ReactNode;
    worktreePicker?: ReactNode;
    /** Optional flat sub-bar rendered immediately beneath SessionInfo (e.g. bot DM / peer tasks tabs). */
    topSubBar?: ReactNode;
}

/** Stable fallback so the message window's callbacks don't churn with no workspace. */
const EMPTY_MESSAGES: UiMessage[] = [];

/**
 * How long a session may take to open before the skeleton appears. Most opens
 * land inside this, and swapping straight to the conversation reads better
 * than a placeholder that flashes for a few frames.
 */
const SKELETON_DELAY_MS = 150;

/** Skeleton turns per estimated message (a turn is roughly a prompt plus a few rows), clamped. */
const SKELETON_MESSAGES_PER_TURN = 4;
const SKELETON_MIN_TURNS = 1;
const SKELETON_MAX_TURNS = 6;

/** Bar widths for successive assistant blocks, so stacked turns don't look stamped. */
const ASSISTANT_LINE_SETS = [
    ["100%", "92%", "64%"],
    ["100%", "78%"],
    ["96%", "100%", "88%", "52%"],
] as const;
const USER_WIDTHS = ["42%", "28%", "56%"] as const;

/** Turns to sketch for a session of `messageCount` messages; unknown sizes get a mid-size sketch. */
function skeletonTurns(messageCount: number | undefined): number {
    if (messageCount === undefined) return 3;
    const turns = Math.ceil(messageCount / SKELETON_MESSAGES_PER_TURN);
    return Math.min(SKELETON_MAX_TURNS, Math.max(SKELETON_MIN_TURNS, turns));
}

/**
 * Loading placeholder for the message column, shaped like the real stream:
 * the user rows reuse `.message.user`, the assistant rows `.message.assistant`
 * with markdown-sized text lines, so the skeleton matches the conversation's
 * insets, radii and fills in both themes.
 *
 * Its height need not match the real conversation: the history replaces it
 * wholesale and stick-to-bottom snaps before that frame paints.
 */
function ChatSkeleton({ turns, label }: { turns: number; label: string }) {
    return (
        <div className="chat-skeleton" role="status" aria-label={label}>
            {Array.from({ length: turns }, (_, i) => {
                const lines = ASSISTANT_LINE_SETS[i % ASSISTANT_LINE_SETS.length] ?? [];
                return (
                    <div key={i} className="chat-skeleton__turn" aria-hidden="true">
                        <div
                            className="message user chat-skeleton__user"
                            style={{ width: USER_WIDTHS[i % USER_WIDTHS.length] }}
                        >
                            <span className="chat-skeleton__line" />
                        </div>
                        <div className="message assistant chat-skeleton__assistant">
                            {lines.map((width, j) => (
                                <span key={j} className="chat-skeleton__line" style={{ width }} />
                            ))}
                        </div>
                    </div>
                );
            })}
        </div>
    );
}

export function ChatPane(props: ChatPaneProps) {
    const {
        messageJumpRequest = null,
        ws,
        checkpoints = [],
        onRestoreCheckpoint,
        checkpointsRestoringId = null,
        input,
        attachments,
        quotes = [],
        onStageAttachment,
        busy,
        runInFlight,
        queuedItems,
        onCancelQueued,
        onInterruptAndSendQueued,
        compacting,
        contextIndicator,
        onInputChange,
        onAttachmentsChange,
        onQuotesChange,
        onSend,
        onAbort,
        onEnter,
        activeLevel,
        onLevelChange,
        activeModel,
        onModelChange,
        modelOptions,
        onRefreshModels,
        textareaRef,
        onCopySessionId,
        copiedSessionId,
        onCommandPermission,
        onToggleFiles,
        filesOpen,
        onToggleCheckpoints,
        checkpointsOpen,
        onToggleTasks,
        tasksOpen,
        onToggleSubagents,
        subagentsOpen,
        subagentDot,
        onNewSession,
        newSessionDisabled,
        isIm,
        llmDumpDock,
    } = props;
    // Another session is opening: `ws` still holds the previous one, so sends,
    // stop and the run indicator would all target the wrong session.
    const loadingSession = ws?.loadingSessionId !== undefined;
    const { pick, handlePaste, removeAttachment, dragging } = useAttachments(
        attachments,
        onAttachmentsChange,
        onStageAttachment,
        Boolean(ws) && !compacting && !loadingSession,
    );
    const { t } = useT();

    // Loading displays the previous transcript until target hydration completes;
    // lock its controls so they cannot operate on the new target prematurely.
    const composerLocked = !ws || compacting || loadingSession;
    // Until the delay passes, the previous conversation stays up (with the
    // composer locked above); the skeleton only replaces it for slow opens.
    const showSkeleton = useDelayedFlag(loadingSession, SKELETON_DELAY_MS);
    const session = ws?.activeSession ? getSessionState(ws, ws.activeSession) : undefined;
    const showSyncRecovering = useDelayedFlag(
        !loadingSession && session?.sync === "recovering",
        300,
    );
    const syncNotice = loadingSession
        ? null
        : session?.sync === "incomplete"
          ? "input.stateSyncIncomplete"
          : showSyncRecovering
            ? "input.stateSyncRecovering"
            : session?.sync === "current" &&
                session.historyLoaded &&
                session.execution === "unknown"
              ? "input.executionUnknown"
              : null;
    const loadingMeta = loadingSession
        ? ws?.sessions.find((s) => s.id === ws.loadingSessionId)
        : undefined;
    const canSend =
        !composerLocked && (input.trim().length > 0 || attachments.length > 0 || quotes.length > 0);
    const showRunning = runInFlight && !loadingSession;
    const showInterrupt = showRunning && !composerLocked;
    const steerItems = queuedItems.filter((item) => item.kind === "steer");
    const showSteerBatch = showInterrupt && steerItems.length > 0;
    const batchTarget = JSON.stringify([ws?.cwd, ws?.activeSession]);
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
        submit();
    }
    const messages = session?.messages ?? EMPTY_MESSAGES;
    // Fresh chat (no messages yet) — covers both a brand-new session and one
    // that was just created via "New chat" but never prompted.
    const isEmptyChat = messages.length === 0;

    // Auto-follow lives on the <main> ChatPane renders itself, so the
    // observers go away with it on a tab switch (see useStickToBottom).
    const mainRef = useRef<HTMLDivElement | null>(null);
    // Keyed on what is shown: ChatPane stays mounted across session switches,
    // and a conversation opened after scrolling up in another must still
    // start at its bottom. The skeleton is a key of its own so the history
    // that replaces it snaps again, before that frame paints.
    const { pin, unpin } = useStickToBottom(
        mainRef,
        showSkeleton ? `loading:${ws?.loadingSessionId}` : ws?.activeSession,
    );
    const {
        start: windowStart,
        showEarlier,
        revealTo,
    } = useMessageWindow(messages, ws?.activeSession, mainRef);

    // The guide indexes the loaded window's user messages, so it grows upward
    // with the render window instead of carrying the whole session.
    const { entries: guideEntries, total: guideTotal } = useStableUserMessageGuide(
        messages,
        windowStart,
    );
    // The rail belongs to a real conversation: the skeleton and the empty chat
    // have no user messages to index.
    const guideEnabled = !showSkeleton && !isEmptyChat;
    // The navigation hook lives here, not above: it observes the chat's scroll
    // container, which only exists once this pane has mounted.
    const { activeId, highlightedId, navigate } = useMessageNavigation({
        scrollRef: mainRef,
        sessionId: ws?.activeSession,
        windowStart,
        enabled: guideEnabled,
        revealTo,
        unpin,
    });

    // After-send snap to bottom: an empty `input` signals a just-completed send.
    // The user may have scrolled up before sending; re-stick so the incoming
    // assistant message lands with the viewport already at the bottom.
    const prevInputRef = useRef<string>("");
    useEffect(() => {
        const prev = prevInputRef.current;
        prevInputRef.current = input;
        if (!prev || input) return;
        pin();
    }, [input, pin]);

    // Show a scrollbar only when the textarea exceeds the maximum row height;
    // otherwise hide it (WebView's default overflow:auto always reserves scrollbar width).
    // biome-ignore lint/correctness/useExhaustiveDependencies: textareaRef ref is stable; input changes the textarea content which changes scrollHeight, so the effect must re-run
    useEffect(() => {
        const el = textareaRef.current;
        if (!el) return;
        // +1px guard against sub-pixel jitter when comparing scrollHeight vs clientHeight
        const overflowing = el.scrollHeight > el.clientHeight + 1;
        el.style.overflowY = overflowing ? "auto" : "hidden";
    }, [input]);

    const handleQuoteMessage = useCallback(
        (quote: MessageQuoteInput) => {
            if (!onQuotesChange) return;
            onQuotesChange((prev) => {
                if (
                    prev.length >= 10 ||
                    prev.some(
                        (q) =>
                            q.messageId === quote.messageId &&
                            q.role === quote.role &&
                            q.text === quote.text,
                    )
                ) {
                    return prev;
                }
                return [...prev, quote];
            });
            textareaRef.current?.focus();
        },
        [onQuotesChange, textareaRef],
    );

    const messagesRef = useRef(messages);
    messagesRef.current = messages;

    const handleJumpToMessage = useCallback(
        (messageId: string): boolean => {
            const current = messagesRef.current;
            const messageIndex = findQuotedMessageIndex(current, messageId);
            if (messageIndex < 0) return false;
            const target = current[messageIndex];
            if (!target) return false;
            navigate({ id: target.id, messageIndex });
            return true;
        },
        [navigate],
    );

    const handledJumpRequestRef = useRef<ChatPaneProps["messageJumpRequest"]>(null);
    useEffect(() => {
        if (!messageJumpRequest || handledJumpRequestRef.current === messageJumpRequest) return;
        handledJumpRequestRef.current = messageJumpRequest;
        messageJumpRequest.onSettled(handleJumpToMessage(messageJumpRequest.id));
    }, [messageJumpRequest, handleJumpToMessage]);

    return (
        <div className="main-col">
            <SessionInfo
                ws={ws}
                onCopy={onCopySessionId}
                copiedSessionId={copiedSessionId}
                onToggleFiles={onToggleFiles}
                filesOpen={filesOpen}
                onToggleCheckpoints={onToggleCheckpoints}
                checkpointsOpen={checkpointsOpen}
                onToggleTasks={onToggleTasks}
                tasksOpen={tasksOpen}
                onToggleSubagents={onToggleSubagents}
                subagentsOpen={subagentsOpen}
                subagentDot={subagentDot}
                onToggleBotConfig={props.onToggleBotConfig}
                botConfigOpen={props.botConfigOpen}
                onNewSession={onNewSession}
                newSessionDisabled={newSessionDisabled}
                isIm={isIm}
                workspaceContext={props.workspaceContext}
            />
            {props.topSubBar}
            <div className="chat-scroll-host">
                <main
                    className="chat-scroll-viewport"
                    ref={mainRef}
                    aria-busy={loadingSession || undefined}
                >
                    {showSkeleton ? (
                        <ChatSkeleton
                            turns={skeletonTurns(loadingMeta?.messageCount)}
                            label={t("message.loadingSession")}
                        />
                    ) : loadingSession && !ws?.activeSession ? null : isEmptyChat ? (
                        <EmptyChatState />
                    ) : (
                        <>
                            {windowStart > 0 && (
                                <Button
                                    variant="ghost"
                                    size="sm"
                                    className="chat-show-earlier"
                                    onClick={showEarlier}
                                >
                                    {t("message.showEarlier", { count: windowStart })}
                                </Button>
                            )}
                            {messages.slice(windowStart).map((m, offset) => {
                                // Turn helpers read neighbours, so they take the
                                // absolute index into the full list.
                                const i = windowStart + offset;
                                return (
                                    <Message
                                        key={m.id}
                                        m={m}
                                        isLastInTurn={isLastInTurn(messages, i)}
                                        isTurnInProgress={isTurnInProgress(messages, i, busy)}
                                        highlighted={highlightedId === m.id}
                                        onCommandPermission={onCommandPermission}
                                        pendingPermissionRequests={ws?.pendingCommandPermissions}
                                        checkpoint={
                                            m.kind === "assistant"
                                                ? checkpointForMessage(checkpoints, m.id)
                                                : undefined
                                        }
                                        onRestoreCheckpoint={onRestoreCheckpoint}
                                        checkpointRestoringId={checkpointsRestoringId}
                                        runInFlight={runInFlight}
                                        workspaceCwd={ws?.cwd}
                                        onQuote={
                                            onQuotesChange && !composerLocked
                                                ? handleQuoteMessage
                                                : undefined
                                        }
                                        onJumpToMessage={handleJumpToMessage}
                                    />
                                );
                            })}
                        </>
                    )}
                    {showRunning && (
                        <div
                            className="run-indicator"
                            role="status"
                            aria-label={t("input.runningIndicator")}
                        >
                            <span className="run-indicator__dot" aria-hidden="true" />
                            <span className="run-indicator__dot" aria-hidden="true" />
                            <span className="run-indicator__dot" aria-hidden="true" />
                        </div>
                    )}
                    <footer className="input">
                        {/* Same column as .input-card so the banner inherits the footer's
                        padding (including the 10% reading gutter). Shown for both
                        auto and manual compact; `busy` is not a gate — background
                        agent-tool activity must not hide a parent-session compact. */}
                        {compacting && (
                            <output className="input-status">
                                <span className="input-status__dot" aria-hidden="true" />
                                <span>{t("input.compactingNotice")}</span>
                            </output>
                        )}
                        <QueueBar items={queuedItems} onCancel={onCancelQueued} />
                        {showSteerBatch && (
                            <div className="input-steer-actions">
                                {showSteerHint && (
                                    <p className="input-steer-hint" id={steerHintId}>
                                        {t("input.steerHint")}
                                    </p>
                                )}
                                {!onInterruptAndSendQueued && (
                                    <p className="input-steer-hint">
                                        {t("input.steerUnavailable")}
                                    </p>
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
                        {syncNotice && (
                            <output
                                className={
                                    syncNotice === "input.stateSyncIncomplete"
                                        ? "input-status"
                                        : "input-status input-status--neutral"
                                }
                            >
                                {t(syncNotice)}
                            </output>
                        )}
                        {!loadingSession && session?.truncated && (
                            <output className="input-status input-status--neutral">
                                {t("input.historyTruncated")}
                            </output>
                        )}
                        {props.recoveries?.map((item) => (
                            <div
                                key={item.id}
                                className="input-status input-status--recovery"
                                role="status"
                            >
                                <span>
                                    {t(
                                        item.uncertain
                                            ? "input.deliveryUnknown"
                                            : "input.unsentDraft",
                                    )}
                                </span>
                                <div className="input-status__actions">
                                    <Button
                                        variant="ghost"
                                        size="sm"
                                        onClick={() => props.onRecoverDraft?.(item.id)}
                                    >
                                        {t("input.recoverDraft")}
                                    </Button>
                                    {props.onDismissRecovery && (
                                        <Button
                                            variant="ghost"
                                            size="sm"
                                            onClick={() => props.onDismissRecovery?.(item.id)}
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
                                    {dragging && (
                                        <div className="attachment-drop-hint" aria-hidden="true">
                                            {t("input.dropFiles")}
                                        </div>
                                    )}
                                    {quotes.length > 0 && (
                                        <div className="quote-bar">
                                            {quotes.map((q, i) => (
                                                <div
                                                    key={`${q.messageId ?? "quote"}-${i}`}
                                                    className="quote-bar__item"
                                                >
                                                    <div className="quote-bar__body">
                                                        <div className="quote-bar__label">
                                                            {q.role
                                                                ? t(`message.quote.${q.role}`)
                                                                : t("message.quote.text")}
                                                        </div>
                                                        <div className="quote-bar__text">
                                                            {q.text.replace(/\s+/g, " ").trim()}
                                                        </div>
                                                    </div>
                                                    {onQuotesChange && (
                                                        <button
                                                            type="button"
                                                            className="quote-bar__remove"
                                                            aria-label={t("message.removeQuote")}
                                                            title={t("message.removeQuote")}
                                                            disabled={composerLocked}
                                                            onClick={() =>
                                                                onQuotesChange((prev) =>
                                                                    prev.filter(
                                                                        (_, idx) => idx !== i,
                                                                    ),
                                                                )
                                                            }
                                                        >
                                                            <X size={12} aria-hidden="true" />
                                                        </button>
                                                    )}
                                                </div>
                                            ))}
                                        </div>
                                    )}
                                    {attachments.length > 0 && (
                                        <div className="attachment-bar">
                                            {attachments.map((a, i) => (
                                                <AttachmentChip
                                                    key={a.id}
                                                    name={a.name}
                                                    size={a.size}
                                                    kind={a.kind}
                                                    previewUrl={a.previewUrl}
                                                    removeLabel={t("input.removeAttachment")}
                                                    removeDisabled={composerLocked}
                                                    onRemove={() => removeAttachment(i)}
                                                />
                                            ))}
                                        </div>
                                    )}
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
                                            if (e.nativeEvent.isComposing || e.keyCode === 229)
                                                return;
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
                                                composerLocked ||
                                                attachments.length >= ATTACHMENT_MAX_COUNT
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
                                                    defaultThinkingLevelForNewSession(
                                                        getGlobalConfig().global,
                                                    )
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
                                        <CommandPermissionModeSelector client={props.client} />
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
                                            <button
                                                type="button"
                                                className={`prompt-button send-toggle ${showComposerStop ? "stop" : "send"}`}
                                                aria-label={sendActionLabel}
                                                title={sendActionLabel}
                                                onClick={
                                                    showComposerStop
                                                        ? onAbort
                                                        : composerSendsBatch
                                                          ? () => void interruptAndSendBatch()
                                                          : () => submitDraft(onSend)
                                                }
                                                disabled={
                                                    !showComposerStop && !canSend && !batchReady
                                                }
                                            >
                                                {/* Keyed remount replays the swap animation
                                            on every state change. Filled square:
                                            an outlined one reads as a tick box. */}
                                                <span
                                                    key={showComposerStop ? "stop" : "send"}
                                                    className="send-toggle-icon"
                                                >
                                                    {showComposerStop ? (
                                                        <Square
                                                            size={16}
                                                            fill="currentColor"
                                                            aria-hidden="true"
                                                        />
                                                    ) : (
                                                        <ArrowUp size={16} aria-hidden="true" />
                                                    )}
                                                </span>
                                            </button>
                                        </div>
                                    </div>
                                </div>
                            </div>
                            {ws?.cwd && !props.isIm && !ws.cwd.startsWith(BOT_CWD_PREFIX) && (
                                <WorkspaceGitStatus
                                    key={ws.cwd}
                                    client={props.client}
                                    cwd={ws.cwd}
                                    notify={props.notify}
                                    worktreePicker={props.worktreePicker}
                                />
                            )}
                        </div>
                        {llmDumpDock}
                    </footer>
                </main>
            </div>
            {/* The rail is an overlay of .main-col: it indexes the loaded
                window's user messages without taking part in the chat's
                scroll. One user message leaves nothing to jump between, so
                the rail only appears once there is a choice to make. */}
            {guideEnabled && guideEntries.length > 1 && (
                <UserMessageGuide
                    entries={guideEntries}
                    activeId={activeId}
                    total={guideTotal}
                    onNavigate={navigate}
                />
            )}
        </div>
    );
}
