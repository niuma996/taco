/**
 * AppTopbar — persistent window header shell containing sidebar toggle,
 * mode switcher, centered context pill, plan mode indicator, and runtime
 * quick-action popovers (work queue, notifications).
 */

import {
    asSessionId,
    asWorkspaceId,
    type CommandPermissionScope,
    type SessionTarget,
} from "@taco-ai/protocol";
import { PanelLeftClose, PanelLeftOpen, Settings } from "lucide-react";
import { memo, useCallback } from "react";
import type { ChannelAvailability } from "../hooks/useChannelAvailability";
import type { ConfigModalState } from "../hooks/useConfigModalState";
import type { UseWorkOverviewResult } from "../hooks/useWorkOverview";
import { useT } from "../i18n/useI18n";
import type { SessionPlanState } from "../lib/chat/sessionState";
import type { TacoClient } from "../lib/clients/tacoClient.ts";
import type { WorkspaceMode } from "../lib/conversationMode";
import type { AppNotification } from "../lib/notifications";
import type { TopbarContextModel } from "../lib/topbarContext";
import type { PendingPermissionEntry } from "./PendingApprovalsPanel";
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
    readonly onOpenConfigModal: ConfigModalState["openModal"];
    readonly conversationMode: WorkspaceMode;
    readonly onModeChange: (mode: WorkspaceMode) => void;
    readonly channelAvailability: ChannelAvailability;
    readonly topbarContext: TopbarContextModel;
    readonly activeCwd: string;
    readonly activeSid: string | undefined;
    readonly activePlanState?: SessionPlanState | null;
    readonly pendingPermissions: readonly PendingPermissionEntry[];
    readonly workspaceCwds: readonly string[];
    readonly hiddenWorkspaceCwds: ReadonlySet<string>;
    readonly notifications: AppNotification[];
    readonly workOverview: UseWorkOverviewResult;
    readonly workQueuePopoverOpen: boolean;
    readonly onWorkQueuePopoverOpenChange: (open: boolean) => void;
    readonly onResolvePermission: (
        cwd: string,
        requestId: string,
        approved: boolean,
        scope: CommandPermissionScope,
    ) => Promise<void>;
    readonly onOpenSessionTarget: (target: SessionTarget) => void;
    readonly onDismissNotification: (id: number) => void;
    readonly onClearNotifications: () => void;
    readonly onNewNotification: (notification: AppNotification) => void;
}

export const AppTopbar = memo(function AppTopbar({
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
    activePlanState,
    pendingPermissions,
    workspaceCwds,
    hiddenWorkspaceCwds,
    notifications,
    workOverview,
    workQueuePopoverOpen,
    onWorkQueuePopoverOpenChange,
    onResolvePermission,
    onOpenSessionTarget,
    onDismissNotification,
    onClearNotifications,
    onNewNotification,
}: AppTopbarProps) {
    const { t } = useT();
    const sidebarToggleLabel = sidebarCollapsed
        ? t("session.sidebarShow")
        : t("session.sidebarHide");
    const handleExitPlan = useCallback(() => {
        if (!activeCwd || !activeSid) return;
        void client
            .sessionExitPlan({
                workspace: asWorkspaceId(activeCwd),
                sessionId: asSessionId(activeSid),
            })
            .catch(() => undefined);
    }, [client, activeCwd, activeSid]);
    const handleManageSchedules = useCallback(
        () =>
            onOpenConfigModal({
                section: "schedules",
                focus: { section: "schedules", openOverview: true },
            }),
        [onOpenConfigModal],
    );
    const handleOpenApproval = useCallback(
        (target: { cwd: string; sessionId: string }) => {
            onOpenSessionTarget({
                workspace: target.cwd,
                sessionId: target.sessionId,
            });
        },
        [onOpenSessionTarget],
    );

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
                                section: hasUpdateBadge ? "debug" : "models",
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
                        planState={activePlanState ?? null}
                        onExitPlan={handleExitPlan}
                    />
                )}
                <TopbarQuickActions
                    notifications={notifications}
                    workQueue={
                        <WorkQueuePopover
                            open={workQueuePopoverOpen}
                            onOpenChange={onWorkQueuePopoverOpenChange}
                            client={client}
                            pendingPermissions={pendingPermissions}
                            workspaceCwds={workspaceCwds}
                            hiddenWorkspaceCwds={hiddenWorkspaceCwds}
                            overview={workOverview}
                            onResolvePermission={onResolvePermission}
                            onOpenSession={onOpenSessionTarget}
                            onManageSchedules={handleManageSchedules}
                        />
                    }
                    onDismissNotification={onDismissNotification}
                    onClearNotifications={onClearNotifications}
                    onNewNotification={onNewNotification}
                    onOpenApproval={handleOpenApproval}
                />
            </div>
        </header>
    );
});
