/**
 * applyEventToMessages tests — covers streaming accumulation, tool upsert, suppressed thinking, etc.
 *
 * Run:
 *   pnpm --filter @taco-ai/desktop test:events
 */

import { strict as assert } from "node:assert";
import { describe, it } from "node:test";

import { applyEventToMessages } from "../../../src/lib/chat/applyEventToMessages";
import type { SessionEventLike, UiMessage } from "../../../src/lib/chat/chatUtils";

/** cast helper — assistantMessageEvent is a protocol-internal field (see applyEventToMessages.ts top comment) */
function asEv(p: object): SessionEventLike {
    return p as unknown as SessionEventLike;
}

const NOW = 1_700_000_000_000;
const baseOpts = { suppressedThinking: false, now: NOW };

describe("applyEventToMessages — message lifecycle", () => {
    it("message_start(assistant) → 新建 live-asst-<ts> 空 bubble", () => {
        const ev = asEv({
            type: "message_start",
            message: { timestamp: "t1", role: "assistant" },
        });
        const { messages } = applyEventToMessages([], ev, baseOpts);
        assert.equal(messages.length, 1);
        const m = messages[0];
        assert.equal(m?.kind, "assistant");
        assert.equal(m?.id, "live-asst-t1");
        assert.equal(m?.text, "");
    });

    it("同 message_start 来第二次不重复建 bubble", () => {
        const ev = asEv({
            type: "message_start",
            message: { timestamp: "t1", role: "assistant" },
        });
        const first = applyEventToMessages([], ev, baseOpts).messages;
        const second = applyEventToMessages(first, ev, baseOpts).messages;
        assert.equal(second.length, 1);
    });

    it("message_update.text_delta → 累积 text", () => {
        const start = asEv({
            type: "message_start",
            message: { timestamp: "t1", role: "assistant" },
        });
        const started = applyEventToMessages([], start, baseOpts).messages;

        const update1 = asEv({
            type: "message_update",
            message: { timestamp: "t1", role: "assistant" },
            assistantMessageEvent: { type: "text_delta", delta: "hello " },
        });
        const after1 = applyEventToMessages(started, update1, baseOpts).messages;
        const update2 = asEv({
            type: "message_update",
            message: { timestamp: "t1", role: "assistant" },
            assistantMessageEvent: { type: "text_delta", delta: "world" },
        });
        const after2 = applyEventToMessages(after1, update2, baseOpts).messages;

        const asst = after2[0];
        assert.equal(asst?.kind, "assistant");
        assert.equal((asst as Extract<UiMessage, { kind: "assistant" }>).text, "hello world");
    });

    it("message_update.text_delta 没匹配 bubble → no-op(返回入参引用)", () => {
        const update = asEv({
            type: "message_update",
            message: { timestamp: "missing", role: "assistant" },
            assistantMessageEvent: { type: "text_delta", delta: "x" },
        });
        const { messages } = applyEventToMessages([], update, baseOpts);
        assert.equal(messages.length, 0);
    });

    it("message_update.text_delta 走浅拷贝：保留 tools/thinking 引用且不修改原消息", () => {
        const start = asEv({
            type: "message_start",
            message: { timestamp: "t1", role: "assistant" },
        });
        const started = applyEventToMessages([], start, baseOpts).messages;
        const withTool = applyEventToMessages(
            started,
            asEv({ type: "tool_start", toolCallId: "tc-1", toolName: "bash", args: { cmd: "ls" } }),
            baseOpts,
        ).messages;
        const withThinking = applyEventToMessages(
            withTool,
            asEv({
                type: "message_update",
                message: { timestamp: "t1", role: "assistant" },
                assistantMessageEvent: { type: "thinking_start", contentIndex: 0 },
            }),
            baseOpts,
        ).messages;
        const before = withThinking[0] as Extract<UiMessage, { kind: "assistant" }>;
        const afterEmpty = applyEventToMessages(
            withThinking,
            asEv({
                type: "message_update",
                message: { timestamp: "t1", role: "assistant" },
                assistantMessageEvent: { type: "text_delta", delta: "" },
            }),
            baseOpts,
        ).messages;
        assert.equal(afterEmpty, withThinking);

        const afterDelta = applyEventToMessages(
            withThinking,
            asEv({
                type: "message_update",
                message: { timestamp: "t1", role: "assistant" },
                assistantMessageEvent: { type: "text_delta", delta: "ok" },
            }),
            baseOpts,
        ).messages;
        const after = afterDelta[0] as Extract<UiMessage, { kind: "assistant" }>;
        assert.notEqual(after, before);
        assert.equal(before.text, "");
        assert.equal(after.text, "ok");
        assert.equal(after.tools, before.tools);
        assert.equal(after.thinking, before.thinking);
    });

    it("message_update.thinking_* 保留 tools 引用且不修改原消息；suppressed 与 no-op 返回原数组引用", () => {
        const start = asEv({
            type: "message_start",
            message: { timestamp: "t1", role: "assistant" },
        });
        const started = applyEventToMessages([], start, baseOpts).messages;
        const withTool = applyEventToMessages(
            started,
            asEv({ type: "tool_start", toolCallId: "tc-1", toolName: "bash", args: { cmd: "ls" } }),
            baseOpts,
        ).messages;
        const before = withTool[0] as Extract<UiMessage, { kind: "assistant" }>;

        // Suppressed thinking is a pure no-op.
        const suppressed = applyEventToMessages(
            withTool,
            asEv({
                type: "message_update",
                message: { timestamp: "t1", role: "assistant" },
                assistantMessageEvent: { type: "thinking_delta", contentIndex: 0, delta: "secret" },
            }),
            { suppressedThinking: true, now: NOW },
        ).messages;
        assert.equal(suppressed, withTool);

        // No-op sub-events skip cloning and return the original messages reference.
        const noop = applyEventToMessages(
            withTool,
            asEv({
                type: "message_update",
                message: { timestamp: "t1", role: "assistant" },
                assistantMessageEvent: { type: "toolcall_delta", contentIndex: 0, delta: "{}" },
            }),
            baseOpts,
        ).messages;
        assert.equal(noop, withTool);

        // thinking_delta targeting a missing block is a no-op.
        const missingBlockDelta = applyEventToMessages(
            withTool,
            asEv({
                type: "message_update",
                message: { timestamp: "t1", role: "assistant" },
                assistantMessageEvent: { type: "thinking_delta", contentIndex: 0, delta: "plan" },
            }),
            baseOpts,
        ).messages;
        assert.equal(missingBlockDelta, withTool);

        // thinking_start / thinking_delta / thinking_end preserve tools reference and stay pure.
        const afterStart = applyEventToMessages(
            withTool,
            asEv({
                type: "message_update",
                message: { timestamp: "t1", role: "assistant" },
                assistantMessageEvent: { type: "thinking_start", contentIndex: 0 },
            }),
            baseOpts,
        ).messages;
        // Empty thinking_delta is a no-op and returns the original messages reference.
        const emptyThinkingDelta = applyEventToMessages(
            afterStart,
            asEv({
                type: "message_update",
                message: { timestamp: "t1", role: "assistant" },
                assistantMessageEvent: { type: "thinking_delta", contentIndex: 0, delta: "" },
            }),
            baseOpts,
        ).messages;
        assert.equal(emptyThinkingDelta, afterStart);

        const afterDelta = applyEventToMessages(
            afterStart,
            asEv({
                type: "message_update",
                message: { timestamp: "t1", role: "assistant" },
                assistantMessageEvent: { type: "thinking_delta", contentIndex: 0, delta: "plan" },
            }),
            baseOpts,
        ).messages;
        const afterEnd = applyEventToMessages(
            afterDelta,
            asEv({
                type: "message_update",
                message: { timestamp: "t1", role: "assistant" },
                assistantMessageEvent: {
                    type: "thinking_end",
                    contentIndex: 0,
                    content: "plan done",
                },
            }),
            baseOpts,
        ).messages;
        const startMsg = afterStart[0] as Extract<UiMessage, { kind: "assistant" }>;
        const deltaMsg = afterDelta[0] as Extract<UiMessage, { kind: "assistant" }>;
        const endMsg = afterEnd[0] as Extract<UiMessage, { kind: "assistant" }>;
        assert.equal(startMsg.tools, before.tools);
        assert.equal(deltaMsg.tools, before.tools);
        assert.equal(endMsg.tools, before.tools);
        assert.equal(before.thinking.length, 0);
        assert.equal(startMsg.thinking[0]?.thinking, "");
        assert.equal(deltaMsg.thinking[0]?.thinking, "plan");
        assert.equal(endMsg.thinking[0]?.thinking, "plan done");
    });
});

describe("applyEventToMessages — thinking suppressed", () => {
    it("suppressedThinking=true → thinking_delta 不累积", () => {
        const start = asEv({
            type: "message_start",
            message: { timestamp: "t1", role: "assistant" },
        });
        const started = applyEventToMessages([], start, baseOpts).messages;
        const thinking = asEv({
            type: "message_update",
            message: { timestamp: "t1", role: "assistant" },
            assistantMessageEvent: { type: "thinking_delta", contentIndex: 0, delta: "secret" },
        });
        const optsSuppressed = { suppressedThinking: true, now: NOW };
        const { messages } = applyEventToMessages(started, thinking, optsSuppressed);
        const asst = messages[0] as Extract<UiMessage, { kind: "assistant" }>;
        assert.equal(asst.thinking.length, 0);
    });

    it("suppressedThinking=false → thinking_delta 累积", () => {
        const start = asEv({
            type: "message_start",
            message: { timestamp: "t1", role: "assistant" },
        });
        const started = applyEventToMessages([], start, baseOpts).messages;
        // Create the placeholder first (otherwise thinking_delta finds no block)
        const thinkingStart = asEv({
            type: "message_update",
            message: { timestamp: "t1", role: "assistant" },
            assistantMessageEvent: { type: "thinking_start", contentIndex: 0 },
        });
        const afterStart = applyEventToMessages(started, thinkingStart, baseOpts).messages;
        const thinking = asEv({
            type: "message_update",
            message: { timestamp: "t1", role: "assistant" },
            assistantMessageEvent: { type: "thinking_delta", contentIndex: 0, delta: "thought" },
        });
        const { messages } = applyEventToMessages(afterStart, thinking, baseOpts);
        const asst = messages[0] as Extract<UiMessage, { kind: "assistant" }>;
        assert.equal(asst.thinking.length, 1);
        assert.equal(asst.thinking[0]?.thinking, "thought");
    });
});

describe("applyEventToMessages — message_end", () => {
    it("message_end(assistant,已有 bubble) → 覆盖 text + 合并 redacted", () => {
        const start = asEv({
            type: "message_start",
            message: { timestamp: "t1", role: "assistant" },
        });
        const started = applyEventToMessages([], start, baseOpts).messages;
        // Push a thinking_start to create the placeholder first (otherwise thinking[0] is undefined)
        const thinkingStart = asEv({
            type: "message_update",
            message: { timestamp: "t1", role: "assistant" },
            assistantMessageEvent: { type: "thinking_start", contentIndex: 0 },
        });
        const afterThinking = applyEventToMessages(started, thinkingStart, baseOpts).messages;
        const update = asEv({
            type: "message_update",
            message: { timestamp: "t1", role: "assistant" },
            assistantMessageEvent: { type: "text_delta", delta: "partial" },
        });
        const after = applyEventToMessages(afterThinking, update, baseOpts).messages;

        const end = asEv({
            type: "message_end",
            message: {
                timestamp: "t1",
                role: "assistant",
                content: [
                    { type: "thinking", redacted: true },
                    { type: "text", text: "final answer" },
                ],
            },
        });
        const { messages } = applyEventToMessages(after, end, baseOpts);
        const asst = messages[0] as Extract<UiMessage, { kind: "assistant" }>;
        assert.equal(asst.text, "final answer");
        assert.equal(asst.thinking[0]?.redacted, true);
        assert.equal(asst.thinking[0]?.thinking, "");
    });

    it("message_end(user) → 插入 user row", () => {
        const end = asEv({
            type: "message_end",
            message: { timestamp: "u1", role: "user", content: "hi" },
        });
        const { messages } = applyEventToMessages([], end, baseOpts);
        assert.equal(messages.length, 1);
        const m = messages[0];
        assert.equal(m?.kind, "user");
        assert.equal(m?.id, "live-user-u1");
    });
});

describe("applyEventToMessages — tool execution", () => {
    it("tool_start → upsert 到 last assistant.tools", () => {
        const start = asEv({
            type: "message_start",
            message: { timestamp: "t1", role: "assistant" },
        });
        const started = applyEventToMessages([], start, baseOpts).messages;

        const toolStart = asEv({
            type: "tool_start",
            toolCallId: "tc1",
            toolName: "Read",
            args: { path: "/foo" },
        });
        const { messages } = applyEventToMessages(started, toolStart, baseOpts);
        const asst = messages[0] as Extract<UiMessage, { kind: "assistant" }>;
        assert.equal(asst.tools.length, 1);
        assert.equal(asst.tools[0]?.id, "tc1");
        assert.equal(asst.tools[0]?.status, "running");
    });

    it("tool_update（pi 形状：content + details）→ 取 content 文本并透传 details", () => {
        const start = asEv({
            type: "message_start",
            message: { timestamp: "t1", role: "assistant" },
        });
        const started = applyEventToMessages([], start, baseOpts).messages;
        const toolStart = asEv({
            type: "tool_start",
            toolCallId: "tc1",
            toolName: "agent",
        });
        const after1 = applyEventToMessages(started, toolStart, baseOpts).messages;
        const update = asEv({
            type: "tool_update",
            toolCallId: "tc1",
            partialResult: {
                content: [{ type: "text", text: "Subagent explorer: turn 2" }],
                details: { subSessionId: "sub-1", agentType: "explorer", turns: 2 },
            },
        });
        const { messages } = applyEventToMessages(after1, update, baseOpts);
        const asst = messages[0] as Extract<UiMessage, { kind: "assistant" }>;
        // 运行中的卡片显示 content 文本（不是被 stringify 的整个对象）
        assert.equal(asst.tools[0]?.resultText, "Subagent explorer: turn 2");
        // details 透传：agent 卡片在运行中即可拿到 subSessionId 点开子会话
        assert.deepEqual(asst.tools[0]?.details, {
            subSessionId: "sub-1",
            agentType: "explorer",
            turns: 2,
        });
    });

    it("tool_update 无 details → 保留上一帧 details", () => {
        const start = asEv({
            type: "message_start",
            message: { timestamp: "t1", role: "assistant" },
        });
        const started = applyEventToMessages([], start, baseOpts).messages;
        const toolStart = asEv({
            type: "tool_start",
            toolCallId: "tc1",
            toolName: "agent",
        });
        const after1 = applyEventToMessages(started, toolStart, baseOpts).messages;
        const withDetails = asEv({
            type: "tool_update",
            toolCallId: "tc1",
            partialResult: {
                content: [{ type: "text", text: "turn 1" }],
                details: { subSessionId: "sub-1", agentType: "explorer" },
            },
        });
        const after2 = applyEventToMessages(after1, withDetails, baseOpts).messages;
        const noDetails = asEv({
            type: "tool_update",
            toolCallId: "tc1",
            partialResult: { content: [{ type: "text", text: "turn 2" }] },
        });
        const { messages } = applyEventToMessages(after2, noDetails, baseOpts);
        const asst = messages[0] as Extract<UiMessage, { kind: "assistant" }>;
        assert.equal(asst.tools[0]?.resultText, "turn 2");
        assert.deepEqual(asst.tools[0]?.details, {
            subSessionId: "sub-1",
            agentType: "explorer",
        });
    });

    it("tool_end(isError=false) → status=ok + resultText", () => {
        const start = asEv({
            type: "message_start",
            message: { timestamp: "t1", role: "assistant" },
        });
        const started = applyEventToMessages([], start, baseOpts).messages;
        const toolStart = asEv({
            type: "tool_start",
            toolCallId: "tc1",
            toolName: "Read",
        });
        const after1 = applyEventToMessages(started, toolStart, baseOpts).messages;
        const end = asEv({
            type: "tool_end",
            toolCallId: "tc1",
            isError: false,
            result: { content: [{ type: "text", text: "file contents" }] },
        });
        const { messages } = applyEventToMessages(after1, end, baseOpts);
        const asst = messages[0] as Extract<UiMessage, { kind: "assistant" }>;
        assert.equal(asst.tools[0]?.status, "ok");
        assert.ok(asst.tools[0]?.resultText?.includes("file contents"));
    });

    it("tool_end(isError=true) → status=error", () => {
        const start = asEv({
            type: "message_start",
            message: { timestamp: "t1", role: "assistant" },
        });
        const started = applyEventToMessages([], start, baseOpts).messages;
        const toolStart = asEv({
            type: "tool_start",
            toolCallId: "tc1",
            toolName: "Read",
        });
        const after1 = applyEventToMessages(started, toolStart, baseOpts).messages;
        const end = asEv({
            type: "tool_end",
            toolCallId: "tc1",
            isError: true,
        });
        const { messages } = applyEventToMessages(after1, end, baseOpts);
        const asst = messages[0] as Extract<UiMessage, { kind: "assistant" }>;
        assert.equal(asst.tools[0]?.status, "error");
    });

    it("无 assistant 容器 → tool_start 插入独立 tool row", () => {
        const toolStart = asEv({
            type: "tool_start",
            toolCallId: "tc1",
            toolName: "Read",
        });
        const { messages } = applyEventToMessages([], toolStart, baseOpts);
        assert.equal(messages.length, 1);
        assert.equal(messages[0]?.kind, "tool");
    });
});

describe("applyEventToMessages — 不 mutate 入参", () => {
    it("message_update 累积 text_delta 不改原始 messages 数组中的 assistant 对象", () => {
        const start = asEv({
            type: "message_start",
            message: { timestamp: "t1", role: "assistant" },
        });
        const started = applyEventToMessages([], start, baseOpts).messages;
        const originalAssistant = started[0] as Extract<UiMessage, { kind: "assistant" }>;
        const originalTextRef = originalAssistant;

        const update = asEv({
            type: "message_update",
            message: { timestamp: "t1", role: "assistant" },
            assistantMessageEvent: { type: "text_delta", delta: "hello" },
        });
        const { messages } = applyEventToMessages(started, update, baseOpts);
        const afterAssistant = messages[0] as Extract<UiMessage, { kind: "assistant" }>;

        assert.equal(afterAssistant.text, "hello");
        // Original messages[0].text must still be empty (not mutated)
        assert.equal(originalTextRef.text, "");
        // Returned bubble must be a new object reference
        assert.notEqual(afterAssistant, originalAssistant);
    });

    it("tool_end 写 status 不改原始 assistant.tools[i].status", () => {
        const start = asEv({
            type: "message_start",
            message: { timestamp: "t1", role: "assistant" },
        });
        const started = applyEventToMessages([], start, baseOpts).messages;
        const toolStart = asEv({
            type: "tool_start",
            toolCallId: "tc1",
            toolName: "Read",
        });
        const after1 = applyEventToMessages(started, toolStart, baseOpts).messages;
        const originalTool = (after1[0] as Extract<UiMessage, { kind: "assistant" }>).tools[0];

        const end = asEv({
            type: "tool_end",
            toolCallId: "tc1",
            isError: false,
            result: { content: [{ type: "text", text: "ok" }] },
        });
        const { messages } = applyEventToMessages(after1, end, baseOpts);
        const afterAssistant = messages[0] as Extract<UiMessage, { kind: "assistant" }>;
        assert.equal(afterAssistant.tools[0]?.status, "ok");
        // Original tool.status must still be "running" (not mutated)
        assert.equal(originalTool?.status, "running");
    });
});

describe("applyEventToMessages — tool_end details 合并", () => {
    /**
     * Second tool_end for planExit / askUser drops fields:
     *   - askUser: drops questions (result details only include answers)
     *   - planExit: drops questions + planContent (result details only include approved;
     *     planContent is deliberately "" because planExit's second state skips readFileSync)
     * applyEventToMessages must merge from the previous frame's tool card, or the UI regresses.
     */
    function setupAssistantWithPlanExitStart(): UiMessage[] {
        const start = asEv({
            type: "message_start",
            message: { timestamp: "t1", role: "assistant" },
        });
        const started = applyEventToMessages([], start, baseOpts).messages;
        const toolStart = asEv({
            type: "tool_start",
            toolCallId: "tc-plan",
            toolName: "planExit",
        });
        return applyEventToMessages(started, toolStart, baseOpts).messages;
    }

    it("planExit 首次 tool_end 写入 questions + planContent", () => {
        const started = setupAssistantWithPlanExitStart();
        const end = asEv({
            type: "tool_end",
            toolCallId: "tc-plan",
            toolName: "planExit",
            isError: false,
            result: {
                content: [{ type: "text", text: "**Plan: ...**" }],
                details: {
                    questions: [
                        {
                            question: "Approve this plan?",
                            header: "planExit",
                            options: [{ label: "Approve" }, { label: "Reject" }],
                            multiSelect: false,
                        },
                    ],
                    planContent: "# Plan\n\nLong body...",
                    waiting: true,
                },
            },
        });
        const { messages } = applyEventToMessages(started, end, baseOpts);
        const asst = messages[0] as Extract<UiMessage, { kind: "assistant" }>;
        const tool = asst.tools[0];
        assert.ok(tool);
        const details = tool.details as { questions?: unknown; planContent?: string };
        assert.ok(details.questions, "first call must carry questions");
        assert.equal(details.planContent, "# Plan\n\nLong body...");
    });

    it("planExit 二次 tool_end 合并 questions + planContent from prev", () => {
        const started = setupAssistantWithPlanExitStart();
        // First call
        const firstEnd = asEv({
            type: "tool_end",
            toolCallId: "tc-plan",
            toolName: "planExit",
            isError: false,
            result: {
                content: [{ type: "text", text: "preview" }],
                details: {
                    questions: [{ question: "Approve this plan?" }],
                    planContent: "# Original Plan",
                    waiting: true,
                },
            },
        });
        const afterFirst = applyEventToMessages(started, firstEnd, baseOpts).messages;

        // Second call (user approved) — planContent deliberately "" means no re-read
        const secondEnd = asEv({
            type: "tool_end",
            toolCallId: "tc-plan",
            toolName: "planExit",
            isError: false,
            result: {
                content: [{ type: "text", text: "Plan approved." }],
                details: {
                    approved: true,
                    planContent: "",
                },
            },
        });
        const { messages } = applyEventToMessages(afterFirst, secondEnd, baseOpts);
        const asst = messages[0] as Extract<UiMessage, { kind: "assistant" }>;
        const details = asst.tools[0]?.details as {
            questions?: unknown;
            planContent?: string;
            approved?: boolean;
        };
        // Second call must retain: questions (from prev) + planContent (from prev, because new is "")
        assert.ok(details.questions, "questions must be merged from prev");
        assert.equal(
            details.planContent,
            "# Original Plan",
            "planContent must be merged from prev",
        );
        assert.equal(details.approved, true, "approved from new must win");
    });

    it("askUser 二次 tool_end 合并 questions from prev", () => {
        const start = asEv({
            type: "message_start",
            message: { timestamp: "t1", role: "assistant" },
        });
        const started = applyEventToMessages([], start, baseOpts).messages;
        const toolStart = asEv({
            type: "tool_start",
            toolCallId: "tc-ask",
            toolName: "askUser",
        });
        const withStart = applyEventToMessages(started, toolStart, baseOpts).messages;

        // First call
        const firstEnd = asEv({
            type: "tool_end",
            toolCallId: "tc-ask",
            isError: false,
            result: {
                content: [{ type: "text", text: "?" }],
                details: {
                    questions: [{ question: "Q1?" }],
                    waiting: true,
                },
            },
        });
        const afterFirst = applyEventToMessages(withStart, firstEnd, baseOpts).messages;

        // Second call (user answered)
        const secondEnd = asEv({
            type: "tool_end",
            toolCallId: "tc-ask",
            toolName: "askUser",
            isError: false,
            result: {
                content: [{ type: "text", text: "answered" }],
                details: {
                    answers: { "Q1?": "Yes" },
                },
            },
        });
        const { messages } = applyEventToMessages(afterFirst, secondEnd, baseOpts);
        const asst = messages[0] as Extract<UiMessage, { kind: "assistant" }>;
        const details = asst.tools[0]?.details as { questions?: unknown; answers?: unknown };
        assert.ok(details.questions, "askUser questions must be merged from prev");
        assert.deepEqual(details.answers, { "Q1?": "Yes" });
    });
});

describe("applyEventToMessages — 非消息事件不动 messages", () => {
    // run 生命周期 / 队列事件由 workspaceReducer 在 activeSession 守卫之前处理
    // (后台会话也要更新 sidebar 状态点与队列条),这里只断言它们不碰消息列表。
    it("run_start / run_end / turn_end → 返回入参引用", () => {
        const initial = applyEventToMessages(
            [],
            asEv({ type: "message_start", message: { timestamp: "t1", role: "assistant" } }),
            baseOpts,
        ).messages;
        for (const ev of [
            asEv({ type: "run_start" }),
            asEv({ type: "run_end", status: "completed" }),
            asEv({ type: "run_end", status: "aborted" }),
            asEv({ type: "turn_end" }),
        ]) {
            const { messages } = applyEventToMessages(initial, ev, baseOpts);
            assert.equal(messages, initial);
        }
    });
});

describe("applyEventToMessages — failed assistant turns", () => {
    const failedEnd = (ts: number, extra: object = {}) =>
        asEv({
            type: "message_end",
            message: {
                role: "assistant",
                content: [],
                stopReason: "error",
                errorMessage: "fetch failed",
                timestamp: ts,
                ...extra,
            },
        });
    const user: UiMessage = { id: "live-user-1", kind: "user", text: "hi", ts: 1 };

    it("message_end(error) without message_start → one error row, no empty bubble", () => {
        const { messages } = applyEventToMessages([user], failedEnd(10), baseOpts);
        assert.equal(messages.length, 2);
        assert.equal(messages[1]?.kind, "system");
        assert.match(messages[1]?.text ?? "", /fetch failed/);
    });

    it("labels a live model connection failure without changing the raw diagnostic", () => {
        const errorMessage = "Connection error.: other side closed (UND_ERR_SOCKET)";
        const { messages } = applyEventToMessages(
            [user],
            failedEnd(10, { errorMessage }),
            baseOpts,
        );
        assert.deepEqual(messages[1], {
            id: "asst-err-10",
            kind: "system",
            ts: 10,
            text: `⚠ ${errorMessage}`,
            failureKind: "modelConnection",
        });
    });

    it("retry attempts with distinct timestamps collapse to one error row", () => {
        let messages: UiMessage[] = [user];
        for (const ts of [10, 11, 13, 17]) {
            messages = applyEventToMessages(messages, failedEnd(ts), baseOpts).messages;
        }
        assert.equal(messages.length, 2);
        assert.equal(messages.filter((m) => m.kind === "assistant").length, 0);
        assert.equal(messages.filter((m) => m.kind === "system").length, 1);
    });

    it("message_start then empty message_end(error) → placeholder removed, error row kept", () => {
        const start = asEv({
            type: "message_start",
            message: { role: "assistant", timestamp: 10 },
        });
        const started = applyEventToMessages([user], start, baseOpts).messages;
        const { messages } = applyEventToMessages(started, failedEnd(10), baseOpts);
        assert.deepEqual(
            messages.map((m) => m.kind),
            ["user", "system"],
        );
    });

    it("partial text then message_end(error) → bubble keeps text, error row follows", () => {
        const start = asEv({
            type: "message_start",
            message: { role: "assistant", timestamp: 10 },
        });
        const started = applyEventToMessages([user], start, baseOpts).messages;
        const end = failedEnd(10, { content: [{ type: "text", text: "partial" }] });
        const { messages } = applyEventToMessages(started, end, baseOpts);
        assert.deepEqual(
            messages.map((m) => m.kind),
            ["user", "assistant", "system"],
        );
        assert.equal(messages[1]?.text, "partial");
    });

    it("empty message_end(aborted) → nothing appended", () => {
        const end = asEv({
            type: "message_end",
            message: { role: "assistant", content: [], stopReason: "aborted", timestamp: 10 },
        });
        const { messages } = applyEventToMessages([user], end, baseOpts);
        assert.deepEqual(messages, [user]);
    });

    it("failures in separate turns are not merged", () => {
        let messages = applyEventToMessages([user], failedEnd(10), baseOpts).messages;
        messages = [...messages, { id: "live-user-2", kind: "user", text: "again", ts: 20 }];
        messages = applyEventToMessages(messages, failedEnd(30), baseOpts).messages;
        assert.equal(messages.filter((m) => m.kind === "system").length, 2);
    });
});

describe("applyEventToMessages — replayed claude-code child stream", () => {
    // The sidecar replays a claude-code child's persisted transcript as pi-style
    // events (agentSpawner.pushChildMessages). The order has to be pi's, or the
    // tool events find no assistant bubble and degrade to plain text rows.
    const replay = (events: object[]): UiMessage[] => {
        let messages: UiMessage[] = [];
        for (const ev of events)
            messages = applyEventToMessages(messages, asEv(ev), baseOpts).messages;
        return messages;
    };
    const call = {
        role: "assistant",
        timestamp: 101,
        stopReason: "toolUse",
        content: [{ type: "toolCall", id: "t1", name: "Read", arguments: { file_path: "a.ts" } }],
    };
    const answer = {
        role: "assistant",
        timestamp: 102,
        stopReason: "stop",
        content: [{ type: "text", text: "done" }],
    };

    it("renders tool calls as cards inside their bubble, not as fallback rows", () => {
        const messages = replay([
            { type: "message_end", message: { role: "user", timestamp: 100, content: "go" } },
            { type: "message_start", message: call },
            { type: "message_end", message: call },
            { type: "tool_start", toolCallId: "t1", toolName: "Read", args: { file_path: "a.ts" } },
            {
                type: "tool_end",
                toolCallId: "t1",
                toolName: "Read",
                result: { content: [{ type: "text", text: "file body" }] },
                isError: false,
            },
            { type: "message_start", message: answer },
            { type: "message_end", message: answer },
        ]);
        assert.equal(
            messages.filter((m) => m.kind === "tool").length,
            0,
            "a tool event fell through to a fallback text row",
        );
        const assistants = messages.filter(
            (m): m is Extract<UiMessage, { kind: "assistant" }> => m.kind === "assistant",
        );
        assert.equal(assistants.length, 2);
        assert.equal(assistants[0]?.tools[0]?.name, "Read");
        assert.equal(assistants[0]?.tools[0]?.status, "ok");
        assert.equal(assistants[0]?.tools[0]?.resultText, "file body");
        assert.equal(assistants[1]?.text, "done");
    });

    it("the old order (tool_start with no bubble) is exactly what produced fallback rows", () => {
        // Pins the failure mode the order above avoids, so a regression in the
        // sidecar's emit order is recognisable from this test's name.
        const messages = replay([
            { type: "message_end", message: { role: "user", timestamp: 100, content: "go" } },
            { type: "tool_start", toolCallId: "t1", toolName: "Read" },
            { type: "tool_end", toolCallId: "t1", toolName: "Read", result: "x", isError: false },
        ]);
        assert.equal(messages.filter((m) => m.kind === "tool").length, 2);
    });
});

describe("applyEventToMessages — subagent failure status", () => {
    it("agent 的 details.status=error 会让卡片进入 error，即使通用 isError 为 false", () => {
        const started = applyEventToMessages(
            [],
            asEv({ type: "message_start", message: { timestamp: "t1", role: "assistant" } }),
            baseOpts,
        ).messages;
        const withTool = applyEventToMessages(
            started,
            asEv({ type: "tool_start", toolCallId: "tc-agent", toolName: "agent" }),
            baseOpts,
        ).messages;
        const { messages } = applyEventToMessages(
            withTool,
            asEv({
                type: "tool_end",
                toolCallId: "tc-agent",
                toolName: "agent",
                isError: false,
                result: {
                    content: [{ type: "text", text: "subagent error: terminated" }],
                    details: { status: "error", agentType: "reviewer" },
                },
            }),
            baseOpts,
        );
        const asst = messages[0] as Extract<UiMessage, { kind: "assistant" }>;
        assert.equal(asst.tools[0]?.status, "error");
    });
});
