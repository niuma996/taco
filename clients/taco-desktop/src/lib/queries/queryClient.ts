import type {
    ChannelStatusEntry,
    ChannelsListResult,
    WorkspaceAssociationKey,
} from "@taco-ai/protocol";
import { QueryClient, type QueryFilters } from "@tanstack/react-query";
import type { TacoClient } from "../clients/tacoClient";

export function createDesktopQueryClient() {
    return new QueryClient({
        defaultOptions: {
            queries: {
                networkMode: "always",
                retry: 5,
                retryDelay: (attempt) => Math.min(1000 * 2 ** attempt, 8000),
                refetchOnWindowFocus: false,
                refetchOnReconnect: false,
            },
            mutations: { networkMode: "always", retry: false },
        },
    });
}

const identities = new WeakMap<object, number>();
let nextIdentity = 0;
export function clientQueryKey(client: object) {
    let identity = identities.get(client);
    if (identity === undefined) {
        identity = ++nextIdentity;
        identities.set(client, identity);
    }
    return ["sidecar", identity] as const;
}

export function resourceQueryKey(
    client: object,
    resource: string,
    ...identity: (string | null | undefined)[]
) {
    return [...clientQueryKey(client), resource, ...identity] as const;
}

/** Invalidate after cancellation, including a first fetch that has no cached data. */
export async function refreshQueries(queryClient: QueryClient, filters: QueryFilters) {
    await queryClient.cancelQueries(filters);
    await queryClient.invalidateQueries(filters, { cancelRefetch: false });
}

export function invalidateClientQueries(queryClient: QueryClient, client: TacoClient) {
    return refreshQueries(queryClient, { queryKey: clientQueryKey(client) });
}

export function invalidateGitQueries(queryClient: QueryClient, client: TacoClient) {
    return refreshQueries(queryClient, {
        queryKey: clientQueryKey(client),
        predicate: (query) => query.queryKey[2] === "git" || query.queryKey[2] === "worktrees",
    });
}

export async function invalidateCatalogQueries(
    queryClient: QueryClient,
    client: TacoClient,
    workspace?: string,
) {
    const filters = {
        predicate: (query: { queryKey: readonly unknown[] }) =>
            query.queryKey[0] === "sidecar" &&
            query.queryKey[1] === clientQueryKey(client)[1] &&
            (query.queryKey[2] === "providers" || query.queryKey[2] === "models") &&
            (workspace === undefined || query.queryKey[3] === workspace),
    };
    await refreshQueries(queryClient, filters);
}

export function invalidateMemoryQueries(
    queryClient: QueryClient,
    client: TacoClient,
    workspace: string,
) {
    return refreshQueries(queryClient, {
        queryKey: resourceQueryKey(client, "memory", workspace),
    });
}

export function applyChannelStatusToCache(
    queryClient: QueryClient,
    client: TacoClient,
    channel: ChannelStatusEntry,
) {
    queryClient.setQueryData<ChannelsListResult>(resourceQueryKey(client, "channels"), (prev) => {
        if (!prev) return prev;
        const exists = prev.configured.some((c) => c.channelId === channel.channelId);
        return {
            ...prev,
            configured: exists
                ? prev.configured.map((c) => (c.channelId === channel.channelId ? channel : c))
                : [...prev.configured, channel],
        };
    });
}

export function invalidateConversationsQueries(queryClient: QueryClient, client: TacoClient) {
    return refreshQueries(queryClient, {
        queryKey: resourceQueryKey(client, "conversations"),
    });
}

export function invalidateImPolicyQueries(
    queryClient: QueryClient,
    client: TacoClient,
    channelId: string,
) {
    return refreshQueries(queryClient, {
        queryKey: resourceQueryKey(client, "im-policy", channelId),
    });
}

export function invalidateWorkQueries(queryClient: QueryClient, client: TacoClient) {
    return refreshQueries(queryClient, {
        queryKey: clientQueryKey(client),
        predicate: (query) =>
            query.queryKey[2] === "work-overview" ||
            (query.queryKey[2] === "jobs" &&
                (query.queryKey[3] === "history" || query.queryKey[3] === "work")),
    });
}

export async function invalidateWorkspaceAssociationsQueries(
    queryClient: QueryClient,
    client: TacoClient,
    key: WorkspaceAssociationKey,
    workspace?: string,
) {
    if (workspace === undefined) {
        await refreshQueries(queryClient, {
            queryKey: resourceQueryKey(client, "workspace-associations", key.scope, key.id),
        });
        return;
    }
    await refreshQueries(queryClient, {
        predicate: (query) =>
            query.queryKey[0] === "sidecar" &&
            query.queryKey[1] === clientQueryKey(client)[1] &&
            (query.queryKey[2] === "workspace-associations" ||
                query.queryKey[2] === "skills" ||
                query.queryKey[2] === "skill-content" ||
                query.queryKey[2] === "agents" ||
                query.queryKey[2] === "agent-content") &&
            (query.queryKey[2] === "workspace-associations" || query.queryKey[3] === workspace),
    });
}

export function invalidateSessionContextInfoQueries(
    queryClient: QueryClient,
    client: TacoClient,
    workspace: string,
) {
    return refreshQueries(queryClient, {
        queryKey: resourceQueryKey(client, "session-context-info", workspace),
    });
}

export const catalogQueryPolicy = {
    staleTime: 30_000,
};

/** RPC transports can reject strings as well as Error objects. */
export function queryError(error: unknown): Error | null {
    return error == null ? null : error instanceof Error ? error : new Error(String(error));
}
