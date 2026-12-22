/**
 * PendingApprovalsPanel — shell approvals still awaiting a decision, across
 * every open workspace.
 *
 * The tool card is not a reliable surface for these. A background spawn's card
 * reports `ok` from the moment it launches, and the user usually leaves the
 * session that spawned it long before the child asks to run something — so the
 * request would otherwise sit invisible until the broker times it out. The
 * same holds across workspaces: an IM chat or another project can block while
 * the user is looking elsewhere, so the list is not scoped to the active one.
 *
 * The panel hangs off the topbar like the notification bell, not off the
 * window centre: an approval is something the user checks between other
 * tasks, and a centred modal takes over the window to say so. Resolving one
 * request drops it from the list and leaves the rest on screen.
 */

import type { CommandPermissionRequest, CommandPermissionScope } from "@taco-ai/protocol";
import {
    BOT_CWD_PREFIX,
    buildWorkspaceNameMap,
    IM_CWD_PREFIX,
    parseImCwd,
} from "@taco-ai/protocol";
import { ShieldQuestionMark } from "lucide-react";
import { useT } from "../i18n/useI18n";
import type { WorkspaceState } from "../lib/chat/workspaceReducer";
import { lastSegment } from "../lib/workspaceStorage";
import { CommandPermissionPrompt } from "./CommandPermissionPrompt";
import { BAR_ICON, IconButton } from "./ui/IconButton";
import { PopoverPanel } from "./ui/PopoverPanel";

export interface PendingPermissionEntry {
    cwd: string;
    request: CommandPermissionRequest;
}

/** Flatten every workspace's pending table; resolution must target `cwd`. */
export function collectPendingPermissions(
    workspaces: Readonly<Record<string, WorkspaceState>>,
): PendingPermissionEntry[] {
    return Object.values(workspaces).flatMap((ws) =>
        Object.values(ws.pendingCommandPermissions).map((request) => ({ cwd: ws.cwd, request })),
    );
}

export function PendingApprovalsPanel({
    workspaces,
    hiddenWorkspaceCwds,
    onResolve,
}: {
    workspaces: Readonly<Record<string, WorkspaceState>>;
    hiddenWorkspaceCwds?: ReadonlySet<string>;
    onResolve: (
        cwd: string,
        requestId: string,
        approved: boolean,
        scope: CommandPermissionScope,
    ) => void;
}) {
    const { t } = useT();
    const entries = collectPendingPermissions(workspaces);
    const pending = entries.length > 0;
    const isLocalCwd = (cwd: string) =>
        !cwd.startsWith(IM_CWD_PREFIX) && !cwd.startsWith(BOT_CWD_PREFIX);
    const nameMap = buildWorkspaceNameMap([
        ...Object.keys(workspaces).filter(
            (cwd) => isLocalCwd(cwd) && !hiddenWorkspaceCwds?.has(cwd),
        ),
        ...entries.map((entry) => entry.cwd).filter(isLocalCwd),
    ]);
    return (
        <PopoverPanel
            className="ui-popover-panel--approvals"
            title={t("session.pendingPermissions")}
            keepOpenOnFocusLoss
            trigger={
                <IconButton
                    size="lg"
                    className={
                        pending
                            ? "workspace-approval-button workspace-approval-button--pending"
                            : "workspace-approval-button"
                    }
                    aria-label={t("session.pendingPermissions")}
                    title={t("session.pendingPermissions")}
                >
                    <span className="workspace-approval-button__icon">
                        <ShieldQuestionMark {...BAR_ICON} />
                        {pending && (
                            <span className="workspace-approval-button__count" aria-hidden="true">
                                {entries.length > 99 ? "99+" : entries.length}
                            </span>
                        )}
                    </span>
                </IconButton>
            }
        >
            {entries.length === 0 ? (
                <div className="ui-popover-panel__empty">
                    {t("session.pendingPermissionsEmpty")}
                </div>
            ) : (
                <ul className="pending-approvals-list">
                    {entries.map(({ cwd, request }) => (
                        <li key={`${cwd}${request.requestId}`}>
                            <CommandPermissionPrompt
                                request={request}
                                onResolve={(requestId, approved, scope) =>
                                    onResolve(cwd, requestId, approved, scope)
                                }
                                className="pending-approval"
                            >
                                {/* A subagent's approval blocks that child, not the
                                    visible session, and it may live in another
                                    workspace. Always name both origins. */}
                                <div className="pending-approval-source">
                                    {t("session.pendingPermissionsFrom")}:{" "}
                                    {workspaceLabel(cwd, nameMap)} ·{" "}
                                    {sessionLabel(request, workspaces[cwd])}
                                </div>
                            </CommandPermissionPrompt>
                        </li>
                    ))}
                </ul>
            )}
        </PopoverPanel>
    );
}

function workspaceLabel(cwd: string, nameMap: ReadonlyMap<string, string>): string {
    if (!cwd.startsWith(IM_CWD_PREFIX)) return nameMap.get(cwd) ?? lastSegment(cwd);
    return parseImCwd(cwd)?.channelId ?? cwd;
}

function sessionLabel(request: CommandPermissionRequest, ws: WorkspaceState | undefined): string {
    const sessionId = request.displaySessionId ?? request.sessionId;
    return ws?.sessions.find((session) => session.id === sessionId)?.name ?? sessionId.slice(0, 8);
}
