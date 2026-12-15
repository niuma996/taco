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
    ArrowUp,
    AtSign,
    PanelRight,
    Paperclip,
    Pause,
    Play,
    Quote,
    Settings2,
    Square,
    Trash2,
    X,
} from "lucide-react";
import {
    type KeyboardEvent,
    memo,
    useCallback,
    useEffect,
    useId,
    useLayoutEffect,
    useMemo,
    useRef,
    useState,
} from "react";
import { AttachmentChip } from "../components/AttachmentChip";
import { BotAvatar } from "../components/bots/BotAvatar";
import { BotGroupAvatar } from "../components/bots/BotGroupAvatar";
import { GroupMessageBody } from "../components/bots/GroupMessageBody";
import { ConfirmModal } from "../components/ConfirmModal";
import { Button } from "../components/ui/Button";
import { IconButton } from "../components/ui/IconButton";
import { Modal } from "../components/ui/Modal";
import { useAttachments } from "../hooks/primitives/useAttachments";
import { useToast } from "../hooks/primitives/useToast";
import type { BotGroupMemberLiveState } from "../hooks/useBotCluster";
import { useT } from "../i18n/useI18n";
import {
    ATTACHMENT_MAX_COUNT,
    formatBytes,
    type StagedAttachment,
    type StageFn,
} from "../lib/attachments";
import type { BotGroupDraftStore } from "../lib/botGroupDraftStore";
import { BotGroupDraftList } from "./BotGroupDraftList";

function revokeAttachmentPreviews(items: readonly StagedAttachment[]): void {
    for (const item of items) {
        if (item.previewUrl?.startsWith("blob:")) {
            URL.revokeObjectURL(item.previewUrl);
        }
    }
}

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
    configOpen?: boolean;
    onToggleConfig?: () => void;
}

interface MentionOption {
    readonly key: string;
    readonly insert: string;
    readonly label: string;
    readonly detail?: string;
}

const NOOP_STAGE: StageFn = () => Promise.reject(new Error("attachments unavailable"));
const PREPEND_ANCHOR_HOLD_MS = 1200;
const USER_SCROLL_EVENTS = ["wheel", "touchstart", "keydown", "pointerdown"] as const;

type GroupAttachmentItem = NonNullable<BotGroupMessage["attachments"]>[number];

interface GroupMessageRowProps {
    readonly msg: BotGroupMessage;
    readonly senderBot: BotProfile | undefined;
    readonly members: readonly BotProfile[];
    readonly highlighted: boolean;
    readonly quoteLabel: string;
    readonly previewAttachmentLabel: (name: string) => string;
    readonly onOpenBot?: (botId: string) => void;
    readonly onQuote: (msg: BotGroupMessage) => void;
    readonly onJumpToMessage: (msgId: string) => void;
    readonly onPreviewImage: (att: GroupAttachmentItem) => void;
}

const GroupMessageRow = memo(function GroupMessageRow({
    msg,
    senderBot,
    members,
    highlighted,
    quoteLabel,
    previewAttachmentLabel,
    onOpenBot,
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
                    <BotAvatar bot={senderBot} size="sm" fallbackName={msg.sender.name} />
                )}
                {msg.sender.kind === "bot" && onOpenBot ? (
                    <button
                        type="button"
                        className="bot-group-msg__author-btn"
                        onClick={() => onOpenBot(msg.sender.id)}
                    >
                        {msg.sender.name}
                    </button>
                ) : (
                    <span className="bot-group-msg__author">{msg.sender.name}</span>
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
                {msg.sender.kind !== "system" && msg.content.trim().length > 0 && (
                    <button
                        type="button"
                        className="bot-group-msg__quote-btn"
                        aria-label={quoteLabel}
                        title={quoteLabel}
                        onClick={() => onQuote(msg)}
                    >
                        <Quote size={12} aria-hidden="true" />
                    </button>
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
                        onOpenBot={onOpenBot}
                    />
                </div>
            )}
        </article>
    );
});

/** Detect an active `@query` token immediately preceding the caret. */
function findMentionTrigger(text: string, caret: number): { start: number; query: string } | null {
    const before = text.slice(0, caret);
    const match = before.match(/(?:^|[\s(])@([a-zA-Z0-9_\-\u4e00-\u9fff]*)$/);
    if (!match) return null;
    const atIndex = before.lastIndexOf("@");
    return { start: atIndex, query: match[1] ?? "" };
}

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
    configOpen,
    onToggleConfig,
}: BotGroupPaneProps) {
    const { t } = useT();
    const { show: showToast } = useToast();
    const mentionListboxId = useId();
    const [input, setInput] = useState("");
    const [caret, setCaret] = useState(0);
    const [mentionDismissed, setMentionDismissed] = useState(false);
    const [attachments, setAttachments] = useState<StagedAttachment[]>([]);
    const [quotes, setQuotes] = useState<MessageQuoteInput[]>([]);
    const [highlightedMsgId, setHighlightedMsgId] = useState<string | null>(null);
    const [previewImage, setPreviewImage] = useState<GroupAttachmentItem | null>(null);
    const [sending, setSending] = useState(false);
    const [loadingOlder, setLoadingOlder] = useState(false);
    const [togglingRelay, setTogglingRelay] = useState(false);
    const [confirmDeleteOpen, setConfirmDeleteOpen] = useState(false);
    const [deleting, setDeleting] = useState(false);
    const [deleteError, setDeleteError] = useState<string | null>(null);
    const [mentionIndex, setMentionIndex] = useState(0);
    const scrollRef = useRef<HTMLDivElement | null>(null);
    const bottomRef = useRef<HTMLDivElement | null>(null);
    const textareaRef = useRef<HTMLTextAreaElement | null>(null);
    const pendingPrependScrollRef = useRef<number | null>(null);
    const lastTailMsgIdRef = useRef<string | undefined>(undefined);
    const isNearBottomRef = useRef(true);
    const attachmentsRef = useRef(attachments);
    attachmentsRef.current = attachments;

    const prevGroupIdRef = useRef(group.id);
    // Reset staged draft items and input when switching between groups and revoke preview blob URLs.
    useEffect(() => {
        if (prevGroupIdRef.current === group.id) return;
        prevGroupIdRef.current = group.id;
        const previous = attachmentsRef.current;
        if (previous.length > 0) revokeAttachmentPreviews(previous);
        setInput("");
        setCaret(0);
        setMentionDismissed(false);
        setMentionIndex(0);
        if (textareaRef.current) textareaRef.current.style.height = "auto";
        setAttachments([]);
        setQuotes([]);
        setHighlightedMsgId(null);
        setPreviewImage(null);
        pendingPrependScrollRef.current = null;
        lastTailMsgIdRef.current = undefined;
        isNearBottomRef.current = true;
    }, [group.id]);

    const { pick, handlePaste, removeAttachment, dragging } = useAttachments(
        attachments,
        setAttachments,
        onStageAttachment ?? NOOP_STAGE,
        Boolean(onStageAttachment) && !sending,
    );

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

    const mentionTrigger = useMemo(
        () => (mentionDismissed ? null : findMentionTrigger(input, caret)),
        [input, caret, mentionDismissed],
    );
    const mentionOptions = useMemo<MentionOption[]>(() => {
        if (!mentionTrigger) return [];
        const q = mentionTrigger.query.toLowerCase();
        const allOpt: MentionOption = {
            key: "__all__",
            insert: "@all ",
            label: "@all",
            detail: t("bots.mentionAll"),
        };
        const memberOpts: MentionOption[] = members.map((m) => ({
            key: m.id,
            insert: `@${m.handle} `,
            label: `@${m.handle}`,
            detail: m.name,
        }));
        const all = [allOpt, ...memberOpts];
        if (!q) return all;
        return all.filter(
            (opt) =>
                opt.label.toLowerCase().includes(q) ||
                (opt.detail?.toLowerCase().includes(q) ?? false),
        );
    }, [mentionTrigger, members, t]);

    const activeMentionIndex =
        mentionOptions.length > 0 ? Math.min(mentionIndex, mentionOptions.length - 1) : 0;

    const autoResize = useCallback(() => {
        const el = textareaRef.current;
        if (!el) return;
        el.style.height = "auto";
        el.style.height = `${el.scrollHeight}px`;
    }, []);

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

    const handleTimelineScroll = () => {
        const scroller = scrollRef.current;
        if (!scroller) return;
        const distanceFromBottom =
            scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight;
        isNearBottomRef.current = distanceFromBottom <= 80;
    };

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

    const insertTextAtCaret = (snippet: string, replaceFrom?: number) => {
        const start = replaceFrom ?? caret;
        const end = caret;
        const next = `${input.slice(0, start)}${snippet}${input.slice(end)}`;
        const nextCaret = start + snippet.length;
        setMentionDismissed(false);
        setInput(next);
        setCaret(nextCaret);
        requestAnimationFrame(() => {
            autoResize();
            textareaRef.current?.focus();
            textareaRef.current?.setSelectionRange(nextCaret, nextCaret);
        });
    };

    const applyMention = (option: MentionOption) => {
        if (!mentionTrigger) return;
        insertTextAtCaret(option.insert, mentionTrigger.start);
    };

    const triggerMentionPicker = () => {
        const prefix = input.length > 0 && !/\s$/.test(input.slice(0, caret)) ? " @" : "@";
        insertTextAtCaret(prefix);
    };

    const previewAttachmentLabel = useCallback(
        (name: string) => t("bots.previewAttachment", { name }),
        [t],
    );

    const handleQuoteMessage = useCallback((msg: BotGroupMessage) => {
        const snippet = msg.content.trim().slice(0, 300);
        if (!snippet) return;
        const quote: MessageQuoteInput = {
            role: msg.sender.kind === "bot" ? "assistant" : "user",
            messageId: msg.msgId,
            text: `${msg.sender.name}: ${snippet}`,
        };
        setQuotes((prev) => {
            if (prev.some((item) => item.messageId === quote.messageId)) return prev;
            return [...prev.slice(-9), quote];
        });
        textareaRef.current?.focus();
    }, []);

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

    const submit = async () => {
        const trimmed = input.trim();
        const stagedIds = attachments.map((a) => a.id);
        if ((!trimmed && stagedIds.length === 0) || sending) return;
        const nextAttachments = attachments;
        const nextQuotes = quotes;
        setSending(true);
        setInput("");
        setCaret(0);
        setAttachments([]);
        setQuotes([]);
        if (textareaRef.current) textareaRef.current.style.height = "auto";
        try {
            await onSend(trimmed, {
                ...(stagedIds.length > 0 ? { attachments: stagedIds } : {}),
                ...(nextQuotes.length > 0 ? { quotes: nextQuotes } : {}),
            });
            revokeAttachmentPreviews(nextAttachments);
        } catch (err) {
            // Restore draft so the user does not lose text/attachments on failure.
            setInput(trimmed);
            setAttachments(nextAttachments);
            setQuotes(nextQuotes);
            const message = err instanceof Error ? err.message : String(err);
            showToast(t("bots.sendFailed", { message }), "error");
        } finally {
            setSending(false);
        }
    };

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

    const handleAbort = async () => {
        try {
            await onAbort();
        } catch (err) {
            const message = err instanceof Error ? err.message : String(err);
            showToast(t("bots.abortFailed", { message }), "error");
        }
    };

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

    const canSend = !sending && (input.trim().length > 0 || attachments.length > 0);
    const showComposerStop = anyBusy && !canSend;

    const onKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
        // IME guard MUST run before mention navigation so Chinese/CJK composition
        // Enter and arrow keys are never hijacked by the @mention popover.
        if (e.nativeEvent.isComposing || e.keyCode === 229) return;
        if (mentionOptions.length > 0) {
            if (e.key === "ArrowDown") {
                e.preventDefault();
                setMentionIndex((i) => (i + 1) % mentionOptions.length);
                return;
            }
            if (e.key === "ArrowUp") {
                e.preventDefault();
                setMentionIndex((i) => (i - 1 + mentionOptions.length) % mentionOptions.length);
                return;
            }
            if (e.key === "Enter" || e.key === "Tab") {
                e.preventDefault();
                const picked = mentionOptions[activeMentionIndex];
                if (picked) applyMention(picked);
                return;
            }
            if (e.key === "Escape") {
                e.preventDefault();
                setMentionDismissed(true);
                return;
            }
        }
        if (e.key === "Enter" && !e.shiftKey) {
            e.preventDefault();
            if (canSend) void submit();
        }
    };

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

            <div ref={scrollRef} className="bot-group-pane__scroll" onScroll={handleTimelineScroll}>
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
                                senderBot={
                                    msg.sender.kind === "bot"
                                        ? botById.get(msg.sender.id)
                                        : undefined
                                }
                                members={members}
                                highlighted={highlightedMsgId === msg.msgId}
                                quoteLabel={t("bots.quoteMessage")}
                                previewAttachmentLabel={previewAttachmentLabel}
                                onOpenBot={onOpenBot}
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

                    <div className="composer-dock">
                        <div className="composer-input-stack">
                            {mentionOptions.length > 0 && (
                                <div
                                    id={mentionListboxId}
                                    className="bot-mention-popover"
                                    role="listbox"
                                    aria-label={t("bots.mentionPopoverLabel")}
                                >
                                    {mentionOptions.map((opt, idx) => (
                                        <div
                                            key={opt.key}
                                            id={`${mentionListboxId}-opt-${idx}`}
                                            role="option"
                                            aria-selected={idx === activeMentionIndex}
                                            className={`bot-mention-item${idx === activeMentionIndex ? " is-active" : ""}`}
                                            onMouseDown={(e) => {
                                                e.preventDefault();
                                                applyMention(opt);
                                            }}
                                        >
                                            <span className="bot-mention-item__label">
                                                {opt.label}
                                            </span>
                                            {opt.detail && (
                                                <span className="bot-mention-item__detail">
                                                    {opt.detail}
                                                </span>
                                            )}
                                        </div>
                                    ))}
                                </div>
                            )}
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
                                                <button
                                                    type="button"
                                                    className="quote-bar__remove"
                                                    aria-label={t("message.removeQuote")}
                                                    title={t("message.removeQuote")}
                                                    disabled={sending}
                                                    onClick={() =>
                                                        setQuotes((prev) =>
                                                            prev.filter((_, idx) => idx !== i),
                                                        )
                                                    }
                                                >
                                                    <X size={12} aria-hidden="true" />
                                                </button>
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
                                                removeDisabled={sending}
                                                onRemove={() => removeAttachment(i)}
                                            />
                                        ))}
                                    </div>
                                )}
                                <textarea
                                    ref={textareaRef}
                                    rows={1}
                                    role="combobox"
                                    aria-expanded={mentionOptions.length > 0}
                                    aria-controls={
                                        mentionOptions.length > 0 ? mentionListboxId : undefined
                                    }
                                    aria-activedescendant={
                                        mentionOptions.length > 0
                                            ? `${mentionListboxId}-opt-${activeMentionIndex}`
                                            : undefined
                                    }
                                    value={input}
                                    onChange={(e) => {
                                        setMentionDismissed(false);
                                        setInput(e.target.value);
                                        setCaret(e.target.selectionStart ?? e.target.value.length);
                                        autoResize();
                                    }}
                                    onPaste={handlePaste}
                                    onClick={(e) =>
                                        setCaret(
                                            e.currentTarget.selectionStart ??
                                                e.currentTarget.value.length,
                                        )
                                    }
                                    onKeyUp={(e) =>
                                        setCaret(
                                            e.currentTarget.selectionStart ??
                                                e.currentTarget.value.length,
                                        )
                                    }
                                    onKeyDown={onKeyDown}
                                    placeholder={t("bots.groupInputPlaceholder")}
                                />
                                <div className="input-controls">
                                    <button
                                        type="button"
                                        className="prompt-button attach"
                                        aria-label={t("bots.mentionPopoverLabel")}
                                        title={t("bots.mentionPopoverLabel")}
                                        onClick={triggerMentionPicker}
                                    >
                                        <AtSign size={15} aria-hidden="true" />
                                    </button>
                                    {onStageAttachment && (
                                        <button
                                            type="button"
                                            className="prompt-button attach"
                                            aria-label={t("input.attachFiles")}
                                            title={t("input.attachFiles")}
                                            disabled={
                                                sending ||
                                                attachments.length >= ATTACHMENT_MAX_COUNT
                                            }
                                            onClick={() => void pick()}
                                        >
                                            <Paperclip size={15} aria-hidden="true" />
                                        </button>
                                    )}
                                    <div className="input-right">
                                        <button
                                            type="button"
                                            className={`prompt-button send-toggle ${showComposerStop ? "stop" : "send"}`}
                                            aria-label={
                                                showComposerStop
                                                    ? t("bots.stopGroup")
                                                    : t("bots.send")
                                            }
                                            title={
                                                showComposerStop
                                                    ? t("bots.stopGroup")
                                                    : t("bots.send")
                                            }
                                            onClick={
                                                showComposerStop
                                                    ? () => void handleAbort()
                                                    : () => void submit()
                                            }
                                            disabled={!showComposerStop && !canSend}
                                        >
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
                    </div>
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
