import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SidebarConfigDock } from "../../src/components/SidebarConfigDock";

vi.mock("../../src/i18n/useI18n", () => ({
    useT: () => ({ t: (key: string) => key }),
}));

afterEach(cleanup);

const sampleCounts = {
    agents: 3,
    skills: 5,
    memory: 12,
    tools: 18,
    schedules: 2,
    schedulesHasAlert: false,
    loading: false,
};

describe("SidebarConfigDock", () => {
    it("renders current mode badge, 2x2 capability counts, and fires onOpenSection", async () => {
        const onOpenSection = vi.fn();
        const user = userEvent.setup({ delay: null });

        render(
            <SidebarConfigDock
                mode="workspace"
                counts={sampleCounts}
                onOpenSection={onOpenSection}
            />,
        );

        expect(screen.getByText("workspaceMode.workspace")).toBeDefined();
        expect(screen.getByText("3")).toBeDefined();
        expect(screen.getByText("5")).toBeDefined();
        expect(screen.getByText("12")).toBeDefined();
        expect(screen.getByText("18")).toBeDefined();

        await user.click(screen.getByRole("button", { name: /activity\.skills/ }));
        expect(onOpenSection).toHaveBeenCalledWith("skills");

        await user.click(screen.getByRole("button", { name: /shell\.configDockAllSettings/ }));
        expect(onOpenSection).toHaveBeenLastCalledWith("settings");
    });

    it("renders placeholder dashes when counts are unavailable", () => {
        render(
            <SidebarConfigDock
                mode="bot"
                counts={{
                    agents: null,
                    skills: null,
                    memory: null,
                    tools: null,
                    schedules: null,
                    schedulesHasAlert: false,
                    loading: true,
                }}
                onOpenSection={() => {}}
            />,
        );
        expect(screen.getAllByText("—")).toHaveLength(5);
    });

    it("renders the schedules banner with count, alert icon and click routing", async () => {
        const onOpenSection = vi.fn();
        render(
            <SidebarConfigDock
                mode="workspace"
                counts={{ ...sampleCounts, schedulesHasAlert: true }}
                onOpenSection={onOpenSection}
            />,
        );
        expect(screen.getByLabelText("schedules.filter.alert")).toBeTruthy();
        fireEvent.click(screen.getByRole("button", { name: /activity\.schedules/ }));
        expect(onOpenSection).toHaveBeenCalledWith("schedules");
    });

    it("hides the schedules banner together with the capability grid", () => {
        render(
            <SidebarConfigDock
                mode="bot"
                counts={sampleCounts}
                hideCapabilities
                onOpenSection={() => {}}
            />,
        );
        expect(screen.queryByRole("button", { name: /activity\.schedules/ })).toBeNull();
    });

    it("omits the capability grid when hideCapabilities is set", () => {
        render(
            <SidebarConfigDock
                mode="bot"
                counts={sampleCounts}
                hideCapabilities
                onOpenSection={() => {}}
            />,
        );
        expect(screen.queryByRole("button", { name: /activity\.agents/ })).toBeNull();
        expect(screen.queryByRole("button", { name: /activity\.skills/ })).toBeNull();
        expect(screen.queryByRole("button", { name: /activity\.memory/ })).toBeNull();
        expect(screen.queryByRole("button", { name: /activity\.tools/ })).toBeNull();
        expect(screen.queryByRole("button", { name: /activity\.schedules/ })).toBeNull();
        expect(screen.getByRole("button", { name: /shell\.configDockAllSettings/ })).toBeDefined();
    });

    it("shows the update badge on the settings button when hasUpdateBadge is true", () => {
        const { rerender } = render(
            <SidebarConfigDock mode="im" counts={sampleCounts} onOpenSection={() => {}} />,
        );
        expect(screen.queryByLabelText("activity.badgeUpdateAvailable")).toBeNull();

        rerender(
            <SidebarConfigDock
                mode="im"
                counts={sampleCounts}
                hasUpdateBadge
                onOpenSection={() => {}}
            />,
        );
        expect(screen.getByLabelText("activity.badgeUpdateAvailable")).toBeDefined();
    });
});
