import assert from "node:assert/strict";
import { test } from "node:test";
import { type AgentMessage, asSessionId, type UserMessageSegment } from "@taco-ai/protocol";
import { applyEventToMessages } from "../../../src/lib/chat/applyEventToMessages";
import {
    findQuotedMessageIndex,
    historyToUiMessages,
    queuedItemsFromEvent,
    type UiMessage,
} from "../../../src/lib/chat/chatUtils";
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
        const payload: AgentMessage = {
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
    const message: AgentMessage = {
        role: "user",
        content: local.text,
        timestamp: 123,
        userSegments: mixed,
    };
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
    const message: AgentMessage = {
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

test("findQuotedMessageIndex falls back from live message ids to reloaded history timestamps", () => {
    const reloaded: UiMessage[] = [
        { id: "entry-uuid-1", kind: "user", text: "hi", ts: 1000 },
        {
            id: "entry-uuid-2",
            kind: "assistant",
            text: "hello",
            ts: 2000,
            tools: [],
            thinking: [],
        },
    ];
    assert.equal(findQuotedMessageIndex(reloaded, "entry-uuid-2"), 1);
    assert.equal(findQuotedMessageIndex(reloaded, "live-asst-2000"), 1);
    assert.equal(findQuotedMessageIndex(reloaded, "live-user-1000"), 0);
    assert.equal(findQuotedMessageIndex(reloaded, "live-asst-9999"), -1);
});

test("queuedItemsFromEvent falls back to quote preview text for quote-only queued messages", () => {
    const items = queuedItemsFromEvent({
        queues: [
            {
                entryId: "q-1",
                kind: "steer",
                message: {
                    role: "user",
                    content: "",
                    timestamp: 1,
                    userSegments: [
                        { type: "quote", kind: "text", role: "assistant", text: "line 1\nline 2" },
                    ],
                },
            },
            {
                entryId: "q-2",
                kind: "steer",
                message: {
                    role: "user",
                    content: "author follow-up",
                    timestamp: 2,
                    userSegments: [
                        { type: "quote", kind: "text", role: "assistant", text: "ignored" },
                        { type: "text", text: "author follow-up" },
                    ],
                },
            },
        ],
    });
    assert.deepEqual(items, [
        { id: "q-1", kind: "steer", text: "> line 1 line 2" },
        { id: "q-2", kind: "steer", text: "author follow-up" },
    ]);
});
