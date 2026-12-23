import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ModeStagePlaceholder } from "../../src/components/ModeStagePlaceholder";

vi.mock("../../src/i18n/useI18n", () => ({
    useT: () => ({ t: (key: string) => key }),
}));

afterEach(cleanup);

function makeHandlers() {
    return {
        onRetry: vi.fn(),
        onOpenFolder: vi.fn(),
        onManageChannels: vi.fn(),
        onNewBot: vi.fn(),
    };
}

describe("ModeStagePlaceholder", () => {
    it("renders loading status when resolving", () => {
        render(<ModeStagePlaceholder mode="im" status="resolving" {...makeHandlers()} />);
        expect(screen.getByRole("status").textContent).toContain("modeNav.loading");
    });

    it("renders retryable alert when status is error", () => {
        const handlers = makeHandlers();
        render(
            <ModeStagePlaceholder mode="bot" status="error" error="boom" hasItems {...handlers} />,
        );
        expect(screen.getByRole("alert").textContent).toContain("boom");
        fireEvent.click(screen.getByRole("button", { name: "conversationNav.retry" }));
        expect(handlers.onRetry).toHaveBeenCalledTimes(1);
    });

    it("renders empty-list onboarding CTAs when hasItems is false", () => {
        const handlers = makeHandlers();
        const { rerender } = render(
            <ModeStagePlaceholder mode="workspace" status="idle" hasItems={false} {...handlers} />,
        );
        expect(screen.getByText("modeNav.emptyWorkspaceTitle")).toBeTruthy();
        fireEvent.click(screen.getByRole("button", { name: "conversationNav.openFolder" }));
        expect(handlers.onOpenFolder).toHaveBeenCalledTimes(1);

        rerender(<ModeStagePlaceholder mode="im" status="idle" hasItems={false} {...handlers} />);
        expect(screen.getByText("modeNav.emptyImTitle")).toBeTruthy();
        fireEvent.click(screen.getByRole("button", { name: "conversationNav.manageChannels" }));
        expect(handlers.onManageChannels).toHaveBeenCalledTimes(1);

        rerender(<ModeStagePlaceholder mode="bot" status="idle" hasItems={false} {...handlers} />);
        expect(screen.getByText("modeNav.emptyBotTitle")).toBeTruthy();
        fireEvent.click(screen.getByRole("button", { name: "bots.newBot" }));
        expect(handlers.onNewBot).toHaveBeenCalledTimes(1);
    });

    it("renders neutral unselected state with Open recent action when hasItems is true", () => {
        const handlers = makeHandlers();
        const { rerender } = render(
            <ModeStagePlaceholder mode="im" status="idle" hasItems {...handlers} />,
        );
        expect(screen.getByText("modeNav.unselectedImTitle")).toBeTruthy();
        expect(screen.queryByText("modeNav.emptyImTitle")).toBeNull();
        fireEvent.click(screen.getByRole("button", { name: "modeNav.openRecent" }));
        expect(handlers.onRetry).toHaveBeenCalledTimes(1);

        rerender(<ModeStagePlaceholder mode="bot" status="idle" hasItems {...handlers} />);
        expect(screen.getByText("modeNav.unselectedBotTitle")).toBeTruthy();
        expect(screen.queryByText("modeNav.emptyBotTitle")).toBeNull();

        rerender(<ModeStagePlaceholder mode="workspace" status="idle" hasItems {...handlers} />);
        expect(screen.getByText("modeNav.unselectedWorkspaceTitle")).toBeTruthy();
    });
});
