/**
 * useImPolicy — load + edit IM workspace policy for a single channel/chat.
 *
 * The query is keyed by `(channelId, peerId, chatId)` and invalidated by
 * `im.policy_changed` pushes via React Query so open dialogs stay in sync.
 */
import type { ImPolicyGetResult, ImRoute, ImWorkspacePolicyPatch } from "@taco-ai/protocol";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useCallback, useEffect, useState } from "react";
import type { TacoClient } from "../lib/clients/tacoClient.ts";
import { invalidateImPolicyQueries, resourceQueryKey } from "../lib/queries/queryClient";
import { useAutoClearError } from "./primitives/useAutoClearError";

export interface ImPolicyScope {
    channelId: string;
    peerId?: string;
    chatId?: string;
}

export interface UseImPolicyResult {
    data: ImPolicyGetResult | null;
    loading: boolean;
    saving: boolean;
    error: string | null;
    saveChannelDefault: (channelId: string, patch: ImWorkspacePolicyPatch) => Promise<boolean>;
    saveChatOverride: (route: ImRoute, patch: ImWorkspacePolicyPatch) => Promise<boolean>;
    clearChatOverride: (route: ImRoute) => Promise<boolean>;
    /** Drop a single chat override by its raw chats-map key. Used by the
     *  channel-level dialog to clear orphan overrides (the conversation
     *  is no longer routed, so the route cannot be reconstructed). */
    clearChatOverrideByKey: (channelId: string, key: string) => Promise<boolean>;
}

export function useImPolicy(
    client: TacoClient,
    scope: ImPolicyScope | null,
    enabled = true,
): UseImPolicyResult {
    const queryClient = useQueryClient();
    const [saving, setSaving] = useState(false);
    const { error, fail: failWith } = useAutoClearError();

    const queryEnabled = enabled && Boolean(scope?.channelId);
    const policyQuery = useQuery({
        queryKey: resourceQueryKey(
            client,
            "im-policy",
            scope?.channelId,
            scope?.peerId ?? "",
            scope?.chatId ?? "",
        ),
        enabled: queryEnabled,
        retry: false,
        queryFn: ({ signal }) => {
            signal.throwIfAborted();
            return client.imPolicyGet({
                channelId: scope?.channelId as string,
                peerId: scope?.peerId,
                chatId: scope?.chatId,
            });
        },
    });

    useEffect(() => {
        if (queryEnabled && policyQuery.error) failWith(policyQuery.error);
    }, [queryEnabled, policyQuery.error, failWith]);

    const runSave = useCallback(
        async (channelId: string, write: () => Promise<unknown>): Promise<boolean> => {
            setSaving(true);
            try {
                await write();
                await invalidateImPolicyQueries(queryClient, client, channelId);
                return true;
            } catch (e) {
                failWith(e);
                return false;
            } finally {
                setSaving(false);
            }
        },
        [client, failWith, queryClient],
    );

    const saveChannelDefault = useCallback(
        (channelId: string, patch: ImWorkspacePolicyPatch) =>
            runSave(channelId, () => client.imPolicySetChannelDefault({ channelId, patch })),
        [client, runSave],
    );

    const saveChatOverride = useCallback(
        (route: ImRoute, patch: ImWorkspacePolicyPatch) =>
            runSave(route.channelId, () => client.imPolicySetChatOverride({ ...route, patch })),
        [client, runSave],
    );

    const clearChatOverride = useCallback(
        (route: ImRoute) =>
            runSave(route.channelId, () => client.imPolicyClearChatOverride({ ...route })),
        [client, runSave],
    );

    const clearChatOverrideByKey = useCallback(
        (channelId: string, key: string) =>
            runSave(channelId, () => client.imPolicyClearChatOverride({ channelId, chatKey: key })),
        [client, runSave],
    );

    return {
        data: queryEnabled ? (policyQuery.data ?? null) : null,
        loading: policyQuery.isFetching,
        saving,
        error,
        saveChannelDefault,
        saveChatOverride,
        clearChatOverride,
        clearChatOverrideByKey,
    };
}
