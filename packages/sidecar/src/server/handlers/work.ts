/**
 * Process-scoped overview and controls. A Work outlives its session;
 * handlers delegate attempt cancellation and record deletion without attaching.
 */

import type { WorkGetResult, WorkListResult, WorkRetryDeliveryResult } from "@taco-ai/protocol";
import { registerMethod } from "../methodRegistry.ts";
import { SIDECAR_INSTANCE_ID } from "../push.ts";

export function registerWorkHandlers(): void {
    registerMethod(
        "workCancel",
        false,
        async ({ server, params }) =>
            server.work?.cancel(params.workId, params.attemptId) ?? {
                outcome: "not_found" as const,
                newlyRequested: false,
            },
        { command: true },
    );
    registerMethod(
        "workQueueCancel",
        false,
        async ({ server, params }) =>
            server.work?.cancelQueue?.(params.queueId, params.revision) ?? {
                outcome: "not_found" as const,
            },
        { command: true },
    );
    registerMethod(
        "workDelete",
        false,
        async ({ server, params }) =>
            server.work?.delete(params.workId) ?? { outcome: "not_found" as const },
        { command: true },
    );
    registerMethod("workList", false, async ({ server, params }): Promise<WorkListResult> => {
        if (!server.work) {
            return { instanceId: SIDECAR_INSTANCE_ID, active: [], terminal: [] };
        }
        return server.work.list({
            limit: params.limit,
            before: params.before,
            ...(params.jobId !== undefined ? { jobId: params.jobId } : {}),
        });
    });

    registerMethod("workGet", false, async ({ server, params }): Promise<WorkGetResult> => {
        if (!server.work) return { work: null };
        return server.work.get(params.workId);
    });

    registerMethod(
        "workRetryDelivery",
        false,
        async ({ server, params }): Promise<WorkRetryDeliveryResult> => {
            if (!server.work) return { outcome: "not_found" };
            return server.work.retryDelivery(params.workId);
        },
    );
}
