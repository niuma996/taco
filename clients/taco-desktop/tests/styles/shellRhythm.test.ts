/**
 * Shell rhythm & cross-platform topbar geometry tests — lock the floating-island
 * shell (no ActivityRail), macOS vs Windows/Linux topbar alignment, and
 * user-message guide contracts.
 */

import { strict as assert } from "node:assert";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

const STYLES = resolve(dirname(fileURLToPath(import.meta.url)), "../../src/styles");

function stylesheet(file: string): string {
    return readFileSync(resolve(STYLES, file), "utf8");
}

function ruleBody(css: string, selector: string): string {
    const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const match = new RegExp(`(?:^|\\n)${escaped}\\s*\\{`).exec(css);
    if (!match) return "";
    const open = css.indexOf("{", match.index);
    return css.slice(open + 1, css.indexOf("}", open));
}

describe("desktop shell rhythm", () => {
    it("retires the ActivityRail grid column and floats the main stage on the shell backdrop", () => {
        const layoutCss = stylesheet("layout.css");
        const sidebarCss = stylesheet("sidebar.css");

        assert.equal(ruleBody(sidebarCss, ".activity-rail"), "");
        assert.doesNotMatch(ruleBody(layoutCss, "#root"), /--rail-width/);

        const layout = ruleBody(layoutCss, ".layout");
        // 12px / 12px / 10px gutters, now expressed on the space scale.
        assert.match(layout, /padding:\s*0 var\(--space-3\) var\(--space-3\) var\(--space-2-5\);/);
        assert.match(layout, /gap:\s*var\(--space-2-5\);/);
        assert.match(layout, /background:\s*var\(--bg-shell\);/);

        const stage = ruleBody(layoutCss, ".main-stage");
        assert.match(stage, /border-radius:\s*var\(--r-lg\);/);
        assert.match(stage, /background:\s*var\(--bg-canvas\);/);
        assert.match(stage, /box-shadow:\s*var\(--shadow-canvas\);/);
    });

    it("keeps macOS and Windows/Linux topbar insets aligned with the shell gutters and OS controls", () => {
        const themeCss = stylesheet("theme.css");
        const layoutCss = stylesheet("layout.css");

        // Windows / Linux default: 12px left flush with sidebar gutter, 150px right clears 3×46px controls + 12px gap
        const root = ruleBody(themeCss, ":root");
        assert.match(root, /--topbar-pad-left:\s*12px;/);
        assert.match(root, /--topbar-pad-right:\s*150px;/);

        // macOS overlay titlebar: 96px left clears native traffic lights + 1px divider, 12px right aligns with main-stage gutter
        const mac = ruleBody(themeCss, ':root[data-platform="macos"]');
        assert.match(mac, /--topbar-pad-left:\s*96px;/);
        assert.match(mac, /--topbar-pad-right:\s*12px;/);

        const macDivider = ruleBody(
            layoutCss,
            ':root[data-platform="macos"] header.topbar::before',
        );
        assert.match(macDivider, /width:\s*1px;/);
        assert.match(macDivider, /height:\s*18px;/);
        assert.match(macDivider, /background:\s*var\(--border-soft\);/);

        const light = ruleBody(themeCss, ':root[data-theme="light"]');
        assert.match(root, /--topbar-mode-track:\s*var\(--bg-tonal\);/);
        assert.match(light, /--topbar-mode-track:\s*var\(--bg-tonal-2\);/);

        const modeTabs = ruleBody(layoutCss, ".workspace-mode-tabs");
        assert.match(modeTabs, /background:\s*var\(--topbar-mode-track\);/);
        const modeTabItem = ruleBody(layoutCss, ".workspace-mode-tabs .ui-segmented__item");
        assert.match(modeTabItem, /height:\s*26px;/);

        const topbar = ruleBody(layoutCss, "header.topbar");
        assert.match(topbar, /height:\s*var\(--topbar-h\);/);
        assert.match(topbar, /padding:\s*0 var\(--topbar-pad-right\) 0 var\(--topbar-pad-left\);/);

        // Windows custom controls share the exact 54px vertical centerline with the topbar
        const controls = ruleBody(layoutCss, ".window-controls");
        assert.match(controls, /height:\s*var\(--topbar-h\);/);
    });

    it("keeps the user-message markers tighter without a visible count", () => {
        const css = stylesheet("chatMessages.css");
        assert.match(ruleBody(css, ".user-message-guide__rail"), /gap:\s*0;/);
        assert.equal(ruleBody(css, ".user-message-guide__count"), "");
    });

    it("grows the guide line from its left edge on hover", () => {
        const css = stylesheet("chatMessages.css");
        const line = ruleBody(css, ".user-message-guide__line");
        assert.match(line, /width:\s*var\(--guide-line-width\)/);
        assert.match(line, /height:\s*var\(--guide-line-height\)/);
        assert.match(line, /border-radius:\s*var\(--r-pill\)/);
        assert.match(line, /transform-origin:\s*left center/);
        assert.match(
            ruleBody(css, ".user-message-guide__marker:hover .user-message-guide__line"),
            /transform:\s*scaleX\(var\(--guide-line-hover-scale\)\)/,
        );
    });

    it("makes the whole preview card a keyboard-focusable target", () => {
        const css = stylesheet("chatMessages.css");
        const action = ruleBody(css, ".user-message-guide__preview-action");
        assert.match(action, /position:\s*absolute/);
        assert.match(action, /inset:\s*0/);
        assert.match(action, /cursor:\s*pointer/);
    });
});
