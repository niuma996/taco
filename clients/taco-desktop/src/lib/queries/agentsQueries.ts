import { asWorkspaceId } from "@taco-ai/protocol";
import { queryOptions } from "@tanstack/react-query";
import type { TacoClient } from "../clients/tacoClient";
import { catalogQueryPolicy, resourceQueryKey } from "./queryClient";

export function agentsListQuery(client: TacoClient, workspace: string | undefined) {
    return queryOptions({
        queryKey: resourceQueryKey(client, "agents", workspace, "effective"),
        enabled: Boolean(workspace),
        staleTime: catalogQueryPolicy.staleTime,
        retry: false,
        queryFn: ({ signal }) => {
            signal.throwIfAborted();
            if (!workspace) {
                throw new Error("agentsListQuery requires a workspace");
            }
            return client.agentsList({ workspace: asWorkspaceId(workspace) });
        },
    });
}
