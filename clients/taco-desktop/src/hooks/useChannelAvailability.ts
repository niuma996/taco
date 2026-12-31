import { asWorkspaceId } from "@taco-ai/protocol";
import { useQuery } from "@tanstack/react-query";
import { useMemo } from "react";
import type { TacoClient } from "../lib/clients/tacoClient.ts";
import { resourceQueryKey } from "../lib/queries/queryClient.ts";
import { sidecarLogListenerReady } from "./useSidecarStream.ts";

export interface ChannelAvailability {
    /**
     * At least one channel instance has credentials stored. This — not the
     * length of the configured list — decides whether the channel mode is
     * usable: unbinding clears the credentials but leaves the instance in
     * the global config, so the list stays non-empty after an unbind.
     */
    canUseChannels: boolean;
    /** At least one channel instance is connected right now. */
    hasConnected: boolean;
    /** True once the channel list has been fetched successfully (errors stay unsettled). */
    settled: boolean;
}

/**
 * Channel availability for the whole app.
 *
 * Shares the "channels" query with the channels pane, so this costs no extra
 * RPC and the `channels.status_changed` push keeps both observers in sync.
 * A handshake that lands later refetches the cached list through the
 * app-wide query invalidation.
 */
export function useChannelAvailability(
    client: TacoClient,
    cwd: string | undefined,
): ChannelAvailability {
    const query = useQuery({
        queryKey: resourceQueryKey(client, "channels"),
        enabled: Boolean(cwd),
        retry: false,
        queryFn: async ({ signal }) => {
            signal.throwIfAborted();
            if (!cwd) throw new Error("channel availability needs a workspace");
            await sidecarLogListenerReady;
            signal.throwIfAborted();
            // The transport may not be up yet on a cold start; start() waits
            // for the handshake instead of failing the lookup.
            await client.start(asWorkspaceId(cwd));
            signal.throwIfAborted();
            return client.channelsList();
        },
    });

    const configured = query.data?.configured ?? [];
    const canUseChannels = configured.some((channel) => channel.configured);
    const hasConnected = configured.some((channel) => channel.state === "connected");
    const settled = query.isSuccess;
    return useMemo(
        () => ({ canUseChannels, hasConnected, settled }),
        [canUseChannels, hasConnected, settled],
    );
}
