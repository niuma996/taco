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

export function useWorkspaceAssociations(
    client: TacoClient,
    key: WorkspaceAssociationKey | null,
    enabled = true,
): UseWorkspaceAssociationsResult {
    const queryClient = useQueryClient();
    const [saving, setSaving] = useState(false);
    const { error, fail: failWith } = useAutoClearError();

    const queryEnabled = enabled && key !== null;
    const associationsQuery = useQuery({
        queryKey: resourceQueryKey(client, "workspace-associations", key?.scope, key?.id),
        enabled: queryEnabled,
        retry: false,
        queryFn: async ({ signal }) => {
            signal.throwIfAborted();
            const result = await client.workspaceAssociationsGet({
                key: key as WorkspaceAssociationKey,
            });
            // A sidecar older than the grants sends only `roots`; the entries
            // then carry no grants, which is the default.
            if (result.entries !== undefined) return [...result.entries];
            return result.roots.map((path) => ({ path }));
        },
    });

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
