import { strict as assert } from "node:assert";
import { describe, it } from "node:test";
import { asSessionId, asToolCallId, type CommandPermissionRequest } from "@taco-ai/protocol";
import type { UiMessage } from "../../../src/lib/chat/chatUtils";
import { restorePendingAskUserIds } from "../../../src/lib/chat/reducers/helpers";
import { reducePermissionsAndTasks } from "../../../src/lib/chat/reducers/permissionsAndTasks";
import { reduceSessionLifecycle } from "../../../src/lib/chat/reducers/sessionLifecycle";
import { reduceStreamingEvents } from "../../../src/lib/chat/reducers/streamingEvents";
import { reduceSubagentState } from "../../../src/lib/chat/reducers/subagentState";
import { createEmptyWorkspace, type WorkspaceState } from "../../../src/lib/chat/reducers/types";
import {
    createSessionState,
    getSessionState,
    type SessionState,
} from "../../../src/lib/chat/sessionState";

function makeWorkspace(
    sessions: Record<string, Partial<SessionState>> = {},
    overrides: Partial<WorkspaceState> = {},
): Record<string, WorkspaceState> {
    const cwd = overrides.cwd ?? "/ws";
    const sessionStatesById: Record<string, SessionState> = {};
    for (const [sid, patch] of Object.entries(sessions)) {
        sessionStatesById[sid] = { ...createSessionState(), ...patch };
    }
    return {
        [cwd]: {
            ...createEmptyWorkspace(cwd, true),
            ...overrides,
            sessionStatesById,
        },
    };
}

describe("reducers/helpers — restorePendingAskUserIds", () => {
    it("returns the base reference unchanged when pendingIds is empty or omitted", () => {
        const base: Record<string, true> = { existing: true };
        assert.equal(restorePendingAskUserIds([], base, undefined), base);
        assert.equal(restorePendingAskUserIds([], base, []), base);
    });

    it("restores still-waiting askUser ids while skipping answered or finished tools without mutating base", () => {
        const messages: UiMessage[] = [
            {
                id: "m1",
                kind: "assistant",
                text: "",
                ts: 1,
                thinking: [],
                tools: [
                    {
                        id: "q-open",
                        name: "askUser",
                        args: {},
                        status: "ok",
                        details: { waiting: true },
                    },
                    {
                        id: "q-answered",
                        name: "askUser",
                        args: {},
                        status: "ok",
                        details: { answers: { a: "yes" } },
                    },
                    {
                        id: "q-closed",
                        name: "askUser",
                        args: {},
                        status: "ok",
                        details: { waiting: false },
                    },
                ],
            },
        ];
        const base: Record<string, true> = {};
        const next = restorePendingAskUserIds(messages, base, ["q-open", "q-answered", "q-closed"]);
        assert.deepEqual(next, { "q-open": true });
        assert.deepEqual(base, {});
    });
});

describe("reducers/sessionLifecycle", () => {
    it("treats redundant ATTACH on an already-cached active session as a strict no-op", () => {
        const state = makeWorkspace(
            {
                s1: {
                    historyLoaded: true,
                    sync: "current",
                    messages: [{ id: "u1", kind: "user", text: "hi", ts: 1 }],
                },
            },
            { activeSession: "s1" },
        );
        const next = reduceSessionLifecycle(state, {
            type: "ATTACH",
            cwd: "/ws",
            sid: "s1",
            messages: [],
            makeActive: true,
        });
        assert.equal(next, state);
    });

    it("restores pendingAskUserIds on both ATTACH and non-runtime RESTORE_SESSION_SNAPSHOT", () => {
        const askMessage: UiMessage = {
            id: "a1",
            kind: "assistant",
            text: "",
            ts: 1,
            thinking: [],
            tools: [
                {
                    id: "ask-1",
                    name: "askUser",
                    args: {},
                    status: "ok",
                    details: { waiting: true },
                },
            ],
        };
        const initial = makeWorkspace({});
        const attached = reduceSessionLifecycle(initial, {
            type: "ATTACH",
            cwd: "/ws",
            sid: "s1",
            messages: [askMessage],
            pendingAskUserIds: ["ask-1"],
            makeActive: true,
        });
        assert.deepEqual(getSessionState(attached["/ws"], "s1")?.askUserPending, { "ask-1": true });

        const snapped = reduceSessionLifecycle(initial, {
            type: "RESTORE_SESSION_SNAPSHOT",
            cwd: "/ws",
            sid: "s2",
            sessionKind: "main",
            messages: [askMessage],
            pendingAskUserIds: ["ask-1"],
        });
        assert.deepEqual(getSessionState(snapped["/ws"], "s2")?.askUserPending, { "ask-1": true });
    });

    it("hydrates runtime permissions, askUserPending, and agentToolPending on runtime RESTORE_SESSION_SNAPSHOT", () => {
        const perm: CommandPermissionRequest = {
            requestId: "req-1",
            sessionId: asSessionId("s1"),
            toolCallId: asToolCallId("tool-1"),
            command: "rm -rf tmp",
            kind: "command",
            evaluation: { behavior: "ask", risk: "destructive", reason: "destructive" },
        };
        const msg: UiMessage = {
            id: "a1",
            kind: "assistant",
            text: "",
            ts: 1,
            thinking: [],
            tools: [{ id: "tool-1", name: "shell", args: {}, status: "running" }],
        };
        const initial = makeWorkspace({ s1: {} }, { activeSession: "s1" });
        const next = reduceSessionLifecycle(initial, {
            type: "RESTORE_SESSION_SNAPSHOT",
            cwd: "/ws",
            sid: "s1",
            sessionKind: "main",
            messages: [msg],
            runtime: {
                operation: { id: "op-1", kind: "run", status: "running", startedAt: 1 },
                queues: [],
                tools: [],
                pendingCommandPermissions: [perm],
                pendingAskUserToolCallIds: ["ask-9"],
                inFlightAgentToolCallIds: ["agent-1"],
                settledBackgroundSubSessionIds: [],
                activeSubagentChatRuns: [],
            },
        });
        const session = getSessionState(next["/ws"], "s1");
        assert.equal(session?.execution, "running");
        assert.equal(session?.pending, true);
        assert.deepEqual(session?.askUserPending, { "ask-9": true });
        assert.deepEqual(session?.agentToolPending, { "agent-1": true });
        assert.equal(next["/ws"].pendingCommandPermissions["req-1"], perm);
    });
});

describe("reducers/permissionsAndTasks", () => {
    it("ignores TASKS_UPDATED and PLAN_STATE_UPDATED for unknown sessions with no-op identity", () => {
        const state = makeWorkspace({});
        assert.equal(
            reducePermissionsAndTasks(state, {
                type: "TASKS_UPDATED",
                cwd: "/ws",
                sid: "missing",
                active: null,
                history: [],
            }),
            state,
        );
        assert.equal(
            reducePermissionsAndTasks(state, {
                type: "PLAN_STATE_UPDATED",
                cwd: "/ws",
                sid: "missing",
                active: true,
                currentSlug: "demo",
            }),
            state,
        );
    });
});

describe("reducers/streamingEvents", () => {
    it("returns the same state reference when REMOVE_QUEUED targets a missing item", () => {
        const state = makeWorkspace({ s1: {} }, { activeSession: "s1" });
        const next = reduceStreamingEvents(state, {
            type: "REMOVE_QUEUED",
            cwd: "/ws",
            sid: "s1",
            id: "nope",
        });
        assert.equal(next, state);
    });

    it("tags CHILD_MESSAGE_EVENT target session with kind=subagent", () => {
        const state = makeWorkspace({});
        const next = reduceStreamingEvents(state, {
            type: "CHILD_MESSAGE_EVENT",
            cwd: "/ws",
            subSessionId: "child-1",
            ev: { type: "run_start", runId: "run-1", startedAt: 1 },
            now: 1,
            suppressedThinking: false,
        });
        const child = getSessionState(next["/ws"], "child-1");
        assert.equal(child?.kind, "subagent");
        assert.equal(child?.execution, "running");
    });
});

describe("reducers/subagentState", () => {
    it("transitions SUBAGENT_STARTED -> SUBAGENT_SETTLED across owner and peer chatToAgent cards and blocks stale replay", () => {
        const parentMsg: UiMessage = {
            id: "p1",
            kind: "assistant",
            text: "",
            ts: 1,
            thinking: [],
            tools: [
                {
                    id: "agent-call-1",
                    name: "agent",
                    args: {},
                    status: "ok",
                    details: { subSessionId: "sub-1", background: true },
                },
            ],
        };
        const peerMsg: UiMessage = {
            id: "peer1",
            kind: "assistant",
            text: "",
            ts: 2,
            thinking: [],
            tools: [
                {
                    id: "chat-call-1",
                    name: "chatToAgent",
                    args: {},
                    status: "running",
                    details: { subSessionId: "sub-1", messageId: "msg-1", runId: "run-1" },
                },
            ],
        };
        const initial = makeWorkspace({
            parent: { messages: [parentMsg] },
            peer: { messages: [peerMsg] },
        });

        const started = reduceSubagentState(initial, {
            type: "SUBAGENT_STARTED",
            cwd: "/ws",
            parentSessionId: "parent",
            parentToolCallId: "agent-call-1",
            subSessionId: "sub-1",
            agentType: "explore",
            runId: "run-1",
            messageId: "msg-1",
            startedAt: 100,
        });
        assert.equal(
            getSessionState(started["/ws"], "parent")?.backgroundSubagents["agent-call-1"],
            "running",
        );
        assert.equal(
            getSessionState(started["/ws"], "parent")?.backgroundRunIds["agent-call-1"],
            "run-1",
        );

        const settled = reduceSubagentState(started, {
            type: "SUBAGENT_SETTLED",
            cwd: "/ws",
            parentSessionId: "parent",
            parentToolCallId: "agent-call-1",
            subSessionId: "sub-1",
            runId: "run-1",
            outcome: "completed",
            settledAt: 200,
        });
        assert.equal(
            getSessionState(settled["/ws"], "parent")?.backgroundSubagents["agent-call-1"],
            "completed",
        );
        const peerTool = getSessionState(settled["/ws"], "peer")?.messages[0];
        assert.equal(peerTool?.kind === "assistant" && peerTool.tools[0]?.status, "ok");

        // Replaying the already-settled runId must be a no-op.
        const replayed = reduceSubagentState(settled, {
            type: "SUBAGENT_STARTED",
            cwd: "/ws",
            parentSessionId: "parent",
            parentToolCallId: "agent-call-1",
            subSessionId: "sub-1",
            agentType: "explore",
            runId: "run-1",
            messageId: "msg-1",
            startedAt: 100,
        });
        assert.equal(replayed, settled);
    });
});
