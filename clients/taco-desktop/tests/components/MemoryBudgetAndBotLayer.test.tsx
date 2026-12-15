import { cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MEMORY_ROOT_ID, type MemoryListResult } from "../../src/lib/memoryPaneTypes";
import { MemoryPane } from "../../src/views/MemoryPane";

vi.mock("../../src/i18n/useI18n", () => ({
    useT: () => ({
        t: (key: string, params?: Record<string, unknown>) =>
            params ? `${key}:${JSON.stringify(params)}` : key,
    }),
    useUiLanguage: () => "en",
}));

afterEach(cleanup);

function botMemoryData(): MemoryListResult {
    return {
        enabled: true,
        memoryContent: "# Memory\nKeep it concise.",
        memoryHash: "hash-1",
        memorySources: {
            target: "channel",
            associatedWorkspaces: ["/repo/taco"],
            managedGlobal: { enabled: true },
        },
        topics: [
            {
                id: "t1",
                name: "Bot note",
                type: "project",
                description: "Direct bot topic",
                content: "A".repeat(1024),
                createdAt: "2026-12-08T00:00:00.000Z",
                updatedAt: "2026-12-08T00:00:00.000Z",
                memoryLayer: "current",
            },
            {
                id: "t2",
                name: "Inherited note",
                type: "reference",
                description: "From workspace",
                content: "B".repeat(512),
                createdAt: "2026-12-08T00:00:00.000Z",
                updatedAt: "2026-12-08T00:00:00.000Z",
                memoryLayer: "workspace",
                readOnly: true,
            },
        ],
    };
}

describe("MemoryPane upgrades (Bot layers, shared summary budget bar, Revert)", () => {
    it("shows Bot current layer label, inherited layers, and shared summary-line topic budget bar", () => {
        render(
            <MemoryPane
                data={botMemoryData()}
                loading={false}
                error={null}
                selectedId={MEMORY_ROOT_ID}
                onSelect={() => {}}
                onSaveMemory={async () => ({ ok: true })}
                onDeleteTopic={async () => true}
                onRefresh={() => {}}
                saving={false}
                target="bot://researcher"
            />,
        );

        expect(
            screen.getByRole("tab", { name: "configModal.memoryLayerCurrentBot" }),
        ).toBeDefined();
        expect(screen.getByRole("tab", { name: "memory.layer.associated" })).toBeDefined();
        expect(screen.getByRole("tab", { name: "memory.layer.managedGlobal" })).toBeDefined();

        expect(screen.getByText("configModal.memoryBudgetLabel")).toBeDefined();
        // Both current and inherited active layers share the 100-topic / 32 KB summary budget.
        expect(
            screen.getByText('configModal.memoryBudgetTopics:{"count":2,"max":100}'),
        ).toBeDefined();
        // Summary lines (not full 1.5 KB markdown bodies) are ~0.1 KB total.
        expect(screen.getByText("0.1 KB / 32 KB")).toBeDefined();
        expect(screen.getByText("configModal.memoryBudgetNote")).toBeDefined();
    });

    it("tracks character count, unsaved badge, onDirtyChange, and reverts MEMORY.md edits", async () => {
        const user = userEvent.setup({ delay: null });
        const onDirtyChange = vi.fn();
        render(
            <MemoryPane
                data={botMemoryData()}
                loading={false}
                error={null}
                selectedId={MEMORY_ROOT_ID}
                onSelect={() => {}}
                onSaveMemory={async () => ({ ok: true })}
                onDeleteTopic={async () => true}
                onRefresh={() => {}}
                saving={false}
                target="bot://researcher"
                onDirtyChange={onDirtyChange}
            />,
        );

        await user.click(screen.getByRole("button", { name: "memory.edit" }));
        const textarea = screen.getByRole("textbox");
        expect(screen.queryByText("configModal.memoryUnsaved")).toBeNull();

        await user.type(textarea, " Extra");
        expect(screen.getByText("configModal.memoryUnsaved")).toBeDefined();
        expect(onDirtyChange).toHaveBeenLastCalledWith(expect.objectContaining({ dirty: true }));

        await user.click(screen.getByRole("button", { name: "configModal.memoryRevert" }));
        expect((textarea as HTMLTextAreaElement).value).toBe("# Memory\nKeep it concise.");
        expect(screen.queryByText("configModal.memoryUnsaved")).toBeNull();
        expect(onDirtyChange).toHaveBeenLastCalledWith(expect.objectContaining({ dirty: false }));
    });
});
