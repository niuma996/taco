/**
 * AboutBlock — the app's only logo and the update check that sits next to it.
 *
 * The block is the top of the merged debug-and-updates page: the Taco logo,
 * the app name, the running version, the background-service state and the
 * "check for updates" action. Its sibling contracts (the diagnostic toggles,
 * the restart actions) live in the debug-section test.
 */
import { cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import taco from "../../../src/assets/taco.png";
import { AboutBlock } from "../../../src/components/settings/AboutBlock";

vi.mock("react-i18next", () => ({
    useTranslation: () => ({ t: (key: string) => key, i18n: { language: "en" } }),
}));

afterEach(cleanup);

function renderBlock(overrides: Partial<React.ComponentProps<typeof AboutBlock>> = {}) {
    const onCheck = vi.fn();
    const view = render(
        <AboutBlock
            version="1.2.3"
            sidecarStatus="running"
            checking={false}
            onCheck={onCheck}
            statusText="settings.updates.statusUpToDate"
            statusTone="ok"
            {...overrides}
        />,
    );
    return { ...view, onCheck };
}

describe("AboutBlock", () => {
    it("shows the logo, the app name and the version", () => {
        const { container } = renderBlock();

        const logo = container.querySelector("img");
        expect(logo?.getAttribute("src")).toBe(taco);
        // One image only — the logo must not be duplicated inside the block.
        expect(container.querySelectorAll("img")).toHaveLength(1);

        expect(screen.getByText("settings.about.appName")).toBeTruthy();
        expect(screen.getByText("v1.2.3")).toBeTruthy();
    });

    it("falls back to a dash when the platform cannot report a version", () => {
        renderBlock({ version: null });
        expect(screen.getByText("—")).toBeTruthy();
    });

    it("marks the background service as running", () => {
        renderBlock({ sidecarStatus: "running" });
        const dot = screen.getByText("settings.about.sidecarRunning");
        expect(dot.closest(".ui-status")).toBeTruthy();
        expect(dot.closest(".ui-status")?.getAttribute("data-tone")).toBe("ok");
    });

    it("marks the background service as stopped", () => {
        renderBlock({ sidecarStatus: "stopped" });
        const dot = screen.getByText("settings.about.sidecarStopped");
        expect(dot.closest(".ui-status")?.getAttribute("data-tone")).toBe("bad");
    });

    it("checks for updates from the block", async () => {
        const user = userEvent.setup({ delay: null });
        const { onCheck } = renderBlock();

        await user.click(screen.getByRole("button", { name: "settings.about.checkUpdate" }));

        expect(onCheck).toHaveBeenCalledTimes(1);
    });

    it("shows the check button as busy while a check runs", () => {
        renderBlock({ checking: true });
        const button = screen.getByRole("button", { name: "settings.updates.statusChecking" });
        expect((button as HTMLButtonElement).disabled).toBe(true);
        expect(button.getAttribute("aria-busy")).toBe("true");
    });
});
