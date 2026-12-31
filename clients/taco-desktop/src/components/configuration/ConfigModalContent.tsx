/**
 * ConfigModalContent — mounts the concrete feature view for each of the 13
 * sections inside ConfigModal, keeping App.tsx focused on top-level chat state.
 */

import type {
    BotProfile,
    BotsUpdateParams,
    ImConversationEntry,
    ProviderView,
} from "@taco-ai/protocol";
import { asWorkspaceId } from "@taco-ai/protocol";
import { lazy, Suspense } from "react";
import type { ConfigModalSection, ConfigModalState } from "../../hooks/useConfigModalState";
import type { TacoClient } from "../../lib/clients/tacoClient";
import type { ConfigSectionDirtyState } from "../../lib/memoryPaneTypes";
import { AppearanceTab } from "../settings/AppearanceTab";
import { CompactionTab } from "../settings/CompactionTab";
import { ContextTab } from "../settings/ContextTab";
import { DebugTab } from "../settings/DebugTab";
import type { ModelOption } from "../settings/ModelPicker";
import { ModelTab } from "../settings/ModelTab";
import { PermissionsTab } from "../settings/PermissionsTab";
import { UpdatesTab } from "../settings/UpdatesTab";

const LazyMcpSection = lazy(() =>
    import("../settings/McpSection").then((m) => ({ default: m.McpSection })),
);
const LazyConfigurationAgentsController = lazy(() =>
    import("./ConfigurationControllers").then((m) => ({
        default: m.ConfigurationAgentsController,
    })),
);
const LazyConfigurationSkillsController = lazy(() =>
    import("./ConfigurationControllers").then((m) => ({
        default: m.ConfigurationSkillsController,
    })),
);
const LazyConfigurationMemoryController = lazy(() =>
    import("./ConfigurationControllers").then((m) => ({
        default: m.ConfigurationMemoryController,
    })),
);
const LazyConfigurationToolsController = lazy(() =>
    import("./ConfigurationControllers").then((m) => ({
        default: m.ConfigurationToolsController,
    })),
);
const LazyConfigurationPluginsController = lazy(() =>
    import("./ConfigurationControllers").then((m) => ({
        default: m.ConfigurationPluginsController,
    })),
);
const LazyConfigurationChannelsController = lazy(() =>
    import("./ConfigurationControllers").then((m) => ({
        default: m.ConfigurationChannelsController,
    })),
);
const LazyConfigurationSchedulesController = lazy(() =>
    import("./ConfigurationSchedulesController").then((m) => ({
        default: m.ConfigurationSchedulesController,
    })),
);

export interface ConfigModalContentProps {
    section: ConfigModalSection;
    modalState: ConfigModalState;
    client: TacoClient;
    activeCwd: string;
    workspaces: Record<string, unknown>;
    conversations: ImConversationEntry[] | null;
    bots: readonly BotProfile[];
    conversationsLoading: boolean;
    conversationsError: string | null;
    conversationsUnread: number;
    hasRunningTasks: boolean;
    modelOptions: ModelOption[];
    classifierOptions?: ModelOption[];
    decisionProviders?: ProviderView[];
    updateAvailable: { version: string } | null;
    updateChecking: boolean;
    updateError: string | null;
    onCheckUpdate: () => void;
    onRefreshModels: () => void;
    onRetryTargets: () => void;
    onRestartSidecar: () => Promise<void>;
    onMarkConversationsSeen: () => void;
    onOpenConversation: (cwd: string, sessionId: string) => void;
    onOpenWorkSession: (workspace: string, sessionId: string) => void;
    onUpdateBot: (params: BotsUpdateParams) => Promise<unknown>;
    notify: (message: string) => void;
    onDirtyChange?: (state: ConfigSectionDirtyState) => void;
}

export function ConfigModalContent({
    section,
    modalState,
    client,
    activeCwd,
    workspaces,
    conversations,
    bots,
    conversationsLoading,
    conversationsError,
    conversationsUnread,
    hasRunningTasks,
    modelOptions,
    classifierOptions,
    decisionProviders,
    updateAvailable,
    updateChecking,
    updateError,
    onCheckUpdate,
    onRefreshModels,
    onRetryTargets,
    onRestartSidecar,
    onMarkConversationsSeen,
    onOpenConversation,
    onOpenWorkSession,
    onUpdateBot,
    notify,
    onDirtyChange,
}: ConfigModalContentProps) {
    const scopedProps = {
        client,
        mode: modalState.modalMode,
        activeCwd: modalState.effectiveTargetCwd,
        workspaces,
        conversations,
        bots,
        conversationsLoading,
        conversationsError,
        onRetryTargets,
        hideTargetSelector: true,
    };

    const workspaceId = activeCwd ? asWorkspaceId(activeCwd) : null;

    switch (section) {
        case "agents":
            return (
                <Suspense fallback={null}>
                    <LazyConfigurationAgentsController
                        {...scopedProps}
                        requestedScope={
                            modalState.focus?.section === "agents"
                                ? modalState.focus.scope
                                : undefined
                        }
                        requestedScopeKey={
                            modalState.focus?.section === "agents"
                                ? modalState.focus.seq
                                : undefined
                        }
                        requestedDir={
                            modalState.focus?.section === "agents"
                                ? modalState.focus.dir
                                : undefined
                        }
                    />
                </Suspense>
            );
        case "skills":
            return (
                <Suspense fallback={null}>
                    <LazyConfigurationSkillsController
                        {...scopedProps}
                        requestedScope={
                            modalState.focus?.section === "skills"
                                ? modalState.focus.scope
                                : undefined
                        }
                        requestedScopeKey={
                            modalState.focus?.section === "skills"
                                ? modalState.focus.seq
                                : undefined
                        }
                        requestedDir={
                            modalState.focus?.section === "skills"
                                ? modalState.focus.dir
                                : undefined
                        }
                    />
                </Suspense>
            );
        case "memory":
            return (
                <Suspense fallback={null}>
                    <LazyConfigurationMemoryController
                        {...scopedProps}
                        notify={notify}
                        onDirtyChange={onDirtyChange}
                    />
                </Suspense>
            );
        case "tools":
            return (
                <Suspense fallback={null}>
                    <LazyConfigurationToolsController
                        {...scopedProps}
                        onUpdateBot={onUpdateBot}
                        onJumpSection={modalState.setSection}
                    />
                </Suspense>
            );
        case "mcp":
            return (
                <div className="config-modal-scroll-section">
                    <div className="config-modal-scroll-section__inner">
                        <Suspense fallback={null}>
                            <LazyMcpSection client={client} onRestart={onRestartSidecar} />
                        </Suspense>
                    </div>
                </div>
            );
        case "plugins":
            return (
                <Suspense fallback={null}>
                    <LazyConfigurationPluginsController
                        hasRunningTasks={hasRunningTasks}
                        client={client}
                        activeCwd={activeCwd}
                        restartSidecar={onRestartSidecar}
                    />
                </Suspense>
            );
        case "channels":
            return (
                <Suspense fallback={null}>
                    <LazyConfigurationChannelsController
                        client={client}
                        activeCwd={activeCwd}
                        restartSidecar={onRestartSidecar}
                        conversations={conversations}
                        conversationsLoading={conversationsLoading}
                        conversationsError={conversationsError}
                        conversationsUnread={conversationsUnread}
                        markConversationsSeen={onMarkConversationsSeen}
                        onOpenConversation={onOpenConversation}
                    />
                </Suspense>
            );
        case "schedules":
            return (
                <Suspense fallback={null}>
                    <LazyConfigurationSchedulesController
                        client={client}
                        mode={modalState.modalMode}
                        targetCwd={modalState.effectiveTargetCwd}
                        workspaces={workspaces}
                        conversations={conversations}
                        bots={bots}
                        focusJobId={
                            modalState.focus?.section === "schedules"
                                ? modalState.focus.jobId
                                : undefined
                        }
                        focusSeq={
                            modalState.focus?.section === "schedules"
                                ? modalState.focus.seq
                                : undefined
                        }
                        focusOpenOverview={
                            modalState.focus?.section === "schedules"
                                ? modalState.focus.openOverview
                                : undefined
                        }
                        openModal={modalState.openModal}
                        canLocateTarget={modalState.canLocateTarget}
                        onOpenSession={onOpenWorkSession}
                        onJumpSection={modalState.setSection}
                    />
                </Suspense>
            );
        case "models":
            return (
                <div className="config-modal-scroll-section">
                    <div className="config-modal-scroll-section__inner">
                        <ModelTab
                            options={modelOptions}
                            client={client}
                            workspace={workspaceId}
                            onRefreshModels={onRefreshModels}
                            onDirtyChange={onDirtyChange}
                        />
                    </div>
                </div>
            );
        case "context":
            return (
                <div className="config-modal-scroll-section">
                    <div className="config-modal-scroll-section__inner">
                        <ContextTab client={client} />
                        <CompactionTab client={client} />
                    </div>
                </div>
            );
        case "permissions":
            return (
                <div className="config-modal-scroll-section">
                    <div className="config-modal-scroll-section__inner">
                        <PermissionsTab
                            client={client}
                            classifierOptions={classifierOptions}
                            decisionProviders={decisionProviders}
                            onRefreshModels={onRefreshModels}
                        />
                    </div>
                </div>
            );
        case "appearance":
            return (
                <div className="config-modal-scroll-section">
                    <div className="config-modal-scroll-section__inner">
                        <AppearanceTab client={client} workspace={workspaceId} />
                    </div>
                </div>
            );
        case "debug":
            return (
                <div className="config-modal-scroll-section">
                    <div className="config-modal-scroll-section__inner">
                        <UpdatesTab
                            client={client}
                            updateAvailable={updateAvailable}
                            checking={updateChecking}
                            lastError={updateError}
                            onCheck={onCheckUpdate}
                            onRestart={onRestartSidecar}
                        />
                        <DebugTab onRestart={onRestartSidecar} />
                    </div>
                </div>
            );
    }
}
