import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { useState } from "react";
import { afterEach, expect, it, vi } from "vitest";
import { TabList } from "../../../src/components/ui/TabList";

afterEach(cleanup);
const items = [
    { value: "a", label: "First", panelId: "first-panel" },
    { value: "b", label: "Second", panelId: "second-panel" },
    { value: "c", label: "Third", panelId: "third-panel" },
];

function ControlledTabs({ label }: { label: string }) {
    const [value, setValue] = useState("a");
    return <TabList label={label} items={items} value={value} onValueChange={setValue} />;
}

it("keeps focus, selection and generated identities local to each tab list", () => {
    render(
        <>
            <ControlledTabs label="Sources" />
            <ControlledTabs label="Other" />
        </>,
    );
    const sourceTabs = within(screen.getByRole("tablist", { name: "Sources" }));
    const otherTabs = within(screen.getByRole("tablist", { name: "Other" }));
    const first = sourceTabs.getByRole("tab", { name: "First" });
    const second = sourceTabs.getByRole("tab", { name: "Second" });
    first.focus();
    fireEvent.keyDown(first, { key: "ArrowRight" });
    expect(document.activeElement).toBe(second);
    expect(second.getAttribute("aria-selected")).toBe("true");
    expect(second.getAttribute("aria-controls")).toBe("second-panel");
    const other = otherTabs.getByRole("tab", { name: "First" });
    expect(other.getAttribute("aria-selected")).toBe("true");
    expect(first.id).not.toBe(other.id);
});

it("navigates from the focused tab when controlled activation has not updated yet", () => {
    const onChange = vi.fn();
    render(<TabList label="Sources" items={items} value="a" onValueChange={onChange} />);
    const third = screen.getByRole("tab", { name: "Third" });
    third.focus();
    fireEvent.keyDown(third, { key: "ArrowLeft" });
    expect(document.activeElement).toBe(screen.getByRole("tab", { name: "Second" }));
    expect(onChange).toHaveBeenCalledWith("b");
});

it("leaves modified browser navigation keys alone", () => {
    const onChange = vi.fn();
    render(<TabList label="Sources" items={items} value="a" onValueChange={onChange} />);
    const first = screen.getByRole("tab", { name: "First" });
    first.focus();
    fireEvent.keyDown(first, { key: "ArrowRight", ctrlKey: true });
    expect(onChange).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(first);
});

it("keeps the default chip selected tab a rounded fill alongside the underline variant", () => {
    const css = readFileSync(
        resolve(dirname(fileURLToPath(import.meta.url)), "../../../src/styles/ui.css"),
        "utf8",
    );
    const ruleBody = (selector: string): string => {
        // Index-based lookup: a regex that never matches would backtrack over
        // the whole stylesheet and stall the worker.
        const at = css.indexOf(selector);
        if (at < 0) return "";
        const open = css.indexOf("{", at);
        return css.slice(open + 1, css.indexOf("}", open));
    };

    // Underline is an opt-in variant; the default stays the chip, whose
    // selected tab is still a rounded fill rather than an underline.
    expect(css).toContain(".ui-tabs--underline");
    expect(ruleBody(".ui-tabs--chip .ui-tabs__tab")).toMatch(/border-radius:\s*var\(--r-pill\)/);
    expect(ruleBody('.ui-tabs--chip .ui-tabs__tab[aria-selected="true"]')).toMatch(
        /background:\s*var\(--selection-bg\)/,
    );
});

it("renders count pills when provided", () => {
    render(
        <TabList
            label="Layers"
            value="a"
            onValueChange={() => {}}
            items={[{ value: "a", label: "Workspace", count: 4 }]}
        />,
    );
    expect(screen.getByText("4")).toBeDefined();
});

it("exposes a disabled hint to keyboard users without allowing activation", async () => {
    const onChange = vi.fn();
    render(
        <TabList
            label="Layers"
            value="a"
            onValueChange={onChange}
            items={[
                { value: "a", label: "Workspace" },
                {
                    value: "b",
                    label: "Disabled",
                    disabled: true,
                    disabledHint: "Not available in IM mode",
                },
                { value: "c", label: "Global" },
            ]}
        />,
    );
    const disabled = screen.getByRole("tab", { name: "Disabled" });
    expect(disabled.getAttribute("aria-disabled")).toBe("true");
    expect(disabled.getAttribute("aria-description")).toBe("Not available in IM mode");
    expect(disabled.tabIndex).toBe(-1);
    disabled.focus();
    expect(document.activeElement).toBe(disabled);
    expect(await screen.findByText("Not available in IM mode")).toBeDefined();

    fireEvent.click(disabled);
    fireEvent.keyDown(disabled, { key: "Enter" });
    fireEvent.keyDown(disabled, { key: " " });
    expect(onChange).not.toHaveBeenCalled();

    const first = screen.getByRole("tab", { name: "Workspace" });
    first.focus();
    fireEvent.keyDown(first, { key: "ArrowRight" });
    expect(document.activeElement).toBe(disabled);
    expect(onChange).not.toHaveBeenCalled();
    fireEvent.keyDown(disabled, { key: "ArrowRight" });
    expect(onChange).toHaveBeenCalledWith("c");
    expect(document.activeElement).toBe(screen.getByRole("tab", { name: "Global" }));
});

it("keeps one tab stop and navigates from the actual focused disabled hint", () => {
    const onChange = vi.fn();
    render(
        <TabList
            label="Layers"
            value="a"
            onValueChange={onChange}
            items={[
                { value: "a", label: "Workspace" },
                { value: "b", label: "Disabled", disabled: true, disabledHint: "Unavailable" },
                { value: "c", label: "Global" },
            ]}
        />,
    );
    const first = screen.getByRole("tab", { name: "Workspace" });
    const disabled = screen.getByRole("tab", { name: "Disabled" });
    const last = screen.getByRole("tab", { name: "Global" });
    expect(first.tabIndex).toBe(0);
    expect(disabled.tabIndex).toBe(-1);
    expect(last.tabIndex).toBe(-1);

    disabled.focus();
    fireEvent.keyDown(disabled, { key: "ArrowLeft" });
    expect(document.activeElement).toBe(first);
    expect(onChange).toHaveBeenLastCalledWith("a");

    disabled.focus();
    fireEvent.keyDown(disabled, { key: "ArrowRight" });
    expect(document.activeElement).toBe(last);
    expect(onChange).toHaveBeenLastCalledWith("c");
});

it("lands Home and End on an activatable tab instead of a disabled one", () => {
    const onChange = vi.fn();
    render(
        <TabList
            label="Layers"
            value="a"
            onValueChange={onChange}
            items={[
                { value: "a", label: "Effective" },
                { value: "b", label: "Global" },
                { value: "c", label: "Associated", disabled: true, disabledHint: "Unavailable" },
            ]}
        />,
    );
    const effective = screen.getByRole("tab", { name: "Effective" });
    const global = screen.getByRole("tab", { name: "Global" });
    const associated = screen.getByRole("tab", { name: "Associated" });

    effective.focus();
    fireEvent.keyDown(effective, { key: "End" });
    expect(document.activeElement).toBe(global);
    expect(onChange).toHaveBeenLastCalledWith("b");

    // Arrow keys still reach the disabled tab, so its hint stays discoverable.
    fireEvent.keyDown(global, { key: "ArrowRight" });
    expect(document.activeElement).toBe(associated);
    expect(onChange).toHaveBeenLastCalledWith("b");

    fireEvent.keyDown(associated, { key: "Home" });
    expect(document.activeElement).toBe(effective);
    expect(onChange).toHaveBeenLastCalledWith("a");
});
