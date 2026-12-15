/**
 * WorkQueuePopover — unified topbar runtime popover combining:
 *  1. Pending shell command approvals across all open workspaces;
 *  2. Managed background Work ledger (subagent launches + scheduled job runs).
 *
 * Composes CommandPermissionPrompt + WorkPane inside ui/PopoverPanel so zero
 * approval or work-control logic is duplicated.
 */

import type { CommandPermissionScope, SessionTarget } from "@taco-ai/protocol";
import { IM_CWD_PREFIX, parseImCwd } from "@taco-ai/protocol";
import { Activity, RefreshCw } from "lucide-react";
import type { UseWorkOverviewResult } from "../hooks/useWorkOverview";
import { useT } from "../i18n/useI18n";
import type { WorkspaceState } from "../lib/chat/workspaceReducer";
import type { TacoClient } from "../lib/clients/tacoClient";
import { lastSegment } from "../lib/workspaceStorage";
import { WorkPane } from "../views/WorkPane";
import { CommandPermissionPrompt } from "./CommandPermissionPrompt";
import { collectPendingPermissions } from "./PendingApprovalsPanel";
import { Badge } from "./ui/Badge";
import { IconButton } from "./ui/IconButton";
import { PopoverPanel } from "./ui/PopoverPanel";

export interface WorkQueuePopoverProps {
    open: boolean;
    onOpenChange: (open: boolean) => void;
    client: TacoClient;
    workspaces: Readonly<Record<string, WorkspaceState>>;
    overview: UseWorkOverviewResult;
    onResolvePermission: (
        cwd: string,
        requestId: string,
        approved: boolean,
        scope: CommandPermissionScope,
    ) => void;
    onOpenSession: (target: SessionTarget) => void;
}

function approvalWorkspaceLabel(cwd: string): string {
    if (!cwd.startsWith(IM_CWD_PREFIX)) return lastSegment(cwd);
    return parseImCwd(cwd)?.channelId ?? cwd;
}

export function WorkQueuePopover({
    open,
    onOpenChange,
    client,
    workspaces,
    overview,
    onResolvePermission,
    onOpenSession,
}: WorkQueuePopoverProps) {
    const { t } = useT();
    const pendingPermissions = collectPendingPermissions(workspaces);
    const activeWorkCount =
        overview.state.groups.running.length + overview.state.groups.attention.length;
    const badgeCount = pendingPermissions.length + activeWorkCount;

    const triggerAriaLabel =
        badgeCount > 0 ? `${t("shell.workQueueTitle")} (${badgeCount})` : t("shell.workQueueTitle");

    return (
        <PopoverPanel
            open={open}
            onOpenChange={onOpenChange}
            className="ui-popover-panel--work-queue"
            title={t("shell.workQueueTitle")}
            keepOpenOnFocusLoss
            action={
                <IconButton
                    size="md"
                    onClick={overview.refresh}
                    disabled={overview.loading}
                    aria-label={t("work.refresh")}
                    title={t("work.refresh")}
                >
                    <RefreshCw
                        size={13}
                        className={overview.loading ? "spin" : undefined}
                        aria-hidden="true"
                    />
                </IconButton>
            }
            trigger={
                <button
                    type="button"
                    className={`topbar-pill-btn${badgeCount > 0 ? " is-active" : ""}`}
                    aria-label={triggerAriaLabel}
                    title={triggerAriaLabel}
                >
                    <Activity size={14} aria-hidden="true" />
                    <span className="topbar-pill-btn__label">{t("shell.workQueueTitle")}</span>
                    {badgeCount > 0 && (
                        <span className="topbar-pill-badge ui-tabular" aria-hidden="true">
                            {badgeCount > 99 ? "99+" : badgeCount}
                        </span>
                    )}
                </button>
            }
        >
            <div className="work-queue-popover">
                {pendingPermissions.length > 0 && (
                    <section className="work-queue-section">
                        <div className="work-queue-section__head">
                            <span>{t("shell.workQueueApprovals")}</span>
                            <Badge tone="accent" size="xs" tabular>
                                {pendingPermissions.length}
                            </Badge>
                        </div>
                        <ul className="pending-approvals-list">
                            {pendingPermissions.map(({ cwd, request }) => {
                                const sid = request.displaySessionId ?? request.sessionId;
                                const sessionLabel =
                                    workspaces[cwd]?.sessions.find((s) => s.id === sid)?.name ??
                                    sid.slice(0, 8);
                                return (
                                    <li key={`${cwd} ${request.requestId}`}>
                                        <CommandPermissionPrompt
                                            request={request}
                                            onResolve={(requestId, approved, scope) =>
                                                onResolvePermission(cwd, requestId, approved, scope)
                                            }
                                            className="pending-approval"
                                        >
                                            <div className="pending-approval-source">
                                                {t("session.pendingPermissionsFrom")}:{" "}
                                                {approvalWorkspaceLabel(cwd)} · {sessionLabel}
                                            </div>
                                        </CommandPermissionPrompt>
                                    </li>
                                );
                            })}
                        </ul>
                    </section>
                )}
                <section className="work-queue-section topbar-popover-embed">
                    <WorkPane
                        client={client}
                        overview={overview}
                        onOpenSession={(target) => {
                            onOpenChange(false);
                            onOpenSession(target);
                        }}
                    />
                </section>
            </div>
        </PopoverPanel>
    );
}
