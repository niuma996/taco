import { strict as assert } from "node:assert";
import { describe, it } from "node:test";
import type { ChannelConfigStore, Logger } from "@taco-ai/builtin-channels/contract";
import { RecentWeChatMessages } from "../../../builtin-channels/src/wechat/recentMessages.ts";

function makeStore() {
    let snapshot: unknown;
    let writes = 0;
    const store: ChannelConfigStore = {
        get: () => undefined,
        set: async () => {},
        clear: async () => {},
        aux: () => ({
            read: () => snapshot,
            write: async (next) => {
                writes++;
                snapshot = next;
            },
            clear: async () => {
                snapshot = undefined;
            },
        }),
    };
    const log: Logger = {
        debug: () => {},
        info: () => {},
        warn: () => {},
        error: () => {},
        child: () => log,
    };
    return { store, log, getWrites: () => writes, getSnapshot: () => snapshot };
}

describe("RecentWeChatMessages", () => {
    it("indexes IDs for lookup, supports timestamp fallback, and respects retention expiry", async () => {
        let now = 1_000_000;
        const { store, log } = makeStore();
        const recent = new RecentWeChatMessages(store, log, () => now, 0);

        await recent.remember("b1", "c1", {
            messageId: "m-1",
            createTimeMs: now,
            text: "first text",
        });
        assert.deepEqual(recent.lookup("b1", "c1", ["m-1"]), {
            text: "first text",
            source: "id",
            candidates: 1,
        });
        assert.deepEqual(recent.lookup("b1", "c1", [], now + 5_000), {
            text: "first text",
            source: "timestamp",
            candidates: 1,
        });
        assert.deepEqual(recent.lookup("b1", "other", ["m-1"]), { candidates: 0 });

        // Duplicate messageId references must collapse to a single match.
        assert.deepEqual(recent.lookup("b1", "c1", ["m-1", "m-1"]), {
            text: "first text",
            source: "id",
            candidates: 1,
        });

        now += 91 * 24 * 60 * 60 * 1000;
        assert.deepEqual(recent.lookup("b1", "c1", ["m-1"]), { candidates: 0 });
    });

    it("coalesces burst writes via trailing debounce and flushes immediately on drain()", async () => {
        let now = 1_000_000;
        const { store, log, getWrites } = makeStore();
        const recent = new RecentWeChatMessages(store, log, () => now, 5_000);

        await recent.remember("b1", "c1", { messageId: "m-1", createTimeMs: now, text: "one" });
        assert.equal(getWrites(), 1, "leading-edge write starts immediately in quiet period");

        now += 100;
        await recent.remember("b1", "c1", { messageId: "m-2", createTimeMs: now, text: "two" });
        now += 100;
        await recent.remember("b1", "c1", { messageId: "m-3", createTimeMs: now, text: "three" });
        assert.equal(getWrites(), 1, "burst writes within debounce window are coalesced");
        assert.equal(recent.lookup("b1", "c1", ["m-3"]).text, "three");

        await recent.drain();
        assert.equal(getWrites(), 2, "drain flushes the latest coalesced snapshot immediately");
    });

    it("prunes expired entries from other chats in secondary indices on remember()", async () => {
        let now = 1_000_000;
        const { store, log } = makeStore();
        const recent = new RecentWeChatMessages(store, log, () => now, 0);

        await recent.remember("b1", "chat-a", {
            messageId: "old-a",
            createTimeMs: now,
            text: "stale",
        });
        now += 91 * 24 * 60 * 60 * 1000;
        await recent.remember("b1", "chat-b", {
            messageId: "fresh-b",
            createTimeMs: now,
            text: "fresh",
        });

        const internals = recent as unknown as {
            byChat: Map<string, unknown[]>;
            byId: Map<string, unknown[]>;
        };
        assert.equal(internals.byChat.has("b1\0chat-a"), false);
        assert.equal(internals.byId.has("b1\0chat-a\0old-a"), false);
        assert.deepEqual(recent.lookup("b1", "chat-b", ["fresh-b"]), {
            text: "fresh",
            source: "id",
            candidates: 1,
        });
    });

    it("preserves fail-closed ambiguity for duplicate messageIds in legacy snapshots", () => {
        const now = 1_000_000;
        const store: ChannelConfigStore = {
            get: () => undefined,
            set: async () => {},
            clear: async () => {},
            aux: () => ({
                read: () => ({
                    version: 1,
                    entries: [
                        {
                            bindingId: "b1",
                            chatId: "c1",
                            messageId: "dup-1",
                            createTimeMs: now,
                            observedAt: now,
                            text: "first copy",
                        },
                        {
                            bindingId: "b1",
                            chatId: "c1",
                            messageId: "dup-1",
                            createTimeMs: now + 1,
                            observedAt: now + 1,
                            text: "second copy",
                        },
                    ],
                }),
                write: async () => {},
                clear: async () => {},
            }),
        };
        const log: Logger = {
            debug: () => {},
            info: () => {},
            warn: () => {},
            error: () => {},
            child: () => log,
        };
        const recent = new RecentWeChatMessages(store, log, () => now + 10, 0);
        assert.deepEqual(recent.lookup("b1", "c1", ["dup-1"]), { candidates: 2 });
    });
});
