import type { WorkSummary } from "@taco-ai/protocol";
import { useQuery } from "@tanstack/react-query";
import { useMemo } from "react";
import type { TacoClient } from "../lib/clients/tacoClient";
import { jobHistoryQuery, jobWorkQuery } from "../lib/queries/jobsQueries";
import { queryError } from "../lib/queries/queryClient";

/** Built-in fires and pre-session failures need polling even when no Work push arrives. */
const JOB_HISTORY_POLL_MS = 10_000;

export function useJobHistory(client: TacoClient, jobId: string | undefined) {
    const enabled = jobId !== undefined;
    const history = useQuery({
        ...jobHistoryQuery(client, jobId ?? ""),
        enabled,
        refetchInterval: JOB_HISTORY_POLL_MS,
        refetchIntervalInBackground: true,
    });
    const work = useQuery({
        ...jobWorkQuery(client, jobId ?? ""),
        enabled,
        refetchInterval: JOB_HISTORY_POLL_MS,
        refetchIntervalInBackground: true,
    });
    const works = useMemo(() => {
        const byId = new Map<string, WorkSummary>();
        for (const entry of [...(work.data?.active ?? []), ...(work.data?.terminal ?? [])])
            byId.set(entry.workId, entry);
        return byId;
    }, [work.data]);
    return {
        history:
            enabled && history.data !== undefined && work.data !== undefined
                ? (history.data ?? [])
                : null,
        works,
        error: queryError(history.error ?? work.error)?.message ?? null,
    };
}
