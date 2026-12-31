import {
    asWorkspaceId,
    BOT_CWD_PREFIX,
    type GitInspectResult,
    IM_CWD_PREFIX,
} from "@taco-ai/protocol";
import {
    type Query,
    useIsMutating,
    useMutation,
    useQueries,
    useQuery,
    useQueryClient,
} from "@tanstack/react-query";
import { useMemo } from "react";
import type { TacoClient } from "../lib/clients/tacoClient";
import { queryError, refreshQueries, resourceQueryKey } from "../lib/queries/queryClient";
import { isLinkedWorktree } from "../lib/worktrees";

export type GitWorkspaceClient = Pick<TacoClient, "gitInspect" | "gitInit">;
const disabledClient = {};
const EMPTY_LINKED_WORKTREES: ReadonlySet<string> = new Set();

/** Shared by the composer and Files drawer; only Git metadata is polled. */
export function useGitWorkspace(
    client: GitWorkspaceClient | undefined,
    cwd: string | null | undefined,
    active = true,
    includeStats = false,
) {
    const queryClient = useQueryClient();
    // One resource, two payloads. Keeping the plain key as the prefix lets
    // init/refresh invalidate every variant instead of only the caller's own key.
    const baseKey = resourceQueryKey(client ?? disabledClient, "git", cwd);
    const queryKey = includeStats ? ([...baseKey, "stats"] as const) : baseKey;
    const isVirtual = Boolean(
        cwd && (cwd.startsWith(IM_CWD_PREFIX) || cwd.startsWith(BOT_CWD_PREFIX)),
    );
    const enabled = active && Boolean(client && cwd && !isVirtual);
    const query = useQuery({
        queryKey,
        enabled,
        retry: false,
        staleTime: 1000,
        refetchInterval: 10_000,
        refetchOnWindowFocus: "always",
        queryFn: ({ signal }): Promise<GitInspectResult> => {
            signal.throwIfAborted();
            if (!client || !cwd) throw new Error("No workspace");
            return client.gitInspect({
                workspace: asWorkspaceId(cwd),
                ...(includeStats ? { includeStats: true } : {}),
            });
        },
    });
    const mutationKey = [...baseKey, "init"];
    const initializing = useIsMutating({ mutationKey, exact: true }) > 0;
    const mutation = useMutation({
        mutationKey,
        mutationFn: async () => {
            if (!enabled || !client || !cwd || query.data?.status !== "not_repository") return;
            return client.gitInit({ workspace: asWorkspaceId(cwd) });
        },
        onSuccess: async (result) => {
            if (!result) return;
            await queryClient.cancelQueries({ queryKey: baseKey });
            queryClient.setQueryData(queryKey, result);
            await refreshQueries(queryClient, { queryKey: baseKey });
            if (client && cwd) {
                await refreshQueries(queryClient, {
                    queryKey: resourceQueryKey(client, "worktrees", cwd),
                    exact: true,
                });
            }
        },
    });

    return {
        data: enabled ? (query.data ?? null) : null,
        loading: enabled && query.isPending,
        refreshing: enabled && query.isFetching,
        error: enabled ? (queryError(query.error)?.message ?? null) : null,
        initializing,
        init: async () => {
            if (queryClient.isMutating({ mutationKey, exact: true })) return;
            await mutation.mutateAsync();
        },
        refresh: async () => {
            if (enabled) await refreshQueries(queryClient, { queryKey: baseKey });
        },
    };
}

/**
 * Classifies only the directories themselves. Repository-wide worktree inventories
 * stay scoped to the picker; these identity queries are cached and do not poll.
 * A transient failure is retried and, while it persists, re-checked on a slow
 * interval so a worktree is never pinned as an ordinary workspace for the session.
 */
export function useLinkedWorktreePaths(
    client: Pick<GitWorkspaceClient, "gitInspect"> | undefined,
    workspaces: Readonly<Record<string, unknown>>,
): ReadonlySet<string> {
    const cwds = Object.keys(workspaces).filter(
        (cwd) => !cwd.startsWith(IM_CWD_PREFIX) && !cwd.startsWith(BOT_CWD_PREFIX),
    );
    const queries = useQueries({
        queries: cwds.map((cwd) => ({
            queryKey: resourceQueryKey(client ?? disabledClient, "git", cwd),
            enabled: Boolean(client),
            retry: 2,
            staleTime: Number.POSITIVE_INFINITY,
            // Failed classifications stay on the error path until an external push or
            // reconnect repairs them; poll slowly so an in-flight startup race heals itself.
            refetchInterval: (query: Query) => (query.state.status === "error" ? 10_000 : false),
            refetchOnWindowFocus: false,
            refetchOnReconnect: false,
            queryFn: ({ signal }: { signal: AbortSignal }): Promise<GitInspectResult> => {
                signal.throwIfAborted();
                if (!client) throw new Error("No workspace client");
                return client.gitInspect({ workspace: asWorkspaceId(cwd) });
            },
        })),
    });
    const linkedKey = queries
        .flatMap((query, index) => {
            const cwd = cwds[index];
            return query.data && isLinkedWorktree(query.data) && cwd ? [cwd] : [];
        })
        .sort()
        .join("\0");
    return useMemo(
        () => (linkedKey ? new Set(linkedKey.split("\0")) : EMPTY_LINKED_WORKTREES),
        [linkedKey],
    );
}
