import { strict as assert } from "node:assert";
import { describe, it } from "node:test";
import { renderAvatarSvg, validateAvatar } from "open-bot-avatar";
import {
    AVATAR_SHAPES,
    cssColorToHex,
    DEFAULT_AVATAR_COLOR,
    DEFAULT_AVATAR_SHAPE,
    parseBotAvatarIdentity,
    pickDefaultBotAvatar,
    serializeBotAvatarIdentity,
} from "../../../src/lib/botAvatar/index";

describe("botAvatar shapes", () => {
    it("all 8 taco shapes satisfy the open-bot-avatar v1 contract and render static SVG", () => {
        assert.equal(AVATAR_SHAPES.length, 8);
        for (const shape of AVATAR_SHAPES) {
            const result = validateAvatar(shape);
            assert.equal(
                result.ok,
                true,
                `shape "${shape.id}" failed validation: ${result.ok ? "" : result.errors.join("; ")}`,
            );
            const svg = renderAvatarSvg(shape, { color: "#8fb0e0", eyeColor: "#0f1115" });
            assert.ok(svg.includes("<svg"), `shape "${shape.id}" did not produce an SVG`);
        }
    });
});

describe("botAvatar identity", () => {
    it("round-trips valid morph:<shape>:<color> values", () => {
        const serialized = serializeBotAvatarIdentity({ shape: "hexagon", color: "amber" });
        assert.equal(serialized, "morph:hexagon:amber");
        assert.deepEqual(parseBotAvatarIdentity(serialized), {
            shape: "hexagon",
            color: "amber",
        });
    });

    it("falls back gracefully on unknown shape or color ids for forward compatibility", () => {
        assert.deepEqual(parseBotAvatarIdentity("morph:future-star:future-neon"), {
            shape: DEFAULT_AVATAR_SHAPE,
            color: DEFAULT_AVATAR_COLOR,
        });
    });

    it("returns undefined for legacy values, data URLs, empty, or malformed strings", () => {
        for (const v of [undefined, "", "crown", "🤖", "data:image/png;base64,AA", "morph:only"]) {
            assert.equal(parseBotAvatarIdentity(v), undefined);
        }
    });

    it("picks deterministic valid morph identities when seeded", () => {
        const a = pickDefaultBotAvatar("researcher");
        const b = pickDefaultBotAvatar("researcher");
        assert.equal(a, b);
        assert.notEqual(parseBotAvatarIdentity(a), undefined);
    });

    it("normalizes CSS color formats to #rrggbb hex for static SVG rendering", () => {
        assert.equal(cssColorToHex("#8FB0E0"), "#8fb0e0");
        assert.equal(cssColorToHex("#abc"), "#aabbcc");
        assert.equal(cssColorToHex("rgb(136, 192, 208)"), "#88c0d0");
        assert.equal(cssColorToHex("rgba(15, 17, 21, 1)"), "#0f1115");
        assert.equal(cssColorToHex("var(--avatar-palette-ink)"), undefined);
    });
});
