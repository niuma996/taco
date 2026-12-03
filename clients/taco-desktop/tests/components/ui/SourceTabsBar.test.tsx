/**
 * SourceTabsBar — a pane's source strip: the tabs, the description of the
 * selected layer, and the trailing action slot.
 */

import { strict as assert } from "node:assert";
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, it } from "vitest";
import { SourceTabsBar } from "../../../src/components/ui/SourceTabsBar";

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
