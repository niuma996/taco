/**
 * SubagentPanel — right-side panel listing this session's subagents with the
 * selected one's message stream below.
 *
 * The list is passed in from the caller (derived once in `App`) rather than
 * re-derived from `messages` here, so streaming updates avoid scanning the
 * transcript twice. The detail area reuses
 * SubagentContext's live / history readers: live wins, and history is pulled
 * on open and whenever the selected conversation starts or settles another run.
 */

import { ChevronDown, ChevronRight, ChevronUp } from "lucide-react";
import {
    memo,
    type ReactElement,
    type RefObject,
    useCallback,
    useEffect,
    useMemo,
    useRef,
    useState,
} from "react";
import type { DragHandleProps } from "../../hooks/primitives/useDragResize";
import { useStickToBottom } from "../../hooks/primitives/useStickToBottom";
import { useMessageWindow } from "../../hooks/useMessageWindow";
import { useSubagent } from "../../hooks/useSubagent";
import { useT } from "../../i18n/useI18n";
import { assignDistinctBotAvatars, pickDefaultBotAvatar } from "../../lib/botAvatar";
import { messageIdentityKey } from "../../lib/chat/sessionState";
import { filterSubagents, type SubagentEntry } from "../../lib/chat/subagentList";
import { BotAvatar } from "../bots/BotAvatar";
import { ErrorBoundary } from "../ErrorBoundary";
import { Message } from "../Message";
import { PaneSearch } from "../PaneSearch";
import { Badge } from "../ui/Badge";
import { Button } from "../ui/Button";
import { Clamp } from "../ui/Clamp";
import { IconButton } from "../ui/IconButton";
import { RightPanel } from "./RightPanel";
import { SubagentRow } from "./SubagentRow";

/** Both the prompt block and a user bubble in this pane clamp to this many
 *  lines — the panel is a side column, so anything longer has to fold. */
const PROMPT_MAX_LINES = 5;

/** Assign within each turn group over the full list so search filtering and
 *  collapsed history never recolor cards, and a busy history never eats the
 *  current turn's palette. */
function assignSubagentAvatars(entries: readonly SubagentEntry[]): Map<string, string> {
    const avatars = assignDistinctBotAvatars(
        entries.filter((entry) => entry.isCurrentTurn).map((entry) => entry.firstToolCallId),
    );
    for (const [seed, avatar] of assignDistinctBotAvatars(
        entries.filter((entry) => !entry.isCurrentTurn).map((entry) => entry.firstToolCallId),
    )) {
        avatars.set(seed, avatar);
    }
    return avatars;
}

export function SubagentPanel({
    entries,
    open,
    selectedSubSessionId,
    onSelect,
    onClose,
    onStopSubagent,
    resizeHandleProps,
    resizeLabel,
    sessionKey,
}: {
    entries: readonly SubagentEntry[];
    open: boolean;
    selectedSubSessionId: string | null;
    onSelect: (subSessionId: string) => void;
    onClose: () => void;
    /** Stop one running subagent (subagent.abort); rows hide the button without it. */
    onStopSubagent?: (subSessionId: string) => void;
    resizeHandleProps?: DragHandleProps;
    resizeLabel?: string;
    /** Reset panel-local disclosure state when the active session changes. */
    sessionKey?: string;
}): ReactElement | null {
    const { t } = useT();
    const [query, setQuery] = useState("");
    const [searchOpen, setSearchOpen] = useState(false);
    const [historyOpen, setHistoryOpen] = useState({ key: sessionKey, open: false });
    const [listCollapsed, setListCollapsed] = useState({ key: sessionKey, collapsed: false });

    const shown = useMemo(() => filterSubagents(entries, query), [entries, query]);
    const avatars = useMemo(() => assignSubagentAvatars(entries), [entries]);
    const avatarFor = (seed: string): string => avatars.get(seed) ?? pickDefaultBotAvatar(seed);
    const earlierEntries = useMemo(
        () => entries.filter((entry) => !entry.isCurrentTurn),
        [entries],
    );
    const shownCurrent = shown.filter((entry) => entry.isCurrentTurn);
    const shownEarlier = shown.filter((entry) => !entry.isCurrentTurn);
    const searching = query.trim() !== "";
    const historyExpanded = searching || (historyOpen.key === sessionKey && historyOpen.open);
    const selected: SubagentEntry | null =
        entries.find((e) => e.subSessionId === selectedSubSessionId) ?? null;
    const canCollapseList = selected !== null && selected.subSessionId !== null;
    const selectionCollapsed =
        canCollapseList && listCollapsed.key === sessionKey && listCollapsed.collapsed;
    const toggleList = () => {
        if (!selectionCollapsed) {
            setSearchOpen(false);
            setQuery("");
        }
        setListCollapsed({ key: sessionKey, collapsed: !selectionCollapsed });
    };
    useEffect(() => {
        if (canCollapseList) return;
        setListCollapsed((current) =>
            current.collapsed ? { key: current.key, collapsed: false } : current,
        );
    }, [canCollapseList]);

    const hasRunning = entries.some(
        (entry) => entry.status === "running" || entry.status === "background",
    );
    const [now, setNow] = useState(() => Date.now());
    useEffect(() => {
        if (!open || !hasRunning || selectionCollapsed) return;
        setNow(Date.now());
        const timer = window.setInterval(() => setNow(Date.now()), 1000);
        return () => window.clearInterval(timer);
    }, [open, hasRunning, selectionCollapsed]);

    // The detail div is shared across selections, so a new selection must
    // re-pin; `open` is in the key because the div does not exist while closed.
    const detailRef = useRef<HTMLDivElement | null>(null);
    useStickToBottom(detailRef, open ? selectedSubSessionId : null);

    if (!open) return null;

    const selectedDetails =
        selected !== null && selected.subSessionId !== null ? (
            <>
                <span className="subagent-panel-title-sep" aria-hidden="true">
                    ·
                </span>
                <BotAvatar
                    bot={{
                        name: selected.agentType,
                        avatar: avatarFor(selected.firstToolCallId),
                    }}
                    size="sm"
                />
                <span className="subagent-panel-selected-type">{selected.agentType}</span>
                {selected.description !== "" && (
                    <span className="subagent-panel-selected-desc">{selected.description}</span>
                )}
            </>
        ) : null;

    return (
        <RightPanel
            title={
                searchOpen && !selectionCollapsed ? null : (
                    <span
                        className="right-panel-heading"
                        title={
                            selectionCollapsed && selected
                                ? selected.description || selected.agentType
                                : undefined
                        }
                    >
                        <span className="subagent-panel-title">{t("subagents.title")}</span>
                        {selectionCollapsed && selectedDetails}
                    </span>
                )
            }
            actions={
                <>
                    {canCollapseList && (
                        <IconButton
                            size="md"
                            onClick={toggleList}
                            aria-label={
                                selectionCollapsed
                                    ? t("subagents.expandList")
                                    : t("subagents.collapseList")
                            }
                            title={
                                selectionCollapsed
                                    ? t("subagents.expandList")
                                    : t("subagents.collapseList")
                            }
                            aria-expanded={!selectionCollapsed}
                        >
                            {selectionCollapsed ? (
                                <ChevronDown size={14} aria-hidden="true" />
                            ) : (
                                <ChevronUp size={14} aria-hidden="true" />
                            )}
                        </IconButton>
                    )}
                    {!selectionCollapsed && (
                        <PaneSearch
                            query={query}
                            onQueryChange={setQuery}
                            onOpenChange={setSearchOpen}
                        />
                    )}
                </>
            }
            onClose={onClose}
            closeLabel={t("app.dismiss")}
            className={`subagent-panel right-panel-shell${selectionCollapsed ? " subagent-panel--list-collapsed" : ""}`}
            resizeHandleProps={resizeHandleProps}
            resizeLabel={resizeLabel}
        >
            {!selectionCollapsed &&
                (entries.length === 0 ? (
                    <div className="subagent-panel-empty">{t("subagents.empty")}</div>
                ) : shown.length === 0 ? (
                    <div className="subagent-panel-no-match">{t("subagents.noMatch")}</div>
                ) : (
                    <div className="subagent-panel-list-scroll">
                        <ul className="subagent-panel-list">
                            {shownCurrent.map((entry) => (
                                <SubagentRow
                                    key={entry.firstToolCallId}
                                    entry={entry}
                                    selected={entry.subSessionId === selectedSubSessionId}
                                    now={now}
                                    avatar={avatarFor(entry.firstToolCallId)}
                                    onSelect={onSelect}
                                    onStop={onStopSubagent}
                                />
                            ))}
                            {shownEarlier.length > 0 && (
                                <>
                                    <li className="subagent-group-header">
                                        <button
                                            type="button"
                                            className="subagent-group-toggle"
                                            aria-expanded={historyExpanded}
                                            disabled={searching}
                                            onClick={() =>
                                                setHistoryOpen((current) => ({
                                                    key: sessionKey,
                                                    open:
                                                        current.key === sessionKey
                                                            ? !current.open
                                                            : true,
                                                }))
                                            }
                                        >
                                            <ChevronRight
                                                size={12}
                                                className={`subagent-group-chevron${historyExpanded ? " is-expanded" : ""}`}
                                                aria-hidden="true"
                                            />
                                            <span className="subagent-group-label">
                                                {t("subagents.earlierGroup")}
                                            </span>
                                            <Badge size="xs" tone="neutral" tabular>
                                                {searching
                                                    ? shownEarlier.length
                                                    : earlierEntries.length}
                                            </Badge>
                                        </button>
                                    </li>
                                    {historyExpanded &&
                                        shownEarlier.map((entry) => (
                                            <SubagentRow
                                                key={entry.firstToolCallId}
                                                entry={entry}
                                                selected={
                                                    entry.subSessionId === selectedSubSessionId
                                                }
                                                now={now}
                                                avatar={avatarFor(entry.firstToolCallId)}
                                                onSelect={onSelect}
                                                onStop={onStopSubagent}
                                            />
                                        ))}
                                </>
                            )}
                        </ul>
                    </div>
                ))}
            <div className="subagent-panel-detail-host">
                <div className="subagent-panel-detail" ref={detailRef}>
                    {selected === null || selected.subSessionId === null ? (
                        // "Select one above" points at the list; with no subagents
                        // at all its own empty message is the whole story, and the
                        // two lines read as a contradiction.
                        entries.length > 0 && (
                            <div className="subagent-panel-select-prompt">
                                {t("subagents.selectPrompt")}
                            </div>
                        )
                    ) : (
                        // Keyed by subSessionId so switching subagents resets the
                        // detail's own load / error state instead of carrying it over.
                        <ErrorBoundary key={selected.subSessionId}>
                            <SubagentDetail
                                entry={selected}
                                subSessionId={selected.subSessionId}
                                scrollRef={detailRef}
                            />
                        </ErrorBoundary>
                    )}
                </div>
            </div>
        </RightPanel>
    );
}

/**
 * A live tail may begin at a continuation, so always reconcile history on open
 * and on run transitions. The workspace merges it into the canonical child stream.
 */
const SubagentDetail = memo(function SubagentDetail({
    entry,
    subSessionId,
    scrollRef,
}: {
    entry: SubagentEntry;
    subSessionId: string;
    scrollRef: RefObject<HTMLElement | null>;
}): ReactElement {
    const { t } = useT();
    const { liveMessagesFor, historyMessagesFor, loadSubagentHistory, holdSubagentSession } =
        useSubagent();

    useEffect(() => holdSubagentSession?.(subSessionId), [holdSubagentSession, subSessionId]);

    const live = liveMessagesFor(subSessionId);
    const history = historyMessagesFor(subSessionId);
    const shown = live.length > 0 ? live : history;
    const hasContent = shown.length > 0;
    // Reset the render window once loaded history arrives, because its older
    // rows precede the live tail and would otherwise all mount at once. Once
    // the user expanded earlier rows, leave their window where it is.
    const expandedEarlier = useRef(false);
    const [windowPhase, setWindowPhase] = useState<"live" | "history">(() =>
        history.length > 0 ? "history" : "live",
    );
    if (windowPhase === "live" && history.length > 0 && !expandedEarlier.current) {
        setWindowPhase("history");
    }
    const windowKey = windowPhase === "history" ? `${subSessionId}:history` : subSessionId;
    const { start: windowStart, showEarlier } = useMessageWindow(shown, windowKey, scrollRef);
    const messageKeys = useMemo(() => {
        const occurrences = new Map<string, number>();
        return shown.map((message) => {
            const identity = messageIdentityKey(message);
            const occurrence = occurrences.get(identity) ?? 0;
            occurrences.set(identity, occurrence + 1);
            return occurrence === 0 ? identity : `${identity}#${occurrence}`;
        });
    }, [shown]);

    const settled = entry.status === "ok" || entry.status === "error" || entry.status === "aborted";
    const pullKey = `${settled ? "settled" : "open"}:${entry.conversationRunId ?? ""}:${entry.conversationStatus ?? ""}:${entry.conversationToolCallId ?? ""}`;
    const [loading, setLoading] = useState(false);
    const [pulledKey, setPulledKey] = useState<string | null>(null);
    const [error, setError] = useState<string | null>(null);
    const pullGeneration = useRef(0);

    const pull = useCallback(
        (key: string) => {
            const generation = ++pullGeneration.current;
            setPulledKey(key);
            setLoading(true);
            setError(null);
            loadSubagentHistory(subSessionId)
                .catch((e: unknown) => {
                    if (generation === pullGeneration.current)
                        setError(e instanceof Error ? e.message : String(e));
                })
                .finally(() => {
                    if (generation === pullGeneration.current) setLoading(false);
                });
        },
        [loadSubagentHistory, subSessionId],
    );

    useEffect(() => {
        if (pulledKey === pullKey) return;
        pull(pullKey);
    }, [pullKey, pulledKey, pull]);

    return (
        <>
            {entry.prompt !== "" && (
                <div className="subagent-detail-prompt">
                    <span className="subagent-detail-prompt-label">
                        {t("subagents.promptLabel")}
                    </span>
                    <Clamp lines={PROMPT_MAX_LINES} className="subagent-detail-prompt-text">
                        {entry.prompt}
                    </Clamp>
                </div>
            )}
            {error !== null && (
                <div className="subagent-detail-error">
                    <div role="alert">
                        {t("subagents.historyFailed")}: {error}
                    </div>
                    <div className="subagent-detail-retry">
                        <Button variant="ghost" onClick={() => pull(pullKey)}>
                            {t("subagents.retry")}
                        </Button>
                    </div>
                </div>
            )}
            {!hasContent && error === null && (
                <div className="subagent-detail-status">
                    {loading || pulledKey === null
                        ? entry.status === "running" || entry.status === "background"
                            ? t("subagents.starting")
                            : t("subagents.loading")
                        : t("subagents.noMessages")}
                </div>
            )}
            {hasContent && (
                <div className="subagent-detail-stream">
                    {windowStart > 0 && (
                        <Button
                            variant="ghost"
                            size="sm"
                            className="chat-show-earlier"
                            onClick={() => {
                                expandedEarlier.current = true;
                                showEarlier();
                            }}
                        >
                            {t("message.showEarlier", { count: windowStart })}
                        </Button>
                    )}
                    {shown.slice(windowStart).map((m, offset) => {
                        const index = windowStart + offset;
                        return (
                            <Message
                                key={messageKeys[index] ?? messageIdentityKey(m)}
                                m={m}
                                clampLines={PROMPT_MAX_LINES}
                            />
                        );
                    })}
                </div>
            )}
        </>
    );
});
