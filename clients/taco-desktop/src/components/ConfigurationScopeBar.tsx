import { Box, Folder, FolderInput, FolderSymlink, Globe2, Layers3 } from "lucide-react";
import { type ReactElement, useId } from "react";
import type { ConfigurationTargetOption } from "../hooks/useConfigurationScope";
import { useT } from "../i18n/useI18n";
import type { ConfigurationScope, ConfigurationScopeVariant } from "../lib/configurationScope";
import type { WorkspaceMode } from "../lib/conversationMode";
import { Button } from "./ui/Button";
import { Select } from "./ui/Select";
import { SourceTabsBar } from "./ui/SourceTabsBar";

export interface ConfigurationScopeBarProps {
    variant: ConfigurationScopeVariant;
    mode?: WorkspaceMode;
    targetsLoading?: boolean;
    targetsError?: string | null;
    onRetryTargets?: () => void;
    scope: ConfigurationScope;
    onScopeChange: (scope: ConfigurationScope) => void;
    /** When true, omit the target dropdown (owned externally by ModalScopeBar). */
    hideTargetSelector?: boolean;
    targetCwd: string | undefined;
    targetOptions: readonly ConfigurationTargetOption[];
    onTargetChange: (cwd: string) => void;
    layerCounts?: Partial<Record<ConfigurationScope, number>>;
    disabledLayerHints?: Partial<Record<ConfigurationScope, string>>;
}

const ICONS = {
    global: Globe2,
    workspace: Folder,
    associated: FolderSymlink,
    builtin: Box,
    effective: Layers3,
    compat: FolderInput,
};

/** The selected chat directory and its configuration layers are independent controls. */
export function ConfigurationScopeBar({
    variant,
    mode = "workspace",
    targetsLoading = false,
    targetsError,
    onRetryTargets,
    scope,
    onScopeChange,
    hideTargetSelector = false,
    targetCwd,
    targetOptions,
    onTargetChange,
    layerCounts,
    disabledLayerHints,
}: ConfigurationScopeBarProps): ReactElement | null {
    const { t } = useT();
    const descriptionId = useId();
    const scopes: ConfigurationScope[] =
        variant === "target"
            ? []
            : variant === "catalog"
              ? ["effective", "builtin", "global", "workspace", "associated", "compat"]
              : ["effective"];
    if (hideTargetSelector && scopes.length === 0) return null;
    const selectedTarget = targetOptions.find((option) => option.value === targetCwd);
    const hint =
        variant === "target"
            ? ""
            : variant === "runtime"
              ? "configScope.runtimeHint"
              : scope === "workspace" && selectedTarget?.kind === "channel"
                ? "configScope.channelDirectoryHint"
                : `configScope.${scope}Hint`;
    return (
        <div className="configuration-scope">
            {!hideTargetSelector && (
                <div className="configuration-scope-context" aria-busy={targetsLoading}>
                    {targetOptions.length > 0 && targetCwd ? (
                        <Select
                            value={targetCwd}
                            onValueChange={onTargetChange}
                            options={targetOptions.map((option) => ({
                                value: option.value,
                                label: targetOptions.some(
                                    (other) =>
                                        other.value !== option.value &&
                                        other.label === option.label,
                                )
                                    ? `${option.label} · ${option.detail}`
                                    : option.label,
                                badge:
                                    option.badge ??
                                    option.channelId ??
                                    t("workspaceMode.workspace"),
                            }))}
                            label={t("configScope.targetLabel")}
                            aria-describedby={scopes.length > 0 ? descriptionId : undefined}
                            className="configuration-scope-select"
                        />
                    ) : (
                        <span className="configuration-scope-empty" role="status">
                            {t(
                                targetsLoading
                                    ? "conversationNav.loading"
                                    : targetsError
                                      ? "conversationNav.loadFailed"
                                      : mode === "im"
                                        ? "configScope.noChannel"
                                        : mode === "bot"
                                          ? "configScope.noBot"
                                          : "configScope.noTarget",
                            )}
                        </span>
                    )}
                    {selectedTarget && (
                        <span className="configuration-scope-path" title={selectedTarget.detail}>
                            {selectedTarget.detail}
                        </span>
                    )}
                    {targetsError && onRetryTargets && (
                        <Button
                            size="sm"
                            variant="ghost"
                            className="configuration-scope-retry"
                            onClick={onRetryTargets}
                            disabled={targetsLoading}
                            title={targetsError}
                        >
                            {t("conversationNav.retry")}
                        </Button>
                    )}
                </div>
            )}
            {scopes.length > 0 ? (
                <SourceTabsBar
                    className="configuration-scope-source"
                    label={t("configScope.label")}
                    value={scope}
                    onValueChange={onScopeChange}
                    items={scopes.map((value) => {
                        const Icon = ICONS[value];
                        return {
                            value,
                            label: t(`configScope.${value}`),
                            icon: <Icon size={14} aria-hidden="true" />,
                            count: layerCounts?.[value],
                            disabled: disabledLayerHints?.[value] !== undefined,
                            disabledHint: disabledLayerHints?.[value],
                        };
                    })}
                    descriptionId={descriptionId}
                    description={
                        <>
                            {scope === "global" && (
                                <span className="configuration-scope-global">~/.taco</span>
                            )}
                            <span className="configuration-scope-hint">{t(hint)}</span>
                        </>
                    }
                />
            ) : null}
        </div>
    );
}
