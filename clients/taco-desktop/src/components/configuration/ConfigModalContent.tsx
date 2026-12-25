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
import type { ConfigModalSection, ConfigModalState } from "../../hooks/useConfigModalState";
import type { TacoClient } from "../../lib/clients/tacoClient";
import type { MemoryEditState } from "../../lib/memoryPaneTypes";
import { AppearanceTab } from "../settings/AppearanceTab";
import { CompactionTab } from "../settings/CompactionTab";
import { ContextTab } from "../settings/ContextTab";
import { DebugTab } from "../settings/DebugTab";
import { McpSection } from "../settings/McpSection";
import type { ModelOption } from "../settings/ModelPicker";
import { ModelTab } from "../settings/ModelTab";
import { PermissionsTab } from "../settings/PermissionsTab";
import { UpdatesTab } from "../settings/UpdatesTab";
import {
    ConfigurationAgentsController,
    ConfigurationChannelsController,
    ConfigurationMemoryController,
    ConfigurationPluginsController,
    ConfigurationSkillsController,
    ConfigurationToolsController,
} from "./ConfigurationControllers";
import { ConfigurationSchedulesController } from "./ConfigurationSchedulesController";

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
    onDirtyChange?: (state: MemoryEditState) => void;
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
                <ConfigurationAgentsController
                    {...scopedProps}
                    requestedScope={
                        modalState.focus?.section === "agents" ? modalState.focus.scope : undefined
                    }
                    requestedScopeKey={
                        modalState.focus?.section === "agents" ? modalState.focus.seq : undefined
                    }
                    requestedDir={
                        modalState.focus?.section === "agents" ? modalState.focus.dir : undefined
                    }
                />
            );
        case "skills":
            return (
                <ConfigurationSkillsController
                    {...scopedProps}
                    requestedScope={
                        modalState.focus?.section === "skills" ? modalState.focus.scope : undefined
                    }
                    requestedScopeKey={
                        modalState.focus?.section === "skills" ? modalState.focus.seq : undefined
                    }
                    requestedDir={
                        modalState.focus?.section === "skills" ? modalState.focus.dir : undefined
                    }
                />
            );
        case "memory":
            return (
                <ConfigurationMemoryController
                    {...scopedProps}
                    notify={notify}
                    onDirtyChange={onDirtyChange}
                />
            );
        case "tools":
            return (
                <ConfigurationToolsController
                    {...scopedProps}
                    onUpdateBot={onUpdateBot}
                    onJumpSection={modalState.setSection}
                />
            );
        case "mcp":
            return (
                <div className="config-modal-scroll-section">
                    <div className="config-modal-scroll-section__inner">
                        <McpSection client={client} onRestart={onRestartSidecar} />
                    </div>
                </div>
            );
        case "plugins":
            return (
                <ConfigurationPluginsController
                    hasRunningTasks={hasRunningTasks}
                    client={client}
                    activeCwd={activeCwd}
                    restartSidecar={onRestartSidecar}
                />
            );
        case "channels":
            return (
                <ConfigurationChannelsController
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
            );
        case "schedules":
            return (
                <ConfigurationSchedulesController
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
                        modalState.focus?.section === "schedules" ? modalState.focus.seq : undefined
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
