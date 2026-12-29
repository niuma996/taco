import * as DropdownMenu from "@radix-ui/react-dropdown-menu";
import type { ImConversationEntry } from "@taco-ai/protocol";
import {
    Check,
    Ellipsis,
    EyeOff,
    Filter,
    Folder,
    FolderOpen,
    FolderPlus,
    FolderSymlink,
    ListCollapse,
    LoaderCircle,
    Plus,
    Search,
    Settings2,
    SlidersHorizontal,
    Trash,
} from "lucide-react";
import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { SessionList } from "../components/SessionList";
import { SearchInput } from "../components/ui/SearchInput";
import type { UseSessionSearchesResult } from "../hooks/useSessionSearch";
import { useT } from "../i18n/useI18n";
import { summarizeConversationActivity } from "../lib/chat/conversationActivity";
import {
    buildChannelConversationItems,
    buildWorkspaceGroups,
    type WorkspaceConversationGroup,
} from "../lib/chat/conversationGroups";
import type { WorkspaceState } from "../lib/chat/workspaceReducer";
import type { WorkspaceMode } from "../lib/conversationMode";
import { Sidebar } from "./Sidebar";

export interface ConversationSidebarProps {
    mode: WorkspaceMode;
    workspaces: Record<string, WorkspaceState>;
    activeCwd: string;
    hiddenWorkspaceCwds?: ReadonlySet<string>;
    expandedWorkspaces?: readonly string[];
    onExpandedWorkspacesChange?: (workspaces: string[]) => void;
    unread?: Readonly<Record<string, true>>;
    conversations: readonly ImConversationEntry[] | null;
    conversationsLoading: boolean;
    conversationsError: string | null;
    /** Optional controlled channel filter lifted into the mode navigation coordinator. */
    channelFilter?: string | null;
    onChannelFilterChange?: (filter: string | null) => void;
    /** A bound channel is connected; false means the list is empty for another reason. */
    channelsConnected?: boolean;
    searches: UseSessionSearchesResult;
    onOpenSession: (target: { workspace: string; sessionId: string }) => void;
    onSelectWorkspace?: (cwd: string) => void;
    onLoadWorkspace: (cwd: string) => Promise<void>;
    onLoadMore: (cwd: string) => Promise<boolean>;
    onRemoveWorkspace?: (target: { cwd: string; cleanup: boolean }) => void;
    onDelete: (target: { cwd: string; sessionId: string }) => void;
    onRename: (target: { cwd: string; sessionId: string; currentName?: string }) => void;
    onNewSession: (cwd: string) => void;
    onOpenFolder?: () => void;
    /** Associate other directories with this filesystem workspace or IM chat. */
    onManageAssociations?: (target: { workspace: string }) => void;
    /** Jump straight to scoped configuration for a specific workspace target. */
    onConfigureWorkspace?: (cwd: string) => void;
    onRetryConversations: () => void;
    onManageChannels: () => void;
    focusSearchSeq?: number;
}

export const ConversationSidebar = memo(function ConversationSidebar(
    props: ConversationSidebarProps,
) {
    const { t } = useT();
    const [openSearches, setOpenSearches] = useState<Set<string>>(() => new Set());
    // Keyed by group cwd: several groups can keep a search open at once, and a
    // single shared ref would be nulled when any one of them unmounts.
    const searchInputRefs = useRef(new Map<string, HTMLInputElement>());
    const pendingSearchFocusRef = useRef<string | null>(null);
    const prevFocusSearchSeqRef = useRef(props.focusSearchSeq ?? 0);
    const searchVisible = (groupCwd: string): boolean => openSearches.has(groupCwd);

    useEffect(() => {
        const target = pendingSearchFocusRef.current;
        pendingSearchFocusRef.current = null;
        if (target !== null) {
            searchInputRefs.current.get(target)?.focus();
            return;
        }
        // Closed one of several searches: keep focus in a search that remains.
        const remaining = openSearches.values().next();
        if (!remaining.done) searchInputRefs.current.get(remaining.value)?.focus();
    }, [openSearches]);

    const [expandedGroupKeys, setExpandedGroupKeys] = useState<Set<string>>(
        () =>
            new Set(
                (props.expandedWorkspaces ?? [props.activeCwd]).map((cwd) => `workspace:${cwd}`),
            ),
    );
    const initializedModeRef = useRef<WorkspaceMode | null>(null);
    const previousActiveCwdRef = useRef(props.activeCwd);
    const [loadingGroups, setLoadingGroups] = useState<Set<string>>(new Set());
    const [failedGroups, setFailedGroups] = useState<Map<string, string>>(new Map());
    const [loadingMoreGroups, setLoadingMoreGroups] = useState<Set<string>>(new Set());
    const [failedMoreGroups, setFailedMoreGroups] = useState<Set<string>>(new Set());
    const attemptedLoadsRef = useRef(new Set<string>());
    const pendingLoadsRef = useRef(new Set<string>());
    const scrollContainerRef = useRef<HTMLDivElement | null>(null);
    const previousModeRef = useRef<WorkspaceMode>(props.mode);
    const previousChannelFilterRef = useRef<string | null>(null);
    const lastRevealedTargetRef = useRef<string | null>(null);
    const [uncontrolledChannelFilter, setUncontrolledChannelFilter] = useState<string | null>(null);
    const channelFilter =
        props.channelFilter !== undefined ? props.channelFilter : uncontrolledChannelFilter;
    const setChannelFilter = props.onChannelFilterChange ?? setUncontrolledChannelFilter;

    useLayoutEffect(() => {
        const modeChanged = previousModeRef.current !== props.mode;
        const filterChanged =
            props.mode === "im" && previousChannelFilterRef.current !== channelFilter;
        if (!modeChanged && !filterChanged) return;
        previousModeRef.current = props.mode;
        previousChannelFilterRef.current = channelFilter;
        lastRevealedTargetRef.current = null;
        if (scrollContainerRef.current) {
            scrollContainerRef.current.scrollTop = 0;
        }
    }, [channelFilter, props.mode]);

    const activeWorkspaceSessionId = props.activeCwd
        ? props.workspaces[props.activeCwd]?.activeSession
        : undefined;
    const workspaceOrderRef = useRef(new Map<string, number>());
    const nextWorkspaceOrderRef = useRef(0);

    const workspaceGroups = useMemo(() => {
        const groups = buildWorkspaceGroups(
            props.workspaces,
            props.unread,
            props.hiddenWorkspaceCwds,
        );
        // Freeze the mount-time order for this run. Lazy history, selection
        // and newer session activity never move a directory under the pointer.
        // A workspace opened later is appended without disturbing existing rows.
        for (const group of groups) {
            if (!workspaceOrderRef.current.has(group.cwd)) {
                workspaceOrderRef.current.set(group.cwd, nextWorkspaceOrderRef.current++);
            }
        }
        groups.sort(
            (a, b) =>
                (workspaceOrderRef.current.get(a.cwd) ?? 0) -
                (workspaceOrderRef.current.get(b.cwd) ?? 0),
        );
        return groups;
    }, [props.workspaces, props.unread, props.hiddenWorkspaceCwds]);

    const channelItems = useMemo(
        () =>
            buildChannelConversationItems(
                props.conversations ?? [],
                props.workspaces,
                props.unread,
            ),
        [props.conversations, props.workspaces, props.unread],
    );
    const channelIds = useMemo(
        () => [...new Set((props.conversations ?? []).map((item) => item.channelId))].sort(),
        [props.conversations],
    );
    const sidebarItemCount = props.mode === "im" ? channelItems.length : workspaceGroups.length;
    useLayoutEffect(() => {
        if (!props.activeCwd) {
            lastRevealedTargetRef.current = null;
            return;
        }
        if (sidebarItemCount === 0) return;
        const container = scrollContainerRef.current;
        if (!container) return;
        const filterScope = props.mode === "im" ? (channelFilter ?? "") : "";
        const targetKey = `${props.mode}\0${filterScope}\0${props.activeCwd}\0${activeWorkspaceSessionId ?? ""}`;
        if (lastRevealedTargetRef.current === targetKey) return;
        const targetEl =
            props.mode === "im"
                ? container.querySelector<HTMLElement>(".session-item.active")
                : (container.querySelector<HTMLElement>(".session-item.active") ??
                  container.querySelector<HTMLElement>(
                      '[data-active-workspace="true"] > .conversation-group-header',
                  ));
        if (!targetEl) return;
        lastRevealedTargetRef.current = targetKey;
        targetEl.scrollIntoView?.({ block: "nearest" });
    }, [activeWorkspaceSessionId, channelFilter, props.activeCwd, props.mode, sidebarItemCount]);
    const visibleChannelItems = channelFilter
        ? channelItems.filter((item) => item.channelId === channelFilter)
        : channelItems;

    useEffect(() => {
        if (channelFilter && props.conversations && !channelIds.includes(channelFilter)) {
            setChannelFilter(null);
        }
    }, [channelFilter, channelIds, props.conversations, setChannelFilter]);

    useEffect(() => {
        if (props.mode !== "workspace") return;
        if (initializedModeRef.current === props.mode || workspaceGroups.length === 0) return;
        initializedModeRef.current = props.mode;
        if (props.expandedWorkspaces !== undefined) return;
        const preferred =
            workspaceGroups.find((group) => group.cwd === props.activeCwd) ?? workspaceGroups[0];
        if (preferred)
            setExpandedGroupKeys((current) => {
                if (current.has(preferred.key)) return current;
                return new Set(current).add(preferred.key);
            });
    }, [workspaceGroups, props.activeCwd, props.expandedWorkspaces, props.mode]);

    useEffect(() => {
        const next = props.focusSearchSeq ?? 0;
        if (next <= prevFocusSearchSeqRef.current) return;
        prevFocusSearchSeqRef.current = next;
        if (props.mode !== "workspace") return;
        const preferred =
            workspaceGroups.find((group) => group.cwd === props.activeCwd) ?? workspaceGroups[0];
        if (!preferred) return;
        const wasCollapsed = !expandedGroupKeys.has(preferred.key);
        if (wasCollapsed) {
            setExpandedGroupKeys((current) => new Set(current).add(preferred.key));
        }
        const existingInput = searchInputRefs.current.get(preferred.cwd);
        if (existingInput && !wasCollapsed) {
            existingInput.focus();
            existingInput.select();
            return;
        }
        pendingSearchFocusRef.current = preferred.cwd;
        setOpenSearches((current) => {
            if (current.has(preferred.cwd)) return current;
            return new Set(current).add(preferred.cwd);
        });
        if (wasCollapsed) {
            requestAnimationFrame(() => {
                const node = searchInputRefs.current.get(preferred.cwd);
                if (node) {
                    pendingSearchFocusRef.current = null;
                    node.focus();
                    node.select();
                }
            });
        }
    }, [expandedGroupKeys, props.activeCwd, props.focusSearchSeq, props.mode, workspaceGroups]);

    useEffect(() => {
        if (props.expandedWorkspaces === undefined) return;
        setExpandedGroupKeys(new Set(props.expandedWorkspaces.map((cwd) => `workspace:${cwd}`)));
    }, [props.expandedWorkspaces]);

    useEffect(() => {
        if (props.mode !== "workspace" || previousActiveCwdRef.current === props.activeCwd) return;
        previousActiveCwdRef.current = props.activeCwd;
        const activeGroup = workspaceGroups.find((group) => group.cwd === props.activeCwd);
        if (activeGroup) {
            setExpandedGroupKeys((current) => {
                if (current.has(activeGroup.key)) return current;
                return new Set(current).add(activeGroup.key);
            });
        }
    }, [workspaceGroups, props.activeCwd, props.mode]);

    const { onLoadWorkspace } = props;
    const loadWorkspaceGroup = useCallback(
        (group: WorkspaceConversationGroup): void => {
            if (pendingLoadsRef.current.has(group.key)) return;
            attemptedLoadsRef.current.add(group.key);
            pendingLoadsRef.current.add(group.key);
            setFailedGroups((current) => {
                if (!current.has(group.key)) return current;
                const next = new Map(current);
                next.delete(group.key);
                return next;
            });
            setLoadingGroups((current) => new Set(current).add(group.key));
            void onLoadWorkspace(group.cwd)
                .catch((err: unknown) => {
                    const message = err instanceof Error ? err.message : String(err);
                    console.error("[taco] workspace session load failed", group.cwd, err);
                    setFailedGroups((current) => new Map(current).set(group.key, message));
                })
                .finally(() => {
                    pendingLoadsRef.current.delete(group.key);
                    setLoadingGroups((current) => {
                        const next = new Set(current);
                        next.delete(group.key);
                        return next;
                    });
                });
        },
        [onLoadWorkspace],
    );

    useEffect(() => {
        if (props.mode !== "workspace") return;
        for (const group of workspaceGroups) {
            // Cold start already loads the active workspace. Restored groups have no click
            // to trigger loading; an unsuccessful attempt waits for explicit retry.
            if (
                group.cwd !== props.activeCwd &&
                expandedGroupKeys.has(group.key) &&
                props.workspaces[group.cwd]?.listTotal === undefined &&
                !attemptedLoadsRef.current.has(group.key)
            )
                loadWorkspaceGroup(group);
        }
    }, [
        workspaceGroups,
        expandedGroupKeys,
        props.mode,
        props.activeCwd,
        props.workspaces,
        loadWorkspaceGroup,
    ]);

    const closeGroupSearch = (cwd: string): void => {
        if (!openSearches.has(cwd)) return;
        setOpenSearches((current) => {
            if (!current.has(cwd)) return current;
            const next = new Set(current);
            next.delete(cwd);
            return next;
        });
        props.searches.forWorkspace(cwd).setQuery("");
    };

    const toggleGroup = (group: WorkspaceConversationGroup): void => {
        const open = expandedGroupKeys.has(group.key);
        const nextExpanded = new Set(expandedGroupKeys);
        if (open) {
            nextExpanded.delete(group.key);
            closeGroupSearch(group.cwd);
        } else {
            nextExpanded.add(group.key);
        }
        setExpandedGroupKeys(nextExpanded);
        props.onExpandedWorkspacesChange?.(
            [...nextExpanded]
                .filter((key) => key.startsWith("workspace:"))
                .map((key) => key.slice("workspace:".length)),
        );
        if (open) return;
        const workspace = props.workspaces[group.cwd];
        if (workspace?.listTotal !== undefined) return;
        loadWorkspaceGroup(group);
    };

    const collapseAllGroups = (): void => {
        for (const cwd of openSearches) {
            props.searches.forWorkspace(cwd).setQuery("");
        }
        setOpenSearches(new Set());
        setExpandedGroupKeys(new Set());
        props.onExpandedWorkspacesChange?.([]);
    };

    const hasExpandedGroup = workspaceGroups.some((group) => expandedGroupKeys.has(group.key));

    const loadMoreGroup = async (group: WorkspaceConversationGroup): Promise<void> => {
        setFailedMoreGroups((current) => {
            if (!current.has(group.key)) return current;
            const next = new Set(current);
            next.delete(group.key);
            return next;
        });
        setLoadingMoreGroups((current) => new Set(current).add(group.key));
        try {
            const loaded = await props.onLoadMore(group.cwd);
            if (!loaded) setFailedMoreGroups((current) => new Set(current).add(group.key));
        } catch {
            setFailedMoreGroups((current) => new Set(current).add(group.key));
        } finally {
            setLoadingMoreGroups((current) => {
                const next = new Set(current);
                next.delete(group.key);
                return next;
            });
        }
    };

    const renderWorkspaceBody = (group: WorkspaceConversationGroup) => {
        const workspace = props.workspaces[group.cwd];
        const loading = loadingGroups.has(group.key);
        if (loading)
            return (
                <div className="conversation-group-empty">
                    <LoaderCircle size={13} className="spin" aria-hidden="true" />
                    {t("conversationNav.loading")}
                </div>
            );
        const loadError =
            failedGroups.get(group.key) ??
            (workspace?.listTotal === undefined ? workspace?.listLoadError : undefined);
        if (loadError !== undefined)
            return (
                <div className="conversation-group-empty conversation-group-error">
                    <span title={loadError || undefined}>{t("conversationNav.loadFailed")}</span>
                    <button type="button" onClick={() => loadWorkspaceGroup(group)}>
                        {t("conversationNav.retry")}
                    </button>
                </div>
            );
        const search = props.searches.forWorkspace(group.cwd);
        const searching = search.query.trim() !== "";
        // An empty page with a cursor still has unloaded pages behind it — the
        // list must stay mounted so "load more" remains reachable.
        const pagedOut = workspace?.listCursor !== undefined;
        if ((!workspace || workspace.sessions.length === 0) && !searching && !pagedOut) {
            // listTotal stays undefined until the first LOAD_SESSIONS lands, so
            // undefined means "fetch in flight", not "empty". Cold start loads
            // the active workspace through initFromStorage and never enters
            // loadingGroups — without this branch the group renders 暂无会话 for
            // the whole leader-barrier + sessionList window.
            if (!workspace || workspace.listTotal === undefined)
                return (
                    <div className="conversation-group-empty">
                        <LoaderCircle size={13} className="spin" aria-hidden="true" />
                        {t("conversationNav.loading")}
                    </div>
                );
            return (
                <div className="conversation-group-empty">
                    {t("conversationNav.noConversations")}
                </div>
            );
        }
        return (
            <Sidebar
                showHeader={false}
                activeSessionId={group.cwd === props.activeCwd ? workspace?.activeSession : null}
                ws={workspace}
                unread={props.unread}
                onAttach={(sessionId) => props.onOpenSession({ workspace: group.cwd, sessionId })}
                onDelete={(sessionId) => props.onDelete({ cwd: group.cwd, sessionId })}
                onRename={(sessionId) => props.onRename({ cwd: group.cwd, sessionId })}
                onLoadMore={() => void loadMoreGroup(group)}
                isLoadingMore={loadingMoreGroups.has(group.key)}
                loadMoreError={failedMoreGroups.has(group.key)}
                onNewSession={() => props.onNewSession(group.cwd)}
                newSessionDisabled={false}
                search={search}
            />
        );
    };

    const renderChannelList = () => {
        const refreshError = props.conversationsError ? (
            <div className="conversation-group-empty conversation-group-error" role="status">
                <span title={props.conversationsError}>{t("conversationNav.loadFailed")}</span>
                <button
                    type="button"
                    disabled={props.conversationsLoading}
                    onClick={props.onRetryConversations}
                >
                    {t("conversationNav.retry")}
                </button>
            </div>
        ) : null;
        if (refreshError && !props.conversations?.length) return refreshError;
        if (
            props.conversations === null ||
            (props.conversationsLoading && props.conversations.length === 0)
        )
            return (
                <div className="conversation-group-empty" role="status">
                    {t("conversationNav.loading")}
                </div>
            );
        if (!props.conversationsLoading && props.conversations?.length === 0)
            return (
                <div className="conversation-group-empty conversation-group-error">
                    <span>
                        {props.channelsConnected === false
                            ? t("workspaceMode.imNotConnected")
                            : t("workspaceMode.imNone")}
                    </span>
                </div>
            );
        if (visibleChannelItems.length === 0)
            return (
                <div className="conversation-group-empty">
                    {t("conversationNav.noConversations")}
                </div>
            );
        const byKey = new Map(visibleChannelItems.map((item) => [item.cwd, item]));
        return (
            <>
                {refreshError}
                <SessionList
                    className="sidebar-list conversation-channel-list"
                    items={visibleChannelItems.map((item) => ({
                        key: item.cwd,
                        id: item.sessionId,
                        label: item.label,
                        title: `${item.channelId} / ${item.peerId} / ${item.chatId}`,
                        tag:
                            item.chatType === "group"
                                ? `${item.channelId} · ${t("conversationNav.groupBadge")}`
                                : item.channelId,
                        updatedAt: item.updatedAt,
                        running: item.running,
                        waiting: item.waiting,
                        incomplete: item.incomplete,
                        error: item.error,
                        unread: item.unread,
                        active: item.cwd === props.activeCwd,
                    }))}
                    onOpen={(row) => {
                        const item = byKey.get(row.key);
                        if (item)
                            props.onOpenSession({ workspace: item.cwd, sessionId: item.sessionId });
                    }}
                    onRename={(row) => {
                        const item = byKey.get(row.key);
                        if (item)
                            props.onRename({
                                cwd: item.cwd,
                                sessionId: item.sessionId,
                                currentName: item.label,
                            });
                    }}
                    onHide={
                        props.onRemoveWorkspace
                            ? (row) => props.onRemoveWorkspace?.({ cwd: row.key, cleanup: false })
                            : undefined
                    }
                    deleteLabel={t("workspaceRemoval.deleteIm")}
                    onDelete={
                        props.onRemoveWorkspace
                            ? (row) => props.onRemoveWorkspace?.({ cwd: row.key, cleanup: true })
                            : undefined
                    }
                    onManageAssociations={(row) => {
                        const item = byKey.get(row.key);
                        if (item) props.onManageAssociations?.({ workspace: item.cwd });
                    }}
                    onConfigure={
                        props.onConfigureWorkspace
                            ? (row) => {
                                  const item = byKey.get(row.key);
                                  if (item) props.onConfigureWorkspace?.(item.cwd);
                              }
                            : undefined
                    }
                />
            </>
        );
    };

    const renderGroupStatus = (group: WorkspaceConversationGroup) => {
        const activity = summarizeConversationActivity(group.items);
        const statuses = (["waiting", "running", "error", "incomplete", "unread"] as const).filter(
            (status) => activity[status],
        );
        if (statuses.length === 0) return null;
        return (
            <span className="conversation-group-status">
                {statuses.map((status) => (
                    <span
                        className={`session-status-dot ${status}`}
                        role="img"
                        aria-label={t(`session.status.${status}`)}
                        title={t(`session.status.${status}`)}
                        key={status}
                    />
                ))}
            </span>
        );
    };

    return (
        <aside className="conversation-sidebar" aria-label={t("conversationNav.title")}>
            <div className="conversation-sidebar-header">
                <span className="conversation-sidebar-title">
                    {props.mode === "im" ? t("workspaceMode.im") : t("workspaceMode.workspace")}
                </span>
                <div className="conversation-sidebar-header-actions">
                    {props.mode === "im" && (
                        <DropdownMenu.Root>
                            <DropdownMenu.Trigger asChild>
                                <button
                                    type="button"
                                    className={`conversation-sidebar-action${channelFilter ? " active" : ""}`}
                                    aria-label={t("conversationNav.filterByChannel")}
                                    title={t("conversationNav.filterByChannel")}
                                >
                                    <Filter size={14} aria-hidden="true" />
                                </button>
                            </DropdownMenu.Trigger>
                            <DropdownMenu.Portal>
                                <DropdownMenu.Content
                                    className="ui-menu"
                                    align="end"
                                    sideOffset={4}
                                    collisionPadding={8}
                                >
                                    <DropdownMenu.RadioGroup
                                        value={channelFilter ?? ""}
                                        onValueChange={(value) => setChannelFilter(value || null)}
                                    >
                                        <DropdownMenu.RadioItem className="ui-menu-item" value="">
                                            <span className="ui-menu-label">
                                                {t("conversationNav.allChannels")}
                                            </span>
                                            {!channelFilter && (
                                                <Check size={14} aria-hidden="true" />
                                            )}
                                        </DropdownMenu.RadioItem>
                                        {channelIds.map((channelId) => (
                                            <DropdownMenu.RadioItem
                                                className="ui-menu-item"
                                                value={channelId}
                                                key={channelId}
                                            >
                                                <span className="ui-menu-label">{channelId}</span>
                                                {channelFilter === channelId && (
                                                    <Check size={14} aria-hidden="true" />
                                                )}
                                            </DropdownMenu.RadioItem>
                                        ))}
                                    </DropdownMenu.RadioGroup>
                                </DropdownMenu.Content>
                            </DropdownMenu.Portal>
                        </DropdownMenu.Root>
                    )}
                    {props.mode === "workspace" && (
                        <button
                            type="button"
                            className="conversation-sidebar-action"
                            aria-label={t("conversationNav.collapseAll")}
                            title={t("conversationNav.collapseAll")}
                            disabled={!hasExpandedGroup}
                            onClick={collapseAllGroups}
                        >
                            <ListCollapse size={14} aria-hidden="true" />
                        </button>
                    )}
                    {props.mode === "workspace" && props.onOpenFolder && (
                        <button
                            type="button"
                            className="conversation-sidebar-action"
                            aria-label={t("conversationNav.openFolder")}
                            title={t("conversationNav.openFolder")}
                            onClick={props.onOpenFolder}
                        >
                            <FolderPlus size={14} aria-hidden="true" />
                        </button>
                    )}
                    {props.mode === "im" && (
                        <button
                            type="button"
                            className="conversation-sidebar-action"
                            aria-label={t("conversationNav.manageChannels")}
                            title={t("conversationNav.manageChannels")}
                            onClick={props.onManageChannels}
                        >
                            <Settings2 size={14} aria-hidden="true" />
                        </button>
                    )}
                </div>
            </div>
            <div className="conversation-sidebar-scroll" ref={scrollContainerRef}>
                {props.mode === "im"
                    ? renderChannelList()
                    : workspaceGroups.map((group) => {
                          const isExpanded = expandedGroupKeys.has(group.key);
                          const workspace = props.workspaces[group.cwd];
                          const search = props.searches.forWorkspace(group.cwd);
                          const workspaceHasRecords =
                              workspace !== undefined &&
                              (workspace.listTotal ?? workspace.sessions.length) > 0;
                          return (
                              <section
                                  className={`conversation-group${isExpanded ? " expanded" : ""}`}
                                  data-active-workspace={
                                      group.cwd === props.activeCwd ? "true" : undefined
                                  }
                                  key={group.key}
                                  aria-label={group.label}
                              >
                                  <div className="conversation-group-header">
                                      <button
                                          type="button"
                                          className="conversation-group-toggle"
                                          aria-expanded={isExpanded}
                                          aria-label={`${isExpanded ? t("conversationNav.collapseGroup") : t("conversationNav.expandGroup")} ${group.label}`}
                                          onClick={() => toggleGroup(group)}
                                      >
                                          {isExpanded ? (
                                              <FolderOpen size={13} aria-hidden="true" />
                                          ) : (
                                              <Folder size={13} aria-hidden="true" />
                                          )}
                                          <span className="conversation-group-label">
                                              {group.label}
                                          </span>
                                          {renderGroupStatus(group)}
                                      </button>
                                      <div className="conversation-group-actions">
                                          {isExpanded && workspaceHasRecords && (
                                              <button
                                                  type="button"
                                                  className={`conversation-sidebar-action${searchVisible(group.cwd) ? " active" : ""}`}
                                                  aria-label={t("pane.searchLabel")}
                                                  aria-expanded={searchVisible(group.cwd)}
                                                  onClick={() => {
                                                      if (searchVisible(group.cwd)) {
                                                          closeGroupSearch(group.cwd);
                                                      } else {
                                                          pendingSearchFocusRef.current = group.cwd;
                                                          setOpenSearches((current) =>
                                                              new Set(current).add(group.cwd),
                                                          );
                                                      }
                                                  }}
                                              >
                                                  <Search size={13} aria-hidden="true" />
                                              </button>
                                          )}
                                          <button
                                              type="button"
                                              className="conversation-sidebar-action"
                                              aria-label={t("session.newChat")}
                                              title={t("session.newChat")}
                                              onClick={() => props.onNewSession(group.cwd)}
                                          >
                                              <Plus size={13} aria-hidden="true" />
                                          </button>
                                          {(props.onManageAssociations ||
                                              props.onConfigureWorkspace ||
                                              props.onRemoveWorkspace) && (
                                              <DropdownMenu.Root>
                                                  <DropdownMenu.Trigger asChild>
                                                      <button
                                                          type="button"
                                                          className="conversation-sidebar-action"
                                                          aria-label={t(
                                                              "workspaceRemoval.moreActions",
                                                          )}
                                                          title={t("workspaceRemoval.moreActions")}
                                                      >
                                                          <Ellipsis size={13} aria-hidden="true" />
                                                      </button>
                                                  </DropdownMenu.Trigger>
                                                  <DropdownMenu.Portal>
                                                      <DropdownMenu.Content
                                                          className="ui-menu"
                                                          side="top"
                                                          align="end"
                                                          sideOffset={4}
                                                          collisionPadding={8}
                                                      >
                                                          {props.onManageAssociations && (
                                                              <DropdownMenu.Item
                                                                  className="ui-menu-item"
                                                                  onSelect={() =>
                                                                      props.onManageAssociations?.({
                                                                          workspace: group.cwd,
                                                                      })
                                                                  }
                                                              >
                                                                  <FolderSymlink
                                                                      size={14}
                                                                      aria-hidden="true"
                                                                  />
                                                                  <span className="ui-menu-label">
                                                                      {t(
                                                                          "activity.manageAssociations",
                                                                      )}
                                                                  </span>
                                                              </DropdownMenu.Item>
                                                          )}
                                                          {props.onConfigureWorkspace && (
                                                              <DropdownMenu.Item
                                                                  className="ui-menu-item"
                                                                  onSelect={() =>
                                                                      props.onConfigureWorkspace?.(
                                                                          group.cwd,
                                                                      )
                                                                  }
                                                              >
                                                                  <SlidersHorizontal
                                                                      size={14}
                                                                      aria-hidden="true"
                                                                  />
                                                                  <span className="ui-menu-label">
                                                                      {t("shell.configureTarget", {
                                                                          name: group.label,
                                                                      })}
                                                                  </span>
                                                              </DropdownMenu.Item>
                                                          )}
                                                          {props.onRemoveWorkspace &&
                                                              (props.onManageAssociations ||
                                                                  props.onConfigureWorkspace) && (
                                                                  <DropdownMenu.Separator className="ui-menu-separator" />
                                                              )}
                                                          {props.onRemoveWorkspace && (
                                                              <>
                                                                  <DropdownMenu.Item
                                                                      className="ui-menu-item"
                                                                      onSelect={() =>
                                                                          props.onRemoveWorkspace?.(
                                                                              {
                                                                                  cwd: group.cwd,
                                                                                  cleanup: false,
                                                                              },
                                                                          )
                                                                      }
                                                                  >
                                                                      <EyeOff
                                                                          size={14}
                                                                          aria-hidden="true"
                                                                      />
                                                                      <span className="ui-menu-label">
                                                                          {t(
                                                                              "workspaceRemoval.remove",
                                                                          )}
                                                                      </span>
                                                                  </DropdownMenu.Item>
                                                                  <DropdownMenu.Item
                                                                      className="ui-menu-item session-actions-menu-danger"
                                                                      onSelect={() =>
                                                                          props.onRemoveWorkspace?.(
                                                                              {
                                                                                  cwd: group.cwd,
                                                                                  cleanup: true,
                                                                              },
                                                                          )
                                                                      }
                                                                  >
                                                                      <Trash
                                                                          size={14}
                                                                          aria-hidden="true"
                                                                      />
                                                                      <span className="ui-menu-label">
                                                                          {t(
                                                                              "workspaceRemoval.removeAndClean",
                                                                          )}
                                                                      </span>
                                                                  </DropdownMenu.Item>
                                                              </>
                                                          )}
                                                      </DropdownMenu.Content>
                                                  </DropdownMenu.Portal>
                                              </DropdownMenu.Root>
                                          )}
                                      </div>
                                  </div>
                                  {isExpanded && (
                                      <div className="conversation-group-body">
                                          {searchVisible(group.cwd) && (
                                              <div className="conversation-sidebar-search">
                                                  <SearchInput
                                                      size="sm"
                                                      inputRef={(node) => {
                                                          const refs = searchInputRefs.current;
                                                          if (node) refs.set(group.cwd, node);
                                                          else refs.delete(group.cwd);
                                                      }}
                                                      value={search.query}
                                                      onValueChange={search.setQuery}
                                                      onKeyDown={(e) => {
                                                          if (e.key === "Escape") {
                                                              search.setQuery("");
                                                              setOpenSearches((current) => {
                                                                  const next = new Set(current);
                                                                  next.delete(group.cwd);
                                                                  return next;
                                                              });
                                                          }
                                                      }}
                                                      placeholder={t("pane.searchPlaceholder")}
                                                      aria-label={t("pane.searchLabel")}
                                                      clearLabel={t("pane.clearSearch")}
                                                  />
                                              </div>
                                          )}
                                          {renderWorkspaceBody(group)}
                                      </div>
                                  )}
                              </section>
                          );
                      })}
                {props.mode === "workspace" && workspaceGroups.length === 0 && (
                    <div className="conversation-group-empty">
                        <span>{t("conversationNav.noWorkspaces")}</span>
                        {props.onOpenFolder && (
                            <button type="button" onClick={props.onOpenFolder}>
                                {t("conversationNav.openFolder")}
                            </button>
                        )}
                    </div>
                )}
            </div>
        </aside>
    );
});
