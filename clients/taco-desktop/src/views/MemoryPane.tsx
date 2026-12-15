/**
 * MemoryPane — memory panel view (shown when mainView = 'memory').
 *
 * Pure view: data is held by ConfigurationMemoryController and passed via props.
 * Page header: the source tabs, with the consolidation trigger pinned to their
 * right. Left column: a type filter, the global MEMORY.md, live topics grouped by
 * recency, and a collapsed archive. Right column: the selected entry.
 *
 * The consolidation controls used to sit above every entry, which made a
 * workspace-level setting read as part of the document below it. They now open
 * in a dialog of their own, and a pending preview keeps a dot on the trigger so
 * the state is still visible from the reading view.
 */

import {
    ChevronRight,
    FolderKanban,
    Globe2,
    Layers3,
    Pencil,
    RefreshCw,
    RotateCcw,
    Save,
    Sparkles,
    Trash,
} from "lucide-react";
import { type KeyboardEvent, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { AssistantMarkdown } from "../components/AssistantMarkdown";
import { ConfirmModal } from "../components/ConfirmModal";
import { type MemoryDreamActions, MemoryDreamPanel } from "../components/memory/MemoryDreamPanel";
import { PaneHeader } from "../components/PaneHeader";
import { Badge } from "../components/ui/Badge";
import { Button } from "../components/ui/Button";
import { EmptyState } from "../components/ui/EmptyState";
import { IconButton } from "../components/ui/IconButton";
import { Modal } from "../components/ui/Modal";
import { SourceTabsBar } from "../components/ui/SourceTabsBar";
import { useNow } from "../hooks/useNow";
import { useT, useUiLanguage } from "../i18n/useI18n";
import type {
    MemoryConflictPayload,
    MemoryEditState,
    MemoryListResult,
    MemoryTopicEntry,
} from "../lib/memoryPaneTypes";
import { MEMORY_ARCHIVE_PREFIX, MEMORY_ROOT_ID, memoryTopicRowId } from "../lib/memoryPaneTypes";
import { formatRelativeTime } from "../lib/relativeTime";

const TOPIC_TYPES = ["user", "feedback", "project", "reference"] as const;
type TopicType = (typeof TOPIC_TYPES)[number];
type TypeFilter = "all" | TopicType;
const FILTERS: readonly TypeFilter[] = ["all", ...TOPIC_TYPES];

/** Mirrors `packages/sidecar/src/memory/contextBlock.ts` shared topic budget constants. */
const MAX_TOPIC_NOTES = 100;
const MAX_TOPIC_BYTES = 32 * 1024;
const TOPIC_NAME_MAX_CHARS = 160;
const TOPIC_DESCRIPTION_MAX_CHARS = 80;
const UTF8_ENCODER = new TextEncoder();

function estimateMemoryTopicBudget(topics: readonly MemoryTopicEntry[]): {
    count: number;
    bytes: number;
    ratio: number;
    overBudget: boolean;
} {
    let bytes = 0;
    for (const topic of topics) {
        const name = topic.name
            .replace(/[\r\n]+/g, " ")
            .trim()
            .slice(0, TOPIC_NAME_MAX_CHARS);
        const description = topic.description
            .replace(/[\r\n]+/g, " ")
            .trim()
            .slice(0, TOPIC_DESCRIPTION_MAX_CHARS);
        const line = `- [${topic.type}] ${name} — ${description} — ${topic.id}\n`;
        bytes += UTF8_ENCODER.encode(line).length;
    }
    const count = topics.length;
    const rawRatio = Math.max((count / MAX_TOPIC_NOTES) * 100, (bytes / MAX_TOPIC_BYTES) * 100);
    return {
        count,
        bytes,
        ratio: Math.min(100, rawRatio),
        overBudget: count > MAX_TOPIC_NOTES || bytes > MAX_TOPIC_BYTES,
    };
}

type MemoryTab = "effective" | "human" | "current" | "associated" | "managed-global";

const CLEAN_EDIT_STATE: MemoryEditState = { dirty: false, discard: () => {} };

export interface MemoryPaneProps {
    data: MemoryListResult | null;
    loading: boolean;
    error: string | null;
    /** Defaults to MEMORY_ROOT_ID. After deleting a topic, the controller falls back to MEMORY_ROOT_ID. */
    selectedId: string;
    onSelect: (id: string) => void;
    /** The controller issues the RPC and refetches. The component only surfaces conflict results; toast handling stays in the controller. */
    onSaveMemory: (
        content: string,
        baseHash: string,
    ) => Promise<{ ok: true } | { ok: false; conflict: MemoryConflictPayload }>;
    /** Resolves false when the delete failed (already notified by the host). */
    onDeleteTopic: (
        id: string,
        memoryLayer?: "current" | "workspace" | "managed-global",
    ) => Promise<boolean | undefined>;
    onRefresh: () => void;
    /** Held by the controller to prevent duplicate submits. */
    saving: boolean;
    /** Current target identity; changing it resets pane-local source selection. */
    target?: string;
    /** Notifies the hosting shell (e.g. ConfigModal) about MEMORY.md edits, and
     *  hands it the handle that drops them. */
    onDirtyChange?: (state: MemoryEditState) => void;
    /** Consolidation controls; absent in hosts that do not expose dream RPCs. */
    dream?: MemoryDreamActions & {
        dreamConfig: import("../hooks/useMemoryPane").MemoryDreamConfig | null;
        onSaveConfig: (
            config: import("../hooks/useMemoryPane").MemoryDreamConfig,
        ) => Promise<boolean>;
    };
}

function lastSegment(value: string): string {
    return (
        value
            .replace(/[\\/]+$/, "")
            .split(/[\\/]/)
            .pop() || value
    );
}

function lastActivityMs(topic: MemoryTopicEntry): number {
    const parsed = Date.parse(topic.updatedAt ?? topic.createdAt);
    return Number.isFinite(parsed) ? parsed : 0;
}

function topicMatches(topic: MemoryTopicEntry, terms: readonly string[]): boolean {
    if (terms.length === 0) return true;
    const haystack =
        `${topic.name} ${topic.type} ${topic.description} ${topic.content}`.toLowerCase();
    return terms.every((term) => haystack.includes(term));
}

/** Session IDs stay selectable for recall; this pane has no session-navigation contract. */
function MemorySources({ topic }: { topic: MemoryTopicEntry }) {
    const { t } = useT();
    const lng = useUiLanguage();
    const nowMs = useNow();
    if (!topic.sources?.length) return null;
    return (
        <section className="memory-view-sources">
            <h3>{t("memory.sources")}</h3>
            <ul>
                {topic.sources.map((source, index) => (
                    <li
                        key={`${source.sessionId}-${source.recordedAt}-${source.entryId ?? ""}-${index}`}
                    >
                        <code>{source.sessionId}</code>
                        {source.entryId ? <code>{source.entryId}</code> : null}
                        <time dateTime={source.recordedAt} title={source.recordedAt}>
                            {formatRelativeTime(source.recordedAt, lng, nowMs)}
                        </time>
                        <span>{source.via}</span>
                    </li>
                ))}
            </ul>
        </section>
    );
}

export function MemoryPane(props: MemoryPaneProps) {
    const {
        data,
        loading,
        error,
        selectedId,
        onSelect,
        onSaveMemory,
        onDeleteTopic,
        onRefresh,
        saving,
        dream,
        target,
        onDirtyChange,
    } = props;
    const { t } = useT();
    const lng = useUiLanguage();
    const nowMs = useNow();

    const [isEditing, setIsEditing] = useState(false);
    const [draft, setDraft] = useState<string>("");
    const [conflict, setConflict] = useState<MemoryConflictPayload | null>(null);
    const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
    const [confirmDiscard, setConfirmDiscard] = useState(false);
    const [pendingDiscardAction, setPendingDiscardAction] = useState<(() => void) | null>(null);
    const [query, setQuery] = useState("");
    const [typeFilter, setTypeFilter] = useState<TypeFilter>("all");
    const [memoryTab, setMemoryTab] = useState<MemoryTab>("effective");
    const [archivedExpanded, setArchivedExpanded] = useState(false);
    const listRef = useRef<HTMLDivElement>(null);
    const pendingId = data?.dream?.pending?.id;
    // A topic already selected when the pane mounts (e.g. restored from app
    // state) wins over an unapplied preview; otherwise surface the preview so
    // a run started last session is not silently forgotten.
    const [dreamOpen, setDreamOpen] = useState(
        () => selectedId === MEMORY_ROOT_ID && Boolean(pendingId),
    );

    // A preview that arrives after mount (scheduled job, previous session)
    // opens the consolidation dialog once. Selecting a topic later stays put:
    // the id does not change, so this effect does not re-fire. The ref starts
    // at the mount-time id so a selection restored with the pane is not
    // replaced by a preview that was already there.
    const seenPendingId = useRef(pendingId);
    useEffect(() => {
        if (pendingId && pendingId !== seenPendingId.current) {
            seenPendingId.current = pendingId;
            setDreamOpen(true);
        }
    }, [pendingId]);

    useEffect(() => {
        if (target === undefined) return;
        setMemoryTab("effective");
        setArchivedExpanded(false);
        setQuery("");
        setIsEditing(false);
        setDraft("");
        setConfirmDiscard(false);
        setPendingDiscardAction(null);
        setConflict(null);
    }, [target]);

    const isMemorySelected = selectedId === MEMORY_ROOT_ID;
    const archivedTopics = data?.dream?.archived ?? [];
    const selectedTopic: MemoryTopicEntry | undefined = data?.topics.find(
        (topic) => memoryTopicRowId(topic) === selectedId,
    );
    const selectedArchivedTopic = selectedId.startsWith(MEMORY_ARCHIVE_PREFIX)
        ? archivedTopics.find((topic) => `${MEMORY_ARCHIVE_PREFIX}${topic.id}` === selectedId)
        : undefined;

    const terms = useMemo(() => query.trim().toLowerCase().split(/\s+/).filter(Boolean), [query]);

    const visibleTopics = useMemo(() => {
        const topics = data?.topics ?? [];
        return topics
            .filter((topic) => {
                if (memoryTab === "effective") return true;
                if (memoryTab === "current") {
                    return topic.memoryLayer === "current";
                }
                if (memoryTab === "associated") return topic.memoryLayer === "workspace";
                if (memoryTab === "managed-global") return topic.memoryLayer === "managed-global";
                return false;
            })
            .filter((topic) => typeFilter === "all" || topic.type === typeFilter)
            .filter((topic) => topicMatches(topic, terms))
            .sort((a, b) => lastActivityMs(b) - lastActivityMs(a));
    }, [data?.topics, memoryTab, typeFilter, terms]);

    const visibleArchived = useMemo(
        () =>
            archivedTopics
                .filter((topic) => typeFilter === "all" || topic.type === typeFilter)
                .filter((topic) => topicMatches(topic, terms))
                .sort((a, b) => lastActivityMs(b) - lastActivityMs(a)),
        [archivedTopics, typeFilter, terms],
    );

    const layerGroups = useMemo(() => {
        const groups = new Map<
            string,
            {
                key: string;
                layer: MemoryTopicEntry["memoryLayer"];
                layerKey?: string;
                topics: MemoryTopicEntry[];
            }
        >();
        for (const topic of visibleTopics) {
            const layer = topic.memoryLayer;
            const key = `${layer}:${topic.memoryLayerKey ?? ""}`;
            const group = groups.get(key) ?? {
                key,
                layer,
                ...(topic.memoryLayerKey ? { layerKey: topic.memoryLayerKey } : {}),
                topics: [],
            };
            group.topics.push(topic);
            groups.set(key, group);
        }
        return [...groups.values()];
    }, [visibleTopics]);

    // While editing, ignore external refreshes that would clobber the draft.
    useEffect(() => {
        if (isEditing) return;
        setDraft(data?.memoryContent ?? "");
    }, [data?.memoryContent, isEditing]);

    const isDirty = isEditing && data !== null && draft !== data.memoryContent;

    // The pane owns the draft, so dropping it is the pane's job: the host
    // asks for it instead of clearing a mirror of the dirty flag and hoping
    // the draft follows.
    const savedContent = data?.memoryContent;
    const discardDraft = useCallback(() => {
        setDraft(savedContent ?? "");
        setIsEditing(false);
    }, [savedContent]);

    useEffect(() => {
        onDirtyChange?.({ dirty: isDirty, discard: discardDraft });
    }, [isDirty, discardDraft, onDirtyChange]);

    // The draft dies with the pane, so an unmount has to clear the host's flag.
    // The ref keeps this cleanup mount-only: re-running it whenever the
    // callback identity changed would report "clean" over a live draft.
    const onDirtyChangeRef = useRef(onDirtyChange);
    useEffect(() => {
        onDirtyChangeRef.current = onDirtyChange;
    }, [onDirtyChange]);
    useEffect(() => () => onDirtyChangeRef.current?.(CLEAN_EDIT_STATE), []);

    if (!data) {
        if (loading) {
            return (
                <div className="memory-pane catalog-pane">
                    <div className="memory-list catalog-list">
                        <div className="pane-header">{t("memory.title")}</div>
                        <EmptyState description={t("memory.loading")} />
                    </div>
                    <div className="memory-detail catalog-detail memory-detail-placeholder">
                        {t("memory.loading")}
                    </div>
                </div>
            );
        }
        return (
            <div className="memory-pane catalog-pane">
                <div className="memory-list catalog-list">
                    <div className="pane-header">{t("memory.title")}</div>
                </div>
                <div className="memory-detail catalog-detail memory-detail-error" role="alert">
                    {error ?? t("memory.errorLoad")}
                </div>
            </div>
        );
    }

    if (!data.enabled) {
        return (
            <div className="memory-pane catalog-pane">
                <div className="memory-list catalog-list">
                    <div className="pane-header">{t("memory.title")}</div>
                </div>
                <div className="memory-detail catalog-detail memory-detail-disabled">
                    <h2>{t("memory.disabledState")}</h2>
                    <p>{t("memory.disabledHint")}</p>
                </div>
            </div>
        );
    }

    const targetKind = data.memorySources.target;
    const isBotTarget = Boolean(target?.startsWith("bot://"));
    const memoryTabs: MemoryTab[] = [
        "effective",
        "human",
        "current",
        ...(targetKind === "channel" ? (["associated", "managed-global"] as const) : []),
    ];
    const tabLabel = (tab: MemoryTab): string =>
        tab === "current"
            ? t(
                  isBotTarget
                      ? "configModal.memoryLayerCurrentBot"
                      : targetKind === "channel"
                        ? "memory.layer.currentChannel"
                        : "memory.layer.currentWorkspace",
              )
            : tab === "managed-global"
              ? t("memory.layer.managedGlobal")
              : t(`memory.layer.${tab}`);
    const tabHint = (tab: MemoryTab): string =>
        tab === "current"
            ? isBotTarget
                ? "configModal.memoryLayerCurrentBotHint"
                : targetKind === "channel"
                  ? "memory.layer.currentChannelHint"
                  : "memory.layer.currentWorkspaceHint"
            : tab === "managed-global"
              ? "memory.layer.managedGlobalHint"
              : `memory.layer.${tab}Hint`;

    // Sidecar `buildMemoryContextBlock` shares one 100-topic / 32 KB UTF-8
    // summary-index budget across all active topic layers (excluding MEMORY.md).
    const topicBudget = estimateMemoryTopicBudget(data.topics);
    const topicKb = (topicBudget.bytes / 1024).toFixed(1);
    const draftKb = (UTF8_ENCODER.encode(draft).length / 1024).toFixed(1);
    const showArchived =
        archivedExpanded || terms.length > 0 || selectedArchivedTopic !== undefined;

    const guardUnsaved = (action: () => void) => {
        if (isDirty) {
            setPendingDiscardAction(() => action);
            setConfirmDiscard(true);
            return;
        }
        action();
    };

    const handleSelect = (id: string) => {
        if (id === selectedId) {
            setDreamOpen(false);
            onSelect(id);
            return;
        }
        guardUnsaved(() => {
            setIsEditing(false);
            setDreamOpen(false);
            onSelect(id);
        });
    };

    const handleStartEdit = () => {
        setDraft(data.memoryContent);
        setIsEditing(true);
    };

    const handleCancelEdit = () => {
        if (draft !== data.memoryContent) {
            setConfirmDiscard(true);
            return;
        }
        setIsEditing(false);
    };

    const handleSave = async () => {
        const result = await onSaveMemory(draft, data.memoryHash);
        if (result.ok) {
            setIsEditing(false);
            return;
        }
        // Conflict: hand off to the conflict modal.
        setConflict(result.conflict);
    };

    const handleConflictOverwrite = async () => {
        if (!conflict) return;
        const result = await onSaveMemory(draft, conflict.currentHash);
        setConflict(null);
        if (result.ok) {
            setIsEditing(false);
        } else {
            // Hash changed under us again — re-surface the conflict so the user can retry.
            setConflict(result.conflict);
        }
    };

    const handleConflictDiscard = () => {
        if (!conflict) return;
        setDraft(conflict.currentContent);
        setConflict(null);
    };

    const handleConflictCancel = () => {
        setConflict(null);
    };

    const handleDelete = async () => {
        if (!confirmDeleteId) return;
        const selected = data.topics.find((topic) => memoryTopicRowId(topic) === confirmDeleteId);
        const deleted = await onDeleteTopic(confirmDeleteId, selected?.memoryLayer ?? "current");
        setConfirmDeleteId(null);
        // A failed delete keeps the user on the topic they were reading.
        if (deleted !== false) onSelect(MEMORY_ROOT_ID);
    };

    const handleRestore = async (id: string) => {
        if (!dream) return;
        const restored = await dream.onRestoreTopic(id);
        // Land on the topic just brought back, not the top of a long list.
        if (restored) onSelect(id);
        setDreamOpen(false);
    };

    const typeLabel = (type: TopicType) => t(`memory.type.${type}`);

    // Arrow keys move the filter, as a radio group does; focus follows.
    const handleFilterKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
        const step =
            event.key === "ArrowRight" || event.key === "ArrowDown"
                ? 1
                : event.key === "ArrowLeft" || event.key === "ArrowUp"
                  ? -1
                  : 0;
        if (step === 0) return;
        event.preventDefault();
        const index = FILTERS.indexOf(typeFilter);
        const next = FILTERS[(index + step + FILTERS.length) % FILTERS.length] ?? "all";
        setTypeFilter(next);
        const chips = event.currentTarget.querySelectorAll<HTMLButtonElement>("[role=radio]");
        chips[FILTERS.indexOf(next)]?.focus();
    };

    // Up / Down / Home / End move between rows and open the row reached, so
    // a long list can be read without the mouse.
    const handleListKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
        if (!["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)) return;
        const rows = Array.from(
            listRef.current?.querySelectorAll<HTMLButtonElement>("[data-memory-row]") ?? [],
        );
        if (rows.length === 0) return;
        event.preventDefault();
        const current = rows.indexOf(document.activeElement as HTMLButtonElement);
        const index =
            event.key === "Home"
                ? 0
                : event.key === "End"
                  ? rows.length - 1
                  : Math.min(
                        rows.length - 1,
                        Math.max(
                            0,
                            (current < 0 ? -1 : current) + (event.key === "ArrowDown" ? 1 : -1),
                        ),
                    );
        const row = rows[index];
        if (!row) return;
        row.focus();
        const id = row.dataset.memoryRow;
        if (id) handleSelect(id);
    };

    const renderTopicRow = (topic: MemoryTopicEntry, archived: boolean) => {
        const rowId = archived ? `${MEMORY_ARCHIVE_PREFIX}${topic.id}` : memoryTopicRowId(topic);
        return (
            <button
                key={rowId}
                type="button"
                data-memory-row={rowId}
                aria-current={selectedId === rowId ? "true" : undefined}
                className={`memory-topic-card${selectedId === rowId ? " active" : ""}${
                    archived ? " archived" : ""
                }`}
                onClick={() => handleSelect(rowId)}
            >
                <span className="memory-card-title">{topic.name}</span>
                <span className="memory-card-description">
                    {topic.description || t("memory.noDescription")}
                </span>
                <span className="memory-card-meta">
                    <span className="memory-card-type">{typeLabel(topic.type)}</span>
                    {topic.readOnly ? (
                        <span className="memory-card-read-only">
                            {t("memory.inheritedReadOnlyShort")}
                        </span>
                    ) : null}
                    <span>
                        {formatRelativeTime(topic.updatedAt ?? topic.createdAt, lng, nowMs)}
                    </span>
                </span>
            </button>
        );
    };

    const lastUpdated = selectedTopic?.updatedAt;
    const archivedLastUpdated = selectedArchivedTopic?.updatedAt;

    return (
        <div className="memory-page">
            <SourceTabsBar
                className="memory-source-row"
                label={t("memory.layer.label")}
                value={memoryTab}
                onValueChange={(tab) => {
                    if (tab === memoryTab) return;
                    guardUnsaved(() => {
                        setIsEditing(false);
                        setMemoryTab(tab);
                        onSelect(MEMORY_ROOT_ID);
                    });
                }}
                items={memoryTabs.map((value) => {
                    const Icon =
                        value === "human" || value === "managed-global"
                            ? Globe2
                            : value === "associated"
                              ? FolderKanban
                              : Layers3;
                    return {
                        value,
                        label: tabLabel(value),
                        icon: <Icon size={14} aria-hidden="true" />,
                    };
                })}
                description={t(tabHint(memoryTab))}
            >
                {dream ? (
                    <Button
                        size="sm"
                        variant="ghost"
                        className="memory-dream-trigger"
                        aria-haspopup="dialog"
                        onClick={() => setDreamOpen(true)}
                    >
                        <Sparkles size={14} aria-hidden="true" />
                        {t("memory.dream.open")}
                        {pendingId ? (
                            <span className="memory-dream-dot" aria-hidden="true" />
                        ) : null}
                    </Button>
                ) : null}
            </SourceTabsBar>
            {(memoryTab === "effective" || memoryTab === "current") && (
                <div
                    className={`memory-budget-bar${topicBudget.overBudget ? " memory-budget-bar--over" : ""}`}
                >
                    <div className="memory-budget-bar__row">
                        <span className="memory-budget-bar__title">
                            {t("configModal.memoryBudgetLabel")}
                        </span>
                        <span className="memory-budget-bar__stats ui-tabular">
                            {topicBudget.overBudget && (
                                <Badge tone="danger" size="xs">
                                    {t("configModal.memoryBudgetOver")}
                                </Badge>
                            )}
                            <span>
                                {t("configModal.memoryBudgetTopics", {
                                    count: topicBudget.count,
                                    max: MAX_TOPIC_NOTES,
                                })}
                            </span>
                            <span>{topicKb} KB / 32 KB</span>
                        </span>
                    </div>
                    <div className="memory-budget-bar__track" aria-hidden="true">
                        <div
                            className="memory-budget-bar__fill"
                            style={{ width: `${topicBudget.ratio}%` }}
                        />
                    </div>
                    <span className="memory-budget-bar__note">
                        {t("configModal.memoryBudgetNote")}
                    </span>
                </div>
            )}
            <div className="memory-pane catalog-pane">
                <div className="memory-list catalog-list">
                    {/* Counts cover topics only. The global MEMORY.md row is pinned and
                    never filtered, so including it would report "1/3" on a query
                    that actually matched no topics. */}
                    <PaneHeader
                        title={t("memory.topicsTitle")}
                        count={data.topics.length}
                        shownCount={visibleTopics.length}
                        query={query}
                        onQueryChange={setQuery}
                    >
                        <IconButton
                            onClick={onRefresh}
                            title={t("memory.refresh")}
                            aria-label={t("memory.refresh")}
                            disabled={loading}
                        >
                            <RefreshCw size={14} aria-hidden="true" />
                        </IconButton>
                    </PaneHeader>

                    <div
                        className="memory-filter-bar"
                        role="radiogroup"
                        aria-label={t("memory.typeLabel")}
                        onKeyDown={handleFilterKeyDown}
                    >
                        {FILTERS.map((filter) => {
                            const checked = typeFilter === filter;
                            return (
                                // biome-ignore lint/a11y/useSemanticElements: chips styled as pills; native radio inputs cannot carry the chip styling
                                <button
                                    key={filter}
                                    type="button"
                                    role="radio"
                                    aria-checked={checked}
                                    tabIndex={checked ? 0 : -1}
                                    className="memory-filter-chip"
                                    onClick={() => setTypeFilter(filter)}
                                >
                                    {filter === "all" ? t("memory.filter.all") : typeLabel(filter)}
                                </button>
                            );
                        })}
                    </div>

                    <div className="memory-list-body" ref={listRef} onKeyDown={handleListKeyDown}>
                        {(memoryTab === "effective" || memoryTab === "human") && (
                            <>
                                <div className="memory-list-section-label">
                                    {t("memory.globalLabel")}
                                </div>
                                <button
                                    type="button"
                                    data-memory-row={MEMORY_ROOT_ID}
                                    aria-label={t("memory.globalName")}
                                    aria-current={isMemorySelected ? "true" : undefined}
                                    className={`memory-global-card${
                                        isMemorySelected ? " active" : ""
                                    }`}
                                    onClick={() => handleSelect(MEMORY_ROOT_ID)}
                                >
                                    <span className="memory-global-card-heading">
                                        <span className="memory-card-title">
                                            {t("memory.globalName")}
                                        </span>
                                        <span className="memory-global-card-mark">md</span>
                                    </span>
                                    {data.memoryContent.trim() ? (
                                        <span className="memory-card-description">
                                            {data.memoryContent.trim()}
                                        </span>
                                    ) : null}
                                    <span className="memory-global-card-footer">
                                        {t("memory.humanAlwaysInherited")}
                                    </span>
                                </button>
                            </>
                        )}

                        {memoryTab === "associated" &&
                        data.memorySources.associatedWorkspaces.length === 0 ? (
                            <EmptyState
                                className="memory-layer-empty"
                                description={t("memory.noAssociated")}
                            />
                        ) : memoryTab === "managed-global" &&
                          data.memorySources.managedGlobal.enabled === false ? (
                            <EmptyState
                                className="memory-layer-empty"
                                description={t("memory.managedDisabled")}
                            />
                        ) : visibleTopics.length === 0 && memoryTab !== "human" ? (
                            <EmptyState
                                description={
                                    terms.length > 0
                                        ? t("pane.noMatch")
                                        : memoryTab === "associated"
                                          ? t("memory.associatedEmpty")
                                          : memoryTab === "managed-global"
                                            ? t("memory.managedEmpty")
                                            : data.topics.length > 0
                                              ? t("memory.noMatchFilter")
                                              : t("memory.noTopics")
                                }
                            />
                        ) : (
                            layerGroups.map((group) => {
                                const sectionLabel =
                                    group.layer === "current"
                                        ? isBotTarget
                                            ? t("configModal.memoryLayerCurrentBot")
                                            : targetKind === "channel"
                                              ? t("memory.layer.currentChannel")
                                              : t("memory.layer.currentWorkspace")
                                        : group.layer === "workspace"
                                          ? t("memory.layer.associatedItem", {
                                                workspace: lastSegment(group.layerKey ?? ""),
                                            })
                                          : t("memory.layer.managedItem");
                                return (
                                    <section key={group.key} className="memory-source-group">
                                        <div className="memory-list-section-label">
                                            {sectionLabel}
                                        </div>
                                        <div className="memory-card-grid catalog-grid">
                                            {group.topics.map((topic) =>
                                                renderTopicRow(topic, false),
                                            )}
                                        </div>
                                    </section>
                                );
                            })
                        )}

                        {archivedTopics.length > 0 ? (
                            <div className="memory-archive-section">
                                <button
                                    type="button"
                                    className="memory-archive-toggle"
                                    aria-expanded={showArchived}
                                    onClick={() => setArchivedExpanded(!showArchived)}
                                >
                                    <ChevronRight
                                        size={12}
                                        aria-hidden="true"
                                        className={`memory-archive-chevron${
                                            showArchived ? " open" : ""
                                        }`}
                                    />
                                    {t("memory.dream.archivedLabel")}
                                    <span className="memory-archive-count">
                                        {visibleArchived.length}
                                    </span>
                                </button>
                                {showArchived ? (
                                    <div className="memory-card-grid catalog-grid memory-card-grid-archived">
                                        {visibleArchived.map((topic) =>
                                            renderTopicRow(topic, true),
                                        )}
                                    </div>
                                ) : null}
                            </div>
                        ) : null}
                    </div>
                </div>

                <div className="memory-detail catalog-detail">
                    {isMemorySelected && (memoryTab === "effective" || memoryTab === "human") ? (
                        isEditing ? (
                            <div className="memory-edit">
                                <textarea
                                    className="memory-edit-textarea"
                                    aria-label={t("memory.rootTitle")}
                                    value={draft}
                                    onChange={(e) => setDraft(e.target.value)}
                                    disabled={saving}
                                />
                                <div className="memory-edit-actions">
                                    <div className="memory-editor-meta ui-tabular">
                                        <span>
                                            {t("configModal.memoryChars", {
                                                count: draft.length,
                                                kb: draftKb,
                                            })}
                                        </span>
                                        {draft !== data.memoryContent && (
                                            <Badge tone="warn" size="xs">
                                                {t("configModal.memoryUnsaved")}
                                            </Badge>
                                        )}
                                    </div>
                                    {draft !== data.memoryContent && (
                                        <Button
                                            size="sm"
                                            variant="ghost"
                                            onClick={() => setDraft(data.memoryContent)}
                                            disabled={saving}
                                        >
                                            <RotateCcw size={13} aria-hidden="true" />
                                            {t("configModal.memoryRevert")}
                                        </Button>
                                    )}
                                    <Button
                                        size="sm"
                                        variant="ghost"
                                        onClick={handleCancelEdit}
                                        disabled={saving}
                                    >
                                        {t("memory.cancel")}
                                    </Button>
                                    <Button
                                        size="sm"
                                        variant="primary"
                                        onClick={handleSave}
                                        disabled={saving || draft === data.memoryContent}
                                    >
                                        <Save size={14} aria-hidden="true" />
                                        {t("memory.save")}
                                    </Button>
                                </div>
                            </div>
                        ) : (
                            <div className="memory-view">
                                <div className="memory-view-header">
                                    <h2 className="memory-view-name">{t("memory.globalName")}</h2>
                                    <Button size="sm" variant="ghost" onClick={handleStartEdit}>
                                        <Pencil size={14} aria-hidden="true" />
                                        {t("memory.edit")}
                                    </Button>
                                </div>
                                <AssistantMarkdown
                                    className="md-assistant memory-view-markdown"
                                    text={data.memoryContent}
                                />
                            </div>
                        )
                    ) : selectedArchivedTopic ? (
                        <div className="memory-view">
                            <div className="memory-view-header">
                                <h2 className="memory-view-name">{selectedArchivedTopic.name}</h2>
                                <span className="memory-type-chip">
                                    {typeLabel(selectedArchivedTopic.type)}
                                </span>
                                <span className="memory-type-chip memory-type-chip-muted">
                                    {t("memory.dream.archivedBadge")}
                                </span>
                                <Button
                                    size="sm"
                                    variant="default"
                                    disabled={!dream || dream.busy !== null}
                                    onClick={() => {
                                        void handleRestore(selectedArchivedTopic.id);
                                    }}
                                >
                                    {dream?.busy === "restore"
                                        ? t("memory.dream.restoring")
                                        : t("memory.dream.restore")}
                                </Button>
                            </div>
                            {selectedArchivedTopic.description ? (
                                <p className="memory-view-desc">
                                    {selectedArchivedTopic.description}
                                </p>
                            ) : null}
                            <AssistantMarkdown
                                className="md-assistant memory-view-markdown"
                                text={selectedArchivedTopic.content}
                            />
                            <MemorySources topic={selectedArchivedTopic} />
                            <div className="memory-view-meta">
                                <code>{selectedArchivedTopic.id}</code>
                                <span className="memory-view-meta-time">
                                    <span className="memory-view-meta-label">
                                        {archivedLastUpdated
                                            ? t("memory.updatedLabel")
                                            : t("memory.createdLabel")}
                                    </span>
                                    <span>
                                        {formatRelativeTime(
                                            archivedLastUpdated ?? selectedArchivedTopic.createdAt,
                                            lng,
                                            nowMs,
                                        )}
                                    </span>
                                </span>
                                {"archivedAt" in selectedArchivedTopic &&
                                typeof selectedArchivedTopic.archivedAt === "string" ? (
                                    <span className="memory-view-meta-time">
                                        <span className="memory-view-meta-label">
                                            {t("memory.dream.archivedAt", "Archived")}
                                        </span>
                                        <time dateTime={selectedArchivedTopic.archivedAt}>
                                            {formatRelativeTime(
                                                selectedArchivedTopic.archivedAt,
                                                lng,
                                                nowMs,
                                            )}
                                        </time>
                                    </span>
                                ) : null}
                            </div>
                        </div>
                    ) : selectedTopic ? (
                        <div className="memory-view">
                            <div className="memory-view-header">
                                <h2 className="memory-view-name">{selectedTopic.name}</h2>
                                <span className="memory-type-chip">
                                    {typeLabel(selectedTopic.type)}
                                </span>
                                {selectedTopic.readOnly ? null : (
                                    <Button
                                        size="sm"
                                        variant="danger"
                                        onClick={() =>
                                            setConfirmDeleteId(memoryTopicRowId(selectedTopic))
                                        }
                                    >
                                        <Trash size={14} aria-hidden="true" />
                                        {t("memory.delete")}
                                    </Button>
                                )}
                            </div>
                            {selectedTopic.description ? (
                                <p className="memory-view-desc">{selectedTopic.description}</p>
                            ) : null}
                            <AssistantMarkdown
                                className="md-assistant memory-view-markdown"
                                text={selectedTopic.content}
                            />
                            <MemorySources topic={selectedTopic} />
                            {selectedTopic.readOnly ? (
                                <div className="memory-read-only-note">
                                    {t("memory.inheritedReadOnly")}
                                </div>
                            ) : null}
                            <div className="memory-view-meta">
                                <code>{selectedTopic.id}</code>
                                <span className="memory-view-meta-time">
                                    <span className="memory-view-meta-label">
                                        {lastUpdated
                                            ? t("memory.updatedLabel")
                                            : t("memory.createdLabel")}
                                    </span>
                                    <span>
                                        {formatRelativeTime(
                                            lastUpdated ?? selectedTopic.createdAt,
                                            lng,
                                            nowMs,
                                        )}
                                    </span>
                                </span>
                            </div>
                        </div>
                    ) : (
                        <div className="memory-detail-placeholder">
                            <p>{t("memory.selectHint")}</p>
                        </div>
                    )}
                </div>
            </div>

            {dream ? (
                <Modal
                    open={dreamOpen}
                    onClose={() => setDreamOpen(false)}
                    title={t("memory.dream.title")}
                    className="memory-dream-modal"
                    // The panel draws its own header and close button, so the
                    // dialog only has to supply the surface and the scroll.
                    bare
                >
                    <MemoryDreamPanel
                        state={data.dream}
                        scheduled={data.dreamScheduled}
                        pausedReason={data.dreamPausedReason}
                        topics={data.topics.filter(
                            (topic) => topic.memoryLayer === "current" && !topic.readOnly,
                        )}
                        busy={dream.busy}
                        onRun={dream.onRun}
                        onApply={dream.onApply}
                        onDiscard={dream.onDiscard}
                        onUndo={dream.onUndo}
                        onScheduleToggle={dream.onScheduleToggle}
                        dreamConfig={dream.dreamConfig}
                        onSaveConfig={dream.onSaveConfig}
                        onClose={() => setDreamOpen(false)}
                    />
                </Modal>
            ) : null}

            <ConfirmModal
                open={confirmDeleteId !== null}
                title={t("memory.deleteTopicTitle")}
                message={t("memory.deleteTopicBody")}
                confirmLabel={t("memory.delete")}
                cancelLabel={t("memory.cancel")}
                tone="danger"
                onConfirm={() => {
                    void handleDelete();
                }}
                onCancel={() => setConfirmDeleteId(null)}
            />

            <ConfirmModal
                open={confirmDiscard}
                title={t("memory.discardUnsavedTitle")}
                message={t("memory.discardUnsavedBody")}
                confirmLabel={t("memory.discard")}
                cancelLabel={t("memory.cancel")}
                onConfirm={() => {
                    const action = pendingDiscardAction;
                    setPendingDiscardAction(null);
                    setConfirmDiscard(false);
                    setIsEditing(false);
                    action?.();
                }}
                onCancel={() => {
                    setPendingDiscardAction(null);
                    setConfirmDiscard(false);
                }}
            />

            <Modal
                open={conflict !== null}
                onClose={handleConflictCancel}
                title={t("memory.conflictTitle")}
                size="sm"
                actions={
                    <>
                        <Button variant="ghost" onClick={handleConflictCancel} disabled={saving}>
                            {t("memory.cancel")}
                        </Button>
                        <Button variant="default" onClick={handleConflictDiscard} disabled={saving}>
                            {t("memory.discardMine")}
                        </Button>
                        <Button
                            variant="danger"
                            onClick={() => void handleConflictOverwrite()}
                            disabled={saving}
                        >
                            {t("memory.overwriteMine")}
                        </Button>
                    </>
                }
            >
                <p className="confirm-message">{t("memory.conflictBody")}</p>
            </Modal>
        </div>
    );
}
