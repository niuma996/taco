/**
 * useWorkspaceAssociations — load + edit the directories a workspace may
 * reach beyond its own root.
 *
 * An association widens the COMMAND SCOPE of a workspace: the agent may
 * `cd` into an associated directory and run commands there. Beyond that, the
 * user can grant a directory the `agents` or `skills` layer, which makes its
 * definitions part of this workspace's configuration. Both are per directory,
 * so each row carries its own grants.
 *
 * The store lives on the sidecar and `workspace.associations_changed` pushes
 * invalidate the matching React Query cache entry directly.
 */
import type { WorkspaceAssociationEntry, WorkspaceAssociationKey } from "@taco-ai/protocol";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useCallback, useEffect, useState } from "react";
import type { TacoClient } from "../lib/clients/tacoClient.ts";
import {
    invalidateWorkspaceAssociationsQueries,
    resourceQueryKey,
} from "../lib/queries/queryClient";
import { useAutoClearError } from "./primitives/useAutoClearError";

export interface UseWorkspaceAssociationsResult {
    entries: WorkspaceAssociationEntry[] | undefined;
    loading: boolean;
    saving: boolean;
    error: string | null;
    /**
     * Replace the set stored at a key. Pass the full list the user wants —
     * the store replaces rather than merges, so a partial update would need
     * a read-modify-write whose result could be stale by the time it lands.
     */
    save: (
        key: WorkspaceAssociationKey,
        entries: readonly WorkspaceAssociationEntry[],
    ) => Promise<boolean>;
}

export type WorkspaceAssociationsGetClient = Pick<TacoClient, "workspaceAssociationsGet">;

function useAssociationsQuery(
    client: WorkspaceAssociationsGetClient,
    key: WorkspaceAssociationKey | null,
    enabled: boolean,
) {
    const queryEnabled = enabled && key !== null;
    return useQuery({
        queryKey: resourceQueryKey(client, "workspace-associations", key?.scope, key?.id),
        enabled: queryEnabled,
        retry: false,
        queryFn: async ({ signal }) => {
            signal.throwIfAborted();
            const result = await client.workspaceAssociationsGet({
                key: key as WorkspaceAssociationKey,
            });
            return [...(result.entries ?? [])];
        },
    });
}

/** Read-only association entries for callers that do not edit the set. */
export function useWorkspaceAssociationEntries(
    client: WorkspaceAssociationsGetClient,
    key: WorkspaceAssociationKey | null,
    enabled = true,
) {
    const query = useAssociationsQuery(client, key, enabled);
    return enabled && key !== null ? query.data : undefined;
}

export function useWorkspaceAssociations(
    client: TacoClient,
    key: WorkspaceAssociationKey | null,
    enabled = true,
): UseWorkspaceAssociationsResult {
    const queryClient = useQueryClient();
    const [saving, setSaving] = useState(false);
    const { error, fail: failWith } = useAutoClearError();

    const queryEnabled = enabled && key !== null;
    const associationsQuery = useAssociationsQuery(client, key, queryEnabled);

    useEffect(() => {
        if (queryEnabled && associationsQuery.error) failWith(associationsQuery.error);
    }, [queryEnabled, associationsQuery.error, failWith]);

    const save = useCallback(
        async (targetKey: WorkspaceAssociationKey, next: readonly WorkspaceAssociationEntry[]) => {
            setSaving(true);
            try {
                await client.workspaceAssociationsSet({ key: targetKey, entries: next });
                await invalidateWorkspaceAssociationsQueries(queryClient, client, targetKey);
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

    return {
        entries: queryEnabled ? associationsQuery.data : undefined,
        loading: associationsQuery.isFetching,
        saving,
        error,
        save,
    };
}
