/**
 * useCheckpointsPane — load restore points for one session and drive a destructive restore.
 *
 * A restore creates its own pre-restore snapshot, so the user can undo an accidental
 * restore via the returned `protectionId`. Every settle refreshes the workspace's
 * checkpoint queries because restore touches both the files and the snapshot list.
 */

import {
    asSessionId,
    asWorkspaceId,
    type CheckpointsListResult,
    type CheckpointsRestoreResult,
} from "@taco-ai/protocol";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useCallback, useState } from "react";
import type { TacoClient } from "../lib/clients/tacoClient.ts";
import { queryError, refreshQueries, resourceQueryKey } from "../lib/queries/queryClient";

export type RestoreFileIssue = { path: string; reason: string };

export type RestoreResult =
    | {
          ok: true;
          protectionId?: string;
          restored: string[];
          deleted: string[];
          failed: RestoreFileIssue[];
          conflicts: RestoreFileIssue[];
      }
    | { ok: false; reason: string };

export interface UseCheckpointsPaneResult {
    data: CheckpointsListResult | null;
    loading: boolean;
    error: string | null;
    restoringId: string | null;
    refresh: () => void;
    restore: (checkpointId: string) => Promise<RestoreResult>;
}

export function useCheckpointsPane(
    client: TacoClient,
    active: boolean,
    activeCwd: string | undefined,
    activeSessionId: string | undefined,
    /** Failure sink (the notification bell). Partial results are returned to the caller. */
    notify: (msg: string) => void,
): UseCheckpointsPaneResult {
    const queryClient = useQueryClient();
    const query = useQuery({
        queryKey: resourceQueryKey(client, "checkpoints", activeCwd, activeSessionId),
        enabled: active && Boolean(activeCwd) && Boolean(activeSessionId),
        retry: false,
        queryFn: ({ signal }) => {
            signal.throwIfAborted();
            return client.checkpointsList({
                workspace: asWorkspaceId(activeCwd as string),
                ...(activeSessionId ? { sessionId: asSessionId(activeSessionId) } : {}),
            });
        },
    });
    const [restoring, setRestoring] = useState<{
        client: TacoClient;
        cwd: string;
        checkpointId: string;
    } | null>(null);

    const refresh = useCallback(() => {
        if (active && activeCwd && activeSessionId)
            void refreshQueries(queryClient, {
                queryKey: resourceQueryKey(client, "checkpoints", activeCwd),
            });
    }, [active, activeCwd, activeSessionId, client, queryClient]);

    const restore = useCallback(
        async (checkpointId: string): Promise<RestoreResult> => {
            if (!activeCwd) return { ok: false, reason: "no active workspace" };
            // The RPC uses sessionId only to attribute the protection snapshot;
            // attribute it to the checkpoint's owning session so undo lands there too.
            const cached = queryClient.getQueryData<CheckpointsListResult>(
                resourceQueryKey(client, "checkpoints", activeCwd, activeSessionId),
            );
            const ownerSessionId =
                cached?.checkpoints.find((c) => c.id === checkpointId)?.sessionId ??
                activeSessionId;
            if (!ownerSessionId) return { ok: false, reason: "no active session" };
            const operation = { client, cwd: activeCwd, checkpointId };
            setRestoring(operation);
            try {
                const result: CheckpointsRestoreResult = await client.checkpointsRestore({
                    workspace: asWorkspaceId(operation.cwd),
                    checkpointId,
                    sessionId: asSessionId(ownerSessionId),
                });
                return {
                    ok: true,
                    protectionId: result.protectionId,
                    restored: result.restored,
                    deleted: result.deleted,
                    failed: result.failed,
                    conflicts: result.conflicts,
                };
            } catch (e: unknown) {
                const reason = e instanceof Error ? e.message : String(e);
                notify(`Restore failed: ${reason}`);
                return { ok: false, reason };
            } finally {
                // Refresh on every path, including the throw. A rejected RPC
                // does not mean nothing changed: the sidecar may have written
                // some files, or taken the protection snapshot, before failing.
                void refreshQueries(queryClient, {
                    queryKey: resourceQueryKey(client, "checkpoints", operation.cwd),
                });
                setRestoring((current) => (current === operation ? null : current));
            }
        },
        [activeCwd, activeSessionId, client, notify, queryClient],
    );

    return {
        data: query.data ?? null,
        loading: query.isFetching,
        // A fetch in flight clears the previous failure: a settled query re-exposes its
        // error once the fetch ends, while retaining confirmed data.
        error: query.isFetching ? null : (queryError(query.error)?.message ?? null),
        restoringId:
            restoring?.client === client && restoring.cwd === activeCwd
                ? restoring.checkpointId
                : null,
        refresh,
        restore,
    };
}
