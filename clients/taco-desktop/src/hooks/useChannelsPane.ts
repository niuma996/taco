import type {
    ArtifactDeliveryPrerequisite,
    ChannelsBindCreds,
    ChannelsListResult,
    ImWorkspacePolicyPatch,
} from "@taco-ai/protocol";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useCallback, useEffect, useState } from "react";
import type { TacoClient } from "../lib/clients/tacoClient.ts";
import { refreshQueries, resourceQueryKey } from "../lib/queries/queryClient";
import { useAutoClearError } from "./primitives/useAutoClearError";

/** Manifest name for the WeCom channel. Mirror of the sidecar
 *  `CHANNEL_NAME_WECOM` constant — channels.* RPCs are addressed by
 *  manifest name in BUILTIN_CHANNEL_MANIFESTS, but the protocol package
 *  carries no channels-name mirror. Kept local to the desktop until a
 *  second non-QR channel needs the same branch. */
export const CHANNEL_NAME_WECOM = "wecom";

export interface UseChannelsPaneResult {
    channelsStatus: ChannelsListResult | null;
    channelsLoading: boolean;
    channelsError: string | null;
    /** channelId currently mid-request, so its row can disable its controls. */
    channelsSavingId: string | null;
    channelsInstallingId: string | null;
    bindChannel: (channelId: string, force?: boolean, creds?: ChannelsBindCreds) => Promise<void>;
    unbindChannel: (channelId: string) => Promise<void>;
    /** Reconnect using already-stored credentials. The only path back from a
     *  SDK that stopped retrying (e.g. WeCom's auth-failure budget) without
     *  forcing the user to retype the secret. */
    retryChannel: (channelId: string) => Promise<void>;
    installChannelSdk: (channelId: string) => Promise<void>;
    submitVerifyCode: (requestId: string, code: string) => Promise<boolean>;
    createChannel: (name: string) => Promise<void>;
    /** True once an instance was created; channels load statically at startup. */
    channelsPendingRestart: boolean;
    channelsRestarting: boolean;
    restartForChannels: () => Promise<void>;
    refreshChannels: () => Promise<void>;
    setChannelArtifactsEnabled: (channelId: string, enabled: boolean) => Promise<void>;
    enableArtifactPrerequisites: (
        channelId: string,
        missing: readonly ArtifactDeliveryPrerequisite[],
    ) => Promise<void>;
}

/** Loads channel status and drives bind / unbind / verify-code for the pane. */
export function useChannelsPane(
    client: TacoClient,
    active: boolean,
    activeCwd: string | undefined,
    restartSidecar: () => Promise<void>,
): UseChannelsPaneResult {
    const queryClient = useQueryClient();
    const enabled = active && Boolean(activeCwd);
    const [channelsSavingId, setChannelsSavingId] = useState<string | null>(null);
    const [channelsInstallingId, setChannelsInstallingId] = useState<string | null>(null);
    const [channelsPendingRestart, setChannelsPendingRestart] = useState(false);
    const [channelsRestarting, setChannelsRestarting] = useState(false);
    const { error: channelsError, fail: failWith, clearError } = useAutoClearError();

    const channelsQuery = useQuery({
        queryKey: resourceQueryKey(client, "channels"),
        enabled,
        retry: false,
        queryFn: ({ signal }) => {
            signal.throwIfAborted();
            return client.channelsList();
        },
    });

    useEffect(() => {
        if (enabled && channelsQuery.error) failWith(channelsQuery.error);
    }, [enabled, channelsQuery.error, failWith]);

    const refreshChannels = useCallback(async (): Promise<void> => {
        clearError();
        await refreshQueries(queryClient, { queryKey: resourceQueryKey(client, "channels") });
    }, [client, clearError, queryClient]);

    const bindChannel = useCallback(
        async (channelId: string, force?: boolean, creds?: ChannelsBindCreds): Promise<void> => {
            if (channelsInstallingId) return;
            setChannelsSavingId(channelId);
            clearError();
            try {
                // Resolves as soon as the flow starts; the QR code and every
                // later transition arrive via channel.status_changed. The
                // returned state is deliberately discarded — an awaiting_scan
                // push can land before this resolves, and writing the stale
                // `connecting` back would drop the QR code that just arrived.
                await client.channelsBind({ channelId, force, creds });
            } catch (e) {
                failWith(e);
            } finally {
                setChannelsSavingId(null);
            }
        },
        [client, clearError, failWith, channelsInstallingId],
    );

    const unbindChannel = useCallback(
        async (channelId: string): Promise<void> => {
            if (channelsInstallingId) return;
            setChannelsSavingId(channelId);
            clearError();
            try {
                await client.channelsUnbind({ channelId });
                await refreshChannels();
            } catch (e) {
                failWith(e);
            } finally {
                setChannelsSavingId(null);
            }
        },
        [client, clearError, refreshChannels, failWith, channelsInstallingId],
    );

    const retryChannel = useCallback(
        async (channelId: string): Promise<void> => {
            if (channelsInstallingId) return;
            setChannelsSavingId(channelId);
            clearError();
            try {
                await client.channelsRetry({ channelId });
            } catch (e) {
                failWith(e);
            } finally {
                setChannelsSavingId(null);
            }
        },
        [client, clearError, failWith, channelsInstallingId],
    );

    const createChannel = useCallback(
        async (name: string): Promise<void> => {
            if (channelsInstallingId) return;
            setChannelsSavingId(name);
            clearError();
            try {
                const { requiresRestart } = await client.channelsCreate({ name });
                if (requiresRestart) setChannelsPendingRestart(true);
                await refreshChannels();
            } catch (e) {
                failWith(e);
            } finally {
                setChannelsSavingId(null);
            }
        },
        [client, clearError, refreshChannels, failWith, channelsInstallingId],
    );

    const restartForChannels = useCallback(async (): Promise<void> => {
        if (channelsInstallingId) return;
        setChannelsRestarting(true);
        clearError();
        try {
            await restartSidecar();
            setChannelsPendingRestart(false);
            await refreshChannels();
        } catch (e) {
            failWith(e);
        } finally {
            setChannelsRestarting(false);
        }
    }, [restartSidecar, refreshChannels, failWith, clearError, channelsInstallingId]);

    const installChannelSdk = useCallback(
        async (channelId: string): Promise<void> => {
            if (channelsInstallingId || channelsSavingId || channelsRestarting) return;
            setChannelsInstallingId(channelId);
            clearError();
            try {
                await client.channelsInstallSdk({ channelId });
                await restartSidecar();
                setChannelsPendingRestart(false);
                await refreshChannels();
            } catch (e) {
                failWith(e);
            } finally {
                setChannelsInstallingId(null);
            }
        },
        [
            client,
            restartSidecar,
            refreshChannels,
            clearError,
            failWith,
            channelsInstallingId,
            channelsSavingId,
            channelsRestarting,
        ],
    );

    const submitVerifyCode = useCallback(
        async (requestId: string, code: string): Promise<boolean> => {
            clearError();
            try {
                const { accepted } = await client.channelsSubmitVerifyCode({ requestId, code });
                return accepted;
            } catch (e) {
                failWith(e);
                return false;
            }
        },
        [client, clearError, failWith],
    );

    const setChannelArtifactsEnabled = useCallback(
        async (channelId: string, enabled: boolean): Promise<void> => {
            if (channelsInstallingId || channelsRestarting) return;
            setChannelsSavingId(channelId);
            clearError();
            try {
                await client.channelsSetArtifactDelivery({ channelId, enabled });
                await refreshChannels();
            } catch (e) {
                failWith(e);
            } finally {
                setChannelsSavingId(null);
            }
        },
        [client, channelsInstallingId, channelsRestarting, clearError, failWith, refreshChannels],
    );

    const enableArtifactPrerequisites = useCallback(
        async (
            channelId: string,
            missing: readonly ArtifactDeliveryPrerequisite[],
        ): Promise<void> => {
            if (channelsInstallingId || channelsRestarting || missing.length === 0) return;
            const patch: ImWorkspacePolicyPatch = {};
            if (missing.includes("fsTools")) patch.tools = { fsTools: "allow" };
            if (missing.includes("perChat")) patch.executionDir = { mode: "per-chat" };
            setChannelsSavingId(channelId);
            clearError();
            try {
                await client.imPolicySetChannelDefault({ channelId, patch });
                await refreshChannels();
            } catch (e) {
                failWith(e);
            } finally {
                setChannelsSavingId(null);
            }
        },
        [client, channelsInstallingId, channelsRestarting, clearError, failWith, refreshChannels],
    );

    return {
        channelsStatus: channelsQuery.data ?? null,
        channelsLoading: channelsQuery.isFetching,
        channelsError,
        channelsSavingId,
        channelsInstallingId,
        bindChannel,
        unbindChannel,
        retryChannel,
        installChannelSdk,
        submitVerifyCode,
        createChannel,
        channelsPendingRestart,
        channelsRestarting,
        restartForChannels,
        refreshChannels,
        setChannelArtifactsEnabled,
        enableArtifactPrerequisites,
    };
}
