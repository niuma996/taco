import assert from "node:assert/strict";
import { test } from "node:test";
import { asSessionId, asToolCallId, asWorkspaceId, type ServerPush } from "@taco-ai/protocol";
import { normalizePushFrame, type SidecarAction } from "../../../src/hooks/useSidecarStream";
import { createSessionState, getSessionState } from "../../../src/lib/chat/sessionState";
import { deriveSubagents } from "../../../src/lib/chat/subagentList";
import type { WorkspaceState } from "../../../src/lib/chat/workspaceReducer";
import {
    createEmptyWorkspace,
    type WorkspaceAction,
    workspacesReducer,
} from "../../../src/lib/chat/workspaceReducer";

const owner = {
    parentSessionId: "parent",
    parentToolCallId: "spawn-1",
    subSessionId: "child",
    agentType: "reviewer",
};
const started = { type: "SUBAGENT_STARTED" as const, cwd: "/w", ...owner, runId: "run-new" };
const settled = {
    type: "SUBAGENT_SETTLED" as const,
    cwd: "/w",
    ...owner,
    outcome: "completed" as const,
};

function initial(): Record<string, WorkspaceState> {
    const ws = createEmptyWorkspace("/w");
    ws.activeSession = "parent";
    ws.sessionStatesById.parent = {
        ...createSessionState(),
        backgroundSubagents: { "spawn-1": "completed" },
        messages: [
            {
                id: "spawn",
                kind: "assistant",
                ts: 1,
                text: "",
                thinking: [],
                tools: [
                    {
                        id: "spawn-1",
                        name: "agent",
                        args: { description: "review" },
                        status: "ok",
                        details: { subSessionId: "child", status: "completed" },
                    },
                ],
            },
        ],
    };
    ws.subagentSpawned = {
        "parent:spawn-1": {
            subSessionId: "child",
            agentType: "reviewer",
            parentToolCallId: "spawn-1",
        },
    };
    return { "/w": ws };
}

function row(state: ReturnType<typeof initial>) {
    assert.ok(state, "lifecycle action must return workspace state");
    const parent = getSessionState(state["/w"], "parent");
    assert.ok(parent);
    const entries = deriveSubagents(parent.messages, parent.backgroundSubagents);
    assert.equal(entries.length, 1);
    return entries[0];
}

test("started -> old settled -> current settled updates only the existing execution", () => {
    const before = initial();
    let state = workspacesReducer(before, started);
    assert.ok(state, "started must return workspace state");
    const parent = getSessionState(state["/w"], "parent");
    assert.equal(row(state)?.status, "background");
    assert.equal(parent?.backgroundRunIds["spawn-1"], "run-new");
    assert.deepEqual(parent?.agentToolPending, {});
    assert.deepEqual(state["/w"].subagentSpawned, before["/w"].subagentSpawned);
    assert.equal(
        getSessionState(state["/w"], "child"),
        undefined,
        "started must not attach a child",
    );
    const card = parent?.messages[0];
    assert.equal(card?.kind === "assistant" && card.tools[0]?.status, "running");
    assert.equal(
        before["/w"].sessionStatesById.parent.messages[0]?.kind === "assistant" &&
            before["/w"].sessionStatesById.parent.messages[0].tools[0]?.status,
        "ok",
    );

    for (const runId of ["run-old", undefined]) {
        const stale = workspacesReducer(state, { ...settled, runId, outcome: "error" });
        assert.equal(stale, state);
        assert.equal(row(stale)?.status, "background");
    }
    state = workspacesReducer(state, { ...settled, runId: "run-new", outcome: "aborted" });
    assert.equal(row(state)?.status, "aborted");
    const done = getSessionState(state["/w"], "parent")?.messages[0];
    assert.equal(
        done?.kind === "assistant" && (done.tools[0]?.details as { status: string }).status,
        "aborted",
    );
    assert.equal(
        workspacesReducer(state, started),
        state,
        "replayed started must not resurrect a completed run",
    );
    assert.equal(workspacesReducer(state, { ...settled, runId: "run-new" }), state);

    state = workspacesReducer(state, { ...started, runId: "run-next" });
    assert.equal(row(state)?.status, "background");
    assert.equal(workspacesReducer(state, { ...settled, runId: "run-new" }), state);
    state = workspacesReducer(state, { ...settled, runId: "run-next" });
    assert.equal(row(state)?.status, "ok");
});

test("started requires existing matching ownership and never creates or reparents a child", () => {
    for (const patch of [
        { parentSessionId: "other" },
        { subSessionId: "other-child" },
        { parentToolCallId: "send-call" },
        { runId: "" },
    ]) {
        const state = initial();
        assert.equal(workspacesReducer(state, { ...started, ...patch }), state);
    }
    const state = { "/w": createEmptyWorkspace("/w") };
    assert.equal(workspacesReducer(state, started), state);
    const conflict = initial();
    conflict["/w"].subagentSpawned["parent:spawn-1"].subSessionId = "another-child";
    assert.equal(workspacesReducer(conflict, started), conflict);
});

test("started can recover ownership from an existing historical card without a spawned push", () => {
    const state = initial();
    state["/w"].subagentSpawned = {};
    const next = workspacesReducer(state, started);
    assert.equal(row(next)?.status, "background");
    assert.deepEqual(next["/w"].subagentSpawned, {});
});

test("started stays with its parent across selection and old frames cannot complete another parent", () => {
    let state = workspacesReducer(initial(), { type: "SELECT_SESSION", cwd: "/w", sid: "other" });
    state = workspacesReducer(state, started);
    assert.equal(row(state)?.status, "background");
    assert.equal(getSessionState(state["/w"], "other"), undefined);
    assert.equal(
        workspacesReducer(state, { ...settled, parentSessionId: "other", runId: "run-new" }),
        state,
    );
    state = workspacesReducer(state, { ...settled, runId: "run-new" });
    assert.equal(row(state)?.status, "ok");
});

test("wire started and settled retain run identity through normalization", () => {
    let state = initial();
    for (const [method, params, expected] of [
        ["subagent.started", { ...owner, runId: "run-new" }, "background"],
        ["subagent.settled", { ...owner, runId: "run-old", outcome: "error" }, "background"],
        ["subagent.settled", { ...owner, runId: "run-new", outcome: "completed" }, "ok"],
    ] as const) {
        const frame: ServerPush = {
            jsonrpc: "2.0",
            method,
            workspace: asWorkspaceId("/w"),
            session: asSessionId("parent"),
            params,
        };
        normalizePushFrame(frame, (action) => {
            state = workspacesReducer(state, action as WorkspaceAction);
        });
        assert.equal(row(state)?.status, expected);
    }
});

test("attach restores active continuation runs after historical background completion", () => {
    for (const active of [true, false]) {
        const state = initial();
        const messages = state["/w"].sessionStatesById.parent.messages;
        state["/w"].activeSession = "other";
        state["/w"].loadingSessionId = "parent";
        const next = workspacesReducer(state, {
            type: "ATTACH",
            cwd: "/w",
            sid: "parent",
            messages,
            makeActive: active,
            inFlightAgentToolCallIds: [],
            settledBackgroundSubSessionIds: ["child"],
            activeSubagentChatRuns: [
                {
                    ...owner,
                    parentSessionId: asSessionId("parent"),
                    subSessionId: asSessionId("child"),
                    runId: "run-new",
                    startedAt: 1_000,
                },
                {
                    ...owner,
                    parentSessionId: asSessionId("parent"),
                    subSessionId: asSessionId("unknown-child"),
                    parentToolCallId: "unknown-spawn",
                    runId: "unknown-run",
                    startedAt: 1_000,
                },
            ],
        });
        assert.equal(
            getSessionState(next["/w"], "parent")?.backgroundSubagents["spawn-1"],
            "running",
            "an authoritative active continuation supersedes the cached terminal spawn outcome",
        );
        assert.equal(row(next)?.status, "background");
        assert.equal(getSessionState(next["/w"], "parent")?.backgroundRunIds["spawn-1"], "run-new");
        assert.deepEqual(next["/w"].subagentSpawned, state["/w"].subagentSpawned);
        assert.equal(workspacesReducer(next, { ...settled, runId: "old" }), next);
        assert.equal(row(workspacesReducer(next, { ...settled, runId: "run-new" }))?.status, "ok");
    }
});

for (const payload of ["metadata", "signals", "execution"] as const) {
    test(`attach ${payload} restores a new continuation on a current cache already marked running`, () => {
        const state = workspacesReducer(initial(), { ...started, runId: "run-old" });
        state["/w"].sessionStatesById.parent = {
            ...state["/w"].sessionStatesById.parent,
            sync: "current",
            historyLoaded: true,
            pending: true,
        };
        // Optimistic parent pending remains independent of child continuation metadata.
        state["/w"].sessionStatesById.other = { ...createSessionState(), pending: true };
        const before = state["/w"].sessionStatesById.parent;
        const action: WorkspaceAction = {
            type: "ATTACH",
            cwd: "/w",
            sid: "parent",
            messages: [],
            makeActive: true,
            activeSubagentChatRuns: [
                {
                    ...owner,
                    parentSessionId: asSessionId("parent"),
                    subSessionId: asSessionId("child"),
                    runId: "run-new",
                    startedAt: 1_000,
                },
            ],
            ...(payload === "signals"
                ? { inFlightAgentToolCallIds: [], settledBackgroundSubSessionIds: [] }
                : {}),
            ...(payload === "execution" ? { execution: "idle" } : {}),
        };
        const next = workspacesReducer(state, action);
        const parent = getSessionState(next["/w"], "parent");
        assert.ok(parent);
        assert.notEqual(next, state);
        assert.equal(next["/w"].activeSession, "parent");
        assert.equal(parent.sync, "current");
        assert.equal(parent.historyLoaded, true);
        assert.equal(parent.backgroundRunIds["spawn-1"], "run-new");
        assert.deepEqual(parent.backgroundSubagents, { "spawn-1": "running" });
        assert.equal(row(next)?.status, "background");
        assert.equal(row(next)?.conversationRunId, "run-new");
        const card = parent.messages[0];
        assert.equal(card?.kind, "assistant");
        if (card?.kind !== "assistant") return assert.fail("missing cached spawn card");
        assert.equal(card.id, before.messages[0].id);
        assert.equal(card.tools[0].status, "running");
        assert.equal((card.tools[0].details as { runId: string }).runId, "run-new");
        assert.equal(parent.execution, payload === "execution" ? "idle" : "unknown");
        if (payload === "execution") {
            assert.equal(getSessionState(next["/w"], "parent")?.pending, false);
            assert.equal(getSessionState(next["/w"], "other")?.pending, true);
        } else {
            assert.equal(getSessionState(next["/w"], "parent")?.pending, true);
            assert.equal(next["/w"].sessionStatesById.other, state["/w"].sessionStatesById.other);
            assert.equal(workspacesReducer(next, action), next, "repeated metadata is a no-op");
        }
        assert.equal(before.backgroundRunIds["spawn-1"], "run-old");
        assert.equal(next["/w"].subagentSpawned, state["/w"].subagentSpawned);
        assert.equal(getSessionState(next["/w"], "child"), undefined);
        assert.equal(workspacesReducer(next, { ...settled, runId: "run-old" }), next);
        assert.equal(row(workspacesReducer(next, { ...settled, runId: "run-new" }))?.status, "ok");
    });
}

test("authoritative runtime snapshot restores active continuation identity", () => {
    const state = initial();
    const next = workspacesReducer(state, {
        type: "RESTORE_SESSION_SNAPSHOT",
        cwd: "/w",
        sid: "parent",
        sessionKind: "main",
        messages: state["/w"].sessionStatesById.parent.messages,
        runtime: {
            operation: null,
            tools: [],
            queues: [],
            pendingCommandPermissions: [],
            inFlightAgentToolCallIds: [],
            settledBackgroundSubSessionIds: ["child"],
            pendingAskUserToolCallIds: [],
            activeSubagentChatRuns: [
                {
                    ...owner,
                    parentSessionId: asSessionId("parent"),
                    subSessionId: asSessionId("child"),
                    runId: "run-new",
                    startedAt: 1_000,
                },
            ],
        },
    });
    assert.equal(row(next)?.status, "background");
    assert.equal(workspacesReducer(next, { ...settled, runId: "old" }), next);
});

test("late queued receipt inherits its already settled continuation without resurrecting it", () => {
    const state = initial();
    const parent = state["/w"].sessionStatesById.parent.messages[0];
    assert.equal(parent.kind, "assistant");
    if (parent.kind !== "assistant") return;
    parent.tools.push({
        id: "send-1",
        name: "chatToAgent",
        status: "running",
        args: { subSessionId: "child", prompt: "continue" },
    });
    let next = workspacesReducer(state, { ...started, messageId: "message-1" });
    next = workspacesReducer(next, { ...settled, runId: "run-new" });
    next = workspacesReducer(next, {
        type: "APPLY_EVENT",
        cwd: "/w",
        sid: "parent",
        now: 2,
        suppressedThinking: false,
        ev: {
            type: "tool_end",
            toolCallId: asToolCallId("send-1"),
            toolName: "chatToAgent",
            isError: false,
            result: {
                details: {
                    subSessionId: "child",
                    messageId: "message-1",
                    status: "queued",
                    effectiveDelivery: "queued",
                },
            },
        },
    });
    const message = getSessionState(next["/w"], "parent")?.messages[0];
    assert.equal(message?.kind, "assistant");
    if (message?.kind !== "assistant") return;
    assert.equal((message.tools[1].details as { status: string }).status, "completed");
    assert.equal((message.tools[1].details as { runId: string }).runId, "run-new");
    assert.deepEqual(getSessionState(next["/w"], "parent")?.agentToolPending, {});
});

test("queued message starts by message identity without adopting another message's run", () => {
    const state = initial();
    const parent = state["/w"].sessionStatesById.parent.messages[0];
    if (parent.kind !== "assistant") return;
    parent.tools.push(
        ...["message-1", "message-2"].map((messageId) => ({
            id: messageId,
            name: "chatToAgent",
            args: { subSessionId: "child" },
            status: "ok" as const,
            details: { subSessionId: "child", messageId, status: "queued" },
        })),
    );
    const next = workspacesReducer(state, { ...started, messageId: "message-1" });
    const message = getSessionState(next["/w"], "parent")?.messages[0];
    if (message?.kind !== "assistant") return assert.fail("missing assistant");
    assert.equal((message.tools[1].details as { status: string }).status, "started");
    assert.equal((message.tools[1].details as { runId: string }).runId, "run-new");
    assert.equal((message.tools[2].details as { status: string }).status, "queued");
});

test("peer sender receives continuation state without gaining child ownership", () => {
    let state = initial();
    state = workspacesReducer(state, {
        type: "CHILD_MESSAGE_EVENT",
        cwd: "/w",
        subSessionId: "peer",
        now: 2,
        suppressedThinking: false,
        ev: {
            type: "message_end",
            message: {
                role: "assistant",
                timestamp: 2,
                content: [{ type: "text", text: "" }],
            },
        },
    });
    state = workspacesReducer(state, {
        type: "CHILD_MESSAGE_EVENT",
        cwd: "/w",
        subSessionId: "peer",
        now: 3,
        suppressedThinking: false,
        ev: {
            type: "tool_start",
            toolCallId: asToolCallId("send-peer"),
            toolName: "chatToAgent",
            args: { subSessionId: "child", prompt: "check" },
        },
    });
    state = workspacesReducer(state, {
        type: "CHILD_MESSAGE_EVENT",
        cwd: "/w",
        subSessionId: "peer",
        now: 4,
        suppressedThinking: false,
        ev: {
            type: "tool_end",
            toolCallId: asToolCallId("send-peer"),
            toolName: "chatToAgent",
            isError: false,
            result: {
                details: {
                    subSessionId: "child",
                    messageId: "msg-peer",
                    status: "queued",
                    effectiveDelivery: "queued",
                },
            },
        },
    });
    state = workspacesReducer(state, { ...started, messageId: "msg-peer" });
    state = workspacesReducer(state, { ...settled, runId: "run-new" });
    const peer = getSessionState(state["/w"], "peer");
    const call = peer?.messages
        .flatMap((m) => (m.kind === "assistant" ? m.tools : []))
        .find((t) => t.id === "send-peer");
    assert.equal((call?.details as { status: string }).status, "completed");
    assert.equal((call?.details as { runId: string }).runId, "run-new");
    assert.deepEqual(peer?.agentToolPending, {});
    assert.deepEqual(peer?.backgroundSubagents, {});
});

test("peer propagation leaves an unrelated agent with the same tool call id untouched", () => {
    let state = workspacesReducer(initial(), { type: "SELECT_SESSION", cwd: "/w", sid: "parent" });
    const parent = getSessionState(state["/w"], "parent");
    assert.ok(parent);
    const peer = {
        ...parent,
        kind: "subagent" as const,
        backgroundSubagents: {},
        backgroundRunIds: {},
        messages: [
            {
                id: "peer",
                kind: "assistant" as const,
                text: "",
                ts: 2,
                thinking: [],
                tools: [
                    {
                        id: "spawn-1",
                        name: "agent",
                        args: {},
                        status: "running" as const,
                        details: {
                            subSessionId: "unrelated-child",
                            runId: "unrelated-run",
                            status: "started",
                        },
                    },
                    {
                        id: "send-peer",
                        name: "chatToAgent",
                        args: { subSessionId: "child" },
                        status: "ok" as const,
                        details: {
                            subSessionId: "child",
                            messageId: "peer-message",
                            runId: "run-new",
                            status: "queued",
                        },
                    },
                ],
            },
        ],
    };
    state["/w"].sessionStatesById = { ...state["/w"].sessionStatesById, peer };
    state = workspacesReducer(state, { ...started, messageId: "peer-message" });
    state = workspacesReducer(state, { ...settled, runId: "run-new" });
    const updated = getSessionState(state["/w"], "peer")?.messages[0];
    if (updated?.kind !== "assistant") return assert.fail("missing peer");
    assert.equal(updated.tools[0], peer.messages[0].tools[0]);
    assert.equal((updated.tools[1].details as { status: string }).status, "completed");
});

test("lifecycle timing patches the agent card and drives the row duration", () => {
    const before = initial();
    let state = workspacesReducer(before, {
        type: "SUBAGENT_SPAWNED",
        cwd: "/w",
        ...owner,
        startedAt: 1_000,
    });
    assert.equal(row(state)?.startedAt, 1_000);
    assert.equal(row(state)?.settledAt, undefined);

    state = workspacesReducer(state, {
        type: "SUBAGENT_STARTED",
        cwd: "/w",
        ...owner,
        runId: "run-new",
        startedAt: 2_000,
    });
    assert.equal(row(state)?.startedAt, 2_000);
    assert.equal(row(state)?.settledAt, undefined);

    state = workspacesReducer(state, {
        type: "SUBAGENT_SETTLED",
        cwd: "/w",
        ...owner,
        runId: "run-new",
        outcome: "completed",
        startedAt: 2_000,
        settledAt: 5_000,
    });
    assert.equal(row(state)?.startedAt, 2_000);
    assert.equal(row(state)?.settledAt, 5_000);
});

test("normalizePushFrame forwards lifecycle timestamps", () => {
    const push = (method: string, params: Record<string, unknown>): ServerPush => ({
        jsonrpc: "2.0",
        method: method as ServerPush["method"],
        workspace: asWorkspaceId("/w"),
        session: asSessionId("parent"),
        params: {
            parentSessionId: "parent",
            parentToolCallId: "spawn-1",
            subSessionId: "child",
            agentType: "reviewer",
            ...params,
        },
    });
    const seen: SidecarAction[] = [];
    normalizePushFrame(push("subagent.spawned", { startedAt: 1_000 }), (a) => seen.push(a));
    normalizePushFrame(push("subagent.started", { runId: "run-1", startedAt: 2_000 }), (a) =>
        seen.push(a),
    );
    normalizePushFrame(
        push("subagent.settled", {
            outcome: "completed",
            runId: "run-1",
            startedAt: 2_000,
            settledAt: 5_000,
        }),
        (a) => seen.push(a),
    );
    assert.deepEqual(
        seen.map((action) => ({
            type: action.type,
            startedAt: "startedAt" in action ? action.startedAt : undefined,
            settledAt: "settledAt" in action ? action.settledAt : undefined,
        })),
        [
            { type: "SUBAGENT_SPAWNED", startedAt: 1_000, settledAt: undefined },
            { type: "SUBAGENT_STARTED", startedAt: 2_000, settledAt: undefined },
            { type: "SUBAGENT_SETTLED", startedAt: 2_000, settledAt: 5_000 },
        ],
    );
});
