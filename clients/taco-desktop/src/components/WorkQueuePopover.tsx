/**
 * WorkQueuePopover — unified topbar runtime popover combining:
 *  1. Pending shell command approvals across all open workspaces;
 *  2. Managed background Work ledger (subagent launches + scheduled job runs).
 *
 * Composes CommandPermissionPrompt + WorkPane inside ui/PopoverPanel so zero
 * approval or work-control logic is duplicated.
 */

import type { CommandPermissionScope, SessionTarget } from "@taco-ai/protocol";
import {
    BOT_CWD_PREFIX,
    buildWorkspaceNameMap,
    IM_CWD_PREFIX,
    parseImCwd,
} from "@taco-ai/protocol";
import { Activity, ArrowUpRight, CalendarClock, RefreshCw } from "lucide-react";
import type { UseWorkOverviewResult } from "../hooks/useWorkOverview";
import { useT } from "../i18n/useI18n";
import type { WorkspaceState } from "../lib/chat/workspaceReducer";
import type { TacoClient } from "../lib/clients/tacoClient";
import { lastSegment } from "../lib/workspaceStorage";
import { WorkPane } from "../views/WorkPane";
import { CommandPermissionPrompt } from "./CommandPermissionPrompt";
import { collectPendingPermissions, type PendingPermissionEntry } from "./PendingApprovalsPanel";
import { Badge } from "./ui/Badge";
import { Button } from "./ui/Button";
import { IconButton } from "./ui/IconButton";
import { PopoverPanel } from "./ui/PopoverPanel";

export interface WorkQueuePopoverProps {
    open: boolean;
    onOpenChange: (open: boolean) => void;
    client: TacoClient;
    workspaces?: Readonly<Record<string, WorkspaceState>>;
    /** Pre-projected entries so memoized shells avoid depending on full `workspaces`. */
    pendingPermissions?: readonly PendingPermissionEntry[];
    /** Pre-projected workspace cwd keys paired with `pendingPermissions`. */
    workspaceCwds?: readonly string[];
    hiddenWorkspaceCwds?: ReadonlySet<string>;
    overview: UseWorkOverviewResult;
    onResolvePermission: (
        cwd: string,
        requestId: string,
        approved: boolean,
        scope: CommandPermissionScope,
    ) => void;
    onOpenSession: (target: SessionTarget) => void;
    onManageSchedules?: () => void;
}

function approvalWorkspaceLabel(cwd: string, nameMap: ReadonlyMap<string, string>): string {
    if (!cwd.startsWith(IM_CWD_PREFIX)) return nameMap.get(cwd) ?? lastSegment(cwd);
    return parseImCwd(cwd)?.channelId ?? cwd;
}

export function WorkQueuePopover({
    open,
    onOpenChange,
    client,
    workspaces,
    pendingPermissions: pendingPermissionsProp,
    workspaceCwds,
    hiddenWorkspaceCwds,
    overview,
    onResolvePermission,
    onOpenSession,
    onManageSchedules,
}: WorkQueuePopoverProps) {
    const { t } = useT();
    const pendingPermissions =
        pendingPermissionsProp ?? (workspaces ? collectPendingPermissions(workspaces) : []);
    const isLocalCwd = (cwd: string) =>
        !cwd.startsWith(IM_CWD_PREFIX) && !cwd.startsWith(BOT_CWD_PREFIX);
    const knownCwds = workspaceCwds ?? (workspaces ? Object.keys(workspaces) : []);
    const nameMap = buildWorkspaceNameMap([
        ...knownCwds.filter((cwd) => isLocalCwd(cwd) && !hiddenWorkspaceCwds?.has(cwd)),
        ...pendingPermissions.map((entry) => entry.cwd).filter(isLocalCwd),
    ]);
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
                            {pendingPermissions.map(
                                ({ cwd, request, sessionLabel: givenLabel }) => {
                                    const sid = request.displaySessionId ?? request.sessionId;
                                    const sessionLabel =
                                        givenLabel ??
                                        workspaces?.[cwd]?.sessions.find((s) => s.id === sid)
                                            ?.name ??
                                        sid.slice(0, 8);
                                    return (
                                        <li key={`${cwd} ${request.requestId}`}>
                                            <CommandPermissionPrompt
                                                request={request}
                                                onResolve={(requestId, approved, scope) =>
                                                    onResolvePermission(
                                                        cwd,
                                                        requestId,
                                                        approved,
                                                        scope,
                                                    )
                                                }
                                                className="pending-approval"
                                            >
                                                <button
                                                    type="button"
                                                    className="pending-approval-source pending-approval-source--link"
                                                    title={t("shell.workQueueJumpToSession")}
                                                    onClick={() => {
                                                        onOpenChange(false);
                                                        onOpenSession({
                                                            workspace: cwd,
                                                            sessionId: sid,
                                                        });
                                                    }}
                                                >
                                                    <span>
                                                        {t("session.pendingPermissionsFrom")}:{" "}
                                                        {approvalWorkspaceLabel(cwd, nameMap)} ·{" "}
                                                        {sessionLabel}
                                                    </span>
                                                    <ArrowUpRight size={12} aria-hidden="true" />
                                                </button>
                                            </CommandPermissionPrompt>
                                        </li>
                                    );
                                },
                            )}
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
                {onManageSchedules ? (
                    <div className="work-queue-footer">
                        <Button
                            size="sm"
                            variant="ghost"
                            onClick={() => {
                                onOpenChange(false);
                                onManageSchedules();
                            }}
                        >
                            <CalendarClock size={13} aria-hidden="true" />
                            {t("schedules.manageSchedules")}
                        </Button>
                    </div>
                ) : null}
            </div>
        </PopoverPanel>
    );
}
