import assert from "node:assert/strict";
import { test } from "node:test";
import { asSessionId, type UserMessageSegment } from "@taco-ai/protocol";
import { applyEventToMessages } from "../../../src/lib/chat/applyEventToMessages";
import { historyToUiMessages, type UiMessage } from "../../../src/lib/chat/chatUtils";
import { snapshotToUiMessages } from "../../../src/lib/chat/sessionSnapshot";

const opts = { now: 123, suppressedThinking: false };
const file = {
    name: "note.txt",
    path: "/files/note.txt",
    size: 6,
    mimeType: "text/plain",
    kind: "file",
} as const;
const quoted = { ...file, name: "quote.txt", path: "/files/quote.txt", inlined: false };
const mixed: UserMessageSegment[] = [
    { type: "text", text: "before" },
    { type: "quote", kind: "file", name: "original.txt", attachment: quoted },
    { type: "text", text: "after" },
];
const quoteOnly: UserMessageSegment[] = [{ type: "quote", kind: "voice" }];

for (const [label, content, userSegments, attachments] of [
    ["mixed", "before\nafter", mixed, [file]],
    ["quote-only", "", quoteOnly, []],
] as const) {
    test(`live, history and snapshot preserve a ${label} message`, () => {
        const payload = {
            role: "user",
            timestamp: 123,
            content,
            userSegments,
            attachments: [...attachments],
        };
        const entry = {
            id: "entry",
            type: "message",
            payload,
            parentId: null,
            timestamp: "2026-01-01",
        };
        const sessionId = asSessionId("s");
        for (const rows of [
            applyEventToMessages([], { type: "message_end", message: payload }, opts).messages,
            historyToUiMessages([entry]),
            snapshotToUiMessages({
                sessionId,
                sessionKind: "main",
                snapshotSeq: 1,
                history: { sessionId, leafEntryId: null, entries: [entry] },
            }),
        ]) {
            assert.equal(rows.length, 1);
            const row = rows[0];
            assert.ok(row?.kind === "user");
            assert.equal(row.text, content);
            assert.deepEqual(row.attachments ?? [], attachments);
            assert.deepEqual(row.userSegments, userSegments);
        }
    });
}

test("an inbound quote cannot replace unrelated same-text optimistic input", () => {
    const local: UiMessage = {
        id: "optimistic-user-1",
        kind: "user",
        text: "before\nafter",
        ts: 122,
    };
    const message = { role: "user", content: local.text, timestamp: 123, userSegments: mixed };
    const rows = applyEventToMessages([local], { type: "message_end", message }, opts).messages;
    assert.equal(rows.length, 2);
    assert.equal(rows[0], local);
});

test("replaces an optimistic desktop message in place when its quotes match the server echo", () => {
    const quoteSegments: UserMessageSegment[] = [
        { type: "quote", kind: "text", role: "assistant", messageId: "a1", text: "original" },
        { type: "text", text: "explain" },
    ];
    const local: UiMessage = {
        id: "optimistic-user-2",
        kind: "user",
        text: "explain",
        ts: 122,
        userSegments: quoteSegments,
    };
    const message = {
        role: "user",
        content: "explain",
        timestamp: 123,
        userSegments: quoteSegments,
    };
    const rows = applyEventToMessages([local], { type: "message_end", message }, opts).messages;
    assert.equal(rows.length, 1);
    assert.equal(rows[0]?.id, "live-user-123");
    assert.ok(rows[0]?.kind === "user");
    assert.deepEqual(rows[0].userSegments, quoteSegments);
});
