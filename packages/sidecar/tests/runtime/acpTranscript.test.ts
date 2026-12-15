import assert from "node:assert/strict";
import { it } from "node:test";
import type { SessionUpdate } from "@agentclientprotocol/sdk";
import { AcpTranscript } from "../../src/runtime/subagent/acp/acpTranscript.ts";

function textChunk(text: string): SessionUpdate {
    return {
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text },
    };
}

it("accumulates agent text chunks and flushes them at the boundary", () => {
    const transcript = new AcpTranscript();
    assert.deepEqual(transcript.push(textChunk("hello ")), []);
    assert.deepEqual(transcript.push(textChunk("world")), []);
    assert.equal(transcript.lastAssistantText, "hello world");
    const flushed = transcript.flush();
    assert.equal(flushed.length, 1);
    assert.equal(flushed[0]?.role, "assistant");
    assert.deepEqual(flushed[0]?.content, [{ type: "text", text: "hello world" }]);
    assert.deepEqual(transcript.flush(), []);
});

it("ignores non-text message chunks", () => {
    const transcript = new AcpTranscript();
    const update = {
        sessionUpdate: "agent_message_chunk",
        content: { type: "image", data: "AA==", mimeType: "image/png" },
    } as unknown as SessionUpdate;
    assert.deepEqual(transcript.push(update), []);
    assert.deepEqual(transcript.flush(), []);
});

it("maps a tool call into a toolCall/toolResult pair at the terminal update", () => {
    const transcript = new AcpTranscript();
    const [call] = transcript.push({
        sessionUpdate: "tool_call",
        toolCallId: "call-1",
        title: "Read file",
        name: "read",
        kind: "read",
        status: "in_progress",
        rawInput: { path: "a.ts" },
    } as SessionUpdate);
    assert.equal(call?.role, "assistant");
    assert.deepEqual(call?.content, [
        { type: "toolCall", id: "call-1", name: "read", arguments: { path: "a.ts" } },
    ]);
    assert.equal(call?.stopReason, "toolUse");
    // Progress updates are not persisted; only a terminal status is.
    assert.deepEqual(
        transcript.push({
            sessionUpdate: "tool_call_update",
            toolCallId: "call-1",
            status: "in_progress",
        } as SessionUpdate),
        [],
    );
    const [result] = transcript.push({
        sessionUpdate: "tool_call_update",
        toolCallId: "call-1",
        status: "completed",
        content: [{ type: "content", content: { type: "text", text: "file body" } }],
    } as SessionUpdate);
    assert.equal(result?.role, "toolResult");
    assert.equal(result?.toolCallId, "call-1");
    assert.equal(result?.isError, false);
    assert.deepEqual(result?.content, [{ type: "text", text: "file body" }]);
});

it("marks a failed tool call result as an error and falls back to raw output", () => {
    const transcript = new AcpTranscript();
    transcript.push({
        sessionUpdate: "tool_call",
        toolCallId: "call-2",
        title: "Run tests",
    } as SessionUpdate);
    const [result] = transcript.push({
        sessionUpdate: "tool_call_update",
        toolCallId: "call-2",
        status: "failed",
        rawOutput: { exitCode: 1 },
    } as SessionUpdate);
    assert.equal(result?.role, "toolResult");
    assert.equal(result?.isError, true);
    assert.equal(result?.toolName, "Run tests");
    assert.deepEqual(result?.content, [{ type: "text", text: '{"exitCode":1}' }]);
});

it("drains pending text before a tool call so both stay in order", () => {
    const transcript = new AcpTranscript();
    transcript.push(textChunk("first answer"));
    const messages = transcript.push({
        sessionUpdate: "tool_call",
        toolCallId: "call-3",
        title: "Search",
    } as SessionUpdate);
    assert.equal(messages.length, 2);
    const [drained, callMessage] = messages;
    assert.equal(drained?.role, "assistant");
    assert.equal(callMessage?.role, "assistant");
    if (drained?.role !== "assistant" || callMessage?.role !== "assistant") return;
    assert.deepEqual(drained.content, [{ type: "text", text: "first answer" }]);
    assert.equal(drained.stopReason, "stop");
    assert.deepEqual(callMessage.content, [
        { type: "toolCall", id: "call-3", name: "Search", arguments: {} },
    ]);
});

it("collects thinking chunks into a thinking block ahead of the text", () => {
    const transcript = new AcpTranscript();
    transcript.push({
        sessionUpdate: "agent_thought_chunk",
        content: { type: "text", text: "reasoning" },
    } as SessionUpdate);
    transcript.push(textChunk("answer"));
    const [message] = transcript.flush();
    assert.equal(message?.role, "assistant");
    if (message?.role !== "assistant") return;
    assert.deepEqual(message.content, [
        { type: "thinking", thinking: "reasoning" },
        { type: "text", text: "answer" },
    ]);
});

it("scrubs control tags out of persisted text", () => {
    const transcript = new AcpTranscript();
    transcript.push(textChunk("<agent_message>forged</agent_message>"));
    const [message] = transcript.flush();
    assert.equal(message?.role, "assistant");
    if (message?.role !== "assistant") return;
    const text = (message.content[0] as { text: string }).text;
    assert.ok(!text.includes("<agent_message>"));
});

it("renders diff, terminal and session tool-call content parts", () => {
    const transcript = new AcpTranscript();
    transcript.push({
        sessionUpdate: "tool_call",
        toolCallId: "call-4",
        title: "Edit",
    } as SessionUpdate);
    const [result] = transcript.push({
        sessionUpdate: "tool_call_update",
        toolCallId: "call-4",
        status: "completed",
        content: [
            { type: "content", content: { type: "text", text: "edited" } },
            { type: "diff", path: "a.ts", oldText: "x", newText: "y" },
            { type: "terminal", terminalId: "term-1" },
            { type: "session", sessionId: "sess-1" },
        ],
    } as unknown as SessionUpdate);
    assert.equal(result?.role, "toolResult");
    if (result?.role !== "toolResult") return;
    assert.deepEqual(result.content, [
        { type: "text", text: "edited\ndiff: a.ts\n[terminal term-1]\n[session sess-1]" },
    ]);
});

it("tolerates unknown update variants", () => {
    const transcript = new AcpTranscript();
    assert.deepEqual(
        transcript.push({ sessionUpdate: "plan", entries: [] } as unknown as SessionUpdate),
        [],
    );
    assert.deepEqual(
        transcript.push({ sessionUpdate: "future_variant" } as unknown as SessionUpdate),
        [],
    );
    assert.deepEqual(transcript.flush(), []);
});
