/**
 * onboardingSettings — the onboarding wizard reuses settings components, so
 * its layout rules have to key on the classes those components render today.
 *
 * Two contracts:
 *  - the provider step pins ProviderSection and scrolls the provider grid, so
 *    the modal never changes height;
 *  - the model step shows the settings model card, and the model picker
 *    inside it still fills its row.
 *
 * Both were silent regressions. ProviderSection moved to `ui/SettingsSection`
 * and `.provider-list` became `.provider-grid`, while the onboarding rules
 * kept their old class names — the wizard grew instead of scrolling, and the
 * model card lost its surface. Nothing in the component tests caught it,
 * because no test covers onboarding layout.
 *
 * Run:
 *   tsx --test tests/styles/onboardingSettings.test.ts
 */

import { strict as assert } from "node:assert";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

const SRC = resolve(dirname(fileURLToPath(import.meta.url)), "../../src");

const read = (path: string) => readFileSync(resolve(SRC, path), "utf8");

const overlays = read("styles/overlays.css");
const settings = read("styles/settings.css");
const styleSheets = readdirSync(resolve(SRC, "styles"))
    .filter((name) => name.endsWith(".css"))
    .map((name) => read(`styles/${name}`));

interface Rule {
    selector: string;
    body: string;
}

/** Flat rule list — good enough for the plain selectors these files use. */
function rules(css: string): Rule[] {
    return [...css.matchAll(/([^{}]+)\{([^{}]*)\}/g)].map(([, selector, body]) => ({
        selector: selector.trim(),
        body,
    }));
}

function rulesMentioning(css: string, token: string): Rule[] {
    return rules(css).filter((rule) => rule.selector.includes(token));
}

describe("onboarding — provider step", () => {
    it("scrolls the provider grid instead of growing the modal", () => {
        const grid = rulesMentioning(overlays, ".provider-grid");
        assert.ok(grid.length > 0, "the onboarding provider grid needs a scroll rule");
        assert.ok(
            grid.some((rule) => /overflow-y:\s*auto/.test(rule.body)),
            "the provider grid must scroll",
        );
        assert.ok(
            grid.some((rule) => /flex:\s*1/.test(rule.body) && /min-height:\s*0/.test(rule.body)),
            "the provider grid must be allowed to shrink inside the step",
        );
    });

    it("pins the provider section inside the step", () => {
        const pinned = rulesMentioning(overlays, ".onboarding-step > .ui-settings-section");
        assert.ok(pinned.length > 0, "the provider section must be pinned inside the step");
        assert.ok(
            pinned.some((rule) => /flex:\s*1/.test(rule.body) && /min-height:\s*0/.test(rule.body)),
            "the pinned section must fill the step and be allowed to shrink",
        );
    });

    it("keys on the classes ProviderSection renders", () => {
        const providerSection = read("components/settings/ProviderSection.tsx");
        assert.match(
            providerSection,
            /<SettingsSection/,
            "ProviderSection renders a settings section",
        );
        assert.match(providerSection, /className="provider-grid"/, "the providers render a grid");
    });
});

describe("onboarding — model step", () => {
    it("keeps the model card's surface", () => {
        const modelStep = read("components/onboarding/ModelStep.tsx");
        assert.match(
            modelStep,
            /className="model-config-card"/,
            "the onboarding step renders the settings model card",
        );

        const card = rulesMentioning(settings, ".model-config-card");
        assert.ok(card.length > 0, "the model card needs a rule of its own");
        assert.ok(
            card.some((rule) => /border-radius:/.test(rule.body)),
            "the model card needs a radius",
        );
        assert.ok(
            card.some((rule) => /background:/.test(rule.body)),
            "the model card needs a surface",
        );
        assert.ok(
            card.some((rule) => /min-width:\s*0/.test(rule.body)),
            "the model card must be allowed to shrink",
        );
    });

    it("lets the model picker fill the card's row", () => {
        const picker = rulesMentioning(settings, ".model-config-card").filter((rule) =>
            rule.selector.includes(".model-menu"),
        );
        assert.ok(picker.length > 0, "the picker inside the card needs a layout rule");
        assert.ok(
            picker.some((rule) => /flex:\s*1/.test(rule.body)),
            "the model picker must fill the row it sits in",
        );
    });
});

describe("onboarding — no rules key on retired classes", () => {
    it("keeps the stylesheets free of selectors nothing renders", () => {
        for (const retired of [
            ".settings-tab-subsection",
            ".provider-list",
            ".provider-section-head",
        ]) {
            for (const css of styleSheets) {
                assert.ok(
                    !css.includes(retired),
                    `a stylesheet still keys on ${retired}, which no component renders`,
                );
            }
        }
    });
});
