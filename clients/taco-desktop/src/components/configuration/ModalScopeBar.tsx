/**
 * ModalScopeBar — top control strip for Group 1 scoped capability sections
 * inside ConfigModal (Agents, Skills, Memory, Tools).
 *
 * Hosts:
 *  - Internal decoupled 3-state SegmentedControl (never mutates outer chat);
 *  - Pill target Select (hidden on `tools + workspace`, replaced by a clear
 *    workspace-uniform note and quick jumps to permissions / MCP / plugins);
 *  - "Granted dirs" shortcut for the current target;
 *  - Decoupled divergence indicator + one-click "Sync with outer" button.
 */

import { Link2, RefreshCw } from "lucide-react";
import { useMemo } from "react";
import type { ConfigModalSection } from "../../hooks/useConfigModalState";
import type { ConfigurationTargetOption } from "../../hooks/useConfigurationScope";
import { useT } from "../../i18n/useI18n";
import type { WorkspaceMode } from "../../lib/conversationMode";
import { Button } from "../ui/Button";
import { SegmentedControl, type SegmentedOption } from "../ui/SegmentedControl";
import { Select } from "../ui/Select";

export interface ModalScopeBarProps {
    section: ConfigModalSection;
    modalMode: WorkspaceMode;
    onModeChange: (mode: WorkspaceMode) => void;
    targetCwd: string | undefined;
    targetOptions: readonly ConfigurationTargetOption[];
    onTargetChange: (cwd: string) => void;
    targetsLoading?: boolean;
    targetsError?: string | null;
    onRetryTargets?: () => void;
    isDiverged: boolean;
    outerTargetLabel: string;
    onSyncWithOuter: () => void;
    onManageAssociations?: (cwd: string) => void;
    onJumpSection: (section: ConfigModalSection) => void;
}

export function ModalScopeBar({
    section,
    modalMode,
    onModeChange,
    targetCwd,
    targetOptions,
    onTargetChange,
    targetsLoading = false,
    targetsError = null,
    onRetryTargets,
    isDiverged,
    outerTargetLabel,
    onSyncWithOuter,
    onManageAssociations,
    onJumpSection,
}: ModalScopeBarProps) {
    const { t } = useT();
    const isWorkspaceTools = section === "tools" && modalMode === "workspace";

    const modeOptions = useMemo<readonly SegmentedOption<WorkspaceMode>[]>(
        () => [
            {
                value: "workspace",
                label: t("workspaceMode.workspace"),
                dotTone: "workspace",
            },
            {
                value: "im",
                label: t("workspaceMode.im"),
                dotTone: "im",
            },
            {
                value: "bot",
                label: t("workspaceMode.bot"),
                dotTone: "bot",
            },
        ],
        [t],
    );

    const selectOptions = useMemo(
        () =>
            targetOptions.map((option) => ({
                value: option.value,
                label: targetOptions.some(
                    (other) => other.value !== option.value && other.label === option.label,
                )
                    ? `${option.label} · ${option.detail}`
                    : option.label,
                badge: option.badge ?? option.channelId,
            })),
        [targetOptions],
    );

    return (
        <div className={`modal-scope-bar${isDiverged ? " modal-scope-bar--diverged" : ""}`}>
            <div className="modal-scope-bar__controls">
                <SegmentedControl
                    label={t("workspaceMode.label")}
                    value={modalMode}
                    options={modeOptions}
                    onValueChange={onModeChange}
                />

                {isWorkspaceTools ? (
                    <div className="modal-scope-bar__ws-tools">
                        <span className="modal-scope-bar__note">
                            {t("configModal.toolsWorkspaceNote")}
                        </span>
                        <div className="modal-scope-bar__jumps">
                            <Button
                                size="sm"
                                variant="ghost"
                                onClick={() => onJumpSection("permissions")}
                            >
                                {t("configModal.toolsJumpPermissions")}
                            </Button>
                            <Button size="sm" variant="ghost" onClick={() => onJumpSection("mcp")}>
                                {t("configModal.toolsJumpMcp")}
                            </Button>
                            <Button
                                size="sm"
                                variant="ghost"
                                onClick={() => onJumpSection("plugins")}
                            >
                                {t("configModal.toolsJumpPlugins")}
                            </Button>
                        </div>
                    </div>
                ) : (
                    <>
                        {targetOptions.length > 0 && targetCwd ? (
                            <Select
                                variant="pill"
                                value={targetCwd}
                                onValueChange={onTargetChange}
                                options={selectOptions}
                                label={t("configScope.targetLabel")}
                                className="modal-scope-bar__select"
                            />
                        ) : (
                            <span className="modal-scope-bar__empty" role="status">
                                {t(
                                    targetsLoading
                                        ? "conversationNav.loading"
                                        : targetsError
                                          ? "conversationNav.loadFailed"
                                          : modalMode === "im"
                                            ? "configScope.noChannel"
                                            : modalMode === "bot"
                                              ? "configScope.noBot"
                                              : "configScope.noTarget",
                                )}
                            </span>
                        )}

                        {targetsError && onRetryTargets && (
                            <Button
                                size="sm"
                                variant="ghost"
                                onClick={onRetryTargets}
                                disabled={targetsLoading}
                                title={targetsError}
                            >
                                {t("conversationNav.retry")}
                            </Button>
                        )}

                        {targetCwd && onManageAssociations && (
                            <Button
                                size="sm"
                                variant="default"
                                className="modal-scope-bar__assoc-btn"
                                onClick={() => onManageAssociations(targetCwd)}
                            >
                                <Link2 size={13} aria-hidden="true" />
                                {t("configModal.manageAssociations")}
                            </Button>
                        )}
                    </>
                )}
            </div>

            {isDiverged && (
                <div className="modal-scope-bar__diverged">
                    <span className="modal-scope-bar__pulse-dot" aria-hidden="true" />
                    <span className="modal-scope-bar__diverged-text">
                        {t("configModal.divergedNotice", { target: outerTargetLabel })}
                    </span>
                    <Button size="sm" variant="blue" onClick={onSyncWithOuter}>
                        <RefreshCw size={12} aria-hidden="true" />
                        {t("configModal.syncOuter")}
                    </Button>
                </div>
            )}
        </div>
    );
}
