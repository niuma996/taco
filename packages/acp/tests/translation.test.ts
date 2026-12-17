/**
 * ACP ↔ Taco translation — the mapping decisions that are easy to get subtly
 * wrong (tool kinds, edit diffs, plan statuses, history folding) pinned down
 * without a live daemon or editor.
 */

import { strict as assert } from "node:assert";
import { describe, it } from "node:test";
import type { McpServer } from "@agentclientprotocol/sdk";
import type { SessionHistoryEntry } from "@taco-ai/protocol";
import { asSessionId, asToolCallId } from "@taco-ai/protocol";
import {
    historyToUpdates,
    planFromTasks,
    promptToTaco,
    stopReason,
    toolCallFromEnd,
    toolCallFromStart,
    toTacoMcpServers,
} from "../src/translation.js";

describe("toTacoMcpServers", () => {
    it("maps stdio servers, flattening env and sanitizing the id", () => {
        const servers: McpServer[] = [
            {
                name: "My Server",
                command: "/usr/bin/mcp",
                args: ["--stdio"],
                env: [{ name: "TOKEN", value: "secret" }],
            },
        ];
        assert.deepEqual(toTacoMcpServers(servers), [
            {
                id: "My_Server",
                transport: "stdio",
                command: "/usr/bin/mcp",
                args: ["--stdio"],
                env: { TOKEN: "secret" },
            },
        ]);
    });

    it("maps http servers and dedupes colliding names", () => {
        const servers: McpServer[] = [
            { type: "http", name: "docs", url: "https://a.example/mcp", headers: [] },
            {
                type: "http",
                name: "docs",
                url: "https://b.example/mcp",
                headers: [{ name: "X-Key", value: "k" }],
            },
        ];
        const mapped = toTacoMcpServers(servers);
        assert.deepEqual(
            mapped.map((s) => s.id),
            ["docs", "docs_2"],
        );
        assert.deepEqual(mapped[1]?.headers, { "X-Key": "k" });
    });

    it("maps sse servers with their headers", () => {
        const mapped = toTacoMcpServers([
            {
                type: "sse",
                name: "legacy",
                url: "https://x.example/sse",
                headers: [{ name: "Authorization", value: "Bearer k" }],
            },
        ]);
        assert.deepEqual(mapped, [
            {
                id: "legacy",
                transport: "sse",
                url: "https://x.example/sse",
                headers: { Authorization: "Bearer k" },
            },
        ]);
    });
});

describe("promptToTaco", () => {
    it("joins text, keeps images, and inlines resource context", () => {
        const { text, images } = promptToTaco([
            { type: "text", text: "look at this" },
            { type: "image", data: "AAA", mimeType: "image/png" },
            {
                type: "resource_link",
                name: "a.ts",
                uri: "file:///w/a.ts",
            },
            {
                type: "resource",
                resource: { uri: "file:///w/b.ts", text: "const b = 1;" },
            },
        ]);
        assert.equal(
            text,
            'look at this\n\n[resource a.ts] file:///w/a.ts\n\n<resource uri="file:///w/b.ts">\nconst b = 1;\n</resource>',
        );
        assert.deepEqual(images, [{ type: "image", data: "AAA", mimeType: "image/png" }]);
    });
});

describe("tool calls", () => {
    it("maps the common tool names to ACP kinds", () => {
        assert.equal(
            toolCallFromStart({ ts: 0, toolCallId: asToolCallId("1"), toolName: "edit" }).kind,
            "edit",
        );
        assert.equal(
            toolCallFromStart({ ts: 0, toolCallId: asToolCallId("2"), toolName: "shell" }).kind,
            "execute",
        );
        assert.equal(
            toolCallFromStart({ ts: 0, toolCallId: asToolCallId("3"), toolName: "grep" }).kind,
            "search",
        );
        assert.equal(toolCallFromStart({ ts: 0, toolCallId: asToolCallId("4") }).kind, "other");
    });

    it("rebuilds an edit's diff from its arguments, not the patch text", () => {
        const update = toolCallFromEnd(
            {
                ts: 0,
                toolCallId: asToolCallId("e1"),
                toolName: "edit",
                isError: false,
                result: {
                    content: [{ type: "text", text: "done" }],
                    details: { firstChangedLine: 7 },
                },
            },
            { path: "/w/a.ts", edits: [{ oldText: "a", newText: "b" }] },
        );
        assert.equal(update.status, "completed");
        assert.deepEqual(update.content, [
            { type: "diff", path: "/w/a.ts", oldText: "a", newText: "b" },
            { type: "content", content: { type: "text", text: "done" } },
        ]);
        assert.deepEqual(update.locations, [{ path: "/w/a.ts", line: 7 }]);
    });

    it("never fabricates an old-text diff for write", () => {
        const update = toolCallFromEnd(
            {
                ts: 0,
                toolCallId: asToolCallId("w1"),
                toolName: "write",
                isError: false,
                result: { content: [{ type: "text", text: "written" }] },
            },
            { path: "/w/new.ts", content: "hello" },
        );
        assert.deepEqual(update.content, [
            { type: "content", content: { type: "text", text: "written" } },
        ]);
        assert.deepEqual(update.locations, [{ path: "/w/new.ts" }]);
    });
});

describe("plan & stop reason", () => {
    it("maps task statuses onto ACP plan entries", () => {
        const entries = planFromTasks({
            sessionId: asSessionId("s"),
            active: {
                id: "l",
                name: "list",
                tasks: [
                    { id: "1", content: "a", status: "pending", activeForm: "a" },
                    { id: "2", content: "b", status: "in_progress", activeForm: "b" },
                    { id: "3", content: "c", status: "completed", activeForm: "c" },
                    { id: "4", content: "d", status: "failed", activeForm: "d" },
                ],
            },
            history: [],
        });
        assert.deepEqual(
            entries.map((e) => e.status),
            ["pending", "in_progress", "completed", "completed"],
        );
    });

    it("maps aborted turns to cancelled", () => {
        assert.equal(
            stopReason({ role: "assistant", content: [], timestamp: 0, stopReason: "aborted" }),
            "cancelled",
        );
        assert.equal(
            stopReason({ role: "assistant", content: [], timestamp: 0, stopReason: "length" }),
            "max_tokens",
        );
        assert.equal(stopReason(null), "end_turn");
    });
});

describe("historyToUpdates", () => {
    function entry(id: string, payload: unknown): SessionHistoryEntry {
        return { id, parentId: null, type: "message", payload, timestamp: "2026-01-01T00:00:00Z" };
    }

    it("replays user/assistant text and folds tool results into the call", () => {
        const updates = historyToUpdates([
            entry("1", { role: "user", content: "hello", timestamp: 1 }),
            entry("2", {
                role: "assistant",
                content: [
                    { type: "thinking", thinking: "hmm" },
                    { type: "text", text: "checking" },
                    { type: "toolCall", id: "t1", name: "read", arguments: { path: "/w/a.ts" } },
                ],
                timestamp: 2,
            }),
            entry("3", {
                role: "toolResult",
                toolCallId: "t1",
                toolName: "read",
                content: [{ type: "text", text: "file body" }],
                isError: false,
                timestamp: 3,
            }),
        ]);
        assert.deepEqual(
            updates.map((u) => u.update.sessionUpdate),
            [
                "user_message_chunk",
                "agent_thought_chunk",
                "agent_message_chunk",
                "tool_call",
                "tool_call_update",
            ],
        );
        const call = updates[3]?.update;
        assert.equal(call?.sessionUpdate === "tool_call" && call.status, "completed");
    });
});
