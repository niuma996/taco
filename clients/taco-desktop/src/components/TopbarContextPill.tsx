/**
 * TopbarContextPill — center topbar summary of the active outer target plus a
 * one-click shortcut to configure that target's capabilities. Pure presentational:
 * receives already-resolved display metadata from the shell.
 */

import { SlidersHorizontal } from "lucide-react";
import type { WorkspaceMode } from "../lib/conversationMode";

export interface TopbarContextPillProps {
    mode: WorkspaceMode;
    /** Primary target name (folder basename, channel/chat name, or bot/group name). */
    targetLabel: string;
    /** Optional compact secondary context (e.g. git branch, channel id, or @handle). */
    meta?: string;
    /** Label for the quick-config pill button next to the context chip. */
    actionLabel: string;
    /** Disable the quick-config action when no target is selected yet. */
    actionDisabled?: boolean;
    onOpenConfig: () => void;
}

export function TopbarContextPill({
    mode,
    targetLabel,
    meta,
    actionLabel,
    actionDisabled = false,
    onOpenConfig,
}: TopbarContextPillProps) {
    return (
        <div className="topbar-context">
            <div
                className="topbar-context-chip"
                title={meta ? `${targetLabel} · ${meta}` : targetLabel}
            >
                <span className={`ui-mode-dot ui-mode-dot--${mode}`} aria-hidden="true" />
                <span className="topbar-context-chip__label">{targetLabel}</span>
                {meta && <span className="topbar-context-chip__meta">{meta}</span>}
            </div>
            <button
                type="button"
                className="topbar-context-quick-btn"
                onClick={onOpenConfig}
                disabled={actionDisabled}
                title={actionLabel}
                aria-label={actionLabel}
            >
                <SlidersHorizontal size={13} aria-hidden="true" />
                <span className="topbar-context-quick-btn__label">{actionLabel}</span>
            </button>
        </div>
    );
}
