import { strict as assert } from "node:assert";
import { describe, it } from "node:test";
import { AvatarAnimationScheduler } from "../../../src/lib/botAvatar/index";

describe("AvatarAnimationScheduler", () => {
    it("grants idle nothing and enforces max concurrency by priority (error > speaking > thinking)", () => {
        const scheduler = new AvatarAnimationScheduler(2);
        const granted: Record<string, boolean> = {};

        const idle = scheduler.acquire("idle", false, (g) => {
            granted.idle = g;
        });
        assert.equal(granted.idle, undefined);

        const t1 = scheduler.acquire("thinking", false, (g) => {
            granted.t1 = g;
        });
        const t2 = scheduler.acquire("thinking", false, (g) => {
            granted.t2 = g;
        });
        assert.equal(granted.t1, true);
        assert.equal(granted.t2, true);

        // Higher priority speaking preempts the later thinking slot.
        const s1 = scheduler.acquire("speaking", false, (g) => {
            granted.s1 = g;
        });
        assert.equal(granted.s1, true);
        assert.equal(granted.t1, true);
        assert.equal(granted.t2, false);

        // Error preempts t1; releasing error restores t1.
        const e1 = scheduler.acquire("error", false, (g) => {
            granted.e1 = g;
        });
        assert.equal(granted.e1, true);
        assert.equal(granted.s1, true);
        assert.equal(granted.t1, false);

        e1.release();
        assert.equal(granted.t1, true);

        idle.release();
        t1.release();
        t2.release();
        s1.release();
    });

    it("prioritizes forceAnimate previews above live states", () => {
        const scheduler = new AvatarAnimationScheduler(1);
        let errGranted = false;
        let previewGranted = false;

        const err = scheduler.acquire("error", false, (g) => {
            errGranted = g;
        });
        assert.equal(errGranted, true);

        const preview = scheduler.acquire("idle", true, (g) => {
            previewGranted = g;
        });
        assert.equal(previewGranted, true);
        assert.equal(errGranted, false);

        preview.release();
        assert.equal(errGranted, true);
        err.release();
    });

    it("grants a hover notice only when a live state is not using the slot", () => {
        const scheduler = new AvatarAnimationScheduler(1);
        let idleGranted = false;
        let thinkingGranted = false;

        const idle = scheduler.acquire("idle", false, (granted) => {
            idleGranted = granted;
        });
        idle.setNotice(true);
        assert.equal(idleGranted, true);

        const thinking = scheduler.acquire("thinking", false, (granted) => {
            thinkingGranted = granted;
        });
        assert.equal(thinkingGranted, true);
        assert.equal(idleGranted, false);

        thinking.release();
        assert.equal(idleGranted, true);
        idle.setNotice(false);
        assert.equal(idleGranted, false);
        idle.release();
    });
});
