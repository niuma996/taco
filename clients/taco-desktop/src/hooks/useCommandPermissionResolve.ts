/**
 * useCommandPermissionResolve — the two entry points every permission card needs.
 *
 * `resolveIn` targets an explicit workspace (the work-queue popover resolves
 * approvals for background sessions that are not the active one); `resolveActive`
 * is the chat's own route and no-ops while no workspace is open.
 */
import { asWorkspaceId, type CommandPermissionScope } from "@taco-ai/protocol";
import { useCallback } from "react";
import type { TacoClient } from "../lib/clients/tacoClient.ts";

export interface CommandPermissionResolvers {
    resolveIn: (
        cwd: string,
        requestId: string,
        approved: boolean,
        scope: CommandPermissionScope,
    ) => Promise<void>;
    resolveActive: (
        requestId: string,
        approved: boolean,
        scope: CommandPermissionScope,
    ) => Promise<void>;
}

export function useCommandPermissionResolve(
    client: TacoClient,
    activeCwd: string,
): CommandPermissionResolvers {
    const resolveIn = useCallback(
        async (
            cwd: string,
            requestId: string,
            approved: boolean,
            scope: CommandPermissionScope,
        ) => {
            await client.commandPermissionResolve({
                workspace: asWorkspaceId(cwd),
                requestId,
                approved,
                scope,
            });
        },
        [client],
    );
    const resolveActive = useCallback(
        async (requestId: string, approved: boolean, scope: CommandPermissionScope) => {
            if (!activeCwd) return;
            await resolveIn(activeCwd, requestId, approved, scope);
        },
        [activeCwd, resolveIn],
    );
    return { resolveIn, resolveActive };
}
