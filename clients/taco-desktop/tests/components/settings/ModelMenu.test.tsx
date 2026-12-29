import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ModelMenu } from "../../../src/components/settings/ModelMenu";
import * as useI18n from "../../../src/i18n/useI18n";

vi.spyOn(useI18n, "useT").mockReturnValue({
    t: (key: string) => key,
} as unknown as ReturnType<typeof useI18n.useT>);

afterEach(cleanup);

const OPTIONS = [
    { provider: "anthropic", id: "claude-a", name: "Claude A" },
    { provider: "anthropic", id: "claude-b", name: "Claude B" },
    { provider: "openai", id: "gpt-c", name: "GPT C" },
];

describe("ModelMenu keyboard navigation", () => {
    it("wraps with ArrowDown/ArrowUp, jumps with Home/End, and selects with Enter", () => {
        const onModelChange = vi.fn();
        render(
            <ModelMenu
                value={{ provider: "anthropic", id: "claude-a" }}
                options={OPTIONS}
                onModelChange={onModelChange}
            />,
        );

        fireEvent.click(screen.getByRole("button"));
        const search = screen.getByPlaceholderText("modelMenu.search");
        const firstId = screen.getByRole("menuitemradio", { name: "Claude A" }).id;
        const secondId = screen.getByRole("menuitemradio", { name: "Claude B" }).id;
        const thirdId = screen.getByRole("menuitemradio", { name: "GPT C" }).id;

        expect(search.getAttribute("aria-activedescendant")).toBe(firstId);

        fireEvent.keyDown(search, { key: "ArrowDown" });
        expect(search.getAttribute("aria-activedescendant")).toBe(secondId);

        fireEvent.keyDown(search, { key: "End" });
        expect(search.getAttribute("aria-activedescendant")).toBe(thirdId);

        fireEvent.keyDown(search, { key: "ArrowDown" });
        expect(search.getAttribute("aria-activedescendant")).toBe(firstId);

        fireEvent.keyDown(search, { key: "ArrowUp" });
        expect(search.getAttribute("aria-activedescendant")).toBe(thirdId);

        fireEvent.keyDown(search, { key: "Home" });
        expect(search.getAttribute("aria-activedescendant")).toBe(firstId);

        fireEvent.keyDown(search, { key: "ArrowDown" });
        fireEvent.keyDown(search, { key: "Enter" });
        expect(onModelChange).toHaveBeenCalledWith({ provider: "anthropic", id: "claude-b" });
    });

    it("supports selecting the clear entry and resets highlight on search change", () => {
        const onModelChange = vi.fn();
        const onClear = vi.fn();
        render(
            <ModelMenu
                value={{ provider: "openai", id: "gpt-c" }}
                options={OPTIONS}
                onModelChange={onModelChange}
                clearLabel="No model"
                onClear={onClear}
            />,
        );

        fireEvent.click(screen.getByRole("button"));
        const search = screen.getByPlaceholderText("modelMenu.search");
        const clearId = screen.getByRole("menuitemradio", { name: "No model" }).id;

        fireEvent.keyDown(search, { key: "Home" });
        expect(search.getAttribute("aria-activedescendant")).toBe(clearId);
        fireEvent.keyDown(search, { key: "Enter" });
        expect(onClear).toHaveBeenCalledTimes(1);

        fireEvent.click(screen.getByRole("button"));
        const reopenedSearch = screen.getByPlaceholderText("modelMenu.search");
        fireEvent.change(reopenedSearch, { target: { value: "claude-b" } });
        fireEvent.keyDown(reopenedSearch, { key: "ArrowDown" });
        fireEvent.keyDown(reopenedSearch, { key: "Enter" });
        expect(onModelChange).toHaveBeenCalledWith({ provider: "anthropic", id: "claude-b" });
    });

    it("does not hijack arrow keys inside ThinkingSlider or Enter on focused buttons", () => {
        const onModelChange = vi.fn();
        const onThinkingChange = vi.fn();
        render(
            <ModelMenu
                value={{ provider: "anthropic", id: "claude-a" }}
                options={OPTIONS}
                onModelChange={onModelChange}
                thinkingValue="medium"
                onThinkingChange={onThinkingChange}
            />,
        );

        fireEvent.click(screen.getByRole("button"));
        const search = screen.getByPlaceholderText("modelMenu.search");
        const firstId = screen.getByRole("menuitemradio", { name: "Claude A" }).id;
        const sliderTarget = screen.getByRole("slider");

        fireEvent.keyDown(sliderTarget, { key: "ArrowDown" });
        expect(search.getAttribute("aria-activedescendant")).toBe(firstId);

        // Enter while focused on a specific option button must not be intercepted to select activeIndex.
        const thirdItem = screen.getByRole("menuitemradio", { name: "GPT C" });
        thirdItem.focus();
        fireEvent.keyDown(thirdItem, { key: "Enter" });
        expect(onModelChange).not.toHaveBeenCalled();
    });

    it("does not leave a stale keyboard scroll flag when navigating a single-option menu", () => {
        const scrollSpy = vi.fn();
        const original = Element.prototype.scrollIntoView;
        Element.prototype.scrollIntoView = scrollSpy;
        try {
            render(
                <ModelMenu
                    value={{ provider: "anthropic", id: "claude-a" }}
                    options={OPTIONS.slice(0, 1)}
                    onModelChange={vi.fn()}
                />,
            );
            fireEvent.click(screen.getByRole("button"));
            const search = screen.getByPlaceholderText("modelMenu.search");
            const onlyItem = screen.getByRole("menuitemradio", { name: "Claude A" });
            fireEvent.keyDown(search, { key: "ArrowDown" });
            fireEvent.mouseEnter(onlyItem);
            expect(scrollSpy).not.toHaveBeenCalled();
        } finally {
            Element.prototype.scrollIntoView = original;
        }
    });
});
