import { equal } from "node:assert/strict";
import { describe, it } from "node:test";
import { stableJson } from "../../src/lib/stableJson.ts";

describe("stableJson", () => {
    it("serializes objects identically regardless of key insertion order", () => {
        const a = { z: 1, a: { d: true, b: "x" } };
        const b = { a: { b: "x", d: true }, z: 1 };
        equal(stableJson(a), stableJson(b));
        equal(stableJson(a), '{"a":{"b":"x","d":true},"z":1}');
    });

    it("omits object properties whose values are undefined", () => {
        const withUndefined = { id: "s1", cwd: undefined, nested: { a: 1, b: undefined } };
        const withoutUndefined = { id: "s1", nested: { a: 1 } };
        equal(stableJson(withUndefined), stableJson(withoutUndefined));
        equal(stableJson(withUndefined), '{"id":"s1","nested":{"a":1}}');
    });

    it("preserves array element order", () => {
        equal(stableJson([{ b: 2, a: 1 }, "x"]), '[{"a":1,"b":2},"x"]');
    });
});
