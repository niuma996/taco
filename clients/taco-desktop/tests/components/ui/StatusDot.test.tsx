/**
 * StatusDot — the shared connection-state dot.
 *
 * One dot + one label, so every card that reports a live state (an MCP
 * server, an IM channel) draws the same mark in the same place.
 */

import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";

import { StatusDot } from "../../../src/components/ui/StatusDot";

afterEach(cleanup);

describe("StatusDot", () => {
    it("renders the label next to a tone-coloured dot", () => {
        render(<StatusDot tone="ok">Connected</StatusDot>);
        const label = screen.getByText("Connected");
        expect(label.className).toContain("ui-status");
        expect(label.getAttribute("data-tone")).toBe("ok");
        const dot = label.querySelector(".ui-status__dot");
        expect(dot).not.toBeNull();
        // The dot is decoration — the label carries the meaning.
        expect(dot?.getAttribute("aria-hidden")).toBe("true");
    });

    it("defaults to the muted tone and keeps a custom class", () => {
        render(<StatusDot className="extra">Unknown</StatusDot>);
        const label = screen.getByText("Unknown");
        expect(label.getAttribute("data-tone")).toBe("muted");
        expect(label.className).toContain("extra");
    });

    it("carries the title on the wrapper for the hover detail", () => {
        render(
            <StatusDot tone="bad" title="connection refused">
                Error
            </StatusDot>,
        );
        expect(screen.getByText("Error").getAttribute("title")).toBe("connection refused");
    });
});
