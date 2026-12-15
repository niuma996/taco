/**
 * WorkspaceModeTabs — topbar 3-state chat switcher (Workspace / Channel / Bot).
 *
 * Built on ui/SegmentedControl with three-state identity dots (`workspace`,
 * `im`, `bot`) and a sliding pill thumb. Unlike the legacy ActivityRail layout,
 * the outer switcher is always active so the user can jump straight to any
 * conversation mode at any time; only the Channel segment soft-disables when
 * no IM credentials are configured.
 */

import { useMemo } from "react";
import { useT } from "../i18n/useI18n";
import type { WorkspaceMode } from "../lib/conversationMode";
import { SegmentedControl, type SegmentedOption } from "./ui/SegmentedControl";

export interface WorkspaceModeTabsProps {
    mode: WorkspaceMode;
    onModeChange: (mode: WorkspaceMode) => void;
    /** No channel has credentials stored, so the channel list would be empty. */
    imDisabled?: boolean;
    /** Why the channel segment is unusable; shown as a tooltip. */
    imDisabledReason?: string;
}

export function WorkspaceModeTabs({
    mode,
    onModeChange,
    imDisabled = false,
    imDisabledReason,
}: WorkspaceModeTabsProps) {
    const { t } = useT();
    const options = useMemo<readonly SegmentedOption<WorkspaceMode>[]>(() => {
        const wsLabel = t("workspaceMode.workspace");
        const imLabel = t("workspaceMode.im");
        const botLabel = t("workspaceMode.bot");
        return [
            {
                value: "workspace",
                label: wsLabel,
                dotTone: "workspace",
                title: wsLabel,
            },
            {
                value: "im",
                label: imLabel,
                dotTone: "im",
                softDisabled: imDisabled,
                tooltip: imDisabled ? imDisabledReason : undefined,
                ariaLabel:
                    imDisabled && imDisabledReason ? `${imLabel} — ${imDisabledReason}` : imLabel,
                title: imDisabled ? undefined : imLabel,
            },
            {
                value: "bot",
                label: botLabel,
                dotTone: "bot",
                title: botLabel,
            },
        ];
    }, [t, imDisabled, imDisabledReason]);

    return (
        <SegmentedControl
            label={t("workspaceMode.label")}
            value={mode}
            options={options}
            onValueChange={onModeChange}
            className="workspace-mode-tabs"
        />
    );
}
