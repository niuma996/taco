/**
 * subagentList pure-function tests — Node 22 built-in `node:test` runner via tsx.
 *
 * Run:
 *   pnpm --filter @taco-ai/desktop test:subagent
 */

import { strict as assert } from "node:assert";
import { describe, it } from "node:test";

import { applyEventToMessages } from "../../../src/lib/chat/applyEventToMessages";
import type { SessionEventLike, UiMessage, UiToolCall } from "../../../src/lib/chat/chatUtils";
import {
    createSessionState,
    getSessionState,
    updateSessionMessages,
} from "../../../src/lib/chat/sessionState";
import {
    createSubagentSelector,
    deriveSubagents,
    filterSubagents,
    formatSubagentElapsed,
    type SubagentEntry,
    shouldAutoOpen,
    subagentDotState,
} from "../../../src/lib/chat/subagentList";
import {
    createEmptyWorkspace,
    type WorkspaceState,
    workspacesReducer,
} from "../../../src/lib/chat/workspaceReducer";

/** Assistant message carrying the given tool calls; ts is irrelevant to derivation. */
function asst(id: string, tools: UiToolCall[]): UiMessage {
    return { id, kind: "assistant", text: "", ts: 0, tools, thinking: [] };
}

function agentTool(over: Partial<UiToolCall> = {}): UiToolCall {
    return {
        id: "call-1",
        name: "agent",
        args: { subagent_type: "Explore", description: "查找 xx", prompt: "去找 xx" },
        status: "running",
        details: { subSessionId: "sub-1", agentType: "Explore" },
        ...over,
    };
}

describe("deriveSubagents — 基本抽取", () => {
    it("从 agent 工具调用抽出条目", () => {
        const out = deriveSubagents([asst("m1", [agentTool()])]);
        assert.equal(out.length, 1);
        assert.deepEqual(out[0], {
            subSessionId: "sub-1",
            agentType: "Explore",
            description: "查找 xx",
            prompt: "去找 xx",
            status: "running",
            firstToolCallId: "call-1",
            isCurrentTurn: true,
        });
    });

    // 后台 spawn 的工具调用在启动那一刻就是 ok（结果是收据而非答案），
    // 所以不能从工具状态推断存活；只有 workspace 的后台记录知道真相。
    it("后台子代理运行中显示为 background，而非 ok", () => {
        const launched = agentTool({ status: "ok" });
        const out = deriveSubagents([asst("m1", [launched])], { "call-1": "running" });
        assert.equal(out[0]?.status, "background");
    });

    it("后台子代理结束后显示真实结果", () => {
        const launched = agentTool({ status: "ok" });
        assert.equal(
            deriveSubagents([asst("m1", [launched])], { "call-1": "completed" })[0]?.status,
            "ok",
        );
        assert.equal(
            deriveSubagents([asst("m1", [launched])], { "call-1": "error" })[0]?.status,
            "error",
        );
        // 用户主动停止不是失败：独立的 aborted 态，不渲染成 error。
        assert.equal(
            deriveSubagents([asst("m1", [launched])], { "call-1": "aborted" })[0]?.status,
            "aborted",
        );
    });

    it("同步子代理不受后台记录影响", () => {
        const out = deriveSubagents([asst("m1", [agentTool({ status: "running" })])], {});
        assert.equal(out[0]?.status, "running");
    });

    it("忽略非 agent 工具", () => {
        const shell: UiToolCall = { id: "c2", name: "shell", args: {}, status: "ok" };
        const historicalContinuation: UiToolCall = {
            id: "legacy-continue",
            name: "agentContinue",
            args: { subSessionId: "sub-legacy", prompt: "continue" },
            status: "ok",
            details: { subSessionId: "sub-legacy" },
        };
        assert.equal(
            deriveSubagents([asst("m1", [shell, historicalContinuation])]).length,
            0,
            "removed tools remain ordinary history, not subagent topology",
        );
    });

    it("跳过 user / system / tool 类型消息", () => {
        const msgs: UiMessage[] = [
            { id: "u1", kind: "user", text: "hi", ts: 0 },
            { id: "s1", kind: "system", text: "x", ts: 0 },
            { id: "t1", kind: "tool", text: "orphan", ts: 0 },
        ];
        assert.equal(deriveSubagents(msgs).length, 0);
    });

    it("空输入返回空数组", () => {
        assert.deepEqual(deriveSubagents([]), []);
    });
});

describe("deriveSubagents — 状态映射", () => {
    it("running / ok / error 直接映射", () => {
        const out = deriveSubagents([
            asst("m1", [
                agentTool({ id: "c1", status: "running", details: { subSessionId: "s1" } }),
                agentTool({ id: "c2", status: "ok", details: { subSessionId: "s2" } }),
                agentTool({ id: "c3", status: "error", details: { subSessionId: "s3" } }),
            ]),
        ]);
        assert.deepEqual(
            out.map((e) => e.status),
            ["running", "ok", "error"],
        );
    });

    it("缺 subSessionId 一律 detached，即便工具还在 running", () => {
        const out = deriveSubagents([
            asst("m1", [agentTool({ status: "running", details: undefined })]),
        ]);
        assert.equal(out[0]?.status, "detached");
        assert.equal(out[0]?.subSessionId, null);
    });

    it("旧错误结果正文里的子会话引用不再恢复 → detached", () => {
        const entries = deriveSubagents([
            asst("history", [
                agentTool({
                    id: "a1",
                    status: "error",
                    details: { status: "error", agentType: "reviewer" },
                    resultText:
                        "subagent error: failed\n\n[subagent session: 01a19a58-63ef-7560-a35c-d5f268b567c6]",
                }),
            ]),
        ]);
        assert.equal(entries[0]?.subSessionId, null);
        assert.equal(entries[0]?.status, "detached");
    });

    it("details 存在但 subSessionId 非字符串 → detached", () => {
        const out = deriveSubagents([asst("m1", [agentTool({ details: { subSessionId: 42 } })])]);
        assert.equal(out[0]?.status, "detached");
    });
});

describe("deriveSubagents — 字段回落", () => {
    it("保留同步子代理主动停止的状态", () => {
        const out = deriveSubagents([
            asst("m1", [
                agentTool({
                    status: "error",
                    details: { status: "aborted", subSessionId: "sub-1", agentType: "Explore" },
                }),
            ]),
        ]);
        assert.equal(out[0]?.status, "aborted");
    });

    it("agentType 取 details 优先，其次 args.subagent_type，最后 'agent'", () => {
        const out = deriveSubagents([
            asst("m1", [
                agentTool({
                    id: "c1",
                    details: { subSessionId: "s1", agentType: "FromDetails" },
                    args: { subagent_type: "FromArgs" },
                }),
                agentTool({
                    id: "c2",
                    details: { subSessionId: "s2" },
                    args: { subagent_type: "FromArgs" },
                }),
                agentTool({ id: "c3", details: { subSessionId: "s3" }, args: {} }),
            ]),
        ]);
        assert.deepEqual(
            out.map((e) => e.agentType),
            ["FromDetails", "FromArgs", "agent"],
        );
    });

    it("description / prompt 缺失回落空串", () => {
        const out = deriveSubagents([
            asst("m1", [agentTool({ args: {}, details: { subSessionId: "s1" } })]),
        ]);
        assert.equal(out[0]?.description, "");
        assert.equal(out[0]?.prompt, "");
    });

    it("args 为 null / 非对象时不抛，回落空串", () => {
        const out = deriveSubagents([
            asst("m1", [agentTool({ id: "c1", args: null, details: { subSessionId: "s1" } })]),
            asst("m2", [agentTool({ id: "c2", args: "oops", details: { subSessionId: "s2" } })]),
        ]);
        assert.equal(out.length, 2);
        assert.equal(out[0]?.description, "");
        assert.equal(out[1]?.description, "");
    });
});

describe("deriveSubagents — 容错与顺序", () => {
    it("坏项被跳过，其余条目仍然产出", () => {
        const broken = { id: "bad", name: "agent" } as unknown as UiToolCall;
        const out = deriveSubagents([asst("m1", [broken, agentTool({ id: "c2" })])]);
        assert.equal(out.length, 1);
        assert.equal(out[0]?.firstToolCallId, "c2");
    });

    it("tools 字段缺失的 assistant 消息不抛", () => {
        const msg = {
            id: "m1",
            kind: "assistant",
            text: "",
            ts: 0,
            thinking: [],
        } as unknown as UiMessage;
        assert.deepEqual(deriveSubagents([msg]), []);
    });

    it("顺序与消息流一致（按首次出现）", () => {
        const out = deriveSubagents([
            asst("m1", [agentTool({ id: "c1", details: { subSessionId: "s1" } })]),
            asst("m2", [agentTool({ id: "c2", details: { subSessionId: "s2" } })]),
            asst("m3", [agentTool({ id: "c3", details: { subSessionId: "s1" } })]),
        ]);
        assert.deepEqual(
            out.map((e) => e.subSessionId),
            ["s1", "s2"],
        );
    });
});

describe("deriveSubagents — current turn marking", () => {
    const user = (id: string): UiMessage => ({ id, kind: "user", text: "go", ts: 0 });

    it("marks subagents spawned after the latest user message only", () => {
        const out = deriveSubagents([
            user("u1"),
            asst("a1", [
                agentTool({
                    id: "old",
                    details: { subSessionId: "sub-old", agentType: "Explore" },
                }),
            ]),
            user("u2"),
            asst("a2", [
                agentTool({
                    id: "new",
                    details: { subSessionId: "sub-new", agentType: "Explore" },
                }),
            ]),
        ]);
        assert.deepEqual(
            out.map((e) => [e.subSessionId, e.isCurrentTurn]),
            [
                ["sub-old", false],
                ["sub-new", true],
            ],
        );
    });

    it("marks a child current when any occurrence follows the latest user message", () => {
        const out = deriveSubagents([
            asst("a1", [
                agentTool({
                    id: "old",
                    details: { subSessionId: "sub-1", agentType: "Explore" },
                }),
            ]),
            user("u1"),
            asst("a2", [
                agentTool({
                    id: "again",
                    details: { subSessionId: "sub-1", agentType: "Explore" },
                }),
            ]),
        ]);
        assert.equal(out.length, 1);
        assert.equal(out[0]?.isCurrentTurn, true);
    });

    it("marks everything current when there is no user message", () => {
        const out = deriveSubagents([asst("a1", [agentTool()])]);
        assert.equal(out[0]?.isCurrentTurn, true);
    });
});

describe("deriveSubagents — timing and duration formatting", () => {
    it("reads startedAt and settledAt from tool details", () => {
        const out = deriveSubagents([
            asst("a1", [
                agentTool({
                    status: "ok",
                    details: {
                        subSessionId: "sub-1",
                        agentType: "Explore",
                        startedAt: 1_000,
                        settledAt: 65_000,
                    },
                }),
            ]),
        ]);
        assert.equal(out[0]?.startedAt, 1_000);
        assert.equal(out[0]?.settledAt, 65_000);
    });

    it("drops settledAt for an active run and keeps the later occurrence's timing", () => {
        const active = deriveSubagents(
            [
                asst("a1", [
                    agentTool({
                        status: "running",
                        details: {
                            subSessionId: "sub-1",
                            agentType: "Explore",
                            startedAt: 1_000,
                            settledAt: 2_000,
                        },
                    }),
                ]),
            ],
            { "call-1": "running" },
        );
        assert.equal(active[0]?.startedAt, 1_000);
        assert.equal(active[0]?.settledAt, undefined);

        const merged = deriveSubagents([
            asst("a1", [
                agentTool({
                    status: "ok",
                    details: { subSessionId: "sub-1", agentType: "Explore", startedAt: 1_000 },
                }),
            ]),
            asst("a2", [
                agentTool({
                    id: "call-2",
                    status: "running",
                    details: { subSessionId: "sub-1", agentType: "Explore", startedAt: 5_000 },
                }),
            ]),
        ]);
        assert.equal(merged[0]?.startedAt, 5_000);
        assert.equal(merged[0]?.settledAt, undefined);
    });

    it("formats elapsed time in s, m, and h", () => {
        assert.equal(formatSubagentElapsed(0), "0s");
        assert.equal(formatSubagentElapsed(59_999), "59s");
        assert.equal(formatSubagentElapsed(60_000), "1m");
        assert.equal(formatSubagentElapsed(3_599_999), "59m");
        assert.equal(formatSubagentElapsed(3_600_000), "1h");
        assert.equal(formatSubagentElapsed(-500), "0s");
    });
});

describe("filterSubagents", () => {
    const entries: SubagentEntry[] = [
        {
            subSessionId: "s1",
            agentType: "Explore",
            description: "查找配置",
            prompt: "",
            status: "ok",
            firstToolCallId: "c1",
            isCurrentTurn: false,
        },
        {
            subSessionId: "s2",
            agentType: "Plan",
            description: "设计方案",
            prompt: "",
            status: "running",
            firstToolCallId: "c2",
            isCurrentTurn: false,
        },
    ];

    it("空 query 返回全部", () => {
        assert.equal(filterSubagents(entries, "").length, 2);
        assert.equal(filterSubagents(entries, "   ").length, 2);
    });

    it("匹配 agentType，大小写不敏感", () => {
        assert.equal(filterSubagents(entries, "explore").length, 1);
    });

    it("匹配 description", () => {
        assert.equal(filterSubagents(entries, "设计").length, 1);
    });

    it("无命中返回空数组", () => {
        assert.deepEqual(filterSubagents(entries, "zzz"), []);
    });
});

describe("subagentDotState", () => {
    const mk = (status: SubagentEntry["status"]): SubagentEntry => ({
        subSessionId: "s",
        agentType: "a",
        description: "",
        prompt: "",
        status,
        firstToolCallId: "c",
        isCurrentTurn: false,
    });

    it("空列表 → none", () => {
        assert.equal(subagentDotState([]), "none");
    });

    it("有 running → active", () => {
        assert.equal(subagentDotState([mk("ok"), mk("running")]), "active");
    });

    it("全终态 → idle", () => {
        assert.equal(subagentDotState([mk("ok"), mk("error"), mk("detached")]), "idle");
    });
});

describe("shouldAutoOpen", () => {
    const running = (id: string): SubagentEntry => ({
        subSessionId: id,
        agentType: "Explore",
        description: "",
        prompt: "",
        status: "running",
        firstToolCallId: `c-${id}`,
        isCurrentTurn: false,
    });
    const done = (id: string): SubagentEntry => ({ ...running(id), status: "ok" });
    const background = (id: string): SubagentEntry => ({ ...running(id), status: "background" });
    const detached: SubagentEntry = {
        subSessionId: null,
        agentType: "Explore",
        description: "",
        prompt: "",
        status: "detached",
        firstToolCallId: "c-x",
        isCurrentTurn: false,
    };

    it("新出现的 running 子代理 → 返回其 id", () => {
        assert.equal(shouldAutoOpen(new Set(), [running("s1")], false), "s1");
    });

    it("新出现的 background 子代理同样触发（子代理仍在跑，只是工具调用已回执）", () => {
        assert.equal(shouldAutoOpen(new Set(), [background("s1")], false), "s1");
    });

    it("已在上一次集合里的 running 不触发", () => {
        assert.equal(shouldAutoOpen(new Set(["s1"]), [running("s1")], false), null);
    });

    it("本轮已自动开过 → 不再触发", () => {
        assert.equal(shouldAutoOpen(new Set(), [running("s1")], true), null);
    });

    it("历史回放（新增但已是终态）不触发", () => {
        assert.equal(shouldAutoOpen(new Set(), [done("s1"), done("s2")], false), null);
    });

    it("detached（无 subSessionId）不触发", () => {
        assert.equal(shouldAutoOpen(new Set(), [detached], false), null);
    });

    it("同一 tick 多个新 running 只取第一个", () => {
        assert.equal(shouldAutoOpen(new Set(), [running("s1"), running("s2")], false), "s1");
    });

    it("混合：跳过已知的与终态的，命中第一个新 running", () => {
        const next = [done("s0"), running("s1"), running("s2")];
        assert.equal(shouldAutoOpen(new Set(["s1"]), next, false), "s2");
    });
});

describe("conversation rounds", () => {
    it("keeps one child row and uses the latest continuation identity", () => {
        const entries = deriveSubagents([
            asst("spawn", [agentTool({ status: "error" })]),
            asst("chat", [
                {
                    id: "chat-1",
                    name: "chatToAgent",
                    args: { subSessionId: "sub-1", prompt: "continue" },
                    status: "ok",
                    details: {
                        subSessionId: "sub-1",
                        messageId: "msg-1",
                        runId: "run-1",
                        status: "completed",
                    },
                },
            ]),
        ]);
        assert.equal(entries.length, 1);
        assert.equal(entries[0].agentType, "Explore");
        assert.equal(entries[0].status, "ok");
        assert.equal(entries[0].conversationStatus, "completed");
        assert.equal(entries[0].conversationRunId, "run-1");
        assert.equal(entries[0].conversationToolCallId, "chat-1");
        assert.equal(entries[0].prompt, "去找 xx");
    });

    it("keeps the active run visible while another message is queued", () => {
        const entries = deriveSubagents(
            [
                asst("spawn", [
                    agentTool({
                        status: "running",
                        details: { subSessionId: "sub-1", runId: "run-1" },
                    }),
                ]),
                asst("chat", [
                    {
                        id: "chat-1",
                        name: "chatToAgent",
                        args: { subSessionId: "sub-1" },
                        status: "ok",
                        details: { subSessionId: "sub-1", status: "queued", messageId: "msg-2" },
                    },
                ]),
            ],
            { "call-1": "running" },
            { "call-1": "run-1" },
        );
        assert.equal(entries[0].status, "background");
    });
});

describe("newer peer continuation", () => {
    it("does not overwrite the current run outcome with an older parent receipt", () => {
        const entries = deriveSubagents(
            [
                asst("spawn", [
                    agentTool({
                        status: "error",
                        details: { subSessionId: "sub-1", runId: "run-new", status: "error" },
                    }),
                ]),
                asst("old-chat", [
                    {
                        id: "old-chat",
                        name: "chatToAgent",
                        status: "ok",
                        args: { subSessionId: "sub-1" },
                        details: { subSessionId: "sub-1", runId: "run-old", status: "completed" },
                    },
                ]),
            ],
            { "call-1": "error" },
            { "call-1": "run-new" },
        );
        assert.equal(entries[0].status, "error");
        assert.equal(entries[0].conversationRunId, "run-new");
    });
});

describe("deriveSubagents — current turn through continuation", () => {
    it("marks a historical child current when chatToAgent runs after the latest user message", () => {
        const entries = deriveSubagents([
            asst("spawn", [agentTool({ id: "spawn", details: { subSessionId: "sub-1" } })]),
            { id: "u1", kind: "user", text: "continue", ts: 2 },
            asst("chat", [
                {
                    id: "chat-1",
                    name: "chatToAgent",
                    args: { subSessionId: "sub-1" },
                    status: "ok",
                    details: {
                        subSessionId: "sub-1",
                        status: "started",
                        runId: "run-1",
                    },
                },
            ]),
        ]);
        assert.equal(entries[0]?.isCurrentTurn, true);
    });
});

describe("createSubagentSelector", () => {
    it("reuses the entries array across streaming text/thinking deltas and recomputes on tool/background/session changes", () => {
        const selector = createSubagentSelector();
        const opts = { suppressedThinking: false, now: 100 };
        const bg = { "call-1": "running" as const };
        const runIds = { "call-1": "run-1" };

        let s = updateSessionMessages(createSessionState(), [asst("live-asst-1", [agentTool()])]);
        const initial = selector(s.subagentInputVersion, s.messages, bg, runIds);
        assert.equal(initial.length, 1);

        // text_delta keeps subagentInputVersion and entries reference stable.
        s = updateSessionMessages(
            s,
            applyEventToMessages(
                s.messages,
                {
                    type: "message_update",
                    message: { timestamp: "1", role: "assistant" },
                    assistantMessageEvent: { type: "text_delta", delta: "hi" },
                } as unknown as SessionEventLike,
                opts,
            ).messages,
        );
        assert.equal(selector(s.subagentInputVersion, s.messages, bg, runIds), initial);

        // thinking_start / thinking_delta keep subagentInputVersion and entries reference stable.
        s = updateSessionMessages(
            s,
            applyEventToMessages(
                s.messages,
                {
                    type: "message_update",
                    message: { timestamp: "1", role: "assistant" },
                    assistantMessageEvent: { type: "thinking_start", contentIndex: 0 },
                } as unknown as SessionEventLike,
                opts,
            ).messages,
        );
        s = updateSessionMessages(
            s,
            applyEventToMessages(
                s.messages,
                {
                    type: "message_update",
                    message: { timestamp: "1", role: "assistant" },
                    assistantMessageEvent: {
                        type: "thinking_delta",
                        contentIndex: 0,
                        delta: "thinking",
                    },
                } as unknown as SessionEventLike,
                opts,
            ).messages,
        );
        assert.equal(selector(s.subagentInputVersion, s.messages, bg, runIds), initial);

        // Background record change recomputes.
        const settled = selector(
            s.subagentInputVersion,
            s.messages,
            { "call-1": "completed" },
            runIds,
        );
        assert.notEqual(settled, initial);
        assert.equal(settled[0]?.status, "ok");

        // New tool call advances subagentInputVersion and recomputes.
        s = updateSessionMessages(
            s,
            applyEventToMessages(
                s.messages,
                {
                    type: "tool_start",
                    toolCallId: "call-2",
                    toolName: "agent",
                    args: { subagent_type: "Plan", description: "plan" },
                } as unknown as SessionEventLike,
                opts,
            ).messages,
        );
        const withSecond = selector(s.subagentInputVersion, s.messages, bg, runIds);
        assert.notEqual(withSecond, initial);
        assert.equal(withSecond.length, 2);

        // Switching to another session recomputes even when both hold non-empty messages.
        const other = updateSessionMessages(createSessionState(), [
            asst("other-asst", [
                agentTool({ id: "other-call", details: { subSessionId: "sub-x" } }),
            ]),
        ]);
        const otherEntries = selector(other.subagentInputVersion, other.messages, {}, {});
        assert.notEqual(otherEntries, withSecond);
        assert.equal(otherEntries[0]?.subSessionId, "sub-x");
    });

    it("recomputes after RESTORE_SESSION_SNAPSHOT with runtime replaces messages", () => {
        const selector = createSubagentSelector();
        let state: Record<string, WorkspaceState> = { "/w": createEmptyWorkspace("/w") };
        state = workspacesReducer(state, {
            type: "RESTORE_SESSION_SNAPSHOT",
            cwd: "/w",
            sid: "s1",
            sessionKind: "main",
            messages: [asst("m1", [agentTool()])],
            runtime: {
                operation: null,
                pendingAskUserToolCallIds: [],
                inFlightAgentToolCallIds: [],
                settledBackgroundSubSessionIds: [],
                pendingCommandPermissions: [],
                queues: [],
                tools: [],
            },
        });
        const firstSession = getSessionState(state["/w"], "s1");
        assert.ok(firstSession);
        const firstEntries = selector(
            firstSession.subagentInputVersion,
            firstSession.messages,
            firstSession.backgroundSubagents,
            firstSession.backgroundRunIds,
        );
        assert.equal(firstEntries.length, 1);

        state = workspacesReducer(state, {
            type: "RESTORE_SESSION_SNAPSHOT",
            cwd: "/w",
            sid: "s1",
            sessionKind: "main",
            messages: [
                asst("m1", [
                    agentTool(),
                    agentTool({
                        id: "call-2",
                        details: { subSessionId: "sub-2", agentType: "Plan" },
                    }),
                ]),
            ],
            runtime: {
                operation: null,
                pendingAskUserToolCallIds: [],
                inFlightAgentToolCallIds: [],
                settledBackgroundSubSessionIds: [],
                pendingCommandPermissions: [],
                queues: [],
                tools: [],
            },
        });
        const secondSession = getSessionState(state["/w"], "s1");
        assert.ok(secondSession);
        assert.ok(secondSession.subagentInputVersion > firstSession.subagentInputVersion);
        const secondEntries = selector(
            secondSession.subagentInputVersion,
            secondSession.messages,
            secondSession.backgroundSubagents,
            secondSession.backgroundRunIds,
        );
        assert.equal(secondEntries.length, 2);
    });
});
