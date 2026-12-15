/**
 * entityDialogs — the seven entity secondary dialogs share one shell.
 *
 * `BotProfileModal`, `BotCreateDialog`, `BotGroupDialog`,
 * `WorkspaceAssociationsDialog`, `WorktreesDialog`, `WorkspaceRemovalDialog`
 * and `OnboardingModal` share one `ui/Modal` surface, radius and focus ring.
 * The contracts locked here are the ones that silently regress:
 *
 *  - every dialog renders through `ui/Modal`, so the surface, `--r-xl` radius,
 *    `--shadow-modal` and the blurred scrim cannot drift per feature;
 *  - no feature class re-skins that surface (width and padding rhythm are the
 *    only things a feature class may set);
 *  - dialog stylesheets stay on authoritative DESIGN.md tokens, so the
 *    transitional bridge aliases are not reintroduced one dialog at a time;
 *  - keyboard focus rings use `--focus-ring-strong`;
 *  - hand-rolled chrome (count pill, empty placeholder, CTA button, inline
 *    style) stays replaced by the shared primitives.
 *
 * Run:
 *   tsx --test tests/styles/entityDialogs.test.ts
 */

import { strict as assert } from "node:assert";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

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
        .filter((rule) => rule.selector.split(",").some((part) => part.trim() === `.${className}`))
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
            assert.ok(!css.includes(".bot-modal--wide"), `${stylesheet} still sizes bot modals`);
            assert.ok(!css.includes(".worktrees-dialog {"), `${stylesheet} still sizes the dialog`);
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
