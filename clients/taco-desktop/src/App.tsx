/**
 * App shell — assembles workspace/session state (useWorkspaces), sidecar push
 * routing (useSidecarStream), configuration page controllers, ChatPane UI
 * state (useChatInputState), and the cross-pane restartSidecar shared by
 * Settings + Plugins. Layout + top-level view switching only; page domain
 * logic lives in the controllers and hooks.
 */

import type { BotGroupProfile, BotProfile, SessionTarget } from "@taco-ai/protocol";
import {
    asSessionId,
    asWorkspaceId,
    BOT_CWD_PREFIX,
    ErrorCodes,
    IM_CWD_PREFIX,
    makeBotCwd,
    RPC,
} from "@taco-ai/protocol";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { PanelLeftClose, PanelLeftOpen, Settings } from "lucide-react";
import {
    type CSSProperties,
    useCallback,
    useEffect,
    useMemo,
    useRef,
    useState,
    useSyncExternalStore,
} from "react";
import { AppBotGroupStage } from "./components/AppBotGroupStage";
import { AppChatStage } from "./components/AppChatStage";
import { AppConfigModal } from "./components/AppConfigModal";
import { AppDialogs } from "./components/AppDialogs";
import { AppSidebar } from "./components/AppSidebar";
import { BotConfigDrawer } from "./components/bots/BotConfigDrawer";
import { BotDmSessionTabs, type BotDmTabKey } from "./components/bots/BotDmSessionTabs";
import { CheckpointsPopover } from "./components/CheckpointsPopover";
import { FilesDrawer } from "./components/FilesDrawer";
import { PlanModeIndicator } from "./components/panels/PlanModeIndicator";
import { TopbarContextPill } from "./components/TopbarContextPill";
import { TopbarQuickActions } from "./components/TopbarQuickActions";
import { BAR_ICON, IconButton } from "./components/ui/IconButton";
import { WindowControls } from "./components/WindowControls";
import { WorkQueuePopover } from "./components/WorkQueuePopover";
import { WorkspaceModeTabs } from "./components/WorkspaceModeTabs";
import { useChatInputState } from "./hooks/primitives/useChatInputState";
import { useStableCallback } from "./hooks/primitives/useStableCallback";
import { useTheme } from "./hooks/primitives/useTheme";
import { useToast } from "./hooks/primitives/useToast";
import { useAppLifecycle } from "./hooks/useAppLifecycle";
import { useBotCluster } from "./hooks/useBotCluster";
import { useChannelAvailability } from "./hooks/useChannelAvailability";
import { useCheckpointsPane } from "./hooks/useCheckpointsPane";
import { useCommandPermissionResolve } from "./hooks/useCommandPermissionResolve";
import { useConfigModalState } from "./hooks/useConfigModalState";
import { useConversationActivity } from "./hooks/useConversationActivity";
import { useConversationDrafts } from "./hooks/useConversationDrafts";
import { useConversationMode } from "./hooks/useConversationMode";
import { useConversationsPane } from "./hooks/useConversationsPane";
import { useLinkedWorktreePaths } from "./hooks/useGitWorkspace";
import { useLlmDump } from "./hooks/useLlmDump";
import { useManagementQuerySync } from "./hooks/useManagementQuerySync";
import { useProviders } from "./hooks/useProviders";
import { useRightPanel } from "./hooks/useRightPanel";
import { useRightPanelAutoOpen } from "./hooks/useRightPanelAutoOpen";
import { useSessionContextInfo } from "./hooks/useSessionContextInfo";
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
import type { UiMessage } from "./lib/chat/chatUtils";
import type { ConversationTarget } from "./lib/chat/conversationDrafts";
import { getSessionState, type SessionState } from "./lib/chat/sessionState";
import { createSubagentSelector } from "./lib/chat/subagentList";
import {
    readPersistedSidebarCollapsed,
    writePersistedSidebarCollapsed,
} from "./lib/clientSettings";
import { TacoClient } from "./lib/clients/tacoClient.ts";
import { writeToClipboard } from "./lib/clipboard";
import { modeForCwd, type WorkspaceMode } from "./lib/conversationMode";
import { defaultModelForNewSession, loadGlobalConfig } from "./lib/globalConfig";
import { createLatestRequestGuard } from "./lib/latestRequest";
import type { MemoryEditState } from "./lib/memoryPaneTypes";
import { type AppNotification, toastsOnArrival } from "./lib/notifications";
import { invalidateCatalogQueries } from "./lib/queries/queryClient";
import { resolveTopbarContext } from "./lib/topbarContext";
import { getDefaultCwd, persistExpandedWorkspaces } from "./lib/workspaceStorage.js";

const EMPTY_MESSAGES: UiMessage[] = [];
const EMPTY_BACKGROUND_SUBAGENTS: SessionState["backgroundSubagents"] = {};
const EMPTY_BACKGROUND_RUN_IDS: SessionState["backgroundRunIds"] = {};

export default function App() {
    const [client] = useState(() => new TacoClient());
    const supportsInterruptAndSend = useSyncExternalStore(
        useCallback((listener: () => void) => client.onConnectionReady(listener), [client]),
        useCallback(
            () =>
                client
                    .getServerCapabilities()
                    ?.methods.includes(RPC.sessionInterruptAndSendQueued) ?? false,
            [client],
        ),
    );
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
    const drafts = useConversationDrafts(wsApi.composerTarget);
    const { input, setInput, attachments, setAttachments, quotes, setQuotes } = drafts;
    const pendingNewDraft = useRef<ConversationTarget | null>(null);
    useEffect(
        () =>
            wsApi.onDraftCreated(({ workspace, draftId, sessionId }) =>
                drafts.migrateDraft(workspace, draftId, sessionId),
            ),
        [wsApi.onDraftCreated, drafts.migrateDraft],
    );
    useEffect(
        () => wsApi.onSessionRemoved((target) => drafts.release({ kind: "session", ...target })),
        [wsApi.onSessionRemoved, drafts.release],
    );
    // Sidebar collapse state — collapsed sidebar shrinks to a rail with only the
    // expand button, letting ChatPane fill the main area. Chat view only.
    // Persisted to localStorage so the layout survives restarts.
    // Declared above useRightPanel, which needs it to bound the panel's width.
    const [sidebarCollapsed, setSidebarCollapsed] = useState(
        () => readPersistedSidebarCollapsed() ?? false,
    );
    // Outer shell always remains on the live chat view; configuration opens in
    // ConfigModal without tearing down right-side drawers.
    const rightPanel = useRightPanel(sidebarCollapsed);
    // Selected child session for SubagentPanel; pushed in via the SubagentProvider's
    // openInPanel callback when an agent card is opened. SubagentPanel below reads it.
    const [selectedSubSessionId, setSelectedSubSessionId] = useState<string | null>(null);
    useTheme();
    const { t } = useT();
    const uiLanguage = useUiLanguage();
    const { show: showToast } = useToast();
    const {
        workspaces,
        activeCwd,
        activeWs: ws,
        activeModel,
        notifications,
        defaultCwdSettled,
        dispatch,
        pushNotification,
        dismissNotification,
        clearNotifications,
        initFromStorage,
        reloadAllWorkspaces,
        switchWorkspace,
        attachSession,
        openNewSession,
        openImConversation,
        openBotWorkspace,
        loadSubagentHistory,
    } = wsApi;

    // The bell hands over every new row; only replies to a user action get the
    // toast (see `toastsOnArrival`). Stable so the bell's arrival effect does
    // not re-run on every App render.
    const toastNewNotification = useCallback(
        (n: AppNotification) => {
            if (toastsOnArrival(n)) showToast(n.text, n.level);
        },
        [showToast],
    );

    const activeSid = ws?.activeSession;
    const owningWorkspaceCwd = useOwningWorkspaceCwd(client, activeCwd);
    // Worktree management is repository-scoped, so it opens as a dialog over
    // the chat instead of holding a permanent activity-rail slot.
    const [worktreesOpen, setWorktreesOpen] = useState(false);
    const worktreeTriggerRef = useRef<HTMLButtonElement | null>(null);
    const activeRuntime = activeSid ? getSessionState(ws, activeSid) : undefined;
    const messages = activeRuntime?.messages ?? EMPTY_MESSAGES;
    const backgroundSubagents = activeRuntime?.backgroundSubagents ?? EMPTY_BACKGROUND_SUBAGENTS;
    const backgroundRunIds = activeRuntime?.backgroundRunIds ?? EMPTY_BACKGROUND_RUN_IDS;
    const { resolveIn: resolveCommandPermissionIn, resolveActive: resolveCommandPermission } =
        useCommandPermissionResolve(client, activeCwd);
    // runInFlight = the active session has a turn in flight (run_start without
    // its run_end). busy additionally covers agent-tool cards streaming from
    // background sessions, but only runInFlight enables in-run steering.
    const runInFlight = Boolean(activeSid && activeRuntime?.pending);
    const busy =
        runInFlight ||
        (activeRuntime !== undefined && Object.keys(activeRuntime.agentToolPending).length > 0);
    const liveContextInfo = useSessionContextInfo(client, activeCwd, activeSid);
    const contextInfo = {
        ...liveContextInfo,
        compacting:
            liveContextInfo.compacting ||
            (activeRuntime?.sync === "current" && activeRuntime.operation?.kind === "compaction"),
    };
    // Sidebar session search. Server-side, so it covers the whole workspace
    // and not just the page the sidebar has loaded.
    const sessionSearches = useSessionSearches(client);

    // Manual compact from the context-usage popover. The outcome comes from the
    // compaction_finished push; this only covers the RPC not starting (session
    // not attached). Fire-and-forget so the popover can
    // close immediately and the ring can switch to the compacting state.
    const compactSession = useCallback(() => {
        if (!activeCwd || !activeSid) return;
        void client
            .sessionCompact({
                workspace: asWorkspaceId(activeCwd),
                sessionId: asSessionId(activeSid),
            })
            .catch((e: unknown) => {
                if ((e as { code?: string } | null)?.code === ErrorCodes.InvalidState) {
                    pushNotification(t("context.compactFailedNotAttached"));
                    return;
                }
                console.error("[taco] sessionCompact failed:", e);
            });
    }, [activeCwd, activeSid, client, pushNotification, t]);

    // Subagent list shared by the session-bar awareness dot and SubagentPanel.
    // Gated by subagentInputVersion so streaming text/thinking deltas preserve
    // the array reference and skip re-deriving subagent entries.
    const selectSubagentsRef = useRef<ReturnType<typeof createSubagentSelector> | null>(null);
    if (selectSubagentsRef.current === null) {
        selectSubagentsRef.current = createSubagentSelector();
    }
    const subagentEntries = selectSubagentsRef.current(
        activeRuntime?.subagentInputVersion ?? 0,
        messages,
        backgroundSubagents,
        backgroundRunIds,
    );

    // Drop the panel's selection when the session or workspace changes: the id
    // belongs to the session that produced it, and keeping it would silently
    // re-select a stale child on return. Same composite-key + ref guard as the
    // LLM dump reset below. Panel-open state is deliberately left alone —
    // switching mainView away and back should restore the panel as it was.
    const subagentSessionKey = activeCwd && activeSid ? `${activeCwd} ${activeSid}` : null;
    const prevSubagentSessionKeyRef = useRef<string | null>(subagentSessionKey);
    useEffect(() => {
        if (prevSubagentSessionKeyRef.current === subagentSessionKey) return;
        prevSubagentSessionKeyRef.current = subagentSessionKey;
        setSelectedSubSessionId(null);
    }, [subagentSessionKey]);

    // Stable identities for the SubagentProvider context value. Inline arrows
    // here would be new on every render, invalidating the provider's useMemo
    // and re-rendering every useSubagent() consumer on any workspace update.
    const sessionStatesById = ws?.sessionStatesById;
    const liveMessagesFor = useCallback(
        (subSessionId: string) => sessionStatesById?.[subSessionId]?.messages ?? EMPTY_MESSAGES,
        [sessionStatesById],
    );
    const historyMessagesFor = useCallback(
        (subSessionId: string) => {
            const session = sessionStatesById?.[subSessionId];
            return session?.historyLoaded ? session.messages : EMPTY_MESSAGES;
        },
        [sessionStatesById],
    );
    const stableLoadSubagentHistory = useStableCallback(loadSubagentHistory);
    const openInPanel = useCallback(
        (subSessionId: string) => {
            rightPanel.show("subagents");
            setSelectedSubSessionId(subSessionId);
        },
        [rightPanel.show],
    );

    const showTasksPanel = useCallback(() => rightPanel.show("tasks"), [rightPanel.show]);
    useRightPanelAutoOpen({
        sessionKey: subagentSessionKey,
        runInFlight,
        subagentEntries,
        activeTaskListId:
            (activeSid && ws?.sessionStatesById[activeSid]?.taskSnapshot?.active?.id) || null,
        showTasks: showTasksPanel,
        showSubagent: openInPanel,
    });

    // An IM conversation has no filesystem to browse, so the file drawer has
    // nothing to list — it would read the `im://` URL as a path and show a
    // raw error. Close it instead, like the task/subagent panels do.
    useEffect(() => {
        if (activeCwd.startsWith(IM_CWD_PREFIX) && rightPanel.panel === "files") {
            rightPanel.close();
        }
    }, [activeCwd, rightPanel.panel, rightPanel.close]);

    // Compaction-finished push → refresh ratio + clear one-shot state, and
    // report a failure. Input is frozen while compaction runs, so the user is
    // waiting on the outcome either way (auto or manual); a failure is reported
    // as a client notification so it toasts. Success needs no toast: the ring
    // drops and the input unfreezes in front of the user.
    // See useSessionContextInfo.lastCompactionFinished.
    const lastReportedCompactionIdRef = useRef<number | undefined>(undefined);
    useEffect(() => {
        const tagged = contextInfo.lastCompactionFinished;
        if (!tagged) return;
        if (lastReportedCompactionIdRef.current === tagged.id) return;
        lastReportedCompactionIdRef.current = tagged.id;

        const finished = tagged.result;
        if (finished.failed) {
            const seconds = (finished.durationMs / 1000).toFixed(1);
            // Prefer the localized copy keyed off `reason`; `failureMessage` is
            // English-only diagnostic text and only appears when there is no
            // classified reason to render instead.
            const REASON_KEYS: Record<string, string> = {
                aborted: "context.compactFailedAborted",
                timeout: "context.compactFailedTimeout",
                cancelled: "context.compactFailedCancelled",
                busy: "context.compactFailedBusy",
                nothing: "context.compactFailedNothing",
            };
            const reasonKey = finished.reason ? REASON_KEYS[finished.reason] : undefined;
            const headline = reasonKey ? t(reasonKey) : t("context.compactFailed");
            const detail =
                !reasonKey && finished.failureMessage ? `: ${finished.failureMessage}` : "";
            pushNotification(`${headline}${detail} (${seconds}s)`);
        }
        void contextInfo.refresh();
        contextInfo.clearCompactionToast();
    }, [
        contextInfo.lastCompactionFinished,
        pushNotification,
        t,
        contextInfo.refresh,
        contextInfo.clearCompactionToast,
    ]);

    // sidecar push routing: normalize + dedup → reducer action
    const llmDump = useLlmDump();
    const { clear: clearLlmDump } = llmDump;

    // Reset the LLM dump (buffer + dock UI) when leaving a session: switching
    // sessions/workspaces or starting a new session clears it. The null →
    // allocated-sid transition keeps it, so a new session's first LLM call
    // stays visible instead of being wiped right after sending. The epoch
    // remounts the dock so an open panel closes on the same boundary.
    const dumpSessionKey = activeCwd && activeSid ? `${activeCwd} ${activeSid}` : null;
    const prevDumpSessionKeyRef = useRef<string | null>(dumpSessionKey);
    const [llmDumpEpoch, setLlmDumpEpoch] = useState(0);
    useEffect(() => {
        if (prevDumpSessionKeyRef.current === dumpSessionKey) return;
        const hadSession = prevDumpSessionKeyRef.current !== null;
        prevDumpSessionKeyRef.current = dumpSessionKey;
        if (!hadSession) return;
        clearLlmDump();
        setLlmDumpEpoch((n) => n + 1);
    }, [dumpSessionKey, clearLlmDump]);
    const { options: modelOptions, refresh: refreshModels } = useWorkspaceModels(
        client,
        activeCwd ? asWorkspaceId(activeCwd) : null,
        Boolean(ws),
    );
    // Picker only offers models from providers with a configured key —
    // useProviders supplies the configured flag, key changes trigger a refresh.
    const { providers } = useProviders(
        client,
        activeCwd ? asWorkspaceId(activeCwd) : null,
        Boolean(ws),
    );
    const configuredProviderIds = new Set(providers.filter((p) => p.configured).map((p) => p.id));
    const filteredOptions = modelOptions.filter((o) => configuredProviderIds.has(o.provider));
    const classifierOptions = providers
        .filter((p) => p.configured)
        .flatMap((p) =>
            (p.classifierModels ?? []).map((m) => ({
                provider: m.provider,
                id: m.id,
                name: m.name ?? m.id,
            })),
        );
    const decisionProviders = providers
        .filter((p) => (p.classifierModels?.length ?? 0) > 0)
        .sort((a, b) => Number(a.models.length > 0) - Number(b.models.length > 0));
    const refreshModelCatalog = () => {
        void invalidateCatalogQueries(queryClient, client, activeCwd);
        void contextInfo.refresh();
    };

    // Mount-time lifecycle: init, config, update check, FS scope, globalConfig subscription.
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

    // The channel list is shared with the channels pane — same query key, so
    // this costs no extra RPC and the status push keeps both in sync.
    const transportCwd = defaultCwdSettled ? getDefaultCwd() : undefined;
    const channelAvailability = useChannelAvailability(client, activeCwd || transportCwd);
    const botCluster = useBotCluster(client, activeCwd || transportCwd);
    const [botCreateOpen, setBotCreateOpen] = useState(false);
    const [botGroupDialog, setBotGroupDialog] = useState<{
        open: boolean;
        editing: BotGroupProfile | null;
    }>({ open: false, editing: null });
    const [editingBotId, setEditingBotId] = useState<string | null>(null);
    const { mode: conversationMode, selectMode: setConversationMode } = useConversationMode({
        activeCwd,
        startupMode: lifecycle.desktopConfig?.startupMode,
        startupReady: lifecycle.desktopConfig !== null,
        channelsSettled: channelAvailability.settled,
        canUseChannels: channelAvailability.canUseChannels,
    });
    useEffect(() => {
        if (conversationMode !== "bot" && rightPanel.panel === "botConfig") {
            rightPanel.close();
        }
    }, [conversationMode, rightPanel.panel, rightPanel.close]);

    // Fallback chain mirrors activeLevel:
    //   1. per-session override (already shown)
    //   2. the attached session's real model, as the sidecar reports it
    //   3. global default from settings (TacoGlobalConfigShape.defaultModel)
    //   4. first catalog option (last-resort)
    //   5. null (no options loaded yet, no default, no session)
    //
    // (2) comes first because the global default is not the session's model:
    // a session keeps the model it was created with, and the sidecar is the
    // only side that knows it. Without it the chip names a model the session
    // does not run on.
    const globalConfigState = lifecycle.globalConfigState;
    const defaultModel = defaultModelForNewSession(globalConfigState.global);
    const sessionModel = contextInfo.info?.modelId
        ? { provider: contextInfo.info.provider, id: contextInfo.info.modelId }
        : null;
    const activeModelWithFallback =
        activeModel ??
        sessionModel ??
        (defaultModel ? { provider: defaultModel.provider, id: defaultModel.id } : null) ??
        filteredOptions[0] ??
        null;

    const { clearCursors } = useSidecarStream(client, {
        onAction: dispatch,
        onSnapshotRequired: wsApi.restoreSessionSnapshot,
        getRecoveryTargets: () => getSessionRecoveryTargets(workspaces, activeCwd),
        // The sidecar's own stream: it arrives unprompted, so it goes to the
        // bell without a toast — a daemon retrying a dead channel would
        // otherwise toast every tick. Warns are degradations, kept apart by
        // level so the list can tell them from failures.
        onLogLine: (line) => pushNotification(line, { source: "sidecar" }),
        onWarningLine: (line) => pushNotification(line, { source: "sidecar", level: "warn" }),
        onLlmDumpLine: llmDump.push,
        onWorktreeHandoff: (params) => void wsApi.acceptWorktreeHandoff(params),
    });

    // Chat input + modal orchestration lives in its own hook (eight sibling
    // useStates that don't interact with each other; bundling keeps App.tsx
    // from re-accreting a useState every time someone adds a chip or modal).
    const chatInput = useChatInputState();
    const {
        setCopiedSessionId,
        setConfirmNewSession,
        setPendingNewSessionCwd,
        setPendingDeleteSession,
        setPendingRenameSession,
    } = chatInput;
    const textareaRef = useRef<HTMLTextAreaElement>(null);

    function autoResizeTextarea() {
        const el = textareaRef.current;
        if (!el) return;
        el.style.height = "auto";
        el.style.height = `${el.scrollHeight}px`;
    }

    // DebugTab restart: dispose → restart all workspaces so the new sidecar
    // process picks up the current debugMode from `~/.taco/desktop.json`
    // (Rust reads disk at spawn time — prewarm, reconnect, and this path
    // all funnel through `workspace_ensure`). Clear cursors first — a new
    // sidecar resets session seq to 1, so stale cursors would drop new
    // frames as dupes. Reload settings + global config + workspaces after:
    // dispose() clears ensuredCwds, and old attached session IDs are stale
    // in the new process.
    const restartSidecar = async (): Promise<void> => {
        const cwds = Object.keys(workspaces);
        await client.dispose();
        clearCursors();
        // The listener is the same one we set up at mount; awaiting it here
        // is a cheap re-check that it's still up (re-resolves immediately)
        // so the restarted sidecar's first lines aren't lost to a torn-down
        // listener that React is still reattaching.
        await sidecarLogListenerReady;
        await Promise.all(cwds.map((cwd) => client.start(asWorkspaceId(cwd))));
        try {
            await loadGlobalConfig(client);
        } catch (e) {
            console.error("[taco] loadGlobalConfig failed (restart)", e);
        }
        await reloadAllWorkspaces();
        llmDump.clear();
        // No success toast: every caller (Debug / Updates / MCP / Plugins /
        // Channels) already shows its own "restarting…" state inline, which
        // clears right here in front of the user.
    };

    // Secondary pane state + domain logic live in dedicated hooks. Each hook
    // gates its fetch on `mainView === "<view>"` so inactive panes stay idle.
    const [configModalWantsConversations, setConfigModalWantsConversations] = useState(false);
    // The memory pane owns its draft; the config modal guards its close path
    // with this report, and discards through the handle the pane hands back.
    const [memoryEdits, setMemoryEdits] = useState<MemoryEditState>({
        dirty: false,
        discard: () => {},
    });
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
    const [pendingWorkspaceRemoval, setPendingWorkspaceRemoval] = useState<{
        cwd: string;
        cleanup: boolean;
    } | null>(null);
    const [checkpointsPopoverOpen, setCheckpointsPopoverOpen] = useState(false);
    const [workQueuePopoverOpen, setWorkQueuePopoverOpen] = useState(false);
    const closeTopbarPopovers = useCallback(() => {
        setCheckpointsPopoverOpen(false);
        setWorkQueuePopoverOpen(false);
    }, []);
    const capabilityTargetCwd =
        conversationMode === "bot" && botCluster.activeGroupId ? undefined : activeCwd || undefined;
    const configModal = useConfigModalState({
        outerMode: conversationMode,
        outerTargetCwd: capabilityTargetCwd,
        workspaces,
        hiddenWorkspaceCwds,
        conversations,
        bots: botCluster.bots,
        onBeforeShortcutOpen: closeTopbarPopovers,
        blockShortcutClose: memoryEdits.dirty,
    });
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
    const selectConversationMode = useCallback(
        (mode: WorkspaceMode) => {
            sessionOpenRequestGuardRef.current.invalidate();
            if (mode !== "bot") botCluster.setActiveGroupId(null);
            setConversationMode(mode);
        },
        [botCluster.setActiveGroupId, setConversationMode],
    );
    const openBotDm = useCallback(
        (bot: BotProfile): void => {
            botCluster.setActiveGroupId(null);
            const botCwd = makeBotCwd(bot.id);
            const isCurrent = sessionOpenRequestGuardRef.current.begin();
            // Always consult `bots.onboard` when opening a bot DM: the sidecar
            // checks whether any DM chat history exists — attaching the existing
            // chat if so, or proactively sending the opening message if not.
            void openBotWorkspace(botCwd, undefined, isCurrent, {
                onboard: true,
                uiLocale: uiLanguage,
            });
        },
        [botCluster.setActiveGroupId, openBotWorkspace, uiLanguage],
    );
    const autoSelectedBotModeRef = useRef(false);
    useEffect(() => {
        if (conversationMode !== "bot") {
            autoSelectedBotModeRef.current = false;
            return;
        }
        if (botCluster.activeGroupId || activeCwd.startsWith(BOT_CWD_PREFIX)) return;
        if (autoSelectedBotModeRef.current) return;
        const primary = botCluster.bots[0];
        if (!primary) return;
        autoSelectedBotModeRef.current = true;
        openBotDm(primary);
    }, [activeCwd, botCluster.activeGroupId, botCluster.bots, conversationMode, openBotDm]);
    const openImConversationFromUi = useCallback(
        (cwd: string, sid: string): void => {
            const isCurrent = sessionOpenRequestGuardRef.current.begin();
            void openImConversation(cwd, sid, isCurrent);
        },
        [openImConversation],
    );
    /**
     * Shared route for sidebar chats, Works, approvals and channel conversations.
     * IM conversations already have
     * a full path; a filesystem session needs its workspace switched to first
     * (which loads its session list) before the attach is meaningful.
     */
    const openSessionTarget = useCallback(
        ({ workspace, sessionId }: SessionTarget): void => {
            setConversationMode(modeForCwd(workspace));
            botCluster.setActiveGroupId(null);
            if (workspace.startsWith(IM_CWD_PREFIX)) {
                openImConversationFromUi(workspace, sessionId);
            } else if (workspace.startsWith(BOT_CWD_PREFIX)) {
                const isCurrent = sessionOpenRequestGuardRef.current.begin();
                void openBotWorkspace(workspace, sessionId, isCurrent);
            } else {
                const isCurrent = sessionOpenRequestGuardRef.current.begin();
                void (async () => {
                    try {
                        await switchWorkspace(workspace);
                        if (!isCurrent()) return;
                        await attachSession(workspace, sessionId);
                    } catch (err) {
                        if (!isCurrent()) return;
                        pushNotification(`Cannot open session: ${(err as Error).message}`);
                    }
                })();
            }
            configModal.closeModal();
        },
        [
            attachSession,
            botCluster.setActiveGroupId,
            configModal.closeModal,
            openBotWorkspace,
            openImConversationFromUi,
            pushNotification,
            setConversationMode,
            switchWorkspace,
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
    /** Filesystem workspace or exact IM chat whose associations dialog is open. */
    const [associationsTarget, setAssociationsTarget] = useState<{
        workspace: string;
    } | null>(null);
    const openAssociatedConfiguration = useCallback(
        (target: { view: "skills" | "agents"; dir: string }) => {
            const targetWorkspace = associationsTarget?.workspace;
            configModal.openModal({
                section: target.view,
                mode: targetWorkspace ? modeForCwd(targetWorkspace) : undefined,
                targetCwd: targetWorkspace,
                focus: {
                    section: target.view,
                    scope: "associated",
                    dir: target.dir,
                },
            });
            setAssociationsTarget(null);
        },
        [associationsTarget?.workspace, configModal.openModal],
    );
    const checkpointsActive =
        conversationMode === "workspace" && (checkpointsPopoverOpen || Boolean(activeSid));
    const checkpoints = useCheckpointsPane(
        client,
        checkpointsActive,
        activeCwd,
        activeSid,
        pushNotification,
    );

    useEffect(() => {
        if (conversationMode === "workspace" && activeSid && !runInFlight) checkpoints.refresh();
    }, [conversationMode, activeSid, runInFlight, checkpoints.refresh]);

    // Chat auto-scroll lives in ChatPane: observer + scroll listener lifecycles
    // follow ChatPane mount/unmount. App never unmounts and <main> is swapped by
    // conditional render, so the logic can't live here.

    async function copySessionId(sessionId: string): Promise<void> {
        try {
            if (!(await writeToClipboard(sessionId))) {
                throw new Error("clipboard access was denied");
            }
            setCopiedSessionId(sessionId);
            window.setTimeout(() => {
                setCopiedSessionId((cur: string | null) => (cur === sessionId ? null : cur));
            }, 1200);
        } catch (err) {
            console.error("[taco] copy session id failed", err);
            pushNotification(`Copy failed: ${(err as Error).message}`);
        }
    }

    // A failed or superseded navigation must leave the original draft intact.
    async function startNewSession(
        cwd: string,
        discard?: ConversationTarget | null,
    ): Promise<void> {
        if (!(await openNewSession(cwd))) return;
        if (discard) drafts.release(discard);
        if (rightPanel.panel === "tasks" || rightPanel.panel === "subagents") rightPanel.close();
    }

    function requestNewSession(cwd: string): void {
        if (input.trim() !== "" || attachments.length > 0 || quotes.length > 0) {
            pendingNewDraft.current = wsApi.composerTarget;
            setPendingNewSessionCwd(cwd);
            setConfirmNewSession(true);
            return;
        }
        void startNewSession(cwd);
    }

    async function submitComposer(): Promise<void> {
        const snapshot = drafts.beginSubmission();
        if (
            !snapshot ||
            (!snapshot.input.trim() &&
                snapshot.attachments.length === 0 &&
                snapshot.quotes.length === 0)
        ) {
            if (snapshot) drafts.completeSubmission(snapshot, false);
            return;
        }
        setInput("");
        setAttachments([]);
        setQuotes([]);
        if (textareaRef.current) textareaRef.current.style.height = "auto";
        const outcome = await wsApi.submitPrompt(
            snapshot.target,
            snapshot.input,
            undefined,
            snapshot.attachments,
            runInFlight,
            snapshot.quotes,
        );
        drafts.completeSubmission(
            snapshot,
            outcome === "unknown" ? "unknown" : outcome === "accepted",
        );
    }

    const visibleWorkspaceCwds = useMemo(
        () =>
            Object.keys(wsApi.workspaces).filter(
                (cwd) =>
                    !cwd.startsWith(IM_CWD_PREFIX) &&
                    !cwd.startsWith(BOT_CWD_PREFIX) &&
                    !hiddenWorkspaceCwds.has(cwd),
            ),
        [hiddenWorkspaceCwds, wsApi.workspaces],
    );

    const topbarContext = useMemo(
        () =>
            resolveTopbarContext({
                conversationMode,
                activeCwd,
                owningWorkspaceCwd,
                workspaceCwds: visibleWorkspaceCwds,
                conversations,
                bots: botCluster.bots,
                groups: botCluster.groups,
                activeGroupId: botCluster.activeGroupId,
                t,
                openConfigModal: configModal.openModal,
                openBotGroupDialog: (group) => setBotGroupDialog({ open: true, editing: group }),
            }),
        [
            activeCwd,
            botCluster.activeGroupId,
            botCluster.bots,
            botCluster.groups,
            configModal.openModal,
            conversationMode,
            conversations,
            owningWorkspaceCwd,
            t,
            visibleWorkspaceCwds,
        ],
    );

    const activeGroup =
        conversationMode === "bot" && botCluster.activeGroupId
            ? botCluster.groups.find((group) => group.id === botCluster.activeGroupId)
            : undefined;

    const activeDrawerBot =
        !botCluster.activeGroupId && activeCwd?.startsWith(BOT_CWD_PREFIX)
            ? botCluster.bots.find((b) => makeBotCwd(b.id) === activeCwd)
            : undefined;

    const activeBotPeerSid = activeDrawerBot?.peerDmSessionId;
    const viewingPeerDm = Boolean(
        activeDrawerBot &&
            activeSid &&
            (activeSid === activeBotPeerSid || activeSid.startsWith("peer-")),
    );

    useEffect(() => {
        if (activeDrawerBot && viewingPeerDm) {
            botCluster.clearPeerDmUnread(activeDrawerBot.id);
        }
    }, [activeDrawerBot, viewingPeerDm, botCluster.clearPeerDmUnread]);

    // Unified activity view: a bot carries parallel sessions (peer tasks,
    // external IM, scheduled jobs). Listed per drawer open so the tab bar can
    // show only the activities that actually exist. The live state is part of
    // the query key: a new IM/scheduled session typically arrives together
    // with an idle→thinking transition, which refetches the list.
    const activeBotCwd = activeDrawerBot ? makeBotCwd(activeDrawerBot.id) : undefined;
    const activeBotLiveState = activeDrawerBot
        ? botCluster.botStatusById[activeDrawerBot.id]
        : undefined;
    const botActivityQuery = useQuery({
        queryKey: ["bot-activity-sessions", activeBotCwd, activeBotLiveState],
        enabled: activeBotCwd !== undefined,
        retry: false,
        staleTime: 5_000,
        queryFn: async ({ signal }) => {
            signal.throwIfAborted();
            const res = await client.sessionList({
                workspace: asWorkspaceId(activeBotCwd as string),
                limit: 100,
            });
            const ids = (res.sessions ?? []).map((entry) => entry.id);
            return {
                peer: ids.filter((id) => id.startsWith("peer-")),
                im: ids.filter((id) => id.startsWith("im-bridge-")),
                scheduled: ids.filter((id) => id.startsWith("sched")),
            };
        },
    });
    const botActivitySids = botActivityQuery.data ?? { peer: [], im: [], scheduled: [] };

    const botDmTabs = useMemo(() => {
        if (!activeDrawerBot) return [];
        const unread = Boolean(botCluster.peerDmUnreadByBotId[activeDrawerBot.id]);
        const tabs: { key: BotDmTabKey; count?: number; unread?: boolean }[] = [{ key: "direct" }];
        if (botActivitySids.peer.length > 0 || unread || activeBotPeerSid) {
            tabs.push({
                key: "peer",
                count: botActivitySids.peer.length,
                unread,
            });
        }
        if (botActivitySids.im.length > 0) {
            tabs.push({ key: "im", count: botActivitySids.im.length });
        }
        if (botActivitySids.scheduled.length > 0) {
            tabs.push({ key: "scheduled", count: botActivitySids.scheduled.length });
        }
        return tabs;
    }, [activeDrawerBot, activeBotPeerSid, botActivitySids, botCluster.peerDmUnreadByBotId]);

    const activeBotDmTab: BotDmTabKey = activeSid?.startsWith("peer-")
        ? "peer"
        : activeSid?.startsWith("im-bridge-")
          ? "im"
          : activeSid?.startsWith("sched")
            ? "scheduled"
            : "direct";

    const sidebarToggleLabel = sidebarCollapsed
        ? t("session.sidebarShow")
        : t("session.sidebarHide");

    return (
        <div className="app-shell">
            {/* Custom window controls — only used when the OS draws none. On
               macOS we use the native overlay title bar (rounded corners +
               native traffic lights), so the custom component must not
               render there; on Windows/Linux the window is frameless
               (decorations:false) and this provides min/max/close. */}
            {document.documentElement.dataset.platform !== "macos" && <WindowControls />}
            <div className="app-main">
                <header className="topbar" data-tauri-drag-region>
                    <div className="topbar-left">
                        <IconButton
                            size="xl"
                            className="topbar-utility-btn"
                            onClick={toggleSidebar}
                            aria-label={sidebarToggleLabel}
                            title={sidebarToggleLabel}
                        >
                            {sidebarCollapsed ? (
                                <PanelLeftOpen {...BAR_ICON} />
                            ) : (
                                <PanelLeftClose {...BAR_ICON} />
                            )}
                        </IconButton>
                        {sidebarCollapsed && (
                            <IconButton
                                size="xl"
                                className="topbar-utility-btn topbar-settings-shortcut"
                                onClick={() =>
                                    configModal.openModal({
                                        section:
                                            lifecycle.updateStatus.available !== null
                                                ? "debug"
                                                : "appearance",
                                    })
                                }
                                aria-label={
                                    lifecycle.updateStatus.available !== null
                                        ? `${t("shell.configDockAllSettings")} (${t("activity.badgeUpdateAvailable")})`
                                        : t("shell.configDockAllSettings")
                                }
                                title={t("shell.configDockAllSettings")}
                            >
                                <span className="topbar-utility-icon">
                                    <Settings {...BAR_ICON} />
                                    {lifecycle.updateStatus.available !== null && (
                                        <span className="topbar-utility-dot" aria-hidden="true" />
                                    )}
                                </span>
                            </IconButton>
                        )}
                        <WorkspaceModeTabs
                            mode={conversationMode}
                            onModeChange={selectConversationMode}
                            imDisabled={
                                channelAvailability.settled && !channelAvailability.canUseChannels
                            }
                            imDisabledReason={t("workspaceMode.imDisabled")}
                        />
                        {import.meta.env.DEV && <span className="topbar-dev-badge">Dev</span>}
                    </div>
                    <div className="topbar-drag-spacer" data-tauri-drag-region />
                    <div className="topbar-center">
                        <TopbarContextPill
                            mode={conversationMode}
                            targetLabel={topbarContext.targetLabel}
                            meta={topbarContext.meta}
                            actionLabel={topbarContext.actionLabel}
                            actionDisabled={topbarContext.actionDisabled}
                            onOpenConfig={topbarContext.onOpenConfig}
                        />
                    </div>
                    <div className="topbar-drag-spacer" data-tauri-drag-region />
                    <div className="topbar-right">
                        {activeCwd && activeSid && (
                            <PlanModeIndicator
                                cwd={asWorkspaceId(activeCwd)}
                                sid={activeSid}
                                workspaces={workspaces}
                                onExitPlan={() => {
                                    void client
                                        .sessionExitPlan({
                                            workspace: asWorkspaceId(activeCwd),
                                            sessionId: asSessionId(activeSid),
                                        })
                                        .catch(() => undefined);
                                }}
                            />
                        )}
                        <TopbarQuickActions
                            notifications={notifications}
                            checkpoints={
                                conversationMode === "workspace" ? (
                                    <CheckpointsPopover
                                        open={checkpointsPopoverOpen}
                                        onOpenChange={setCheckpointsPopoverOpen}
                                        checkpoints={checkpoints}
                                        hasActiveSession={Boolean(activeSid)}
                                        activeSessionId={activeSid}
                                        sessions={ws?.sessions ?? []}
                                        onOpenSession={(sessionId) => {
                                            if (activeCwd) openWorkSession(activeCwd, sessionId);
                                        }}
                                    />
                                ) : undefined
                            }
                            workQueue={
                                <WorkQueuePopover
                                    open={workQueuePopoverOpen}
                                    onOpenChange={setWorkQueuePopoverOpen}
                                    client={client}
                                    workspaces={workspaces}
                                    hiddenWorkspaceCwds={hiddenWorkspaceCwds}
                                    overview={workOverview}
                                    onResolvePermission={resolveCommandPermissionIn}
                                    onOpenSession={openSessionTarget}
                                />
                            }
                            onDismissNotification={dismissNotification}
                            onClearNotifications={clearNotifications}
                            onNewNotification={toastNewNotification}
                            onOpenApproval={(target) => {
                                openSessionTarget({
                                    workspace: target.cwd,
                                    sessionId: target.sessionId,
                                });
                            }}
                        />
                    </div>
                </header>
                <div
                    className="layout"
                    data-sidebar-collapsed={String(sidebarCollapsed)}
                    data-right-open={String(rightPanel.panel !== "none")}
                    style={{ "--right-panel-width": `${rightPanel.width}px` } as CSSProperties}
                >
                    <div className="sidebar-shell">
                        <AppSidebar
                            conversationMode={conversationMode}
                            activeCwd={activeCwd}
                            botCluster={botCluster}
                            configModal={configModal}
                            wsApi={wsApi}
                            conversationsPane={conversationsPane}
                            sessionSearches={sessionSearches}
                            channelAvailability={channelAvailability}
                            conversationActivity={conversationActivity}
                            expandedWorkspaces={expandedWorkspaces}
                            onExpandedWorkspacesChange={updateExpandedWorkspaces}
                            hiddenWorkspaceCwds={hiddenWorkspaceCwds}
                            capabilityCounts={capabilityCounts}
                            hasUpdateBadge={lifecycle.updateStatus.available !== null}
                            openBotDm={openBotDm}
                            openSessionTarget={openSessionTarget}
                            requestNewSession={requestNewSession}
                            onNewBot={() => setBotCreateOpen(true)}
                            onNewGroup={() => setBotGroupDialog({ open: true, editing: null })}
                            onEditBot={(botId) => setEditingBotId(botId)}
                            onEditGroup={(group) =>
                                setBotGroupDialog({ open: true, editing: group })
                            }
                            onRemoveWorkspace={setPendingWorkspaceRemoval}
                            onDeleteSession={({ cwd, sessionId }) =>
                                setPendingDeleteSession({ cwd, sessionId })
                            }
                            onRenameSession={setPendingRenameSession}
                            onManageAssociations={setAssociationsTarget}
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
                                onEditGroup={(group) =>
                                    setBotGroupDialog({ open: true, editing: group })
                                }
                                openBotDm={openBotDm}
                            />
                        ) : (
                            <AppChatStage
                                client={client}
                                wsApi={wsApi}
                                rightPanel={rightPanel}
                                drafts={drafts}
                                chatInput={chatInput}
                                t={t}
                                activeCwd={activeCwd}
                                activeSid={activeSid}
                                owningWorkspaceCwd={owningWorkspaceCwd}
                                hiddenWorkspaceCwds={hiddenWorkspaceCwds}
                                conversations={conversations}
                                busy={busy}
                                runInFlight={runInFlight}
                                supportsInterruptAndSend={supportsInterruptAndSend}
                                subagentEntries={subagentEntries}
                                selectedSubSessionId={selectedSubSessionId}
                                setSelectedSubSessionId={setSelectedSubSessionId}
                                liveMessagesFor={liveMessagesFor}
                                historyMessagesFor={historyMessagesFor}
                                loadSubagentHistory={stableLoadSubagentHistory}
                                openInPanel={openInPanel}
                                checkpoints={checkpoints}
                                contextInfo={contextInfo}
                                globalConfigState={globalConfigState}
                                onCompact={compactSession}
                                activeModel={activeModelWithFallback}
                                modelOptions={filteredOptions}
                                onRefreshModels={refreshModels}
                                textareaRef={textareaRef}
                                onInputChange={(v) => {
                                    setInput(v);
                                    autoResizeTextarea();
                                }}
                                onSend={submitComposer}
                                onCopySessionId={(sid) => void copySessionId(sid)}
                                onNewSession={requestNewSession}
                                worktreeTriggerRef={worktreeTriggerRef}
                                onManageWorktrees={() => setWorktreesOpen(true)}
                                llmDump={llmDump}
                                llmDumpEpoch={llmDumpEpoch}
                                onCommandPermission={resolveCommandPermission}
                                topSubBar={
                                    activeDrawerBot && botDmTabs.length > 1 ? (
                                        <BotDmSessionTabs
                                            tabs={botDmTabs}
                                            activeTab={activeBotDmTab}
                                            onSelectTab={(tab) => {
                                                if (tab === "direct") {
                                                    openBotDm(activeDrawerBot);
                                                    return;
                                                }
                                                if (tab === "peer") {
                                                    botCluster.clearPeerDmUnread(
                                                        activeDrawerBot.id,
                                                    );
                                                }
                                                const sids =
                                                    tab === "peer"
                                                        ? botActivitySids.peer
                                                        : tab === "im"
                                                          ? botActivitySids.im
                                                          : botActivitySids.scheduled;
                                                // sessionList is sorted newest-first.
                                                const sid = sids[0];
                                                if (sid) {
                                                    const isCurrent =
                                                        sessionOpenRequestGuardRef.current.begin();
                                                    void openBotWorkspace(
                                                        makeBotCwd(activeDrawerBot.id),
                                                        asSessionId(sid),
                                                        isCurrent,
                                                    );
                                                }
                                            }}
                                        />
                                    ) : undefined
                                }
                            />
                        )}
                        {/* Inline right-side panel (same layer as TaskPanel). Renders nothing while closed. */}
                        <FilesDrawer
                            client={activeCwd?.startsWith(IM_CWD_PREFIX) ? undefined : client}
                            open={rightPanel.panel === "files"}
                            activeCwd={activeCwd}
                            onClose={rightPanel.close}
                            resizeHandleProps={rightPanel.resizeHandleProps}
                            resizeLabel={t("rightPanel.resizeHandle")}
                        />
                        <BotConfigDrawer
                            open={conversationMode === "bot" && rightPanel.panel === "botConfig"}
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
                                    ? botCluster.memberStatusByGroup[botCluster.activeGroupId]
                                    : undefined
                            }
                            botStatusById={botCluster.botStatusById}
                            onClose={rightPanel.close}
                            resizeHandleProps={rightPanel.resizeHandleProps}
                            resizeLabel={t("rightPanel.resizeHandle")}
                            onEditBot={(botId) => setEditingBotId(botId)}
                            onEditGroup={(group) =>
                                setBotGroupDialog({ open: true, editing: group })
                            }
                            onOpenBot={(botId) => {
                                const target = botCluster.bots.find((b) => b.id === botId);
                                if (target) openBotDm(target);
                            }}
                            onAbortGroup={
                                botCluster.activeGroupId
                                    ? () => {
                                          const groupId = botCluster.activeGroupId;
                                          if (groupId) void botCluster.abortGroup(groupId);
                                      }
                                    : undefined
                            }
                            onManageAssociations={(cwd) =>
                                setAssociationsTarget({ workspace: cwd })
                            }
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
                    </div>
                </div>
            </div>
            <AppConfigModal
                client={client}
                configModal={configModal}
                outerMode={conversationMode}
                outerTargetLabel={topbarContext.targetLabel}
                hasUpdateBadge={lifecycle.updateStatus.available !== null}
                hasUnsavedChanges={memoryEdits.dirty}
                onDiscardUnsaved={memoryEdits.discard}
                onManageAssociations={(cwd) => setAssociationsTarget({ workspace: cwd })}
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
                onDirtyChange={setMemoryEdits}
            />
            <AppDialogs
                client={client}
                wsApi={wsApi}
                botCluster={botCluster}
                configModal={configModal}
                lifecycle={lifecycle}
                rightPanel={rightPanel}
                sessionSearches={sessionSearches}
                drafts={drafts}
                conversationsPane={conversationsPane}
                conversationActivity={conversationActivity}
                chatInput={chatInput}
                t={t}
                pushNotification={pushNotification}
                activeCwd={activeCwd}
                owningWorkspaceCwd={owningWorkspaceCwd}
                hiddenWorkspaceCwds={hiddenWorkspaceCwds}
                workspaces={workspaces}
                modelOptions={filteredOptions}
                defaultCwdSettled={defaultCwdSettled}
                worktreesOpen={worktreesOpen}
                setWorktreesOpen={setWorktreesOpen}
                worktreeTriggerRef={worktreeTriggerRef}
                requestNewSession={requestNewSession}
                startNewSession={startNewSession}
                pendingNewDraft={pendingNewDraft}
                botCreateOpen={botCreateOpen}
                setBotCreateOpen={setBotCreateOpen}
                botGroupDialog={botGroupDialog}
                setBotGroupDialog={setBotGroupDialog}
                editingBotId={editingBotId}
                setEditingBotId={setEditingBotId}
                openBotDm={openBotDm}
                loadAvailableChannels={loadAvailableChannels}
                associationsTarget={associationsTarget}
                setAssociationsTarget={setAssociationsTarget}
                openAssociatedConfiguration={openAssociatedConfiguration}
                pendingWorkspaceRemoval={pendingWorkspaceRemoval}
                setPendingWorkspaceRemoval={setPendingWorkspaceRemoval}
                setExpandedWorkspaces={setExpandedWorkspaces}
                sessionOpenRequestGuardRef={sessionOpenRequestGuardRef}
            />
        </div>
    );
}
