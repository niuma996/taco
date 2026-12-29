import { strict as assert } from "node:assert";
import { describe, it } from "node:test";
import { ATTACHMENT_MAX_COUNT } from "../../../src/lib/attachments";
import { applyEventToMessages } from "../../../src/lib/chat/applyEventToMessages";
import { historyToUiMessages, type SessionEventLike } from "../../../src/lib/chat/chatUtils";
import { ConversationDrafts } from "../../../src/lib/chat/conversationDrafts";
import { prepareForkUserDraft, runForkMessageFlow } from "../../../src/lib/chat/forkMessageDraft";
import { mergeAssistantFinal } from "../../../src/lib/chat/workspaceMessagePatches";

function asEv(p: object): SessionEventLike {
    return p as unknown as SessionEventLike;
}

const NOW = 1_700_000_000_000;
const opts = { suppressedThinking: false, now: NOW };

describe("session fork client state helpers", () => {
    it("historyToUiMessages populates entryId and stopReason", () => {
        const messages = historyToUiMessages([
            {
                id: "entry-user-1",
                type: "message",
                timestamp: NOW,
                payload: { role: "user", content: "hello", timestamp: NOW },
            },
            {
                id: "entry-asst-1",
                type: "message",
                timestamp: NOW + 10,
                payload: {
                    role: "assistant",
                    content: [{ type: "text", text: "world" }],
                    stopReason: "stop",
                    timestamp: NOW + 10,
                },
            },
            {
                id: "entry-asst-2",
                type: "message",
                timestamp: NOW + 20,
                payload: {
                    role: "assistant",
                    content: [{ type: "text", text: "partial" }],
                    stopReason: "aborted",
                    timestamp: NOW + 20,
                },
            },
        ]);

        assert.equal(messages[0]?.kind, "user");
        assert.equal(messages[0]?.entryId, "entry-user-1");
        assert.equal(messages[1]?.kind, "assistant");
        assert.equal(messages[1]?.entryId, "entry-asst-1");
        if (messages[1]?.kind === "assistant") assert.equal(messages[1].stopReason, "stop");
        assert.equal(messages[2]?.kind, "assistant");
        assert.equal(messages[2]?.entryId, "entry-asst-2");
        if (messages[2]?.kind === "assistant") assert.equal(messages[2].stopReason, "aborted");
    });

    it("preserves entryId when message_end arrives before mergeAssistantFinal", () => {
        const started = applyEventToMessages(
            [],
            asEv({
                type: "message_start",
                message: { role: "assistant", timestamp: 1234 },
            }),
            opts,
        ).messages;
        const ended = applyEventToMessages(
            started,
            asEv({
                type: "message_end",
                entryId: "entry-live-asst",
                message: {
                    role: "assistant",
                    timestamp: 1234,
                    stopReason: "stop",
                    content: [{ type: "text", text: "done" }],
                },
            }),
            opts,
        ).messages;
        const merged = mergeAssistantFinal(ended, {
            role: "assistant",
            timestamp: 1234,
            stopReason: "stop",
            content: [{ type: "text", text: "done" }],
        });
        assert.equal(merged.length, 1);
        assert.equal(merged[0]?.id, "live-asst-1234");
        assert.equal(merged[0]?.kind, "assistant");
        if (merged[0]?.kind === "assistant") {
            assert.equal(merged[0].entryId, "entry-live-asst");
            assert.equal(merged[0].stopReason, "stop");
        }
    });

    it("backfills entryId when mergeAssistantFinal arrives before message_end", () => {
        const merged = mergeAssistantFinal([], {
            role: "assistant",
            timestamp: 5678,
            stopReason: "stop",
            content: [{ type: "text", text: "done" }],
        });
        assert.equal(merged[0]?.id, "final-asst-5678");
        const ended = applyEventToMessages(
            merged,
            asEv({
                type: "message_end",
                entryId: "entry-late-asst",
                message: {
                    role: "assistant",
                    timestamp: 5678,
                    stopReason: "stop",
                    content: [{ type: "text", text: "done" }],
                },
            }),
            opts,
        ).messages;
        assert.equal(ended.length, 1);
        assert.equal(ended[0]?.kind, "assistant");
        if (ended[0]?.kind === "assistant") assert.equal(ended[0].entryId, "entry-late-asst");
    });

    it("stores entryId on live user message_end without replacing React key id", () => {
        const optimistic = [
            {
                id: "optimistic-user-1",
                kind: "user" as const,
                text: "hi",
                ts: NOW,
            },
        ];
        const result = applyEventToMessages(
            optimistic,
            asEv({
                type: "message_end",
                entryId: "entry-user-live",
                message: { role: "user", timestamp: NOW, content: "hi" },
            }),
            opts,
        ).messages;
        assert.equal(result[0]?.id, `live-user-${NOW}`);
        assert.equal(result[0]?.kind, "user");
        if (result[0]?.kind === "user") assert.equal(result[0].entryId, "entry-user-live");
    });

    it("ConversationDrafts.seedDraft populates a target session draft", () => {
        const drafts = new ConversationDrafts(() => {});
        const target = { kind: "session" as const, workspace: "/ws", sessionId: "fork-1" };
        drafts.seedDraft(target, {
            input: "edited prompt",
            quotes: [{ role: "assistant", text: "quoted" }],
            attachments: [
                {
                    id: "att-1",
                    name: "report.pdf",
                    mimeType: "application/pdf",
                    size: 12,
                    kind: "file",
                },
            ],
        });
        const snap = drafts.bind(target).getSnapshot();
        assert.equal(snap.input, "edited prompt");
        assert.deepEqual(snap.quotes, [{ role: "assistant", text: "quoted" }]);
        assert.equal(snap.attachments[0]?.name, "report.pdf");
    });

    it("prepareForkUserDraft keeps text/media quotes and enforces ATTACHMENT_MAX_COUNT", async () => {
        const stagedCalls: string[] = [];
        const draft = await prepareForkUserDraft(
            {
                id: "u1",
                entryId: "e-u1",
                kind: "user",
                text: "body",
                ts: NOW,
                userSegments: [
                    { type: "quote", kind: "text", role: "assistant", text: "prior answer" },
                    {
                        type: "quote",
                        kind: "file",
                        name: "quoted.pdf",
                        attachment: {
                            name: "quoted.pdf",
                            mimeType: "application/pdf",
                            size: 10,
                            kind: "file",
                            path: "/tmp/quoted.pdf",
                        },
                    },
                    { type: "text", text: "edited body" },
                ],
                attachments: Array.from({ length: 10 }, (_, i) => ({
                    name: `file-${i}.txt`,
                    mimeType: "text/plain",
                    size: 5,
                    kind: "file" as const,
                    path: `/tmp/file-${i}.txt`,
                })),
                images: [{ type: "image", mimeType: "image/png", data: "YWJj" }],
            },
            { kind: "session", workspace: "/ws", sessionId: "fork-1" },
            {
                stageAttachment: async (source) => {
                    const name = "path" in source ? (source.name ?? source.path) : source.name;
                    stagedCalls.push(name);
                    return {
                        id: `id-${stagedCalls.length}`,
                        name,
                        mimeType: "text/plain",
                        size: 5,
                        kind: "file",
                    };
                },
            },
        );
        assert.equal(draft.input, "edited body");
        assert.deepEqual(draft.quotes, [{ role: "assistant", text: "prior answer" }]);
        assert.equal(draft.attachments.length, ATTACHMENT_MAX_COUNT);
        assert.equal(stagedCalls.length, ATTACHMENT_MAX_COUNT);
        assert.equal(draft.skippedAttachment, true);
    });

    it("runForkMessageFlow skips attachSession when user navigates away mid-fork", async () => {
        let current = true;
        let attachCalled = false;
        const result = await runForkMessageFlow({
            cwd: "/ws",
            sourceSessionId: "src",
            entryId: "e-a1",
            message: {
                id: "a1",
                entryId: "e-a1",
                kind: "assistant",
                text: "reply",
                ts: NOW,
                tools: [],
                thinking: [],
                stopReason: "stop",
            },
            captureNavigationGuard: () => () => current,
            forkSession: async () => {
                // Simulate switching session while fork RPC is in flight.
                current = false;
                return {
                    sessionId: "fork-new" as never,
                    filePath: "/ws/fork-new.jsonl",
                    createdAt: new Date(NOW).toISOString(),
                    updatedAt: new Date(NOW).toISOString(),
                    forkedFromSessionId: "src" as never,
                    forkedFromEntryId: "e-a1",
                };
            },
            stageAttachment: async () => {
                throw new Error("should not be called");
            },
            seedDraft: () => {
                throw new Error("should not be called");
            },
            attachSession: async () => {
                attachCalled = true;
                return true;
            },
        });
        assert.equal(attachCalled, false);
        assert.equal(result.attached, false);
    });

    it("runForkMessageFlow skips staging and seeding user draft when user navigates away during forkSession", async () => {
        let current = true;
        let stageCalled = false;
        let seedCalled = false;
        let attachCalled = false;
        const result = await runForkMessageFlow({
            cwd: "/ws",
            sourceSessionId: "src",
            entryId: "e-u1",
            message: {
                id: "u1",
                entryId: "e-u1",
                kind: "user",
                text: "with attachment",
                ts: NOW,
                attachments: [
                    {
                        name: "note.txt",
                        mimeType: "text/plain",
                        size: 5,
                        kind: "file",
                        path: "/tmp/note.txt",
                    },
                ],
            },
            captureNavigationGuard: () => () => current,
            forkSession: async () => {
                current = false;
                return {
                    sessionId: "fork-new" as never,
                    filePath: "/ws/fork-new.jsonl",
                    createdAt: new Date(NOW).toISOString(),
                    updatedAt: new Date(NOW).toISOString(),
                    forkedFromSessionId: "src" as never,
                    forkedFromEntryId: "e-u1",
                };
            },
            stageAttachment: async () => {
                stageCalled = true;
                throw new Error("should not be called");
            },
            seedDraft: () => {
                seedCalled = true;
                throw new Error("should not be called");
            },
            attachSession: async () => {
                attachCalled = true;
                return true;
            },
        });
        assert.equal(stageCalled, false);
        assert.equal(seedCalled, false);
        assert.equal(attachCalled, false);
        assert.equal(result.attached, false);
        assert.equal(result.skippedAttachment, false);
    });

    it("runForkMessageFlow passes navigation guard into attachSession when still current", async () => {
        let receivedGuard: (() => boolean) | undefined;
        const result = await runForkMessageFlow({
            cwd: "/ws",
            sourceSessionId: "src",
            entryId: "e-a1",
            message: {
                id: "a1",
                entryId: "e-a1",
                kind: "assistant",
                text: "reply",
                ts: NOW,
                tools: [],
                thinking: [],
                stopReason: "stop",
            },
            captureNavigationGuard: () => () => true,
            forkSession: async () => ({
                sessionId: "fork-ok" as never,
                filePath: "/ws/fork-ok.jsonl",
                createdAt: new Date(NOW).toISOString(),
                updatedAt: new Date(NOW).toISOString(),
                forkedFromSessionId: "src" as never,
                forkedFromEntryId: "e-a1",
            }),
            stageAttachment: async () => {
                throw new Error("should not be called");
            },
            seedDraft: () => {
                throw new Error("should not be called");
            },
            attachSession: async (_cwd, _sid, isCurrent) => {
                receivedGuard = isCurrent;
                return true;
            },
        });
        assert.equal(result.attached, true);
        assert.equal(typeof receivedGuard, "function");
        assert.equal(receivedGuard?.(), true);
    });
});
