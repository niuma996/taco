import type { BotsUpdateParams, ImConversationEntry } from "@taco-ai/protocol";
import { IM_CWD_PREFIX } from "@taco-ai/protocol";
import { useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { useAgentsPane } from "../../hooks/useAgentsPane";
import { useChannelsPane } from "../../hooks/useChannelsPane";
import type { ConfigModalSection } from "../../hooks/useConfigModalState";
import { useConfigurationScope } from "../../hooks/useConfigurationScope";
import { useMemoryPane } from "../../hooks/useMemoryPane";
import { usePluginsPane } from "../../hooks/usePluginsPane";
import { useSkillsPane } from "../../hooks/useSkillsPane";
import { useToolsPane } from "../../hooks/useToolsPane";
import { useWorktrees } from "../../hooks/useWorktrees";
import { useT } from "../../i18n/useI18n";
import type { TacoClient } from "../../lib/clients/tacoClient";
import { prioritizeAssociatedDir } from "../../lib/configurationScope";
import type { MemoryEditState } from "../../lib/memoryPaneTypes";
import { refreshQueries, resourceQueryKey } from "../../lib/queries/queryClient";
import { isLinkedWorktree, mainWorktreePath } from "../../lib/worktrees";
import { AgentsPane } from "../../views/AgentsPane";
import { ChannelsPane } from "../../views/ChannelsPane";
import { MemoryPane } from "../../views/MemoryPane";
import { PluginsPane } from "../../views/PluginsPane";
import { SkillsPane } from "../../views/SkillsPane";
import { ToolsPane } from "../../views/ToolsPane";
import { ChannelBindDialog } from "../ChannelBindDialog";
import {
    type ConfigurationControllerProps,
    ConfigurationPageLayout,
} from "./ConfigurationPageLayout";
import { ToolsDimensionPolicyBar } from "./ToolsDimensionPolicyBar";

function useWorktreeFallbackPath(
    client: TacoClient,
    active: boolean,
    targetCwd: string | undefined,
): string | undefined {
    const inventory = useWorktrees(client, targetCwd, active);
    if (!targetCwd || inventory.data?.status !== "repository") return undefined;
    if (!isLinkedWorktree(inventory.data)) return undefined;
    const main = mainWorktreePath(inventory.data);
    return main && main !== targetCwd ? main : undefined;
}

export function ConfigurationAgentsController(props: ConfigurationControllerProps) {
    const { active = true, client } = props;
    const configuration = useConfigurationScope({
        ...props,
        active,
        requestedScope: props.requestedScope,
        requestedScopeKey: props.requestedScopeKey,
        requestedDir: props.requestedDir,
    });
    const agents = useAgentsPane(
        client,
        active,
        configuration.targetCwd,
        configuration.scope,
        configuration.associatedDir,
    );
    const { t } = useT();
    const worktreeFallbackPath = useWorktreeFallbackPath(client, active, configuration.targetCwd);

    if (!active) return null;
    return (
        <ConfigurationPageLayout
            {...props}
            variant="catalog"
            configuration={configuration}
            layerCounts={agents.layerCounts}
            disabledLayerHints={
                agents.associatedDirs.length === 0
                    ? { associated: t("configScope.associatedUnavailable") }
                    : undefined
            }
        >
            <AgentsPane
                key={`${configuration.targetCwd}:${configuration.scope}:${configuration.associatedDir ?? "*"}`}
                agents={agents.agents}
                globalAgentTypes={agents.globalAgentTypes}
                editorScope={
                    !configuration.hasTarget
                        ? undefined
                        : configuration.scope === "global"
                          ? "global"
                          : configuration.scope === "associated"
                            ? "associated"
                            : configuration.scope === "workspace" &&
                                !configuration.targetCwd?.startsWith(IM_CWD_PREFIX)
                              ? "workspace"
                              : undefined
                }
                onGoToGlobalConfig={() => configuration.setScope("global")}
                error={agents.agentsError}
                selectedAgentType={agents.selectedAgentType ?? agents.agents[0]?.agentType ?? null}
                selectedAgentKey={agents.selectedAgentKey}
                onSelect={(type, key) => {
                    if (key) agents.setSelectedAgentKey(key);
                    else agents.setSelectedAgentType(type);
                }}
                content={agents.agentContent}
                contentLoading={agents.agentContentLoading}
                contentError={agents.agentContentError}
                saving={agents.agentSaving}
                hasProjectDir={
                    configuration.targetCwd !== undefined &&
                    !configuration.targetCwd.startsWith(IM_CWD_PREFIX)
                }
                imWorkspaceBlocked={
                    configuration.scope === "workspace" &&
                    Boolean(configuration.targetCwd?.startsWith(IM_CWD_PREFIX))
                }
                worktreeFallbackPath={worktreeFallbackPath}
                cwdChoices={agents.cwdChoices}
                associatedDirs={prioritizeAssociatedDir(
                    agents.associatedDirs,
                    configuration.associatedDir,
                )}
                codexRuntimeStatus={agents.codexRuntimeStatus}
                codexStatusLoading={agents.codexStatusLoading}
                codexInstalling={agents.codexInstalling}
                codexInstallError={agents.codexInstallError}
                onRefreshCodexRuntime={() => void agents.refreshCodexRuntime()}
                onInstallCodex={() => void agents.installCodexRuntime()}
                onSaveAgent={agents.saveAgent}
                onDeleteAgent={agents.deleteAgent}
            />
        </ConfigurationPageLayout>
    );
}

export interface ConfigurationChannelsControllerProps {
    active?: boolean;
    client: TacoClient;
    activeCwd: string | undefined;
    restartSidecar: () => Promise<void>;
    conversations: ImConversationEntry[] | null;
    conversationsLoading: boolean;
    conversationsError: string | null;
    conversationsUnread: number;
    markConversationsSeen: () => void;
    onOpenConversation: (cwd: string, sessionId: string) => void;
}

export function ConfigurationChannelsController(props: ConfigurationChannelsControllerProps) {
    const {
        active = true,
        client,
        activeCwd,
        restartSidecar,
        conversations,
        conversationsLoading,
        conversationsError,
        conversationsUnread,
        markConversationsSeen,
        onOpenConversation,
    } = props;
    const channels = useChannelsPane(client, active, activeCwd, restartSidecar);
    const [bindingChannelId, setBindingChannelId] = useState<string | null>(null);

    const findChannelType = (channelId: string) => {
        const entry = channels.channelsStatus?.configured.find(
            (channel) => channel.channelId === channelId,
        );
        if (!entry) return null;
        return channels.channelsStatus?.available.find((type) => type.name === entry.name) ?? null;
    };
    const isCredentialsChannel = (channelId: string): boolean =>
        findChannelType(channelId)?.bindMode === "credentials";
    const bindingChannel =
        channels.channelsStatus?.configured.find(
            (channel) => channel.channelId === bindingChannelId,
        ) ?? null;
    const bindingChannelType = bindingChannelId ? findChannelType(bindingChannelId) : null;

    return (
        <>
            {active && (
                <ChannelsPane
                    client={client}
                    status={channels.channelsStatus}
                    loading={channels.channelsLoading}
                    error={channels.channelsError}
                    savingId={channels.channelsSavingId}
                    installingId={channels.channelsInstallingId}
                    pendingRestart={channels.channelsPendingRestart}
                    restarting={channels.channelsRestarting}
                    onCreate={(name) => void channels.createChannel(name)}
                    onRestart={() => void channels.restartForChannels()}
                    onBind={(channelId) => {
                        setBindingChannelId(channelId);
                        if (!isCredentialsChannel(channelId)) void channels.bindChannel(channelId);
                    }}
                    onRebind={(channelId) => {
                        setBindingChannelId(channelId);
                        if (!isCredentialsChannel(channelId)) {
                            void channels.bindChannel(channelId, true);
                        }
                    }}
                    onRetry={(channelId) => void channels.retryChannel(channelId)}
                    onInstallSdk={(channelId) => void channels.installChannelSdk(channelId)}
                    onUnbind={(channelId) => void channels.unbindChannel(channelId)}
                    onSetArtifactsEnabled={(channelId, enabled) =>
                        void channels.setChannelArtifactsEnabled(channelId, enabled)
                    }
                    onEnableArtifactPrerequisites={(channelId, missing) =>
                        void channels.enableArtifactPrerequisites(channelId, missing)
                    }
                    conversations={conversations}
                    conversationsLoading={conversationsLoading}
                    conversationsError={conversationsError}
                    conversationsUnread={conversationsUnread}
                    markConversationsSeen={markConversationsSeen}
                    onOpenConversation={onOpenConversation}
                    activeCwd={activeCwd}
                />
            )}
            <ChannelBindDialog
                open={bindingChannelId !== null}
                channel={bindingChannel}
                channelType={bindingChannelType}
                error={channels.channelsError}
                onSubmitVerifyCode={channels.submitVerifyCode}
                onBindCreds={(creds) => {
                    if (bindingChannelId === null) return;
                    // Rebind must replace existing credentials instead of reusing the stored token.
                    const force = bindingChannel?.state === "connected";
                    void channels.bindChannel(bindingChannelId, force, creds);
                }}
                onCancel={() => setBindingChannelId(null)}
            />
        </>
    );
}

export interface ConfigurationMemoryControllerProps extends ConfigurationControllerProps {
    notify: (message: string) => void;
    onDirtyChange?: (state: MemoryEditState) => void;
}

export function ConfigurationMemoryController(props: ConfigurationMemoryControllerProps) {
    const { active = true, client, notify, onDirtyChange } = props;
    const { t } = useT();
    const configuration = useConfigurationScope({ ...props, active });
    const memory = useMemoryPane(client, active, configuration.targetCwd, t, notify);

    if (!active) return null;
    return (
        <ConfigurationPageLayout {...props} variant="target" configuration={configuration}>
            <MemoryPane
                data={memory.memoryData}
                loading={memory.memoryLoading}
                error={memory.memoryError}
                selectedId={memory.memorySelectedId}
                onSelect={memory.setMemorySelectedId}
                onSaveMemory={memory.handleSaveMemory}
                onDeleteTopic={memory.handleDeleteTopic}
                onRefresh={memory.loadMemory}
                saving={memory.memorySaving}
                target={configuration.targetCwd}
                onDirtyChange={onDirtyChange}
                dream={{
                    busy: memory.dreamBusy,
                    onRun: memory.handleDreamRun,
                    onApply: memory.handleDreamApply,
                    onDiscard: memory.handleDreamDiscard,
                    onUndo: memory.handleDreamUndo,
                    onRestoreTopic: memory.handleRestoreTopic,
                    onScheduleToggle: memory.handleDreamScheduleToggle,
                    dreamConfig: memory.dreamConfig,
                    onSaveConfig: memory.handleDreamConfigSave,
                }}
            />
        </ConfigurationPageLayout>
    );
}

export interface ConfigurationPluginsControllerProps {
    active?: boolean;
    client: TacoClient;
    activeCwd: string | undefined;
    restartSidecar: () => Promise<void>;
    hasRunningTasks?: boolean;
}

export function ConfigurationPluginsController({
    active = true,
    client,
    activeCwd,
    restartSidecar,
    hasRunningTasks,
}: ConfigurationPluginsControllerProps) {
    const queryClient = useQueryClient();
    const plugins = usePluginsPane(client, active, activeCwd, restartSidecar);

    if (!active) return null;
    return (
        <PluginsPane
            settings={{
                client,
                onSaved: () =>
                    refreshQueries(queryClient, { queryKey: resourceQueryKey(client, "plugins") }),
            }}
            status={plugins.extensionStatus}
            loading={plugins.extensionLoading}
            error={plugins.extensionError}
            saving={plugins.saving}
            savedRunToggle={plugins.savedRunToggle}
            savedToggle={plugins.savedToggle}
            toggleError={plugins.toggleError}
            hasRunningTasks={hasRunningTasks}
            onToggle={(name, nextDisabled) => void plugins.toggleExtension(name, nextDisabled)}
            pendingRestartCount={plugins.pendingRestartCount}
            restarting={plugins.extensionRestarting}
            onRestart={() => void plugins.restartForPlugins()}
        />
    );
}

export function ConfigurationSkillsController(props: ConfigurationControllerProps) {
    const { active = true, client } = props;
    const configuration = useConfigurationScope({
        ...props,
        active,
        requestedScope: props.requestedScope,
        requestedScopeKey: props.requestedScopeKey,
        requestedDir: props.requestedDir,
    });
    const skills = useSkillsPane(
        client,
        active,
        configuration.targetCwd,
        configuration.scope,
        configuration.associatedDir,
    );
    const { t } = useT();
    const worktreeFallbackPath = useWorktreeFallbackPath(client, active, configuration.targetCwd);

    if (!active) return null;
    return (
        <ConfigurationPageLayout
            {...props}
            variant="catalog"
            configuration={configuration}
            layerCounts={skills.layerCounts}
            disabledLayerHints={
                skills.associatedDirs.length === 0
                    ? { associated: t("configScope.associatedUnavailable") }
                    : undefined
            }
        >
            <SkillsPane
                key={`${configuration.targetCwd}:${configuration.scope}:${configuration.associatedDir ?? "*"}`}
                skills={skills.skills}
                totalCount={skills.totalCount}
                skillsError={skills.skillsError}
                query={skills.query}
                onQueryChange={skills.setQuery}
                diagnostics={skills.diagnostics}
                selectedName={skills.selectedSkillName ?? skills.skills[0]?.name ?? null}
                selectedSkillKey={skills.selectedSkillKey}
                onSelect={(name, key) => {
                    if (key) skills.setSelectedSkillKey(key);
                    else skills.setSelectedSkillName(name);
                }}
                content={skills.skillContent}
                frontmatter={skills.skillFrontmatter}
                body={skills.skillBody}
                layer={skills.skillLayer}
                contentEditable={skills.skillEditable}
                contentLoading={skills.skillContentLoading}
                contentError={skills.skillContentError}
                editorScope={
                    configuration.scope === "effective" || configuration.scope === "compat"
                        ? undefined
                        : configuration.scope
                }
                associatedDirs={prioritizeAssociatedDir(
                    skills.associatedDirs,
                    configuration.associatedDir,
                )}
                worktreeFallbackPath={worktreeFallbackPath}
                saving={skills.saving}
                onSaveSkill={skills.saveSkill}
                onDeleteSkill={skills.deleteSkill}
            />
        </ConfigurationPageLayout>
    );
}

export interface ConfigurationToolsControllerProps extends ConfigurationControllerProps {
    onUpdateBot?: (params: BotsUpdateParams) => Promise<unknown>;
    onJumpSection?: (section: ConfigModalSection) => void;
}

export function ConfigurationToolsController(props: ConfigurationToolsControllerProps) {
    const { active = true, client, onUpdateBot, onJumpSection } = props;
    const queryClient = useQueryClient();
    const configuration = useConfigurationScope({ ...props, active });
    const tools = useToolsPane(client, active, configuration.targetCwd);

    if (!active) return null;
    return (
        <ConfigurationPageLayout {...props} variant="target" configuration={configuration}>
            <ToolsDimensionPolicyBar
                client={client}
                mode={configuration.mode}
                targetCwd={configuration.targetCwd}
                bots={props.bots}
                onUpdateBot={onUpdateBot}
                onJumpSection={onJumpSection}
                onPolicyChanged={() => {
                    void refreshQueries(queryClient, {
                        queryKey: resourceQueryKey(client, "tools", configuration.targetCwd),
                    });
                }}
            />
            <ToolsPane tools={tools.tools} error={tools.error} />
        </ConfigurationPageLayout>
    );
}
