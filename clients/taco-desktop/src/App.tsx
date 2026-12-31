/**
 * App shell — top-level composition root assembling workspace/session state
 * (useWorkspaces), sidecar push routing (useSidecarStream), mode navigation,
 * and top-level layout (topbar, sidebar, active stage, drawers, modal, dialogs).
 * Chat-scoped state lives inside AppChatStage; dialog state lives in AppDialogs.
 */

import type { BotGroupProfile, SessionTarget } from "@taco-ai/protocol";
import { asWorkspaceId, BOT_CWD_PREFIX, IM_CWD_PREFIX, makeBotCwd, RPC } from "@taco-ai/protocol";
import { useQueryClient } from "@tanstack/react-query";
import {
    type CSSProperties,
    lazy,
    Suspense,
    useCallback,
    useEffect,
    useMemo,
    useRef,
    useState,
} from "react";
import { AppBotGroupStage } from "./components/AppBotGroupStage";
import { AppChatStage } from "./components/AppChatStage";
import { AppDialogs, type AppDialogsHandle } from "./components/AppDialogs";
import { AppSidebar } from "./components/AppSidebar";
import { AppTopbar } from "./components/AppTopbar";
import { BotDmSessionTabs } from "./components/bots/BotDmSessionTabs";
import { BotSessionReadOnlyBar } from "./components/bots/BotSessionReadOnlyBar";
import { ModeStagePlaceholder } from "./components/ModeStagePlaceholder";
import {
    collectPendingPermissions,
    type PendingPermissionEntry,
} from "./components/PendingApprovalsPanel";
import { WindowControls } from "./components/WindowControls";
import { useChatInputState } from "./hooks/primitives/useChatInputState";
import { useStableCallback } from "./hooks/primitives/useStableCallback";
import { useTheme } from "./hooks/primitives/useTheme";
import { useToast } from "./hooks/primitives/useToast";
import { useAppLifecycle } from "./hooks/useAppLifecycle";
import { useBotCluster } from "./hooks/useBotCluster";
import { useBotDmNavigation } from "./hooks/useBotDmNavigation";
import { useChannelAvailability } from "./hooks/useChannelAvailability";
import { useCommandPermissionResolve } from "./hooks/useCommandPermissionResolve";
import { useConfigModalState } from "./hooks/useConfigModalState";
import { useConversationActivity } from "./hooks/useConversationActivity";
import { useConversationDraftStore } from "./hooks/useConversationDrafts";
import { useConversationMode } from "./hooks/useConversationMode";
import { useConversationModeNavigation } from "./hooks/useConversationModeNavigation";
import { useConversationsPane } from "./hooks/useConversationsPane";
import { useLinkedWorktreePaths } from "./hooks/useGitWorkspace";
import { useGlobalShortcuts } from "./hooks/useGlobalShortcuts";
import { useLlmDump } from "./hooks/useLlmDump";
import { useManagementQuerySync } from "./hooks/useManagementQuerySync";
import { useProviders } from "./hooks/useProviders";
import { useRightPanel } from "./hooks/useRightPanel";
import { useSessionSearches } from "./hooks/useSessionSearch";
import {
    getSessionRecoveryTargets,
    sidecarLogListenerReady,
    useSidecarStream,
} from "./hooks/useSidecarStream";
import { useTargetCapabilityCounts } from "./hooks/useTargetCapabilityCounts";
import { useWorkOverview } from "./hooks/useWorkOverview";
import { useWorkspaceModels } from "./hooks/useWorkspaceModels";
import { useWorkspaces } from "./hooks/useWorkspaces";
import { useOwningWorkspaceCwd } from "./hooks/useWorktrees";
import { useT, useUiLanguage } from "./i18n/useI18n";
import { pickNextBlockedTarget } from "./lib/chat/conversationActivity";
import type { ConversationTarget } from "./lib/chat/conversationDrafts";
import { getSessionState } from "./lib/chat/sessionState";
import {
    readPersistedSidebarCollapsed,
    writePersistedSidebarCollapsed,
} from "./lib/clientSettings";
import { TacoClient } from "./lib/clients/tacoClient.ts";
import { modeForCwd } from "./lib/conversationMode";
import { isOnboardingRequired } from "./lib/desktopConfig.js";
import { loadGlobalConfig } from "./lib/globalConfig";
import { createLatestRequestGuard } from "./lib/latestRequest";
import { CLEAN_CONFIG_DIRTY_STATE, type ConfigSectionDirtyState } from "./lib/memoryPaneTypes";
import { type AppNotification, toastsOnArrival } from "./lib/notifications";
import { invalidateCatalogQueries } from "./lib/queries/queryClient";
import { resolveTopbarContext } from "./lib/topbarContext";
import { getDefaultCwd, persistExpandedWorkspaces } from "./lib/workspaceStorage.js";

const LazyAppConfigModal = lazy(() =>
    import("./components/AppConfigModal").then((m) => ({ default: m.AppConfigModal })),
);
const LazyFilesDrawer = lazy(() =>
    import("./components/FilesDrawer").then((m) => ({ default: m.FilesDrawer })),
);
const LazyBotConfigDrawer = lazy(() =>
    import("./components/bots/BotConfigDrawer").then((m) => ({ default: m.BotConfigDrawer })),
);

const EMPTY_PENDING_PERMISSIONS: readonly PendingPermissionEntry[] = [];

export default function App() {
    const [client] = useState(() => new TacoClient());
    const queryClient = useQueryClient();
    useManagementQuerySync(client);
    const wsApi = useWorkspaces(client);
    const hiddenWorkspaceCwds = useLinkedWorktreePaths(client, wsApi.workspaces);
    // Sync opened local workspaces to the sidecar's own inventory so the daemon
    // never needs to read client-private `desktop.json`.
    const openedLocalRootsKey = useMemo(
        () =>
            Object.keys(wsApi.workspaces)
                .filter((cwd) => !cwd.startsWith(IM_CWD_PREFIX) && !cwd.startsWith(BOT_CWD_PREFIX))
                .join("\0"),
        [wsApi.workspaces],
    );
    useEffect(() => {
        // Wait until persisted workspaces are restored so startup never reports
        // an empty list and wipes the daemon's `known-workspaces.json`.
        if (!wsApi.defaultCwdSettled) return;
        const roots = openedLocalRootsKey ? openedLocalRootsKey.split("\0") : [];
        const report = () => {
            if (!client.getServerCapabilities()?.methods.includes(RPC.workspaceReportOpened)) {
                return;
            }
            void client.workspaceReportOpened({ roots }).catch(() => undefined);
        };
        report();
        return client.onConnectionReady(report);
    }, [client, openedLocalRootsKey, wsApi.defaultCwdSettled]);

    const draftStore = useConversationDraftStore();
    const pendingNewDraft = useRef<ConversationTarget | null>(null);
    useEffect(
        () =>
            wsApi.onDraftCreated(({ workspace, draftId, sessionId }) =>
                draftStore.migrateDraft(workspace, draftId, sessionId),
            ),
        [wsApi.onDraftCreated, draftStore],
    );
    useEffect(
        () =>
            wsApi.onSessionRemoved((target) => draftStore.release({ kind: "session", ...target })),
        [wsApi.onSessionRemoved, draftStore],
    );

    const [sidebarCollapsed, setSidebarCollapsed] = useState(
        () => readPersistedSidebarCollapsed() ?? false,
    );
    const rightPanel = useRightPanel(sidebarCollapsed);
    useTheme();
    const { t } = useT();
    const uiLanguage = useUiLanguage();
    const { show: showToast } = useToast();
    const {
        workspaces,
        activeCwd,
        activeWs: ws,
        notifications,
        defaultCwdSettled,
        dispatch,
        pushNotification,
        dismissNotification,
        clearNotifications,
        initFromStorage,
        reloadAllWorkspaces,
        openWorkspaceSession,
        enterWorkspaceDraft,
        openNewSession,
        openImConversation,
        openBotWorkspace,
        deleteSession,
        renameSession,
        forgetWorkspace,
    } = wsApi;
    const workspacesRef = useRef(workspaces);
    workspacesRef.current = workspaces;
    const getWorkspaces = useCallback(() => workspacesRef.current, []);
    const wsActions = useMemo(
        () => ({ deleteSession, renameSession, forgetWorkspace }),
        [deleteSession, renameSession, forgetWorkspace],
    );

    const toastNewNotification = useCallback(
        (n: AppNotification) => {
            if (toastsOnArrival(n)) showToast(n.text, n.level);
        },
        [showToast],
    );

    const activeSid = ws?.activeSession;
    const owningWorkspaceCwd = useOwningWorkspaceCwd(client, activeCwd);
    const dialogsRef = useRef<AppDialogsHandle>(null);
    const openWorktrees = useCallback(() => dialogsRef.current?.openWorktrees(), []);
    const openBotCreate = useCallback(() => dialogsRef.current?.openBotCreate(), []);
    const openBotGroupCreate = useCallback(() => dialogsRef.current?.openBotGroupCreate(), []);
    const openBotGroupEdit = useCallback(
        (group: BotGroupProfile) => dialogsRef.current?.openBotGroupEdit(group),
        [],
    );
    const openBotEdit = useCallback((botId: string) => dialogsRef.current?.openBotEdit(botId), []);
    const openAssociations = useCallback(
        (target: { workspace: string }) => dialogsRef.current?.openAssociations(target),
        [],
    );
    const openAssociationsForCwd = useCallback(
        (cwd: string) => dialogsRef.current?.openAssociations({ workspace: cwd }),
        [],
    );
    const openWorkspaceRemoval = useCallback(
        (target: { cwd: string; cleanup: boolean }) =>
            dialogsRef.current?.openWorkspaceRemoval(target),
        [],
    );
    const worktreeTriggerRef = useRef<HTMLButtonElement | null>(null);
    const { resolveIn: resolveCommandPermissionIn, resolveActive: resolveCommandPermission } =
        useCommandPermissionResolve(client, activeCwd);
    const sessionSearches = useSessionSearches(client);

    // An IM conversation has no filesystem to browse, so close the file drawer if open.
    useEffect(() => {
        if (activeCwd.startsWith(IM_CWD_PREFIX) && rightPanel.panel === "files") {
            rightPanel.close();
        }
    }, [activeCwd, rightPanel.panel, rightPanel.close]);

    const dumpSessionKey = activeCwd && activeSid ? `${activeCwd} ${activeSid}` : null;
    const llmDump = useLlmDump(dumpSessionKey);
    const [contextRefreshEpoch, setContextRefreshEpoch] = useState(0);

    const { options: modelOptions, refresh: refreshModels } = useWorkspaceModels(
        client,
        activeCwd ? asWorkspaceId(activeCwd) : null,
        Boolean(ws),
    );
    const { providers } = useProviders(
        client,
        activeCwd ? asWorkspaceId(activeCwd) : null,
        Boolean(ws),
    );
    const filteredOptions = useMemo(() => {
        const configuredProviderIds = new Set(
            providers.filter((p) => p.configured).map((p) => p.id),
        );
        return modelOptions.filter((o) => configuredProviderIds.has(o.provider));
    }, [modelOptions, providers]);
    const classifierOptions = useMemo(
        () =>
            providers
                .filter((p) => p.configured)
                .flatMap((p) =>
                    (p.classifierModels ?? []).map((m) => ({
                        provider: m.provider,
                        id: m.id,
                        name: m.name ?? m.id,
                    })),
                ),
        [providers],
    );
    const decisionProviders = useMemo(
        () =>
            providers
                .filter((p) => (p.classifierModels?.length ?? 0) > 0)
                .sort((a, b) => Number(a.models.length > 0) - Number(b.models.length > 0)),
        [providers],
    );
    const refreshModelCatalog = useStableCallback(() => {
        void invalidateCatalogQueries(queryClient, client, activeCwd);
        setContextRefreshEpoch((n) => n + 1);
    });

    const lifecycle = useAppLifecycle(activeCwd, initFromStorage);
    const [expandedWorkspaces, setExpandedWorkspaces] = useState<string[] | undefined>(() =>
        Array.isArray(lifecycle.desktopConfig?.workspaces?.expanded)
            ? lifecycle.desktopConfig.workspaces.expanded
            : undefined,
    );
    const expandedPreferenceInitializedRef = useRef(
        lifecycle.desktopConfig?.workspaces?.expanded !== undefined,
    );
    useEffect(() => {
        if (expandedPreferenceInitializedRef.current || lifecycle.desktopConfig === null) return;
        expandedPreferenceInitializedRef.current = true;
        const expanded = lifecycle.desktopConfig.workspaces?.expanded;
        if (Array.isArray(expanded)) setExpandedWorkspaces(expanded);
    }, [lifecycle.desktopConfig]);
    const updateExpandedWorkspaces = useCallback((next: string[]) => {
        setExpandedWorkspaces(next);
        void persistExpandedWorkspaces(next);
    }, []);

    const conversationActivity = useConversationActivity({
        workspaces,
        visibleTarget:
            activeSid && ws?.loadingSessionId !== activeSid
                ? { workspace: activeCwd, sessionId: activeSid }
                : null,
    });
    useEffect(
        () => wsApi.onSessionRemoved(conversationActivity.release),
        [wsApi.onSessionRemoved, conversationActivity.release],
    );

    const transportCwd = defaultCwdSettled ? getDefaultCwd() : undefined;
    const channelAvailability = useChannelAvailability(client, activeCwd || transportCwd);
    const botCluster = useBotCluster(client, activeCwd || transportCwd);
    const { mode: conversationMode, selectMode: setConversationMode } = useConversationMode({
        activeCwd,
        startupMode: lifecycle.desktopConfig?.startupMode,
        startupReady: lifecycle.desktopConfig !== null,
        channelsSettled: channelAvailability.settled,
        canUseChannels: channelAvailability.canUseChannels,
    });
    useEffect(() => {
        if (
            (conversationMode !== "bot" && rightPanel.panel === "botConfig") ||
            (conversationMode !== "workspace" && rightPanel.panel === "checkpoints")
        ) {
            rightPanel.close();
        }
    }, [conversationMode, rightPanel.panel, rightPanel.close]);

    const globalConfigState = lifecycle.globalConfigState;

    const { clearCursors } = useSidecarStream(client, {
        onAction: dispatch,
        onSnapshotRequired: wsApi.restoreSessionSnapshot,
        getRecoveryTargets: () => getSessionRecoveryTargets(workspaces, activeCwd),
        onLogLine: (line) => pushNotification(line, { source: "sidecar" }),
        onWarningLine: (line) => pushNotification(line, { source: "sidecar", level: "warn" }),
        onLlmDumpLine: llmDump.push,
        onWorktreeHandoff: (params) => void wsApi.acceptWorktreeHandoff(params),
    });

    const chatInput = useChatInputState();
    const {
        setConfirmNewSession,
        setPendingNewSessionCwd,
        setPendingDeleteSession,
        setPendingRenameSession,
    } = chatInput;

    // Clear cursors first: a new sidecar resets session seq to 1, so stale
    // cursors would drop new frames as dupes. dispose() clears ensuredCwds and
    // invalidates old attached session IDs, so reload config and workspaces after.
    const restartSidecar = useStableCallback(async (): Promise<void> => {
        const cwds = Object.keys(workspaces);
        await client.dispose();
        clearCursors();
        await sidecarLogListenerReady;
        await Promise.all(cwds.map((cwd) => client.start(asWorkspaceId(cwd))));
        try {
            await loadGlobalConfig(client);
        } catch (e) {
            console.error("[taco] loadGlobalConfig failed (restart)", e);
        }
        await reloadAllWorkspaces();
        llmDump.clear();
    });

    const [configModalWantsConversations, setConfigModalWantsConversations] = useState(false);
    const [configSectionEdits, setConfigSectionEdits] =
        useState<ConfigSectionDirtyState>(CLEAN_CONFIG_DIRTY_STATE);
    const conversationsPane = useConversationsPane(
        client,
        conversationMode === "im" || configModalWantsConversations,
        activeCwd,
        transportCwd,
    );
    const {
        conversations,
        loading: conversationsLoading,
        error: conversationsError,
        unreadCount: conversationsUnread,
        markConversationsSeen,
        refreshConversations,
        restoredUnread,
        markConversationRead,
    } = conversationsPane;
    useEffect(() => {
        if (!activeSid || ws?.loadingSessionId === activeSid) return;
        if (Object.keys(restoredUnread).length === 0) return;
        const markRead = () => {
            if (document.visibilityState === "visible" && document.hasFocus())
                markConversationRead(activeCwd);
        };
        markRead();
        window.addEventListener("focus", markRead);
        document.addEventListener("visibilitychange", markRead);
        return () => {
            window.removeEventListener("focus", markRead);
            document.removeEventListener("visibilitychange", markRead);
        };
    }, [activeCwd, activeSid, ws?.loadingSessionId, restoredUnread, markConversationRead]);
    const [workQueuePopoverOpen, setWorkQueuePopoverOpen] = useState(false);
    const closeTopbarPopovers = useCallback(() => {
        setWorkQueuePopoverOpen(false);
    }, []);
    const visibleWorkspaceCwds = useMemo(() => {
        if (!openedLocalRootsKey) return [];
        return openedLocalRootsKey.split("\0").filter((cwd) => !hiddenWorkspaceCwds.has(cwd));
    }, [hiddenWorkspaceCwds, openedLocalRootsKey]);
    const pendingPermissionsRef =
        useRef<readonly PendingPermissionEntry[]>(EMPTY_PENDING_PERMISSIONS);
    const pendingPermissions = useMemo(() => {
        const raw = collectPendingPermissions(workspaces).map((entry) => {
            const sid = entry.request.displaySessionId ?? entry.request.sessionId;
            const sessionLabel =
                workspaces[entry.cwd]?.sessions.find((s) => s.id === sid)?.name ?? sid.slice(0, 8);
            return { ...entry, sessionLabel };
        });
        if (raw.length === 0) return EMPTY_PENDING_PERMISSIONS;
        const prev = pendingPermissionsRef.current;
        if (
            prev.length === raw.length &&
            prev.every(
                (entry, i) =>
                    entry.cwd === raw[i]?.cwd &&
                    entry.request.requestId === raw[i]?.request.requestId &&
                    entry.sessionLabel === raw[i]?.sessionLabel,
            )
        ) {
            return prev;
        }
        return raw;
    }, [workspaces]);
    useEffect(() => {
        pendingPermissionsRef.current = pendingPermissions;
    }, [pendingPermissions]);
    const onboardingRequired =
        lifecycle.desktopConfig !== null &&
        isOnboardingRequired(lifecycle.desktopConfig) &&
        defaultCwdSettled;
    const targetMatchesMode = useMemo(() => {
        if (conversationMode === "bot") {
            if (botCluster.activeGroupId) {
                return botCluster.groups.some((group) => group.id === botCluster.activeGroupId);
            }
            return (
                activeCwd.startsWith(BOT_CWD_PREFIX) &&
                botCluster.bots.some((bot) => makeBotCwd(bot.id) === activeCwd)
            );
        }
        if (conversationMode === "im") {
            return activeCwd.startsWith(IM_CWD_PREFIX) && Boolean(workspaces[activeCwd]);
        }
        return (
            Boolean(activeCwd) &&
            !activeCwd.startsWith(IM_CWD_PREFIX) &&
            !activeCwd.startsWith(BOT_CWD_PREFIX) &&
            Boolean(workspaces[activeCwd])
        );
    }, [
        activeCwd,
        botCluster.activeGroupId,
        botCluster.bots,
        botCluster.groups,
        conversationMode,
        workspaces,
    ]);
    const effectiveCwd = targetMatchesMode && !botCluster.activeGroupId ? activeCwd : "";
    const effectiveSid = effectiveCwd ? activeSid : undefined;
    const filesDrawerOpen =
        rightPanel.panel === "files" && Boolean(effectiveCwd) && conversationMode !== "im";
    const [filesDrawerMounted, setFilesDrawerMounted] = useState(false);
    useEffect(() => {
        if (filesDrawerOpen) setFilesDrawerMounted(true);
    }, [filesDrawerOpen]);
    const shouldMountFilesDrawer = filesDrawerMounted || filesDrawerOpen;
    const activePlanState =
        effectiveCwd && effectiveSid
            ? (workspaces[effectiveCwd]?.sessionStatesById[effectiveSid]?.planState ?? null)
            : null;
    const effectiveLoadingSid = effectiveCwd ? ws?.loadingSessionId : undefined;
    const effectiveOwningWorkspaceCwd = effectiveCwd ? owningWorkspaceCwd : "";
    const capabilityTargetCwd =
        conversationMode === "bot" && botCluster.activeGroupId
            ? undefined
            : effectiveCwd || undefined;
    const configModal = useConfigModalState({
        outerMode: conversationMode,
        outerTargetCwd: capabilityTargetCwd,
        workspaces,
        hiddenWorkspaceCwds,
        conversations,
        bots: botCluster.bots,
        onBeforeShortcutOpen: closeTopbarPopovers,
        blockShortcutClose: configSectionEdits.dirty,
    });
    useEffect(() => {
        if (!configModal.open) setConfigSectionEdits(CLEAN_CONFIG_DIRTY_STATE);
    }, [configModal.open]);
    const modalWantsIm =
        configModal.open && (configModal.section === "channels" || configModal.modalMode === "im");
    useEffect(() => {
        setConfigModalWantsConversations(modalWantsIm);
    }, [modalWantsIm]);
    const workOverview = useWorkOverview(
        client,
        workQueuePopoverOpen || Boolean(activeCwd),
        activeCwd,
    );
    const capabilityCounts = useTargetCapabilityCounts(client, capabilityTargetCwd);
    const toggleSidebar = useCallback(() => {
        setSidebarCollapsed((v) => {
            const next = !v;
            writePersistedSidebarCollapsed(next);
            return next;
        });
    }, []);
    const sessionOpenRequestGuardRef = useRef(createLatestRequestGuard());
    const beginSessionOpenRequest = useCallback(
        () => sessionOpenRequestGuardRef.current.begin(),
        [],
    );
    const invalidateSessionOpenRequest = useCallback(
        () => sessionOpenRequestGuardRef.current.invalidate(),
        [],
    );
    const {
        selectConversationMode,
        retryModeNavigation,
        cancelPendingModeNavigation,
        modeNavState,
        channelFilter,
        setChannelFilter,
    } = useConversationModeNavigation({
        client,
        conversationMode,
        setConversationMode,
        startupMode: lifecycle.desktopConfig?.startupMode,
        startupReady: lifecycle.desktopConfig !== null,
        activeCwd,
        workspaces,
        visibleWorkspaceCwds,
        conversations,
        conversationsError,
        refreshConversations,
        botSettled: botCluster.settled,
        refreshBots: botCluster.refreshBots,
        setActiveGroupId: botCluster.setActiveGroupId,
        uiLanguage,
        enterWorkspaceDraft,
        openImConversation,
        openBotWorkspace,
        beginSessionOpenRequest,
        invalidateSessionOpenRequest,
        targetMatchesMode,
        transportUnavailable: defaultCwdSettled && !activeCwd && !transportCwd,
    });
    const {
        openBotDm,
        activeGroup,
        activeDrawerBot,
        botDmTabs,
        activeBotDmTab,
        activeDisplaySid,
        showBotDmTabsBar,
        activeTabSessions,
        activeBotSessionNotice,
        selectBotDmTab,
        selectBotSession,
        openBotGroupSession,
        returnToGroup,
    } = useBotDmNavigation({
        client,
        botCluster,
        conversationMode,
        activeCwd: effectiveCwd,
        activeSid: effectiveSid,
        loadingSid: effectiveLoadingSid,
        uiLanguage,
        openBotWorkspace,
        beginSessionOpenRequest,
        invalidateSessionOpenRequest,
    });
    const [unlockedPeerSid, setUnlockedPeerSid] = useState<string | null>(null);
    useEffect(() => {
        setUnlockedPeerSid((prev) => (prev === activeDisplaySid ? prev : null));
    }, [activeDisplaySid]);
    const botReadOnlyFooter =
        activeDrawerBot &&
        activeBotSessionNotice &&
        (activeBotSessionNotice.kind !== "peer" || unlockedPeerSid !== activeDisplaySid) ? (
            <BotSessionReadOnlyBar
                botHandle={activeDrawerBot.handle}
                notice={activeBotSessionNotice}
                peerUnlocked={unlockedPeerSid === activeDisplaySid}
                onUnlockPeer={() => setUnlockedPeerSid(activeDisplaySid ?? null)}
            />
        ) : undefined;
    const openImConversationFromUi = useCallback(
        (cwd: string, sid: string): void => {
            const isCurrent = sessionOpenRequestGuardRef.current.begin();
            void openImConversation(cwd, sid, isCurrent);
        },
        [openImConversation],
    );
    const openSessionTarget = useCallback(
        ({ workspace, sessionId }: SessionTarget): void => {
            cancelPendingModeNavigation();
            setConversationMode(modeForCwd(workspace));
            botCluster.setActiveGroupId(null);
            if (workspace.startsWith(IM_CWD_PREFIX)) {
                openImConversationFromUi(workspace, sessionId);
            } else if (workspace.startsWith(BOT_CWD_PREFIX)) {
                const isCurrent = sessionOpenRequestGuardRef.current.begin();
                void openBotWorkspace(workspace, sessionId, isCurrent);
            } else {
                const isCurrent = sessionOpenRequestGuardRef.current.begin();
                void openWorkspaceSession(workspace, sessionId, isCurrent).catch((err: unknown) => {
                    if (!isCurrent()) return;
                    pushNotification(`Cannot open session: ${(err as Error).message}`);
                });
            }
            configModal.closeModal();
        },
        [
            botCluster.setActiveGroupId,
            cancelPendingModeNavigation,
            configModal.closeModal,
            openBotWorkspace,
            openImConversationFromUi,
            openWorkspaceSession,
            pushNotification,
            setConversationMode,
        ],
    );
    const openWorkSession = useCallback(
        (workspace: string, sessionId: string) => openSessionTarget({ workspace, sessionId }),
        [openSessionTarget],
    );
    const loadAvailableChannels = useCallback(
        () =>
            client
                .channelsList()
                .then((res) =>
                    res.configured.map((c) => ({
                        channelId: c.channelId,
                        name: c.name,
                    })),
                )
                .catch(() => []),
        [client],
    );

    // A failed or superseded navigation must leave the original draft intact.
    const startNewSession = useStableCallback(
        async (cwd: string, discard?: ConversationTarget | null): Promise<void> => {
            if (!(await openNewSession(cwd))) return;
            if (discard) draftStore.release(discard);
            if (rightPanel.panel === "tasks" || rightPanel.panel === "subagents")
                rightPanel.close();
        },
    );

    const requestNewSession = useStableCallback((cwd: string): void => {
        if (cwd !== activeCwd) {
            cancelPendingModeNavigation();
            const isCurrent = sessionOpenRequestGuardRef.current.begin();
            void enterWorkspaceDraft(cwd, isCurrent);
            if (rightPanel.panel === "tasks" || rightPanel.panel === "subagents")
                rightPanel.close();
            return;
        }
        if (draftStore.hasUnsent(wsApi.composerTarget)) {
            pendingNewDraft.current = wsApi.composerTarget;
            setPendingNewSessionCwd(cwd);
            setConfirmNewSession(true);
            return;
        }
        void startNewSession(cwd);
    });

    const topbarContext = useMemo(
        () =>
            resolveTopbarContext({
                conversationMode,
                activeCwd: effectiveCwd,
                owningWorkspaceCwd: effectiveOwningWorkspaceCwd,
                workspaceCwds: visibleWorkspaceCwds,
                conversations,
                bots: botCluster.bots,
                groups: botCluster.groups,
                activeGroupId: botCluster.activeGroupId,
                t,
                openConfigModal: configModal.openModal,
                openBotGroupDialog: openBotGroupEdit,
            }),
        [
            botCluster.activeGroupId,
            botCluster.bots,
            botCluster.groups,
            configModal.openModal,
            conversationMode,
            conversations,
            effectiveCwd,
            effectiveOwningWorkspaceCwd,
            openBotGroupEdit,
            t,
            visibleWorkspaceCwds,
        ],
    );

    const [focusSearchSeq, setFocusSearchSeq] = useState(0);
    const canAbortActive = activeGroup
        ? Object.values(botCluster.memberStatusByGroup[activeGroup.id] ?? {}).some(
              (s) => s.state === "thinking" || s.state === "speaking",
          )
        : Boolean(effectiveSid && getSessionState(ws, effectiveSid)?.pending);

    const abortActiveSession = useStableCallback(() => {
        const target = wsApi.composerTarget;
        if (target.kind !== "session") return;
        void wsApi
            .abortPrompt(target, (discardedQuotes) =>
                draftStore.restoreQuotes(target, discardedQuotes),
            )
            .then((texts) => draftStore.restoreTexts(target, texts));
    });

    useGlobalShortcuts({
        onNewSession: () => {
            if (!activeGroup && effectiveCwd && !effectiveCwd.startsWith(IM_CWD_PREFIX)) {
                requestNewSession(effectiveCwd);
            }
        },
        onToggleSidebar: toggleSidebar,
        onFocusSearch: () => {
            if (sidebarCollapsed) {
                setSidebarCollapsed(false);
                writePersistedSidebarCollapsed(false);
            }
            setFocusSearchSeq((n) => n + 1);
        },
        onJumpNextBlocked: () => {
            const current =
                effectiveCwd && effectiveSid
                    ? { workspace: effectiveCwd, sessionId: effectiveSid }
                    : null;
            const next = pickNextBlockedTarget(workspaces, current, {
                hiddenWorkspaces: hiddenWorkspaceCwds,
            });
            if (next) openSessionTarget(next);
        },
        canAbort: () => canAbortActive,
        onEscHint: () => showToast(t("shortcuts.pressEscAgainToStop"), "info"),
        onAbort: () => {
            if (activeGroup) {
                void botCluster.abortGroup(activeGroup.id);
                return;
            }
            abortActiveSession();
        },
    });

    return (
        <div className="app-shell">
            {document.documentElement.dataset.platform !== "macos" && <WindowControls />}
            <div className="app-main">
                <AppTopbar
                    client={client}
                    sidebarCollapsed={sidebarCollapsed}
                    onToggleSidebar={toggleSidebar}
                    hasUpdateBadge={lifecycle.updateStatus.available !== null}
                    onOpenConfigModal={configModal.openModal}
                    conversationMode={conversationMode}
                    onModeChange={selectConversationMode}
                    channelAvailability={channelAvailability}
                    topbarContext={topbarContext}
                    activeCwd={effectiveCwd}
                    activeSid={effectiveSid}
                    activePlanState={activePlanState}
                    pendingPermissions={pendingPermissions}
                    workspaceCwds={visibleWorkspaceCwds}
                    hiddenWorkspaceCwds={hiddenWorkspaceCwds}
                    notifications={notifications}
                    workOverview={workOverview}
                    workQueuePopoverOpen={workQueuePopoverOpen}
                    onWorkQueuePopoverOpenChange={setWorkQueuePopoverOpen}
                    onResolvePermission={resolveCommandPermissionIn}
                    onOpenSessionTarget={openSessionTarget}
                    onDismissNotification={dismissNotification}
                    onClearNotifications={clearNotifications}
                    onNewNotification={toastNewNotification}
                />
                <div
                    className="layout"
                    data-sidebar-collapsed={String(sidebarCollapsed)}
                    data-right-open={String(rightPanel.panel !== "none")}
                    style={{ "--right-panel-width": `${rightPanel.width}px` } as CSSProperties}
                >
                    <div className="sidebar-shell">
                        <AppSidebar
                            conversationMode={conversationMode}
                            activeCwd={effectiveCwd}
                            botCluster={botCluster}
                            configModal={configModal}
                            wsApi={wsApi}
                            conversationsPane={conversationsPane}
                            channelFilter={channelFilter}
                            onChannelFilterChange={setChannelFilter}
                            onSelectBotGroup={() => {
                                invalidateSessionOpenRequest();
                                cancelPendingModeNavigation();
                            }}
                            sessionSearches={sessionSearches}
                            channelAvailability={channelAvailability}
                            conversationActivity={conversationActivity}
                            expandedWorkspaces={expandedWorkspaces}
                            onExpandedWorkspacesChange={updateExpandedWorkspaces}
                            hiddenWorkspaceCwds={hiddenWorkspaceCwds}
                            capabilityCounts={capabilityCounts}
                            hasUpdateBadge={lifecycle.updateStatus.available !== null}
                            focusSearchSeq={focusSearchSeq}
                            openBotDm={(bot) => {
                                cancelPendingModeNavigation();
                                openBotDm(bot);
                            }}
                            openSessionTarget={openSessionTarget}
                            requestNewSession={requestNewSession}
                            onNewBot={openBotCreate}
                            onNewGroup={openBotGroupCreate}
                            onEditBot={openBotEdit}
                            onEditGroup={openBotGroupEdit}
                            onRemoveWorkspace={openWorkspaceRemoval}
                            onDeleteSession={({ cwd, sessionId }) =>
                                setPendingDeleteSession({ cwd, sessionId })
                            }
                            onRenameSession={setPendingRenameSession}
                            onManageAssociations={openAssociations}
                        />
                    </div>
                    <div className="main-stage">
                        {activeGroup ? (
                            <AppBotGroupStage
                                client={client}
                                botCluster={botCluster}
                                group={activeGroup}
                                uiLanguage={uiLanguage}
                                configOpen={rightPanel.panel === "botConfig"}
                                onToggleConfig={() => rightPanel.toggle("botConfig")}
                                onEditGroup={openBotGroupEdit}
                                openBotDm={openBotDm}
                                onInspectMemberSession={openBotGroupSession}
                            />
                        ) : targetMatchesMode ? (
                            <AppChatStage
                                client={client}
                                wsApi={wsApi}
                                rightPanel={rightPanel}
                                draftStore={draftStore}
                                chatInput={chatInput}
                                t={t}
                                conversationMode={conversationMode}
                                activeCwd={effectiveCwd}
                                activeSid={effectiveSid}
                                owningWorkspaceCwd={effectiveOwningWorkspaceCwd}
                                hiddenWorkspaceCwds={hiddenWorkspaceCwds}
                                conversations={conversations}
                                globalConfigState={globalConfigState}
                                modelOptions={filteredOptions}
                                onRefreshModels={refreshModels}
                                contextRefreshEpoch={contextRefreshEpoch}
                                onNewSession={requestNewSession}
                                worktreeTriggerRef={worktreeTriggerRef}
                                onManageWorktrees={openWorktrees}
                                llmDump={llmDump}
                                onCommandPermission={resolveCommandPermission}
                                onAbortSession={abortActiveSession}
                                topSubBar={
                                    showBotDmTabsBar ? (
                                        <BotDmSessionTabs
                                            tabs={botDmTabs}
                                            activeTab={activeBotDmTab}
                                            onSelectTab={selectBotDmTab}
                                            activeSessions={activeTabSessions}
                                            activeSessionId={activeDisplaySid}
                                            onSelectSession={selectBotSession}
                                            backToGroup={
                                                activeBotSessionNotice?.kind === "group"
                                                    ? activeBotSessionNotice.group
                                                    : undefined
                                            }
                                            onReturnToGroup={returnToGroup}
                                        />
                                    ) : undefined
                                }
                                readOnlyFooter={botReadOnlyFooter}
                            />
                        ) : (
                            <ModeStagePlaceholder
                                mode={conversationMode}
                                status={modeNavState.status}
                                error={modeNavState.error}
                                hasItems={
                                    conversationMode === "workspace"
                                        ? visibleWorkspaceCwds.length > 0
                                        : conversationMode === "im"
                                          ? (conversations?.length ?? 0) > 0
                                          : botCluster.bots.length > 0 ||
                                            botCluster.groups.length > 0
                                }
                                onRetry={retryModeNavigation}
                                onOpenFolder={() => void wsApi.browseAndOpen()}
                                onManageChannels={() =>
                                    configModal.openModal({ section: "channels" })
                                }
                                onNewBot={openBotCreate}
                            />
                        )}
                        {shouldMountFilesDrawer && (
                            <Suspense fallback={null}>
                                <LazyFilesDrawer
                                    client={
                                        !effectiveCwd || effectiveCwd.startsWith(IM_CWD_PREFIX)
                                            ? undefined
                                            : client
                                    }
                                    open={filesDrawerOpen}
                                    activeCwd={effectiveCwd}
                                    onClose={rightPanel.close}
                                    resizeHandleProps={rightPanel.resizeHandleProps}
                                    resizeLabel={t("rightPanel.resizeHandle")}
                                />
                            </Suspense>
                        )}
                        {conversationMode === "bot" && rightPanel.panel === "botConfig" && (
                            <Suspense fallback={null}>
                                <LazyBotConfigDrawer
                                    open
                                    client={client}
                                    bot={activeDrawerBot}
                                    group={
                                        botCluster.activeGroupId
                                            ? botCluster.groups.find(
                                                  (g) => g.id === botCluster.activeGroupId,
                                              )
                                            : undefined
                                    }
                                    bots={botCluster.bots}
                                    groupMemberStatuses={
                                        botCluster.activeGroupId
                                            ? botCluster.memberStatusByGroup[
                                                  botCluster.activeGroupId
                                              ]
                                            : undefined
                                    }
                                    botStatusById={botCluster.botStatusById}
                                    onClose={rightPanel.close}
                                    resizeHandleProps={rightPanel.resizeHandleProps}
                                    resizeLabel={t("rightPanel.resizeHandle")}
                                    onEditBot={openBotEdit}
                                    onEditGroup={openBotGroupEdit}
                                    onOpenBot={(botId) => {
                                        const target = botCluster.bots.find((b) => b.id === botId);
                                        if (target) openBotDm(target);
                                    }}
                                    onInspectMemberSession={openBotGroupSession}
                                    onAbortGroup={
                                        botCluster.activeGroupId
                                            ? () => {
                                                  const groupId = botCluster.activeGroupId;
                                                  if (groupId) void botCluster.abortGroup(groupId);
                                              }
                                            : undefined
                                    }
                                    onManageAssociations={openAssociationsForCwd}
                                    onOpenConfigView={(view) =>
                                        configModal.openModal({
                                            section: view,
                                            mode: "bot",
                                            targetCwd: activeDrawerBot
                                                ? makeBotCwd(activeDrawerBot.id)
                                                : undefined,
                                        })
                                    }
                                />
                            </Suspense>
                        )}
                    </div>
                </div>
            </div>
            {configModal.open && (
                <Suspense fallback={null}>
                    <LazyAppConfigModal
                        client={client}
                        configModal={configModal}
                        outerMode={conversationMode}
                        outerTargetLabel={topbarContext.targetLabel}
                        hasUpdateBadge={lifecycle.updateStatus.available !== null}
                        hasUnsavedChanges={configSectionEdits.dirty}
                        onDiscardUnsaved={configSectionEdits.discard}
                        onManageAssociations={openAssociationsForCwd}
                        activeCwd={activeCwd}
                        workspaces={workspaces}
                        conversations={conversations}
                        bots={botCluster.bots}
                        conversationsLoading={conversationsLoading}
                        conversationsError={conversationsError}
                        conversationsUnread={conversationsUnread}
                        modelOptions={filteredOptions}
                        classifierOptions={classifierOptions}
                        decisionProviders={decisionProviders}
                        updateAvailable={lifecycle.updateStatus.available}
                        updateChecking={lifecycle.updateStatus.checking}
                        updateError={lifecycle.updateStatus.error}
                        onCheckUpdate={lifecycle.runUpdateCheck}
                        onRefreshModels={refreshModelCatalog}
                        onRetryTargets={() => void refreshConversations()}
                        onRestartSidecar={restartSidecar}
                        onMarkConversationsSeen={markConversationsSeen}
                        onOpenConversation={(cwd, sessionId) => {
                            openSessionTarget({ workspace: cwd, sessionId });
                        }}
                        onOpenWorkSession={openWorkSession}
                        onUpdateBot={botCluster.updateBot}
                        notify={pushNotification}
                        onDirtyChange={setConfigSectionEdits}
                    />
                </Suspense>
            )}
            <AppDialogs
                ref={dialogsRef}
                client={client}
                wsActions={wsActions}
                onboardingWsApi={onboardingRequired ? wsApi : undefined}
                botCluster={botCluster}
                configModal={configModal}
                lifecycle={lifecycle}
                rightPanel={rightPanel}
                sessionSearches={sessionSearches}
                draftStore={draftStore}
                conversationsPane={conversationsPane}
                conversationActivity={conversationActivity}
                chatInput={chatInput}
                t={t}
                pushNotification={pushNotification}
                activeCwd={activeCwd}
                owningWorkspaceCwd={owningWorkspaceCwd}
                hiddenWorkspaceCwds={hiddenWorkspaceCwds}
                visibleWorkspaceCwds={visibleWorkspaceCwds}
                getWorkspaces={getWorkspaces}
                modelOptions={filteredOptions}
                defaultCwdSettled={defaultCwdSettled}
                worktreeTriggerRef={worktreeTriggerRef}
                requestNewSession={requestNewSession}
                startNewSession={startNewSession}
                pendingNewDraft={pendingNewDraft}
                openBotDm={openBotDm}
                loadAvailableChannels={loadAvailableChannels}
                setExpandedWorkspaces={setExpandedWorkspaces}
                sessionOpenRequestGuardRef={sessionOpenRequestGuardRef}
            />
        </div>
    );
}
