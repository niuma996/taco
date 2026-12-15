import type { BotProfile, ImConversationEntry } from "@taco-ai/protocol";
import type { ReactNode } from "react";
import type { useConfigurationScope } from "../../hooks/useConfigurationScope";
import type { TacoClient } from "../../lib/clients/tacoClient";
import type { ConfigurationScope, ConfigurationScopeVariant } from "../../lib/configurationScope";
import type { WorkspaceMode } from "../../lib/conversationMode";
import { ConfigurationScopeBar, type ConfigurationScopeBarProps } from "../ConfigurationScopeBar";

export interface ConfigurationControllerProps {
    active?: boolean;
    client: TacoClient;
    mode: WorkspaceMode;
    activeCwd: string | undefined;
    workspaces: Record<string, unknown>;
    conversations: readonly ImConversationEntry[] | null;
    bots?: readonly BotProfile[];
    conversationsLoading: boolean;
    conversationsError: string | null;
    onRetryTargets: () => void;
    /**
     * A scope this pane should show.
     *
     * The associations dialog hands the pane a scope when the user opens a
     * granted directory from there.
     */
    requestedScope?: ConfigurationScope;
    /**
     * Identity of the request, so the pane can apply the same scope again when
     * the user re-opens it after picking another layer by hand.
     */
    requestedScopeKey?: number;
    /** The associated root the request selected, when opening that layer. */
    requestedDir?: string;
    /** When hosted inside ConfigModal, ModalScopeBar owns the target selector. */
    hideTargetSelector?: boolean;
}

interface ConfigurationPageLayoutProps
    extends Pick<
        ConfigurationControllerProps,
        | "mode"
        | "conversations"
        | "conversationsLoading"
        | "conversationsError"
        | "onRetryTargets"
        | "hideTargetSelector"
    > {
    variant: ConfigurationScopeVariant;
    configuration: ReturnType<typeof useConfigurationScope>;
    layerCounts?: ConfigurationScopeBarProps["layerCounts"];
    disabledLayerHints?: ConfigurationScopeBarProps["disabledLayerHints"];
    children: ReactNode;
}

export function ConfigurationPageLayout({
    variant,
    configuration,
    mode,
    conversations,
    conversationsLoading,
    conversationsError,
    onRetryTargets,
    hideTargetSelector = false,
    layerCounts,
    disabledLayerHints,
    children,
}: ConfigurationPageLayoutProps) {
    return (
        <div className="configuration-pane">
            <ConfigurationScopeBar
                variant={variant}
                {...configuration}
                hideTargetSelector={hideTargetSelector}
                onScopeChange={configuration.setScope}
                onTargetChange={configuration.setTargetCwd}
                targetsLoading={
                    mode === "im" &&
                    (conversationsLoading || (conversations === null && !conversationsError))
                }
                targetsError={mode === "im" ? conversationsError : null}
                onRetryTargets={onRetryTargets}
                layerCounts={layerCounts}
                disabledLayerHints={disabledLayerHints}
            />
            <div className="configuration-pane-body">{children}</div>
        </div>
    );
}
