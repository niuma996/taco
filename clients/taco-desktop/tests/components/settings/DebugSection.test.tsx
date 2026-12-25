/**
 * The merged debug-and-updates section.
 *
 * Two contracts live here:
 *  - the AboutBlock is the top of the section and appears exactly once;
 *  - the update and debug actions keep working: the update check, the debug
 *    toggles and the background-service restart.
 */
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ConfigModalContent } from "../../../src/components/configuration/ConfigModalContent";
import type { ConfigModalState } from "../../../src/hooks/useConfigModalState";
import type { TacoClient } from "../../../src/lib/clients/tacoClient.ts";

vi.mock("react-i18next", () => ({
    useTranslation: () => ({ t: (key: string) => key, i18n: { language: "en" } }),
}));

vi.mock("../../../src/lib/updater", () => ({
    getCurrentVersion: () => Promise.resolve("1.2.3"),
}));

afterEach(cleanup);

const modalState: ConfigModalState = {
    open: true,
    section: "debug",
    modalMode: "workspace",
    targetOptions: [],
    canLocateTarget: () => false,
    effectiveTargetCwd: "/repo",
    isDiverged: false,
    focus: null,
    openModal: vi.fn(),
    closeModal: vi.fn(),
    setSection: vi.fn(),
    setModalMode: vi.fn(),
    setModalTarget: vi.fn(),
    syncWithOuter: vi.fn(),
};

function renderSection(overrides: Record<string, unknown> = {}) {
    const onCheckUpdate = vi.fn();
    const onRestartSidecar = vi.fn().mockResolvedValue(undefined);
    const client = {
        settingsGet: vi.fn().mockResolvedValue({ global: {} }),
        settingsWrite: vi.fn().mockResolvedValue({ global: {} }),
    } as unknown as TacoClient;
    const view = render(
        <ConfigModalContent
            section="debug"
            modalState={modalState}
            client={client}
            activeCwd="/repo"
            workspaces={{}}
            conversations={null}
            bots={[]}
            conversationsLoading={false}
            conversationsError={null}
            conversationsUnread={0}
            hasRunningTasks={false}
            modelOptions={[]}
            updateAvailable={null}
            updateChecking={false}
            updateError={null}
            onCheckUpdate={onCheckUpdate}
            onRefreshModels={vi.fn()}
            onRetryTargets={vi.fn()}
            onRestartSidecar={onRestartSidecar}
            onMarkConversationsSeen={vi.fn()}
            onOpenConversation={vi.fn()}
            onOpenWorkSession={vi.fn()}
            onUpdateBot={vi.fn()}
            notify={vi.fn()}
            {...overrides}
        />,
    );
    return { ...view, client, onCheckUpdate, onRestartSidecar };
}

describe("debug section", () => {
    it("puts exactly one AboutBlock at the top of the section", () => {
        const { container } = renderSection();

        const blocks = container.querySelectorAll(".about-block");
        expect(blocks).toHaveLength(1);

        // The block is the first thing in the section, before every
        // diagnostic control.
        const firstControl = container.querySelector(".ui-settings-section, .ui-switch");
        expect(firstControl).toBeTruthy();
        expect(
            blocks[0]?.compareDocumentPosition(firstControl as Node) &
                Node.DOCUMENT_POSITION_FOLLOWING,
        ).toBeTruthy();
    });

    it("keeps the update check working from the AboutBlock", async () => {
        const user = userEvent.setup({ delay: null });
        const { onCheckUpdate } = renderSection();

        await user.click(screen.getByRole("button", { name: "settings.about.checkUpdate" }));

        expect(onCheckUpdate).toHaveBeenCalledTimes(1);
    });

    it("keeps the background-service restart available", async () => {
        const user = userEvent.setup({ delay: null });
        const { onRestartSidecar } = renderSection();

        await user.click(
            await screen.findByRole("button", { name: "settings.updates.restartSidecar" }),
        );

        await waitFor(() => expect(onRestartSidecar).toHaveBeenCalledTimes(1));
    });

    it("keeps the debug toggles in a diagnostic section", async () => {
        const user = userEvent.setup({ delay: null });
        const { container } = renderSection();

        const debugSwitch = screen.getByRole("switch", { name: "settings.debugModeEnabled" });
        const section = debugSwitch.closest(".ui-settings-section");
        expect(section).toBeTruthy();
        expect(container.querySelectorAll(".ui-settings-section").length).toBeGreaterThan(0);

        await user.click(debugSwitch);

        // The disk-dump toggle only exists while debug mode is on.
        expect(
            await screen.findByRole("switch", { name: "settings.llmDumpToFileEnabled" }),
        ).toBeTruthy();
    });
});
