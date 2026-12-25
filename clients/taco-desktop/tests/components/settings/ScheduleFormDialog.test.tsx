import type { Job } from "@taco-ai/protocol";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ScheduleFormDialog } from "../../../src/components/settings/ScheduleFormDialog";

vi.mock("react-i18next", () => ({
    useTranslation: () => ({
        t: (key: string, opts?: Record<string, unknown>) =>
            opts ? `${key}:${JSON.stringify(opts)}` : key,
        i18n: { language: "en" },
    }),
}));

afterEach(cleanup);

function job(overrides: Partial<Job> = {}): Job {
    return {
        id: "job-a",
        name: "Job A",
        schedule: { kind: "interval", ms: 60_000 },
        command: "agent.invoke",
        args: { workspace: "/tmp/repo", prompt: "Existing prompt" },
        enabled: true,
        run_on_startup: false,
        sessionStrategy: "pin",
        ...overrides,
    };
}

function deferred() {
    let resolve!: () => void;
    let reject!: (error: Error) => void;
    const promise = new Promise<void>((yes, no) => {
        resolve = yes;
        reject = no;
    });
    return { promise, resolve, reject };
}

function saveButton(edit = true) {
    return screen.getByRole("button", {
        name: edit ? "schedules.actionSave" : "schedules.actionCreate",
    });
}

async function ready(edit = true) {
    await waitFor(() => expect(saveButton(edit)).toHaveProperty("disabled", false));
}

async function choose(label: string, option: string) {
    const user = userEvent.setup({ delay: null });
    await user.click(screen.getByRole("combobox", { name: label }));
    await user.click(await screen.findByRole("option", { name: option }));
}

async function fillNewAgent(name = "Morning report", prompt = "Summarize overnight changes") {
    const user = userEvent.setup({ delay: null });
    await user.clear(screen.getByLabelText("schedules.fieldName"));
    await user.type(screen.getByLabelText("schedules.fieldName"), name);
    await user.clear(screen.getByLabelText("schedules.detailPrompt"));
    await user.type(screen.getByLabelText("schedules.detailPrompt"), prompt);
}

describe("ScheduleFormDialog structured agent fields", () => {
    it("creates an agent.invoke job from prompt, preset schedule and defaults without JSON or command inputs", async () => {
        const onSave = vi.fn();
        render(
            <ScheduleFormDialog
                open
                defaultWorkspace="/repo/a"
                onSave={onSave}
                onCancel={vi.fn()}
            />,
        );

        expect(screen.queryByLabelText(/fieldArgs/)).toBeNull();
        expect(screen.queryByLabelText(/fieldCommand/)).toBeNull();
        expect(screen.queryByLabelText(/fieldIntervalMs/)).toBeNull();

        await fillNewAgent();
        await ready(false);
        fireEvent.click(saveButton(false));

        await waitFor(() => expect(onSave).toHaveBeenCalledTimes(1));
        expect(onSave.mock.calls[0]?.[0]).toMatchObject({
            name: "Morning report",
            command: "agent.invoke",
            schedule: { kind: "cron", expr: "0 9 * * *" },
            args: { workspace: "/repo/a", prompt: "Summarize overnight changes" },
            sessionStrategy: "pin",
            enabled: true,
        });
    });

    it("switches between preset, interval with unit and custom cron cleanly", async () => {
        const onSave = vi.fn();
        render(
            <ScheduleFormDialog
                open
                defaultWorkspace="/repo/a"
                onSave={onSave}
                onCancel={vi.fn()}
            />,
        );
        await fillNewAgent();

        fireEvent.click(screen.getByRole("radio", { name: "schedules.scheduleMode.interval" }));
        fireEvent.change(screen.getByLabelText("schedules.intervalValueLabel"), {
            target: { value: "2" },
        });
        await choose("schedules.intervalUnitLabel", "schedules.intervalUnit.hour");
        await ready(false);
        fireEvent.click(saveButton(false));
        await waitFor(() => expect(onSave).toHaveBeenCalledTimes(1));
        expect(onSave.mock.calls[0]?.[0]?.schedule).toEqual({ kind: "interval", ms: 7_200_000 });
    });

    it("forces IM reuse with read-only session explanation and preserves extra args keys on edit", async () => {
        const onSave = vi.fn();
        const existing = job({
            args: { workspace: "im://slack/U1/C1", prompt: "Old prompt", keepMe: "yes" },
            sessionStrategy: "reuse",
        });
        render(<ScheduleFormDialog open existing={existing} onSave={onSave} onCancel={vi.fn()} />);
        await ready();
        expect(screen.queryByRole("combobox", { name: "schedules.detailSession" })).toBeNull();
        expect(screen.getByText("schedules.sessionStrategyImHint")).toBeTruthy();

        const prompt = screen.getByLabelText("schedules.detailPrompt");
        fireEvent.change(prompt, { target: { value: "New IM prompt" } });
        await ready();
        fireEvent.click(saveButton());
        await waitFor(() => expect(onSave).toHaveBeenCalledTimes(1));
        const payload = onSave.mock.calls[0]?.[0];
        expect(payload.sessionStrategy).toBe("reuse");
        expect(payload.args).toEqual({
            workspace: "im://slack/U1/C1",
            prompt: "New IM prompt",
            keepMe: "yes",
        });
    });

    it("edits max_runs custom value and failure breaker with validation and preserves non-IM pin/new selection", async () => {
        const onSave = vi.fn();
        const existing = job({
            run_count: 3,
            max_runs: 3,
            disabled_reason: "completed 3 of 3 scheduled run(s)",
        });
        render(<ScheduleFormDialog open existing={existing} onSave={onSave} onCancel={vi.fn()} />);
        await ready();

        // Existing caps auto-expand the advanced section in custom mode.
        const maxRuns = screen.getByLabelText("schedules.fieldMaxRunsCustom") as HTMLInputElement;
        expect(maxRuns.value).toBe("3");

        fireEvent.change(maxRuns, { target: { value: "0" } });
        await waitFor(() => expect(saveButton()).toHaveProperty("disabled", true));

        fireEvent.change(maxRuns, { target: { value: "10" } });
        fireEvent.change(screen.getByLabelText("schedules.fieldBreaker"), {
            target: { value: "2" },
        });
        await choose("schedules.detailSession", "schedules.strategyNew");
        await ready();
        fireEvent.click(saveButton());
        await waitFor(() => expect(onSave).toHaveBeenCalledTimes(1));
        expect(onSave.mock.calls[0]?.[0]).toMatchObject({
            max_runs: 10,
            max_consecutive_failures: 2,
            sessionStrategy: "new",
        });
    });

    it("collapses advanced options by default and supports unlimited / once / custom max_runs modes", async () => {
        const onSave = vi.fn();
        render(
            <ScheduleFormDialog
                open
                defaultWorkspace="/repo/a"
                onSave={onSave}
                onCancel={vi.fn()}
            />,
        );
        await fillNewAgent();
        expect(screen.queryByRole("combobox", { name: "schedules.fieldMaxRuns" })).toBeNull();

        fireEvent.click(screen.getByRole("button", { name: "schedules.advancedExpand" }));
        const modeSelect = await screen.findByRole("combobox", {
            name: "schedules.fieldMaxRuns",
        });
        expect(modeSelect.textContent).toContain("schedules.maxRunsMode.unlimited");

        await choose("schedules.fieldMaxRuns", "schedules.maxRunsMode.once");
        expect(screen.queryByLabelText("schedules.fieldMaxRunsCustom")).toBeNull();
        await ready(false);
        fireEvent.click(saveButton(false));
        await waitFor(() => expect(onSave).toHaveBeenCalledTimes(1));
        expect(onSave.mock.calls[0]?.[0]?.max_runs).toBe(1);
    });

    it("pre-fills custom max_runs above run_count when switching from another mode", async () => {
        const onSave = vi.fn();
        render(
            <ScheduleFormDialog
                open
                existing={job({ run_count: 4 })}
                onSave={onSave}
                onCancel={vi.fn()}
            />,
        );
        await ready();
        fireEvent.click(screen.getByRole("button", { name: "schedules.advancedExpand" }));
        await choose("schedules.fieldMaxRuns", "schedules.maxRunsMode.custom");
        const custom = screen.getByLabelText("schedules.fieldMaxRunsCustom") as HTMLInputElement;
        expect(custom.value).toBe("5");

        fireEvent.change(custom, { target: { value: "12" } });
        await ready();
        fireEvent.click(saveButton());
        await waitFor(() => expect(onSave).toHaveBeenCalledTimes(1));
        expect(onSave.mock.calls[0]?.[0]?.max_runs).toBe(12);
    });
});

describe("ScheduleFormDialog memory.dream branch", () => {
    function dreamJob(args: Record<string, unknown> = {}) {
        return job({
            id: "memory-dream",
            name: "Memory consolidation",
            command: "memory.dream",
            builtin: true,
            run_on_startup: true,
            args: {
                minHours: 24,
                staleDays: 90,
                staleDaysDurable: 180,
                archiveCleanupEnabled: false,
                archiveRetentionDays: 7,
                ...args,
            },
        });
    }

    it("hides prompt/command/session fields and saves merged DreamOptions with schedule changes", async () => {
        const onSave = vi.fn();
        render(
            <ScheduleFormDialog
                open
                existing={dreamJob({ extraKeep: 1 })}
                onSave={onSave}
                onCancel={vi.fn()}
            />,
        );
        await ready();

        expect(screen.queryByLabelText("schedules.detailPrompt")).toBeNull();
        expect(screen.queryByLabelText("schedules.fieldBreaker")).toBeNull();
        expect(screen.getByLabelText("schedules.fieldName")).toHaveProperty("disabled", true);
        const startupSwitch = screen.getByRole("switch", {
            name: "schedules.fieldRunOnStartup",
        });
        expect(startupSwitch).toHaveProperty("disabled", true);
        expect(startupSwitch.getAttribute("aria-checked")).toBe("true");

        fireEvent.change(screen.getByLabelText("memory.dream.minHours"), {
            target: { value: "48" },
        });
        await ready();
        fireEvent.click(saveButton());
        await waitFor(() => expect(onSave).toHaveBeenCalledTimes(1));
        const payload = onSave.mock.calls[0]?.[0];
        expect(payload.command).toBe("memory.dream");
        expect(payload.run_on_startup).toBe(true);
        expect(payload.args).toMatchObject({ minHours: 48, staleDays: 90, extraKeep: 1 });
    });

    it("blocks save while a DreamOptions value is out of range", async () => {
        render(
            <ScheduleFormDialog open existing={dreamJob()} onSave={vi.fn()} onCancel={vi.fn()} />,
        );
        await ready();
        fireEvent.change(screen.getByLabelText("memory.dream.staleDays"), {
            target: { value: "3" },
        });
        await waitFor(() => expect(saveButton()).toHaveProperty("disabled", true));
    });
});

describe("ScheduleFormDialog legacy command read-only branch", () => {
    it("shows args read-only without a save button and closes via cancel", () => {
        const onSave = vi.fn();
        const onCancel = vi.fn();
        render(
            <ScheduleFormDialog
                open
                existing={job({ command: "legacy.exec", args: { cmd: "ls" } })}
                onSave={onSave}
                onCancel={onCancel}
            />,
        );
        expect(screen.queryByRole("button", { name: "schedules.actionSave" })).toBeNull();
        expect(screen.getByText("schedules.legacyReadOnlyHint")).toBeTruthy();
        fireEvent.click(screen.getByRole("button", { name: "schedules.closeForm" }));
        expect(onCancel).toHaveBeenCalledTimes(1);
        expect(onSave).not.toHaveBeenCalled();
    });
});

describe("ScheduleFormDialog async submit contract", () => {
    it("blocks synchronous duplicates and stays busy until onSave resolves", async () => {
        const { promise, resolve } = deferred();
        const onSave = vi.fn(() => promise);
        render(
            <ScheduleFormDialog
                open
                defaultWorkspace="/tmp/repo"
                onSave={onSave}
                onCancel={vi.fn()}
            />,
        );
        await fillNewAgent("Lock test", "Run once");
        await ready(false);

        const save = saveButton(false);
        act(() => {
            fireEvent.click(save);
            fireEvent.click(save);
        });
        await waitFor(() => expect(onSave).toHaveBeenCalledTimes(1));
        await waitFor(() => expect(save).toHaveProperty("disabled", true));
        resolve();
        await waitFor(() => expect(save).toHaveProperty("disabled", false));
    });

    it("retains the draft after a rejected save and shows the parent error", async () => {
        const { promise, reject } = deferred();
        const onSave = vi.fn(() => promise);
        const { rerender } = render(
            <ScheduleFormDialog
                open
                defaultWorkspace="/tmp/repo"
                onSave={onSave}
                onCancel={vi.fn()}
            />,
        );
        await fillNewAgent("Keep draft", "Do work");
        await ready(false);

        fireEvent.click(saveButton(false));
        await waitFor(() => expect(onSave).toHaveBeenCalledTimes(1));
        await act(async () => reject(new Error("daemon rejected")));
        rerender(
            <ScheduleFormDialog
                open
                defaultWorkspace="/tmp/repo"
                onSave={onSave}
                errorMessage="daemon rejected"
                onCancel={vi.fn()}
            />,
        );
        expect(await screen.findByRole("alert")).toHaveProperty("textContent", "daemon rejected");
        expect((screen.getByLabelText("schedules.fieldName") as HTMLInputElement).value).toBe(
            "Keep draft",
        );
        await waitFor(() => expect(saveButton(false)).toHaveProperty("disabled", false));
    });

    it("does not submit an unmounted form after validation settles", async () => {
        const onSave = vi.fn();
        const { unmount } = render(
            <ScheduleFormDialog
                open
                defaultWorkspace="/tmp/repo"
                onSave={onSave}
                onCancel={vi.fn()}
            />,
        );
        await fillNewAgent();
        await ready(false);
        unmount();
        expect(onSave).not.toHaveBeenCalled();
    });

    it("renders SettingsRow toggles that respond to row-label clicks", () => {
        render(
            <ScheduleFormDialog
                open
                defaultWorkspace="/tmp/repo"
                onSave={vi.fn()}
                onCancel={vi.fn()}
            />,
        );
        fireEvent.click(screen.getByRole("button", { name: "schedules.advancedExpand" }));
        const toggle = screen.getByRole("switch", { name: "schedules.fieldEnabled" });
        expect(toggle.getAttribute("aria-checked")).toBe("true");
        fireEvent.click(toggle);
        expect(toggle.getAttribute("aria-checked")).toBe("false");
    });
});
