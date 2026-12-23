/**
 * Reproduction: the agents pane "+" button must open the kind menu and each
 * kind must reach the form. Guards the ACP kind specifically — the menu was
 * the only entry point that could silently stop opening.
 */
import { strict as assert } from "node:assert";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, it, vi } from "vitest";

import * as useI18n from "../../src/i18n/useI18n";
import { AgentsPane } from "../../src/views/AgentsPane";

vi.mock("react-i18next", () => ({
    useTranslation: vi.fn(() => ({ t: (key: string) => key, i18n: { language: "en" } })),
}));
vi.spyOn(useI18n, "useT").mockReturnValue({
    t: (key: string) => key,
} as unknown as ReturnType<typeof useI18n.useT>);

afterEach(cleanup);

const baseProps = {
    agents: [],
    editorScope: "global" as const,
    error: null,
    selectedAgentType: null,
    onSelect: () => {},
    content: null,
    contentLoading: false,
    contentError: null,
    saving: false,
    hasProjectDir: true,
    cwdChoices: [],
    onSaveAgent: async () => {},
    onDeleteAgent: async () => {},
};

describe("AgentsPane — add subagent menu", () => {
    it("opens the runtime menu when clicking + in global scope", async () => {
        const user = userEvent.setup({ delay: null });
        render(<AgentsPane {...baseProps} />);
        const trigger = screen.getByRole("button", { name: "agents.new" });
        await user.click(trigger);
        await waitFor(() => {
            assert.ok(screen.getByText("agents.addStandard"));
        });
        assert.ok(screen.getByText("agents.addAcp"));
        // The menu must use the shared, styled surface — an unstyled portal
        // has no z-index and ends up behind the config modal's scrim.
        const menu = screen.getByRole("menu");
        assert.ok(menu.classList.contains("ui-menu"));
    });

    it("opens the ACP form when selecting ACP", async () => {
        const user = userEvent.setup({ delay: null });
        render(<AgentsPane {...baseProps} />);
        await user.click(screen.getByRole("button", { name: "agents.new" }));
        await user.click(await screen.findByText("agents.addAcp"));
        assert.ok(await screen.findByText("agents.form.newAcpTitle"));
    });

    it("keeps ACP visible but disabled outside global scope", async () => {
        const user = userEvent.setup({ delay: null });
        render(<AgentsPane {...baseProps} editorScope="workspace" />);
        await user.click(screen.getByRole("button", { name: "agents.new" }));
        await waitFor(() => {
            assert.ok(screen.getByText("agents.addStandard"));
        });
        const acpText = screen.getByText("agents.addAcp");
        const acpItem = acpText.closest("[role='menuitem']");
        assert.ok(acpItem);
        assert.equal(acpItem.getAttribute("aria-disabled"), "true");
        assert.ok(screen.getByText("agents.acpGlobalOnly"));
        await user.click(acpText);
        assert.equal(screen.queryByText("agents.form.newAcpTitle"), null);
    });

    it("offers a jump to global config when ACP is unavailable", async () => {
        const user = userEvent.setup({ delay: null });
        const onGoToGlobalConfig = vi.fn();
        render(
            <AgentsPane
                {...baseProps}
                editorScope="workspace"
                onGoToGlobalConfig={onGoToGlobalConfig}
            />,
        );
        await user.click(screen.getByRole("button", { name: "agents.new" }));
        await user.click(await screen.findByText("agents.goToGlobalConfig"));
        assert.equal(onGoToGlobalConfig.mock.calls.length, 1);
    });
});
