/**
 * CheckpointsPopover — topbar runtime popover surfacing workspace restore points.
 * Composes PopoverPanel + CheckpointsPane so destructive restore confirmations,
 * conflict notifications, and session jumps reuse the exact existing flow.
 */

import { RefreshCw, RotateCcwClock } from "lucide-react";
import type { UseCheckpointsPaneResult } from "../hooks/useCheckpointsPane";
import { useT } from "../i18n/useI18n";
import type { SessionMeta } from "../lib/chat/workspaceReducer";
import { CheckpointsPane } from "../views/CheckpointsPane";
import { BAR_ICON, IconButton } from "./ui/IconButton";
import { PopoverPanel } from "./ui/PopoverPanel";

export interface CheckpointsPopoverProps {
    open: boolean;
    onOpenChange: (open: boolean) => void;
    checkpoints: UseCheckpointsPaneResult;
    hasActiveSession: boolean;
    activeSessionId?: string;
    sessions: SessionMeta[];
    onOpenSession: (sessionId: string) => void;
}

export function CheckpointsPopover({
    open,
    onOpenChange,
    checkpoints,
    hasActiveSession,
    activeSessionId,
    sessions,
    onOpenSession,
}: CheckpointsPopoverProps) {
    const { t } = useT();
    const count = checkpoints.data?.checkpoints.length ?? 0;

    return (
        <PopoverPanel
            open={open}
            onOpenChange={onOpenChange}
            className="ui-popover-panel--checkpoints"
            title={t("checkpoints.title")}
            action={
                <IconButton
                    size="md"
                    onClick={checkpoints.refresh}
                    disabled={checkpoints.loading}
                    aria-label={t("checkpoints.refresh")}
                    title={t("checkpoints.refresh")}
                >
                    <RefreshCw
                        size={13}
                        className={checkpoints.loading ? "spin" : undefined}
                        aria-hidden="true"
                    />
                </IconButton>
            }
            trigger={
                <IconButton
                    size="xl"
                    className="topbar-utility-btn"
                    aria-label={
                        count > 0
                            ? `${t("shell.checkpointsTrigger")} (${count})`
                            : t("shell.checkpointsTrigger")
                    }
                    title={t("shell.checkpointsTrigger")}
                >
                    <span className="topbar-utility-icon">
                        <RotateCcwClock {...BAR_ICON} />
                        {count > 0 && <span className="topbar-utility-dot" aria-hidden="true" />}
                    </span>
                </IconButton>
            }
        >
            <div className="topbar-popover-embed">
                <CheckpointsPane
                    data={checkpoints.data}
                    loading={checkpoints.loading}
                    error={checkpoints.error}
                    restoringId={checkpoints.restoringId}
                    refresh={checkpoints.refresh}
                    restore={checkpoints.restore}
                    hasActiveSession={hasActiveSession}
                    activeSessionId={activeSessionId}
                    sessions={sessions}
                    onOpenSession={(sessionId) => {
                        onOpenChange(false);
                        onOpenSession(sessionId);
                    }}
                />
            </div>
        </PopoverPanel>
    );
}
