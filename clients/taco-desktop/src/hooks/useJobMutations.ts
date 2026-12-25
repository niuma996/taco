import type { Job, JobCreate } from "@taco-ai/protocol";
import { useQueryClient } from "@tanstack/react-query";
import { useCallback, useMemo } from "react";
import { createJobsClient } from "../lib/clients/jobsClient";
import type { TacoClient } from "../lib/clients/tacoClient";
import { publishJob, refreshJobs } from "../lib/queries/jobsQueries";

/** Keep cache publication and refetch ordering identical for every Job writer. */
export function useJobMutations(client: TacoClient) {
    const queryClient = useQueryClient();
    const jobsClient = useMemo(() => createJobsClient(client), [client]);
    const refresh = useCallback(() => refreshJobs(queryClient, client), [queryClient, client]);

    const create = useCallback(
        async (job: JobCreate) => {
            const created = await jobsClient.create(job);
            await refresh();
            return created;
        },
        [jobsClient, refresh],
    );
    const update = useCallback(
        async (job: Job) => {
            const updated = await jobsClient.update(job);
            await publishJob(queryClient, client, updated);
            await refresh();
            return updated;
        },
        [client, jobsClient, queryClient, refresh],
    );
    const remove = useCallback(
        async (id: string) => {
            const deleted = await jobsClient.delete(id);
            await refresh();
            return deleted;
        },
        [jobsClient, refresh],
    );
    const runNow = useCallback(
        async (id: string) => {
            try {
                return await jobsClient.runNow(id);
            } finally {
                await refresh();
            }
        },
        [jobsClient, refresh],
    );

    return { create, update, delete: remove, runNow };
}
