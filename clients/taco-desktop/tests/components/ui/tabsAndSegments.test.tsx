import { strict as assert } from "node:assert";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { useState } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { SegmentedOption } from "../../../src/components/ui/SegmentedControl";
import { SegmentedControl } from "../../../src/components/ui/SegmentedControl";
import { SourceTabsBar } from "../../../src/components/ui/SourceTabsBar";

describe("SourceTabsBar", () => {
    afterEach(cleanup);

    const items = [
        { value: "effective", label: "Effective" },
        { value: "global", label: "Global" },
    ];

    describe("SourceTabsBar", () => {
        it("puts the description under the tabs and the action inside the tab row", () => {
            render(
                <SourceTabsBar
                    label="Sources"
                    value="effective"
                    items={items}
                    onValueChange={() => {}}
                    description="Merged result"
                    descriptionId="sources-description"
                >
                    <button type="button">Tidy</button>
                </SourceTabsBar>,
            );

            const row = document.querySelector(".ui-source-tabs__row");
            assert.ok(row?.contains(screen.getByRole("tablist")));
            assert.ok(row?.contains(screen.getByRole("button", { name: "Tidy" })));

            const description = document.querySelector(".ui-source-tabs__description");
            assert.equal(description?.id, "sources-description");
            assert.equal(description?.textContent, "Merged result");
        });

        it("leaves the description line out when there is nothing to describe", () => {
            render(
                <SourceTabsBar
                    label="Sources"
                    value="effective"
                    items={items}
                    onValueChange={() => {}}
                />,
            );

            assert.equal(document.querySelector(".ui-source-tabs__description"), null);
        });
    });
});

describe("SegmentedControl", () => {
    afterEach(cleanup);

    const modeOptions: readonly SegmentedOption<"workspace" | "im" | "bot">[] = [
        { value: "workspace", label: "Workspace", dotTone: "workspace" },
        { value: "im", label: "Channel", dotTone: "im" },
        { value: "bot", label: "Bot", dotTone: "bot" },
    ];

    function ControlledModeSegmented() {
        const [mode, setMode] = useState<"workspace" | "im" | "bot">("workspace");
        return (
            <SegmentedControl
                label="App Mode"
                value={mode}
                options={modeOptions}
                onValueChange={setMode}
            />
        );
    }

    describe("SegmentedControl", () => {
        it("renders mode dots and updates selection on click", () => {
            render(<ControlledModeSegmented />);
            const group = screen.getByRole("radiogroup", { name: "App Mode" });
            expect(group.querySelector(".ui-mode-dot--workspace")).not.toBeNull();
            expect(group.querySelector(".ui-mode-dot--im")).not.toBeNull();
            expect(group.querySelector(".ui-mode-dot--bot")).not.toBeNull();

            const ws = screen.getByRole("radio", { name: "Workspace" });
            const im = screen.getByRole("radio", { name: "Channel" });
            expect(ws.getAttribute("aria-checked")).toBe("true");
            expect(im.getAttribute("aria-checked")).toBe("false");

            fireEvent.click(im);
            expect(im.getAttribute("aria-checked")).toBe("true");
            expect(ws.getAttribute("aria-checked")).toBe("false");
        });

        it("supports ArrowLeft, ArrowRight, Home, and End keyboard navigation while skipping disabled items", () => {
            const onChange = vi.fn();
            render(
                <SegmentedControl
                    label="Policy"
                    value="a"
                    options={[
                        { value: "a", label: "Allow" },
                        { value: "b", label: "Disabled", disabled: true },
                        { value: "c", label: "Deny" },
                    ]}
                    onValueChange={onChange}
                />,
            );

            const group = screen.getByRole("radiogroup", { name: "Policy" });
            const allow = screen.getByRole("radio", { name: "Allow" });
            const deny = screen.getByRole("radio", { name: "Deny" });
            allow.focus();

            fireEvent.keyDown(group, { key: "ArrowRight" });
            expect(onChange).toHaveBeenCalledWith("c");
            expect(document.activeElement).toBe(deny);

            fireEvent.keyDown(group, { key: "Home" });
            expect(onChange).toHaveBeenLastCalledWith("a");
            expect(document.activeElement).toBe(allow);

            fireEvent.keyDown(group, { key: "End" });
            expect(onChange).toHaveBeenLastCalledWith("c");
            expect(document.activeElement).toBe(deny);
        });

        it("applies mini size and semantic activeTone classes", () => {
            const { rerender } = render(
                <SegmentedControl
                    label="Tool policy"
                    size="mini"
                    value="allow"
                    options={[
                        { value: "allow", label: "Allow", activeTone: "ok" },
                        { value: "deny", label: "Deny", activeTone: "danger" },
                    ]}
                    onValueChange={() => {}}
                />,
            );

            const allow = screen.getByRole("radio", { name: "Allow" });
            expect(allow.className).toContain("ui-segmented__item--ok");

            rerender(
                <SegmentedControl
                    label="Tool policy"
                    size="mini"
                    value="deny"
                    options={[
                        { value: "allow", label: "Allow", activeTone: "ok" },
                        { value: "deny", label: "Deny", activeTone: "danger" },
                    ]}
                    onValueChange={() => {}}
                />,
            );
            const deny = screen.getByRole("radio", { name: "Deny" });
            expect(deny.className).toContain("ui-segmented__item--danger");
        });
    });
});
