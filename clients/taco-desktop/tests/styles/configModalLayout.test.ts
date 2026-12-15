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
    const source = css.replace(/\/\*[\s\S]*?\*\//g, "");
    const bodies: string[] = [];
    for (const match of source.matchAll(/(?:^|\n)([^{}]+)\s*\{([^{}]*)\}/g)) {
        if (match[1].split(",").some((part) => part.trim() === selector)) {
            bodies.push(match[2]);
        }
    }
    return bodies.join("\n");
}

describe("configuration modal layout", () => {
    it("uses one full-width content column with tokenized outer rhythm", () => {
        const css = stylesheet("configModal.css");
        const scroll = ruleBody(css, ".config-modal-scroll-section");
        const inner = ruleBody(css, ".config-modal-scroll-section__inner");

        assert.match(
            scroll,
            /padding:\s*var\(--space-3\) var\(--content-gutter\) var\(--space-6\);/,
        );
        assert.doesNotMatch(inner, /max-width/);
        assert.match(inner, /gap:\s*var\(--section-gap\);/);
        assert.equal(ruleBody(css, ".config-modal-scroll-section__inner--wide"), "");
    });

    it("insets option-card groups without adding their margins to a full width", () => {
        const css = stylesheet("ui.css");
        const group = ruleBody(css, ".ui-settings-section__body > .ui-option-card-group");

        assert.match(group, /margin:\s*var\(--space-3\) var\(--space-4\);/);
        assert.match(group, /width:\s*auto;/);
    });

    it("aligns every section heading with its content", () => {
        const css = stylesheet("ui.css");
        const head = ruleBody(css, ".ui-settings-section__head");

        assert.match(head, /padding:\s*0;/);
        assert.equal(ruleBody(css, ".ui-settings-section--bare .ui-settings-section__head"), "");
    });

    it("separates settings content without overriding schedules or section titles", () => {
        const css = stylesheet("settings.css");
        const tab = ruleBody(css, ".settings-tab");
        const schedules = ruleBody(css, ".settings-tab.schedules-tab");

        assert.match(tab, /display:\s*flex;/);
        assert.match(tab, /flex-direction:\s*column;/);
        assert.match(tab, /gap:\s*var\(--section-gap\);/);
        assert.match(schedules, /gap:\s*var\(--space-5\);/);
        assert.match(ruleBody(css, ".settings-tab > .settings-tab-desc"), /margin-bottom:\s*0;/);
        assert.match(ruleBody(css, ".settings-tab > .settings-tab-actions"), /margin-top:\s*0;/);
        assert.match(ruleBody(css, ".settings-tab > .mcp-section-header"), /margin-bottom:\s*0;/);
        assert.equal(ruleBody(css, ".settings-tab h3"), "");
        assert.notEqual(ruleBody(css, ".settings-tab > h3"), "");
        const scheduleTitle = ruleBody(css, ".schedules-tab-header h3");
        assert.match(scheduleTitle, /margin:\s*0;/);
        assert.match(scheduleTitle, /font-weight:\s*var\(--weight-title\);/);
    });
});
