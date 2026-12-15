import { strict as assert } from "node:assert";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { AVATAR_COLOR_IDS } from "../../src/lib/botAvatar/palette";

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
            assert.match(eye, /^#[0-9a-f]{6}$/i, `${themeName} --avatar-eye must resolve to hex`);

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
        assert.match(botsCss, /\.bots-sidebar__item:is\(:hover, :focus-within\):not\(\.is-live\)/);
        assert.match(
            botsCss,
            /\.bot-config-drawer__member-row:is\(:hover, :focus-within\):not\(\.is-live\)/,
        );
        assert.match(botsCss, /animation: bot-avatar-notice 280ms var\(--ease-out\)/);
        assert.match(botsCss, /:not\(\.bot-avatar--animated\)/);
        assert.match(botsCss, /:not\(:has\(\.bot-avatar--animated\)\)/);
        assert.match(botsCss, /@media \(prefers-reduced-motion: reduce\)[\s\S]*animation: none/);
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
});
