/**
 * BotGroupComposer — isolated composer dock for `BotGroupPane`.
 *
 * Owns draft text, caret/mention popover state, staged attachments, quotes,
 * and sending state so typing or toggling `@mention` candidates never
 * re-renders the group message timeline above it.
 */

import type { BotProfile, MessageQuoteInput } from "@taco-ai/protocol";
import { ArrowUp, AtSign, Paperclip, Square, X } from "lucide-react";
import {
    forwardRef,
    type KeyboardEvent,
    useCallback,
    useEffect,
    useId,
    useImperativeHandle,
    useMemo,
    useRef,
    useState,
} from "react";
import { AttachmentChip } from "../components/AttachmentChip";
import { useAttachments } from "../hooks/primitives/useAttachments";
import { useToast } from "../hooks/primitives/useToast";
import { useT } from "../i18n/useI18n";
import { ATTACHMENT_MAX_COUNT, type StagedAttachment, type StageFn } from "../lib/attachments";

interface MentionOption {
    readonly key: string;
    readonly insert: string;
    readonly label: string;
    readonly detail?: string;
}

const NOOP_STAGE: StageFn = () => Promise.reject(new Error("attachments unavailable"));

function revokeAttachmentPreviews(items: readonly StagedAttachment[]): void {
    for (const item of items) {
        if (item.previewUrl?.startsWith("blob:")) {
            URL.revokeObjectURL(item.previewUrl);
        }
    }
}

/** Detect an active `@query` token immediately preceding the caret. */
function findMentionTrigger(text: string, caret: number): { start: number; query: string } | null {
    const before = text.slice(0, caret);
    const match = before.match(/(?:^|[\s(])@([a-zA-Z0-9_\-\u4e00-\u9fff]*)$/);
    if (!match) return null;
    const atIndex = before.lastIndexOf("@");
    return { start: atIndex, query: match[1] ?? "" };
}

export interface BotGroupComposerHandle {
    addQuote: (quote: MessageQuoteInput) => void;
}

export interface BotGroupComposerProps {
    readonly groupId: string;
    readonly members: readonly BotProfile[];
    readonly anyBusy: boolean;
    readonly onSend: (
        text: string,
        options?: {
            readonly attachments?: string[];
            readonly quotes?: MessageQuoteInput[];
        },
    ) => Promise<void>;
    readonly onStageAttachment?: StageFn;
    readonly onAbort: () => Promise<void>;
}

export const BotGroupComposer = forwardRef<BotGroupComposerHandle, BotGroupComposerProps>(
    function BotGroupComposer(
        { groupId, members, anyBusy, onSend, onStageAttachment, onAbort },
        ref,
    ) {
        const { t } = useT();
        const { show: showToast } = useToast();
        const mentionListboxId = useId();
        const [input, setInput] = useState("");
        const [caret, setCaret] = useState(0);
        const [mentionDismissed, setMentionDismissed] = useState(false);
        const [mentionIndex, setMentionIndex] = useState(0);
        const [attachments, setAttachments] = useState<StagedAttachment[]>([]);
        const [quotes, setQuotes] = useState<MessageQuoteInput[]>([]);
        const [sending, setSending] = useState(false);
        const textareaRef = useRef<HTMLTextAreaElement | null>(null);
        const attachmentsRef = useRef(attachments);
        attachmentsRef.current = attachments;

        const prevGroupIdRef = useRef(groupId);
        // Reset staged draft items and input when switching between groups and revoke preview blob URLs.
        useEffect(() => {
            if (prevGroupIdRef.current === groupId) return;
            prevGroupIdRef.current = groupId;
            const previous = attachmentsRef.current;
            if (previous.length > 0) revokeAttachmentPreviews(previous);
            setInput("");
            setCaret(0);
            setMentionDismissed(false);
            setMentionIndex(0);
            if (textareaRef.current) textareaRef.current.style.height = "auto";
            setAttachments([]);
            setQuotes([]);
        }, [groupId]);

        useImperativeHandle(
            ref,
            () => ({
                addQuote(quote) {
                    setQuotes((prev) => {
                        if (prev.some((item) => item.messageId === quote.messageId)) return prev;
                        return [...prev.slice(-9), quote];
                    });
                    textareaRef.current?.focus();
                },
            }),
            [],
        );

        const { pick, handlePaste, removeAttachment, dragging } = useAttachments(
            attachments,
            setAttachments,
            onStageAttachment ?? NOOP_STAGE,
            Boolean(onStageAttachment) && !sending,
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
                                    <span className="bot-mention-item__label">{opt.label}</span>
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
                            aria-controls={mentionOptions.length > 0 ? mentionListboxId : undefined}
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
                                    e.currentTarget.selectionStart ?? e.currentTarget.value.length,
                                )
                            }
                            onKeyUp={(e) =>
                                setCaret(
                                    e.currentTarget.selectionStart ?? e.currentTarget.value.length,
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
                                    disabled={sending || attachments.length >= ATTACHMENT_MAX_COUNT}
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
                                        showComposerStop ? t("bots.stopGroup") : t("bots.send")
                                    }
                                    title={showComposerStop ? t("bots.stopGroup") : t("bots.send")}
                                    onClick={
                                        showComposerStop
                                            ? () => void onAbort()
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
        );
    },
);
