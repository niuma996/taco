import type { BotProfile, ImConversationEntry } from "@taco-ai/protocol";
import { cleanup, fireEvent, render, renderHook, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ConfigModal } from "../../src/components/configuration/ConfigModal";
import { Modal } from "../../src/components/ui/Modal";
import { type ConfigModalSection, useConfigModalState } from "../../src/hooks/useConfigModalState";
import type { WorkspaceMode } from "../../src/lib/conversationMode";

vi.mock("../../src/i18n/useI18n", () => ({
    useT: () => ({
        t: (key: string, params?: Record<string, unknown>) =>
            params ? `${key}:${JSON.stringify(params)}` : key,
    }),
}));

afterEach(cleanup);

const workspaces = { "/repo/taco": {}, "/repo/docs": {} };
const conversations: ImConversationEntry[] = [
    {
        channelId: "slack",
        peerId: "U1",
        chatId: "C1",
        sessionId: "s1",
        chatType: "group",
        name: "#engineering",
        lastUsedAt: 1,
    },
];
const bots: BotProfile[] = [
    {
        id: "bot-1",
        name: "Researcher",
        handle: "research",
        description: "Research bot",
        toolsPolicy: { fsTools: "read-only", shell: "deny", subagents: "allow" },
        inheritGlobalInstructions: true,
        inheritGlobalMemory: true,
        archived: false,
        createdAt: 1,
        updatedAt: 1,
    },
];

function ConfigModalHarness({
    initialOuterMode = "workspace",
    initialOuterTarget = "/repo/taco",
    initialSection,
    initialDirty = false,
    onBeforeShortcutOpen,
    onOuterMutated,
}: {
    initialOuterMode?: WorkspaceMode;
    initialOuterTarget?: string | undefined;
    initialSection?: ConfigModalSection;
    initialDirty?: boolean;
    onBeforeShortcutOpen?: () => void;
    onOuterMutated?: () => void;
}) {
    const [outerMode] = useState<WorkspaceMode>(initialOuterMode);
    const [outerTarget] = useState<string | undefined>(initialOuterTarget);
    const [nestedOpen, setNestedOpen] = useState(false);
    const [dirty, setDirty] = useState(initialDirty);

    const state = useConfigModalState({
        outerMode,
        outerTargetCwd: outerTarget,
        workspaces,
        conversations,
        bots,
        onBeforeShortcutOpen,
        blockShortcutClose: dirty,
    });

    return (
        <div>
            <div data-testid="outer-state">
                {outerMode}|{outerTarget}
            </div>
            <button
                type="button"
                onClick={() => {
                    onOuterMutated?.();
                    state.openModal({ section: initialSection ?? "agents" });
                }}
            >
                Open Config
            </button>
            <button
                type="button"
                onClick={() =>
                    state.openModal({
                        section: "schedules",
                        mode: "im",
                        targetCwd: "im://slack/U1/C1",
                        focus: { section: "schedules", jobId: "job-1" },
                    })
                }
            >
                Locate Schedule
            </button>
            <ConfigModal
                state={state}
                outerMode={outerMode}
                outerTargetLabel="taco"
                hasUpdateBadge
                hasUnsavedChanges={dirty}
                onDiscardUnsaved={() => setDirty(false)}
                onManageAssociations={() => {}}
                renderSection={(section) => (
                    <div data-testid="active-section">
                        {section}|{state.modalMode}|{state.effectiveTargetCwd ?? "none"}
                        {state.focus?.section === "schedules"
                            ? `|${state.focus.jobId ?? "none"}`
                            : ""}
                        <button type="button" onClick={() => setNestedOpen(true)}>
                            Open Sub-Modal
                        </button>
                        <Modal
                            open={nestedOpen}
                            onClose={() => setNestedOpen(false)}
                            title="Nested Form"
                        >
                            <div>Nested Body</div>
                        </Modal>
                    </div>
                )}
            />
        </div>
    );
}

describe("ConfigModal & useConfigModalState", () => {
    it("canLocateTarget follows the modal's selectable target set and excludes hidden worktrees", () => {
        const { result } = renderHook(() =>
            useConfigModalState({
                outerMode: "workspace",
                outerTargetCwd: "/repo/taco",
                workspaces,
                hiddenWorkspaceCwds: new Set(["/repo/wt-hidden"]),
                conversations,
                bots,
            }),
        );
        expect(result.current.canLocateTarget("workspace", "/repo/taco")).toBe(true);
        expect(result.current.canLocateTarget("workspace", "/repo/wt-hidden")).toBe(false);
        expect(result.current.canLocateTarget("workspace", "/removed")).toBe(false);
        expect(result.current.canLocateTarget("im", "im://slack/U1/C1")).toBe(true);
    });

    it("snapshots outer mode on open, decouples internal mode switches, and syncs back with outer", async () => {
        const user = userEvent.setup({ delay: null });
        render(<ConfigModalHarness />);

        await user.click(screen.getByRole("button", { name: "Open Config" }));

        expect(screen.getByTestId("active-section").textContent).toContain(
            "agents|workspace|/repo/taco",
        );
        expect(screen.queryByRole("button", { name: /configModal\.syncOuter/ })).toBeNull();

        // Switch mode inside modal to Bot — outer state must stay untouched
        await user.click(screen.getByRole("radio", { name: "workspaceMode.bot" }));
        expect(screen.getByTestId("active-section").textContent).toContain(
            "agents|bot|bot://bot-1",
        );
        expect(screen.getByTestId("outer-state").textContent).toBe("workspace|/repo/taco");

        // Diverged bar + Sync button appear
        const syncBtn = screen.getByRole("button", { name: /configModal\.syncOuter/ });
        expect(syncBtn).toBeDefined();
        await user.click(syncBtn);

        expect(screen.getByTestId("active-section").textContent).toContain(
            "agents|workspace|/repo/taco",
        );
        expect(screen.queryByRole("button", { name: /configModal\.syncOuter/ })).toBeNull();
    });

    it("hides the three-state scope bar on Group 2 and Group 3 sections", async () => {
        const user = userEvent.setup({ delay: null });
        render(<ConfigModalHarness />);

        await user.click(screen.getByRole("button", { name: "Open Config" }));
        expect(screen.getByRole("radiogroup", { name: "workspaceMode.label" })).toBeDefined();

        // Switch to Group 2 (MCP)
        await user.click(screen.getByRole("button", { name: "activity.mcp" }));
        expect(screen.queryByRole("radiogroup", { name: "workspaceMode.label" })).toBeNull();

        // Switch to Group 3 (Models)
        await user.click(screen.getByRole("button", { name: "configModal.navModels" }));
        expect(screen.queryByRole("radiogroup", { name: "workspaceMode.label" })).toBeNull();
    });

    it("keeps schedules in the scoped group and atomically applies target and job focus", async () => {
        const user = userEvent.setup({ delay: null });
        render(<ConfigModalHarness />);

        await user.click(screen.getByRole("button", { name: "Locate Schedule" }));
        expect(screen.getByTestId("active-section").textContent).toContain(
            "schedules|im|im://slack/U1/C1|job-1",
        );
        expect(screen.getByRole("radiogroup", { name: "workspaceMode.label" })).toBeDefined();
        expect(screen.getByRole("combobox", { name: "configScope.targetLabel" })).toBeDefined();
        expect(screen.queryByRole("button", { name: "configModal.manageAssociations" })).toBeNull();
        expect(screen.getByTestId("outer-state").textContent).toBe("workspace|/repo/taco");

        await user.click(screen.getByRole("button", { name: "activity.agents" }));
        expect(
            screen.getByRole("button", { name: "configModal.manageAssociations" }),
        ).toBeDefined();
    });

    it("hides the target dropdown on tools + workspace and provides jump shortcuts", async () => {
        const user = userEvent.setup({ delay: null });
        render(<ConfigModalHarness initialSection="tools" />);

        await user.click(screen.getByRole("button", { name: "Open Config" }));
        expect(screen.getByText("configModal.toolsWorkspaceNote")).toBeDefined();
        expect(screen.queryByRole("combobox", { name: "configScope.targetLabel" })).toBeNull();

        await user.click(screen.getByRole("button", { name: "configModal.toolsJumpPermissions" }));
        expect(screen.getByTestId("active-section").textContent).toContain("permissions|");
    });

    it("automatically stacks nested modals above ConfigModal and closes them first on Escape", async () => {
        const user = userEvent.setup({ delay: null });
        render(<ConfigModalHarness />);

        await user.click(screen.getByRole("button", { name: "Open Config" }));
        await user.click(screen.getByRole("button", { name: "Open Sub-Modal" }));

        const topDialog = screen.getByRole("dialog");
        expect(topDialog.className).toContain("ui-modal--nested");
        expect(screen.getAllByRole("dialog", { hidden: true })).toHaveLength(2);

        // Escape closes nested modal first while ConfigModal stays open
        await user.keyboard("{Escape}");
        expect(screen.getAllByRole("dialog", { hidden: true })).toHaveLength(1);
        expect(screen.getByTestId("active-section")).toBeDefined();
    });

    it("toggles open/closed via Cmd+, / Ctrl+,", () => {
        render(<ConfigModalHarness />);
        expect(screen.queryByRole("dialog")).toBeNull();

        fireEvent.keyDown(window, { key: ",", metaKey: true });
        expect(screen.getByRole("dialog")).toBeDefined();

        fireEvent.keyDown(window, { key: ",", ctrlKey: true });
        expect(screen.queryByRole("dialog")).toBeNull();
    });

    it("confirms before switching sections or closing when unsaved changes exist", async () => {
        const user = userEvent.setup({ delay: null });
        render(<ConfigModalHarness initialSection="memory" initialDirty />);

        await user.click(screen.getByRole("button", { name: "Open Config" }));
        await user.click(screen.getByRole("button", { name: "activity.tools" }));

        expect(screen.getByText("configModal.unsavedTitle")).toBeDefined();
        expect(screen.getByTestId("active-section").textContent).toContain("memory|");

        await user.click(screen.getByRole("button", { name: "configModal.unsavedStay" }));
        expect(screen.getByTestId("active-section").textContent).toContain("memory|");

        await user.click(screen.getByRole("button", { name: "activity.tools" }));
        await user.click(screen.getByRole("button", { name: "configModal.unsavedDiscard" }));
        expect(screen.getByTestId("active-section").textContent).toContain("tools|");
    });

    it("ignores Cmd+, while a nested modal is active and calls onBeforeShortcutOpen", async () => {
        const user = userEvent.setup({ delay: null });
        const onBeforeShortcutOpen = vi.fn();
        render(<ConfigModalHarness onBeforeShortcutOpen={onBeforeShortcutOpen} />);

        fireEvent.keyDown(window, { key: ",", metaKey: true });
        expect(onBeforeShortcutOpen).toHaveBeenCalledTimes(1);
        expect(screen.getByRole("dialog")).toBeDefined();

        // Open nested modal — Cmd+, must not close ConfigModal underneath it
        await user.click(screen.getByRole("button", { name: "Open Sub-Modal" }));
        fireEvent.keyDown(window, { key: ",", metaKey: true });
        expect(screen.getAllByRole("dialog", { hidden: true })).toHaveLength(2);
    });

    it("flags isDiverged when outer chat has no scoped target (e.g. Bot Group) while modal inspects a bot", async () => {
        const user = userEvent.setup({ delay: null });
        render(
            <ConfigModalHarness
                initialOuterMode="bot"
                initialOuterTarget={undefined}
                initialSection="agents"
            />,
        );

        await user.click(screen.getByRole("button", { name: "Open Config" }));
        expect(screen.getByTestId("active-section").textContent).toContain(
            "agents|bot|bot://bot-1",
        );
        expect(screen.getByRole("button", { name: /configModal\.syncOuter/ })).toBeDefined();
    });
});
