/**
 * SessionInfo — top ChatPane session bar: workspace context, status/title (truncating), details icon (full id/copy/created/log), task and file-tree toggles pinned right.
 * New-chat button matches the right-side icon cluster; metadata lives behind one details icon so bar keeps one line.
 * Open folder… workspace switcher stays in WorkspacePicker dropdown (workspace-level action, not session-level).
 */

import * as Popover from "@radix-ui/react-popover";
import { openUrl, revealItemInDir } from "@tauri-apps/plugin-opener";
import {
    Bookmark,
    Check,
    Copy,
    FileText,
    FolderOpen,
    FolderTree,
    Info,
    ListTodo,
    MessageSquarePlus,
    PanelRight,
    UsersRoundCollaboration,
} from "lucide-react";
import type { ReactNode } from "react";
import { useNow } from "../hooks/useNow";
import type { WorkspaceState } from "../hooks/useWorkspaces";
import { useT, useUiLanguage } from "../i18n/useI18n";
import { fileUrl } from "../lib/fileUrl";
import { formatRelativeTime } from "../lib/relativeTime";
import { Divider } from "./ui/Divider";
import { BAR_ICON, IconButton } from "./ui/IconButton";
import { Tooltip } from "./ui/Tooltip";

export function SessionInfo({
    ws,
    onCopy,
    copiedSessionId,
    onToggleFiles,
    filesOpen,
    onToggleCheckpoints,
    checkpointsOpen,
    onToggleTasks,
    tasksOpen,
    onToggleSubagents,
    subagentsOpen,
    subagentDot,
    onToggleBotConfig,
    botConfigOpen,
    onNewSession,
    newSessionDisabled,
    isIm,
    workspaceContext,
}: {
    ws: WorkspaceState | undefined;
    onCopy: (sid: string) => void;
    copiedSessionId: string | null;
    /** Show / hide the file-tree drawer. */
    onToggleFiles?: () => void;
    filesOpen?: boolean;
    /** Show / hide the session checkpoints drawer. */
    onToggleCheckpoints?: () => void;
    checkpointsOpen?: boolean;
    /** Show / hide the task panel. */
    onToggleTasks?: () => void;
    tasksOpen?: boolean;
    /** Show / hide the subagent panel. */
    onToggleSubagents?: () => void;
    subagentsOpen?: boolean;
    /** none = hide the dot, idle = all terminal, active = at least one running. */
    subagentDot?: "none" | "idle" | "active";
    /** Show / hide the Bot right-side configuration drawer (only in `bot://` DMs). */
    onToggleBotConfig?: () => void;
    botConfigOpen?: boolean;
    /** Start a new session — same action as the topbar "new chat" chip. */
    onNewSession?: () => void;
    newSessionDisabled?: boolean;
    /** IM conversations have no filesystem; suppress the file-tree button only. */
    isIm?: boolean;
    /** Current workspace/channel identity, owned by ChatWorkspaceContext. */
    workspaceContext?: ReactNode;
}) {
    const { t } = useT();
    const lng = useUiLanguage();
    const nowMs = useNow();
    const activeId = ws?.activeSession;
    const activeMeta = activeId ? ws?.sessions.find((s) => s.id === activeId) : undefined;
    const isRunning = Boolean(activeId ? ws?.sessionStatesById[activeId]?.pending : false);
    // Task-awareness dot on the task-panel button (panel closed only):
    // accent while any task is unfinished (pending / in_progress), dim when
    // the session has task artifacts but all are terminal — the sidecar moves
    // fully-finished lists into history, so "active" alone can't see them.
    const taskSnapshot = activeId ? ws?.sessionStatesById[activeId]?.taskSnapshot : undefined;
    const hasUnfinishedTasks = Boolean(
        taskSnapshot?.active?.tasks.some(
            (task) => task.status === "pending" || task.status === "in_progress",
        ),
    );
    const hasAnyTasks = Boolean(
        taskSnapshot && (taskSnapshot.active || taskSnapshot.history.length),
    );
    // File-tree drawer toggle. Suppressed for IM conversations (no filesystem
    // to browse). Independent of session state — it browses the workspace, so
    // it also renders in the no-active-session (new chat) state. aria-pressed
    // mirrors tasks so the two right-side icons track their panel state.
    const filesButton = onToggleFiles && !isIm && (
        <button
            type="button"
            className="session-info-files"
            title={t("files.buttonLabel")}
            aria-label={t("files.buttonLabel")}
            aria-pressed={filesOpen ?? false}
            onClick={() => onToggleFiles()}
        >
            <FolderTree {...BAR_ICON} />
        </button>
    );
    const checkpointsButton = onToggleCheckpoints && !isIm && (
        <button
            type="button"
            className="session-info-files"
            title={t("checkpoints.title")}
            aria-label={t("checkpoints.title")}
            aria-pressed={checkpointsOpen ?? false}
            onClick={() => onToggleCheckpoints()}
        >
            <Bookmark {...BAR_ICON} />
        </button>
    );
    const botConfigButton = onToggleBotConfig && (
        <button
            type="button"
            className="session-info-files"
            title={t("bots.drawerToggleLabel")}
            aria-label={t("bots.drawerToggleLabel")}
            aria-pressed={botConfigOpen ?? false}
            onClick={() => onToggleBotConfig()}
        >
            <PanelRight {...BAR_ICON} />
        </button>
    );
    if (!activeId) {
        return (
            <div className="session-info empty">
                {workspaceContext}
                {filesButton}
                {botConfigButton}
            </div>
        );
    }
    const statusKey = isRunning ? "session.status.running" : "session.status.idle";
    const filePath = activeMeta?.filePath;
    const openLog = async () => {
        // Try system default app first; fall back to revealing in file manager.
        if (!filePath) return;
        try {
            await openUrl(fileUrl(filePath));
        } catch {
            try {
                await revealItemInDir(filePath);
            } catch (err) {
                console.error("[taco] open log file failed", err);
            }
        }
    };
    const revealLogDir = async () => {
        if (!filePath) return;
        try {
            await revealItemInDir(filePath);
        } catch (err) {
            console.error("[taco] reveal log file failed", err);
        }
    };
    return (
        <div className="session-info">
            {workspaceContext}
            {/* Status leads the metadata block: the dot reads as the session's
                live signal before its name. Never shrinks — the title
                truncates instead. */}
            <span className={`session-info-status ${isRunning ? "running" : "idle"}`}>
                <span className="session-status-dot" aria-hidden="true" />
                {t(statusKey)}
            </span>
            {/* Title is the bar's primary identifier: it grows into the free
                width and truncates with an ellipsis. Unnamed sessions fall
                back to the short id. */}
            {activeMeta?.name ? (
                <span className="session-info-title" title={activeMeta.name}>
                    {activeMeta.name}
                </span>
            ) : (
                <code className="session-info-id" title={activeId}>
                    {activeId.slice(0, 8)}
                </code>
            )}
            {/* Full id + copy / created-at / open log consolidated behind one
                icon. margin-left:auto fills the slot the created-time text used
                to hold: metadata stays left, the action cluster stays right. */}
            <Popover.Root>
                <Popover.Trigger asChild>
                    <button
                        type="button"
                        className="session-info-details"
                        title={t("session.details")}
                        aria-label={t("session.details")}
                    >
                        <Info {...BAR_ICON} />
                    </button>
                </Popover.Trigger>
                <Popover.Portal>
                    {/* The bar sits on the window's top edge, so "bottom" is the
                        only side with room — same placement as the notification bell. */}
                    <Popover.Content
                        className="session-info-popover"
                        side="bottom"
                        sideOffset={6}
                        align="end"
                        collisionPadding={8}
                    >
                        {/* Key-value rows: dim label on a fixed-width left column,
                            content after it — same grid for every row so the
                            popover reads as one table, not mixed styles. */}
                        <div className="session-info-popover__row">
                            <span className="session-info-popover__label">
                                {t("session.idLabel")}
                            </span>
                            <code className="session-info-popover__id" title={activeId}>
                                {activeId}
                            </code>
                            <IconButton
                                size="sm"
                                aria-label={t("session.copySessionId")}
                                data-state={copiedSessionId === activeId ? "copied" : undefined}
                                onClick={() => onCopy(activeId)}
                            >
                                {copiedSessionId === activeId ? (
                                    <Check size={13} aria-hidden="true" />
                                ) : (
                                    <Copy size={13} aria-hidden="true" />
                                )}
                            </IconButton>
                            {filePath && (
                                <>
                                    <IconButton
                                        size="sm"
                                        aria-label={t("session.openLog")}
                                        title={t("session.openLog")}
                                        onClick={() => void openLog()}
                                    >
                                        <FileText size={13} aria-hidden="true" />
                                    </IconButton>
                                    <IconButton
                                        size="sm"
                                        aria-label={t("session.openLogFolder")}
                                        title={t("session.openLogFolder")}
                                        onClick={() => void revealLogDir()}
                                    >
                                        <FolderOpen size={13} aria-hidden="true" />
                                    </IconButton>
                                </>
                            )}
                        </div>
                        {activeMeta?.createdAt && (
                            <div className="session-info-popover__row">
                                <span className="session-info-popover__label">
                                    {t("session.createdAtLabel")}
                                </span>
                                <span className="session-info-popover__value">
                                    {formatRelativeTime(activeMeta.createdAt, lng, nowMs)}
                                </span>
                            </div>
                        )}
                    </Popover.Content>
                </Popover.Portal>
            </Popover.Root>
            {onNewSession && (
                // Same action as the topbar "new chat" chip, duplicated here so
                // it's reachable without moving the cursor to the topbar. Sits
                // right of the session-info icon, inside the right-hand cluster.
                <Tooltip label={t("session.newInWorkspace")} side="bottom">
                    <button
                        type="button"
                        className="session-info-new"
                        onClick={onNewSession}
                        disabled={newSessionDisabled}
                        aria-label={t("session.newInWorkspace")}
                    >
                        <MessageSquarePlus {...BAR_ICON} />
                    </button>
                </Tooltip>
            )}
            {(onToggleSubagents ||
                onToggleTasks ||
                checkpointsButton ||
                filesButton ||
                botConfigButton) && <Divider orientation="vertical" />}
            {onToggleSubagents && (
                <button
                    type="button"
                    className="session-info-subagents"
                    title={t("session.subagentPanel")}
                    aria-label={t("session.subagentPanel")}
                    aria-pressed={subagentsOpen ?? false}
                    onClick={onToggleSubagents}
                >
                    <UsersRoundCollaboration {...BAR_ICON} />
                    {subagentDot !== undefined && subagentDot !== "none" && !subagentsOpen && (
                        <span
                            className={`session-info-tasks-dot${subagentDot === "active" ? " session-info-tasks-dot--active" : ""}`}
                            aria-hidden="true"
                        />
                    )}
                </button>
            )}
            {onToggleTasks && (
                <button
                    type="button"
                    className="session-info-tasks"
                    title={t("session.taskPanel")}
                    aria-label={t("session.taskPanel")}
                    aria-pressed={tasksOpen ?? false}
                    onClick={onToggleTasks}
                >
                    <ListTodo {...BAR_ICON} />
                    {hasAnyTasks && !tasksOpen && (
                        <span
                            className={`session-info-tasks-dot${hasUnfinishedTasks ? " session-info-tasks-dot--active" : ""}`}
                            aria-hidden="true"
                        />
                    )}
                </button>
            )}
            {checkpointsButton}
            {filesButton}
            {botConfigButton}
        </div>
    );
}
