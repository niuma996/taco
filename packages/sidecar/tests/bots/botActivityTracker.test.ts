import { strict as assert } from "node:assert";
import { describe, it } from "node:test";
import type { BotStatusParams } from "@taco-ai/protocol";
import { BotActivityTracker } from "../../src/bots/botActivityTracker.ts";
import { mapBotSessionEventToState } from "../../src/server/botNoticeFormatters.ts";

describe("BotActivityTracker", () => {
    it("aggregates concurrent slots by priority (error > speaking > thinking > idle) and deduplicates", () => {
        const events: BotStatusParams[] = [];
        const tracker = new BotActivityTracker({
            emit: (params) => events.push(params),
            errorResetMs: 0,
        });

        const dm = { botId: "bot-a", origin: "desktop-dm" as const, slotId: "s1" };
        const grp = { botId: "bot-a", origin: "bot-group" as const, slotId: "g1" };

        tracker.set(dm, "thinking");
        tracker.set(dm, "thinking"); // duplicate suppressed
        assert.equal(events.length, 1);
        assert.equal(events[0]?.state, "thinking");

        tracker.set(grp, "speaking");
        assert.equal(events.length, 2);
        assert.equal(events[1]?.state, "speaking");
        assert.deepEqual(tracker.snapshot(), { "bot-a": "speaking" });

        // Finishing the thinking slot while speaking continues keeps aggregate at speaking.
        tracker.set(dm, "idle");
        assert.equal(events.length, 2);

        // Error overrides speaking.
        tracker.set(dm, "error", "boom");
        assert.equal(events.length, 3);
        assert.equal(events[2]?.state, "error");
        assert.equal(events[2]?.error, "boom");

        // Clearing error falls back to speaking, then finishing speaking returns idle.
        tracker.set(dm, "idle");
        assert.equal(events.length, 4);
        assert.equal(events[3]?.state, "speaking");

        tracker.set(grp, "idle");
        assert.equal(events.length, 5);
        assert.equal(events[4]?.state, "idle");
        assert.deepEqual(tracker.snapshot(), {});

        tracker.stop();
    });

    it("auto-resets non-group error slots back to idle after errorResetMs", async () => {
        const events: BotStatusParams[] = [];
        const tracker = new BotActivityTracker({
            emit: (params) => events.push(params),
            errorResetMs: 25,
        });

        tracker.set({ botId: "bot-b", origin: "desktop-dm", slotId: "s1" }, "error", "timeout");
        assert.equal(events.length, 1);
        assert.equal(events[0]?.state, "error");

        await new Promise((r) => setTimeout(r, 60));
        assert.equal(events.length, 2);
        assert.equal(events[1]?.state, "idle");
        assert.deepEqual(tracker.snapshot(), {});

        tracker.stop();
    });

    it("clears all slots and emits idle when a bot is deleted", () => {
        const events: BotStatusParams[] = [];
        const tracker = new BotActivityTracker({
            emit: (params) => events.push(params),
            errorResetMs: 5_000,
        });

        tracker.set({ botId: "bot-c", origin: "desktop-dm", slotId: "s1" }, "thinking");
        tracker.set({ botId: "bot-c", origin: "scheduled-job", slotId: "sched-1" }, "error");
        tracker.clear("bot-c");

        assert.equal(events[events.length - 1]?.state, "idle");
        assert.deepEqual(tracker.snapshot(), {});

        tracker.stop();
    });
});

describe("mapBotSessionEventToState", () => {
    it("maps run_start, assistant text_delta, and run_end completed/aborted/failed accurately", () => {
        assert.deepEqual(mapBotSessionEventToState({ type: "run_start" }), { state: "thinking" });
        assert.deepEqual(
            mapBotSessionEventToState({
                type: "message_update",
                assistantMessageEvent: { type: "text_delta", delta: "hi" },
            }),
            { state: "speaking" },
        );
        assert.equal(
            mapBotSessionEventToState({
                type: "message_update",
                assistantMessageEvent: { type: "thinking_delta", delta: "..." },
            }),
            undefined,
        );
        assert.deepEqual(mapBotSessionEventToState({ type: "run_end", status: "completed" }), {
            state: "idle",
        });
        assert.deepEqual(mapBotSessionEventToState({ type: "run_end", status: "aborted" }), {
            state: "idle",
        });
        assert.deepEqual(
            mapBotSessionEventToState({
                type: "run_end",
                status: "failed",
                error: { code: "provider_error", message: "rate limited" },
            }),
            { state: "error", error: "rate limited" },
        );
    });
});
