import type { Job } from "@taco-ai/protocol";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { TacoClient } from "../../../src/lib/clients/tacoClient";
import { SchedulesPane } from "../../../src/views/SchedulesPane";
import { queryWrapper } from "../../helpers/queryWrapper";

vi.mock("react-i18next", () => ({
    useTranslation: () => ({ t: (key: string) => key, i18n: { language: "en" } }),
}));

afterEach(cleanup);

function makeJob(id: string, name: string, over: Partial<Job> = {}): Job {
    return {
        id,
        name,
        schedule: { kind: "cron", expr: "0 9 * * *" },
        command: "agent.invoke",
        args: { workspace: "/repo/a", prompt: `Prompt for ${name}` },
        enabled: true,
        run_on_startup: false,
        history: [],
        ...over,
    };
}

function fixture() {
    const jobs: Job[] = [
        makeJob("job-a", "Workspace daily"),
        makeJob("job-b", "Other repo", { args: { workspace: "/repo/b", prompt: "Other" } }),
        makeJob("job-bot", "Bot daily", { args: { workspace: "bot://eng", prompt: "Bot" } }),
        makeJob("job-legacy", "Legacy task", {
            command: "legacy.command",
            enabled: false,
            disabled_reason: "unsupported command",
        }),
        makeJob("memory-dream", "Memory consolidation", {
            command: "memory.dream",
            builtin: true,
            args: { minHours: 24 },
        }),
    ];
    const callProcess = vi.fn(async (method: string, params: Record<string, unknown>) => {
        if (method === "jobs.list") return { jobs: jobs.map((job) => ({ ...job })) };
        if (method === "jobs.update") {
            const next = params.job as Job;
            const index = jobs.findIndex((job) => job.id === next.id);
            if (index >= 0) jobs[index] = { ...next };
            return { job: next };
        }
        if (method === "jobs.delete") {
            const index = jobs.findIndex((job) => job.id === params.id);
            if (index >= 0) jobs.splice(index, 1);
            return { deleted: true };
        }
        if (method === "jobs.create") {
            const created = params.job as Job;
            jobs.push(created);
            return { job: created };
        }
        if (method === "jobs.runNow") return { status: "ok" };
        if (method === "jobs.history") return { history: [] };
        throw new Error(`unexpected ${method}`);
    });
    const client = {
        callProcess,
        workList: vi.fn(async () => ({ active: [], terminal: [] })),
    } as unknown as TacoClient;
    return { client, callProcess, jobs };
}

const targets = {
    "/repo/a": { label: "repo-a", detail: "/repo/a" },
    "/repo/b": { label: "repo-b", detail: "/repo/b" },
    "bot://eng": { label: "Engineer", detail: "@eng" },
};

function renderPane(client: TacoClient, extra: Partial<Parameters<typeof SchedulesPane>[0]> = {}) {
    return render(
        <SchedulesPane
            client={client}
            mode="workspace"
            targetCwd="/repo/a"
            targetLabel="repo-a"
            targets={targets}
            canLocateJob={() => true}
            onOpenSession={() => {}}
            onLocateJob={() => {}}
            onJumpSection={() => {}}
            {...extra}
        />,
        queryWrapper(),
    );
}

describe("SchedulesPane", () => {
    it("scopes the current target without hiding built-ins or legacy jobs", async () => {
        const h = fixture();
        renderPane(h.client);

        expect(await screen.findByRole("button", { name: /Workspace daily/ })).toBeTruthy();
        expect(screen.getByRole("button", { name: /Legacy task/ })).toBeTruthy();
        expect(screen.getByRole("button", { name: /Memory consolidation/ })).toBeTruthy();
        expect(screen.queryByRole("button", { name: /Other repo/ })).toBeNull();
        expect(screen.queryByRole("button", { name: /Bot daily/ })).toBeNull();

        fireEvent.click(screen.getByRole("tab", { name: /schedules.tabs.dedicated/ }));
        expect(screen.queryByRole("button", { name: /Memory consolidation/ })).toBeNull();
        expect(screen.getByRole("button", { name: /Legacy task/ })).toBeTruthy();

        fireEvent.click(screen.getByRole("tab", { name: /schedules.tabs.builtin/ }));
        expect(screen.getByRole("button", { name: /Memory consolidation/ })).toBeTruthy();
        expect(screen.queryByRole("button", { name: /Workspace daily/ })).toBeNull();
    });

    it("filters by status and search text", async () => {
        const h = fixture();
        renderPane(h.client);
        await screen.findByRole("button", { name: /Workspace daily/ });

        fireEvent.click(screen.getByRole("radio", { name: "schedules.filter.disabled" }));
        expect(screen.getByRole("button", { name: /Legacy task/ })).toBeTruthy();
        expect(screen.queryByRole("button", { name: /Workspace daily/ })).toBeNull();

        fireEvent.click(screen.getByRole("radio", { name: "schedules.filter.all" }));
        fireEvent.click(screen.getByRole("button", { name: "pane.searchLabel" }));
        fireEvent.change(screen.getByRole("textbox", { name: "pane.searchLabel" }), {
            target: { value: "Prompt for Workspace" },
        });
        expect(screen.getByRole("button", { name: /Workspace daily/ })).toBeTruthy();
        expect(screen.queryByRole("button", { name: /Legacy task/ })).toBeNull();
    });

    it("keeps edit, create, run, toggle and delete flows on the existing mutation path", async () => {
        const h = fixture();
        renderPane(h.client, { focusJobId: "job-a" });
        const row = await screen.findByRole("button", { name: /Workspace daily/ });
        expect(screen.getByText("Prompt for Workspace daily")).toBeTruthy();

        fireEvent.click(screen.getByRole("button", { name: "schedules.actionEdit" }));
        expect(screen.getByText("schedules.editTitle")).toBeTruthy();
        fireEvent.click(screen.getByRole("button", { name: "schedules.actionCancel" }));

        fireEvent.click(screen.getByRole("button", { name: "schedules.addButton" }));
        expect(screen.getByText("schedules.newTitle")).toBeTruthy();
        fireEvent.click(screen.getByRole("button", { name: "schedules.actionCancel" }));

        fireEvent.click(screen.getByRole("button", { name: "schedules.actionRunNow" }));
        await waitFor(() =>
            expect(h.callProcess).toHaveBeenCalledWith("jobs.runNow", { id: "job-a" }),
        );

        const toggle = within(row.parentElement as HTMLElement).getByRole("switch");
        fireEvent.click(toggle);
        await waitFor(() => expect(h.jobs.find((job) => job.id === "job-a")?.enabled).toBe(false));

        fireEvent.click(screen.getByRole("button", { name: "schedules.actionDelete" }));
        fireEvent.click(screen.getByRole("button", { name: "schedules.actionDeleteConfirm" }));
        await waitFor(() => expect(h.jobs.some((job) => job.id === "job-a")).toBe(false));
    });

    it("requires confirmation before disabling the global built-in job", async () => {
        const h = fixture();
        renderPane(h.client);
        fireEvent.click(await screen.findByRole("tab", { name: /schedules.tabs.builtin/ }));
        const jobRow = screen.getByRole("button", { name: /Memory consolidation/ });
        const toggle = within(jobRow.parentElement as HTMLElement).getByRole("switch");
        fireEvent.click(toggle);

        expect(screen.getByText("schedules.disableGlobalTitle")).toBeTruthy();
        expect(h.jobs.find((job) => job.id === "memory-dream")?.enabled).toBe(true);
        fireEvent.click(screen.getByRole("button", { name: "schedules.actionDisable" }));
        await waitFor(() =>
            expect(h.jobs.find((job) => job.id === "memory-dream")?.enabled).toBe(false),
        );
    });

    it("re-selects the focus job on a new focusSeq and opens overview requests after mount", async () => {
        const h = fixture();
        const { rerender } = renderPane(h.client, { focusJobId: "job-a", focusSeq: 1 });
        expect(await screen.findByText("Prompt for Workspace daily")).toBeTruthy();

        fireEvent.click(screen.getByRole("button", { name: /Legacy task/ }));
        expect(await screen.findByText("Prompt for Legacy task")).toBeTruthy();

        rerender(
            <SchedulesPane
                client={h.client}
                mode="workspace"
                targetCwd="/repo/a"
                targetLabel="repo-a"
                targets={targets}
                canLocateJob={() => true}
                focusJobId="job-a"
                focusSeq={2}
                onOpenSession={() => {}}
                onLocateJob={() => {}}
                onJumpSection={() => {}}
            />,
        );
        expect(await screen.findByText("Prompt for Workspace daily")).toBeTruthy();

        rerender(
            <SchedulesPane
                client={h.client}
                mode="workspace"
                targetCwd="/repo/a"
                targetLabel="repo-a"
                targets={targets}
                canLocateJob={() => true}
                focusJobId="job-a"
                focusSeq={3}
                focusOpenOverview
                onOpenSession={() => {}}
                onLocateJob={() => {}}
                onJumpSection={() => {}}
            />,
        );
        expect(await screen.findByText("schedules.overviewTitle")).toBeTruthy();
    });

    it("shows next_run_at and offers re-enable or raise-limit actions for auto-disabled jobs", async () => {
        const h = fixture();
        h.jobs.push(
            makeJob("job-broken", "Broken daily", {
                enabled: false,
                disabled_reason: "disabled after 5 consecutive failure(s)",
                consecutive_failures: 5,
                next_run_at: undefined,
            }),
            makeJob("job-done", "Finished once", {
                enabled: false,
                disabled_reason: "completed 1 of 1 scheduled run(s)",
                run_count: 1,
                max_runs: 1,
            }),
            makeJob("job-next", "Scheduled daily", {
                next_run_at: new Date(Date.now() + 3600_000).toISOString(),
            }),
        );
        renderPane(h.client, { focusJobId: "job-next" });

        expect(await screen.findByText("schedules.nextRunLabel")).toBeTruthy();
        expect(screen.queryByRole("button", { name: "schedules.reenableAction" })).toBeNull();
        const nextRow = screen
            .getAllByText("Scheduled daily")
            .find((el) => el.classList.contains("schedule-summary-title"))
            ?.closest(".schedule-summary");
        expect(nextRow?.querySelector(".schedule-summary-last-run")?.textContent).toBe(
            "schedules.nextRun",
        );

        fireEvent.click(await screen.findByRole("button", { name: /Broken daily/ }));
        fireEvent.click(await screen.findByRole("button", { name: "schedules.reenableAction" }));
        await waitFor(() =>
            expect(h.jobs.find((job) => job.id === "job-broken")?.enabled).toBe(true),
        );

        fireEvent.click(await screen.findByRole("button", { name: /Finished once/ }));
        fireEvent.click(
            await screen.findByRole("button", { name: "schedules.raiseMaxRunsAction" }),
        );
        expect(await screen.findByText("schedules.editTitle")).toBeTruthy();
        // Caps auto-open the advanced section; picking custom pre-fills run_count + 1.
        expect(
            await screen.findByRole("combobox", { name: "schedules.fieldMaxRuns" }),
        ).toBeTruthy();
        const user = userEvent.setup({ delay: null });
        await user.click(screen.getByRole("combobox", { name: "schedules.fieldMaxRuns" }));
        await user.click(
            await screen.findByRole("option", { name: "schedules.maxRunsMode.custom" }),
        );
        expect(
            (screen.getByLabelText("schedules.fieldMaxRunsCustom") as HTMLInputElement).value,
        ).toBe("2");
    });

    it("confirms disabling memory-dream from the edit dialog and surfaces DreamOptions + jump action", async () => {
        const h = fixture();
        const onJumpSection = vi.fn();
        renderPane(h.client, { focusJobId: "memory-dream", onJumpSection });

        expect(await screen.findByText("schedules.detailDreamOptions")).toBeTruthy();
        expect(screen.queryByText("schedules.detailSession")).toBeNull();
        expect(screen.queryByText("schedules.columnCommand")).toBeNull();
        fireEvent.click(screen.getByRole("button", { name: "schedules.openMemoryConsolidation" }));
        expect(onJumpSection).toHaveBeenCalledWith("memory");

        fireEvent.click(screen.getByRole("button", { name: "schedules.actionEdit" }));
        const enabledSwitch = await screen.findByRole("switch", { name: "schedules.fieldEnabled" });
        fireEvent.click(enabledSwitch);
        fireEvent.click(screen.getByRole("button", { name: "schedules.actionSave" }));

        expect(await screen.findByText("schedules.disableGlobalTitle")).toBeTruthy();
        expect(h.jobs.find((job) => job.id === "memory-dream")?.enabled).toBe(true);
        fireEvent.click(screen.getByRole("button", { name: "schedules.actionDisable" }));
        await waitFor(() =>
            expect(h.jobs.find((job) => job.id === "memory-dream")?.enabled).toBe(false),
        );
    });

    it("renders natural-language cron with raw title, pinned session shortcut, and execution options", async () => {
        const h = fixture();
        h.jobs.push(
            makeJob("job-pinned", "Pinned daily", {
                pinnedSessionId: "sess-123",
                run_on_startup: true,
                max_runs: 10,
                run_count: 3,
            }),
        );
        const onOpenSession = vi.fn();
        renderPane(h.client, { focusJobId: "job-pinned", onOpenSession });

        const scheduleEls = await screen.findAllByText("Daily at 09:00");
        expect(scheduleEls.length).toBeGreaterThan(0);
        expect(scheduleEls[0]?.getAttribute("title")).toBe("0 9 * * *");
        expect(screen.queryByText("schedules.columnCommand")).toBeNull();
        expect(screen.getByText("schedules.detailOptions")).toBeTruthy();

        fireEvent.click(screen.getByRole("button", { name: "schedules.openPinnedSession" }));
        expect(onOpenSession).toHaveBeenCalledWith("/repo/a", "sess-123");
    });

    it("does not disable the open form dialog during a background list refetch", async () => {
        let resolveRefetch!: (value: { jobs: Job[] }) => void;
        let listCount = 0;
        const h = fixture();
        const originalCallProcess = h.client.callProcess;
        h.client.callProcess = vi.fn(async (method: string, params: Record<string, unknown>) => {
            if (method === "jobs.list") {
                listCount += 1;
                if (listCount === 2) {
                    return new Promise((resolve) => {
                        resolveRefetch = resolve;
                    });
                }
            }
            return originalCallProcess(method, params);
        }) as unknown as TacoClient["callProcess"];
        const env = queryWrapper();
        render(
            <SchedulesPane
                client={h.client}
                mode="workspace"
                targetCwd="/repo/a"
                targetLabel="repo-a"
                targets={targets}
                focusJobId="job-a"
                canLocateJob={() => true}
                onOpenSession={() => {}}
                onLocateJob={() => {}}
                onJumpSection={() => {}}
            />,
            { wrapper: env.wrapper },
        );

        await screen.findByRole("button", { name: /Workspace daily/ });
        fireEvent.click(screen.getByRole("button", { name: "schedules.actionEdit" }));
        const saveBtn = (await screen.findByRole("button", {
            name: "schedules.actionSave",
        })) as HTMLButtonElement;
        await waitFor(() => expect(saveBtn.disabled).toBe(false));

        // Trigger a background list refresh while editing.
        void env.queryClient.invalidateQueries();
        await waitFor(() => expect(listCount).toBe(2));
        expect(saveBtn.disabled).toBe(false);
        expect((screen.getByLabelText("schedules.fieldName") as HTMLInputElement).disabled).toBe(
            false,
        );
        resolveRefetch({ jobs: h.jobs.map((job) => ({ ...job })) });
    });
});
