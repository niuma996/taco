import type { Job } from "@taco-ai/protocol";
import { useQuery } from "@tanstack/react-query";
import { act, renderHook, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { useJobMutations } from "../../src/hooks/useJobMutations";
import type { TacoClient } from "../../src/lib/clients/tacoClient";
import { jobsListQuery } from "../../src/lib/queries/jobsQueries";
import { queryWrapper } from "../helpers/queryWrapper";

const originalJob: Job = {
    id: "job-1",
    name: "Daily",
    schedule: { kind: "cron", expr: "0 9 * * *" },
    command: "agent.invoke",
    args: { workspace: "/repo", prompt: "report" },
    enabled: true,
    run_on_startup: false,
    history: [],
};

function fixture() {
    let jobs = [originalJob];
    const callProcess = vi.fn(async (method: string, params: Record<string, unknown>) => {
        if (method === "jobs.list") return { jobs: jobs.map((job) => ({ ...job })) };
        if (method === "jobs.create") {
            const created = params.job as Job;
            jobs = [...jobs, created];
            return { job: created };
        }
        if (method === "jobs.update") {
            const updated = params.job as Job;
            jobs = jobs.map((job) => (job.id === updated.id ? updated : job));
            return { job: updated };
        }
        if (method === "jobs.delete") {
            jobs = jobs.filter((job) => job.id !== params.id);
            return { deleted: true };
        }
        throw new Error(`unexpected ${method}`);
    });
    const client = { callProcess } as unknown as TacoClient;
    return { client, callProcess };
}

function renderMutations(client: TacoClient, options: ReturnType<typeof queryWrapper>) {
    return renderHook(() => {
        const list = useQuery(jobsListQuery(client));
        const mutations = useJobMutations(client);
        return { list, mutations };
    }, options);
}

describe("useJobMutations", () => {
    it("publishes updates and refreshes the shared list after create, update and delete", async () => {
        const h = fixture();
        const options = queryWrapper();
        const { result } = renderMutations(h.client, options);
        await waitFor(() => expect(result.current.list.data).toHaveLength(1));

        await act(async () => {
            await result.current.mutations.update({ ...originalJob, enabled: false });
        });
        await waitFor(() => expect(result.current.list.data?.[0]?.enabled).toBe(false));

        await act(async () => {
            await result.current.mutations.create({
                ...originalJob,
                id: "job-2",
                name: "Weekly",
            });
        });
        await waitFor(() => expect(result.current.list.data).toHaveLength(2));

        await act(async () => {
            await result.current.mutations.delete("job-2");
        });
        await waitFor(() => expect(result.current.list.data).toHaveLength(1));
        expect(result.current.list.data?.[0]?.id).toBe("job-1");
    });

    it("refreshes after a rejected runNow without replacing the original error", async () => {
        const h = fixture();
        h.callProcess.mockImplementation(async (method) => {
            if (method === "jobs.runNow") throw new Error("run rejected");
            if (method === "jobs.list") return { jobs: [originalJob] };
            throw new Error(`unexpected ${method}`);
        });
        const options = queryWrapper();
        const { result } = renderMutations(h.client, options);
        await waitFor(() => expect(result.current.list.data).toHaveLength(1));
        const initialListCalls = h.callProcess.mock.calls.filter(
            ([method]) => method === "jobs.list",
        ).length;

        await expect(result.current.mutations.runNow("job-1")).rejects.toThrow("run rejected");
        await waitFor(() => {
            const listCalls = h.callProcess.mock.calls.filter(
                ([method]) => method === "jobs.list",
            ).length;
            expect(listCalls).toBe(initialListCalls + 1);
        });
    });
});
