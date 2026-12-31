/**
 * AppDialogs — all entity and confirmation dialogs owned by the App shell.
 * All render through ui/Modal (Radix portal); colocating them keeps App.tsx on layout/state and gives the cluster one shared surface/radius/focus-ring review point.
 * Handlers stay with their state as small transactions over App's props (workspace/session api, bot cluster, search, right panel).
 */
import {
    asWorkspaceId,
    BOT_CWD_PREFIX,
    type BotGroupProfile,
    type BotProfile,
    IM_CWD_PREFIX,
    makeBotCwd,
    type SessionTarget,
    type WorkspaceCleanupResult,
} from "@taco-ai/protocol";
import {
    type Dispatch,
    forwardRef,
    memo,
    type RefObject,
    type SetStateAction,
    useCallback,
    useImperativeHandle,
    useMemo,
    useState,
} from "react";
import type { UseChatInputStateResult } from "../hooks/primitives/useChatInputState";
import type { UseAppLifecycleResult } from "../hooks/useAppLifecycle";
import type { UseBotClusterResult } from "../hooks/useBotCluster";
import type { ConfigModalState } from "../hooks/useConfigModalState";
import type { UseConversationsPaneResult } from "../hooks/useConversationsPane";
import type { UseRightPanelApi } from "../hooks/useRightPanel";
import type { UseSessionSearchesResult } from "../hooks/useSessionSearch";
import type { UseWorkspacesApi } from "../hooks/useWorkspaces";
import type { useT } from "../i18n/useI18n";
import { getConversationActivity } from "../lib/chat/conversationActivity";
import type { ConversationDrafts, ConversationTarget } from "../lib/chat/conversationDrafts";
import type { TacoClient } from "../lib/clients/tacoClient.ts";
import { modeForCwd } from "../lib/conversationMode";
import { isOnboardingRequired, type OnboardingStatus } from "../lib/desktopConfig.js";
import { getDefaultCwd } from "../lib/workspaceStorage.js";
import { BotCreateDialog } from "./bots/BotCreateDialog";
import { BotGroupDialog } from "./bots/BotGroupDialog";
import { BotProfileModal } from "./bots/BotProfileModal";
import { ConfirmModal } from "./ConfirmModal";
import { OnboardingModal } from "./onboarding/OnboardingModal.js";
import { RenameModal } from "./RenameModal";
import type { ModelOption } from "./settings/ModelPicker";
import { UpdateDialog } from "./UpdateDialog";
import { WorkspaceAssociationsDialog } from "./WorkspaceAssociationsDialog";
import { WorkspaceRemovalDialog } from "./WorkspaceRemovalDialog";
import { WorktreesDialog } from "./WorktreesDialog";

export interface AppDialogsHandle {
    openWorktrees: () => void;
    openBotCreate: () => void;
    openBotGroupCreate: () => void;
    openBotGroupEdit: (group: BotGroupProfile) => void;
    openBotEdit: (botId: string) => void;
    openAssociations: (target: { workspace: string }) => void;
    openWorkspaceRemoval: (target: { cwd: string; cleanup: boolean }) => void;
}

export interface AppDialogsProps {
    client: TacoClient;
    wsApi?: UseWorkspacesApi;
    /** Stable action subset so streaming `wsApi` churn doesn't re-render AppDialogs. */
    wsActions?: Pick<UseWorkspacesApi, "deleteSession" | "renameSession" | "forgetWorkspace">;
    /** Passed only while onboarding is mounted. */
    onboardingWsApi?: UseWorkspacesApi;
    botCluster: UseBotClusterResult;
    configModal: ConfigModalState;
    lifecycle: UseAppLifecycleResult;
    rightPanel: UseRightPanelApi;
    sessionSearches: UseSessionSearchesResult;
    draftStore: ConversationDrafts;
    conversationsPane: UseConversationsPaneResult;
    conversationActivity: { release: (target: SessionTarget) => void };
    chatInput: UseChatInputStateResult;
    t: ReturnType<typeof useT>["t"];
    pushNotification: UseWorkspacesApi["pushNotification"];
    activeCwd: string;
    owningWorkspaceCwd: string;
    hiddenWorkspaceCwds?: ReadonlySet<string>;
    visibleWorkspaceCwds?: readonly string[];
    workspaces?: UseWorkspacesApi["workspaces"];
    /** Lazy workspace getter so callbacks read fresh state without subscribing AppDialogs. */
    getWorkspaces?: () => UseWorkspacesApi["workspaces"];
    modelOptions: ModelOption[];
    defaultCwdSettled: boolean;
    worktreeTriggerRef: RefObject<HTMLButtonElement | null>;
    requestNewSession: (cwd: string) => void;
    startNewSession: (cwd: string, discard?: ConversationTarget | null) => Promise<void>;
    pendingNewDraft: RefObject<ConversationTarget | null>;
    openBotDm: (bot: BotProfile) => void;
    loadAvailableChannels: () => Promise<
        readonly { readonly channelId: string; readonly name: string }[]
    >;
    setExpandedWorkspaces: Dispatch<SetStateAction<string[] | undefined>>;
    sessionOpenRequestGuardRef: RefObject<{ begin: () => () => boolean; invalidate: () => void }>;
}

export const AppDialogs = memo(
    forwardRef<AppDialogsHandle, AppDialogsProps>(function AppDialogs(props, ref) {
        const {
            client,
            wsApi,
            wsActions,
            onboardingWsApi,
            botCluster,
            configModal,
            lifecycle,
            rightPanel,
            sessionSearches,
            draftStore,
            conversationsPane,
            conversationActivity,
            chatInput,
            t,
            pushNotification,
            activeCwd,
            owningWorkspaceCwd,
            workspaces,
            getWorkspaces,
            visibleWorkspaceCwds,
            modelOptions,
            defaultCwdSettled,
            worktreeTriggerRef,
            requestNewSession,
            startNewSession,
            pendingNewDraft,
            openBotDm,
            loadAvailableChannels,
            setExpandedWorkspaces,
            sessionOpenRequestGuardRef,
        } = props;
        const [worktreesOpen, setWorktreesOpen] = useState(false);
        const [botCreateOpen, setBotCreateOpen] = useState(false);
        const [botGroupDialog, setBotGroupDialog] = useState<{
            open: boolean;
            editing: BotGroupProfile | null;
        }>({ open: false, editing: null });
        const [editingBotId, setEditingBotId] = useState<string | null>(null);
        const [associationsTarget, setAssociationsTarget] = useState<{
            workspace: string;
        } | null>(null);
        const [pendingWorkspaceRemoval, setPendingWorkspaceRemoval] = useState<{
            cwd: string;
            cleanup: boolean;
        } | null>(null);

        useImperativeHandle(
            ref,
            () => ({
                openWorktrees: () => setWorktreesOpen(true),
                openBotCreate: () => setBotCreateOpen(true),
                openBotGroupCreate: () => setBotGroupDialog({ open: true, editing: null }),
                openBotGroupEdit: (group) => setBotGroupDialog({ open: true, editing: group }),
                openBotEdit: (botId) => setEditingBotId(botId),
                openAssociations: (target) => setAssociationsTarget(target),
                openWorkspaceRemoval: (target) => setPendingWorkspaceRemoval(target),
            }),
            [],
        );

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
        const {
            confirmNewSession,
            setConfirmNewSession,
            pendingNewSessionCwd,
            setPendingNewSessionCwd,
            pendingDeleteSession,
            setPendingDeleteSession,
            pendingRenameSession,
            setPendingRenameSession,
        } = chatInput;
        const { hideConversation, refreshConversations } = conversationsPane;
        const deleteSession = wsActions?.deleteSession ?? wsApi?.deleteSession;
        const renameSession = wsActions?.renameSession ?? wsApi?.renameSession;
        const forgetWorkspace = wsActions?.forgetWorkspace ?? wsApi?.forgetWorkspace;
        const readWorkspaces = () => getWorkspaces?.() ?? workspaces ?? {};
        const associationWorkspaceCwds = useMemo(
            () =>
                visibleWorkspaceCwds
                    ? [...visibleWorkspaceCwds]
                    : Object.keys(workspaces ?? {}).filter(
                          (cwd) =>
                              !cwd.startsWith(IM_CWD_PREFIX) &&
                              !cwd.startsWith(BOT_CWD_PREFIX) &&
                              !props.hiddenWorkspaceCwds?.has(cwd),
                      ),
            [visibleWorkspaceCwds, workspaces, props.hiddenWorkspaceCwds],
        );
        const onboardingClientApi = onboardingWsApi ?? wsApi;

        return (
            <>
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
                <BotCreateDialog
                    open={botCreateOpen}
                    templates={botCluster.templates}
                    onClose={() => setBotCreateOpen(false)}
                    onCreate={async (params) => {
                        const created = await botCluster.createBot(params);
                        openBotDm(created.bot);
                    }}
                />
                <BotGroupDialog
                    open={botGroupDialog.open}
                    bots={botCluster.bots}
                    editingGroup={botGroupDialog.editing}
                    onClose={() => setBotGroupDialog({ open: false, editing: null })}
                    onCreate={async (params) => {
                        const group = await botCluster.createGroup(params);
                        botCluster.setActiveGroupId(group.id);
                    }}
                    onUpdate={async (params) => {
                        await botCluster.updateGroup(params);
                    }}
                />
                <BotProfileModal
                    botId={editingBotId}
                    modelOptions={modelOptions}
                    onClose={() => setEditingBotId(null)}
                    loadDetail={botCluster.getBotDetail}
                    onSave={botCluster.updateBot}
                    onDelete={async (params) => {
                        await botCluster.deleteBot(params);
                        if (activeCwd === makeBotCwd(params.botId)) {
                            await forgetWorkspace?.(activeCwd);
                        }
                    }}
                    onSaveTemplate={botCluster.saveTemplateFromBot}
                    onManageAssociations={(cwd) => setAssociationsTarget({ workspace: cwd })}
                    onOpenConfigView={(view) => {
                        const targetBotId = editingBotId;
                        setEditingBotId(null);
                        configModal.openModal({
                            section: view,
                            mode: "bot",
                            targetCwd: targetBotId ? makeBotCwd(targetBotId) : undefined,
                        });
                    }}
                    loadAvailableChannels={loadAvailableChannels}
                />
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
                            await forgetWorkspace?.(cwd);
                            setExpandedWorkspaces((previous) =>
                                previous?.filter((path) => path !== cwd),
                            );
                            sessionSearches.forWorkspace(cwd).setQuery("");
                            if (cleanup) {
                                const workspace = readWorkspaces()[cwd];
                                const ids = new Set([
                                    ...(workspace?.sessions.map((session) => session.id) ?? []),
                                    ...Object.keys(workspace?.sessionStatesById ?? {}),
                                ]);
                                for (const sessionId of ids) {
                                    draftStore.release({
                                        kind: "session",
                                        workspace: cwd,
                                        sessionId,
                                    });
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
                        const targetWorkspace = readWorkspaces()[target.cwd];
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
                            const deleted = await deleteSession?.(target.cwd, target.sessionId);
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
                            await renameSession?.(target.cwd, target.sessionId, name);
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
                    workspaceCwds={associationWorkspaceCwds}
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
                    defaultCwdSettled &&
                    onboardingClientApi && (
                        <OnboardingModal
                            client={client}
                            wsApi={onboardingClientApi}
                            defaultCwd={getDefaultCwd()}
                            onComplete={(status: OnboardingStatus) => {
                                lifecycle.setDesktopConfig((prev) => ({
                                    ...prev,
                                    onboarding: status,
                                }));
                            }}
                        />
                    )}
                <UpdateDialog
                    open={lifecycle.updateDialog.open}
                    initialVersion={lifecycle.updateDialog.version}
                    onDismiss={lifecycle.closeUpdateDialog}
                />
            </>
        );
    }),
);
