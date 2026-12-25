import { strict as assert } from "node:assert";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

const STYLES = resolve(dirname(fileURLToPath(import.meta.url)), "../../src/styles");

describe("FilterChips styles", () => {
    it("keeps base classes in the ui layer and feature layout in toolsPane", () => {
        const ui = readFileSync(resolve(STYLES, "ui.css"), "utf8");
        const tools = readFileSync(resolve(STYLES, "toolsPane.css"), "utf8");
        for (const selector of [
            ".ui-filter {",
            ".ui-filter-label {",
            ".ui-filter-chips {",
            ".ui-filter-chip {",
            '.ui-filter-chip[aria-checked="true"] {',
            ".ui-filter-chip:focus-visible {",
        ]) {
            assert.ok(ui.includes(selector), `missing ${selector} in ui.css`);
        }
        for (const selector of [
            ".tools-filter {",
            ".tools-filter-label {",
            ".tools-filter-chips {",
            ".tools-filter-chip {",
        ]) {
            assert.equal(tools.includes(selector), false, `${selector} must leave toolsPane.css`);
        }
        assert.match(tools, /\.tools-filters\s*\{/);
    });
});
