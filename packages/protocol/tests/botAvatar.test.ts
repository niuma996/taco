import { strict as assert } from "node:assert";
import { describe, it } from "node:test";
import { isValidBotAvatar, parseBotAvatar } from "../src/index.js";

describe("parseBotAvatar", () => {
    it("parses valid morph:<shape>:<color> specs", () => {
        assert.deepEqual(parseBotAvatar("morph:orb:ink"), { shape: "orb", color: "ink" });
        assert.deepEqual(parseBotAvatar("morph:rounded-hex:aurora"), {
            shape: "rounded-hex",
            color: "aurora",
        });
    });

    it("rejects malformed morph specs, legacy strings, and data URLs", () => {
        for (const bad of [
            "",
            "crown",
            "🤖",
            "morph:",
            "morph:orb",
            "morph:orb:ink:extra",
            "morph:Orb:ink",
            "morph:1orb:ink",
            "morph:orb:ink!",
            "data:image/png;base64,AAAA",
        ]) {
            assert.equal(parseBotAvatar(bad), undefined, `expected undefined for ${bad}`);
        }
    });
});

describe("isValidBotAvatar", () => {
    it("accepts empty string, morph specs, and raster data URLs", () => {
        for (const good of [
            "",
            "morph:orb:ink",
            "morph:hexagon:amber",
            "data:image/png;base64,iVBORw0KGgo=",
            "data:image/webp;base64,UklGRh4=",
            "data:image/jpeg;base64,/9j/4AAQ",
            "data:image/gif;base64,R0lGODlh",
        ]) {
            assert.equal(isValidBotAvatar(good), true, `expected valid for ${good}`);
        }
    });

    it("rejects short strings, SVG data URLs, malformed morph strings, and overly long non-image strings", () => {
        for (const bad of [
            "crown",
            "sparkles",
            "🤖",
            "data:image/svg+xml;base64,PHN2Zz4=",
            "data:text/plain;base64,SGVsbG8=",
            "morph:invalid",
            "morph:orb:ink:extra",
            "a-very-long-arbitrary-string",
            `data:image/png;base64,${"A".repeat(270_000)}`,
        ]) {
            assert.equal(isValidBotAvatar(bad), false, `expected invalid for ${bad.slice(0, 40)}`);
        }
    });
});
