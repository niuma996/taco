/**
 * rightPanelWidth pure-function tests — Node 22 built-in `node:test` runner via tsx.
 */

import { strict as assert } from "node:assert";
import { describe, it } from "node:test";

import {
    chatAreaWidth,
    clampPanelRatio,
    minPanelRatio,
    panelWidthPx,
    RIGHT_PANEL_DEFAULT_RATIO,
    RIGHT_PANEL_MAX_RATIO,
    sidebarWidthPx,
} from "../../src/lib/rightPanelWidth";

function close(actual: number, expected: number, tolerance = 1e-9): void {
    assert.ok(
        Math.abs(actual - expected) < tolerance,
        `expected ${actual} to be within ${tolerance} of ${expected}`,
    );
}

describe("sidebarWidthPx", () => {
    it("is zero when the sidebar is collapsed", () => {
        assert.equal(sidebarWidthPx(1440, true), 0);
    });

    it("mirrors the DESIGN.md fixed 280px sidebar width", () => {
        assert.equal(sidebarWidthPx(1000, false), 280);
        assert.equal(sidebarWidthPx(1440, false), 280);
        assert.equal(sidebarWidthPx(2560, false), 280);
    });

    it("stays 280px for a nonsensical viewport size", () => {
        assert.equal(sidebarWidthPx(Number.NaN, false), 280);
    });
});

describe("chatAreaWidth", () => {
    it("subtracts shell horizontal padding (22px), sidebar (280px), and stage gap (10px)", () => {
        assert.equal(chatAreaWidth(1440, false), 1440 - 312);
    });

    it("subtracts only the 22px shell horizontal padding when the sidebar is collapsed", () => {
        assert.equal(chatAreaWidth(1440, true), 1440 - 22);
    });

    it("falls back to the reference viewport for a nonsensical size", () => {
        assert.equal(chatAreaWidth(Number.NaN, false), 1440 - 312);
    });

    it("never goes negative", () => {
        assert.ok(chatAreaWidth(100, false) >= 0);
    });
});

describe("minPanelRatio", () => {
    it("is the default share when that is the wider of the two floors", () => {
        // 250/1160 = 21.5% → the default 30% wins.
        assert.equal(minPanelRatio(1160), RIGHT_PANEL_DEFAULT_RATIO);
    });

    it("keeps the 250px floor when that is the wider of the two", () => {
        close(minPanelRatio(600), 250 / 600);
    });

    it("gives way to the 50% ceiling on a narrow layout", () => {
        assert.equal(minPanelRatio(320), RIGHT_PANEL_MAX_RATIO);
    });

    it("is the ceiling when the chat area is unusable", () => {
        assert.equal(minPanelRatio(0), RIGHT_PANEL_MAX_RATIO);
    });
});

describe("clampPanelRatio", () => {
    it("falls back to the default for a malformed request", () => {
        assert.equal(clampPanelRatio(undefined, 1160), RIGHT_PANEL_DEFAULT_RATIO);
        assert.equal(clampPanelRatio("0.3", 1160), RIGHT_PANEL_DEFAULT_RATIO);
        assert.equal(clampPanelRatio(Number.NaN, 1160), RIGHT_PANEL_DEFAULT_RATIO);
        assert.equal(clampPanelRatio(Number.POSITIVE_INFINITY, 1160), RIGHT_PANEL_DEFAULT_RATIO);
    });

    it("keeps a request inside the bounds", () => {
        assert.equal(clampPanelRatio(0.3, 1160), 0.3);
        assert.equal(clampPanelRatio(0.9, 1160), RIGHT_PANEL_MAX_RATIO);
    });

    it("raises a request that would render below the default share", () => {
        assert.equal(clampPanelRatio(0.05, 1160), RIGHT_PANEL_DEFAULT_RATIO);
    });

    it("raises a request that would render below the 250px floor", () => {
        close(clampPanelRatio(0.05, 600), 250 / 600);
    });

    it("lets the ceiling win over the floor on a narrow layout", () => {
        assert.equal(clampPanelRatio(0.9, 320), RIGHT_PANEL_MAX_RATIO);
    });
});

describe("panelWidthPx", () => {
    it("renders the share against the chat area", () => {
        assert.equal(panelWidthPx(0.3, 1160), 348);
    });

    it("is zero when the chat area is unusable", () => {
        assert.equal(panelWidthPx(0.3, 0), 0);
    });
});
