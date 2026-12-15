/**
 * ScheduleHistoryDialog — the run list of one job.
 *
 * The dialog joins the scheduler's history with the Work that tracked each
 * turn, so an empty job reads as an empty state and a failed read reads as an
 * alert callout.
 */

import type { Job } from "@taco-ai/protocol";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { ScheduleHistoryDialog } from "../../../src/components/settings/ScheduleHistoryDialog";
import type { TacoClient } from "../../../src/lib/clients/tacoClient.ts";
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
    args: {},
    enabled: true,
    run_on_startup: false,
    sessionStrategy: "pin",
};

function makeClient(history: unknown): TacoClient {
    return {
        callProcess: vi.fn(async (method: string) => {
            if (method === "jobs.history") return history;
            return {};
        }),
        workList: vi.fn(async () => ({ active: [], terminal: [] })),
    } as unknown as TacoClient;
}

describe("ScheduleHistoryDialog — shared primitive layout", () => {
    it("shows an empty state when the job has never run", async () => {
        const client = makeClient({ history: [] });
        render(
            <ScheduleHistoryDialog
                client={client}
                job={job}
                onClose={vi.fn()}
                onOpenSession={vi.fn()}
            />,
            { wrapper: queryWrapper().wrapper },
        );
        await waitFor(() => {
            expect(screen.getByText("schedules.history.empty")).toBeTruthy();
        });
        expect(document.querySelector(".ui-empty-box")).not.toBeNull();
    });

    it("shows a read failure as an alert callout", async () => {
        const client = makeClient({ history: [] });
        (client.callProcess as ReturnType<typeof vi.fn>).mockRejectedValue(
            new Error("daemon unreachable"),
        );
        render(
            <ScheduleHistoryDialog
                client={client}
                job={job}
                onClose={vi.fn()}
                onOpenSession={vi.fn()}
            />,
            { wrapper: queryWrapper().wrapper },
        );
        const alert = await screen.findByRole("alert");
        expect(alert.className).toContain("ui-callout--warn");
        expect(alert.textContent).toContain("daemon unreachable");
    });
});
