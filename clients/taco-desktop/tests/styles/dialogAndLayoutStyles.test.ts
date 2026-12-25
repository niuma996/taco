import { strict as assert } from "node:assert";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

describe("configModalLayout", () => {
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
            assert.equal(
                ruleBody(css, ".ui-settings-section--bare .ui-settings-section__head"),
                "",
            );
        });

        it("separates settings content without overriding section titles", () => {
            const css = stylesheet("settings.css");
            const tab = ruleBody(css, ".settings-tab");

            assert.match(tab, /display:\s*flex;/);
            assert.match(tab, /flex-direction:\s*column;/);
            assert.match(tab, /gap:\s*var\(--section-gap\);/);
            assert.match(
                ruleBody(css, ".settings-tab > .settings-tab-desc"),
                /margin-bottom:\s*0;/,
            );
            assert.match(
                ruleBody(css, ".settings-tab > .settings-tab-actions"),
                /margin-top:\s*0;/,
            );
            assert.match(
                ruleBody(css, ".settings-tab > .mcp-section-header"),
                /margin-bottom:\s*0;/,
            );
            assert.equal(ruleBody(css, ".settings-tab h3"), "");
            assert.notEqual(ruleBody(css, ".settings-tab > h3"), "");
        });
    });
});

describe("configStyleAudit", () => {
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

        it("uses tokenized schedule cards inside the responsive catalog layout", () => {
            const css = stylesheet("schedulesPane.css");
            const row = ruleBody(css, ".schedule-row");

            assert.match(row, /border-radius:\s*var\(--r-md\);/);
            assert.match(row, /background:\s*var\(--bg-tonal\);/);
            assert.match(ruleBody(css, ".schedule-row.is-selected"), /var\(--selection-bg\)/);
            assert.doesNotMatch(ruleBody(css, ".schedule-row.is-selected"), /box-shadow/);
            assert.doesNotMatch(ruleBody(css, ".schedule-status-dot.is-running"), /animation/);
            assert.doesNotMatch(row, /border-left:/);
            assert.match(css, /\.schedules-policy-bar\s*\{/);
            assert.match(css, /\.all-schedules-toolbar\s*\{/);
            assert.doesNotMatch(css, /\.schedule-group-title/);
            assert.match(css, /@container configuration \(max-width: 44rem\)/);
            assert.match(
                stylesheet("catalogLayout.css"),
                /@container configuration \(max-width: 44rem\)/,
            );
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
                assert.match(
                    ruleBody(config, selector),
                    /padding-left:\s*var\(--content-gutter\);/,
                );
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
});

describe("entityDialogs", () => {
    const SRC = resolve(dirname(fileURLToPath(import.meta.url)), "../../src");
    const read = (path: string) => readFileSync(resolve(SRC, path), "utf8");

    const DIALOGS = [
        "components/bots/BotProfileModal.tsx",
        "components/bots/BotCreateDialog.tsx",
        "components/bots/BotGroupDialog.tsx",
        "components/WorkspaceAssociationsDialog.tsx",
        "components/WorktreesDialog.tsx",
        "components/WorkspaceRemovalDialog.tsx",
        "components/onboarding/OnboardingModal.tsx",
    ];

    /** Stylesheets that exist only to style these dialogs. */
    const DIALOG_STYLESHEETS = [
        "styles/worktreesDialog.css",
        "styles/workspaceRemoval.css",
        "styles/workspaceAssociations.css",
    ];

    /** Feature classes that sit on `.ui-modal` itself. */
    const MODAL_FEATURE_CLASSES = [
        "onboarding-modal",
        "workspace-removal-dialog",
        "workspace-associations-modal",
    ];

    /** Selectors in the shared stylesheets that belong to the bot/onboarding dialogs. */
    const SHARED_DIALOG_SELECTOR_PREFIXES = [
        ".bot-avatar-picker",
        ".bot-modal",
        ".bot-switch",
        ".bot-member",
        ".bot-quick-links",
        ".onboarding-",
    ];

    /** Transitional bridge tokens — a dialog may not reintroduce one. */
    const LEGACY_TOKENS = [
        /var\(--radius-/,
        /var\(--border\)/,
        /var\(--border-subtle\)/,
        /var\(--border-strong\)/,
        /var\(--divider-/,
        /var\(--surface-tint\)/,
        /var\(--hover-overlay\)/,
        /var\(--bg-card\)/,
        /var\(--bg-secondary\)/,
        /var\(--bg-float\)/,
        /var\(--fg\)/,
        /var\(--fg-dim\)/,
        /var\(--warning\)/,
        /var\(--success\)/,
        /var\(--error\)/,
        /var\(--accent-bg-/,
        /var\(--motion-/,
    ];

    interface Rule {
        selector: string;
        body: string;
    }

    /** Flat rule list — good enough for the plain selectors these files use. */
    function rules(css: string): Rule[] {
        const source = css.replace(/\/\*[\s\S]*?\*\//g, "");
        return [...source.matchAll(/([^{}]+)\{([^{}]*)\}/g)].map(([, selector, body]) => ({
            selector: selector.trim(),
            body,
        }));
    }

    function ruleBody(css: string, className: string): string {
        return rules(css)
            .filter((rule) =>
                rule.selector.split(",").some((part) => part.trim() === `.${className}`),
            )
            .map((rule) => rule.body)
            .join("\n");
    }

    describe("entity dialogs — shared shell", () => {
        it("renders every dialog through ui/Modal", () => {
            for (const dialog of DIALOGS) {
                const source = read(dialog);
                assert.match(source, /import \{ Modal \} from "[^"]*ui\/Modal(\.tsx)?";/, dialog);
                assert.match(source, /<Modal\b/, dialog);
            }
        });

        it("keeps the shared surface, radius and shadow on ui/Modal", () => {
            for (const className of MODAL_FEATURE_CLASSES) {
                const body = ruleBody(read("styles/overlays.css"), className).concat(
                    ruleBody(read("styles/workspaceRemoval.css"), className),
                    ruleBody(read("styles/workspaceAssociations.css"), className),
                );
                if (body.trim() === "") continue;
                for (const property of ["border-radius", "background", "box-shadow"]) {
                    assert.ok(
                        !body.includes(property),
                        `.${className} must not re-skin the shared modal (${property})`,
                    );
                }
            }
        });

        it("drops the retired feature width classes", () => {
            for (const stylesheet of ["styles/bots.css", "styles/worktreesDialog.css"]) {
                const css = read(stylesheet);
                assert.ok(
                    !css.includes(".bot-modal--wide"),
                    `${stylesheet} still sizes bot modals`,
                );
                assert.ok(
                    !css.includes(".worktrees-dialog {"),
                    `${stylesheet} still sizes the dialog`,
                );
            }
            assert.ok(
                !read("styles/overlays.css").includes(".ui-modal-backdrop.onboarding-backdrop"),
                "onboarding must use the shared scrim",
            );
        });
    });

    describe("entity dialogs — authoritative tokens", () => {
        it("keeps the dialog stylesheets free of bridge tokens", () => {
            for (const stylesheet of DIALOG_STYLESHEETS) {
                for (const rule of rules(read(stylesheet))) {
                    for (const token of LEGACY_TOKENS) {
                        assert.ok(
                            !token.test(rule.body),
                            `${stylesheet}: ${rule.selector} uses a retired token (${token})`,
                        );
                    }
                }
            }
        });

        it("keeps the dialog rules in the shared stylesheets free of bridge tokens", () => {
            for (const stylesheet of ["styles/bots.css", "styles/overlays.css"]) {
                for (const rule of rules(read(stylesheet))) {
                    if (!SHARED_DIALOG_SELECTOR_PREFIXES.some((p) => rule.selector.includes(p))) {
                        continue;
                    }
                    for (const token of LEGACY_TOKENS) {
                        assert.ok(
                            !token.test(rule.body),
                            `${stylesheet}: ${rule.selector} uses a retired token (${token})`,
                        );
                    }
                }
            }
        });

        it("rings keyboard focus with --focus-ring-strong", () => {
            const bots = read("styles/bots.css");
            for (const selector of [
                ".bot-avatar-picker__option:focus-visible",
                ".bot-avatar-picker__swatch:focus-visible",
                ".bot-avatar-picker__state-btn:focus-visible",
            ]) {
                const body = rules(bots)
                    .filter((rule) => rule.selector.includes(selector))
                    .map((rule) => rule.body)
                    .join("\n");
                assert.match(body, /outline:\s*var\(--focus-outline\)/, selector);
            }
            const worktrees = rules(read("styles/worktreesDialog.css"))
                .filter((rule) => rule.selector.includes(".worktree-open:focus-visible"))
                .map((rule) => rule.body)
                .join("\n");
            assert.match(worktrees, /outline:\s*var\(--focus-outline\)/);
        });
    });

    describe("entity dialogs — shared primitives", () => {
        it("counts worktrees with the shared Badge", () => {
            const source = read("components/WorktreesDialog.tsx");
            assert.match(source, /<Badge\b/);
            assert.ok(!source.includes("pane-count-badge"), "the count pill must be a Badge");
        });

        it("shows association placeholders with the shared EmptyState", () => {
            const source = read("components/WorkspaceAssociationsDialog.tsx");
            assert.match(source, /<EmptyState\b/);
            assert.ok(
                !source.includes("workspace-associations-empty"),
                "the hand-rolled placeholder must be gone",
            );
            assert.ok(!read("styles/workspaceAssociations.css").includes("associations-empty"));
        });

        it("drives onboarding with the shared Button and no inline styles", () => {
            for (const step of [
                "components/onboarding/OnboardingModal.tsx",
                "components/onboarding/WelcomeStep.tsx",
                "components/onboarding/WorkspaceStep.tsx",
                "components/onboarding/DoneStep.tsx",
            ]) {
                const source = read(step);
                assert.ok(!source.includes("onboarding-cta"), `${step} still hand-rolls the CTA`);
                assert.ok(!source.includes("style={{"), `${step} still sets an inline style`);
            }
            assert.ok(!read("styles/overlays.css").includes(".onboarding-cta"));
            assert.ok(!read("styles/overlays.css").includes(".onboarding-done-cta"));
        });
    });
});

describe("onboardingSettings", () => {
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
                grid.some(
                    (rule) => /flex:\s*1/.test(rule.body) && /min-height:\s*0/.test(rule.body),
                ),
                "the provider grid must be allowed to shrink inside the step",
            );
        });

        it("pins the provider section inside the step", () => {
            const pinned = rulesMentioning(overlays, ".onboarding-step > .ui-settings-section");
            assert.ok(pinned.length > 0, "the provider section must be pinned inside the step");
            assert.ok(
                pinned.some(
                    (rule) => /flex:\s*1/.test(rule.body) && /min-height:\s*0/.test(rule.body),
                ),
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
            assert.match(
                providerSection,
                /className="provider-grid"/,
                "the providers render a grid",
            );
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
});
