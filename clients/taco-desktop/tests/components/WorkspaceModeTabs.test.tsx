import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, it, vi } from "vitest";
import { WorkspaceModeTabs } from "../../src/components/WorkspaceModeTabs.tsx";

vi.mock("../../src/i18n/useI18n", () => ({
    useT: () => ({ t: (key: string) => key }),
}));

describe("WorkspaceModeTabs", () => {
    afterEach(cleanup);

    it("notifies when the selected tab is clicked so a pending switch can be cancelled", async () => {
        const onModeChange = vi.fn();
        const user = userEvent.setup({ delay: null });
        render(<WorkspaceModeTabs mode="workspace" onModeChange={onModeChange} />);

        await user.click(screen.getByRole("radio", { name: "workspaceMode.workspace" }));

        assert.deepEqual(onModeChange.mock.calls, [["workspace"]]);
    });

    it("renders three-state identity dots via ui/SegmentedControl", () => {
        const { rerender } = render(<WorkspaceModeTabs mode="workspace" onModeChange={() => {}} />);

        const workspaceTab = screen.getByRole("radio", { name: "workspaceMode.workspace" });
        const imTab = screen.getByRole("radio", { name: "workspaceMode.im" });
        const botTab = screen.getByRole("radio", { name: "workspaceMode.bot" });

        assert.ok(workspaceTab.querySelector(".ui-mode-dot--workspace"));
        assert.ok(imTab.querySelector(".ui-mode-dot--im"));
        assert.ok(botTab.querySelector(".ui-mode-dot--bot"));
        assert.equal(workspaceTab.getAttribute("aria-checked"), "true");
        assert.equal(imTab.getAttribute("aria-checked"), "false");

        rerender(<WorkspaceModeTabs mode="im" onModeChange={() => {}} />);
        assert.equal(
            screen.getByRole("radio", { name: "workspaceMode.im" }).getAttribute("aria-checked"),
            "true",
        );
    });

    it("uses pill geometry and three-state DESIGN.md dot tokens in ui.css", () => {
        const css = readFileSync(
            resolve(dirname(fileURLToPath(import.meta.url)), "../../src/styles/ui.css"),
            "utf8",
        );
        const ruleBody = (selector: string): string => {
            const at = css.indexOf(selector);
            if (at < 0) return "";
            const open = css.indexOf("{", at);
            return css.slice(open + 1, css.indexOf("}", open));
        };

        assert.match(ruleBody(".ui-segmented {"), /border-radius:\s*var\(--r-pill\)/);
        assert.match(ruleBody(".ui-mode-dot--workspace {"), /var\(--accent-bright\)/);
        assert.match(ruleBody(".ui-mode-dot--im {"), /var\(--brand-blue\)/);
        assert.match(ruleBody(".ui-mode-dot--bot {"), /var\(--brand-navy\)/);
    });

    it("keeps the channel segment soft-disabled with accessible reason when no channel is configured", async () => {
        const onModeChange = vi.fn();
        const user = userEvent.setup({ delay: null });
        render(
            <WorkspaceModeTabs
                mode="workspace"
                onModeChange={onModeChange}
                imDisabled
                imDisabledReason="workspaceMode.imDisabled"
            />,
        );

        const imTab = screen.getByRole("radio", { name: /workspaceMode\.im/ });
        assert.equal(imTab.getAttribute("aria-disabled"), "true");
        assert.equal(
            imTab.getAttribute("aria-label"),
            "workspaceMode.im — workspaceMode.imDisabled",
        );

        await user.click(imTab);
        assert.deepEqual(onModeChange.mock.calls, []);
    });

    it("skips the soft-disabled channel segment when arrow keys move", async () => {
        const onModeChange = vi.fn();
        const user = userEvent.setup({ delay: null });
        render(
            <WorkspaceModeTabs
                mode="workspace"
                onModeChange={onModeChange}
                imDisabled
                imDisabledReason="workspaceMode.imDisabled"
            />,
        );

        screen.getByRole("radio", { name: "workspaceMode.workspace" }).focus();
        await user.keyboard("{ArrowRight}");

        assert.deepEqual(onModeChange.mock.calls, [["bot"]]);
    });
});
