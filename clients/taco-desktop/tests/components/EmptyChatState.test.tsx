/**
 * EmptyChatState — verifies the new-chat empty screen uses the muted dome
 * emblem, types its entrance slogan once before settling completely still,
 * supports click-to-cycle on demand, and respects reduced motion.
 */
import { act, cleanup, fireEvent, render } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import tacoEmptyLogo from "../../src/assets/empty-chat-logos/taco-dome-gray.svg";
import tacoColorLogo from "../../src/assets/taco.png";
import { EmptyChatState } from "../../src/components/EmptyChatState";

const MOCK_SLOGANS = ["First slogan.", "Second slogan."];

vi.mock("react-i18next", () => ({
    useTranslation: () => ({
        t: (key: string) => (key === "session.slogans" ? MOCK_SLOGANS : key),
        i18n: { language: "en" },
    }),
}));

function mockReducedMotion(matches: boolean) {
    Object.defineProperty(window, "matchMedia", {
        writable: true,
        configurable: true,
        value: vi.fn().mockImplementation((query: string) => ({
            matches: query === "(prefers-reduced-motion: reduce)" ? matches : false,
            media: query,
            onchange: null,
            addListener: vi.fn(),
            removeListener: vi.fn(),
            addEventListener: vi.fn(),
            removeEventListener: vi.fn(),
            dispatchEvent: vi.fn(),
        })),
    });
}

function finishTyping(length: number) {
    for (let i = 0; i <= length; i++) {
        act(() => {
            vi.runOnlyPendingTimers();
        });
    }
}

beforeEach(() => {
    vi.useFakeTimers();
    mockReducedMotion(false);
});

afterEach(() => {
    cleanup();
    vi.useRealTimers();
    vi.restoreAllMocks();
});

describe("EmptyChatState", () => {
    it("renders the muted gray-gradient dome logo instead of the full-color logo", () => {
        const { container } = render(<EmptyChatState />);

        const logo = container.querySelector<HTMLImageElement>("img.empty-chat-state__logo");
        expect(logo).toBeTruthy();
        expect(logo?.getAttribute("src")).toBe(tacoEmptyLogo);
        expect(logo?.getAttribute("src")).not.toBe(tacoColorLogo);
    });

    it("types the slogan once, settles the caret, and does not keep auto-rotating", () => {
        const { container } = render(<EmptyChatState />);
        const button = container.querySelector<HTMLButtonElement>(
            "button.empty-chat-state__slogan",
        );
        expect(button).toBeTruthy();

        const initialSlogan = button?.getAttribute("aria-label") ?? "";
        expect(MOCK_SLOGANS).toContain(initialSlogan);
        expect(button?.textContent).toBe("");

        finishTyping(initialSlogan.length);
        expect(button?.textContent).toBe(initialSlogan);
        expect(container.querySelector(".empty-chat-state__caret--settle")).toBeTruthy();
        expect(vi.getTimerCount()).toBe(0);

        // Staying idle for a full minute must not restart or swap the slogan.
        act(() => {
            vi.advanceTimersByTime(60_000);
        });
        expect(button?.getAttribute("aria-label")).toBe(initialSlogan);
        expect(button?.textContent).toBe(initialSlogan);
    });

    it("fades out and types the next slogan when clicked", () => {
        const { container } = render(<EmptyChatState />);
        const button = container.querySelector<HTMLButtonElement>(
            "button.empty-chat-state__slogan",
        );
        expect(button).toBeTruthy();

        const firstSlogan = button?.getAttribute("aria-label") ?? "";
        finishTyping(firstSlogan.length);
        expect(button?.textContent).toBe(firstSlogan);

        fireEvent.click(button as HTMLButtonElement);
        expect(button?.classList.contains("empty-chat-state__slogan--exiting")).toBe(true);

        // Complete exit transition, then let the next slogan finish typing.
        act(() => {
            vi.runOnlyPendingTimers();
        });
        const secondSlogan = button?.getAttribute("aria-label") ?? "";
        expect(secondSlogan).not.toBe(firstSlogan);
        expect(MOCK_SLOGANS).toContain(secondSlogan);

        finishTyping(secondSlogan.length);
        expect(button?.textContent).toBe(secondSlogan);
        expect(container.querySelector(".empty-chat-state__caret--settle")).toBeTruthy();
        expect(vi.getTimerCount()).toBe(0);
    });

    it("renders the full slogan immediately without a caret under reduced motion", () => {
        mockReducedMotion(true);
        const { container } = render(<EmptyChatState />);
        const button = container.querySelector<HTMLButtonElement>(
            "button.empty-chat-state__slogan",
        );
        const slogan = button?.getAttribute("aria-label") ?? "";

        expect(button?.textContent).toBe(slogan);
        expect(container.querySelector(".empty-chat-state__caret")).toBeNull();
        expect(vi.getTimerCount()).toBe(0);
    });
});
