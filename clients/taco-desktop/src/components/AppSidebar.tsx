/**
 * AppSidebar — the sidebar column: bots or conversations, plus the config dock.
 *
 * Which list renders follows the outer three-state mode; the dock below it is
 * always present. Both the mode-specific callbacks and the dock's section
 * mapping live here so `App.tsx` only decides state, not which sidebar prop
 * means what.
 */
import {
    type BotGroupProfile,
    type BotProfile,
    makeBotCwd,
    type SessionTarget,
} from "@taco-ai/protocol";
import { useMemo } from "react";
import type { UseBotClusterResult } from "../hooks/useBotCluster";
import type { ChannelAvailability } from "../hooks/useChannelAvailability";
import type { ConfigModalSection, ConfigModalState } from "../hooks/useConfigModalState";
import type { useConversationActivity } from "../hooks/useConversationActivity";
import type { UseConversationsPaneResult } from "../hooks/useConversationsPane";
import type { UseSessionSearchesResult } from "../hooks/useSessionSearch";
import type { TargetCapabilityCounts } from "../hooks/useTargetCapabilityCounts";
import type { UseWorkspacesApi } from "../hooks/useWorkspaces";
import { modeForCwd, type WorkspaceMode } from "../lib/conversationMode";
import { BotsSidebar } from "../views/BotsSidebar";
import { ConversationSidebar } from "../views/ConversationSidebar";
import { type ConfigDockSection, SidebarConfigDock } from "./SidebarConfigDock";

/** Sections the dock can highlight while the modal is open. */
const DOCK_SECTIONS: readonly ConfigDockSection[] = [
    "agents",
    "skills",
    "memory",
    "tools",
    "mcp",
    "plugins",
    "channels",
    "schedules",
];

export interface AppSidebarProps {
    conversationMode: WorkspaceMode;
    activeCwd: string;
    botCluster: UseBotClusterResult;
    configModal: ConfigModalState;
    wsApi: UseWorkspacesApi;
    conversationsPane: UseConversationsPaneResult;
    channelFilter?: string | null;
    onChannelFilterChange?: (filter: string | null) => void;
    onSelectBotGroup?: () => void;
    sessionSearches: UseSessionSearchesResult;
    channelAvailability: ChannelAvailability;
    conversationActivity: ReturnType<typeof useConversationActivity>;
    expandedWorkspaces: string[] | undefined;
    onExpandedWorkspacesChange: (next: string[]) => void;
    hiddenWorkspaceCwds: ReadonlySet<string>;
    capabilityCounts: TargetCapabilityCounts;
    hasUpdateBadge: boolean;
    focusSearchSeq?: number;
    openBotDm: (bot: BotProfile) => void;
    openSessionTarget: (target: SessionTarget) => void;
    requestNewSession: (cwd: string) => void;
    onNewBot: () => void;
    onNewGroup: () => void;
    onEditBot: (botId: string) => void;
    onEditGroup: (group: BotGroupProfile) => void;
    onRemoveWorkspace: (target: { cwd: string; cleanup: boolean }) => void;
    onDeleteSession: (target: { cwd: string; sessionId: string }) => void;
    onRenameSession: (target: { cwd: string; sessionId: string; currentName: string }) => void;
    onManageAssociations: (target: { workspace: string }) => void;
}

export function AppSidebar(props: AppSidebarProps) {
    const {
        conversationMode,
        activeCwd,
        botCluster,
        configModal,
        wsApi,
        conversationsPane,
        channelFilter,
        onChannelFilterChange,
        onSelectBotGroup,
        sessionSearches,
        channelAvailability,
        conversationActivity,
        expandedWorkspaces,
        onExpandedWorkspacesChange,
        hiddenWorkspaceCwds,
        capabilityCounts,
        hasUpdateBadge,
        focusSearchSeq,
        openBotDm,
        openSessionTarget,
        requestNewSession,
        onNewBot,
        onNewGroup,
        onEditBot,
        onEditGroup,
        onRemoveWorkspace,
        onDeleteSession,
        onRenameSession,
        onManageAssociations,
    } = props;
    const { conversations, loading, error, restoredUnread, refreshConversations } =
        conversationsPane;
    const workspaces = wsApi.workspaces;
    const mergedUnread = useMemo(
        () => ({ ...conversationActivity.unread, ...restoredUnread }),
        [conversationActivity.unread, restoredUnread],
    );
    // The dock highlights only its own sections; any other open page (models,
    // appearance, debug…) reads as "settings", which is where the dock's
    // all-settings entry lives.
    const dockSection: ConfigDockSection | null = configModal.open
        ? (DOCK_SECTIONS.find((section) => section === configModal.section) ?? "settings")
        : null;

    return (
        <>
            {conversationMode === "bot" ? (
                <BotsSidebar
                    bots={botCluster.bots}
                    groups={botCluster.groups}
                    loading={botCluster.loading}
                    error={botCluster.error}
                    activeCwd={activeCwd}
                    activeGroupId={botCluster.activeGroupId}
                    memberStatusByGroup={botCluster.memberStatusByGroup}
                    botStatusById={botCluster.botStatusById}
                    peerDmUnreadByBotId={botCluster.peerDmUnreadByBotId}
                    onSelectBot={openBotDm}
                    onSelectGroup={(group) => {
                        onSelectBotGroup?.();
                        botCluster.setActiveGroupId(group.id);
                    }}
                    onNewBot={onNewBot}
                    onNewGroup={onNewGroup}
                    onEditBot={onEditBot}
                    onConfigureBot={(botId) =>
                        configModal.openModal({
                            section: "agents",
                            mode: "bot",
                            targetCwd: makeBotCwd(botId),
                        })
                    }
                    onEditGroup={onEditGroup}
                    onRetry={() => void botCluster.refresh()}
                    focusSearchSeq={focusSearchSeq}
                />
            ) : (
                <ConversationSidebar
                    mode={conversationMode}
                    focusSearchSeq={focusSearchSeq}
                    channelsConnected={
                        channelAvailability.settled ? channelAvailability.hasConnected : undefined
                    }
                    workspaces={workspaces}
                    unread={mergedUnread}
                    expandedWorkspaces={expandedWorkspaces}
                    onExpandedWorkspacesChange={onExpandedWorkspacesChange}
                    activeCwd={activeCwd}
                    hiddenWorkspaceCwds={hiddenWorkspaceCwds}
                    conversations={conversations}
                    conversationsLoading={loading}
                    conversationsError={error}
                    channelFilter={channelFilter}
                    onChannelFilterChange={onChannelFilterChange}
                    searches={sessionSearches}
                    onOpenSession={openSessionTarget}
                    onLoadWorkspace={wsApi.ensureWorkspaceSessions}
                    onLoadMore={(cwd) => wsApi.loadMoreSessions(cwd)}
                    onRemoveWorkspace={onRemoveWorkspace}
                    onDelete={onDeleteSession}
                    onRename={({ cwd, sessionId, currentName }) => {
                        const workspace = workspaces[cwd];
                        const current =
                            workspace?.sessions.find((s) => s.id === sessionId) ??
                            sessionSearches
                                .forWorkspace(cwd)
                                .sessions.find((s) => s.id === sessionId);
                        onRenameSession({
                            cwd,
                            sessionId,
                            currentName: currentName ?? current?.name ?? "",
                        });
                    }}
                    onNewSession={requestNewSession}
                    onOpenFolder={() => void wsApi.browseAndOpen()}
                    onManageAssociations={onManageAssociations}
                    onConfigureWorkspace={(cwd) => {
                        const targetMode = modeForCwd(cwd);
                        configModal.openModal({
                            section: targetMode === "im" ? "tools" : "agents",
                            mode: targetMode,
                            targetCwd: cwd,
                        });
                    }}
                    onRetryConversations={() => void refreshConversations()}
                    onManageChannels={() => configModal.openModal({ section: "channels" })}
                />
            )}
            <SidebarConfigDock
                mode={conversationMode}
                activeSection={dockSection}
                counts={capabilityCounts}
                hideCapabilities={conversationMode === "bot" && botCluster.activeGroupId !== null}
                hasUpdateBadge={hasUpdateBadge}
                onOpenSection={(section) => {
                    const mapped: ConfigModalSection =
                        section === "settings" ? (hasUpdateBadge ? "debug" : "models") : section;
                    configModal.openModal({ section: mapped });
                }}
            />
        </>
    );
}
