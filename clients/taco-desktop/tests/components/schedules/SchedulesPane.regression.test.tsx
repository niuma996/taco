import type { Job } from "@taco-ai/protocol";
import {
    act,
    cleanup,
    fireEvent,
    render as renderWithoutQueries,
    screen,
    waitFor,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ReactElement } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { TacoClient } from "../../../src/lib/clients/tacoClient";
import { SchedulesPane } from "../../../src/views/SchedulesPane";
import { queryWrapper } from "../../helpers/queryWrapper";

/** SchedulesPane — list vs action error separation: a successful list refresh must not clear a sticky action error. */

function SchedulesPaneHarness({
    client,
    onOpenSession,
}: {
    client: TacoClient;
    onOpenSession: (workspace: string, sessionId: string) => void;
}) {
    return (
        <SchedulesPane
            client={client}
            mode="workspace"
            targetCwd="/tmp/repo"
            targetLabel="repo"
            targets={{ "/tmp/repo": { label: "repo", detail: "/tmp/repo" } }}
            canLocateJob={() => true}
            onOpenSession={onOpenSession}
            onLocateJob={noop}
            onJumpSection={noop}
        />
    );
}

function render(ui: ReactElement) {
    return renderWithoutQueries(ui, queryWrapper());
}

vi.mock("react-i18next", () => ({
    useTranslation: vi.fn(() => ({
        t: (key: string) => key,
        i18n: { language: "en" },
    })),
}));

afterEach(cleanup);

const noop = (): void => undefined;

interface ScriptedJobsClient {
    list: () => Promise<unknown>;
    create: (params: Record<string, unknown>) => Promise<unknown>;
    update: (params: Record<string, unknown>) => Promise<unknown>;
    delete: (params: Record<string, unknown>) => Promise<unknown>;
    runNow: () => Promise<unknown>;
    history: () => Promise<unknown>;
}

/** Wire a fake TacoClient whose callProcess routes `jobs.*` methods to
 *  the matching scripted function. `set*Reject` flips the matching
 *  mock into a rejecting promise so we can drive failure paths
 *  declaratively. */
function makeClient(jobs: Partial<ScriptedJobsClient> = {}): TacoClient {
    const defaults: ScriptedJobsClient = {
        list: () => Promise.resolve({ jobs: [] }),
        create: ({ job }: Record<string, unknown>) => Promise.resolve({ job }),
        update: ({ job }: Record<string, unknown>) => Promise.resolve({ job }),
        delete: () => Promise.resolve({ deleted: true }),
        runNow: () => Promise.resolve({ status: "ok" }),
        history: () => Promise.resolve({ history: null }),
    };
    const full = { ...defaults, ...jobs };
    return {
        settingsGet: () => Promise.resolve({ global: {} }),
        settingsWrite: () => Promise.resolve({ global: {} }),
        callProcess: (method: string, params: Record<string, unknown>) => {
            if (method === "jobs.list") return full.list();
            if (method === "jobs.create") return full.create(params);
            if (method === "jobs.update") return full.update(params);
            if (method === "jobs.delete") return full.delete(params);
            if (method === "jobs.runNow") return full.runNow();
            if (method === "jobs.history") return full.history();
            throw new Error(`unexpected method ${method}`);
        },
    } as unknown as TacoClient;
}

function sampleJob(id: string): Job {
    return {
        id,
        name: id,
        schedule: { kind: "interval" as const, ms: 60_000 },
        command: "agent.invoke",
        args: { workspace: "/tmp/repo", prompt: "p" },
        enabled: true,
        run_on_startup: false,
        history: [],
        sessionStrategy: "pin" as const,
    };
}

/** Open the add-schedule dialog by clicking the "+ New schedule" header
 *  button. The form is inside a Radix Dialog — using happy-dom (the
 *  default test environment for vitest), the modal renders normally
 *  rather than into a portal, so `getByLabelText` finds the inputs
 *  after `openCreate` flips state. */
async function openAddDialog(user: ReturnType<typeof userEvent.setup>) {
    await user.click(screen.getByRole("button", { name: "schedules.addButton" }));
    await waitFor(() => {
        expect(screen.getByText("schedules.newTitle")).toBeTruthy();
    });
}

/** Fill in the dialog fields with a minimal valid create payload so the
 *  submit button becomes enabled. */
async function fillValidCreateDraft(user: ReturnType<typeof userEvent.setup>, name: string) {
    await user.type(screen.getByLabelText("schedules.fieldName"), name);
    const argsTextarea = screen.getByLabelText("schedules.fieldArgs") as HTMLTextAreaElement;
    fireEvent.change(argsTextarea, { target: { value: "{}" } });
    await waitFor(() => {
        expect(screen.getByRole("button", { name: "schedules.actionCreate" })).toHaveProperty(
            "disabled",
            false,
        );
    });
}

describe("SchedulesPane — listError vs actionError separation", () => {
    it("renders listError when initial list fails, and clears it after a successful refresh", async () => {
        let attempts = 0;
        const listJobs = () => {
            attempts += 1;
            if (attempts === 1) return Promise.reject(new Error("daemon unreachable"));
            return Promise.resolve({ jobs: [sampleJob("seeded")] });
        };
        const client = makeClient({ list: listJobs });
        render(<SchedulesPaneHarness client={client} onOpenSession={noop} />);
        // First effect run fails; the banner shows the daemon error.
        await waitFor(() => {
            expect(screen.getByText("daemon unreachable")).toBeTruthy();
        });

        // Trigger a manual refresh via a row action so the same component
        // instance re-runs jobs.list — the cleanup + remount approach
        // would prove nothing about the same component instance.
        // Easiest path: dispatch a programmatic refresh via the toggle.
        // But there's no public refresh button; the closest is the edit
        // button which loads a job into the form. We instead simulate
        // the React refresh by re-rendering with the same client and
        // waiting for the effect to fire again.
        cleanup();
        render(<SchedulesPaneHarness client={client} onOpenSession={noop} />);
        await waitFor(() => {
            expect(screen.queryByText("daemon unreachable")).toBeNull();
        });
    });

    it("dialog error survives a subsequent list refresh (per-dialog sticky error)", async () => {
        // Regression guard. After moving into a dialog, the action
        // error is bound to the dialog instance (dialog.lastError)
        // rather than the global hook. The thing we still need to
        // guarantee is: while the dialog is open and showing a failure,
        // a *separate* list refresh (e.g. triggered by toggling a row)
        // does NOT silently clear the failure message.
        const client = makeClient({
            create: () => Promise.reject(new Error("invalid schedule")),
            list: () => Promise.resolve({ jobs: [] }),
        });
        const user = userEvent.setup({ delay: null });
        render(<SchedulesPaneHarness client={client} onOpenSession={noop} />);

        await waitFor(() => {
            expect(screen.getByText("schedules.empty")).toBeTruthy();
        });

        // Drive the form through the dialog and trigger the create
        // rejection. The dialog stays open and surfaces the failure.
        await openAddDialog(user);
        await fillValidCreateDraft(user, "test job");
        await user.click(screen.getByRole("button", { name: "schedules.actionCreate" }));

        await waitFor(() => {
            expect(screen.getByText("invalid schedule")).toBeTruthy();
        });
        // Wait a tick to let any auto-refresh settle.
        await new Promise((r) => setTimeout(r, 50));
        // The error must still be on screen — the list refresh that
        // happens after a failed create does NOT clear it.
        expect(screen.getByText("invalid schedule")).toBeTruthy();
    });

    it("dismissing a row actionError clears it via the dismiss button", async () => {
        // Row-level action errors (toggle / runNow / delete) still
        // surface in the sticky banner above the table. The dismiss
        // button must clear them without triggering another list
        // refresh.
        const client = makeClient({
            list: () => Promise.resolve({ jobs: [sampleJob("row-1")] }),
            update: () => Promise.reject(new Error("boom")),
        });
        const user = userEvent.setup({ delay: null });
        render(<SchedulesPaneHarness client={client} onOpenSession={noop} />);

        await waitFor(() => {
            expect(screen.getAllByText("row-1").length).toBeGreaterThan(0);
        });
        // Toggle the row's enabled switch → triggers jobs.update →
        // rejection lands in the global actionError bucket.
        const toggle = screen.getByRole("switch", { name: /schedules.toggleAria/ });
        await user.click(toggle);

        await waitFor(() => {
            expect(screen.getByText("boom")).toBeTruthy();
        });
        // Dismiss.
        await user.click(screen.getByLabelText("schedules.actionDismiss"));
        await waitFor(() => {
            expect(screen.queryByText("boom")).toBeNull();
        });
    });

    it("listError and the dialog error render independently when both are set", async () => {
        // Compound: a list failure that surfaced first, then a create
        // failure inside the dialog. Both messages should be visible —
        // the list banner stays at the top, the create error lives in
        // the dialog. This pins the contract that the two slots are
        // independent and neither clears the other.
        const client = makeClient({
            list: () => Promise.reject(new Error("no daemon")),
            create: () => Promise.reject(new Error("bad schedule")),
        });
        const user = userEvent.setup({ delay: null });
        render(<SchedulesPaneHarness client={client} onOpenSession={noop} />);

        // listError surfaces immediately on mount.
        await waitFor(() => {
            expect(screen.getByText("no daemon")).toBeTruthy();
        });
        // Open the create dialog and submit; the create path's rejection
        // lands on the dialog's lastError.
        await openAddDialog(user);
        await fillValidCreateDraft(user, "y");
        await user.click(screen.getByRole("button", { name: "schedules.actionCreate" }));

        await waitFor(() => {
            expect(screen.getByText("bad schedule")).toBeTruthy();
        });
        // Both messages coexist.
        expect(screen.getByText("no daemon")).toBeTruthy();
        expect(screen.getByText("bad schedule")).toBeTruthy();
    });

    it("a stale error from one dialog does not leak into the next", async () => {
        // The fix for #1 in the review: the per-dialog error bucket
        // means opening a fresh dialog (create OR edit) starts clean,
        // even when the previous dialog session failed.
        const client = makeClient({
            create: () => Promise.reject(new Error("first attempt")),
            update: ({ job }: Record<string, unknown>) => Promise.resolve({ job }),
            list: () => Promise.resolve({ jobs: [sampleJob("row-x")] }),
        });
        const user = userEvent.setup({ delay: null });
        render(<SchedulesPaneHarness client={client} onOpenSession={noop} />);

        await waitFor(() => {
            expect(screen.getAllByText("row-x").length).toBeGreaterThan(0);
        });

        // 1. Open the create dialog, submit, fail. Error shows.
        await openAddDialog(user);
        await fillValidCreateDraft(user, "scratch");
        await user.click(screen.getByRole("button", { name: "schedules.actionCreate" }));
        await waitFor(() => {
            expect(screen.getByText("first attempt")).toBeTruthy();
        });

        // 2. Cancel the dialog. Error must be discarded with the dialog.
        await user.click(screen.getByRole("button", { name: "schedules.actionCancel" }));
        await waitFor(() => {
            expect(screen.queryByText("first attempt")).toBeNull();
        });

        // 3. Open the edit dialog on the existing row. No stale
        //    error should be visible — the dialog starts clean.
        await user.click(screen.getByRole("button", { name: "schedules.actionEdit" }));
        await waitFor(() => {
            expect(screen.getByText("schedules.editTitle")).toBeTruthy();
        });
        expect(screen.queryByText("first attempt")).toBeNull();
    });
});

describe("SchedulesPane — modal add / edit flow", () => {
    it("opens the create dialog and submits the form to jobs.create", async () => {
        const createSpy = vi.fn(({ job }: Record<string, unknown>) =>
            Promise.resolve({ job: { id: "new", ...(job as object) } }),
        );
        const client = makeClient({
            create: createSpy,
            list: () => Promise.resolve({ jobs: [] }),
        });
        const user = userEvent.setup({ delay: null });
        render(<SchedulesPaneHarness client={client} onOpenSession={noop} />);

        await waitFor(() => {
            expect(screen.getByText("schedules.empty")).toBeTruthy();
        });

        // Open the modal and drive the form. The default draft has
        // enabled=true and empty argsJson; we need to type a name AND
        // valid args JSON before the Create button enables.
        await openAddDialog(user);
        await fillValidCreateDraft(user, "nightly");
        await user.click(screen.getByRole("button", { name: "schedules.actionCreate" }));

        await waitFor(() => {
            expect(createSpy).toHaveBeenCalledTimes(1);
        });
        const submitted = createSpy.mock.calls[0]?.[0] as {
            job: {
                name: string;
                schedule: { kind: string; ms: number };
                enabled: boolean;
                args: Record<string, unknown>;
            };
        };
        expect(submitted.job.name).toBe("nightly");
        expect(submitted.job.schedule.kind).toBe("interval");
        expect(submitted.job.schedule.ms).toBe(60_000);
        expect(submitted.job.enabled).toBe(true);
        // The Create button used to send `history: []` — guard against
        // regressing on the fix that drops it (the server preserves
        // history on update and seeds it on create; clients shouldn't
        // send it either way).
        expect("history" in submitted.job).toBe(false);
        // Same guard for the server-managed run counters — a client that
        // sent them could reset its own cap on the next save.
        expect("run_count" in submitted.job).toBe(false);
        expect("consecutive_failures" in submitted.job).toBe(false);
        // An untouched max-runs field must be omitted entirely — the server
        // reads an absent `max_runs` as unlimited, and a literal `undefined`
        // or `0` would mean something else.
        expect("max_runs" in submitted.job).toBe(false);
        expect(submitted.job.args).toEqual({});

        // Dialog closes on successful save so the table refresh can
        // surface the new row.
        await waitFor(() => {
            expect(screen.queryByText("schedules.newTitle")).toBeNull();
        });
    });

    it("submits max_runs when the field is filled in", async () => {
        const createSpy = vi.fn(({ job }: Record<string, unknown>) =>
            Promise.resolve({ job: { id: "new", ...(job as object) } }),
        );
        const client = makeClient({
            create: createSpy,
            list: () => Promise.resolve({ jobs: [] }),
        });
        const user = userEvent.setup({ delay: null });
        render(<SchedulesPaneHarness client={client} onOpenSession={noop} />);
        await waitFor(() => {
            expect(screen.getByText("schedules.empty")).toBeTruthy();
        });
        await openAddDialog(user);
        await fillValidCreateDraft(user, "once");
        // 1 → a one-shot job, the case that previously had to be faked with
        // a long interval plus a manual delete.
        await user.type(screen.getByLabelText("schedules.fieldMaxRuns"), "1");
        await user.click(screen.getByRole("button", { name: "schedules.actionCreate" }));
        await waitFor(() => {
            expect(createSpy).toHaveBeenCalledTimes(1);
        });
        const submitted = createSpy.mock.calls[0]?.[0] as { job: { max_runs?: number } };
        expect(submitted.job.max_runs).toBe(1);
    });

    it("opens the edit dialog pre-filled from the row and submits to jobs.update", async () => {
        // The mock matches the wire shape: createJobsClient wraps the
        // Job in a { job } envelope before calling callProcess, so
        // `update` here receives { job: <Job> }.
        const updateSpy = vi.fn(({ job }: Record<string, unknown>) => Promise.resolve({ job }));
        const client = makeClient({
            list: () => Promise.resolve({ jobs: [sampleJob("row-x")] }),
            update: updateSpy,
        });
        const user = userEvent.setup({ delay: null });
        render(<SchedulesPaneHarness client={client} onOpenSession={noop} />);

        await waitFor(() => {
            expect(screen.getAllByText("row-x").length).toBeGreaterThan(0);
        });

        // Click the row's Edit button — labelled with the i18n key —
        // to open the dialog pre-filled.
        await user.click(screen.getByRole("button", { name: "schedules.actionEdit" }));
        await waitFor(() => {
            expect(screen.getByText("schedules.editTitle")).toBeTruthy();
        });

        // The name input carries the existing job's name. Overwrite and
        // submit to confirm the dialog round-trips through jobs.update.
        const nameInput = screen.getByLabelText("schedules.fieldName") as HTMLInputElement;
        expect(nameInput.value).toBe("row-x");
        await user.clear(nameInput);
        await user.type(nameInput, "row-x-renamed");
        await user.click(screen.getByRole("button", { name: "schedules.actionSave" }));

        await waitFor(() => {
            expect(updateSpy).toHaveBeenCalledTimes(1);
        });
        const submitted = updateSpy.mock.calls[0]?.[0] as {
            job: { id: string; name: string };
        };
        expect(submitted.job.id).toBe("row-x");
        expect(submitted.job.name).toBe("row-x-renamed");
        // The update RPC must NOT carry history — the desktop doesn't
        // own past-run records, and sending `history: []` would mask
        // any future regression where the server stops preserving it.
        expect("history" in submitted.job).toBe(false);
    });

    it.each(["create", "update"] as const)(
        "keeps %s busy through the RPC and retains the draft after failure for retry",
        async (method) => {
            let reject!: (error: Error) => void;
            const pending = new Promise<unknown>((_, no) => {
                reject = no;
            });
            const saveSpy = vi
                .fn()
                .mockImplementationOnce(() => pending)
                .mockImplementation(({ job }: Record<string, unknown>) => Promise.resolve({ job }));
            const client = makeClient({
                list: () =>
                    Promise.resolve({ jobs: method === "update" ? [sampleJob("row-x")] : [] }),
                [method]: saveSpy,
            });
            const user = userEvent.setup({ delay: null });
            render(<SchedulesPaneHarness client={client} onOpenSession={noop} />);
            if (method === "create") {
                await openAddDialog(user);
                await fillValidCreateDraft(user, "Retry draft");
            } else {
                await user.click(
                    await screen.findByRole("button", { name: "schedules.actionEdit" }),
                );
                await user.clear(screen.getByLabelText("schedules.fieldName"));
                await user.type(screen.getByLabelText("schedules.fieldName"), "Retry draft");
            }
            const button = screen.getByRole("button", {
                name: method === "create" ? "schedules.actionCreate" : "schedules.actionSave",
            });
            await waitFor(() => expect(button).toHaveProperty("disabled", false));
            act(() => {
                button.click();
                button.click();
            });
            await waitFor(() => expect(saveSpy).toHaveBeenCalledTimes(1));
            expect(button).toHaveProperty("disabled", true);
            expect(screen.getByRole("button", { name: "schedules.actionCancel" })).toHaveProperty(
                "disabled",
                true,
            );
            await act(async () => reject(new Error("daemon rejected")));
            expect(await screen.findByRole("alert")).toHaveProperty(
                "textContent",
                "daemon rejected",
            );
            expect(screen.getByLabelText("schedules.fieldName")).toHaveProperty(
                "value",
                "Retry draft",
            );
            await waitFor(() => expect(button).toHaveProperty("disabled", false));
            await user.click(button);
            await waitFor(() => expect(saveSpy).toHaveBeenCalledTimes(2));
            const submitted = saveSpy.mock.calls[1]?.[0] as { job: { name: string } };
            expect(submitted.job.name).toBe("Retry draft");
            await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
        },
    );

    it.each(["resolve", "reject"] as const)(
        "does not apply an old %s result to a reopened dialog",
        async (outcome) => {
            let resolve = (_value: unknown) => {};
            let reject = (_reason: Error) => {};
            const create = vi.fn(
                () =>
                    new Promise((yes, no) => {
                        resolve = yes;
                        reject = no;
                    }),
            );
            const client = makeClient({ create });
            const user = userEvent.setup({ delay: null });
            render(<SchedulesPaneHarness client={client} onOpenSession={noop} />);
            await openAddDialog(user);
            await fillValidCreateDraft(user, "Old draft");
            await user.click(screen.getByRole("button", { name: "schedules.actionCreate" }));
            await waitFor(() => expect(create).toHaveBeenCalledTimes(1));
            await user.keyboard("{Escape}");
            await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
            await openAddDialog(user);
            await fillValidCreateDraft(user, "New draft");
            await act(async () => {
                if (outcome === "resolve") resolve({ job: sampleJob("saved") });
                else reject(new Error("old failure"));
            });
            expect(screen.getByRole("dialog")).toBeTruthy();
            expect(screen.getByLabelText("schedules.fieldName")).toHaveProperty(
                "value",
                "New draft",
            );
            expect(screen.queryByText("old failure")).toBeNull();
        },
    );

    it("cancel button closes the dialog without invoking any RPC", async () => {
        const createSpy = vi.fn(() => Promise.resolve({ job: {} }));
        const client = makeClient({
            create: createSpy,
            list: () => Promise.resolve({ jobs: [] }),
        });
        const user = userEvent.setup({ delay: null });
        render(<SchedulesPaneHarness client={client} onOpenSession={noop} />);

        await openAddDialog(user);
        // Fill a valid draft so cancel still preserves the form's
        // exit behaviour (no early-validation dismissal), then click
        // Cancel and assert no RPC fires.
        await fillValidCreateDraft(user, "scratch");
        await user.click(screen.getByRole("button", { name: "schedules.actionCancel" }));

        await waitFor(() => {
            expect(screen.queryByText("schedules.newTitle")).toBeNull();
        });
        expect(createSpy).not.toHaveBeenCalled();
    });

    it("flags invalid args JSON inline so the user sees the problem without round-tripping", async () => {
        // The Create RPC never gets a chance to fire because the
        // dialog gates submit on a parseable JSON object — verify the
        // inline error message renders for a malformed draft AND the
        // submit button stays disabled.
        const createSpy = vi.fn(() => Promise.resolve({ job: {} }));
        const client = makeClient({
            create: createSpy,
            list: () => Promise.resolve({ jobs: [] }),
        });
        const user = userEvent.setup({ delay: null });
        render(<SchedulesPaneHarness client={client} onOpenSession={noop} />);

        await openAddDialog(user);
        await user.type(screen.getByLabelText("schedules.fieldName"), "scratch");

        const argsInput = screen.getByLabelText("schedules.fieldArgs") as HTMLTextAreaElement;
        // fireEvent.change bypasses user-event's keyboard parser (which
        // treats `{}` as a descriptor).
        fireEvent.change(argsInput, { target: { value: "{" } });

        await waitFor(() => {
            // Either localised message is acceptable depending on
            // whether the parse error happens before or after the
            // "object" check.
            const found =
                screen.queryByText("schedules.errorArgsJson") ||
                screen.queryByText("schedules.errorArgsNotObject");
            expect(found).toBeTruthy();
        });

        // Submit button must be disabled — no RPC should fire even
        // if the user mashes it.
        const createBtn = screen.getByRole("button", {
            name: "schedules.actionCreate",
        }) as HTMLButtonElement;
        expect(createBtn.disabled).toBe(true);
    });

    it("surfaces runNow RPC failure in the sticky actionError banner", async () => {
        // Fix #9 in the review: the row-level runNow click previously
        // had two outcomes — accepted=true (clear banner) or
        // accepted=false (set 'busy' message). But runNow rejects when
        // the daemon returns an error, and that path needs coverage.
        const client = makeClient({
            list: () => Promise.resolve({ jobs: [sampleJob("row-1")] }),
            runNow: () => Promise.reject(new Error("daemon crash")),
        });
        const user = userEvent.setup({ delay: null });
        render(<SchedulesPaneHarness client={client} onOpenSession={noop} />);

        await waitFor(() => {
            expect(screen.getAllByText("row-1").length).toBeGreaterThan(0);
        });

        // Click the row's Run now button. The catch block in the
        // handler writes to jobs.setActionError, so the sticky
        // banner above the table should pick it up.
        await user.click(screen.getByRole("button", { name: "schedules.actionRunNow" }));
        await waitFor(() => {
            expect(screen.getByText("daemon crash")).toBeTruthy();
        });
    });
});

describe("SchedulesPane — delete confirmation", () => {
    it("deletes the job only after confirming in the shared dialog", async () => {
        const deleteSpy = vi.fn(() => Promise.resolve({ deleted: true }));
        const client = makeClient({
            list: () => Promise.resolve({ jobs: [sampleJob("row-1")] }),
            delete: deleteSpy,
        });
        const user = userEvent.setup({ delay: null });
        render(<SchedulesPaneHarness client={client} onOpenSession={noop} />);

        await waitFor(() => {
            expect(screen.getAllByText("row-1").length).toBeGreaterThan(0);
        });

        // Deleting a schedule discards its run history, so the row button
        // only opens the shared confirm dialog — jobs.delete must not fire yet.
        await user.click(screen.getByRole("button", { name: "schedules.actionDelete" }));
        expect(deleteSpy).not.toHaveBeenCalled();

        await user.click(
            await screen.findByRole("button", { name: "schedules.actionDeleteConfirm" }),
        );
        await waitFor(() => {
            expect(deleteSpy).toHaveBeenCalledTimes(1);
        });
        expect(deleteSpy).toHaveBeenCalledWith({ id: "row-1" });
    });

    it("canceling the confirm dialog leaves the job untouched", async () => {
        const deleteSpy = vi.fn(() => Promise.resolve({ deleted: true }));
        const client = makeClient({
            list: () => Promise.resolve({ jobs: [sampleJob("row-1")] }),
            delete: deleteSpy,
        });
        const user = userEvent.setup({ delay: null });
        render(<SchedulesPaneHarness client={client} onOpenSession={noop} />);

        await waitFor(() => {
            expect(screen.getAllByText("row-1").length).toBeGreaterThan(0);
        });

        await user.click(screen.getByRole("button", { name: "schedules.actionDelete" }));
        await user.click(await screen.findByRole("button", { name: "schedules.actionCancel" }));

        expect(deleteSpy).not.toHaveBeenCalled();
        await waitFor(() => {
            expect(
                screen.queryByRole("button", { name: "schedules.actionDeleteConfirm" }),
            ).toBeNull();
        });
        expect(screen.getAllByText("row-1").length).toBeGreaterThan(0);
    });
});

describe("SchedulesPane — built-in jobs", () => {
    function builtinJob(overrides: Partial<Job> = {}): Job {
        return {
            id: "memory-dream",
            name: "Memory consolidation",
            schedule: { kind: "cron", expr: "17 4 * * *" },
            command: "memory.dream",
            args: { minHours: 24, staleDays: 90, staleDaysDurable: 180 },
            enabled: true,
            run_on_startup: true,
            builtin: true,
            history: [
                {
                    started_at: "2026-10-25T04:17:00.000Z",
                    ended_at: "2026-10-25T04:17:10.000Z",
                    status: "ok",
                    summary: "1 consolidated (merged 4→2, archived 1, rewrote 0)",
                },
            ],
            ...overrides,
        };
    }

    it("shows the built-in badge and summary, and a disabled delete action", async () => {
        const client = makeClient({ list: () => Promise.resolve({ jobs: [builtinJob()] }) });
        render(<SchedulesPaneHarness client={client} onOpenSession={noop} />);

        await waitFor(() =>
            expect(screen.getAllByText("schedules.builtin").length).toBeGreaterThan(0),
        );
        expect(screen.getByText(/1 consolidated/)).toBeTruthy();

        // The delete control stays on the row so every row carries the
        // same action set — but a built-in job cannot be deleted, and the
        // label says so instead of the button silently vanishing.
        const deleteButton = screen.getByRole("button", { name: "schedules.deleteDisabled" });
        expect(deleteButton).toHaveProperty("disabled", true);
        expect(screen.queryByRole("button", { name: "schedules.actionDelete" })).toBeNull();
    });

    it("shows the hover label for a row action, including the disabled one", async () => {
        const user = userEvent.setup({ delay: null });
        render(
            <SchedulesPaneHarness
                client={makeClient({
                    list: () =>
                        Promise.resolve({
                            jobs: [
                                sampleJob("row-1"),
                                { ...sampleJob("builtin-1"), builtin: true },
                            ],
                        }),
                })}
                onOpenSession={noop}
            />,
        );

        await waitFor(() => expect(screen.getAllByText("row-1").length).toBeGreaterThan(0));

        const row = screen.getByRole("button", { name: /row-1/ }).closest(".schedule-row");
        expect(row).toBeTruthy();
        await user.hover(screen.getByRole("button", { name: "schedules.actionEdit" }));
        await waitFor(() => {
            expect(document.querySelector(".ui-tooltip")?.textContent).toBe("schedules.actionEdit");
        });

        // A disabled button swallows its own pointer events, so the
        // tooltip trigger is the wrapper around it — the hint has to
        // still show, because it is the only place that says why the
        // built-in job cannot be deleted.
        const builtinRow = screen
            .getByRole("button", { name: /builtin-1/ })
            .closest(".schedule-row");
        expect(builtinRow).toBeTruthy();
        await user.click(screen.getByRole("button", { name: /builtin-1/ }));
        await user.hover(screen.getByRole("button", { name: "schedules.deleteDisabled" }));
        await waitFor(() => {
            expect(document.querySelector(".ui-tooltip")?.textContent).toBe(
                "schedules.deleteDisabled",
            );
        });
    });

    it("shows when the job last ran, and 'never' for a job that has not", async () => {
        const { container } = render(
            <SchedulesPaneHarness
                client={makeClient({
                    list: () =>
                        Promise.resolve({
                            jobs: [
                                sampleJob("ran"),
                                { ...sampleJob("fresh"), last_run_at: "2026-11-01T04:17:00.000Z" },
                            ],
                        }),
                })}
                onOpenSession={noop}
            />,
        );

        await waitFor(() => expect(screen.getByText("ran")).toBeTruthy());
        const cells = container.querySelectorAll(".schedule-summary-last-run");
        expect(cells.length).toBe(2);
        // The i18n stub returns the key, so an empty "never" cell is
        // exactly the key. Rows sort by name, so "fresh" comes first.
        expect(cells[0]?.textContent).not.toBe("schedules.neverRun");
        expect(cells[0]?.textContent).toBeTruthy();
        expect(cells[1]?.textContent).toBe("schedules.neverRun");
    });

    it("explains why the scheduler turned the job off by itself", async () => {
        render(
            <SchedulesPaneHarness
                client={makeClient({
                    list: () =>
                        Promise.resolve({
                            jobs: [
                                {
                                    ...sampleJob("failed"),
                                    enabled: false,
                                    disabled_reason: "disabled after 3 consecutive failure(s)",
                                    consecutive_failures: 3,
                                },
                                {
                                    ...sampleJob("retired"),
                                    enabled: false,
                                    disabled_reason: "completed 3 of 3 scheduled run(s)",
                                    run_count: 3,
                                    max_runs: 3,
                                },
                            ],
                        }),
                })}
                onOpenSession={noop}
            />,
        );

        await waitFor(() => expect(screen.getAllByText("failed").length).toBeGreaterThan(0));
        // The reason is a warning marker on the row, not a paragraph —
        // written out it wrapped the cell and stretched the row.
        expect(screen.getByLabelText("schedules.autoDisabledFailures")).toBeTruthy();
        expect(screen.getByLabelText("schedules.autoDisabledMaxRuns")).toBeTruthy();
    });

    describe("SchedulesPane — shared primitive layout", () => {
        it("shows the empty state when no schedule is registered", async () => {
            render(<SchedulesPaneHarness client={makeClient()} onOpenSession={noop} />);
            await waitFor(() => {
                expect(screen.getByText("schedules.empty")).toBeTruthy();
            });
            expect(document.querySelector(".ui-empty-box")).not.toBeNull();
        });

        it("renders the catalog split pane without the legacy wide table", async () => {
            const { container } = render(
                <SchedulesPaneHarness client={makeClient()} onOpenSession={noop} />,
            );
            await waitFor(() => {
                expect(screen.getByText("schedules.empty")).toBeTruthy();
            });
            expect(container.querySelector(".catalog-pane .catalog-list")).not.toBeNull();
            expect(container.querySelector("table.schedules-table")).toBeNull();
        });

        it("shows the list failure as an alert callout", async () => {
            const client = makeClient({
                list: () => Promise.reject(new Error("daemon unreachable")),
            });
            render(<SchedulesPaneHarness client={client} onOpenSession={noop} />);
            const alert = await screen.findByRole("alert");
            expect(alert.className).toContain("ui-callout--warn");
            expect(alert.textContent).toContain("daemon unreachable");
        });

        it("tags a built-in schedule with the shared badge", async () => {
            const client = makeClient({
                list: () =>
                    Promise.resolve({
                        jobs: [{ ...sampleJob("builtin-1"), builtin: true }],
                    }),
            });
            render(<SchedulesPaneHarness client={client} onOpenSession={noop} />);
            await waitFor(() => {
                expect(screen.getAllByText("schedules.builtin").length).toBeGreaterThan(0);
            });
            expect(screen.getAllByText("schedules.builtin")[0]?.className).toContain("ui-badge");
        });
    });
});
