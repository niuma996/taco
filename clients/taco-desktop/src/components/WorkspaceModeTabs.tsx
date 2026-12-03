/**
 * WorkspaceModeTabs — the workspace / channel-chat switch in the topbar.
 *
 * Two equal-width segments. The selected one is a rounded, slightly raised
 * surface with a colour dot in front of its label — brand orange for the
 * workspace, accent blue for the channel chat. No underline and no track:
 * the pill is the whole chrome.
 *
 * Every segment carries the dot slot, visible or not, so both segments keep
 * the same length and the control never resizes when the selection moves.
 */

import { Fragment, type KeyboardEvent } from "react";
import { useT } from "../i18n/useI18n";
import type { WorkspaceMode } from "../lib/conversationMode";
import { Tooltip } from "./ui/Tooltip";

export interface WorkspaceModeTabsProps {
    mode: WorkspaceMode;
    onModeChange: (mode: WorkspaceMode) => void;
    /** No channel has credentials stored, so the channel list would be empty. */
    imDisabled?: boolean;
    /** Why the channel segment is unusable; shown as a tooltip. */
    imDisabledReason?: string;
    /** The whole switch is inert — the main area is showing a panel that has
     *  no use for the chat mode. */
    disabled?: boolean;
}

export function WorkspaceModeTabs({
    mode,
    onModeChange,
    imDisabled = false,
    imDisabledReason,
    disabled = false,
}: WorkspaceModeTabsProps) {
    const { t } = useT();
    const tabs: { value: WorkspaceMode; label: string }[] = [
        { value: "workspace", label: t("workspaceMode.workspace") },
        { value: "im", label: t("workspaceMode.im") },
    ];
    // Arrow keys move between the two segments, as a radio group does.
    const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
        if (disabled) return;
        if (e.key !== "ArrowLeft" && e.key !== "ArrowRight") return;
        e.preventDefault();
        const next = mode === "workspace" ? "im" : "workspace";
        if (next === "im" && imDisabled) return;
        onModeChange(next);
    };

    return (
        <div
            className="workspace-mode-tabs"
            role="radiogroup"
            aria-label={t("workspaceMode.label")}
            onKeyDown={onKeyDown}
        >
            {tabs.map(({ value, label }) => {
                const active = value === mode;
                // A disabled segment stays focusable and hoverable so the
                // reason can be announced and shown; the native `disabled`
                // attribute would swallow both.
                const segmentDisabled = disabled || (value === "im" && imDisabled);
                const tab = (
                    // biome-ignore lint/a11y/useSemanticElements: a two-segment switch styled as a pill; native radio inputs cannot carry the segment styling
                    <button
                        type="button"
                        role="radio"
                        aria-checked={active}
                        aria-disabled={segmentDisabled || undefined}
                        aria-label={
                            value === "im" && imDisabled && imDisabledReason
                                ? `${label} — ${imDisabledReason}`
                                : label
                        }
                        title={value === "im" && imDisabled ? undefined : label}
                        tabIndex={active ? 0 : -1}
                        data-disabled={segmentDisabled ? "true" : undefined}
                        className={`workspace-mode-tab workspace-mode-tab--${value}${active ? " workspace-mode-tab--active" : ""}`}
                        onClick={() => {
                            if (segmentDisabled) return;
                            onModeChange(value);
                        }}
                    >
                        {/* The dot slot is in the layout even when the segment
                            is not selected — an empty placeholder of the same
                            size — so the two segments keep one length. */}
                        <span className="workspace-mode-tab__dot" aria-hidden="true" />
                        <span className="workspace-mode-tab__label">{label}</span>
                    </button>
                );
                return (
                    <Fragment key={value}>
                        {value === "im" && imDisabled && imDisabledReason ? (
                            <Tooltip label={imDisabledReason} side="bottom">
                                {tab}
                            </Tooltip>
                        ) : (
                            tab
                        )}
                    </Fragment>
                );
            })}
        </div>
    );
}
