import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { useRef } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { useRovingListFocus } from "../../src/hooks/primitives/useRovingListFocus";

afterEach(cleanup);

function ListHarness({
    items,
    requireTargetMatch,
    onFocusRow,
}: {
    items: readonly string[];
    requireTargetMatch?: boolean;
    onFocusRow?: (row: HTMLButtonElement) => void;
}) {
    const ref = useRef<HTMLDivElement>(null);
    const onKeyDown = useRovingListFocus(ref, {
        selector: "[data-row]",
        requireTargetMatch,
        onFocusRow,
    });
    return (
        <div ref={ref} data-testid="container" onKeyDown={onKeyDown}>
            {items.map((id) => (
                <div key={id}>
                    <button type="button" data-row={id}>
                        {id}
                    </button>
                    <button type="button">menu-{id}</button>
                </div>
            ))}
        </div>
    );
}

describe("useRovingListFocus", () => {
    it("moves focus with ArrowDown, ArrowUp, Home, and End and clamps at boundaries", () => {
        const onFocusRow = vi.fn();
        render(<ListHarness items={["a", "b", "c"]} onFocusRow={onFocusRow} />);

        const a = screen.getByRole("button", { name: "a" });
        const b = screen.getByRole("button", { name: "b" });
        const c = screen.getByRole("button", { name: "c" });

        a.focus();
        fireEvent.keyDown(a, { key: "ArrowUp" });
        expect(document.activeElement).toBe(a);

        fireEvent.keyDown(a, { key: "ArrowDown" });
        expect(document.activeElement).toBe(b);

        fireEvent.keyDown(b, { key: "End" });
        expect(document.activeElement).toBe(c);

        fireEvent.keyDown(c, { key: "ArrowDown" });
        expect(document.activeElement).toBe(c);

        fireEvent.keyDown(c, { key: "Home" });
        expect(document.activeElement).toBe(a);

        expect(onFocusRow).toHaveBeenCalledTimes(5);
    });

    it("ignores non-row child controls when requireTargetMatch is enabled", () => {
        const onFocusRow = vi.fn();
        render(<ListHarness items={["a", "b"]} requireTargetMatch onFocusRow={onFocusRow} />);

        const menu = screen.getByRole("button", { name: "menu-a" });
        menu.focus();
        const prevented = !fireEvent.keyDown(menu, { key: "ArrowDown" });
        expect(prevented).toBe(false);
        expect(document.activeElement).toBe(menu);
        expect(onFocusRow).not.toHaveBeenCalled();
    });

    it("does not prevent default when the list has no matching rows", () => {
        render(<ListHarness items={[]} />);
        const container = screen.getByTestId("container");
        const event = new KeyboardEvent("keydown", { key: "ArrowDown", cancelable: true });
        container.dispatchEvent(event);
        expect(event.defaultPrevented).toBe(false);
    });
});
