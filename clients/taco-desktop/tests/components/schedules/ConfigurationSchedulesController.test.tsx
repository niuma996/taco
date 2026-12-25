import type { Job } from "@taco-ai/protocol";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ConfigurationSchedulesController } from "../../../src/components/configuration/ConfigurationSchedulesController";
import type { TacoClient } from "../../../src/lib/clients/tacoClient";
import { queryWrapper } from "../../helpers/queryWrapper";

vi.mock("react-i18next", () => ({
    useTranslation: () => ({ t: (key: string) => key, i18n: { language: "en" } }),
}));

const job: Job = {
    id: "job-b",
    name: "Workspace B",
    schedule: { kind: "cron", expr: "0 9 * * *" },
    command: "agent.invoke",
    args: { workspace: "/repo/b", prompt: "B" },
    enabled: true,
    run_on_startup: false,
    history: [],
};

afterEach(cleanup);

describe("ConfigurationSchedulesController", () => {
    it("locates a real job through one atomic openModal call", async () => {
        const client = {
            callProcess: vi.fn(async (method: string) => {
                if (method === "jobs.list") return { jobs: [job] };
                if (method === "jobs.history") return { history: [] };
                throw new Error(`unexpected ${method}`);
            }),
            workList: vi.fn(async () => ({ active: [], terminal: [] })),
        } as unknown as TacoClient;
        const openModal = vi.fn();
        render(
            <ConfigurationSchedulesController
                client={client}
                mode="workspace"
                targetCwd="/repo/a"
                workspaces={{ "/repo/a": {}, "/repo/b": {} }}
                conversations={[]}
                bots={[]}
                openModal={openModal}
                canLocateTarget={() => true}
                onOpenSession={() => {}}
                onJumpSection={() => {}}
            />,
            queryWrapper(),
        );

        fireEvent.click(await screen.findByRole("button", { name: /schedules.overview/ }));
        const row = screen.getByText("Workspace B").closest("li") as HTMLElement;
        fireEvent.click(within(row).getByRole("button", { name: "schedules.locate" }));
        expect(openModal).toHaveBeenCalledWith({
            section: "schedules",
            mode: "workspace",
            targetCwd: "/repo/b",
            focus: { section: "schedules", jobId: "job-b" },
        });
    });

    it("disables location for worktrees that exist in workspaces but are hidden from the modal", async () => {
        const hiddenJob: Job = {
            ...job,
            id: "wt-job",
            name: "Worktree task",
            args: { workspace: "/repo/wt-hidden", prompt: "WT" },
        };
        const client = {
            callProcess: vi.fn(async (method: string) => {
                if (method === "jobs.list") return { jobs: [job, hiddenJob] };
                if (method === "jobs.history") return { history: [] };
                throw new Error(`unexpected ${method}`);
            }),
            workList: vi.fn(async () => ({ active: [], terminal: [] })),
        } as unknown as TacoClient;
        const openModal = vi.fn();
        render(
            <ConfigurationSchedulesController
                client={client}
                mode="workspace"
                targetCwd="/repo/a"
                workspaces={{ "/repo/a": {}, "/repo/b": {}, "/repo/wt-hidden": {} }}
                conversations={[]}
                bots={[]}
                openModal={openModal}
                canLocateTarget={(_mode, cwd) => cwd !== "/repo/wt-hidden"}
                onOpenSession={() => {}}
                onJumpSection={() => {}}
            />,
            queryWrapper(),
        );

        fireEvent.click(await screen.findByRole("button", { name: /schedules.overview/ }));
        const row = screen.getByText("Worktree task").closest("li") as HTMLElement;
        const button = within(row).getByRole("button", { name: "schedules.locate" });
        expect(button).toHaveProperty("disabled", true);
        fireEvent.click(button);
        expect(openModal).not.toHaveBeenCalled();
    });
});
