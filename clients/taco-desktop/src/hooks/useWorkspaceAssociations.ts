/**
 * useWorkspaceAssociations — load + edit the directories a workspace may
 * reach beyond its own root.
 *
 * An association widens the COMMAND SCOPE of a workspace: the agent may
 * `cd` into an associated directory and run commands there. It is not a
 * merge of another workspace's configuration — tool configuration, MCP
 * servers and subagent toolsets stay anchored to the workspace's own root.
 *
 * The store lives on the sidecar and `workspace.associations_changed` pushes
 * invalidate the matching React Query cache entry directly.
 */
import type { WorkspaceAssociationKey } from "@taco-ai/protocol";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useCallback, useEffect, useState } from "react";
import type { TacoClient } from "../lib/clients/tacoClient.ts";
import {
    invalidateWorkspaceAssociationsQueries,
    resourceQueryKey,
} from "../lib/queries/queryClient";
import { useAutoClearError } from "./primitives/useAutoClearError";

export interface UseWorkspaceAssociationsResult {
    roots: string[] | undefined;
    loading: boolean;
    saving: boolean;
    error: string | null;
    /**
     * Replace the set stored at a key. Pass the full list the user wants —
     * the store replaces rather than merges, so a partial update would need
     * a read-modify-write whose result could be stale by the time it lands.
     */
    save: (key: WorkspaceAssociationKey, roots: string[]) => Promise<boolean>;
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
            return [...result.roots];
        },
    });

    useEffect(() => {
        if (queryEnabled && associationsQuery.error) failWith(associationsQuery.error);
    }, [queryEnabled, associationsQuery.error, failWith]);

    const save = useCallback(
        async (targetKey: WorkspaceAssociationKey, next: string[]) => {
            setSaving(true);
            try {
                await client.workspaceAssociationsSet({ key: targetKey, roots: next });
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
        roots: queryEnabled ? associationsQuery.data : undefined,
        loading: associationsQuery.isFetching,
        saving,
        error,
        save,
    };
}
