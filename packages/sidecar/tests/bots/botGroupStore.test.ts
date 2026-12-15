import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { BotGroupNotFoundError, BotGroupStore } from "../../src/bots/botGroupStore.ts";

describe("BotGroupStore", () => {
    let home: string;
    let store: BotGroupStore;

    beforeEach(() => {
        home = mkdtempSync(join(tmpdir(), "taco-groupstore-"));
        store = new BotGroupStore({ home });
    });

    afterEach(() => {
        rmSync(home, { recursive: true, force: true });
    });

    it("creates, updates, lists, and deletes groups with deduped members and default relayLimit", async () => {
        const group = await store.create({
            name: "Core Squad",
            memberBotIds: ["eng", "rev", "eng"],
        });
        assert.deepEqual(group.memberBotIds, ["eng", "rev"]);
        assert.equal(group.relayLimit, 4);
        assert.equal(store.listForBot("eng").length, 1);

        const updated = await store.update({ groupId: group.id, relayLimit: 6 });
        assert.equal(updated.relayLimit, 6);

        await store.delete(group.id);
        assert.throws(() => store.get(group.id), BotGroupNotFoundError);
    });

    it("appends JSONL messages, paginates history, and tracks per-member session & cursor", async () => {
        const group = await store.create({ name: "War Room", memberBotIds: ["eng", "rev"] });
        const m1 = await store.appendMessage({
            groupId: group.id,
            sender: { kind: "user", id: "user", name: "User" },
            content: "first",
            mentions: { all: false, botIds: [] },
            relayDepth: 0,
        });
        const m2 = await store.appendMessage({
            groupId: group.id,
            sender: { kind: "bot", id: "eng", name: "Eng", handle: "eng" },
            content: "second",
            mentions: { all: false, botIds: ["rev"] },
            relayDepth: 1,
        });
        const m3 = await store.appendMessage({
            groupId: group.id,
            sender: { kind: "bot", id: "rev", name: "Rev", handle: "rev" },
            content: "third",
            mentions: { all: false, botIds: [] },
            relayDepth: 2,
        });

        const page1 = store.readHistory(group.id, { limit: 2 });
        assert.deepEqual(
            page1.messages.map((m) => m.msgId),
            [m2.msgId, m3.msgId],
        );
        assert.equal(page1.hasMore, true);

        const page2 = store.readHistory(group.id, { beforeMsgId: m2.msgId, limit: 2 });
        assert.deepEqual(
            page2.messages.map((m) => m.msgId),
            [m1.msgId],
        );
        assert.equal(page2.hasMore, false);

        const state = await store.ensureMemberState(group.id, "eng");
        assert.ok(state.sessionId);
        assert.equal(store.sliceMessagesAfter(group.id, state.lastDeliveredMsgId).length, 3);
        await store.advanceMemberCursor(group.id, "eng", m2.msgId);
        const after = store.sliceMessagesAfter(group.id, m2.msgId);
        assert.deepEqual(
            after.map((m) => m.msgId),
            [m3.msgId],
        );
    });
});
