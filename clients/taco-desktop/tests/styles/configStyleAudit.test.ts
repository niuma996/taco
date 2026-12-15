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

describe("configuration style audit", () => {
    it("insets provider cards without changing the onboarding scroller", () => {
        const grid = ruleBody(
            stylesheet("settings.css"),
            ".ui-settings-section__body > .provider-grid",
        );
        assert.match(grid, /margin:\s*var\(--space-3\) var\(--space-4\);/);

        const onboarding = ruleBody(
            stylesheet("overlays.css"),
            ".onboarding-step > .ui-settings-section > .ui-settings-section__body > .provider-grid",
        );
        assert.match(onboarding, /margin:\s*0;/);
        assert.match(onboarding, /overflow-y:\s*auto;/);
        assert.match(onboarding, /flex:\s*1;/);
        assert.match(onboarding, /min-height:\s*0;/);
    });

    it("gives controls inside tonal containers their own surface", () => {
        const ui = stylesheet("ui.css");
        const config = stylesheet("configModal.css");
        const body = ruleBody(ui, ".ui-settings-section__body");
        const scope = ruleBody(config, ".modal-scope-bar");

        // The tonal containers give every nested control its own surface
        // explicitly — there is no shared card token to re-point any more.
        assert.doesNotMatch(body, /--bg-card/);
        assert.doesNotMatch(scope, /--bg-card/);
        for (const selector of [
            ".ui-settings-section__body .ui-input",
            ".ui-settings-section__body .ui-btn--default",
            ".ui-settings-section__body .ui-select-trigger",
            ".ui-settings-section__body :where(.ui-option-card)",
        ]) {
            assert.match(ruleBody(ui, selector), /background:\s*var\(--bg-surface\);/);
        }
        for (const selector of [
            ".modal-scope-bar .ui-btn--default",
            ".modal-scope-bar .ui-select-trigger",
            ".modal-scope-bar :where(.ui-option-card)",
        ]) {
            assert.match(ruleBody(config, selector), /background:\s*var\(--bg-surface\);/);
        }
        assert.match(ruleBody(ui, ".ui-select-trigger"), /background:\s*var\(--bg-tonal\);/);
        assert.match(ruleBody(ui, ".ui-option-card"), /background:\s*var\(--bg-tonal\);/);
    });

    it("keeps the checked option card's selection wash inside tonal containers", () => {
        const ui = stylesheet("ui.css");
        // The container override stays at the base (0,1,0) specificity via
        // :where(), so the checked state's neutral selection wash is not
        // outranked.
        assert.match(
            ruleBody(ui, '.ui-option-card[aria-checked="true"]'),
            /background:\s*var\(--selection-bg\);/,
        );
        assert.match(
            ruleBody(ui, ".ui-settings-section__body :where(.ui-option-card)"),
            /background:\s*var\(--bg-surface\);/,
        );
    });

    it("contains the schedules table in its own horizontal scroller", () => {
        const css = stylesheet("settings.css");
        const scroller = ruleBody(css, ".schedules-table-scroll");

        assert.match(scroller, /width:\s*100%;/);
        assert.match(scroller, /min-width:\s*0;/);
        assert.match(scroller, /overflow-x:\s*auto;/);
        assert.match(ruleBody(css, ".schedules-table"), /min-width:\s*940px;/);
    });

    it("aligns policy strips and modal scope tabs with the content gutter", () => {
        const config = stylesheet("configModal.css");
        for (const selector of [".tools-policy-bar"]) {
            assert.match(
                ruleBody(config, selector),
                /margin:\s*0 var\(--content-gutter\) var\(--space-2-5\);/,
            );
        }
        assert.match(
            ruleBody(config, ".memory-budget-bar"),
            /margin:\s*var\(--space-3\) var\(--content-gutter\) var\(--space-2-5\);/,
        );
        for (const selector of [
            ".config-modal-main__content .configuration-scope-context",
            ".config-modal-main__content .configuration-scope-source",
        ]) {
            assert.match(ruleBody(config, selector), /padding-left:\s*var\(--content-gutter\);/);
        }

        const catalogGutter = ruleBody(
            config,
            ".config-modal-main__content .catalog-list .pane-header",
        );
        assert.match(catalogGutter, /padding-left:\s*var\(--content-gutter\);/);
        assert.match(catalogGutter, /padding-right:\s*var\(--content-gutter\);/);

        const scope = stylesheet("configurationScope.css");
        assert.match(
            ruleBody(scope, ".configuration-scope-source"),
            /padding:\s*var\(--space-2\) var\(--content-gutter\) 0 var\(--space-3\);/,
        );

        const memory = stylesheet("memoryPane.css");
        assert.match(
            ruleBody(memory, ".memory-source-row"),
            /padding:\s*var\(--space-2\) var\(--content-gutter\) 0;/,
        );
    });

    it("keeps the diverged scope bar neutral and truncates long select values", () => {
        const config = stylesheet("configModal.css");
        const diverged = ruleBody(config, ".modal-scope-bar--diverged");
        assert.match(diverged, /background:\s*var\(--selection-bg\);/);
        assert.doesNotMatch(diverged, /accent-soft/);

        const ui = stylesheet("ui.css");
        const value = ruleBody(ui, ".ui-select-trigger > span:first-child");
        assert.match(value, /min-width:\s*0;/);
        assert.match(value, /overflow:\s*hidden;/);
        assert.match(
            ruleBody(ui, ".ui-select-trigger .ui-select-item-text"),
            /text-overflow:\s*ellipsis;/,
        );
    });

    it("keeps the MCP heading below the modal title in the type hierarchy", () => {
        const config = stylesheet("configModal.css");
        assert.match(
            ruleBody(config, ".config-modal-main__title"),
            /font-size:\s*var\(--text-title-lg\);/,
        );
        assert.match(
            ruleBody(
                config,
                ".config-modal-main__content .mcp-section-header .pane-content-header h1",
            ),
            /font-size:\s*var\(--text-title-md\);/,
        );
    });

    it("draws the thinking-level divider across the full section body", () => {
        const css = stylesheet("settings.css");
        const base = ruleBody(css, ".model-config-thinking");
        const inSection = ruleBody(css, ".ui-settings-section__body > .model-config-thinking");

        assert.match(base, /border-top:\s*1px solid var\(--border-soft\);/);
        assert.match(inSection, /margin-left:\s*0;/);
        assert.match(inSection, /margin-right:\s*0;/);
        assert.match(inSection, /padding:\s*var\(--space-4\) var\(--space-4\) 0;/);
    });
});
