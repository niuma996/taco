import type { ImConversationEntry } from "@taco-ai/protocol";
import { useState } from "react";
import { useChannelsPane } from "../../hooks/useChannelsPane";
import type { TacoClient } from "../../lib/clients/tacoClient";
import { ChannelsPane } from "../../views/ChannelsPane";
import { ChannelBindDialog } from "../ChannelBindDialog";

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
