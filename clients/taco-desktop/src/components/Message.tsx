/**
 * Message — single message renderer (user / system / tool / assistant).
 * Assistant messages contain thinking blocks (ThinkingBlock, defined here)
 * + markdown + tool cards.
 *
 * We don't render a top role label (user/assistant/tool/system text + icon)
 * — the message kind is conveyed by background color and content shape,
 * cutting visual noise.
 */

import type {
    CheckpointEntry,
    CommandPermissionRequest,
    CommandPermissionScope,
    MessageQuoteInput,
    UserMessageSegment,
} from "@taco-ai/protocol";
import { ChevronRight, RefreshCw } from "lucide-react";
import { memo, useEffect, useLayoutEffect, useRef, useState } from "react";
import { useStickToBottomController } from "../hooks/primitives/useStickToBottom";
import type { UseCheckpointsPaneResult } from "../hooks/useCheckpointsPane";
import { useT } from "../i18n/useI18n";
import {
    isEmptyAssistant,
    type UiMessage,
    type UiThinkingBlock,
    type UiToolCall,
} from "../lib/chat/chatUtils";
import { AssistantMarkdown } from "./AssistantMarkdown";
import { AttachmentChip } from "./AttachmentChip";
import {
    CommandPermissionPrompt,
    type CommandPermissionPromptRequest,
} from "./CommandPermissionPrompt";
import { MessageMeta } from "./MessageMeta";
import { ToolCardShell } from "./ToolCardShell";
import { Clamp } from "./ui/Clamp";

function UserText({ text, clampLines }: { text: string; clampLines?: number }) {
    return clampLines === undefined ? (
        <div className="message-text">{text}</div>
    ) : (
        <Clamp lines={clampLines} className="message-text">
            {text}
        </Clamp>
    );
}

function UserQuote({
    quote,
    clampLines,
    onJumpToMessage,
}: {
    quote: Extract<UserMessageSegment, { type: "quote" }>;
    clampLines?: number;
    onJumpToMessage?: (messageId: string) => void;
}) {
    const { t } = useT();
    const file = quote.attachment?.path ? quote.attachment : undefined;
    const name = quote.name || quote.attachment?.name;
    const isMedia = quote.kind === "file" || quote.kind === "image";
    const unavailable = isMedia ? !file : !quote.text;
    const label = quote.role ? t(`message.quote.${quote.role}`) : t(`message.quote.${quote.kind}`);
    const canJump = Boolean(quote.messageId && onJumpToMessage);
    const quoteClamp = clampLines ?? 6;
    return (
        <blockquote className="message-quote">
            {canJump && quote.messageId && onJumpToMessage ? (
                <button
                    type="button"
                    className="message-quote-label message-quote-jump"
                    onClick={() => onJumpToMessage(quote.messageId as string)}
                    title={t("message.quote.jumpToSource")}
                >
                    {label}
                </button>
            ) : (
                <div className="message-quote-label">{label}</div>
            )}
            {quote.text && (
                <Clamp lines={quoteClamp} className="message-text">
                    {quote.text}
                </Clamp>
            )}
            {name && name !== file?.name && <div className="message-text">{name}</div>}
            {file && (
                <AttachmentChip
                    name={file.name}
                    size={file.size}
                    kind={file.kind}
                    path={file.path}
                />
            )}
            {unavailable && (
                <div className="message-quote-label">{t("message.quote.unavailable")}</div>
            )}
        </blockquote>
    );
}

/**
 * memo: applyEventToMessages emits a new reference only for the affected
 * message, so the rest of the list keeps referential equality. Shallow-
 * comparing `m` lets completed messages skip re-rendering during streaming,
 * avoiding per-push re-runs of the full conversation's shiki markdown
 * pipeline.
 */
export const Message = memo(function Message({
    m,
    isLastInTurn = false,
    isTurnInProgress = false,
    clampLines,
    highlighted,
    onCommandPermission,
    pendingPermissionRequests,
    checkpoint,
    onRestoreCheckpoint,
    checkpointRestoringId,
    runInFlight,
    workspaceCwd,
    onQuote,
    onFork,
    forking,
    onRetry,
    retrying,
    onJumpToMessage,
}: {
    m: UiMessage;
    /**
     * This message closes its turn (user row, or the final assistant of the
     * chain the previous user triggered). Decides whether a meta row belongs.
     */
    isLastInTurn?: boolean;
    /**
     * The turn containing this message is still running (tool running, or the
     * session is busy). When true the meta row is hidden even on a closing
     * message — it shows up only after the turn actually settles.
     */
    isTurnInProgress?: boolean;
    /**
     * Collapse the user bubble's text to this many lines, expanding on click.
     * The subagent panel sets it because its stream is a narrow side pane whose
     * prompt can run far past the fold; the main chat has the width to show a
     * prompt in full, so it leaves this unset.
     */
    clampLines?: number;
    /**
     * Mark the row as the landing spot of a guide or quote jump.
     */
    highlighted?: boolean;
    onCommandPermission?: (
        requestId: string,
        approved: boolean,
        scope: CommandPermissionScope,
    ) => void;
    /** requestId → request, for approvals still awaiting a decision. Passed as a
     *  live reference rather than a lookup fn so `memo` stays effective. */
    pendingPermissionRequests?: Readonly<Record<string, CommandPermissionRequest>>;
    checkpoint?: CheckpointEntry;
    onRestoreCheckpoint?: UseCheckpointsPaneResult["restore"];
    checkpointRestoringId?: string | null;
    runInFlight?: boolean;
    workspaceCwd?: string;
    onQuote?: (quote: MessageQuoteInput) => void;
    onFork?: (message: UiMessage) => void;
    forking?: boolean;
    onRetry?: () => void;
    retrying?: boolean;
    onJumpToMessage?: (messageId: string) => void;
}) {
    const { t } = useT();
    const showMeta = (isLastInTurn && !isTurnInProgress) || Boolean(onRetry);
    if (m.kind === "user") {
        const copyText =
            m.text ||
            (m.userSegments
                ?.filter((s) => s.type === "quote")
                .map((s) => s.text || s.name || "")
                .filter(Boolean)
                .join("\n") ??
                "");
        return (
            <div className="message-row message-row--user">
                <div
                    className={`message user${highlighted ? " message--navigation-target" : ""}`}
                    data-message-id={m.id}
                >
                    {m.agentProvenance && (
                        <div className="message-agent-provenance">
                            <span>
                                {t(
                                    m.agentProvenance.relation === "parent"
                                        ? "message.parentAgent"
                                        : "message.peerAgent",
                                )}
                            </span>
                            {m.agentProvenance.senderSessionId && (
                                <span className="message-agent-sender">
                                    {m.agentProvenance.senderSessionId}
                                </span>
                            )}
                        </div>
                    )}
                    {m.images && m.images.length > 0 && (
                        <div className="message-images">
                            {m.images.map((img, i) => (
                                <img
                                    key={`${img.mimeType}-${img.data.slice(0, 8)}-${img.data.slice(-8)}-${i}`}
                                    className="message-image"
                                    src={`data:${img.mimeType};base64,${img.data}`}
                                    alt=""
                                />
                            ))}
                        </div>
                    )}
                    {m.attachments && m.attachments.length > 0 && (
                        <div className="message-attachments">
                            {m.attachments.map((a, i) => (
                                <AttachmentChip
                                    key={`${a.path || a.name}-${i}`}
                                    name={a.name}
                                    size={a.size}
                                    kind={a.kind}
                                    path={a.path}
                                />
                            ))}
                        </div>
                    )}
                    {m.userSegments?.length ? (
                        m.userSegments.map((segment, index) =>
                            segment.type === "quote" ? (
                                <UserQuote
                                    key={index}
                                    quote={segment}
                                    clampLines={clampLines}
                                    onJumpToMessage={onJumpToMessage}
                                />
                            ) : (
                                <UserText key={index} text={segment.text} clampLines={clampLines} />
                            ),
                        )
                    ) : (
                        <UserText text={m.text} clampLines={clampLines} />
                    )}
                </div>
                {showMeta && (
                    <MessageMeta
                        ts={m.ts}
                        text={copyText}
                        onQuote={
                            onQuote && copyText.trim()
                                ? () => onQuote({ role: "user", messageId: m.id, text: copyText })
                                : undefined
                        }
                        onFork={
                            onFork && m.entryId && !m.agentProvenance ? () => onFork(m) : undefined
                        }
                        forking={forking}
                        onRetry={onRetry}
                        retrying={retrying}
                    />
                )}
            </div>
        );
    }
    if (m.kind === "system") {
        const modelConnection = m.failureKind === "modelConnection";
        return (
            <div className="message system">
                <div className="message-text" title={modelConnection ? m.text : undefined}>
                    {modelConnection ? `⚠ ${t("message.modelConnectionInterrupted")}` : m.text}
                </div>
                {onRetry && (
                    <button
                        type="button"
                        className="message-system-retry"
                        onClick={onRetry}
                        disabled={retrying}
                        aria-label={t("message.retryAction")}
                        title={t("message.retryAction")}
                    >
                        <RefreshCw size={12} aria-hidden="true" />
                        <span>{t("message.retryAction")}</span>
                    </button>
                )}
            </div>
        );
    }
    if (m.kind === "tool") {
        return (
            <div className="message tool">
                <div className="message-text">{m.text}</div>
            </div>
        );
    }
    // A settled turn with nothing to show must not leave an empty frame; while
    // in flight the empty bubble is the streaming placeholder.
    if (isEmptyAssistant(m) && !isTurnInProgress) return null;
    return (
        <div
            className={`message-row message-row--assistant${
                isLastInTurn ? " message-row--final" : ""
            }`}
        >
            <div
                className={`message assistant${highlighted ? " message--navigation-target" : ""}`}
                data-quote-target-id={m.id}
            >
                {m.thinking.map((b, i) => (
                    <ThinkingBlock key={`${m.id}-think-${i}`} block={b} />
                ))}
                {m.text && (
                    <AssistantMarkdown text={m.text} streaming={isTurnInProgress && isLastInTurn} />
                )}
                {m.tools.map((tool) => (
                    <ToolCardShell key={`${m.id}-${tool.id}`} tool={tool}>
                        <CommandPermissionActions
                            tool={tool}
                            onResolve={onCommandPermission}
                            pendingPermissionRequests={pendingPermissionRequests}
                        />
                    </ToolCardShell>
                ))}
            </div>
            {showMeta && (
                <MessageMeta
                    ts={m.ts}
                    text={m.text}
                    onQuote={
                        onQuote && m.text.trim()
                            ? () => onQuote({ role: "assistant", messageId: m.id, text: m.text })
                            : undefined
                    }
                    onFork={
                        onFork &&
                        m.entryId &&
                        m.stopReason !== "error" &&
                        m.stopReason !== "aborted" &&
                        m.stopReason !== "deferred"
                            ? () => onFork(m)
                            : undefined
                    }
                    forking={forking}
                    onRetry={onRetry}
                    retrying={retrying}
                    checkpoint={checkpoint}
                    onRestoreCheckpoint={onRestoreCheckpoint}
                    checkpointRestoringId={checkpointRestoringId}
                    runInFlight={runInFlight}
                    workspaceCwd={workspaceCwd}
                />
            )}
        </div>
    );
});

function CommandPermissionActions({
    tool,
    onResolve,
    pendingPermissionRequests,
}: {
    tool: UiToolCall;
    onResolve?: (requestId: string, approved: boolean, scope: CommandPermissionScope) => void;
    pendingPermissionRequests?: Readonly<Record<string, CommandPermissionRequest>>;
}) {
    const request = (
        tool.details as { commandPermission?: CommandPermissionPromptRequest } | undefined
    )?.commandPermission;
    if (!request || !onResolve) return null;
    // The pending table, not the card's status, decides this. A background spawn's
    // card reads `ok` from the moment it launches, so a status gate hides every
    // approval a running subagent asks for. The table is cleared by the
    // `command_permission.resolved` push on every settle path. Falling back to
    // `running` when no table is supplied keeps callers that don't track approvals working.
    const stillPending = pendingPermissionRequests
        ? request.requestId in pendingPermissionRequests
        : tool.status === "running";
    if (!stillPending) return null;
    return (
        <CommandPermissionPrompt
            request={request}
            onResolve={onResolve}
            className="tool-card-permission"
        />
    );
}

function ThinkingBlock({ block }: { block: UiThinkingBlock }) {
    const { t } = useT();
    // Streaming blocks default open; historical / completed blocks default
    // closed. We layer a `userOverridden` flag on top so manual clicks always
    // win — until the block's default flips (e.g. streaming → completed), at
    // which point we clear the override and re-apply the default. A plain
    // useState would freeze the initial default and never auto-collapse when
    // the block finishes.
    const [userOverridden, setUserOverridden] = useState(false);
    // An open block renders capped at ~10 lines with internal scroll (newest
    // line visible) until the user explicitly expands it to full height.
    const [expanded, setExpanded] = useState(false);
    const [overflowing, setOverflowing] = useState(false);
    const [showFade, setShowFade] = useState(false);
    const scrollRef = useRef<HTMLDivElement>(null);
    const isHistorical = block.isHistorical === true;
    const isStreaming = !isHistorical && block.endedAt === undefined;
    const defaultOpen = isStreaming;
    // biome-ignore lint/correctness/useExhaustiveDependencies: intentional — effect must re-run when the block transitions from streaming to completed so the user override resets and the block auto-collapses.
    useEffect(() => {
        setUserOverridden(false);
        setExpanded(false);
    }, [block.endedAt]);
    const open = userOverridden ? !defaultOpen : defaultOpen;
    const toggle = () => {
        setUserOverridden((prev) => !prev);
        setExpanded(false);
    };

    // The body stays mounted while the block is closed so the collapse can
    // animate: a block that unmounts its body disappears in one frame. The
    // viewport and the full text are the same element with a height cap
    // toggled on it, so switching between preview and expanded never swaps
    // the node — the capped form is just the same body with a max-height.
    //
    // A block that was never opened keeps no body at all: a long transcript
    // is mostly closed historical blocks, and mounting their text would cost
    // DOM for nothing.
    const hasBody = !block.redacted && block.thinking.length > 0;
    const [bodyMounted, setBodyMounted] = useState(false);
    // Layout effect, not effect: a streaming block must show its body on the
    // first frame it renders, not one frame later.
    useLayoutEffect(() => {
        if (open && hasBody) setBodyMounted(true);
    }, [open, hasBody]);

    // Keep the preview on the newest line while the user hasn't scrolled
    // away. Keyed on the preview being mounted: the node only exists then.
    const previewMounted = open && !expanded && hasBody;
    useStickToBottomController(scrollRef, previewMounted);

    // The expand affordance only exists when the content actually exceeds the
    // preview cap; short blocks read in full without it.
    // biome-ignore lint/correctness/useExhaustiveDependencies: block.thinking is the trigger — growing content can cross the cap and must re-measure overflow.
    useEffect(() => {
        const el = scrollRef.current;
        if (!el || expanded || !open) return;
        setOverflowing(el.scrollHeight > el.clientHeight + 1);
    }, [block.thinking, expanded, open]);

    const handleScroll = () => {
        const el = scrollRef.current;
        if (!el) return;
        setShowFade(el.scrollTop > 0);
    };

    const label = (() => {
        if (block.redacted) return t("message.thinkingRedacted");
        if (isStreaming) return t("message.thinkingStreaming");
        if (isHistorical) return t("message.thinkingDone");
        const endedAt = block.endedAt as number;
        const seconds = (endedAt - (block.startedAt ?? endedAt)) / 1000;
        return t("message.thinkingDuration", { seconds: seconds.toFixed(1) });
    })();

    return (
        <div className="thinking-block">
            <button type="button" className="thinking-header" onClick={toggle} aria-expanded={open}>
                <ChevronRight
                    size={11}
                    className={`thinking-chevron ${open ? "thinking-chevron--open" : ""}`}
                    aria-hidden="true"
                />
                <span>{label}</span>
            </button>
            {bodyMounted && (
                <div className="ui-collapse" data-open={open && hasBody}>
                    <div className="thinking-collapse-body">
                        <div
                            ref={scrollRef}
                            className={`thinking-body ${
                                expanded ? "thinking-body--full" : "thinking-body--preview"
                            }`}
                            onScroll={handleScroll}
                        >
                            <span>{block.thinking}</span>
                        </div>
                        {!expanded && showFade && (
                            <div className="thinking-fade" aria-hidden="true" />
                        )}
                        {!expanded && overflowing && (
                            <button
                                type="button"
                                className="thinking-expand"
                                onClick={() => setExpanded(true)}
                            >
                                {t("message.thinkingShowAll")}
                            </button>
                        )}
                    </div>
                </div>
            )}
        </div>
    );
}
