/**
 * AppTopbar — persistent window header shell containing sidebar toggle,
 * mode switcher, centered context pill, plan mode indicator, and runtime
 * quick-action popovers (checkpoints, work queue, notifications).
 */

import {
    asSessionId,
    asWorkspaceId,
    type CommandPermissionScope,
    type SessionTarget,
} from "@taco-ai/protocol";
import { PanelLeftClose, PanelLeftOpen, Settings } from "lucide-react";
import type { ChannelAvailability } from "../hooks/useChannelAvailability";
import type { UseCheckpointsPaneResult } from "../hooks/useCheckpointsPane";
import type { ConfigModalSection } from "../hooks/useConfigModalState";
import type { UseWorkOverviewResult } from "../hooks/useWorkOverview";
import { useT } from "../i18n/useI18n";
import type { WorkspaceState } from "../lib/chat/workspaceReducer";
import type { TacoClient } from "../lib/clients/tacoClient.ts";
import type { WorkspaceMode } from "../lib/conversationMode";
import type { AppNotification } from "../lib/notifications";
import type { TopbarContextModel } from "../lib/topbarContext";
import { CheckpointsPopover } from "./CheckpointsPopover";
import { PlanModeIndicator } from "./panels/PlanModeIndicator";
import { TopbarContextPill } from "./TopbarContextPill";
import { TopbarQuickActions } from "./TopbarQuickActions";
import { BAR_ICON, IconButton } from "./ui/IconButton";
import { WorkQueuePopover } from "./WorkQueuePopover";
import { WorkspaceModeTabs } from "./WorkspaceModeTabs";

export interface AppTopbarProps {
    readonly client: TacoClient;
    readonly sidebarCollapsed: boolean;
    readonly onToggleSidebar: () => void;
    readonly hasUpdateBadge: boolean;
    readonly onOpenConfigModal: (options: { section: ConfigModalSection }) => void;
    readonly conversationMode: WorkspaceMode;
    readonly onModeChange: (mode: WorkspaceMode) => void;
    readonly channelAvailability: ChannelAvailability;
    readonly topbarContext: TopbarContextModel;
    readonly activeCwd: string;
    readonly activeSid: string | undefined;
    readonly workspaces: Readonly<Record<string, WorkspaceState>>;
    readonly hiddenWorkspaceCwds: ReadonlySet<string>;
    readonly sessions: WorkspaceState["sessions"];
    readonly notifications: AppNotification[];
    readonly checkpoints: UseCheckpointsPaneResult;
    readonly checkpointsPopoverOpen: boolean;
    readonly onCheckpointsPopoverOpenChange: (open: boolean) => void;
    readonly workOverview: UseWorkOverviewResult;
    readonly workQueuePopoverOpen: boolean;
    readonly onWorkQueuePopoverOpenChange: (open: boolean) => void;
    readonly onResolvePermission: (
        cwd: string,
        requestId: string,
        approved: boolean,
        scope: CommandPermissionScope,
    ) => Promise<void>;
    readonly onOpenWorkSession: (workspace: string, sessionId: string) => void;
    readonly onOpenSessionTarget: (target: SessionTarget) => void;
    readonly onDismissNotification: (id: number) => void;
    readonly onClearNotifications: () => void;
    readonly onNewNotification: (notification: AppNotification) => void;
}

export function AppTopbar({
    client,
    sidebarCollapsed,
    onToggleSidebar,
    hasUpdateBadge,
    onOpenConfigModal,
    conversationMode,
    onModeChange,
    channelAvailability,
    topbarContext,
    activeCwd,
    activeSid,
    workspaces,
    hiddenWorkspaceCwds,
    sessions,
    notifications,
    checkpoints,
    checkpointsPopoverOpen,
    onCheckpointsPopoverOpenChange,
    workOverview,
    workQueuePopoverOpen,
    onWorkQueuePopoverOpenChange,
    onResolvePermission,
    onOpenWorkSession,
    onOpenSessionTarget,
    onDismissNotification,
    onClearNotifications,
    onNewNotification,
}: AppTopbarProps) {
    const { t } = useT();
    const sidebarToggleLabel = sidebarCollapsed
        ? t("session.sidebarShow")
        : t("session.sidebarHide");

    return (
        <header className="topbar" data-tauri-drag-region>
            <div className="topbar-left">
                <IconButton
                    size="xl"
                    className="topbar-utility-btn"
                    onClick={onToggleSidebar}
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
                            onOpenConfigModal({
                                section: hasUpdateBadge ? "debug" : "appearance",
                            })
                        }
                        aria-label={
                            hasUpdateBadge
                                ? `${t("shell.configDockAllSettings")} (${t("activity.badgeUpdateAvailable")})`
                                : t("shell.configDockAllSettings")
                        }
                        title={t("shell.configDockAllSettings")}
                    >
                        <span className="topbar-utility-icon">
                            <Settings {...BAR_ICON} />
                            {hasUpdateBadge && (
                                <span className="topbar-utility-dot" aria-hidden="true" />
                            )}
                        </span>
                    </IconButton>
                )}
                <WorkspaceModeTabs
                    mode={conversationMode}
                    onModeChange={onModeChange}
                    imDisabled={channelAvailability.settled && !channelAvailability.canUseChannels}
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
                                onOpenChange={onCheckpointsPopoverOpenChange}
                                checkpoints={checkpoints}
                                hasActiveSession={Boolean(activeSid)}
                                activeSessionId={activeSid}
                                sessions={sessions}
                                onOpenSession={(sessionId) => {
                                    if (activeCwd) onOpenWorkSession(activeCwd, sessionId);
                                }}
                            />
                        ) : undefined
                    }
                    workQueue={
                        <WorkQueuePopover
                            open={workQueuePopoverOpen}
                            onOpenChange={onWorkQueuePopoverOpenChange}
                            client={client}
                            workspaces={workspaces}
                            hiddenWorkspaceCwds={hiddenWorkspaceCwds}
                            overview={workOverview}
                            onResolvePermission={onResolvePermission}
                            onOpenSession={onOpenSessionTarget}
                        />
                    }
                    onDismissNotification={onDismissNotification}
                    onClearNotifications={onClearNotifications}
                    onNewNotification={onNewNotification}
                    onOpenApproval={(target) => {
                        onOpenSessionTarget({
                            workspace: target.cwd,
                            sessionId: target.sessionId,
                        });
                    }}
                />
            </div>
        </header>
    );
}
