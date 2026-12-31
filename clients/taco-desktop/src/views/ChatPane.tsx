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
import { ChevronDown } from "lucide-react";
import type { Dispatch, ReactNode, RefObject, SetStateAction } from "react";
import { useCallback, useEffect, useMemo, useRef, useSyncExternalStore } from "react";
import { EmptyChatState } from "../components/EmptyChatState";
import { Message } from "../components/Message";
import { QueueBar } from "../components/QueueBar";
import { SessionInfo } from "../components/SessionInfo";
import type { ModelOption, ModelSelection } from "../components/settings/ModelPicker";
import { UserMessageGuide } from "../components/UserMessageGuide";
import { Button } from "../components/ui/Button";
import { useDelayedFlag } from "../hooks/primitives/useDelayedFlag";
import {
    type StickToBottomController,
    useStickToBottomController,
} from "../hooks/primitives/useStickToBottom";
import type { UseCheckpointsPaneResult } from "../hooks/useCheckpointsPane";
import { useMessageNavigation } from "../hooks/useMessageNavigation";
import { useMessageWindow } from "../hooks/useMessageWindow";
import { useStableUserMessageGuide } from "../hooks/useStableUserMessageGuide";
import type { WorkspaceState } from "../hooks/useWorkspaces";
import { useT } from "../i18n/useI18n";
import type { StagedAttachment, StageFn } from "../lib/attachments";
import type { QueuedUiItem, UiMessage } from "../lib/chat/chatUtils";
import {
    checkpointForMessage,
    findQuotedMessageIndex,
    isLastInTurn,
    isMessageAwaitingInput,
    isTurnInProgress,
} from "../lib/chat/chatUtils";
import type {
    ConversationDrafts,
    ConversationTarget,
    DraftSubmission,
} from "../lib/chat/conversationDrafts";
import { findRetryableTurn } from "../lib/chat/retryableTurn";
import { getSessionState } from "../lib/chat/sessionState";
import type { TacoClient } from "../lib/clients/tacoClient";
import { ChatComposerView, type ComposerRecoveryItem, ConnectedChatComposer } from "./ChatComposer";

interface ChatPaneBaseProps {
    /** External request (e.g. checkpoint anchor) to jump to a message via native navigation. */
    messageJumpRequest?: { id: string; onSettled: (found: boolean) => void } | null;
    client: TacoClient;
    notify?: (message: string) => void;
    ws: WorkspaceState | undefined;
    checkpoints: CheckpointEntry[];
    onRestoreCheckpoint: UseCheckpointsPaneResult["restore"];
    checkpointsRestoringId?: string | null;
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
    onForkMessage?: (message: UiMessage) => void;
    forkingMessage?: boolean;
    onRetryMessage?: (message: Extract<UiMessage, { kind: "user" }>) => void;
    retryingMessage?: boolean;
    onAbort: () => void;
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
    /** Optional read-only notice bar rendered in place of the composer (e.g. group/scheduled trace inspection). */
    readOnlyFooter?: ReactNode;
}

interface ConnectedChatPaneDraftProps {
    /** Unsubscribed draft store for production rendering; isolates typing to ChatComposer. */
    draftStore: ConversationDrafts;
    composerTarget: ConversationTarget | null;
    onSubmitDraft: (snapshot: DraftSubmission) => Promise<void>;
    input?: undefined;
    attachments?: undefined;
    quotes?: undefined;
    onInputChange?: undefined;
    onAttachmentsChange?: undefined;
    onQuotesChange?: undefined;
    recoveries?: undefined;
    onRecoverDraft?: undefined;
    onDismissRecovery?: undefined;
    onSend?: undefined;
    onEnter?: undefined;
}

interface ControlledChatPaneDraftProps {
    draftStore?: undefined;
    composerTarget?: undefined;
    onSubmitDraft?: undefined;
    input: string;
    attachments: StagedAttachment[];
    quotes?: MessageQuoteInput[];
    onInputChange: (next: string) => void;
    onAttachmentsChange: Dispatch<SetStateAction<StagedAttachment[]>>;
    onQuotesChange?: Dispatch<SetStateAction<MessageQuoteInput[]>>;
    recoveries?: readonly ComposerRecoveryItem[];
    onRecoverDraft?: (id: number) => void;
    onDismissRecovery?: (id: number) => void;
    onSend: () => void;
    onEnter: () => void;
}

export type ChatPaneProps = ChatPaneBaseProps &
    (ConnectedChatPaneDraftProps | ControlledChatPaneDraftProps);

const EMPTY_ATTACHMENTS: StagedAttachment[] = [];
const EMPTY_QUOTES: MessageQuoteInput[] = [];
const NOOP = () => {};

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

const NOOP_SUBSCRIBE = () => () => {};
const PINNED_ONLY_SNAPSHOT = { isPinned: true, isScrollable: false } as const;

function getPinnedSnapshot() {
    return PINNED_ONLY_SNAPSHOT;
}

function ScrollToBottomPill({
    stick,
    visible,
    showRunning,
}: {
    stick: StickToBottomController;
    visible: boolean;
    showRunning: boolean;
}) {
    const { t } = useT();
    const { isPinned, isScrollable } = useSyncExternalStore(
        visible ? stick.subscribe : NOOP_SUBSCRIBE,
        visible ? stick.getSnapshot : getPinnedSnapshot,
    );
    if (!visible || isPinned || !isScrollable) return null;
    return (
        <div className="scroll-to-bottom-wrap">
            <button
                type="button"
                className="scroll-to-bottom-btn"
                aria-label={t("chat.scrollToBottom")}
                onClick={stick.pin}
            >
                {showRunning && <span className="scroll-to-bottom-btn__dot" aria-hidden="true" />}
                <ChevronDown size={14} aria-hidden="true" />
                <span>{t("chat.scrollToBottom")}</span>
            </button>
        </div>
    );
}

function ComposerSyncNotices({
    stick,
    syncNotice,
    truncated,
}: {
    stick: StickToBottomController;
    syncNotice:
        | "input.stateSyncIncomplete"
        | "input.stateSyncRecovering"
        | "input.executionUnknown"
        | null;
    truncated: boolean;
}) {
    const { t } = useT();
    const needsPin = syncNotice !== null && syncNotice !== "input.stateSyncIncomplete";
    const { isPinned } = useSyncExternalStore(
        needsPin ? stick.subscribe : NOOP_SUBSCRIBE,
        needsPin ? stick.getSnapshot : getPinnedSnapshot,
    );
    const visibleSyncNotice =
        syncNotice && (syncNotice === "input.stateSyncIncomplete" || isPinned) ? syncNotice : null;
    if (!visibleSyncNotice && !truncated) return null;
    return (
        <>
            {visibleSyncNotice && (
                <output
                    className={
                        visibleSyncNotice === "input.stateSyncIncomplete"
                            ? "input-status"
                            : "input-status input-status--neutral"
                    }
                >
                    {t(visibleSyncNotice)}
                </output>
            )}
            {truncated && (
                <output className="input-status input-status--neutral">
                    {t("input.historyTruncated")}
                </output>
            )}
        </>
    );
}

export function ChatPane(props: ChatPaneProps) {
    const {
        messageJumpRequest = null,
        ws,
        checkpoints = [],
        onRestoreCheckpoint,
        checkpointsRestoringId = null,
        draftStore,
        composerTarget,
        onSubmitDraft,
        input = "",
        attachments = EMPTY_ATTACHMENTS,
        quotes = EMPTY_QUOTES,
        onStageAttachment,
        busy,
        runInFlight,
        queuedItems,
        onCancelQueued,
        onInterruptAndSendQueued,
        compacting,
        contextIndicator,
        onInputChange = NOOP,
        onAttachmentsChange = NOOP,
        onQuotesChange,
        onForkMessage,
        forkingMessage,
        onRetryMessage,
        retryingMessage,
        onSend = NOOP,
        onAbort,
        onEnter = NOOP,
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
    const { t } = useT();

    // Loading displays the previous transcript until target hydration completes;
    // lock its controls so they cannot operate on the new target prematurely.
    const composerLocked = !ws || compacting || loadingSession || Boolean(props.readOnlyFooter);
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
    const showRunning = runInFlight && !loadingSession;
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
    const scrollStick = useStickToBottomController(
        mainRef,
        showSkeleton ? `loading:${ws?.loadingSessionId}` : ws?.activeSession,
    );
    const { pin, unpin } = scrollStick;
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

    const targetKind = composerTarget?.kind;
    const targetWorkspace = composerTarget?.workspace;
    const targetId =
        composerTarget?.kind === "session" ? composerTarget.sessionId : composerTarget?.draftId;
    const canQuote = Boolean(
        onQuotesChange ||
            (draftStore && targetKind && targetWorkspace !== undefined && targetId !== undefined),
    );

    const handleQuoteMessage = useCallback(
        (quote: MessageQuoteInput) => {
            if (
                draftStore &&
                targetKind &&
                targetWorkspace !== undefined &&
                targetId !== undefined
            ) {
                const target: ConversationTarget =
                    targetKind === "session"
                        ? { kind: "session", workspace: targetWorkspace, sessionId: targetId }
                        : { kind: "draft", workspace: targetWorkspace, draftId: targetId };
                draftStore.addQuote(target, quote);
            } else if (onQuotesChange) {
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
            } else {
                return;
            }
            textareaRef.current?.focus();
        },
        [draftStore, onQuotesChange, targetId, targetKind, targetWorkspace, textareaRef],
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

    const hasPendingAskUser = Object.keys(session?.askUserPending ?? {}).length > 0;
    const retryTarget = useMemo(
        () =>
            onRetryMessage && !composerLocked && !busy && !runInFlight && !hasPendingAskUser
                ? findRetryableTurn(messages)
                : null,
        [onRetryMessage, composerLocked, busy, runInFlight, hasPendingAskUser, messages],
    );
    const handleRetryLastTurn = useCallback(() => {
        if (!retryTarget || !onRetryMessage) return;
        pin();
        onRetryMessage(retryTarget.userMessage);
    }, [onRetryMessage, pin, retryTarget]);

    return (
        <div className={`main-col${props.topSubBar ? " main-col--has-subbar" : ""}`}>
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
                                            canQuote && !composerLocked
                                                ? handleQuoteMessage
                                                : undefined
                                        }
                                        onFork={
                                            onForkMessage &&
                                            !composerLocked &&
                                            !isMessageAwaitingInput(
                                                messages,
                                                i,
                                                session?.askUserPending,
                                            )
                                                ? onForkMessage
                                                : undefined
                                        }
                                        forking={forkingMessage}
                                        onRetry={
                                            retryTarget?.anchorMessageId === m.id
                                                ? handleRetryLastTurn
                                                : undefined
                                        }
                                        retrying={
                                            retryTarget?.anchorMessageId === m.id
                                                ? retryingMessage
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
                        <ScrollToBottomPill
                            stick={scrollStick}
                            visible={!isEmptyChat && !loadingSession}
                            showRunning={showRunning}
                        />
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
                        {(() => {
                            if (props.readOnlyFooter) {
                                return props.readOnlyFooter;
                            }
                            const afterSteerNotices = (
                                <ComposerSyncNotices
                                    stick={scrollStick}
                                    syncNotice={syncNotice}
                                    truncated={!loadingSession && Boolean(session?.truncated)}
                                />
                            );
                            const sharedComposerProps = {
                                client: props.client,
                                notify: props.notify,
                                workspaceCwd: ws?.cwd,
                                activeSessionId: ws?.activeSession,
                                hasWorkspace: Boolean(ws),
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
                                onBeforeSend: pin,
                                activeLevel,
                                onLevelChange,
                                activeModel,
                                onModelChange,
                                modelOptions,
                                onRefreshModels,
                                contextIndicator,
                                textareaRef,
                                worktreePicker: props.worktreePicker,
                                afterSteerNotices,
                            };
                            return draftStore && onSubmitDraft ? (
                                <ConnectedChatComposer
                                    {...sharedComposerProps}
                                    draftStore={draftStore}
                                    composerTarget={composerTarget ?? null}
                                    onSubmitDraft={onSubmitDraft}
                                />
                            ) : (
                                <ChatComposerView
                                    {...sharedComposerProps}
                                    input={input}
                                    attachments={attachments}
                                    quotes={quotes}
                                    onInputChange={onInputChange}
                                    onAttachmentsChange={onAttachmentsChange}
                                    onQuotesChange={onQuotesChange}
                                    recoveries={props.recoveries}
                                    onRecoverDraft={props.onRecoverDraft}
                                    onDismissRecovery={props.onDismissRecovery}
                                    onSend={onSend}
                                    onEnter={onEnter}
                                />
                            );
                        })()}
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
