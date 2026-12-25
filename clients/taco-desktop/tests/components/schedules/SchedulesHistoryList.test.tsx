import type { Job, WorkSummary } from "@taco-ai/protocol";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SchedulesHistoryList } from "../../../src/components/schedules/SchedulesHistoryList";
import type { TacoClient } from "../../../src/lib/clients/tacoClient";
import { queryWrapper } from "../../helpers/queryWrapper";

vi.mock("react-i18next", () => ({
    useTranslation: () => ({ t: (key: string) => key, i18n: { language: "en" } }),
}));

afterEach(cleanup);

const job: Job = {
    id: "job-a",
    name: "Job A",
    schedule: { kind: "interval", ms: 60_000 },
    command: "agent.invoke",
    args: { workspace: "/repo/a", prompt: "run" },
    enabled: true,
    run_on_startup: false,
};

function clientWith(history: unknown, work?: WorkSummary): TacoClient {
    return {
        callProcess: vi.fn(async (method: string) => {
            if (method === "jobs.history") return history;
            throw new Error(`unexpected ${method}`);
        }),
        workList: vi.fn(async () => ({ active: [], terminal: work ? [work] : [] })),
        workGet: vi.fn(async () => ({ work, resultText: "done" })),
    } as unknown as TacoClient;
}

describe("SchedulesHistoryList", () => {
    it("renders empty and error states without opening another dialog", async () => {
        const client = clientWith({ history: [] });
        render(
            <SchedulesHistoryList client={client} job={job} onOpenSession={() => {}} />,
            queryWrapper(),
        );
        expect(await screen.findByText("schedules.history.empty")).toBeTruthy();
        expect(screen.queryByRole("dialog")).toBeNull();
        cleanup();

        const failing = clientWith({ history: [] });
        (failing.callProcess as ReturnType<typeof vi.fn>).mockRejectedValue(
            new Error("daemon unreachable"),
        );
        render(
            <SchedulesHistoryList client={failing} job={job} onOpenSession={() => {}} />,
            queryWrapper(),
        );
        expect((await screen.findByRole("alert")).textContent).toContain("daemon unreachable");
    });

    it("keeps Work expansion and session navigation inline", async () => {
        const work = {
            workId: "work-1",
            revision: 1,
            kind: "scheduled",
            title: "Run",
            status: "completed",
            createdAt: 1,
            updatedAt: 2,
            workspace: "/repo/a",
            sessionId: "session-1",
            needsAttention: false,
        } as WorkSummary;
        const client = clientWith(
            {
                history: [
                    {
                        started_at: "2026-12-25T00:00:00.000Z",
                        ended_at: "2026-12-25T00:00:01.000Z",
                        status: "ok",
                        workId: work.workId,
                    },
                ],
            },
            work,
        );
        const onOpenSession = vi.fn();
        const { container } = render(
            <SchedulesHistoryList client={client} job={job} onOpenSession={onOpenSession} />,
            queryWrapper(),
        );
        await waitFor(() => expect(container.querySelector(".work-item-toggle")).not.toBeNull());
        fireEvent.click(container.querySelector(".work-item-toggle") as Element);
        expect(await screen.findByText("done")).toBeTruthy();
        fireEvent.click(screen.getByRole("button", { name: "work.openSession" }));
        expect(onOpenSession).toHaveBeenCalledWith("/repo/a", "session-1");
    });
});
