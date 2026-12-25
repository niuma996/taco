import { strict as assert } from "node:assert";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { useState } from "react";
import { afterEach, describe, it, vi } from "vitest";
import { FilterChips } from "../../../src/components/ui/FilterChips";

afterEach(cleanup);

const OPTIONS = [
    { value: "all", label: "All" },
    { value: "enabled", label: "Enabled" },
    { value: "disabled", label: "Disabled" },
] as const;

function Harness({ initial = "all" }: { initial?: string }) {
    const [value, setValue] = useState(initial);
    return <FilterChips label="Status" value={value} onChange={setValue} options={OPTIONS} />;
}

describe("FilterChips", () => {
    it("exposes a radiogroup with roving tabindex and changes on click", () => {
        const onChange = vi.fn();
        render(<FilterChips label="Status" value="all" onChange={onChange} options={OPTIONS} />);
        const group = screen.getByRole("radiogroup", { name: "Status" });
        assert.ok(group);
        const radios = screen.getAllByRole("radio");
        assert.deepEqual(
            radios.map((r) => r.getAttribute("tabindex")),
            ["0", "-1", "-1"],
        );
        fireEvent.click(radios[1] as Element);
        assert.equal(onChange.mock.calls[0]?.[0], "enabled");
    });

    it("moves selection and focus with arrow, Home and End keys and wraps around", () => {
        render(<Harness />);
        const group = screen.getByRole("radiogroup", { name: "Status" });
        const radios = screen.getAllByRole("radio");

        fireEvent.keyDown(group, { key: "ArrowRight" });
        assert.equal(radios[1]?.getAttribute("aria-checked"), "true");
        assert.equal(document.activeElement, radios[1]);

        fireEvent.keyDown(group, { key: "End" });
        assert.equal(radios[2]?.getAttribute("aria-checked"), "true");
        assert.equal(document.activeElement, radios[2]);

        fireEvent.keyDown(group, { key: "ArrowDown" });
        assert.equal(radios[0]?.getAttribute("aria-checked"), "true");
        assert.equal(document.activeElement, radios[0]);

        fireEvent.keyDown(group, { key: "ArrowLeft" });
        assert.equal(radios[2]?.getAttribute("aria-checked"), "true");

        fireEvent.keyDown(group, { key: "ArrowUp" });
        assert.equal(radios[1]?.getAttribute("aria-checked"), "true");

        fireEvent.keyDown(group, { key: "Home" });
        assert.equal(radios[0]?.getAttribute("aria-checked"), "true");

        fireEvent.keyDown(group, { key: "Enter" });
        assert.equal(radios[0]?.getAttribute("aria-checked"), "true");
    });

    it("accepts a feature className without dropping base classes", () => {
        const { container } = render(
            <FilterChips
                label="Status"
                value="all"
                onChange={() => {}}
                options={OPTIONS}
                className="custom-filter"
            />,
        );
        const root = container.firstElementChild;
        assert.ok(root?.classList.contains("ui-filter"));
        assert.ok(root?.classList.contains("custom-filter"));
    });
});
