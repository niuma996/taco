import type { CheckpointEntry } from "@taco-ai/protocol";
import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MessageMeta } from "../../src/components/MessageMeta";
import { SessionCheckpointsPanel } from "../../src/components/SessionCheckpointsPanel";
import { SessionInfo } from "../../src/components/SessionInfo";
import type { RestoreResult, UseCheckpointsPaneResult } from "../../src/hooks/useCheckpointsPane";
import type { WorkspaceState } from "../../src/lib/chat/workspaceReducer";

vi.mock("../../src/i18n/useI18n", () => ({
    useT: () => ({
        t: (key: string, params?: Record<string, unknown>) =>
            params ? `${key}(${JSON.stringify(params)})` : key,
    }),
    useUiLanguage: () => "en",
}));

afterEach(cleanup);

function entry(
    id: string,
    label: string,
    overrides: Partial<CheckpointEntry> = {},
): CheckpointEntry {
    return {
        id,
        sessionId: "s1",
        createdAt: "2026-12-01T00:00:00.000Z",
        label,
        files: [
            { path: "/repo/src/a.ts", existed: true },
            { path: "/repo/new.ts", existed: false },
        ],
        ...overrides,
    };
}

function okResult(protectionId = "prot-1"): RestoreResult {
    return {
        ok: true,
        protectionId,
        restored: ["/repo/src/a.ts"],
        deleted: [],
        failed: [],
        conflicts: [{ path: "/repo/edited.ts", reason: "changed" }],
    };
}

function setup(
    overrides: Partial<UseCheckpointsPaneResult> = {},
    panelProps: Partial<Parameters<typeof SessionCheckpointsPanel>[0]> = {},
) {
    const checkpoints: UseCheckpointsPaneResult = {
        data: {
            enabled: true,
            checkpoints: [
                entry("c2", "turn 2"),
                entry("c1", "turn 1"),
                entry("b1", "pre-restore of c1"),
            ],
        },
        loading: false,
        error: null,
        restoringId: null,
        refresh: vi.fn(),
        restore: vi.fn(async () => okResult()),
        ...overrides,
    };
    const props = {
        workspaceCwd: "/repo",
        activeSessionId: "s1",
        runInFlight: false,
        checkpoints,
        onLocateMessage: vi.fn(async () => true),
        onClose: vi.fn(),
        ...panelProps,
    };
    const view = render(<SessionCheckpointsPanel {...props} />);
    return { checkpoints, props, rerender: view.rerender };
}

describe("SessionCheckpointsPanel", () => {
    it("renders turn rows, auto-expands only the latest, and keeps backups collapsed by default", async () => {
        const user = userEvent.setup({ delay: null });
        setup();

        const turn2 = screen.getByRole("button", {
            name: /checkpoints\.turnLabel\(\{"index":2\}\)/,
        });
        const turn1 = screen.getByRole("button", {
            name: /checkpoints\.turnLabel\(\{"index":1\}\)/,
        });
        expect(turn2.getAttribute("aria-expanded")).toBe("true");
        expect(turn1.getAttribute("aria-expanded")).toBe("false");

        expect(screen.getByText("src/a.ts")).toBeTruthy();
        expect(screen.getByText("checkpoints.fileCreated")).toBeTruthy();

        const backupToggle = screen.getByRole("button", {
            name: /checkpoints\.backupsTitle/,
        });
        expect(backupToggle.getAttribute("aria-expanded")).toBe("false");
        expect(screen.queryByText("checkpoints.backupItemLabel")).toBeNull();

        await user.click(backupToggle);
        expect(backupToggle.getAttribute("aria-expanded")).toBe("true");
        expect(screen.getByText("checkpoints.backupItemLabel")).toBeTruthy();

        await user.click(turn1);
        expect(turn1.getAttribute("aria-expanded")).toBe("true");
    });

    it("disables restore while the active turn is running", () => {
        setup({}, { runInFlight: true });
        const restoreBtn = screen.getByRole("button", { name: "checkpoints.restore" });
        expect((restoreBtn as HTMLButtonElement).disabled).toBe(true);
    });

    it("blocks confirmation when a turn starts while the dialog is open", async () => {
        const user = userEvent.setup({ delay: null });
        const { checkpoints, props, rerender } = setup();
        await user.click(screen.getByRole("button", { name: "checkpoints.restore" }));

        rerender(<SessionCheckpointsPanel {...props} runInFlight />);
        const confirm = screen.getByRole("button", { name: "checkpoints.confirmRestore" });
        expect((confirm as HTMLButtonElement).disabled).toBe(true);
        await user.click(confirm);
        expect(checkpoints.restore).not.toHaveBeenCalled();
    });

    it("disables undoing a restore while the active turn is running", async () => {
        const user = userEvent.setup({ delay: null });
        const { checkpoints, props, rerender } = setup();
        await user.click(screen.getByRole("button", { name: "checkpoints.restore" }));
        await user.click(screen.getByRole("button", { name: "checkpoints.confirmRestore" }));
        await screen.findByRole("status");

        rerender(<SessionCheckpointsPanel {...props} runInFlight />);
        const undo = screen.getByRole("button", { name: /checkpoints\.undoRestore/ });
        expect((undo as HTMLButtonElement).disabled).toBe(true);
        await user.click(undo);
        expect(checkpoints.restore).toHaveBeenCalledTimes(1);
    });

    it("requests native jump for anchored checkpoints and reports missing anchors", async () => {
        const user = userEvent.setup({ delay: null });
        const onLocateMessage = vi.fn(async (id: string) => id !== "missing");
        const checkpoints = setupCheckpointsOnly();
        checkpoints.data = {
            enabled: true,
            checkpoints: [
                entry("c2", "turn 2", { anchorEntryId: "anchor-1" }),
                entry("c1", "turn 1", { anchorEntryId: "missing" }),
            ],
        };
        setup({}, { checkpoints, onLocateMessage });

        await user.click(screen.getByRole("button", { name: /checkpoints\.locateMessage/ }));
        expect(onLocateMessage).toHaveBeenCalledWith("anchor-1");
        expect(screen.queryByText("checkpoints.locateMissed")).toBeNull();

        const turn1 = screen.getByRole("button", {
            name: /checkpoints\.turnLabel\(\{"index":1\}\)/,
        });
        await user.click(turn1);
        await user.click(
            screen.getAllByRole("button", { name: /checkpoints\.locateMessage/ })[1] as HTMLElement,
        );
        await screen.findByText("checkpoints.locateMissed");
    });

    it("confirms restore with separate restore/delete groups and supports one-click undo", async () => {
        const user = userEvent.setup({ delay: null });
        const { checkpoints } = setup();
        checkpoints.restore = vi
            .fn()
            .mockResolvedValueOnce(okResult())
            .mockResolvedValueOnce({ ...okResult(), conflicts: [] });

        await user.click(screen.getByRole("button", { name: "checkpoints.restore" }));
        const dialog = await screen.findByRole("dialog");
        expect(within(dialog).getByText(/checkpoints\.confirmRestoreGroup/)).toBeTruthy();
        expect(within(dialog).getByText(/checkpoints\.confirmDeleteGroup/)).toBeTruthy();

        await user.click(
            within(dialog).getByRole("button", { name: "checkpoints.confirmRestore" }),
        );
        await waitFor(() => expect(checkpoints.restore).toHaveBeenCalledWith("c2"));

        const status = await screen.findByRole("status");
        expect(within(status).getByText(/checkpoints\.resultSummary/)).toBeTruthy();
        expect(within(status).getByText("edited.ts")).toBeTruthy();

        await user.click(within(status).getByRole("button", { name: /checkpoints\.undoRestore/ }));
        await waitFor(() => expect(checkpoints.restore).toHaveBeenCalledWith("prot-1"));
        expect(await screen.findByText("checkpoints.restoreUndone")).toBeTruthy();
    });

    it("keeps partial undo outcomes visible instead of reporting a completed undo", async () => {
        const user = userEvent.setup({ delay: null });
        const { checkpoints } = setup();
        checkpoints.restore = vi
            .fn()
            .mockResolvedValueOnce(okResult())
            .mockResolvedValueOnce({
                ...okResult("prot-2"),
                restored: [],
                failed: [{ path: "/repo/src/a.ts", reason: "permission denied" }],
            });
        await user.click(screen.getByRole("button", { name: "checkpoints.restore" }));
        await user.click(screen.getByRole("button", { name: "checkpoints.confirmRestore" }));
        await user.click(await screen.findByRole("button", { name: /checkpoints\.undoRestore/ }));

        const status = await screen.findByRole("status");
        expect(within(status).getByText("src/a.ts")).toBeTruthy();
        expect(screen.queryByText("checkpoints.restoreUndone")).toBeNull();
        expect(screen.getByRole("button", { name: /checkpoints\.undoRestore/ })).toBeTruthy();
    });

    it("shows an empty state without a session", () => {
        setup({}, { activeSessionId: undefined });
        expect(screen.queryByRole("combobox")).toBeNull();
        expect(screen.getByText("checkpoints.empty")).toBeTruthy();
    });
});

function setupCheckpointsOnly(): UseCheckpointsPaneResult {
    return {
        data: null,
        loading: false,
        error: null,
        restoringId: null,
        refresh: vi.fn(),
        restore: vi.fn(async () => okResult()),
    };
}

describe("SessionInfo checkpoints toggle", () => {
    const ws = {
        activeSession: "s1",
        sessions: [{ id: "s1", name: "Chat", createdAt: "2026-12-01" }],
        sessionStatesById: {},
    } as unknown as WorkspaceState;

    it("opens the right-side checkpoints drawer and tracks its state", async () => {
        const user = userEvent.setup({ delay: null });
        const onToggleCheckpoints = vi.fn();
        render(
            <SessionInfo
                ws={ws}
                onCopy={vi.fn()}
                copiedSessionId={null}
                onToggleCheckpoints={onToggleCheckpoints}
                checkpointsOpen={false}
            />,
        );
        const button = screen.getByRole("button", { name: "checkpoints.title" });
        expect(button.getAttribute("aria-pressed")).toBe("false");
        await user.click(button);
        expect(onToggleCheckpoints).toHaveBeenCalledOnce();
    });

    it("hides the toggle for IM conversations", () => {
        render(
            <SessionInfo
                ws={ws}
                onCopy={vi.fn()}
                copiedSessionId={null}
                onToggleCheckpoints={vi.fn()}
                isIm
            />,
        );
        expect(screen.queryByRole("button", { name: "checkpoints.title" })).toBeNull();
    });

    it("hides the toggle when there is no active session", () => {
        const emptyWs = { ...ws, activeSession: undefined };
        render(
            <SessionInfo
                ws={emptyWs}
                onCopy={vi.fn()}
                copiedSessionId={null}
                onToggleCheckpoints={vi.fn()}
            />,
        );
        expect(screen.queryByRole("button", { name: "checkpoints.title" })).toBeNull();
    });
});

describe("MessageMeta checkpoint restore", () => {
    it("shares the checkpoint confirmation, inline result, and undo flow", async () => {
        const user = userEvent.setup({ delay: null });
        const restore = vi.fn(async () => okResult());
        render(
            <MessageMeta
                ts={0}
                text="Done"
                checkpoint={entry("c2", "turn 2")}
                onRestoreCheckpoint={restore}
            />,
        );

        await user.click(screen.getByRole("button", { name: /message\.filesChanged/ }));
        const dialog = await screen.findByRole("dialog");
        expect(within(dialog).getByText(/checkpoints\.confirmRestoreGroup/)).toBeTruthy();
        await user.click(
            within(dialog).getByRole("button", { name: "checkpoints.confirmRestore" }),
        );

        expect(restore).toHaveBeenCalledWith("c2");
        expect(await screen.findByRole("status")).toBeTruthy();
        expect(screen.getByRole("button", { name: /checkpoints\.undoRestore/ })).toBeTruthy();
    });
});
