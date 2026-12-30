import { strict as assert } from "node:assert";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { AVATAR_COLOR_IDS } from "../../src/lib/botAvatar/palette";

describe("themeLines", () => {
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
            assert.match(card, /border-radius:\s*var\(--r-sm\)/);
            assert.match(card, /background:\s*var\(--bg-tonal-2\)/);
            // Sharing the bubble's fill would erase the card's boundary.
            assert.match(bubble, /background:\s*var\(--bg-tonal\)/);
        });

        it("keeps the code block header on the terminal surface with a borderless copy button", () => {
            const css = stylesheet("chatMarkdown.css");
            assert.match(ruleBody(css, ".md-code-header"), /background:\s*var\(--terminal-bg\)/);
            const copyBtn = ruleBody(css, ".md-copy-btn");
            assert.match(copyBtn, /border:\s*none/);
            assert.match(copyBtn, /var\(--duration-hover\)\s+var\(--ease-out\)/);
            assert.match(
                ruleBody(css, ".md-copy-btn:focus-visible"),
                /outline:\s*var\(--terminal-focus-outline\)/,
            );
            assert.match(
                ruleBody(css, '.md-copy-btn[data-state="copied"]'),
                /color:\s*var\(--terminal-ok\)/,
            );
            assert.match(
                ruleBody(css, '.md-copy-btn[data-state="failed"]'),
                /color:\s*var\(--terminal-danger\)/,
            );
            for (const [label, scope] of [
                ["dark", DARK],
                ["light", LIGHT],
            ] as const) {
                const bg = token(scope, "terminal-bg");
                for (const name of [
                    "terminal-ok",
                    "terminal-danger",
                    "terminal-focus-ring",
                ] as const) {
                    const fg = token(DARK, name);
                    assert.ok(
                        contrast(fg, bg) >= 4.5,
                        `${label} --${name} (${fg}) on --terminal-bg (${bg}) must clear 4.5:1`,
                    );
                }
            }
        });

        it("keeps the frameless hover bar focusable, eased, and decoupled from artifact classes", () => {
            const css = stylesheet("chatToolCard.css");
            const hoverBar = ruleBody(css, ".tool-hover-bar");
            assert.doesNotMatch(hoverBar, /visibility:\s*hidden/);
            assert.match(
                hoverBar,
                /transition:\s*opacity\s+var\(--duration-hover\)\s+var\(--ease-out\)/,
            );
            assert.match(css, /\[data-frameless-overlay\]/);
            assert.doesNotMatch(css, /\.artifact-inline-/);
            assert.doesNotMatch(css, /top:\s*100%/);
            assert.match(
                ruleBody(css, ".tool-frameless-stage:not(:has([data-frameless-overlay]))"),
                /flex-direction:\s*row/,
            );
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
                assert.doesNotMatch(
                    body,
                    /border-left:/,
                    `${selector} must not keep the edge line`,
                );
            }
        });

        it("puts the objects that sit on a panel on the tonal surface", () => {
            const cases: [string, string][] = [
                ["paneShared.css", ".pane-card"],
                ["checkpointsPane.css", ".checkpoint-detail"],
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
});

describe("avatarPalette", () => {
    const CSS = readFileSync(
        resolve(dirname(fileURLToPath(import.meta.url)), "../../src/styles/theme.css"),
        "utf8",
    );

    const DARK = CSS.slice(0, CSS.indexOf(':root[data-theme="light"]'));
    const LIGHT = CSS.slice(CSS.indexOf(':root[data-theme="light"]'));

    function token(scope: string, name: string): string {
        const raw = scope.match(new RegExp(`--${name}:\\s*([^;]+);`))?.[1]?.trim() ?? "";
        return raw.replace(/var\(--([a-z0-9-]+)\)/, (_match, referenced: string) =>
            token(scope, referenced),
        );
    }

    function luminance(hex: string): number {
        const value = hex.replace("#", "");
        const channels = [0, 2, 4].map((offset) => {
            const channel = Number.parseInt(value.slice(offset, offset + 2), 16) / 255;
            return channel <= 0.03928 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4;
        });
        return channels[0] * 0.2126 + channels[1] * 0.7152 + channels[2] * 0.0722;
    }

    function oklchHue(hex: string): number {
        const value = hex.replace("#", "");
        const linear = (channel: number) => {
            const unit = channel / 255;
            return unit <= 0.04045 ? unit / 12.92 : ((unit + 0.055) / 1.055) ** 2.4;
        };
        const r = linear(Number.parseInt(value.slice(0, 2), 16));
        const g = linear(Number.parseInt(value.slice(2, 4), 16));
        const b = linear(Number.parseInt(value.slice(4, 6), 16));
        const l = Math.cbrt(0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b);
        const m = Math.cbrt(0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b);
        const s = Math.cbrt(0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b);
        const a = 1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s;
        const b2 = 0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s;
        const hue = (Math.atan2(b2, a) * 180) / Math.PI;
        return hue < 0 ? hue + 360 : hue;
    }

    function hueDelta(a: string, b: string): number {
        const delta = Math.abs(oklchHue(a) - oklchHue(b));
        return Math.min(delta, 360 - delta);
    }

    function contrastRatio(hexA: string, hexB: string): number {
        const l1 = luminance(hexA);
        const l2 = luminance(hexB);
        const bright = Math.max(l1, l2);
        const dark = Math.min(l1, l2);
        return (bright + 0.05) / (dark + 0.05);
    }

    const SURFACES = [
        "bg-shell",
        "bg-modal-nav",
        "bg-canvas",
        "bg-surface",
        "bg-tonal",
        "bg-tonal-2",
    ] as const;

    describe("bot avatar palette tokens", () => {
        for (const [themeName, scope] of [
            ["dark", DARK],
            ["light", LIGHT],
        ] as const) {
            it(`declares all --avatar-* tokens with >= 3:1 contrast on all surfaces (${themeName})`, () => {
                const eye = token(scope, "avatar-eye");
                assert.match(
                    eye,
                    /^#[0-9a-f]{6}$/i,
                    `${themeName} --avatar-eye must resolve to hex`,
                );

                for (const colorId of AVATAR_COLOR_IDS) {
                    const body = token(scope, `avatar-palette-${colorId}`);
                    assert.match(
                        body,
                        /^#[0-9a-f]{6}$/i,
                        `${themeName} --avatar-palette-${colorId} must resolve to hex`,
                    );
                    for (const surface of SURFACES) {
                        const bg = token(scope, surface);
                        const ratio = contrastRatio(body, bg);
                        assert.ok(
                            ratio >= 3,
                            `${themeName} --avatar-palette-${colorId} (${body}) on --${surface} (${bg}) is ${ratio.toFixed(2)}:1 (< 3:1)`,
                        );
                    }
                    const eyeRatio = contrastRatio(body, eye);
                    assert.ok(
                        eyeRatio >= 3,
                        `${themeName} --avatar-palette-${colorId} (${body}) vs --avatar-eye (${eye}) is ${eyeRatio.toFixed(2)}:1 (< 3:1)`,
                    );
                }
            });
        }

        it("keeps light chromatic hues within a few degrees of the dark palette", () => {
            const chromatic = AVATAR_COLOR_IDS.filter((id) => id !== "slate" && id !== "snow");
            for (const colorId of chromatic) {
                const dark = token(DARK, `avatar-palette-${colorId}`);
                const light = token(LIGHT, `avatar-palette-${colorId}`);
                const delta = hueDelta(dark, light);
                assert.ok(
                    delta <= 12,
                    `light --avatar-palette-${colorId} hue is ${delta.toFixed(1)}° from dark`,
                );
            }
        });

        it("keeps snow lighter than slate so the two gray swatches stay distinct", () => {
            for (const [themeName, scope] of [
                ["dark", DARK],
                ["light", LIGHT],
            ] as const) {
                const snow = luminance(token(scope, "avatar-palette-snow"));
                const slate = luminance(token(scope, "avatar-palette-slate"));
                assert.ok(
                    snow > slate,
                    `${themeName} snow luminance ${snow.toFixed(3)} is not above slate ${slate.toFixed(3)}`,
                );
            }
        });

        it("does not reuse light semantic tokens for avatar fills", () => {
            const forbidden = ["warn", "ok", "text-secondary", "brand-navy"].map((name) =>
                token(LIGHT, name).toLowerCase(),
            );
            for (const colorId of AVATAR_COLOR_IDS) {
                const body = token(LIGHT, `avatar-palette-${colorId}`).toLowerCase();
                assert.ok(
                    !forbidden.includes(body),
                    `light --avatar-palette-${colorId} (${body}) copies a semantic token`,
                );
            }
        });
    });

    describe("idle bot avatar notice", () => {
        const botsCss = readFileSync(
            resolve(dirname(fileURLToPath(import.meta.url)), "../../src/styles/bots.css"),
            "utf8",
        );
        const sidebar = readFileSync(
            resolve(dirname(fileURLToPath(import.meta.url)), "../../src/views/BotsSidebar.tsx"),
            "utf8",
        );
        const drawer = readFileSync(
            resolve(
                dirname(fileURLToPath(import.meta.url)),
                "../../src/components/bots/BotConfigDrawer.tsx",
            ),
            "utf8",
        );

        it("plays a one-shot nod only on non-running hovered or focused rows", () => {
            assert.match(botsCss, /@keyframes bot-avatar-notice/);
            assert.match(
                botsCss,
                /\.bots-sidebar__item:is\(:hover, :focus-within\):not\(\.is-live\)/,
            );
            assert.match(
                botsCss,
                /\.bot-config-drawer__member-row:is\(:hover, :focus-within\):not\(\.is-live\)/,
            );
            assert.match(botsCss, /animation: bot-avatar-notice 280ms var\(--ease-out\)/);
            assert.match(botsCss, /:not\(\.bot-avatar--animated\)/);
            assert.match(botsCss, /:not\(:has\(\.bot-avatar--animated\)\)/);
            assert.match(
                botsCss,
                /@media \(prefers-reduced-motion: reduce\)[\s\S]*animation: none/,
            );
            assert.match(sidebar, /running \? " is-live" : ""/);
            assert.match(sidebar, /busyCount > 0 \? " is-live" : ""/);
            assert.match(drawer, /running \? " is-live" : ""/);
        });

        it("keeps the nod off procedural faces and plays a library expression instead", () => {
            const animated = readFileSync(
                resolve(
                    dirname(fileURLToPath(import.meta.url)),
                    "../../src/components/bots/BotAvatarAnimated.tsx",
                ),
                "utf8",
            );
            assert.match(animated, /useAvatarNotice/);
            assert.doesNotMatch(botsCss, /> :is\(\.bot-avatar, \.bot-group-avatar\)/);
        });

        it("renders BotGroupAvatar as a borderless rounded square with square 2-bot cells", () => {
            const groupRule = botsCss.match(/\.bot-group-avatar\s*\{([^}]*)\}/)?.[1] ?? "";
            assert.ok(groupRule.length > 0);
            assert.doesNotMatch(groupRule, /border:/);
            assert.match(groupRule, /border-radius:\s*var\(--r-xs\)/);
            const twoCellRule =
                botsCss.match(
                    /\.bot-group-avatar--two\s*>\s*\.bot-group-avatar__cell\s*\{([^}]*)\}/,
                )?.[1] ?? "";
            assert.match(twoCellRule, /height:\s*auto/);
        });
    });
});

describe("retiredPaneStyles", () => {
    const SRC = resolve(dirname(fileURLToPath(import.meta.url)), "../../src");

    const read = (path: string) => readFileSync(resolve(SRC, path), "utf8");

    const styleSheets = readdirSync(resolve(SRC, "styles"))
        .filter((name) => name.endsWith(".css"))
        .map((name) => read(`styles/${name}`));

    /** Classes the replaced components rendered and nothing renders now. */
    const RETIRED = [
        ".memory-dream-subtitle",
        ".memory-dream-toolbar",
        ".memory-dream-toolbar-actions",
        ".memory-dream-schedule",
        ".memory-dream-note",
        ".memory-dream-note-warning",
        ".skills-detail-action",
        ".agents-empty",
        ".skills-detail-placeholder",
        ".tools-detail-placeholder",
    ];

    /** Match the class as a whole token, so `.a` does not match `.a-b`. */
    function mentions(css: string, className: string): boolean {
        const escaped = className.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
        return new RegExp(`${escaped}(?![\\w-])`).test(css);
    }

    describe("retired pane styles", () => {
        it("keeps no rule for a class no component renders", () => {
            for (const retired of RETIRED) {
                for (const css of styleSheets) {
                    assert.ok(
                        !mentions(css, retired),
                        `a stylesheet still keys on ${retired}, which no component renders`,
                    );
                }
            }
        });

        it("keeps the live neighbours of the retired rules", () => {
            const memory = read("styles/memoryPane.css");
            for (const live of [
                ".memory-dream-settings",
                ".memory-dream-trigger",
                ".memory-dream-view",
                ".memory-dream-idle",
                ".memory-dream-counts",
                ".memory-dream-undo",
            ]) {
                assert.ok(mentions(memory, live), `expected ${live} to keep its rule`);
            }
            const skills = read("styles/skillsPane.css");
            assert.ok(
                mentions(skills, ".skills-detail-actions"),
                "the plural container SkillsPane renders must keep its rule",
            );
        });
    });
});

describe("scrollbars", () => {
    const read = (path: string) =>
        readFileSync(new URL(`../../src/styles/${path}`, import.meta.url), "utf8");

    it("centers workspace and channel conversation rows independently of scrollbar visibility", () => {
        const css = read("conversationSidebar.css");
        const scroller = /\.conversation-sidebar-scroll\s*\{([^}]+)\}/.exec(css)?.[1];
        const rows =
            /ul\.conversation-channel-list \.session-item,\s*\.conversation-group-body > \.session-list-panel \.session-item\s*\{([^}]+)\}/.exec(
                css,
            )?.[1];
        assert.match(scroller ?? "", /padding-inline:\s*var\(--space-1\);/);
        assert.match(rows ?? "", /margin-inline:\s*var\(--space-1\);/);
    });

    it("defines a narrow, neutral scrollbar whose native gutter is removed", () => {
        const theme = read("theme.css");
        const scrollbars = read("scrollbars.css");
        assert.match(theme, /--scrollbar-size:\s*var\(--space-1-5\);/);
        assert.match(theme, /--scrollbar-thumb-rest:[\s\S]*?var\(--text-muted\) 25%/);
        assert.match(theme, /--scrollbar-thumb-hover:[\s\S]*?var\(--text-muted\) 48%/);
        assert.match(theme, /--scrollbar-thumb-active:[\s\S]*?var\(--text-muted\) 68%/);
        assert.match(
            scrollbars,
            /\[data-overlayscrollbars\],\s*\[data-overlayscrollbars-viewport\]\s*\{[^}]*scrollbar-width:\s*none !important;/,
        );
        assert.match(
            scrollbars,
            /\[data-overlayscrollbars\]::-webkit-scrollbar[\s\S]*?display:\s*none !important;/,
        );
        assert.match(scrollbars, /--os-handle-bg:\s*var\(--scrollbar-thumb-rest\);/);
        assert.match(scrollbars, /z-index:\s*2;/);
    });

    it("reveals scrollbars only while their scroll container is hovered", () => {
        const scrollbars = read("scrollbars.css");
        assert.match(
            scrollbars,
            /:where\(\*:not\(:hover\)\)\s*\{\s*scrollbar-color:\s*transparent\s+transparent;/,
        );
        assert.match(
            scrollbars,
            /:where\(\*:hover\)\s*\{\s*scrollbar-color:\s*var\(--scrollbar-thumb-rest\)\s+transparent;/,
        );
        assert.match(
            scrollbars,
            /:not\(:hover\)::-webkit-scrollbar-thumb\s*\{\s*background:\s*transparent;/,
        );
        assert.match(scrollbars, /\.os-scrollbar\.os-theme-taco\s*\{[\s\S]*?opacity:\s*0;/);
        assert.match(scrollbars, /--os-handle-bg:\s*var\(--scrollbar-thumb-rest\);/);
        assert.match(
            scrollbars,
            /\[data-overlayscrollbars\]:hover\s*>\s*\.os-scrollbar\.os-theme-taco\.os-scrollbar-visible[\s\S]*?opacity:\s*1;/,
        );
        assert.match(
            scrollbars,
            /\.os-scrollbar-handle-interactive\s+\.os-scrollbar-handle\s*\{\s*pointer-events:\s*auto;/,
        );
    });
});

describe("shellRhythm", () => {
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
            assert.match(
                layout,
                /padding:\s*0 var\(--space-3\) var\(--space-3\) var\(--space-2-5\);/,
            );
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
            assert.match(
                topbar,
                /padding:\s*0 var\(--topbar-pad-right\) 0 var\(--topbar-pad-left\);/,
            );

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
});
