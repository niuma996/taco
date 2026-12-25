import type { Job } from "@taco-ai/protocol";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AllSchedulesDrawer } from "../../../src/components/schedules/AllSchedulesDrawer";
import type { ScheduleTargets } from "../../../src/components/schedules/scheduleTypes";

vi.mock("react-i18next", () => ({
    useTranslation: () => ({ t: (key: string) => key, i18n: { language: "en" } }),
}));

afterEach(cleanup);

function job(id: string, name: string, over: Partial<Job> = {}): Job {
    return {
        id,
        name,
        schedule: { kind: "cron", expr: "0 9 * * *" },
        command: "agent.invoke",
        args: { workspace: "/repo/a", prompt: "run" },
        enabled: true,
        run_on_startup: false,
        history: [],
        ...over,
    };
}

const jobs = [
    job("a", "Workspace A"),
    job("b", "Workspace B", { args: { workspace: "/repo/b", prompt: "B" } }),
    job("bot", "Bot task", { args: { workspace: "bot://eng", prompt: "Bot" } }),
    job("im", "IM task", { args: { workspace: "im://slack/U1/C1", prompt: "IM" } }),
    job("orphan", "Orphan task", { args: { workspace: "/removed", prompt: "gone" } }),
    job("dream", "Memory consolidation", {
        command: "memory.dream",
        builtin: true,
        args: {},
    }),
];

const targets: ScheduleTargets = {
    "/repo/a": { label: "repo-a", detail: "/repo/a" },
    "/repo/b": { label: "repo-b", detail: "/repo/b" },
    "bot://eng": { label: "Engineer", detail: "@eng" },
    "im://slack/U1/C1": { label: "#engineering", detail: "im://slack/U1/C1" },
};

function renderDrawer(over: Partial<Parameters<typeof AllSchedulesDrawer>[0]> = {}) {
    return render(
        <AllSchedulesDrawer
            open
            jobs={jobs}
            targets={targets}
            canLocateJob={(item) =>
                !item.builtin &&
                typeof item.args.workspace === "string" &&
                targets[item.args.workspace] !== undefined
            }
            onClose={() => {}}
            onLocateJob={() => {}}
            onToggleJob={() => {}}
            onDeleteJob={() => {}}
            {...over}
        />,
    );
}

describe("AllSchedulesDrawer", () => {
    it("shows the complete machine-wide collection and filters by dimension", () => {
        renderDrawer();
        for (const name of [
            "Workspace A",
            "Workspace B",
            "Bot task",
            "IM task",
            "Orphan task",
            "Memory consolidation",
        ]) {
            expect(screen.getByText(name)).toBeTruthy();
        }

        fireEvent.click(screen.getByRole("radio", { name: "schedules.dimension.bot" }));
        expect(screen.getByText("Bot task")).toBeTruthy();
        expect(screen.queryByText("Workspace A")).toBeNull();
        expect(screen.queryByText("IM task")).toBeNull();
        expect(screen.queryByText("Memory consolidation")).toBeNull();
    });

    it("locates known targets and keeps orphan or builtin location disabled", () => {
        const onLocateJob = vi.fn();
        renderDrawer({ onLocateJob });
        const row = screen.getByText("Workspace B").closest("li") as HTMLElement;
        fireEvent.click(within(row).getByRole("button", { name: "schedules.locate" }));
        expect(onLocateJob).toHaveBeenCalledWith(jobs[1]);

        const orphanRow = screen.getByText("Orphan task").closest("li") as HTMLElement;
        expect(within(orphanRow).getByRole("button", { name: "schedules.locate" })).toHaveProperty(
            "disabled",
            true,
        );
        const builtinRow = screen.getByText("Memory consolidation").closest("li") as HTMLElement;
        expect(within(builtinRow).getByRole("button", { name: "schedules.locate" })).toHaveProperty(
            "disabled",
            true,
        );
    });

    it("respects the modal-level canLocateJob check even when a label exists", () => {
        const onLocateJob = vi.fn();
        renderDrawer({
            onLocateJob,
            canLocateJob: (item) => item.id !== "b",
        });
        const row = screen.getByText("Workspace B").closest("li") as HTMLElement;
        const button = within(row).getByRole("button", { name: "schedules.locate" });
        expect(button).toHaveProperty("disabled", true);
        fireEvent.click(button);
        expect(onLocateJob).not.toHaveBeenCalled();
    });

    it("routes toggle and delete actions without special-casing orphans", () => {
        const onToggleJob = vi.fn();
        const onDeleteJob = vi.fn();
        renderDrawer({ onToggleJob, onDeleteJob });
        const row = screen.getByText("Orphan task").closest("li") as HTMLElement;
        fireEvent.click(within(row).getByRole("switch"));
        expect(onToggleJob).toHaveBeenCalledWith(jobs[4], false);
        fireEvent.click(within(row).getByRole("button", { name: "schedules.actionDelete" }));
        expect(onDeleteJob).toHaveBeenCalledWith(jobs[4]);
        const builtinRow = screen.getByText("Memory consolidation").closest("li") as HTMLElement;
        expect(
            within(builtinRow).getByRole("button", { name: "schedules.deleteDisabled" }),
        ).toHaveProperty("disabled", true);
    });

    it("filters rows immediately from the always-visible search box and updates the count badge", () => {
        renderDrawer();
        expect(screen.getByText("6")).toBeTruthy();
        const search = screen.getByRole("textbox", { name: "pane.searchLabel" });
        fireEvent.change(search, { target: { value: "Orphan" } });
        expect(screen.getByText("1/6")).toBeTruthy();
        expect(screen.getByText("Orphan task")).toBeTruthy();
        expect(screen.queryByText("Workspace A")).toBeNull();
    });
});
