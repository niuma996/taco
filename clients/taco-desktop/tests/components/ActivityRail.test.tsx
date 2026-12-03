/**
 * ActivityRail tests — the order of the icon column.
 *
 * The rail has no labels, so the only way to tell the entries apart is their
 * order. Memory got a slot of its own; the configuration surfaces (plugins,
 * channels) and background runs moved into the "more" menu, so a reorder
 * cannot slip through.
 */

import { strict as assert } from "node:assert";
import { cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, it, vi } from "vitest";
import { ActivityRail } from "../../src/components/ActivityRail.tsx";

vi.mock("../../src/i18n/useI18n", () => ({
    useT: () => ({ t: (key: string) => key }),
}));

afterEach(cleanup);

/** The tooltip carries the label; the icons themselves have no accessible name. */
function railLabels(): (string | null)[] {
    return Array.from(document.querySelectorAll(".activity-rail-item .activity-rail-tooltip")).map(
        (node) => node.textContent,
    );
}

/** The tooltip carrying a rail button's label. */
function tooltipOf(button: Element): Element {
    const tooltip = button.querySelector(".activity-rail-tooltip");
    assert.ok(tooltip, "rail button has no tooltip");
    return tooltip;
}

describe("ActivityRail order", () => {
    it("keeps memory in the top group and moves the configuration surfaces behind the more button", () => {
        render(<ActivityRail activeView="chat" onSelect={() => {}} />);

        assert.deepEqual(railLabels(), [
            "activity.chat",
            "activity.agents",
            "activity.skills",
            "activity.memory",
            "activity.tools",
            "activity.more",
            "activity.settings",
        ]);
    });

    it("lists plugins and channels first in the overflow menu", async () => {
        render(<ActivityRail activeView="chat" onSelect={() => {}} />);

        const user = userEvent.setup({ delay: null });
        await user.click(screen.getByRole("button", { name: "activity.more" }));

        assert.deepEqual(
            Array.from(document.querySelectorAll("[role=menuitem] .ui-menu-label")).map(
                (node) => node.textContent,
            ),
            [
                "activity.plugins",
                "activity.channels",
                "activity.checkpoints",
                "activity.schedules",
                "activity.work",
                "activity.mcp",
            ],
        );
    });
});

describe("ActivityRail tooltip dismissal", () => {
    it("restores the label when a keyboard user leaves the button", async () => {
        render(<ActivityRail activeView="chat" onSelect={() => {}} />);
        const user = userEvent.setup({ delay: null });
        const chat = document.querySelectorAll<HTMLElement>(".activity-rail-item")[0];
        assert.ok(chat, "rail has no buttons");

        // A keyboard user reaches the button without the pointer ever touching
        // it, so `pointerleave` never fires to undo the click's dismissal.
        chat.focus();
        await user.keyboard("{Enter}");
        assert.ok(tooltipOf(chat).classList.contains("is-dismissed"));

        await user.tab();
        assert.ok(!tooltipOf(chat).classList.contains("is-dismissed"));
    });
});
