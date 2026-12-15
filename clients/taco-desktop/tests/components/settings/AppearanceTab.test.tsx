import { asWorkspaceId, type ChannelStatusEntry } from "@taco-ai/protocol";
import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AppearanceTab } from "../../../src/components/settings/AppearanceTab";
import type { TacoClient } from "../../../src/lib/clients/tacoClient.ts";
import * as globalConfig from "../../../src/lib/globalConfig.ts";
import { queryWrapper } from "../../helpers/queryWrapper";

const mocks = vi.hoisted(() => ({
    readDesktopConfig: vi.fn(async () => ({}) as Record<string, unknown>),
    writeDesktopConfig: vi.fn(async () => {}),
}));

vi.mock("react-i18next", () => ({
    useTranslation: () => ({ t: (key: string) => key, i18n: { language: "en" } }),
}));

vi.mock("../../../src/lib/desktopConfig.ts", () => ({
    readDesktopConfig: mocks.readDesktopConfig,
    writeDesktopConfig: mocks.writeDesktopConfig,
}));

vi.mock("../../../src/hooks/useSidecarStream", () => ({
    sidecarLogListenerReady: Promise.resolve(),
}));

afterEach(cleanup);

function boundChannel(): ChannelStatusEntry {
    return {
        channelId: "wecom",
        name: "wecom",
        state: "connected",
        configured: true,
    };
}

function renderTab(configured: ChannelStatusEntry[]) {
    const client = {
        start: vi.fn(async () => {}),
        channelsList: vi.fn(async () => ({ available: [], configured, failed: [] })),
        onConnectionReady: vi.fn(() => () => {}),
    } as unknown as TacoClient;
    return render(
        <AppearanceTab client={client} workspace={asWorkspaceId("/ws")} />,
        queryWrapper(),
    );
}

describe("AppearanceTab", () => {
    it("offers the channel option only when a channel is set up", async () => {
        renderTab([]);

        const channelCard = await screen.findByRole("radio", {
            name: /settings\.startupOptionChannels/,
        });
        await waitFor(() => expect((channelCard as HTMLButtonElement).disabled).toBe(true));
        expect(channelCard.textContent).toContain("settings.startupChannelsUnavailable");
    });

    it("stores the chosen startup list", async () => {
        renderTab([boundChannel()]);
        const user = userEvent.setup({ delay: null });

        const channelCard = await screen.findByRole("radio", {
            name: /settings\.startupOptionChannels/,
        });
        await waitFor(() => expect((channelCard as HTMLButtonElement).disabled).toBe(false));

        await user.click(channelCard);

        await waitFor(() =>
            expect(mocks.writeDesktopConfig).toHaveBeenCalledWith({ startupMode: "im" }),
        );
    });

    it("keeps keyboard focus reachable when the saved startup mode is disabled", async () => {
        mocks.readDesktopConfig.mockResolvedValueOnce({ startupMode: "im" });
        renderTab([]);

        const channelCard = await screen.findByRole("radio", {
            name: /settings\.startupOptionChannels/,
        });
        const workspaceCard = screen.getByRole("radio", {
            name: /settings\.startupOptionWorkspace/,
        });
        await waitFor(() => expect((channelCard as HTMLButtonElement).disabled).toBe(true));
        expect(channelCard.getAttribute("tabindex")).toBe("-1");
        expect(workspaceCard.getAttribute("tabindex")).toBe("0");
    });
});

describe("AppearanceTab — shared primitives", () => {
    it("picks the theme with option cards", async () => {
        renderTab([]);
        const group = screen.getByRole("radiogroup", { name: "app.theme" });
        expect(group).toBeTruthy();
        expect(within(group).getByRole("radio", { name: "settings.themeOptionDark" })).toBeTruthy();
    });

    it("groups theme, language and startup into settings sections", () => {
        const { container } = renderTab([]);
        expect(container.querySelectorAll(".ui-settings-section").length).toBeGreaterThanOrEqual(3);
    });
});

describe("AppearanceTab — theme while saving", () => {
    it("locks the theme picker while a save is in flight", async () => {
        // The theme is a client setting; a write that never settles keeps the
        // tab in its saving state.
        vi.spyOn(globalConfig, "writeClientSettings").mockReturnValue(new Promise<void>(() => {}));
        const client = {} as TacoClient;
        const user = userEvent.setup({ delay: null });
        render(<AppearanceTab client={client} />, queryWrapper());

        await user.click(screen.getByRole("radio", { name: "settings.themeOptionDark" }));

        await waitFor(() => {
            const dark = screen.getByRole("radio", {
                name: "settings.themeOptionDark",
            }) as HTMLButtonElement;
            expect(dark.disabled).toBe(true);
        });
    });
});
