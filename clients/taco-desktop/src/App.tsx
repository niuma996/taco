/**
 * App shell — assembles workspace/session state (useWorkspaces), sidecar push
 * routing (useSidecarStream), configuration page controllers, ChatPane UI
 * state (useChatInputState), and the cross-pane restartSidecar shared by
 * Settings + Plugins. Layout + top-level view switching only; page domain
 * logic lives in the controllers and hooks.
 */

import type {
    CommandPermissionScope,
    SessionTarget,
    WorkspaceCleanupResult,
} from "@taco-ai/protocol";
import {
    asSessionId,
    asWorkspaceId,
    ErrorCodes,
    IM_CWD_PREFIX,
    makeImCwd,
    RPC,
} from "@taco-ai/protocol";
import { useQueryClient } from "@tanstack/react-query";
import {
    type CSSProperties,
    useCallback,
    useEffect,
    useMemo,
    useRef,
    useState,
    useSyncExternalStore,
} from "react";
import { ActivityRail } from "./components/ActivityRail";
import { ChatWorkspaceContext } from "./components/ChatWorkspaceContext";
import { ConfirmModal } from "./components/ConfirmModal";
import { ConfigurationAgentsController } from "./components/configuration/ConfigurationAgentsController";
import { ConfigurationChannelsController } from "./components/configuration/ConfigurationChannelsController";
import { ConfigurationMemoryController } from "./components/configuration/ConfigurationMemoryController";
import { ConfigurationPluginsController } from "./components/configuration/ConfigurationPluginsController";
import { ConfigurationSettingsController } from "./components/configuration/ConfigurationSettingsController";
import { ConfigurationSkillsController } from "./components/configuration/ConfigurationSkillsController";
import { ConfigurationToolsController } from "./components/configuration/ConfigurationToolsController";
import { FilesDrawer } from "./components/FilesDrawer";
import { LlmDumpDock } from "./components/LlmDumpPanel";
import { OnboardingModal } from "./components/onboarding/OnboardingModal.js";
import { PendingApprovalsPanel } from "./components/PendingApprovalsPanel";
import { PlanModeIndicator } from "./components/panels/PlanModeIndicator";
import { SubagentPanel } from "./components/panels/SubagentPanel";
import { TaskPanel } from "./components/panels/TaskPanel";
import { RenameModal } from "./components/RenameModal";
import { McpSection } from "./components/settings/McpSection.tsx";
import { SchedulesTab } from "./components/settings/SchedulesTab.tsx";
import { TopbarQuickActions } from "./components/TopbarQuickActions";
import { UpdateDialog } from "./components/UpdateDialog";
import { WindowControls } from "./components/WindowControls";
import { WorkspaceAssociationsDialog } from "./components/WorkspaceAssociationsDialog";
import { WorkspaceModeTabs } from "./components/WorkspaceModeTabs";
import { WorkspaceRemovalDialog } from "./components/WorkspaceRemovalDialog";
import { WorkspaceWorktreePicker } from "./components/WorkspaceWorktreePicker";
import { WorktreesDialog } from "./components/WorktreesDialog";
import { useChatInputState } from "./hooks/primitives/useChatInputState";
import { useStableCallback } from "./hooks/primitives/useStableCallback";
import { useTheme } from "./hooks/primitives/useTheme";
import { useToast } from "./hooks/primitives/useToast";
import { useAppLifecycle } from "./hooks/useAppLifecycle";
import { AskUserProvider } from "./hooks/useAskUser";
import { useChannelAvailability } from "./hooks/useChannelAvailability";
import { useCheckpointsPane } from "./hooks/useCheckpointsPane";
import { useConversationActivity } from "./hooks/useConversationActivity";
import { useConversationDrafts } from "./hooks/useConversationDrafts";
import { useConversationMode } from "./hooks/useConversationMode";
import { useConversationsPane } from "./hooks/useConversationsPane";
import { FilePreviewOpenerProvider } from "./hooks/useFilePreviewOpener";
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
import { SubagentProvider } from "./hooks/useSubagent";
import { useWorkOverview } from "./hooks/useWorkOverview";
import { useWorkspaceModels } from "./hooks/useWorkspaceModels";
import { useWorkspaces } from "./hooks/useWorkspaces";
import { useOwningWorkspaceCwd } from "./hooks/useWorktrees";
import { useT } from "./i18n/useI18n";
import type { UiMessage } from "./lib/chat/chatUtils";
import { getConversationActivity } from "./lib/chat/conversationActivity";
import type { ConversationTarget } from "./lib/chat/conversationDrafts";
import { getSessionState, type SessionState } from "./lib/chat/sessionState";
import { deriveSubagents, subagentDotState } from "./lib/chat/subagentList";
import {
    readPersistedSidebarCollapsed,
    writePersistedSidebarCollapsed,
} from "./lib/clientSettings";
import { TacoClient } from "./lib/clients/tacoClient.ts";
import { writeToClipboard } from "./lib/clipboard";
import type { ConfigurationScope } from "./lib/configurationScope";
import type { WorkspaceMode } from "./lib/conversationMode";
import { isOnboardingRequired, type OnboardingStatus } from "./lib/desktopConfig.js";
import { defaultModelForNewSession, loadGlobalConfig } from "./lib/globalConfig";
import { createLatestRequestGuard } from "./lib/latestRequest";
import { type AppNotification, toastsOnArrival } from "./lib/notifications";
import { invalidateCatalogQueries } from "./lib/queries/queryClient";
import { getDefaultCwd, persistExpandedWorkspaces } from "./lib/workspaceStorage.js";
import { ChatPane } from "./views/ChatPane";
import { CheckpointsPane } from "./views/CheckpointsPane";
import { ConversationSidebar } from "./views/ConversationSidebar";
import { WorkPane } from "./views/WorkPane";

const EMPTY_MESSAGES: UiMessage[] = [];
const EMPTY_BACKGROUND_SUBAGENTS: SessionState["backgroundSubagents"] = {};
const EMPTY_BACKGROUND_RUN_IDS: SessionState["backgroundRunIds"] = {};

type MainView =
    | "chat"
    | "tools"
    | "skills"
    | "agents"
    | "plugins"
    | "channels"
    | "work"
    | "memory"
    | "checkpoints"
    | "schedules"
    | "mcp"
    | "settings";

/** Views that read the workspace / channel-chat mode: the chat itself and the
 *  four panes whose directory picker lists the current chat's targets. Every
 *  other panel has no use for the switch, so it goes inert while one of them
 *  fills the main area. */
const MODE_SCOPED_VIEWS: ReadonlySet<MainView> = new Set([
    "chat",
    "agents",
    "skills",
    "tools",
    "memory",
]);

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
    // Which view fills the main column. Declared above useRightPanel: the
    // right panel belongs to the chat view, so it needs to know where it is.
    const [mainView, setMainView] = useState<MainView>("chat");
    const rightPanel = useRightPanel(sidebarCollapsed, mainView);
    // Selected child session for SubagentPanel; pushed in via the SubagentProvider's
    // openInPanel callback when an agent card is opened. SubagentPanel below reads it.
    const [selectedSubSessionId, setSelectedSubSessionId] = useState<string | null>(null);
    useTheme();
    const { t } = useT();
    const { show: showToast } = useToast();
    const {
        workspaces,
        activeCwd,
        activeWs: ws,
        activeModel,
        activeLevel,
        notifications,
        defaultCwdSettled,
        dispatch,
        dispatchWs,
        pushNotification,
        dismissNotification,
        clearNotifications,
        initFromStorage,
        reloadAllWorkspaces,
        loadMoreSessions,
        ensureWorkspaceSessions,
        switchWorkspace,
        browseAndOpen,
        attachSession,
        deleteSession,
        renameSession,
        openNewSession,
        openImConversation,
        cancelQueued,
        abortPrompt,
        setSessionModel,
        setSessionLevel,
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
    const resolveCommandPermissionIn = useCallback(
        async (
            cwd: string,
            requestId: string,
            approved: boolean,
            scope: CommandPermissionScope,
        ) => {
            await client.commandPermissionResolve({
                workspace: asWorkspaceId(cwd),
                requestId,
                approved,
                scope,
            });
        },
        [client],
    );
    const resolveCommandPermission = useCallback(
        async (requestId: string, approved: boolean, scope: CommandPermissionScope) => {
            if (!activeCwd) return;
            await resolveCommandPermissionIn(activeCwd, requestId, approved, scope);
        },
        [activeCwd, resolveCommandPermissionIn],
    );
    // runInFlight = the active session has a turn in flight (run_start without
    // its run_end). busy additionally covers agent-tool cards streaming from
    // background sessions, but only runInFlight enables in-run steering.
    const runInFlight = Boolean(activeSid ? ws?.pendingBySessionId[activeSid] : false);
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

    // Subagent list for the session-bar awareness dot. Derived here as well as
    // inside SubagentPanel because the dot must render while the panel is shut.
    const subagentEntries = useMemo(
        () => deriveSubagents(messages, backgroundSubagents, backgroundRunIds),
        [messages, backgroundSubagents, backgroundRunIds],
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
            (activeSid && ws?.taskSnapshotsBySessionId[activeSid]?.active?.id) || null,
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
            mainView === "chat" && activeSid && ws?.loadingSessionId !== activeSid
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
    const { mode: conversationMode, selectMode: setConversationMode } = useConversationMode({
        activeCwd,
        startupMode: lifecycle.desktopConfig?.startupMode,
        startupReady: lifecycle.desktopConfig !== null,
        channelsSettled: channelAvailability.settled,
        canUseChannels: channelAvailability.canUseChannels,
    });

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
    const {
        copiedSessionId,
        setCopiedSessionId,
        confirmNewSession,
        setConfirmNewSession,
        pendingNewSessionCwd,
        setPendingNewSessionCwd,
        pendingDeleteSession,
        setPendingDeleteSession,
        pendingRenameSession,
        setPendingRenameSession,
    } = useChatInputState();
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
    const {
        conversations,
        loading: conversationsLoading,
        error: conversationsError,
        unreadCount: conversationsUnread,
        markConversationsSeen,
        refreshConversations,
        hideConversation,
        restoredUnread,
        markConversationRead,
    } = useConversationsPane(
        client,
        conversationMode === "im" || mainView === "channels",
        activeCwd,
        transportCwd,
    );
    useEffect(() => {
        if (mainView !== "chat" || !activeSid || ws?.loadingSessionId === activeSid) return;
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
    }, [
        mainView,
        activeCwd,
        activeSid,
        ws?.loadingSessionId,
        restoredUnread,
        markConversationRead,
    ]);
    const [pendingWorkspaceRemoval, setPendingWorkspaceRemoval] = useState<{
        cwd: string;
        cleanup: boolean;
    } | null>(null);
    const configurationPageProps = useMemo(
        () => ({
            client,
            mode: conversationMode,
            activeCwd,
            workspaces,
            conversations,
            conversationsLoading,
            conversationsError,
            onRetryTargets: () => void refreshConversations(),
        }),
        [
            client,
            conversationMode,
            activeCwd,
            workspaces,
            conversations,
            conversationsLoading,
            conversationsError,
            refreshConversations,
        ],
    );
    const workOverview = useWorkOverview(client, mainView === "work", activeCwd);
    const sessionOpenRequestGuardRef = useRef(createLatestRequestGuard());
    const selectConversationMode = useCallback(
        (mode: WorkspaceMode) => {
            sessionOpenRequestGuardRef.current.invalidate();
            setConversationMode(mode);
        },
        [setConversationMode],
    );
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
            setConversationMode(workspace.startsWith(IM_CWD_PREFIX) ? "im" : "workspace");
            if (workspace.startsWith(IM_CWD_PREFIX)) {
                openImConversationFromUi(workspace, sessionId);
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
            setMainView("chat");
        },
        [
            attachSession,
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
    /** Filesystem workspace or exact IM chat whose associations dialog is open. */
    const [associationsTarget, setAssociationsTarget] = useState<{
        workspace: string;
    } | null>(null);
    /**
     * The configuration pane the associations dialog wants opened, and the
     * layer it should show.
     *
     * The request is consumed by the pane once; a later manual pick wins.
     */
    const [configurationFocus, setConfigurationFocus] = useState<{
        view: "skills" | "agents";
        scope: ConfigurationScope;
        /** The associated root selected from the dialog, when scope is associated. */
        dir?: string;
        /** Monotonic token: the same request re-issued must still apply. */
        seq: number;
    } | null>(null);
    const configurationFocusSeq = useRef(0);
    const openAssociatedConfiguration = useCallback(
        (target: { view: "skills" | "agents"; dir: string }) => {
            setConfigurationFocus({
                view: target.view,
                scope: "associated",
                dir: target.dir,
                seq: ++configurationFocusSeq.current,
            });
            setMainView(target.view);
            setAssociationsTarget(null);
        },
        [],
    );
    useEffect(() => {
        if (configurationFocus && mainView !== configurationFocus.view) {
            setConfigurationFocus(null);
        }
    }, [mainView, configurationFocus]);
    const checkpoints = useCheckpointsPane(
        client,
        mainView === "checkpoints" || Boolean(activeSid),
        activeCwd,
        activeSid,
        pushNotification,
    );

    useEffect(() => {
        if (activeSid && !runInFlight) checkpoints.refresh();
    }, [activeSid, runInFlight, checkpoints.refresh]);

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
        setMainView("chat");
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

    return (
        <div className="app-shell">
            {/* Custom window controls — only used when the OS draws none. On
               macOS we use the native overlay title bar (rounded corners +
               native traffic lights), so the custom component must not
               render there; on Windows/Linux the window is frameless
               (decorations:false) and this provides min/max/close. */}
            {document.documentElement.dataset.platform !== "macos" && <WindowControls />}
            <ActivityRail
                activeView={mainView}
                onSelect={setMainView}
                hasUpdateBadge={lifecycle.updateStatus.available !== null}
            />
            <div className="app-main">
                <header className="topbar" data-tauri-drag-region>
                    <div className="topbar-picker-group">
                        <WorkspaceModeTabs
                            mode={conversationMode}
                            onModeChange={selectConversationMode}
                            imDisabled={
                                channelAvailability.settled && !channelAvailability.canUseChannels
                            }
                            imDisabledReason={t("workspaceMode.imDisabled")}
                            disabled={!MODE_SCOPED_VIEWS.has(mainView)}
                        />
                    </div>
                    {import.meta.env.DEV && <span className="topbar-dev-badge">Dev</span>}
                    {/* ContextIndicator moved to ChatPane input-controls */}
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
                    <div className="drag-spacer" data-tauri-drag-region />
                    <TopbarQuickActions
                        notifications={notifications}
                        pendingApprovals={
                            <PendingApprovalsPanel
                                workspaces={workspaces}
                                onResolve={resolveCommandPermissionIn}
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
                </header>
                <div
                    className="layout"
                    data-sidebar-collapsed={String(sidebarCollapsed)}
                    data-right-open={String(rightPanel.panel !== "none")}
                    style={{ "--right-panel-width": `${rightPanel.width}px` } as CSSProperties}
                >
                    {mainView === "tools" && (
                        <ConfigurationToolsController {...configurationPageProps} />
                    )}
                    {mainView === "agents" && (
                        <ConfigurationAgentsController
                            {...configurationPageProps}
                            requestedScope={
                                configurationFocus?.view === "agents"
                                    ? configurationFocus.scope
                                    : undefined
                            }
                            requestedScopeKey={
                                configurationFocus?.view === "agents"
                                    ? configurationFocus.seq
                                    : undefined
                            }
                            requestedDir={
                                configurationFocus?.view === "agents"
                                    ? configurationFocus.dir
                                    : undefined
                            }
                        />
                    )}
                    {mainView === "skills" && (
                        <ConfigurationSkillsController
                            {...configurationPageProps}
                            requestedScope={
                                configurationFocus?.view === "skills"
                                    ? configurationFocus.scope
                                    : undefined
                            }
                            requestedScopeKey={
                                configurationFocus?.view === "skills"
                                    ? configurationFocus.seq
                                    : undefined
                            }
                            requestedDir={
                                configurationFocus?.view === "skills"
                                    ? configurationFocus.dir
                                    : undefined
                            }
                        />
                    )}
                    {mainView === "memory" && (
                        <ConfigurationMemoryController
                            {...configurationPageProps}
                            notify={pushNotification}
                        />
                    )}
                    {mainView === "plugins" && (
                        <ConfigurationPluginsController
                            hasRunningTasks={Object.values(workspaces).some((workspace) =>
                                Object.values(workspace.pendingBySessionId).some(Boolean),
                            )}
                            client={client}
                            activeCwd={activeCwd}
                            restartSidecar={restartSidecar}
                        />
                    )}
                    {mainView === "channels" && (
                        <ConfigurationChannelsController
                            client={client}
                            activeCwd={activeCwd}
                            restartSidecar={restartSidecar}
                            conversations={conversations}
                            conversationsLoading={conversationsLoading}
                            conversationsError={conversationsError}
                            conversationsUnread={conversationsUnread}
                            markConversationsSeen={markConversationsSeen}
                            onOpenConversation={(cwd, sessionId) =>
                                openSessionTarget({ workspace: cwd, sessionId })
                            }
                        />
                    )}
                    {mainView === "settings" && (
                        <ConfigurationSettingsController
                            activeCwd={activeCwd}
                            client={client}
                            restartSidecar={restartSidecar}
                            modelOptions={filteredOptions}
                            onRefreshModels={refreshModelCatalog}
                            updateAvailable={lifecycle.updateStatus.available}
                            updateChecking={lifecycle.updateStatus.checking}
                            updateError={lifecycle.updateStatus.error}
                            onCheckUpdate={lifecycle.runUpdateCheck}
                        />
                    )}
                    <WorktreesDialog
                        client={client}
                        cwd={owningWorkspaceCwd}
                        activeCwd={activeCwd}
                        open={worktreesOpen}
                        restoreFocusTo={() => worktreeTriggerRef.current}
                        onClose={() => setWorktreesOpen(false)}
                        onOpenWorkspace={(path) => {
                            setWorktreesOpen(false);
                            requestNewSession(path);
                        }}
                    />
                    {mainView === "chat" ? (
                        <>
                            {/* Always mounted — collapse is a CSS width
                                transition driven by data-sidebar-collapsed on
                                .layout, so the list wipes in/out instead of
                                popping and keeps its scroll position. */}
                            <ConversationSidebar
                                mode={conversationMode}
                                channelsConnected={
                                    channelAvailability.settled
                                        ? channelAvailability.hasConnected
                                        : undefined
                                }
                                workspaces={workspaces}
                                unread={{ ...conversationActivity.unread, ...restoredUnread }}
                                expandedWorkspaces={expandedWorkspaces}
                                onExpandedWorkspacesChange={updateExpandedWorkspaces}
                                activeCwd={activeCwd}
                                hiddenWorkspaceCwds={hiddenWorkspaceCwds}
                                conversations={conversations}
                                conversationsLoading={conversationsLoading}
                                conversationsError={conversationsError}
                                searches={sessionSearches}
                                onOpenSession={openSessionTarget}
                                onLoadWorkspace={ensureWorkspaceSessions}
                                onLoadMore={(cwd) => loadMoreSessions(cwd)}
                                onRemoveWorkspace={setPendingWorkspaceRemoval}
                                onDelete={({ cwd, sessionId }) =>
                                    setPendingDeleteSession({ cwd, sessionId })
                                }
                                onRename={({ cwd, sessionId, currentName }) => {
                                    const workspace = workspaces[cwd];
                                    const current =
                                        workspace?.sessions.find((s) => s.id === sessionId) ??
                                        sessionSearches
                                            .forWorkspace(cwd)
                                            .sessions.find((s) => s.id === sessionId);
                                    setPendingRenameSession({
                                        cwd,
                                        sessionId,
                                        currentName: currentName ?? current?.name ?? "",
                                    });
                                }}
                                onNewSession={requestNewSession}
                                onOpenFolder={() => void browseAndOpen()}
                                onManageAssociations={setAssociationsTarget}
                                onRetryConversations={() => void refreshConversations()}
                                onManageChannels={() => setMainView("channels")}
                            />
                            {/* Owns the one file-preview popup the chat's `read`
                                cards open; the file tree has its own inside
                                FilesDrawer. */}
                            <FilePreviewOpenerProvider
                                cwd={activeCwd}
                                sid={activeSid ?? undefined}
                                artifactClient={client}
                                onOpenFilesDrawer={
                                    activeCwd.startsWith(IM_CWD_PREFIX)
                                        ? undefined
                                        : () => rightPanel.show("files")
                                }
                            >
                                <SubagentProvider
                                    cwd={activeCwd}
                                    entries={subagentEntries}
                                    loadSubagentHistory={stableLoadSubagentHistory}
                                    liveMessagesFor={liveMessagesFor}
                                    historyMessagesFor={historyMessagesFor}
                                    openInPanel={openInPanel}
                                >
                                    <AskUserProvider
                                        cwd={activeCwd}
                                        sid={activeSid}
                                        dispatchAskUser={dispatch}
                                        setAskUserAnswers={wsApi.setAskUserAnswers}
                                    >
                                        <ChatPane
                                            client={client}
                                            worktreePicker={
                                                activeCwd &&
                                                !activeCwd.startsWith(IM_CWD_PREFIX) ? (
                                                    <WorkspaceWorktreePicker
                                                        client={client}
                                                        cwd={activeCwd}
                                                        onSelect={requestNewSession}
                                                        onManage={() => setWorktreesOpen(true)}
                                                        triggerRef={worktreeTriggerRef}
                                                    />
                                                ) : undefined
                                            }
                                            notify={pushNotification}
                                            ws={ws}
                                            checkpoints={(
                                                checkpoints.data?.checkpoints ?? []
                                            ).filter(
                                                (checkpoint) => checkpoint.sessionId === activeSid,
                                            )}
                                            onRestoreCheckpoint={checkpoints.restore}
                                            sidebarCollapsed={sidebarCollapsed}
                                            onToggleSidebar={() =>
                                                setSidebarCollapsed((v) => {
                                                    const next = !v;
                                                    writePersistedSidebarCollapsed(next);
                                                    return next;
                                                })
                                            }
                                            input={input}
                                            attachments={attachments}
                                            quotes={quotes}
                                            onQuotesChange={setQuotes}
                                            onStageAttachment={(source) =>
                                                wsApi.stageAttachment(source, wsApi.composerTarget)
                                            }
                                            recoveries={drafts.recoveries}
                                            onRecoverDraft={drafts.recoverSubmission}
                                            onDismissRecovery={drafts.dismissRecovery}
                                            busy={busy}
                                            runInFlight={runInFlight}
                                            queuedItems={
                                                activeSid
                                                    ? (ws?.queuedBySessionId[activeSid] ?? [])
                                                    : []
                                            }
                                            onCancelQueued={(item) => void cancelQueued(item.id)}
                                            onInterruptAndSendQueued={
                                                supportsInterruptAndSend
                                                    ? async (entryIds) => {
                                                          const target = wsApi.composerTarget;
                                                          if (target.kind === "session") {
                                                              await wsApi.interruptAndSendQueued(
                                                                  entryIds,
                                                                  target,
                                                              );
                                                          }
                                                      }
                                                    : undefined
                                            }
                                            compacting={contextInfo.compacting}
                                            contextIndicator={{
                                                info: contextInfo.info,
                                                loading: contextInfo.loading,
                                                compacting: contextInfo.compacting,
                                                threshold:
                                                    globalConfigState.global.compaction?.threshold,
                                                onCompact: compactSession,
                                                sessionBusy: runInFlight,
                                            }}
                                            onInputChange={(v) => {
                                                setInput(v);
                                                autoResizeTextarea();
                                            }}
                                            onAttachmentsChange={setAttachments}
                                            onSend={submitComposer}
                                            onAbort={() => {
                                                const target = wsApi.composerTarget;
                                                if (target.kind !== "session") return;
                                                void abortPrompt(target, (discardedQuotes) =>
                                                    drafts.restoreQuotes(target, discardedQuotes),
                                                ).then((texts) =>
                                                    drafts.restoreTexts(target, texts),
                                                );
                                            }}
                                            activeLevel={activeLevel}
                                            onLevelChange={(next) => void setSessionLevel(next)}
                                            activeModel={activeModelWithFallback}
                                            onModelChange={(next) =>
                                                // The context indicator's window and ratio are
                                                // per-model, so a switch invalidates the snapshot.
                                                // Refresh after the RPC settles (it resolves even on
                                                // failure, which then shows the server's real state).
                                                void setSessionModel(next).then(() =>
                                                    contextInfo.refresh(),
                                                )
                                            }
                                            modelOptions={filteredOptions}
                                            onRefreshModels={refreshModels}
                                            textareaRef={textareaRef}
                                            onEnter={submitComposer}
                                            onCopySessionId={(sid) => void copySessionId(sid)}
                                            copiedSessionId={copiedSessionId}
                                            onToggleFiles={() => rightPanel.toggle("files")}
                                            filesOpen={rightPanel.panel === "files"}
                                            onToggleTasks={() => rightPanel.toggle("tasks")}
                                            tasksOpen={rightPanel.panel === "tasks"}
                                            onToggleSubagents={() => rightPanel.toggle("subagents")}
                                            subagentsOpen={rightPanel.panel === "subagents"}
                                            subagentDot={subagentDotState(subagentEntries)}
                                            onNewSession={() => requestNewSession(activeCwd)}
                                            newSessionDisabled={
                                                !ws || Boolean(activeCwd?.startsWith(IM_CWD_PREFIX))
                                            }
                                            isIm={Boolean(activeCwd?.startsWith(IM_CWD_PREFIX))}
                                            workspaceContext={
                                                <ChatWorkspaceContext
                                                    cwd={owningWorkspaceCwd}
                                                    workspaces={workspaces}
                                                    hiddenWorkspaceCwds={hiddenWorkspaceCwds}
                                                    imChatType={
                                                        conversations?.find(
                                                            (c) =>
                                                                makeImCwd(
                                                                    c.channelId,
                                                                    c.peerId,
                                                                    c.chatId,
                                                                ) === owningWorkspaceCwd,
                                                        )?.chatType
                                                    }
                                                    switchable={
                                                        !activeSid &&
                                                        !activeCwd.startsWith(IM_CWD_PREFIX)
                                                    }
                                                    onSelect={requestNewSession}
                                                />
                                            }
                                            llmDumpDock={
                                                <LlmDumpDock
                                                    key={llmDumpEpoch}
                                                    entries={llmDump.entries}
                                                    onClear={llmDump.clear}
                                                    debugMode={
                                                        globalConfigState.client.debugMode ?? false
                                                    }
                                                />
                                            }
                                            onCommandPermission={resolveCommandPermission}
                                        />
                                        {activeCwd && activeSid && (
                                            <TaskPanel
                                                cwd={asWorkspaceId(activeCwd)}
                                                sid={activeSid}
                                                workspaces={workspaces}
                                                client={client}
                                                dispatchWs={dispatchWs}
                                                open={rightPanel.panel === "tasks"}
                                                onClose={rightPanel.close}
                                                resizeHandleProps={rightPanel.resizeHandleProps}
                                                resizeLabel={t("rightPanel.resizeHandle")}
                                            />
                                        )}
                                        {/* SubagentPanel mounts inside SubagentProvider (its
                                        SubagentDetail consumes useSubagent) and alongside
                                        TaskPanel in the chat view — both panels live in the
                                        same right-side slot. */}
                                        <SubagentPanel
                                            messages={messages}
                                            backgroundSubagents={backgroundSubagents}
                                            backgroundRunIds={backgroundRunIds}
                                            open={rightPanel.panel === "subagents"}
                                            selectedSubSessionId={selectedSubSessionId}
                                            onSelect={setSelectedSubSessionId}
                                            onClose={rightPanel.close}
                                            onStopSubagent={(subSessionId) => {
                                                void wsApi.abortSubagent(subSessionId);
                                            }}
                                            resizeHandleProps={rightPanel.resizeHandleProps}
                                            resizeLabel={t("rightPanel.resizeHandle")}
                                        />
                                    </AskUserProvider>
                                </SubagentProvider>
                            </FilePreviewOpenerProvider>
                        </>
                    ) : mainView === "work" ? (
                        <WorkPane
                            client={client}
                            overview={workOverview}
                            onOpenSession={openSessionTarget}
                        />
                    ) : mainView === "checkpoints" ? (
                        <CheckpointsPane
                            data={checkpoints.data}
                            loading={checkpoints.loading}
                            error={checkpoints.error}
                            restoringId={checkpoints.restoringId}
                            refresh={checkpoints.refresh}
                            restore={checkpoints.restore}
                            hasActiveSession={Boolean(activeSid)}
                            activeSessionId={activeSid}
                            sessions={ws?.sessions ?? []}
                            onOpenSession={(sessionId) => {
                                if (activeCwd) openWorkSession(activeCwd, sessionId);
                            }}
                        />
                    ) : mainView === "schedules" ? (
                        <div className="settings-pane">
                            {/* Wide variant — schedules table needs more
                                room than the 720px default so action
                                buttons don't get squeezed; the dialog
                                itself is centred and capped at 1100px
                                (see .settings-pane-content-inner--wide). */}
                            <div className="settings-pane-content">
                                <div className="settings-pane-content-inner settings-pane-content-inner--wide">
                                    <SchedulesTab client={client} onOpenSession={openWorkSession} />
                                </div>
                            </div>
                        </div>
                    ) : mainView === "mcp" ? (
                        <div className="settings-pane">
                            <div className="settings-pane-content">
                                <div className="settings-pane-content-inner">
                                    <McpSection client={client} onRestart={restartSidecar} />
                                </div>
                            </div>
                        </div>
                    ) : null}
                    {/* Inline right-side panel (same layer as TaskPanel): mounted
                        across all mainViews so tree/preview state survives view
                        switches. Renders nothing while closed. */}
                    <FilesDrawer
                        client={activeCwd?.startsWith(IM_CWD_PREFIX) ? undefined : client}
                        open={rightPanel.panel === "files"}
                        activeCwd={activeCwd}
                        onClose={rightPanel.close}
                        resizeHandleProps={rightPanel.resizeHandleProps}
                        resizeLabel={t("rightPanel.resizeHandle")}
                    />
                </div>
            </div>
            {pendingWorkspaceRemoval && (
                <WorkspaceRemovalDialog
                    key={`${pendingWorkspaceRemoval.cwd}:${pendingWorkspaceRemoval.cleanup}`}
                    {...pendingWorkspaceRemoval}
                    client={client}
                    onClose={() => setPendingWorkspaceRemoval(null)}
                    onRemove={async () => {
                        const { cwd, cleanup } = pendingWorkspaceRemoval;
                        const isIm = cwd.startsWith(IM_CWD_PREFIX);
                        let result: WorkspaceCleanupResult | undefined;
                        if (cleanup) {
                            result = await client.workspaceCleanup({ cwd: asWorkspaceId(cwd) });
                            if (result.failed.length > 0) return result;
                        } else if (isIm) {
                            await hideConversation(cwd);
                        } else {
                            await client.workspaceDispose({ cwd: asWorkspaceId(cwd) });
                        }
                        sessionOpenRequestGuardRef.current.invalidate();
                        await wsApi.forgetWorkspace(cwd);
                        setExpandedWorkspaces((previous) =>
                            previous?.filter((path) => path !== cwd),
                        );
                        sessionSearches.forWorkspace(cwd).setQuery("");
                        if (cleanup) {
                            const workspace = workspaces[cwd];
                            const ids = new Set([
                                ...(workspace?.sessions.map((session) => session.id) ?? []),
                                ...Object.keys(workspace?.sessionStatesById ?? {}),
                            ]);
                            for (const sessionId of ids) {
                                drafts.release({ kind: "session", workspace: cwd, sessionId });
                                conversationActivity.release({ workspace: cwd, sessionId });
                            }
                            if (isIm) await refreshConversations();
                        }
                        return result;
                    }}
                />
            )}
            <ConfirmModal
                open={confirmNewSession}
                title={t("session.createNewSessionTitle")}
                message={t("session.createNewSessionBody")}
                confirmLabel={t("session.discardAndCreate")}
                cancelLabel={t("session.cancel")}
                onConfirm={() => {
                    setConfirmNewSession(false);
                    const cwd = pendingNewSessionCwd ?? activeCwd;
                    setPendingNewSessionCwd(null);
                    const discard = pendingNewDraft.current;
                    pendingNewDraft.current = null;
                    void startNewSession(cwd, discard);
                }}
                onCancel={() => {
                    pendingNewDraft.current = null;
                    setConfirmNewSession(false);
                    setPendingNewSessionCwd(null);
                }}
            />
            <ConfirmModal
                open={pendingDeleteSession !== null}
                title={t("session.deleteSessionTitle")}
                message={t("session.deleteSessionBody")}
                confirmLabel={t("session.deleteSession")}
                cancelLabel={t("session.cancel")}
                tone="danger"
                onConfirm={() => {
                    const target = pendingDeleteSession;
                    setPendingDeleteSession(null);
                    if (!target) return;
                    // The gray-out in the menu catches the session that was
                    // already running; this catches the one that started a
                    // turn while the confirmation was open.
                    const targetWorkspace = workspaces[target.cwd];
                    if (
                        targetWorkspace &&
                        getConversationActivity(targetWorkspace, target.sessionId).running
                    ) {
                        pushNotification(t("session.deleteWhileRunning"), { level: "warn" });
                        return;
                    }
                    // The panel on the right belongs to the chat on screen.
                    // Deleting that chat closes it: a files/tasks panel for a
                    // transcript that no longer exists has nothing to show.
                    const closedTheOpenChat =
                        target.cwd === activeCwd &&
                        targetWorkspace?.activeSession === target.sessionId;
                    // The sidebar search results are a separate list from the
                    // reducer's page; re-run the query so a deleted row does
                    // not linger as an unopenable ghost.
                    void (async () => {
                        const deleted = await deleteSession(target.cwd, target.sessionId);
                        if (deleted && closedTheOpenChat) rightPanel.close();
                        sessionSearches.forWorkspace(target.cwd).refresh();
                        if (target.cwd.startsWith(IM_CWD_PREFIX)) await refreshConversations();
                    })();
                }}
                onCancel={() => setPendingDeleteSession(null)}
            />
            <RenameModal
                open={pendingRenameSession !== null}
                initialName={pendingRenameSession?.currentName ?? ""}
                title={t("session.renameTitle")}
                placeholder={t("session.renamePlaceholder")}
                confirmLabel={t("session.renameConfirm")}
                cancelLabel={t("session.cancel")}
                onSubmit={(name) => {
                    const target = pendingRenameSession;
                    setPendingRenameSession(null);
                    if (!target) return;
                    // Same as delete: the search list is its own copy.
                    void (async () => {
                        await renameSession(target.cwd, target.sessionId, name);
                        sessionSearches.forWorkspace(target.cwd).refresh();
                        if (target.cwd.startsWith(IM_CWD_PREFIX)) await refreshConversations();
                    })();
                }}
                onCancel={() => setPendingRenameSession(null)}
            />
            <WorkspaceAssociationsDialog
                key={associationsTarget?.workspace ?? "none"}
                open={associationsTarget !== null}
                onClose={() => setAssociationsTarget(null)}
                onOpenConfiguration={openAssociatedConfiguration}
                client={client}
                workspace={associationsTarget?.workspace ?? ""}
            />
            {lifecycle.desktopConfig !== null &&
                isOnboardingRequired(lifecycle.desktopConfig) &&
                // OnboardingModal's WorkspaceStep pre-fills from defaultCwd, and
                // desktopConfig loads on a separate effect that can win the race
                // against initDefaultCwd — mounting then shows the empty
                // synchronous placeholder. Gate on "settled", not on a non-empty
                // cwd: when default_workspace_dir fails the default stays empty
                // forever, and a non-empty check would hide onboarding
                // permanently with no way to pick a directory by hand.
                defaultCwdSettled && (
                    <OnboardingModal
                        client={client}
                        wsApi={wsApi}
                        defaultCwd={getDefaultCwd()}
                        onComplete={(status: OnboardingStatus) => {
                            lifecycle.setDesktopConfig((prev) => ({ ...prev, onboarding: status }));
                        }}
                    />
                )}
            <UpdateDialog
                open={lifecycle.updateDialog.open}
                initialVersion={lifecycle.updateDialog.version}
                onDismiss={lifecycle.closeUpdateDialog}
            />
        </div>
    );
}
