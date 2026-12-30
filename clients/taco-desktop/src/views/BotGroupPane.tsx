/**
 * BotGroupPane — shared group chat view for a bot cluster group.
 * Aligns header height, reading gutter, and bottom composer chrome with
 * `ChatPane`, renders bot replies with Markdown + clickable `@bot` / highlighted
 * `@all` mentions, supports file attachments and message quotes, shows live
 * thinking/speaking/error chips, and gates deletion behind `ConfirmModal`.
 */

import type {
    BotGroupMessage,
    BotGroupProfile,
    BotProfile,
    MessageQuoteInput,
} from "@taco-ai/protocol";
import { convertFileSrc } from "@tauri-apps/api/core";
import {
    ArrowUpRight,
    ChevronDown,
    CornerDownRight,
    PanelRight,
    Pause,
    Play,
    Reply,
    Settings2,
    Square,
    Trash2,
    User,
} from "lucide-react";
import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { AttachmentChip } from "../components/AttachmentChip";
import { BotAvatar } from "../components/bots/BotAvatar";
import { BotGroupAvatar } from "../components/bots/BotGroupAvatar";
import { GroupMessageBody } from "../components/bots/GroupMessageBody";
import { ConfirmModal } from "../components/ConfirmModal";
import { Button } from "../components/ui/Button";
import { IconButton } from "../components/ui/IconButton";
import { Modal } from "../components/ui/Modal";
import { useToast } from "../hooks/primitives/useToast";
import type { BotGroupMemberLiveState } from "../hooks/useBotCluster";
import { useT } from "../i18n/useI18n";
import { formatBytes, type StageFn } from "../lib/attachments";
import type { BotGroupDraftStore } from "../lib/botGroupDraftStore";
import { BotGroupComposer, type BotGroupComposerHandle } from "./BotGroupComposer";
import { BotGroupDraftList } from "./BotGroupDraftList";

export interface BotGroupPaneProps {
    group: BotGroupProfile;
    bots: readonly BotProfile[];
    messages: readonly BotGroupMessage[];
    hasMore: boolean;
    loadingHistory?: boolean;
    memberStatuses: Readonly<Record<string, BotGroupMemberLiveState>>;
    /** Isolated streaming draft store so token updates only re-render the draft bubbles. */
    draftStore?: BotGroupDraftStore;
    onSend: (
        text: string,
        options?: {
            readonly attachments?: string[];
            readonly quotes?: MessageQuoteInput[];
        },
    ) => Promise<void>;
    onStageAttachment?: StageFn;
    onAbort: () => Promise<void>;
    /** Abort one member's running turn without touching the rest of the group. */
    onAbortMember?: (botId: string) => Promise<void>;
    onLoadOlder: (beforeMsgId: string) => Promise<void>;
    onEditGroup: () => void;
    onDeleteGroup: () => Promise<void>;
    onClearErrors?: () => void;
    onToggleAutoRelayPaused?: (paused: boolean) => Promise<void>;
    onOpenBot?: (botId: string) => void;
    onInspectMemberSession?: (botId: string) => void;
    configOpen?: boolean;
    onToggleConfig?: () => void;
}

const PREPEND_ANCHOR_HOLD_MS = 1200;
const USER_SCROLL_EVENTS = ["wheel", "touchstart", "keydown", "pointerdown"] as const;

type GroupAttachmentItem = NonNullable<BotGroupMessage["attachments"]>[number];

function resolveGroupSenderName(sender: BotGroupMessage["sender"], userLabel: string): string {
    if (sender.kind === "user" && sender.id === "user") return userLabel;
    return sender.name;
}

interface GroupMessageRowProps {
    readonly msg: BotGroupMessage;
    readonly senderName: string;
    readonly senderBot: BotProfile | undefined;
    readonly members: readonly BotProfile[];
    readonly highlighted: boolean;
    readonly quoteLabel: string;
    readonly inspectLabel?: string;
    readonly previewAttachmentLabel: (name: string) => string;
    readonly onOpenBot?: (botId: string) => void;
    readonly onInspectMemberSession?: (botId: string) => void;
    readonly onQuote: (msg: BotGroupMessage) => void;
    readonly onJumpToMessage: (msgId: string) => void;
    readonly onPreviewImage: (att: GroupAttachmentItem) => void;
}

const GroupMessageRow = memo(function GroupMessageRow({
    msg,
    senderName,
    senderBot,
    members,
    highlighted,
    quoteLabel,
    inspectLabel,
    previewAttachmentLabel,
    onOpenBot,
    onInspectMemberSession,
    onQuote,
    onJumpToMessage,
    onPreviewImage,
}: GroupMessageRowProps) {
    return (
        <article
            data-msg-id={msg.msgId}
            className={`bot-group-msg bot-group-msg--${msg.sender.kind}${
                highlighted ? " bot-group-msg--highlighted" : ""
            }`}
        >
            <div className="bot-group-msg__meta">
                {msg.sender.kind === "bot" && (
                    <BotAvatar bot={senderBot} size="sm" fallbackName={senderName} />
                )}
                {msg.sender.kind === "user" && (
                    <span className="bot-avatar bot-avatar--sm bot-avatar--user" aria-hidden="true">
                        <User size={12} strokeWidth={1.8} aria-hidden="true" />
                    </span>
                )}
                {msg.sender.kind === "bot" && onOpenBot ? (
                    <button
                        type="button"
                        className="bot-group-msg__author-btn"
                        onClick={() => onOpenBot(msg.sender.id)}
                    >
                        {senderName}
                    </button>
                ) : (
                    <span className="bot-group-msg__author">{senderName}</span>
                )}
                {msg.sender.handle && (
                    <span className="bot-group-msg__handle">@{msg.sender.handle}</span>
                )}
                <time className="bot-group-msg__time">
                    {new Date(msg.createdAt).toLocaleTimeString([], {
                        hour: "2-digit",
                        minute: "2-digit",
                    })}
                </time>
                {(onInspectMemberSession ||
                    (msg.sender.kind !== "system" && msg.content.trim().length > 0)) && (
                    <div className="bot-group-msg__actions">
                        {onInspectMemberSession && msg.sender.kind === "bot" && inspectLabel && (
                            <button
                                type="button"
                                className="bot-group-msg__action-btn"
                                aria-label={inspectLabel}
                                title={inspectLabel}
                                onClick={() => onInspectMemberSession(msg.sender.id)}
                            >
                                <ArrowUpRight size={14} strokeWidth={1.6} aria-hidden="true" />
                            </button>
                        )}
                        {msg.sender.kind !== "system" && msg.content.trim().length > 0 && (
                            <button
                                type="button"
                                className="bot-group-msg__action-btn"
                                aria-label={quoteLabel}
                                title={quoteLabel}
                                onClick={() => onQuote(msg)}
                            >
                                <Reply size={13} strokeWidth={1.6} aria-hidden="true" />
                            </button>
                        )}
                    </div>
                )}
            </div>
            {msg.quotes && msg.quotes.length > 0 && (
                <div className="bot-group-msg__quotes">
                    {msg.quotes.map((q, idx) => (
                        <button
                            key={`${q.messageId ?? "q"}-${idx}`}
                            type="button"
                            className="bot-group-msg__quote-chip"
                            disabled={!q.messageId}
                            onClick={() => q.messageId && onJumpToMessage(q.messageId)}
                        >
                            {q.text.replace(/\s+/g, " ").trim()}
                        </button>
                    ))}
                </div>
            )}
            {msg.attachments && msg.attachments.length > 0 && (
                <div className="bot-group-msg__attachments">
                    {msg.attachments.map((att) =>
                        att.kind === "image" ? (
                            <button
                                key={`${att.path}-${att.name}`}
                                type="button"
                                className="bot-group-msg__attachment-btn"
                                aria-label={previewAttachmentLabel(att.name)}
                                onClick={() => onPreviewImage(att)}
                            >
                                <AttachmentChip
                                    name={att.name}
                                    size={att.size}
                                    kind={att.kind}
                                    path={att.path}
                                />
                            </button>
                        ) : (
                            <AttachmentChip
                                key={`${att.path}-${att.name}`}
                                name={att.name}
                                size={att.size}
                                kind={att.kind}
                                path={att.path}
                            />
                        ),
                    )}
                </div>
            )}
            {msg.content.trim().length > 0 && (
                <div className="bot-group-msg__body">
                    <GroupMessageBody
                        content={msg.content}
                        members={members}
                        markdown={msg.sender.kind === "bot"}
                        allowedMentionBotIds={
                            msg.sender.kind === "bot" ? msg.mentions.botIds : undefined
                        }
                        allowAllMention={msg.sender.kind === "bot" ? false : undefined}
                        onOpenBot={onOpenBot}
                    />
                </div>
            )}
            {msg.handoffs && msg.handoffs.length > 0 && (
                <div className="bot-group-msg__handoffs">
                    {msg.handoffs.map((h) => (
                        <div key={h.botId} className="bot-group-msg__handoff-row">
                            <CornerDownRight
                                size={12}
                                className="bot-group-msg__handoff-icon"
                                aria-hidden="true"
                            />
                            <button
                                type="button"
                                className="bot-mention bot-mention--bot"
                                onClick={() => onOpenBot?.(h.botId)}
                                disabled={!onOpenBot}
                            >
                                @{h.handle}
                            </button>
                            <span className="bot-group-msg__handoff-task">{h.task}</span>
                        </div>
                    ))}
                </div>
            )}
        </article>
    );
});

export function BotGroupPane({
    group,
    bots,
    messages,
    hasMore,
    loadingHistory = false,
    memberStatuses,
    draftStore,
    onSend,
    onStageAttachment,
    onAbort,
    onAbortMember,
    onLoadOlder,
    onEditGroup,
    onDeleteGroup,
    onClearErrors,
    onToggleAutoRelayPaused,
    onOpenBot,
    onInspectMemberSession,
    configOpen,
    onToggleConfig,
}: BotGroupPaneProps) {
    const { t } = useT();
    const userSenderLabel = t("bots.groupUserSender");
    const { show: showToast } = useToast();
    const [highlightedMsgId, setHighlightedMsgId] = useState<string | null>(null);
    const [previewImage, setPreviewImage] = useState<GroupAttachmentItem | null>(null);
    const [loadingOlder, setLoadingOlder] = useState(false);
    const [togglingRelay, setTogglingRelay] = useState(false);
    const [confirmDeleteOpen, setConfirmDeleteOpen] = useState(false);
    const [deleting, setDeleting] = useState(false);
    const [deleteError, setDeleteError] = useState<string | null>(null);
    const scrollRef = useRef<HTMLDivElement | null>(null);
    const bottomRef = useRef<HTMLDivElement | null>(null);
    const composerRef = useRef<BotGroupComposerHandle | null>(null);
    const pendingPrependScrollRef = useRef<number | null>(null);
    const lastTailMsgIdRef = useRef<string | undefined>(undefined);
    const isNearBottomRef = useRef(true);
    const [isNearBottom, setIsNearBottom] = useState(true);

    const prevGroupIdRef = useRef(group.id);
    useEffect(() => {
        if (prevGroupIdRef.current === group.id) return;
        prevGroupIdRef.current = group.id;
        setHighlightedMsgId(null);
        setPreviewImage(null);
        pendingPrependScrollRef.current = null;
        lastTailMsgIdRef.current = undefined;
        isNearBottomRef.current = true;
        setIsNearBottom(true);
    }, [group.id]);

    const members = useMemo(() => {
        const byId = new Map(bots.map((b) => [b.id, b]));
        return group.memberBotIds
            .map((id) => byId.get(id))
            .filter((b): b is BotProfile => Boolean(b));
    }, [bots, group.memberBotIds]);

    const botById = useMemo(() => new Map(bots.map((b) => [b.id, b])), [bots]);

    const activeEntries = useMemo(
        () =>
            Object.entries(memberStatuses).map(([botId, status]) => ({
                botId,
                bot: members.find((m) => m.id === botId) ?? botById.get(botId),
                status,
            })),
        [botById, memberStatuses, members],
    );
    const anyBusy = activeEntries.some(
        (entry) => entry.status.state === "thinking" || entry.status.state === "speaking",
    );

    const headMsgId = messages[0]?.msgId;
    const tailMsgId = messages[messages.length - 1]?.msgId;

    // Preserve scroll anchor when prepending older history so the viewport does not jump,
    // holding briefly for late layout settles (e.g. images) until the user scrolls.
    useLayoutEffect(() => {
        if (!headMsgId) return;
        const savedDistanceFromBottom = pendingPrependScrollRef.current;
        if (savedDistanceFromBottom === null) return;
        pendingPrependScrollRef.current = null;
        const scroller = scrollRef.current;
        if (!scroller) return;
        const pin = (): void => {
            scroller.scrollTop = Math.max(0, scroller.scrollHeight - savedDistanceFromBottom);
        };
        pin();
        const mo = new MutationObserver(pin);
        mo.observe(scroller, { childList: true, subtree: true });
        const release = (): void => {
            mo.disconnect();
            clearTimeout(timer);
            for (const type of USER_SCROLL_EVENTS) scroller.removeEventListener(type, release);
        };
        const timer = setTimeout(release, PREPEND_ANCHOR_HOLD_MS);
        for (const type of USER_SCROLL_EVENTS) {
            scroller.addEventListener(type, release, { passive: true });
        }
        return release;
    }, [headMsgId]);

    const syncNearBottom = useCallback(() => {
        const scroller = scrollRef.current;
        if (!scroller) return;
        const distanceFromBottom =
            scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight;
        const near = scroller.scrollHeight - scroller.clientHeight <= 1 || distanceFromBottom <= 80;
        if (isNearBottomRef.current !== near) {
            isNearBottomRef.current = near;
            setIsNearBottom(near);
        }
    }, []);

    useEffect(() => {
        const scroller = scrollRef.current;
        if (!scroller) return;
        syncNearBottom();
        if (typeof ResizeObserver !== "function") return;
        const ro = new ResizeObserver(syncNearBottom);
        ro.observe(scroller);
        const timeline = scroller.querySelector(".bot-group-pane__timeline");
        if (timeline) ro.observe(timeline);
        const footer = scroller.querySelector(".bot-group-pane__footer");
        if (footer) ro.observe(footer);
        return () => ro.disconnect();
    }, [syncNearBottom]);

    const scrollToBottom = useCallback(() => {
        const scroller = scrollRef.current;
        if (!scroller) return;
        isNearBottomRef.current = true;
        setIsNearBottom(true);
        scroller.scrollTo({ top: scroller.scrollHeight });
    }, []);

    // Auto-scroll to bottom only when near the bottom (or the user just sent a message)
    // and a new message arrives at the tail or live activity starts.
    const tailSenderKind = messages.at(-1)?.sender.kind;
    useEffect(() => {
        const tailChanged = tailMsgId !== lastTailMsgIdRef.current;
        lastTailMsgIdRef.current = tailMsgId;
        if (!tailChanged && activeEntries.length === 0) return;
        const userJustSent = tailChanged && tailSenderKind === "user";
        if (!isNearBottomRef.current && !userJustSent) return;
        if (tailMsgId !== undefined || activeEntries.length > 0) {
            bottomRef.current?.scrollIntoView({ behavior: "smooth" });
        }
    }, [tailMsgId, tailSenderKind, activeEntries.length]);

    const previewAttachmentLabel = useCallback(
        (name: string) => t("bots.previewAttachment", { name }),
        [t],
    );

    const handleQuoteMessage = useCallback(
        (msg: BotGroupMessage) => {
            const snippet = msg.content.trim().slice(0, 300);
            if (!snippet) return;
            const quote: MessageQuoteInput = {
                role: msg.sender.kind === "bot" ? "assistant" : "user",
                messageId: msg.msgId,
                text: `${resolveGroupSenderName(msg.sender, userSenderLabel)}: ${snippet}`,
            };
            composerRef.current?.addQuote(quote);
        },
        [userSenderLabel],
    );

    const jumpToMessage = useCallback((msgId: string) => {
        const scroller = scrollRef.current;
        if (!scroller) return;
        const escaped =
            typeof CSS !== "undefined" && typeof CSS.escape === "function"
                ? CSS.escape(msgId)
                : msgId.replace(/"/g, '\\"');
        const el = scroller.querySelector<HTMLElement>(`[data-msg-id="${escaped}"]`);
        if (!el) return;
        el.scrollIntoView({ behavior: "smooth", block: "center" });
        setHighlightedMsgId(msgId);
        window.setTimeout(() => {
            setHighlightedMsgId((curr) => (curr === msgId ? null : curr));
        }, 1600);
    }, []);

    const handleLoadOlder = async (beforeMsgId: string) => {
        if (loadingOlder) return;
        setLoadingOlder(true);
        const scroller = scrollRef.current;
        if (scroller) {
            pendingPrependScrollRef.current = scroller.scrollHeight - scroller.scrollTop;
        }
        try {
            await onLoadOlder(beforeMsgId);
        } catch (err) {
            pendingPrependScrollRef.current = null;
            const message = err instanceof Error ? err.message : String(err);
            showToast(t("bots.loadOlderFailed", { message }), "error");
        } finally {
            setLoadingOlder(false);
        }
    };

    const handleAbort = useCallback(async () => {
        try {
            await onAbort();
        } catch (err) {
            const message = err instanceof Error ? err.message : String(err);
            showToast(t("bots.abortFailed", { message }), "error");
        }
    }, [onAbort, showToast, t]);

    const handleAbortMember = async (botId: string) => {
        if (!onAbortMember) return;
        try {
            await onAbortMember(botId);
        } catch (err) {
            const message = err instanceof Error ? err.message : String(err);
            showToast(t("bots.abortMemberFailed", { message }), "error");
        }
    };

    const handleContinueRelay = async () => {
        try {
            await onSend(t("bots.relayContinuePrompt"));
        } catch (err) {
            const message = err instanceof Error ? err.message : String(err);
            showToast(t("bots.sendFailed", { message }), "error");
        }
    };

    const handleToggleAutoRelay = async () => {
        if (!onToggleAutoRelayPaused || togglingRelay) return;
        setTogglingRelay(true);
        try {
            await onToggleAutoRelayPaused(!group.autoRelayPaused);
        } catch (err) {
            const message = err instanceof Error ? err.message : String(err);
            showToast(t("bots.toggleAutoRelayFailed", { message }), "error");
        } finally {
            setTogglingRelay(false);
        }
    };

    const relayTruncated = messages.length > 0 && messages[messages.length - 1]?.relayTruncated;

    return (
        <section className="main-col bot-group-pane" aria-label={group.name}>
            <header className="bot-group-pane__header">
                <div className="bot-group-pane__title-row">
                    <BotGroupAvatar members={members} size="sm" />
                    <h2 className="bot-group-pane__title">{group.name}</h2>
                    <div className="bot-group-pane__roster">
                        {members.map((m) => (
                            <button
                                key={m.id}
                                type="button"
                                className="bot-mention bot-mention--bot bot-group-pane__roster-chip"
                                onClick={() => onOpenBot?.(m.id)}
                                title={m.name}
                                disabled={!onOpenBot}
                            >
                                @{m.handle}
                            </button>
                        ))}
                    </div>
                </div>
                <div className="bot-group-pane__actions">
                    {onToggleAutoRelayPaused && (
                        <IconButton
                            size="sm"
                            aria-label={
                                group.autoRelayPaused
                                    ? t("bots.resumeAutoRelay")
                                    : t("bots.pauseAutoRelay")
                            }
                            title={
                                group.autoRelayPaused
                                    ? t("bots.resumeAutoRelay")
                                    : t("bots.pauseAutoRelay")
                            }
                            aria-pressed={Boolean(group.autoRelayPaused)}
                            disabled={togglingRelay}
                            onClick={() => void handleToggleAutoRelay()}
                        >
                            {group.autoRelayPaused ? (
                                <Play size={15} aria-hidden="true" />
                            ) : (
                                <Pause size={15} aria-hidden="true" />
                            )}
                        </IconButton>
                    )}
                    {onToggleConfig && (
                        <IconButton
                            size="sm"
                            aria-label={t("bots.drawerToggleLabel")}
                            title={t("bots.drawerToggleLabel")}
                            aria-pressed={configOpen ?? false}
                            onClick={onToggleConfig}
                        >
                            <PanelRight size={15} aria-hidden="true" />
                        </IconButton>
                    )}
                    <IconButton
                        size="sm"
                        aria-label={t("bots.editGroupTitle")}
                        onClick={onEditGroup}
                    >
                        <Settings2 size={15} aria-hidden="true" />
                    </IconButton>
                    <IconButton
                        size="sm"
                        aria-label={t("bots.deleteGroupAction")}
                        onClick={() => setConfirmDeleteOpen(true)}
                    >
                        <Trash2 size={15} aria-hidden="true" />
                    </IconButton>
                </div>
            </header>

            <div ref={scrollRef} className="bot-group-pane__scroll" onScroll={syncNearBottom}>
                <div className="bot-group-pane__timeline">
                    {hasMore && messages[0] && (
                        <div className="bot-group-pane__load-more">
                            <Button
                                size="sm"
                                variant="ghost"
                                disabled={loadingOlder}
                                onClick={() => void handleLoadOlder(messages[0].msgId)}
                            >
                                {t("bots.loadOlder")}
                            </Button>
                        </div>
                    )}

                    {messages.length === 0 ? (
                        <div className="bot-group-pane__empty">
                            <BotGroupAvatar members={members} size="lg" />
                            {loadingHistory ? (
                                <p role="status">{t("bots.loading")}</p>
                            ) : (
                                <>
                                    {group.description && (
                                        <p className="bot-group-pane__empty-desc">
                                            {group.description}
                                        </p>
                                    )}
                                    <p>{t("bots.groupEmptyHint")}</p>
                                </>
                            )}
                        </div>
                    ) : (
                        messages.map((msg) => (
                            <GroupMessageRow
                                key={msg.msgId}
                                msg={msg}
                                senderName={resolveGroupSenderName(msg.sender, userSenderLabel)}
                                senderBot={
                                    msg.sender.kind === "bot"
                                        ? botById.get(msg.sender.id)
                                        : undefined
                                }
                                members={members}
                                highlighted={highlightedMsgId === msg.msgId}
                                quoteLabel={t("bots.quoteMessage")}
                                inspectLabel={t("bots.inspectGroupSession")}
                                previewAttachmentLabel={previewAttachmentLabel}
                                onOpenBot={onOpenBot}
                                onInspectMemberSession={
                                    msg.sender.kind === "bot" &&
                                    onInspectMemberSession &&
                                    group.memberSessionIds?.[msg.sender.id]
                                        ? onInspectMemberSession
                                        : undefined
                                }
                                onQuote={handleQuoteMessage}
                                onJumpToMessage={jumpToMessage}
                                onPreviewImage={setPreviewImage}
                            />
                        ))
                    )}

                    <BotGroupDraftList
                        groupId={group.id}
                        draftStore={draftStore}
                        activeEntries={activeEntries}
                        members={members}
                        onOpenBot={onOpenBot}
                    />
                    <div ref={bottomRef} />
                </div>

                <footer className="input bot-group-pane__footer">
                    {!isNearBottom && messages.length > 0 && (
                        <div className="scroll-to-bottom-wrap">
                            <button
                                type="button"
                                className="scroll-to-bottom-btn"
                                aria-label={t("chat.scrollToBottom")}
                                onClick={scrollToBottom}
                            >
                                {anyBusy && (
                                    <span
                                        className="scroll-to-bottom-btn__dot"
                                        aria-hidden="true"
                                    />
                                )}
                                <ChevronDown size={14} aria-hidden="true" />
                                <span>{t("chat.scrollToBottom")}</span>
                            </button>
                        </div>
                    )}
                    {group.allowExternalWrites && (
                        <div className="bot-group-pane__relay-bar" role="status">
                            <span>{t("bots.groupAllowExternalWritesNotice")}</span>
                        </div>
                    )}
                    {group.autoRelayPaused && (
                        <div className="bot-group-pane__relay-bar" role="status">
                            <span>{t("bots.autoRelayPausedNotice")}</span>
                            {onToggleAutoRelayPaused && (
                                <Button
                                    size="sm"
                                    variant="ghost"
                                    disabled={togglingRelay}
                                    onClick={() => void handleToggleAutoRelay()}
                                >
                                    {t("bots.resumeAutoRelay")}
                                </Button>
                            )}
                        </div>
                    )}
                    {!group.autoRelayPaused && relayTruncated && (
                        <div className="bot-group-pane__relay-bar" role="status">
                            <span>{t("bots.relayTruncatedNotice")}</span>
                            <Button size="sm" variant="ghost" onClick={handleContinueRelay}>
                                {t("bots.relayContinue")}
                            </Button>
                        </div>
                    )}
                    {activeEntries.length > 0 && (
                        <div className="bot-group-pane__status-bar" role="status">
                            {activeEntries.map((entry) =>
                                entry.status.state === "error" && onClearErrors ? (
                                    <button
                                        key={entry.botId}
                                        type="button"
                                        className="bot-group-status-chip bot-group-status-chip--error"
                                        onClick={onClearErrors}
                                        title={t("bots.dismissError")}
                                    >
                                        {entry.bot?.name ?? entry.botId} ·{" "}
                                        {entry.status.error ?? t("bots.stateError")} ×
                                    </button>
                                ) : (
                                    <button
                                        key={entry.botId}
                                        type="button"
                                        className={`bot-group-status-chip bot-group-status-chip--${entry.status.state}`}
                                        onClick={() => void handleAbortMember(entry.botId)}
                                        disabled={!onAbortMember}
                                        title={
                                            onAbortMember
                                                ? t("bots.stopMemberHint", {
                                                      name: entry.bot?.name ?? entry.botId,
                                                  })
                                                : undefined
                                        }
                                    >
                                        <span
                                            className="bot-group-status-chip__dot"
                                            aria-hidden="true"
                                        />
                                        {entry.bot?.name ?? entry.botId} ·{" "}
                                        {entry.status.state === "error"
                                            ? (entry.status.error ?? t("bots.stateError"))
                                            : entry.status.state === "speaking"
                                              ? t("bots.stateSpeaking")
                                              : entry.status.activeTool
                                                ? t("bots.stateUsingTool", {
                                                      tool: entry.status.activeTool.name,
                                                  })
                                                : t("bots.stateThinking")}
                                        {onAbortMember && <Square size={11} aria-hidden="true" />}
                                    </button>
                                ),
                            )}
                        </div>
                    )}

                    <BotGroupComposer
                        key={group.id}
                        ref={composerRef}
                        members={members}
                        anyBusy={anyBusy}
                        onSend={onSend}
                        onStageAttachment={onStageAttachment}
                        onAbort={handleAbort}
                    />
                </footer>
            </div>

            <Modal
                open={previewImage !== null}
                onClose={() => setPreviewImage(null)}
                title={previewImage?.name ?? ""}
                description={previewImage ? formatBytes(previewImage.size) : undefined}
                className="bot-group-image-preview-modal"
                actions={
                    <Button variant="default" onClick={() => setPreviewImage(null)}>
                        {t("app.dismiss")}
                    </Button>
                }
            >
                {previewImage && (
                    <div className="bot-group-image-preview__stage">
                        <img
                            className="bot-group-image-preview__img"
                            src={convertFileSrc(previewImage.path)}
                            alt={previewImage.name}
                        />
                    </div>
                )}
            </Modal>

            <ConfirmModal
                open={confirmDeleteOpen}
                onCancel={() => {
                    setDeleteError(null);
                    setConfirmDeleteOpen(false);
                }}
                title={t("bots.deleteGroupConfirmTitle")}
                message={t("bots.deleteGroupConfirmMessage", { name: group.name })}
                confirmLabel={t("bots.deleteGroupAction")}
                cancelLabel={t("bots.cancel")}
                tone="danger"
                error={deleteError}
                busy={deleting}
                onConfirm={async () => {
                    setDeleting(true);
                    setDeleteError(null);
                    try {
                        await onDeleteGroup();
                        setConfirmDeleteOpen(false);
                    } catch (err) {
                        setDeleteError(err instanceof Error ? err.message : String(err));
                    } finally {
                        setDeleting(false);
                    }
                }}
            />
        </section>
    );
}
