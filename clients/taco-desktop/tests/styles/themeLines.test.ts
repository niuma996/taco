/**
 * themeLines tests — the separator-line, surface and token-purity contract.
 *
 * The visual language is DESIGN.md's: one separator token (`--border-soft`), one
 * surface ladder (shell → canvas/surface → tonal → tonal-2), one accent family,
 * and a focus ring that clears WCAG 1.4.11. The transitional bridge aliases that
 * used to paper over the old dark "shadow line" direction are gone, so these
 * tests now hold the final contract instead of the migration:
 *
 *  - `--border-soft` is the only line, with the DESIGN.md value in both themes;
 *  - no retired alias is declared or referenced anywhere in `src/styles`;
 *  - `--focus-ring-strong` clears 3:1 on every surface it rings;
 *  - the chat surfaces (bubbles, composer, drawers, tool cards) sit on the
 *    DESIGN.md steps with the DESIGN.md radii.
 *
 * Run:
 *   tsx --test tests/styles/themeLines.test.ts
 */

import { strict as assert } from "node:assert";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

const STYLES = resolve(dirname(fileURLToPath(import.meta.url)), "../../src/styles");
const CSS = readFileSync(resolve(STYLES, "theme.css"), "utf8");

const DARK = CSS.slice(0, CSS.indexOf(':root[data-theme="light"]'));
const LIGHT = CSS.slice(CSS.indexOf(':root[data-theme="light"]'));

const stylesheet = (file: string): string => readFileSync(resolve(STYLES, file), "utf8");
const allStylesheets = readdirSync(STYLES)
    .filter((name) => name.endsWith(".css"))
    .map((name) => ({ name, css: stylesheet(name) }));

/** Relative luminance of a #rrggbb colour. */
function luminance(hex: string): number {
    const value = hex.replace("#", "");
    const channels = [0, 2, 4].map((offset) => {
        const channel = Number.parseInt(value.slice(offset, offset + 2), 16) / 255;
        return channel <= 0.03928 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4;
    });
    return channels[0] * 0.2126 + channels[1] * 0.7152 + channels[2] * 0.0722;
}

function contrast(a: string, b: string): number {
    const l1 = luminance(a);
    const l2 = luminance(b);
    return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
}

function token(scope: string, name: string): string {
    const raw = scope.match(new RegExp(`--${name}:\\s*([^;]+);`))?.[1]?.trim() ?? "";
    // Follow the var() chain to the value it stands for.
    return raw.replace(/var\(--([a-z0-9-]+)\)/, (_match, referenced: string) =>
        token(scope, referenced),
    );
}

/** Body of a rule whose selector starts its own line. */
function ruleBody(css: string, selector: string): string {
    const name = selector.endsWith(" {") ? selector.slice(0, -2) : selector;
    const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const match = new RegExp(`(?:^|\\n)${escaped}\\s*\\{`).exec(css);
    if (!match) return "";
    const open = css.indexOf("{", match.index);
    return css.slice(open + 1, css.indexOf("}", open));
}

/** Tokens the bridge layer used to declare; none of them may come back. */
const RETIRED_TOKENS = [
    "bg",
    "shell-bg",
    "pane-list-bg",
    "chat-panel-bg",
    "bg-card",
    "bg-secondary",
    "bg-float",
    "bg-elevated",
    "bg-subtle",
    "pane-bg",
    "input-bg",
    "composer-input-bg",
    "composer-chip-bg",
    "fg",
    "fg-dim",
    "fg-faint",
    "fg-primary",
    "fg-muted",
    "muted",
    "user",
    "assistant",
    "system-role",
    "tool",
    "tool-bg",
    "border",
    "border-subtle",
    "border-raised",
    "border-strong",
    "divider-panel",
    "divider-chat-panel",
    "divider-section",
    "divider-inline",
    "code-block-border",
    "error",
    "error-bg",
    "warning",
    "success",
    "success-bg",
    "info",
    "info-deferred",
    "accent-bg-hover",
    "accent-bg-active",
    "accent-border",
    "accent-fg",
    "accent-contrast-fg",
    "brand-orange",
    "brand-orange-hover",
    "brand-orange-fg",
    "hover",
    "hover-overlay",
    "surface-tint",
    "overlay-scrim",
    "card-shadow",
    "cache-hit",
    "pane-width",
    "user-msg-bg",
    "assistant-msg-bg",
    "mono",
    "motion-duration-fast",
    "motion-duration-base",
    "motion-duration-slow",
    "motion-ease-out",
    "motion-ease-standard",
    "radius-xs",
    "radius-sm",
    "radius-md",
    "radius-lg",
    "radius-pill",
    "radius-circle",
    "radius-line",
];

describe("theme separator lines", () => {
    it("locks the DESIGN.md --border-soft line in both themes", () => {
        assert.equal(token(DARK, "border-soft"), "rgba(255, 255, 255, 0.1)");
        assert.equal(token(LIGHT, "border-soft"), "#e2dfda");
    });

    it("declares no retired alias and no @deprecated block", () => {
        assert.ok(!CSS.includes("@deprecated"), "theme.css must not carry a bridge block");
        for (const name of RETIRED_TOKENS) {
            assert.ok(
                !new RegExp(`--${name}\\s*:`).test(CSS),
                `--${name} is retired and must not be declared again`,
            );
        }
    });

    it("references no retired alias from any stylesheet", () => {
        for (const { name, css } of allStylesheets) {
            for (const token of RETIRED_TOKENS) {
                assert.ok(
                    !new RegExp(`var\\(\\s*--${token}(?![\\w-])`).test(css),
                    `${name} still references the retired --${token}`,
                );
            }
        }
    });

    it("keeps the focus ring at WCAG 1.4.11 contrast on every surface it rings", () => {
        for (const [label, scope] of [
            ["light", LIGHT],
            ["dark", DARK],
        ] as const) {
            const ring = token(scope, "focus-ring-strong");
            for (const surface of [
                "bg-shell",
                "bg-modal-nav",
                "bg-canvas",
                "bg-surface",
                "bg-tonal",
                "bg-tonal-2",
            ] as const) {
                const bg = token(scope, surface);
                assert.ok(
                    contrast(ring, bg) >= 3,
                    `${label} --focus-ring-strong (${ring}) on --${surface} (${bg}) must clear 3:1`,
                );
            }
        }
    });

    it("keeps DESIGN.md surface luminance ladders ordered in both themes", () => {
        // Light: canvas/surface brightest -> shell -> tonal -> tonal-2
        assert.ok(luminance(token(LIGHT, "bg-canvas")) > luminance(token(LIGHT, "bg-shell")));
        assert.ok(luminance(token(LIGHT, "bg-shell")) > luminance(token(LIGHT, "bg-tonal")));
        assert.ok(luminance(token(LIGHT, "bg-tonal")) > luminance(token(LIGHT, "bg-tonal-2")));

        // Dark: shell darkest -> modal-nav -> canvas/surface -> tonal -> tonal-2
        assert.ok(luminance(token(DARK, "bg-shell")) < luminance(token(DARK, "bg-modal-nav")));
        assert.ok(luminance(token(DARK, "bg-modal-nav")) < luminance(token(DARK, "bg-canvas")));
        assert.ok(luminance(token(DARK, "bg-canvas")) < luminance(token(DARK, "bg-tonal")));
        assert.ok(luminance(token(DARK, "bg-tonal")) < luminance(token(DARK, "bg-tonal-2")));
    });

    it("enforces WCAG AA contrast for semantic text and dark solid accent controls", () => {
        for (const [label, scope] of [
            ["light", LIGHT],
            ["dark", DARK],
        ] as const) {
            const canvas = token(scope, "bg-canvas");
            for (const name of ["ok", "warn", "danger", "accent-text"] as const) {
                const fg = token(scope, name);
                assert.ok(
                    contrast(fg, canvas) >= 4.5,
                    `${label} --${name} (${fg}) on --bg-canvas (${canvas}) must clear 4.5:1`,
                );
            }
        }
        assert.ok(
            contrast(token(DARK, "on-accent-control"), token(DARK, "accent-control")) >= 4.5,
            "dark --on-accent-control on --accent-control must clear 4.5:1",
        );
    });

    it("locks the DESIGN.md terracotta brand orange and three-state accent family in both themes", () => {
        assert.equal(token(DARK, "accent-control"), "#c27856");
        assert.equal(token(LIGHT, "accent-control"), "#c27856");
        assert.equal(token(DARK, "accent-control-hover"), "#c87f5b");
        assert.equal(token(LIGHT, "accent-control-hover"), "#a75f3d");
        assert.equal(token(DARK, "accent"), "#db8f6c");
        assert.equal(token(LIGHT, "accent"), "#c27856");
        assert.equal(token(DARK, "brand-blue"), "#81a9d2");
        assert.equal(token(LIGHT, "brand-blue"), "#4975a1");
        assert.equal(token(DARK, "brand-navy"), "#6e93c4");
        assert.equal(token(LIGHT, "brand-navy"), "#365c8c");
    });

    it("keeps the brand orange in the low-chroma terracotta hue family", () => {
        const hsl = (hex: string): { h: number; s: number; l: number } => {
            const value = hex.replace("#", "");
            const [r, g, b] = [0, 2, 4].map(
                (offset) => Number.parseInt(value.slice(offset, offset + 2), 16) / 255,
            );
            const max = Math.max(r, g, b);
            const min = Math.min(r, g, b);
            const delta = max - min;
            const hue =
                delta === 0
                    ? 0
                    : max === r
                      ? 60 * (((g - b) / delta) % 6)
                      : max === g
                        ? 60 * ((b - r) / delta + 2)
                        : 60 * ((r - g) / delta + 4);
            return {
                h: hue < 0 ? hue + 360 : hue,
                s: max === 0 ? 0 : delta / max,
                l: (max + min) / 2,
            };
        };
        for (const scope of [DARK, LIGHT]) {
            const orange = token(scope, "accent-control");
            const { h, s, l } = hsl(orange);
            assert.ok(h >= 15 && h <= 35, `${orange} should stay in the orange hue family`);
            assert.ok(s <= 0.6, `${orange} should stay low-chroma terracotta`);
            assert.ok(l >= 0.5 && l <= 0.65, `${orange} should stay in mid-lightness range`);
        }
    });

    it("keeps the light theme's shadows subtle and free of a white ring", () => {
        for (const name of ["shadow-pill", "shadow-canvas", "shadow-popover", "shadow-modal"]) {
            const shadow = token(LIGHT, name);
            assert.ok(
                !/rgba\(\s*255\s*,\s*255\s*,\s*255/.test(shadow),
                `light --${name} must not ring a surface in white: ${shadow}`,
            );
        }
    });
});

describe("chat surfaces on the DESIGN.md steps", () => {
    it("puts the message bubbles on the tonal steps with the bubble radius", () => {
        const css = stylesheet("chatMessages.css");
        assert.match(ruleBody(css, ".message"), /border-radius:\s*var\(--r-bubble\)/);
        assert.match(ruleBody(css, ".message"), /border:\s*none/);
        assert.match(ruleBody(css, ".message.assistant"), /background:\s*var\(--bg-tonal\)/);
        assert.match(ruleBody(css, ".message.user"), /background:\s*var\(--bg-tonal-2\)/);
    });

    it("keeps the composer on the tonal step with one container-only focus ring", () => {
        const css = stylesheet("chatInput.css");
        const card = ruleBody(css, ".input-card");
        assert.match(card, /background:\s*var\(--bg-tonal\)/);
        assert.match(card, /border-radius:\s*var\(--r-lg\)/);
        assert.match(card, /border:\s*1px solid transparent/);
        assert.match(
            ruleBody(css, ".input-card::after"),
            /box-shadow:\s*inset 0 0 0 1\.5px var\(--border-focus\)/,
        );
        assert.match(ruleBody(css, ".input-card:focus-within::after"), /opacity:\s*1/);
        assert.match(ruleBody(css, "footer.input textarea:focus"), /outline:\s*none/);
        assert.ok(!css.includes("backdrop-filter"), "the composer must stay opaque");
    });

    it("fills the send face with the accent control and its on-accent ink", () => {
        const css = stylesheet("chatInput.css");
        const send = ruleBody(css, ".input-controls .prompt-button.send-toggle.send");
        assert.match(send, /background:\s*var\(--accent-control\)/);
        assert.match(send, /color:\s*var\(--on-accent-control\)/);
    });

    it("keeps the tool cards flat, one tone above the assistant bubble", () => {
        const card = ruleBody(stylesheet("chatToolCard.css"), ".tool-card");
        const bubble = ruleBody(stylesheet("chatMessages.css"), ".message.assistant");
        assert.match(card, /border:\s*none/);
        assert.match(card, /border-radius:\s*var\(--r-md\)/);
        assert.match(card, /background:\s*var\(--bg-tonal-2\)/);
        // Sharing the bubble's fill would erase the card's boundary.
        assert.match(bubble, /background:\s*var\(--bg-tonal\)/);
    });

    it("floats the right-side drawers as DESIGN.md logic-drawers", () => {
        const cases: [string, string][] = [
            ["layout.css", ".task-panel"],
            ["overlays.css", ".files-drawer"],
            ["subagentPanel.css", ".subagent-panel"],
            ["bots.css", ".bot-config-drawer"],
        ];
        for (const [file, selector] of cases) {
            const body = ruleBody(stylesheet(file), selector);
            assert.match(body, /border-radius:\s*var\(--r-xl\)/, `${selector} radius`);
            assert.match(
                body,
                /margin:\s*(?:10px 10px 10px 0|var\(--space-2-5\) var\(--space-2-5\) var\(--space-2-5\) 0)/,
                `${selector} inset`,
            );
            assert.match(body, /background:\s*var\(--bg-panel\)/, `${selector} surface`);
            assert.doesNotMatch(body, /border-left:/, `${selector} must not keep the edge line`);
        }
    });

    it("puts the objects that sit on a panel on the tonal surface", () => {
        const cases: [string, string][] = [
            ["paneShared.css", ".pane-card"],
            ["checkpointsPane.css", ".checkpoint-item"],
            ["workPane.css", ".work-item"],
            ["ui.css", ".ui-select-trigger {"],
        ];
        for (const [file, selector] of cases) {
            assert.match(
                ruleBody(stylesheet(file), selector),
                /background:\s*var\(--bg-tonal\)/,
                `${selector} should sit on the tonal surface`,
            );
        }
    });

    it("keeps the chat pane height-constrained across session switches", () => {
        assert.match(ruleBody(stylesheet("layout.css"), ".main-col"), /min-height:\s*0/);
        const chat = stylesheet("chatChrome.css");
        assert.match(ruleBody(chat, ".chat-scroll-host"), /min-height:\s*0/);
        const viewport = ruleBody(chat, ".chat-scroll-host > .chat-scroll-viewport");
        assert.match(viewport, /min-height:\s*0/);
        assert.match(viewport, /padding:[^;]+var\(--chat-reading-gutter, 10%\) 0 !important/);
    });

    it("gives the section headings room above them", () => {
        const css = stylesheet("channelsPane.css");
        const at = css.indexOf(".channels-sections {");
        const open = css.indexOf("{", at);
        const rule = css.slice(open + 1, css.indexOf("}", open));
        assert.match(rule, /margin-top:\s*var\(--space-2\)/);
    });

    it("sinks the segmented-control track and raises its active segment", () => {
        const panel = token(DARK, "bg-canvas");
        const track = token(DARK, "segment-track");
        const active = token(DARK, "segment-active-bg");
        assert.ok(
            luminance(track) < luminance(panel),
            `--segment-track (${track}) should be below the panel (${panel})`,
        );
        assert.ok(
            luminance(active) > luminance(track),
            `--segment-active-bg (${active}) should be above the track (${track})`,
        );
    });
});
