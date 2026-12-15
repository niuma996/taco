import { strict as assert } from "node:assert";
import { describe, it } from "node:test";
import { NOTICE_LOOKS, pickNoticeLook } from "../../../src/lib/botAvatar/noticeLooks";

describe("procedural avatar notice looks", () => {
    it("picks one of the built-in expressions from the given random source", () => {
        assert.deepEqual(
            NOTICE_LOOKS.map((look) => look.id),
            ["hop", "glance", "wink", "bob"],
        );
        assert.equal(pickNoticeLook(() => 0).id, "hop");
        assert.equal(pickNoticeLook(() => 0.99).id, "bob");
    });
});
