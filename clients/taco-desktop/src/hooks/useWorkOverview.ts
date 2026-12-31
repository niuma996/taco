/**
 * useWorkOverview: loads the daemon's Work ledger for the overview pane.
 *
 * The list is process-scoped, so it does not depend on the active session —
 * only on a workspace being started (the transport needs one). Push
 * invalidations (`work.changed`) and reconnects (`useManagementQuerySync`)
 * both flow through React Query, which cancels stale fetches automatically.
 */

import type { WorkListResult } from "@taco-ai/protocol";
import { useInfiniteQuery, useQueryClient } from "@tanstack/react-query";
import { useCallback, useEffect, useMemo, useState } from "react";
import type { TacoClient } from "../lib/clients/tacoClient.ts";
import { refreshQueries, resourceQueryKey } from "../lib/queries/queryClient";
import {
    appendPage,
    applyList,
    EMPTY_WORK_STATE,
    WORK_OVERVIEW_COALESCE_MS,
    type WorkOverviewState,
} from "../lib/workOverview.ts";
import { useAutoClearError } from "./primitives/useAutoClearError";

export { WORK_OVERVIEW_COALESCE_MS };

export interface UseWorkOverviewResult {
    state: WorkOverviewState;
    loading: boolean;
    /** Loading a further page of finished Works. */
    loadingMore: boolean;
    error: string | null;
    /** Work id whose delivery is being re-sent, for the row's disabled state. */
    retryingId: string | null;
    refresh: () => void;
    /** Append the next page of finished Works. No-op on the last page. */
    loadMore: () => void;
    retryDelivery: (workId: string) => Promise<void>;
}

export function useWorkOverview(
    client: TacoClient,
    active: boolean,
    activeCwd: string | undefined,
): UseWorkOverviewResult {
    const queryClient = useQueryClient();
    const [retryingId, setRetryingId] = useState<string | null>(null);
    const { error, fail, clearError } = useAutoClearError();

    // `work.list` is process-scoped; it needs *a* started workspace as transport,
    // not this particular one. Depending on the cwd would refetch on every
    // workspace switch for no reason, and with no workspace at all the pane
    // would sit on a spinner it can never finish.
    const hasWorkspace = activeCwd !== undefined && activeCwd !== "";
    const enabled = active && hasWorkspace;

    const query = useInfiniteQuery({
        queryKey: resourceQueryKey(client, "work-overview"),
        enabled,
        retry: false,
        initialPageParam: undefined as string | undefined,
        queryFn: ({ pageParam, signal }) => {
            signal.throwIfAborted();
            return client.workList(pageParam === undefined ? {} : { before: pageParam });
        },
        getNextPageParam: (lastPage) => lastPage.nextCursor,
    });

    useEffect(() => {
        if (enabled && query.error) fail(query.error);
    }, [enabled, query.error, fail]);

    const state = useMemo<WorkOverviewState>(() => {
        if (!hasWorkspace) return { ...EMPTY_WORK_STATE, loaded: true };
        const pages = query.data?.pages;
        if (!pages || pages.length === 0) return EMPTY_WORK_STATE;
        let acc = applyList(pages[0] as WorkListResult);
        for (let i = 1; i < pages.length; i++) {
            acc = appendPage(acc, pages[i] as WorkListResult);
        }
        return acc;
    }, [hasWorkspace, query.data]);

    /** The header's refresh button: a new look also dismisses the last failure. */
    const refresh = useCallback(() => {
        clearError();
        if (!enabled) return;
        void refreshQueries(queryClient, {
            queryKey: resourceQueryKey(client, "work-overview"),
        });
    }, [client, clearError, enabled, queryClient]);

    const loadMore = useCallback(() => {
        if (!enabled || !query.hasNextPage || query.isFetchingNextPage) return;
        void query.fetchNextPage();
    }, [enabled, query]);

    const retryDelivery = useCallback(
        async (workId: string): Promise<void> => {
            setRetryingId(workId);
            clearError();
            try {
                const result = await client.workRetryDelivery({ workId });
                if (result.outcome !== "accepted") {
                    fail(new Error(result.outcome.replace("_", " ")));
                }
            } catch (e) {
                fail(e);
            } finally {
                setRetryingId(null);
                void refreshQueries(queryClient, {
                    queryKey: resourceQueryKey(client, "work-overview"),
                });
            }
        },
        [client, clearError, fail, queryClient],
    );

    const loading = query.isFetching && !query.isFetchingNextPage;
    const loadingMore = query.isFetchingNextPage;
    return useMemo(
        () => ({
            state,
            loading,
            loadingMore,
            error,
            retryingId,
            refresh,
            loadMore,
            retryDelivery,
        }),
        [state, loading, loadingMore, error, retryingId, refresh, loadMore, retryDelivery],
    );
}
