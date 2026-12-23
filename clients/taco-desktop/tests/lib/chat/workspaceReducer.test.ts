/**
 * workspaceReducer tests — pure functions, no need to mock localStorage / React.
 *
 * Run:
 *   pnpm --filter @taco-ai/desktop test:reducer
 *
 * Covers core invariants for every action: no input mutation, reverse sort by
 * createdAt, activeSession semantics, pending clearing, and the
 * APPEND_ASSISTANT_FINAL live-bubble-overwrite / error-append branches.
 */

import { strict as assert } from "node:assert";
import { describe, it } from "node:test";

import { asSessionId, asToolCallId, type CommandPermissionRequest } from "@taco-ai/protocol";
import type { SessionEventLike, UiMessage } from "../../../src/lib/chat/chatUtils";
import {
    createSessionState,
    getSessionState,
    messageIdentityKey,
    type SessionState,
    transcriptBytes,
    updateSessionMessages,
} from "../../../src/lib/chat/sessionState";
import {
    createEmptyWorkspace,
    sortSessionsByUpdatedDesc,
    type WorkspaceState,
    workspacesReducer,
} from "../../../src/lib/chat/workspaceReducer";

function baseWs(
    overrides: Partial<WorkspaceState> = {},
    sessionOverrides: Partial<SessionState> = {},
): WorkspaceState {
    return {
        ...createEmptyWorkspace(overrides.cwd ?? "/ws", true),
        ...overrides,
        sessionStatesById: {
            ...(overrides.activeSession
                ? { [overrides.activeSession]: { ...createSessionState(), ...sessionOverrides } }
                : {}),
            ...overrides.sessionStatesById,
        },
    };
}

describe("sidecar restart", () => {
    it("marks running shell tools as failed without changing completed tools", () => {
        const messages: UiMessage[] = [
            {
                id: "assistant-1",
                kind: "assistant",
                text: "",
                ts: 1,
                thinking: [],
                tools: [
                    {
                        id: "running-shell",
                        name: "shell",
                        args: { command: "git log" },
                        status: "running",
                    },
                    {
                        id: "done-shell",
                        name: "shell",
                        args: { command: "pwd" },
                        status: "ok",
                    },
                    {
                        id: "running-other",
                        name: "grep",
                        args: { pattern: "x" },
                        status: "running",
                    },
                ],
            },
        ];
        const state = { "/ws": baseWs({ activeSession: "s1" }, { messages }) };

        const next = workspacesReducer(state, { type: "SIDECAR_RESTARTED", cwd: "/ws" });
        const tools = next["/ws"]?.sessionStatesById[next["/ws"]?.activeSession ?? ""]?.messages[0];
        assert.equal(tools?.kind, "assistant");
        if (tools?.kind !== "assistant") return;
        assert.equal(tools.tools[0]?.status, "error");
        assert.deepEqual(tools.tools[0]?.details, {
            reason: "sidecar_restarted",
            exitCode: -1,
            interrupted: false,
        });
        assert.equal(tools.tools[1]?.status, "ok");
        assert.equal(tools.tools[2]?.status, "running");
        assert.equal(
            state["/ws"]?.sessionStatesById[state["/ws"]?.activeSession ?? ""]?.messages[0]?.kind,
            "assistant",
        );
    });

    it("also marks running shells in subagent streams as failed", () => {
        const childMessages: UiMessage[] = [
            {
                id: "child-assistant-1",
                kind: "assistant",
                text: "",
                ts: 1,
                thinking: [],
                tools: [
                    {
                        id: "child-running-shell",
                        name: "shell",
                        args: { command: "make" },
                        status: "running",
                    },
                ],
            },
        ];
        const state = {
            "/ws": baseWs(
                {
                    activeSession: "s1",
                    sessionStatesById: {
                        "sub-1": {
                            ...createSessionState(),
                            kind: "subagent",
                            messages: childMessages,
                        },
                    },
                },
                { messages: [] },
            ),
        };

        const next = workspacesReducer(state, { type: "SIDECAR_RESTARTED", cwd: "/ws" });
        const updatedChild = next["/ws"]?.sessionStatesById["sub-1"]?.messages?.[0];
        assert.equal(updatedChild?.kind, "assistant");
        if (updatedChild?.kind !== "assistant") return;
        assert.equal(updatedChild.tools[0]?.status, "error");
        assert.deepEqual(updatedChild.tools[0]?.details, {
            reason: "sidecar_restarted",
            exitCode: -1,
            interrupted: false,
        });
        // Original child stream untouched (no mutation).
        assert.equal(state["/ws"]?.sessionStatesById["sub-1"]?.messages?.[0]?.kind, "assistant");
    });
});

describe("sortSessionsByUpdatedDesc", () => {
    it("sorts most-recently-active first without mutating input", () => {
        const input = [
            { id: "a", createdAt: "2026-01-01T00:00:00Z", updatedAt: "2026-01-05T00:00:00Z" },
            { id: "b", createdAt: "2026-03-01T00:00:00Z", updatedAt: "2026-03-10T00:00:00Z" },
            { id: "c", createdAt: "2026-02-01T00:00:00Z", updatedAt: "2026-04-01T00:00:00Z" },
        ];
        const out = sortSessionsByUpdatedDesc(input);
        assert.deepEqual(
            out.map((s: { id: string }) => s.id),
            ["c", "b", "a"],
        );
        // Original array is not mutated
        assert.deepEqual(
            input.map((s: { id: string }) => s.id),
            ["a", "b", "c"],
        );
    });

    it("falls back to createdAt when updatedAt is missing", () => {
        const input = [
            { id: "a", createdAt: "2026-01-01T00:00:00Z" }, // no updatedAt
            { id: "b", createdAt: "2026-03-01T00:00:00Z" },
            { id: "c", createdAt: "2026-02-01T00:00:00Z", updatedAt: "2026-02-05T00:00:00Z" },
        ];
        const out = sortSessionsByUpdatedDesc(input);
        // a has no updatedAt → falls back to createdAt (oldest), ranks last.
        // b has no updatedAt either, but its createdAt is newer; after fallback it still outranks c's updatedAt.
        assert.deepEqual(
            out.map((s: { id: string }) => s.id),
            ["b", "c", "a"],
        );
    });

    it("mixed updatedAt/createdAt compares each by updatedAt ?? createdAt", () => {
        const input = [
            { id: "old-upd", createdAt: "2026-01-01T00:00:00Z", updatedAt: "2026-06-01T00:00:00Z" },
            { id: "no-upd", createdAt: "2026-05-01T00:00:00Z" },
        ];
        const out = sortSessionsByUpdatedDesc(input);
        assert.deepEqual(
            out.map((s: { id: string }) => s.id),
            ["old-upd", "no-upd"],
        );
    });

    it("equal timestamps keep insertion order (stable sort)", () => {
        const input = [
            { id: "x", createdAt: "2026-01-01T00:00:00Z", updatedAt: "2026-01-01T00:00:00Z" },
            { id: "y", createdAt: "2026-01-01T00:00:00Z", updatedAt: "2026-01-01T00:00:00Z" },
        ];
        const out = sortSessionsByUpdatedDesc(input);
        assert.deepEqual(
            out.map((s: { id: string }) => s.id),
            ["x", "y"],
        );
    });
});

describe("workspacesReducer — INIT / SET_ACTIVE", () => {
    it("INIT replaces the whole state", () => {
        const next = workspacesReducer({}, { type: "INIT", workspaces: { "/ws": baseWs() } });
        assert.ok(next["/ws"]);
    });

    it("SET_ACTIVE flips active flag by cwd", () => {
        const state = {
            "/a": baseWs({ cwd: "/a", active: true }),
            "/b": baseWs({ cwd: "/b", active: false }),
        };
        const next = workspacesReducer(state, { type: "SET_ACTIVE", cwd: "/b" });
        assert.equal(next["/a"]?.active, false);
        assert.equal(next["/b"]?.active, true);
        // Does not mutate the original state
        assert.equal(state["/a"]?.active, true);
    });
});

describe("workspacesReducer — sessions", () => {
    it("tracks chatToAgent lifecycle by subSessionId and runId", () => {
        const state = {
            "/ws": baseWs(
                { activeSession: "main-1" },
                {
                    messages: [
                        {
                            id: "assistant-1",
                            kind: "assistant",
                            text: "",
                            ts: 1,
                            thinking: [],
                            tools: [
                                {
                                    id: "chat-call-1",
                                    name: "chatToAgent",
                                    args: { subSessionId: "sub-1", prompt: "继续检查" },
                                    status: "ok",
                                    details: {
                                        subSessionId: "sub-1",
                                        messageId: "msg-1",
                                        runId: "run-1",
                                        status: "started",
                                        effectiveDelivery: "queued",
                                    },
                                },
                            ],
                        },
                    ],
                },
            ),
        };

        const started = workspacesReducer(state, {
            type: "SUBAGENT_STARTED",
            cwd: "/ws",
            parentSessionId: "main-1",
            parentToolCallId: "chat:run-1",
            subSessionId: "sub-1",
            agentType: "codextest",
            runId: "run-1",
        });
        const startedTool =
            started["/ws"]?.sessionStatesById[started["/ws"]?.activeSession ?? ""]?.messages[0];
        assert.equal(startedTool?.kind, "assistant");
        if (startedTool?.kind !== "assistant") return;
        assert.equal(startedTool.tools[0]?.status, "running");
        assert.equal((startedTool.tools[0]?.details as { status?: string }).status, "started");

        const settled = workspacesReducer(started, {
            type: "SUBAGENT_SETTLED",
            cwd: "/ws",
            parentSessionId: "main-1",
            parentToolCallId: "chat:run-1",
            outcome: "completed",
            runId: "run-1",
        });
        const settledTool =
            settled["/ws"]?.sessionStatesById[settled["/ws"]?.activeSession ?? ""]?.messages[0];
        assert.equal(settledTool?.kind, "assistant");
        if (settledTool?.kind !== "assistant") return;
        assert.equal(settledTool.tools[0]?.status, "ok");
        assert.equal((settledTool.tools[0]?.details as { status?: string }).status, "completed");
    });

    it("LOAD_SESSIONS creates workspace if missing and sorts desc", () => {
        const next = workspacesReducer(
            {},
            {
                type: "LOAD_SESSIONS",
                cwd: "/ws",
                sessions: [
                    { id: "old", createdAt: "2026-01-01T00:00:00Z" },
                    { id: "new", createdAt: "2026-05-01T00:00:00Z" },
                ],
            },
        );
        assert.deepEqual(
            next["/ws"]?.sessions.map((s: { id: string }) => s.id),
            ["new", "old"],
        );
    });

    it("LOAD_SESSIONS stores cursor + total for the paginated sidebar", () => {
        const next = workspacesReducer(
            {},
            {
                type: "LOAD_SESSIONS",
                cwd: "/ws",
                sessions: [{ id: "a", createdAt: "2026-01-01T00:00:00Z" }],
                nextCursor: { updatedAt: "2026-01-01T00:00:00Z", id: "a" },
                total: 42,
            },
        );
        assert.deepEqual(next["/ws"]?.listCursor, {
            updatedAt: "2026-01-01T00:00:00Z",
            id: "a",
        });
        assert.equal(next["/ws"]?.listTotal, 42);
    });

    it("LOAD_SESSIONS without append replaces the list and clears a spent cursor", () => {
        const state = {
            "/ws": baseWs({
                sessions: [
                    { id: "page1", createdAt: "2026-01-01T00:00:00Z" },
                    { id: "page2", createdAt: "2026-01-02T00:00:00Z" },
                ],
                listCursor: { updatedAt: "2026-01-01T00:00:00Z", id: "page1" },
                listTotal: 2,
            }),
        };
        const next = workspacesReducer(state, {
            type: "LOAD_SESSIONS",
            cwd: "/ws",
            sessions: [{ id: "fresh", createdAt: "2026-06-01T00:00:00Z" }],
            total: 1,
        });
        assert.deepEqual(
            next["/ws"]?.sessions.map((s: { id: string }) => s.id),
            ["fresh"],
        );
        assert.equal(next["/ws"]?.listCursor, undefined);
        assert.equal(next["/ws"]?.listTotal, 1);
    });

    it("LOAD_SESSIONS with append merges the next page and re-sorts", () => {
        const state = {
            "/ws": baseWs({
                sessions: [
                    { id: "b", createdAt: "2026-05-01T00:00:00Z" },
                    { id: "d", createdAt: "2026-03-01T00:00:00Z" },
                ],
                listCursor: { updatedAt: "2026-03-01T00:00:00Z", id: "d" },
                listTotal: 4,
            }),
        };
        const next = workspacesReducer(state, {
            type: "LOAD_SESSIONS",
            cwd: "/ws",
            sessions: [
                { id: "a", createdAt: "2026-06-01T00:00:00Z" },
                { id: "c", createdAt: "2026-04-01T00:00:00Z" },
            ],
            append: true,
            total: 4,
        });
        // Appended rows are merged into the existing list, then sorted desc.
        assert.deepEqual(
            next["/ws"]?.sessions.map((s: { id: string }) => s.id),
            ["a", "b", "c", "d"],
        );
        assert.equal(next["/ws"]?.listTotal, 4);
    });

    it("REMOVE_SESSION decrements listTotal and keeps a cursor pointing at it", () => {
        const cursor = { updatedAt: "2026-01-01T00:00:00Z", id: "drop" };
        const state = {
            "/ws": baseWs({
                sessions: [
                    { id: "keep", createdAt: "2026-01-02T00:00:00Z" },
                    { id: "drop", createdAt: "2026-01-01T00:00:00Z" },
                ],
                listCursor: cursor,
                listTotal: 9,
            }),
        };
        const next = workspacesReducer(state, { type: "REMOVE_SESSION", cwd: "/ws", sid: "drop" });
        assert.deepEqual(
            next["/ws"]?.sessions.map((s: { id: string }) => s.id),
            ["keep"],
        );
        // The cursor is a keyset boundary, so it survives the row it names and
        // still reaches the pages that were never loaded.
        assert.deepEqual(next["/ws"]?.listCursor, cursor);
        assert.equal(next["/ws"]?.listTotal, 8);
    });

    it("REMOVE_SESSION keeps a cursor that points at a different session", () => {
        const cursor = { updatedAt: "2026-01-02T00:00:00Z", id: "keep" };
        const state = {
            "/ws": baseWs({
                sessions: [
                    { id: "keep", createdAt: "2026-01-02T00:00:00Z" },
                    { id: "drop", createdAt: "2026-01-01T00:00:00Z" },
                ],
                listCursor: cursor,
                listTotal: 2,
            }),
        };
        const next = workspacesReducer(state, { type: "REMOVE_SESSION", cwd: "/ws", sid: "drop" });
        assert.deepEqual(next["/ws"]?.listCursor, cursor);
        assert.equal(next["/ws"]?.listTotal, 1);
    });

    it("REMOVE_SESSION leaves listTotal unset when it was never known", () => {
        const state = {
            "/ws": baseWs({
                sessions: [{ id: "drop", createdAt: "2026-01-01T00:00:00Z" }],
            }),
        };
        const next = workspacesReducer(state, { type: "REMOVE_SESSION", cwd: "/ws", sid: "drop" });
        assert.equal(next["/ws"]?.listTotal, undefined);
    });

    it("ADD_SESSION with makeActive:false keeps existing activeSession", () => {
        const state = {
            "/ws": baseWs({
                activeSession: "keep",
                sessions: [{ id: "keep", createdAt: "2026-01-01T00:00:00Z" }],
            }),
        };
        const next = workspacesReducer(state, {
            type: "ADD_SESSION",
            cwd: "/ws",
            session: { id: "added", createdAt: "2026-02-01T00:00:00Z" },
            makeActive: false,
        });
        assert.equal(next["/ws"]?.activeSession, "keep");
        assert.equal(next["/ws"]?.sessions.length, 2);
    });

    it("ADD_SESSION defaults to making the new session active", () => {
        const state = { "/ws": baseWs() };
        const next = workspacesReducer(state, {
            type: "ADD_SESSION",
            cwd: "/ws",
            session: { id: "added", createdAt: "2026-02-01T00:00:00Z" },
        });
        assert.equal(next["/ws"]?.activeSession, "added");
    });

    it("BUMP_SESSION_TIME moves the target session to top without mutating input", () => {
        const state = {
            "/ws": baseWs({
                sessions: [
                    { id: "a", createdAt: "2026-01-01T00:00:00Z" },
                    { id: "b", createdAt: "2026-03-01T00:00:00Z" },
                ],
            }),
        };
        const next = workspacesReducer(state, {
            type: "BUMP_SESSION_TIME",
            cwd: "/ws",
            sid: "a",
            updatedAt: "2026-06-01T00:00:00Z",
        });
        assert.deepEqual(
            next["/ws"]?.sessions.map((s: { id: string }) => s.id),
            ["a", "b"],
        );
        // Original state is not mutated
        assert.deepEqual(
            state["/ws"]?.sessions.map((s: { id: string }) => s.id),
            ["a", "b"],
        );
    });

    it("BUMP_SESSION_TIME ignores unknown sid", () => {
        const state = {
            "/ws": baseWs({
                sessions: [{ id: "a", createdAt: "2026-01-01T00:00:00Z" }],
            }),
        };
        const next = workspacesReducer(state, {
            type: "BUMP_SESSION_TIME",
            cwd: "/ws",
            sid: "missing",
            updatedAt: "2026-06-01T00:00:00Z",
        });
        assert.equal(next, state);
    });

    it("SESSION_RENAMED patches the target session's name without reordering", () => {
        const state = {
            "/ws": baseWs({
                sessions: [
                    { id: "a", createdAt: "2026-01-01T00:00:00Z", name: "old-a" },
                    { id: "b", createdAt: "2026-03-01T00:00:00Z" },
                ],
            }),
        };
        const next = workspacesReducer(state, {
            type: "SESSION_RENAMED",
            cwd: "/ws",
            sid: "a",
            name: "summarized-title",
        });
        assert.deepEqual(
            next["/ws"]?.sessions.map((s: { id: string; name?: string }) => [s.id, s.name]),
            [
                ["a", "summarized-title"],
                ["b", undefined],
            ],
        );
        // Original state is not mutated
        assert.equal(state["/ws"]?.sessions[0]?.name, "old-a");
    });

    it("SESSION_RENAMED ignores unknown sid", () => {
        const state = {
            "/ws": baseWs({
                sessions: [{ id: "a", createdAt: "2026-01-01T00:00:00Z" }],
            }),
        };
        const next = workspacesReducer(state, {
            type: "SESSION_RENAMED",
            cwd: "/ws",
            sid: "missing",
            name: "summarized-title",
        });
        assert.equal(next, state);
    });

    it("REMOVE_SESSION clears messages+activeSession when removing the active one", () => {
        const state = {
            "/ws": baseWs(
                { activeSession: "x", sessions: [{ id: "x", createdAt: "2026-01-01T00:00:00Z" }] },
                { messages: [{ id: "m1", kind: "user", text: "hi", ts: 1 } as UiMessage] },
            ),
        };
        const next = workspacesReducer(state, { type: "REMOVE_SESSION", cwd: "/ws", sid: "x" });
        assert.equal(next["/ws"]?.activeSession, undefined);
        assert.equal(next["/ws"]?.sessionStatesById.x, undefined);
        assert.deepEqual(next["/ws"]?.sessions, []);
    });

    it("REMOVE_SESSION keeps activeSession when removing a non-active one", () => {
        const state = {
            "/ws": baseWs(
                {
                    activeSession: "keep",
                    sessions: [
                        { id: "keep", createdAt: "2026-02-01T00:00:00Z" },
                        { id: "drop", createdAt: "2026-01-01T00:00:00Z" },
                    ],
                },
                { messages: [{ id: "m1", kind: "user", text: "hi", ts: 1 } as UiMessage] },
            ),
        };
        const next = workspacesReducer(state, { type: "REMOVE_SESSION", cwd: "/ws", sid: "drop" });
        assert.equal(next["/ws"]?.activeSession, "keep");
        assert.equal(
            next["/ws"]?.sessionStatesById[next["/ws"]?.activeSession ?? ""]?.messages.length,
            1,
        );
    });

    it("REMOVE_SESSION drops the removed sid's session state but keeps others", () => {
        const state = {
            "/ws": baseWs({
                sessions: [
                    { id: "drop", createdAt: "2026-01-01T00:00:00Z" },
                    { id: "keep", createdAt: "2026-01-01T00:00:00Z" },
                ],
                sessionStatesById: {
                    drop: { ...createSessionState(), pending: true },
                    keep: { ...createSessionState(), pending: true },
                },
            }),
        };
        const next = workspacesReducer(state, { type: "REMOVE_SESSION", cwd: "/ws", sid: "drop" });
        assert.equal(next["/ws"]?.sessionStatesById.drop, undefined);
        assert.equal(next["/ws"]?.sessionStatesById.keep?.pending, true);
    });

    it("REMOVE_SESSION preserves unrelated session state", () => {
        const state = {
            "/ws": baseWs({
                sessions: [{ id: "drop", createdAt: "2026-01-01T00:00:00Z" }],
                sessionStatesById: { other: { ...createSessionState(), pending: true } },
            }),
        };
        const next = workspacesReducer(state, { type: "REMOVE_SESSION", cwd: "/ws", sid: "drop" });
        assert.equal(next["/ws"]?.sessionStatesById.other?.pending, true);
    });
});

describe("workspacesReducer — session loading", () => {
    const oldMsgs = [{ id: "o1", kind: "user", text: "old", ts: 1 } as UiMessage];
    const newMsgs = [{ id: "n1", kind: "user", text: "new", ts: 2 } as UiMessage];

    it("ATTACH_START marks the session loading and keeps the shown one intact", () => {
        const state = { "/ws": baseWs({ activeSession: "a" }, { messages: oldMsgs }) };
        const next = workspacesReducer(state, { type: "ATTACH_START", cwd: "/ws", sid: "b" });
        assert.equal(next["/ws"]?.loadingSessionId, "b");
        assert.equal(next["/ws"]?.activeSession, "a");
        assert.equal(
            next["/ws"]?.sessionStatesById[next["/ws"]?.activeSession ?? ""]?.messages,
            oldMsgs,
        );
    });

    it("ATTACH_START for the shown session does not show a skeleton", () => {
        const state = { "/ws": baseWs({ activeSession: "a" }, { messages: oldMsgs }) };
        const next = workspacesReducer(state, { type: "ATTACH_START", cwd: "/ws", sid: "a" });
        assert.equal(next, state);
    });

    it("ATTACH for the loading session swaps it in and clears the flag", () => {
        const state = {
            "/ws": baseWs({ activeSession: "a", loadingSessionId: "b" }, { messages: oldMsgs }),
        };
        const next = workspacesReducer(state, {
            type: "ATTACH",
            cwd: "/ws",
            sid: "b",
            messages: newMsgs,
            makeActive: true,
        });
        assert.equal(next["/ws"]?.activeSession, "b");
        assert.equal(next["/ws"]?.loadingSessionId, undefined);
        assert.equal(
            next["/ws"]?.sessionStatesById[next["/ws"]?.activeSession ?? ""]?.messages,
            newMsgs,
        );
    });

    it("ATTACH applies the authoritative execution state and running marker", () => {
        let state: Record<string, WorkspaceState> = {
            "/ws": baseWs({ activeSession: "a", loadingSessionId: "b" }),
        };
        state = workspacesReducer(state, {
            type: "ATTACH",
            cwd: "/ws",
            sid: "b",
            messages: newMsgs,
            execution: "running",
            makeActive: true,
        });
        assert.equal(getSessionState(state["/ws"], "b")?.execution, "running");
        assert.equal(getSessionState(state["/ws"], "b")?.pending, true);

        state = workspacesReducer(state, {
            type: "ATTACH",
            cwd: "/ws",
            sid: "b",
            messages: newMsgs,
            execution: "idle",
            makeActive: true,
        });
        assert.equal(getSessionState(state["/ws"], "b")?.execution, "idle");
        assert.equal(getSessionState(state["/ws"], "b")?.pending, false);
    });

    it("ADD_SESSION advances the workspace total when pagination is known", () => {
        const state: Record<string, WorkspaceState> = {
            "/ws": baseWs({ listTotal: 40 }),
        };
        const next = workspacesReducer(state, {
            type: "ADD_SESSION",
            cwd: "/ws",
            session: { id: "new", createdAt: "2026-01-01" },
        });
        assert.equal(next["/ws"]?.listTotal, 41);
    });

    it("keeps the later session selected when an ATTACH loses the race", () => {
        // Click b, then c; b's history returns last and must not overwrite c.
        let state: Record<string, WorkspaceState> = { "/ws": baseWs({ activeSession: "a" }) };
        state = workspacesReducer(state, { type: "ATTACH_START", cwd: "/ws", sid: "b" });
        state = workspacesReducer(state, { type: "ATTACH_START", cwd: "/ws", sid: "c" });
        state = workspacesReducer(state, {
            type: "ATTACH",
            cwd: "/ws",
            sid: "c",
            messages: newMsgs,
            makeActive: true,
        });
        state = workspacesReducer(state, {
            type: "ATTACH",
            cwd: "/ws",
            sid: "b",
            messages: oldMsgs,
            makeActive: false,
        });
        assert.equal(state["/ws"]?.activeSession, "c");
        assert.equal(
            state["/ws"]?.sessionStatesById[state["/ws"]?.activeSession ?? ""]?.messages,
            newMsgs,
        );
        // The superseded session still gets its history, just not the selection.
        assert.equal(state["/ws"]?.sessionStatesById.b?.messages, oldMsgs);
    });

    it("re-clicking the shown session while another loads cancels the load", () => {
        let state: Record<string, WorkspaceState> = {
            "/ws": baseWs({ activeSession: "a" }, { messages: oldMsgs }),
        };
        state = workspacesReducer(state, { type: "ATTACH_START", cwd: "/ws", sid: "b" });
        state = workspacesReducer(state, { type: "ATTACH_START", cwd: "/ws", sid: "a" });
        assert.equal(state["/ws"]?.loadingSessionId, undefined);
        state = workspacesReducer(state, {
            type: "ATTACH",
            cwd: "/ws",
            sid: "b",
            messages: newMsgs,
            makeActive: false,
        });
        assert.equal(state["/ws"]?.activeSession, "a");
        assert.equal(
            state["/ws"]?.sessionStatesById[state["/ws"]?.activeSession ?? ""]?.messages,
            oldMsgs,
        );
    });

    it("ATTACH_FAILED falls back to the shown session", () => {
        const state = {
            "/ws": baseWs({ activeSession: "a", loadingSessionId: "b" }, { messages: oldMsgs }),
        };
        const next = workspacesReducer(state, { type: "ATTACH_FAILED", cwd: "/ws", sid: "b" });
        assert.equal(next["/ws"]?.loadingSessionId, undefined);
        assert.equal(next["/ws"]?.activeSession, "a");
        assert.equal(
            next["/ws"]?.sessionStatesById[next["/ws"]?.activeSession ?? ""]?.messages,
            oldMsgs,
        );
    });

    it("ATTACH_FAILED for a superseded open leaves the newer load alone", () => {
        const state = { "/ws": baseWs({ activeSession: "a", loadingSessionId: "c" }) };
        const next = workspacesReducer(state, { type: "ATTACH_FAILED", cwd: "/ws", sid: "b" });
        assert.equal(next, state);
    });

    it("removing the loading session clears the flag", () => {
        const state = {
            "/ws": baseWs({
                activeSession: "a",
                loadingSessionId: "b",
                sessions: [
                    { id: "a", createdAt: "2026-01-01T00:00:00Z" },
                    { id: "b", createdAt: "2026-01-02T00:00:00Z" },
                ],
            }),
        };
        const next = workspacesReducer(state, { type: "REMOVE_SESSION", cwd: "/ws", sid: "b" });
        assert.equal(next["/ws"]?.loadingSessionId, undefined);
        assert.equal(next["/ws"]?.activeSession, "a");
    });

    it("starting a new chat abandons a pending load", () => {
        let state: Record<string, WorkspaceState> = {
            "/ws": baseWs({ activeSession: "a", loadingSessionId: "b" }),
        };
        state = workspacesReducer(state, { type: "BEGIN_PENDING_NEW_SESSION", cwd: "/ws" });
        assert.equal(state["/ws"]?.loadingSessionId, undefined);
        state = workspacesReducer(state, {
            type: "ATTACH",
            cwd: "/ws",
            sid: "b",
            messages: newMsgs,
            makeActive: false,
        });
        // The abandoned load still installs its history, but not the new chat.
        assert.equal(state["/ws"]?.activeSession, undefined);
    });
});

describe("workspacesReducer — guards", () => {
    it("returns state unchanged for unknown cwd", () => {
        const state = { "/ws": baseWs() };
        const next = workspacesReducer(state, {
            type: "SET_PENDING",
            cwd: "/other",
            sid: "s1",
            pending: true,
        });
        assert.equal(next, state);
    });

    it("APPEND_SYSTEM updates its session while keeping the active transcript", () => {
        const state = { "/ws": baseWs({ activeSession: "a" }) };
        const next = workspacesReducer(state, {
            type: "APPEND_SYSTEM",
            cwd: "/ws",
            sid: "b",
            msg: { id: "s", kind: "system", text: "x", ts: 1 } as UiMessage,
        });
        assert.equal(
            next["/ws"]?.sessionStatesById[next["/ws"]?.activeSession ?? ""]?.messages,
            state["/ws"]?.sessionStatesById[state["/ws"]?.activeSession ?? ""]?.messages,
        );
        assert.equal(next["/ws"]?.sessionStatesById?.b?.messages[0]?.text, "x");
    });

    it("APPLY_EVENT caches background messages without changing the active transcript", () => {
        // Regression: stream events from background session a must not bleed into
        // the shared messages of the actively displayed session b.
        const state = {
            "/ws": baseWs(
                { activeSession: "b" },
                { messages: [{ id: "m1", kind: "user", text: "b-msg", ts: 1 } as UiMessage] },
            ),
        };
        const next = workspacesReducer(state, {
            type: "APPLY_EVENT",
            cwd: "/ws",
            sid: "a",
            suppressedThinking: false,
            now: 2,
            ev: {
                type: "message_start",
                message: { role: "assistant", timestamp: 2, content: [] },
            },
        });
        assert.equal(
            next["/ws"]?.sessionStatesById[next["/ws"]?.activeSession ?? ""]?.messages,
            state["/ws"]?.sessionStatesById[state["/ws"]?.activeSession ?? ""]?.messages,
        );
        assert.equal(next["/ws"]?.sessionStatesById.a?.messages.length, 1);
        assert.equal(
            next["/ws"]?.sessionStatesById[next["/ws"]?.activeSession ?? ""]?.messages.length,
            1,
        );
    });

    it("APPLY_EVENT applies when sid matches activeSession", () => {
        const state = { "/ws": baseWs({ activeSession: "a" }) };
        const next = workspacesReducer(state, {
            type: "APPLY_EVENT",
            cwd: "/ws",
            sid: "a",
            suppressedThinking: false,
            now: 2,
            ev: {
                type: "message_start",
                message: { role: "assistant", timestamp: 2, content: [] },
            },
        });
        assert.equal(
            next["/ws"]?.sessionStatesById[next["/ws"]?.activeSession ?? ""]?.messages.length,
            1,
        );
    });
});

describe("workspacesReducer — APPEND_ASSISTANT_FINAL", () => {
    it("settles a non-active session without touching the active transcript", () => {
        const state = {
            "/ws": baseWs({
                activeSession: "s2",
                sessionStatesById: { s1: { ...createSessionState(), pending: true } },
            }),
        };
        const next = workspacesReducer(state, {
            type: "APPEND_ASSISTANT_FINAL",
            cwd: "/ws",
            sid: "s1",
            reply: { role: "assistant", content: [], timestamp: 1 } as never,
        });
        assert.equal(
            next["/ws"]?.sessionStatesById[next["/ws"]?.activeSession ?? ""]?.messages,
            state["/ws"]?.sessionStatesById[state["/ws"]?.activeSession ?? ""]?.messages,
        );
        assert.equal(next["/ws"]?.sessionStatesById.s1?.pending, false);
    });

    it("renders an empty stopReason=error reply as a single error row, no empty bubble", () => {
        const state = { "/ws": baseWs({ activeSession: "s1" }) };
        const next = workspacesReducer(state, {
            type: "APPEND_ASSISTANT_FINAL",
            cwd: "/ws",
            sid: "s1",
            reply: {
                role: "assistant",
                content: [],
                stopReason: "error",
                errorMessage: "API key missing",
                timestamp: 12345,
            } as never,
        });
        const msgs =
            next["/ws"]?.sessionStatesById[next["/ws"]?.activeSession ?? ""]?.messages ?? [];
        assert.equal(msgs.length, 1);
        assert.equal(msgs[0]?.kind, "system");
        assert.match((msgs[0] as Extract<UiMessage, { kind: "system" }>).text, /API key missing/);
        assert.equal(next["/ws"]?.sessionStatesById.s1?.pending, false);
    });

    it("overwrites the pre-created live bubble instead of appending", () => {
        const state = {
            "/ws": baseWs(
                { activeSession: "s1" },
                {
                    messages: [
                        {
                            id: "live-asst-999",
                            kind: "assistant",
                            text: "",
                            ts: 1,
                            tools: [],
                            thinking: [],
                        } as UiMessage,
                    ],
                },
            ),
        };
        const next = workspacesReducer(state, {
            type: "APPEND_ASSISTANT_FINAL",
            cwd: "/ws",
            sid: "s1",
            reply: {
                role: "assistant",
                content: [{ type: "text", text: "done" }],
                timestamp: 999,
            } as never,
        });
        const msgs =
            next["/ws"]?.sessionStatesById[next["/ws"]?.activeSession ?? ""]?.messages ?? [];
        assert.equal(msgs.length, 1);
        assert.equal((msgs[0] as Extract<UiMessage, { kind: "assistant" }>).text, "done");
        // Input state must not be mutated: the original bubble text must still be empty.
        // Shallow-copying the array is not enough; must shallow-copy the bubble too and overwrite it,
        // otherwise the input is contaminated (reducer is impure; StrictMode's double-call
        // and future same-kind bugs would both be caught by this assertion).
        assert.equal(
            (
                state["/ws"]?.sessionStatesById[state["/ws"]?.activeSession ?? ""]
                    ?.messages[0] as Extract<UiMessage, { kind: "assistant" }>
            ).text,
            "",
        );
    });
});

describe("subagent actions", () => {
    it("ignores settlement without an existing owner instead of falling back to the active session", () => {
        for (const parentSessionId of [undefined, "main-1", "unknown-parent"]) {
            const state = { "/ws": baseWs({ activeSession: "main-1" }) };
            const next = workspacesReducer(state, {
                type: "SUBAGENT_SETTLED",
                cwd: "/ws",
                parentSessionId,
                parentToolCallId: "send-1",
                outcome: "completed",
            });
            assert.deepEqual(next, state);
        }
    });

    it("does not attribute an unidentified later run to an already settled spawn", () => {
        const state = {
            "/ws": baseWs(
                { activeSession: "main-1" },
                { backgroundSubagents: { "tc-1": "completed" } },
            ),
        };
        const next = workspacesReducer(state, {
            type: "SUBAGENT_SETTLED",
            cwd: "/ws",
            parentSessionId: "main-1",
            parentToolCallId: "tc-1",
            outcome: "error",
        });
        assert.deepEqual(next, state);
    });

    it("settles the original background owner while another session is active", () => {
        for (const parentSessionId of [undefined, "main-1"]) {
            const state = workspacesReducer(
                {
                    "/ws": baseWs(
                        { activeSession: "main-1" },
                        { backgroundSubagents: { "tc-bg": "running" } },
                    ),
                },
                { type: "SELECT_SESSION", cwd: "/ws", sid: "other" },
            );
            const next = workspacesReducer(state, {
                type: "SUBAGENT_SETTLED",
                cwd: "/ws",
                parentSessionId,
                parentToolCallId: "tc-bg",
                outcome: "aborted",
            });
            assert.deepEqual(getSessionState(next["/ws"], "main-1")?.backgroundSubagents, {
                "tc-bg": "aborted",
            });
            assert.equal(next["/ws"]?.sessionStatesById.other, undefined);
            assert.deepEqual(next["/ws"]?.subagentSpawned, {});
        }
    });

    for (const status of ["queued", "started", "completed", "error", "aborted"] as const) {
        it(`chatToAgent ${status} does not mark the parent busy or create background execution`, () => {
            const state = {
                "/ws": baseWs(
                    { activeSession: "main-1" },
                    {
                        backgroundSubagents: { "tc-bg": "running" },
                        messages: [
                            {
                                id: "send-call",
                                kind: "assistant",
                                ts: 1,
                                text: "",
                                thinking: [],
                                tools: [
                                    {
                                        id: "send-1",
                                        name: "chatToAgent",
                                        args: { subSessionId: "sub-1", prompt: "continue" },
                                        status: "running",
                                    },
                                ],
                            },
                        ],
                    },
                ),
            };
            const next = workspacesReducer(state, {
                type: "APPLY_EVENT",
                cwd: "/ws",
                sid: "main-1",
                now: 3,
                suppressedThinking: false,
                ev: {
                    type: "tool_end",
                    toolCallId: asToolCallId("send-1"),
                    toolName: "chatToAgent",
                    isError: false,
                    result: {
                        details: {
                            subSessionId: "sub-1",
                            messageId: "msg-1",
                            status,
                            effectiveDelivery: "nextTurn",
                            runId: "run-1",
                        },
                    },
                },
            });
            assert.deepEqual(
                next["/ws"]?.sessionStatesById[next["/ws"]?.activeSession ?? ""]
                    ?.backgroundSubagents,
                { "tc-bg": "running" },
            );
            assert.deepEqual(
                next["/ws"]?.sessionStatesById[next["/ws"]?.activeSession ?? ""]?.agentToolPending,
                {},
            );
            assert.deepEqual(next["/ws"]?.subagentSpawned, {});
            const message =
                next["/ws"]?.sessionStatesById[next["/ws"]?.activeSession ?? ""]?.messages[0];
            if (message?.kind !== "assistant") return assert.fail("missing send call");
            assert.equal(message.tools[0]?.status, status === "error" ? "error" : "ok");
            assert.equal((message.tools[0]?.details as { status: string }).status, status);
        });
    }

    it("does not rebuild execution from queued or started sends on attach", () => {
        const messages: UiMessage[] = [
            {
                id: "send",
                kind: "assistant",
                ts: 1,
                text: "",
                thinking: [],
                tools: ["queued", "started"].map((status) => ({
                    id: `send-${status}`,
                    name: "chatToAgent",
                    args: { subSessionId: "sub-1", prompt: "continue" },
                    status: "ok",
                    details: {
                        subSessionId: "sub-1",
                        status,
                        messageId: status,
                        effectiveDelivery: "nextTurn",
                        runId: "run-1",
                    },
                })),
            },
        ];
        const next = workspacesReducer(
            { "/ws": baseWs({ activeSession: "other", loadingSessionId: "main-1" }) },
            {
                type: "ATTACH",
                cwd: "/ws",
                sid: "main-1",
                messages,
                inFlightAgentToolCallIds: ["send-started"],
                settledBackgroundSubSessionIds: ["sub-1"],
                makeActive: true,
            },
        );
        assert.deepEqual(
            next["/ws"]?.sessionStatesById[next["/ws"]?.activeSession ?? ""]?.backgroundSubagents,
            {},
        );
        assert.deepEqual(next["/ws"]?.subagentSpawned, {});
        assert.deepEqual(
            next["/ws"]?.sessionStatesById[next["/ws"]?.activeSession ?? ""]?.agentToolPending,
            {},
        );
    });

    // agentToolPending gates the send/stop button. Only an `agent` tool ending
    // without error resolves via the subagentSpawned reverse-lookup; an errored
    // agent and a skill-spawned subagent never match it, so both must clear
    // their entry directly or the input box stays disabled forever.
    function toolEndEvent(toolCallId: string, toolName: string, isError: boolean) {
        return {
            type: "APPLY_EVENT" as const,
            cwd: "/ws",
            sid: "main-1",
            suppressedThinking: false,
            now: 3,
            ev: {
                type: "tool_end" as const,
                toolCallId: asToolCallId(toolCallId),
                toolName,
                isError,
            },
        };
    }

    it("clears agentToolPending when an agent tool ends with an error", () => {
        const state = {
            "/ws": baseWs(
                {
                    activeSession: "main-1",
                    subagentSpawned: {
                        "main-1:tc-1": {
                            subSessionId: "sub-1",
                            agentType: "explorer",
                            parentToolCallId: "tc-1",
                        },
                    },
                },
                { agentToolPending: { "tc-1": true } },
            ),
        };
        const next = workspacesReducer(state, toolEndEvent("tc-1", "agent", true));
        assert.deepEqual(
            next["/ws"]?.sessionStatesById[next["/ws"]?.activeSession ?? ""]?.agentToolPending,
            {},
        );
    });

    // A background spawn's tool_end is a launch receipt, so the SUBAGENT_SPAWNED
    // that follows it must not mark the session busy — nothing would clear that
    // marker, leaving an idle composer with the Stop button stuck on screen.
    it("does not mark the session busy for a background spawn", () => {
        const launched = {
            type: "APPLY_EVENT" as const,
            cwd: "/ws",
            sid: "main-1",
            suppressedThinking: false,
            now: 3,
            ev: {
                type: "tool_end" as const,
                toolCallId: asToolCallId("tc-bg"),
                toolName: "agent",
                isError: false,
                result: { details: { status: "launched", agentType: "explorer" } },
            },
        };
        const afterLaunch = workspacesReducer(
            { "/ws": baseWs({ activeSession: "main-1" }) },
            launched,
        );
        assert.deepEqual(
            afterLaunch["/ws"]?.sessionStatesById[afterLaunch["/ws"]?.activeSession ?? ""]
                ?.backgroundSubagents,
            { "tc-bg": "running" },
        );

        // subagent.spawned lands after the receipt, not before.
        const afterSpawn = workspacesReducer(afterLaunch, {
            type: "SUBAGENT_SPAWNED",
            cwd: "/ws",
            parentSessionId: "main-1",
            parentToolCallId: "tc-bg",
            subSessionId: "sub-bg",
            agentType: "explorer",
        });
        assert.deepEqual(
            afterSpawn["/ws"]?.sessionStatesById[afterSpawn["/ws"]?.activeSession ?? ""]
                ?.agentToolPending,
            {},
            "a background child must not make the parent look busy",
        );

        const afterSettle = workspacesReducer(afterSpawn, {
            type: "SUBAGENT_SETTLED",
            cwd: "/ws",
            parentToolCallId: "tc-bg",
            outcome: "completed",
        });
        // Retained, not deleted: the panel still has to render this child, and
        // its tool call has reported `ok` since launch.
        assert.deepEqual(
            afterSettle["/ws"]?.sessionStatesById[afterSettle["/ws"]?.activeSession ?? ""]
                ?.backgroundSubagents,
            { "tc-bg": "completed" },
        );
        assert.deepEqual(
            afterSettle["/ws"]?.sessionStatesById[afterSettle["/ws"]?.activeSession ?? ""]
                ?.agentToolPending,
            {},
        );
    });

    // The synchronous path is unchanged: its tool_end carries no "launched"
    // status, so SUBAGENT_SPAWNED still gates the composer as before.
    it("still marks the session busy for a synchronous spawn", () => {
        const afterSpawn = workspacesReducer(
            { "/ws": baseWs({ activeSession: "main-1" }) },
            {
                type: "SUBAGENT_SPAWNED",
                cwd: "/ws",
                parentSessionId: "main-1",
                parentToolCallId: "tc-sync",
                subSessionId: "sub-sync",
                agentType: "explorer",
            },
        );
        assert.deepEqual(
            afterSpawn["/ws"]?.sessionStatesById[afterSpawn["/ws"]?.activeSession ?? ""]
                ?.agentToolPending,
            { "tc-sync": true },
        );
    });

    // backgroundSubagents is in-memory, so history replay has to rebuild it.
    // Without that every background spawn falls back to its tool call, which has
    // reported `ok` since launch — including ones the sidecar was killed during.
    it("rebuilds background state on ATTACH from in-flight and settled signals", () => {
        const launched = (toolCallId: string, subSessionId: string) => ({
            id: toolCallId,
            name: "agent",
            args: {},
            status: "ok" as const,
            details: { status: "launched", subSessionId, agentType: "explorer" },
        });
        const messages = [
            {
                id: "m1",
                kind: "assistant" as const,
                text: "",
                ts: 0,
                thinking: [],
                tools: [
                    launched("tc-live", "sub-live"),
                    launched("tc-done", "sub-done"),
                    launched("tc-killed", "sub-killed"),
                ],
            },
        ];
        const next = workspacesReducer(
            { "/ws": baseWs({ activeSession: "other", loadingSessionId: "main-1" }) },
            {
                type: "ATTACH",
                cwd: "/ws",
                sid: "main-1",
                messages,
                inFlightAgentToolCallIds: ["tc-live"],
                settledBackgroundSubSessionIds: ["sub-done"],
                makeActive: true,
            },
        );
        assert.deepEqual(
            next["/ws"]?.sessionStatesById[next["/ws"]?.activeSession ?? ""]?.backgroundSubagents,
            {
                "tc-live": "running",
                "tc-done": "completed",
                // Neither live nor settled: the process that ran it exited mid-run,
                // so it must not read as complete.
                "tc-killed": "error",
            },
        );
    });

    it("clears agentToolPending when a skill-spawned subagent ends", () => {
        const state = {
            "/ws": baseWs(
                {
                    activeSession: "main-1",
                    subagentSpawned: {
                        "main-1:tc-2": {
                            subSessionId: "sub-2",
                            agentType: "researcher",
                            parentToolCallId: "tc-2",
                        },
                    },
                },
                { agentToolPending: { "tc-2": true } },
            ),
        };
        const next = workspacesReducer(state, toolEndEvent("tc-2", "skill", false));
        assert.deepEqual(
            next["/ws"]?.sessionStatesById[next["/ws"]?.activeSession ?? ""]?.agentToolPending,
            {},
        );
    });

    it("SUBAGENT_SPAWNED adds entry keyed by parentSessionId+parentToolCallId", () => {
        const state = { "/ws": baseWs({ activeSession: "main-1" }) };
        const next = workspacesReducer(state, {
            type: "SUBAGENT_SPAWNED",
            cwd: "/ws",
            parentSessionId: "main-1",
            parentToolCallId: "tc-1",
            subSessionId: "sub-1",
            agentType: "explorer",
        });
        assert.deepEqual(next["/ws"]?.subagentSpawned["main-1:tc-1"], {
            subSessionId: "sub-1",
            agentType: "explorer",
            parentToolCallId: "tc-1",
        });
        // Must not mutate input
        assert.deepEqual(state["/ws"]?.subagentSpawned, {});
    });

    it("SUBAGENT_SPAWNED backfills details.subSessionId on the matching agent tool", () => {
        // Without this backfill the agent card has no subSessionId until
        // tool_end, so it renders "spawning…" for the whole run even
        // though the child stream is already accumulating.
        const state = {
            "/ws": baseWs(
                { activeSession: "main-1" },
                {
                    messages: [
                        {
                            id: "assistant-1",
                            kind: "assistant",
                            text: "",
                            ts: 1,
                            thinking: [],
                            tools: [
                                { id: "other-tc", name: "shell", args: {}, status: "running" },
                                { id: "tc-1", name: "agent", args: {}, status: "running" },
                            ],
                        },
                    ] as UiMessage[],
                },
            ),
        };
        const next = workspacesReducer(state, {
            type: "SUBAGENT_SPAWNED",
            cwd: "/ws",
            parentSessionId: "main-1",
            parentToolCallId: "tc-1",
            subSessionId: "sub-1",
            agentType: "explorer",
        });
        const tools = (
            next["/ws"]?.sessionStatesById[next["/ws"]?.activeSession ?? ""]
                ?.messages[0] as Extract<UiMessage, { kind: "assistant" }>
        ).tools;
        assert.deepEqual(tools[1]?.details, {
            subSessionId: "sub-1",
            agentType: "explorer",
        });
        // Sibling tools and the input state are untouched.
        assert.equal(tools[0]?.details, undefined);
        const prevTools = (
            state["/ws"]?.sessionStatesById[state["/ws"]?.activeSession ?? ""]
                ?.messages[0] as Extract<UiMessage, { kind: "assistant" }>
        ).tools;
        assert.equal(prevTools[1]?.details, undefined);
    });

    it("SUBAGENT_SPAWNED updates existing entry if same key", () => {
        const state = {
            "/ws": baseWs({
                activeSession: "main-1",
                subagentSpawned: {
                    "main-1:tc-1": {
                        subSessionId: "old",
                        agentType: "explorer",
                        parentToolCallId: "tc-1",
                    },
                },
            }),
        };
        const next = workspacesReducer(state, {
            type: "SUBAGENT_SPAWNED",
            cwd: "/ws",
            parentSessionId: "main-1",
            parentToolCallId: "tc-1",
            subSessionId: "new",
            agentType: "planner",
        });
        assert.deepEqual(next["/ws"]?.subagentSpawned["main-1:tc-1"], {
            subSessionId: "new",
            agentType: "planner",
            parentToolCallId: "tc-1",
        });
        assert.equal(Object.keys(next["/ws"]?.subagentSpawned ?? {}).length, 1);
    });

    it("CHILD_MESSAGE_EVENT appends to the canonical child transcript", () => {
        const state = {
            "/ws": baseWs({
                sessionStatesById: {
                    "sub-1": {
                        ...createSessionState(),
                        kind: "subagent",
                        messages: [
                            {
                                id: "live-asst-1",
                                kind: "assistant",
                                text: "",
                                ts: 1,
                                tools: [],
                                thinking: [],
                            } as UiMessage,
                        ],
                    },
                },
            }),
        };
        const next = workspacesReducer(state, {
            type: "CHILD_MESSAGE_EVENT",
            cwd: "/ws",
            subSessionId: "sub-1",
            suppressedThinking: false,
            now: 2,
            ev: {
                type: "message_start",
                message: { role: "assistant", timestamp: 2, content: [] },
            },
        });
        assert.equal(next["/ws"]?.sessionStatesById["sub-1"]?.messages?.length, 2);
    });

    it("CHILD_MESSAGE_EVENT creates new subSession bucket if missing", () => {
        const state = { "/ws": baseWs() };
        const next = workspacesReducer(state, {
            type: "CHILD_MESSAGE_EVENT",
            cwd: "/ws",
            subSessionId: "sub-new",
            suppressedThinking: false,
            now: 5,
            ev: {
                type: "message_start",
                message: { role: "assistant", timestamp: 5, content: [] },
            },
        });
        assert.equal(next["/ws"]?.sessionStatesById["sub-new"]?.messages?.length, 1);
    });

    it("LOAD_SUBAGENT_HISTORY loads the canonical child history", () => {
        const state = { "/ws": baseWs() };
        const history = [{ id: "h1", kind: "user", text: "hi", ts: 1 } as UiMessage];
        const next = workspacesReducer(state, {
            type: "LOAD_SUBAGENT_HISTORY",
            cwd: "/ws",
            subSessionId: "sub-1",
            messages: history,
        });
        assert.deepEqual(next["/ws"]?.sessionStatesById["sub-1"]?.messages, history);
        assert.equal(next["/ws"]?.sessionStatesById["sub-1"]?.historyLoaded, true);
        assert.equal(next["/ws"]?.sessionStatesById["sub-1"]?.kind, "subagent");
    });

    it("RESTORE_SESSION_SNAPSHOT updates the active main session without switching views", () => {
        const state = {
            "/ws": baseWs(
                { activeSession: "main-1" },
                {
                    messages: [{ id: "stale", kind: "user", text: "old", ts: 1 } as UiMessage],
                    askUserPending: { "old-tool": true },
                },
            ),
        };
        const messages = [{ id: "fresh", kind: "assistant", text: "new", ts: 2 } as UiMessage];

        const next = workspacesReducer(state, {
            type: "RESTORE_SESSION_SNAPSHOT",
            cwd: "/ws",
            sid: "main-1",
            sessionKind: "main",
            messages,
            pendingAskUserIds: ["fresh-tool"],
        });

        assert.equal(next["/ws"]?.activeSession, "main-1");
        assert.deepEqual(
            next["/ws"]?.sessionStatesById[next["/ws"]?.activeSession ?? ""]?.messages,
            messages,
        );
        assert.deepEqual(
            next["/ws"]?.sessionStatesById[next["/ws"]?.activeSession ?? ""]?.askUserPending,
            { "fresh-tool": true },
        );
    });

    it("RESTORE_SESSION_SNAPSHOT preserves optimistic pending without inferring execution", () => {
        // Re-attaching to a chat whose turn is still in flight (a subagent that
        // takes minutes) must not flip the stop button back on.
        const state = {
            "/ws": baseWs({ activeSession: "main-1" }, { pending: true }),
        };

        const next = workspacesReducer(state, {
            type: "RESTORE_SESSION_SNAPSHOT",
            cwd: "/ws",
            sid: "main-1",
            sessionKind: "main",
            messages: [],
            pendingAskUserIds: [],
        });

        assert.equal(getSessionState(next["/ws"], "main-1")?.pending, true);
        assert.equal(getSessionState(next["/ws"], "main-1")?.execution, "unknown");
    });

    it("RESTORE_SESSION_SNAPSHOT keeps an unknown execution state unknown", () => {
        const state = { "/ws": baseWs({ activeSession: "main-1" }) };

        const next = workspacesReducer(state, {
            type: "RESTORE_SESSION_SNAPSHOT",
            cwd: "/ws",
            sid: "main-1",
            sessionKind: "main",
            messages: [],
            pendingAskUserIds: [],
        });

        assert.equal(getSessionState(next["/ws"], "main-1")?.pending, false);
        assert.equal(next["/ws"]?.sessionStatesById?.["main-1"]?.execution, "unknown");
    });

    it("BEGIN_PENDING_NEW_SESSION keeps an abandoned session's running mark", () => {
        // Repro: a run is in flight, the user clicks "new chat", then goes back.
        // The run is still going on the server, and run_start fired long ago, so
        // nothing would re-mark it running — clearing the map made it read idle.
        const queued = [{ id: "q1", text: "next" }] as SessionState["queued"];
        const state = {
            "/ws": baseWs({ activeSession: "main-1" }, { pending: true, queued }),
        };

        let next = workspacesReducer(state, { type: "BEGIN_PENDING_NEW_SESSION", cwd: "/ws" });
        assert.equal(next["/ws"]?.activeSession, undefined);
        assert.equal(getSessionState(next["/ws"], "main-1")?.pending, true);
        assert.deepEqual(getSessionState(next["/ws"], "main-1")?.queued, queued);

        // Switching back restores the snapshot; the mark must survive that too.
        const afterNew = next["/ws"];
        assert.ok(afterNew);
        next = workspacesReducer(
            { "/ws": { ...afterNew, activeSession: "main-1" } },
            {
                type: "RESTORE_SESSION_SNAPSHOT",
                cwd: "/ws",
                sid: "main-1",
                sessionKind: "main",
                messages: [],
                pendingAskUserIds: [],
            },
        );
        assert.equal(getSessionState(next["/ws"], "main-1")?.pending, true);

        // And the run's own end still clears it.
        next = workspacesReducer(next, {
            type: "APPLY_EVENT",
            cwd: "/ws",
            sid: "main-1",
            suppressedThinking: false,
            now: 3,
            ev: {
                type: "run_end",
                runId: "r1",
                fromTipId: null,
                tipId: null,
                endedAt: 3,
                status: "completed",
            },
        });
        assert.equal(getSessionState(next["/ws"], "main-1")?.pending, false);
    });

    it("RESTORE_SESSION_SNAPSHOT replaces a subagent stream without changing the main view", () => {
        const state = {
            "/ws": baseWs({
                activeSession: "main-1",
                sessionStatesById: {
                    "sub-1": {
                        ...createSessionState(),
                        kind: "subagent",
                        messages: [
                            {
                                id: "partial",
                                kind: "assistant",
                                text: "partial",
                                ts: 1,
                            } as UiMessage,
                        ],
                    },
                },
            }),
        };
        const messages = [
            { id: "complete", kind: "assistant", text: "complete", ts: 2 } as UiMessage,
        ];

        const next = workspacesReducer(state, {
            type: "RESTORE_SESSION_SNAPSHOT",
            cwd: "/ws",
            sid: "sub-1",
            sessionKind: "subagent",
            messages,
        });

        assert.equal(next["/ws"]?.activeSession, "main-1");
        assert.deepEqual(next["/ws"]?.sessionStatesById["sub-1"]?.messages, messages);
        assert.equal(next["/ws"]?.sessionStatesById["sub-1"]?.historyLoaded, true);
    });

    it("ATTACH preserves subagent state when same session", () => {
        const state = {
            "/ws": baseWs(
                {
                    activeSession: "main-1",
                    subagentSpawned: {
                        "main-1:tc-1": {
                            subSessionId: "sub-1",
                            agentType: "explorer",
                            parentToolCallId: "tc-1",
                        },
                    },
                    sessionStatesById: {
                        "sub-1": {
                            ...createSessionState(),
                            kind: "subagent",
                            messages: [{ id: "m1", kind: "user", text: "x", ts: 1 } as UiMessage],
                        },
                    },
                },
                { sync: "current" },
            ),
        };
        const next = workspacesReducer(state, {
            type: "ATTACH",
            cwd: "/ws",
            sid: "main-1",
            messages: [{ id: "m2", kind: "user", text: "y", ts: 2 } as UiMessage],
            makeActive: true,
        });
        // Same session re-attach: returns unchanged, live stream is not lost.
        assert.equal(next, state);
        assert.deepEqual(next["/ws"]?.subagentSpawned["main-1:tc-1"], {
            subSessionId: "sub-1",
            agentType: "explorer",
            parentToolCallId: "tc-1",
        });
        assert.equal(next["/ws"]?.sessionStatesById["sub-1"]?.messages?.length, 1);
    });

    it("ATTACH same session refreshes background state from fresh signals", () => {
        // After a sidecar restart the same sid re-attaches, and the live map is
        // stale: a child the old process ran is stuck on "running" forever. The
        // attach response's in-flight + settled signals are the only correction.
        const launched = (toolCallId: string, subSessionId: string) => ({
            id: toolCallId,
            name: "agent",
            args: {},
            status: "ok" as const,
            details: { status: "launched", subSessionId, agentType: "explorer" },
        });
        const messages = [
            {
                id: "m1",
                kind: "assistant" as const,
                text: "",
                ts: 0,
                thinking: [],
                tools: [launched("tc-stale", "sub-stale"), launched("tc-err", "sub-err")],
            },
        ];
        const state = {
            "/ws": baseWs(
                { activeSession: "main-1" },
                {
                    sync: "current",
                    backgroundSubagents: { "tc-stale": "running", "tc-err": "error" },
                },
            ),
        };
        const next = workspacesReducer(state, {
            type: "ATTACH",
            cwd: "/ws",
            sid: "main-1",
            messages,
            inFlightAgentToolCallIds: [],
            settledBackgroundSubSessionIds: ["sub-stale", "sub-err"],
            makeActive: true,
        });
        assert.deepEqual(
            next["/ws"]?.sessionStatesById[next["/ws"]?.activeSession ?? ""]?.backgroundSubagents,
            {
                "tc-stale": "completed",
                // A recorded terminal outcome wins: SUBAGENT_SETTLED knew the real
                // outcome, while the rebuild can only say "completed" for any
                // settled child.
                "tc-err": "error",
            },
        );
        // Messages are not replaced on a same-session re-attach.
        assert.deepEqual(
            next["/ws"]?.sessionStatesById[next["/ws"]?.activeSession ?? ""]?.messages,
            [],
        );
    });

    it("ATTACH retains independently cached child streams and parent relations", () => {
        const state = {
            "/ws": baseWs({
                activeSession: "main-1",
                subagentSpawned: {
                    "main-1:tc-1": {
                        subSessionId: "sub-1",
                        agentType: "explorer",
                        parentToolCallId: "tc-1",
                    },
                },
                loadingSessionId: "main-2",
                sessionStatesById: {
                    "sub-1": {
                        ...createSessionState(),
                        kind: "subagent",
                        messages: [{ id: "m1", kind: "user", text: "x", ts: 1 } as UiMessage],
                        historyLoaded: true,
                        sync: "current",
                    },
                },
            }),
        };
        const next = workspacesReducer(state, {
            type: "ATTACH",
            cwd: "/ws",
            sid: "main-2",
            messages: [],
            makeActive: true,
        });
        assert.equal(next["/ws"]?.activeSession, "main-2");
        assert.equal(next["/ws"]?.subagentSpawned["main-1:tc-1"]?.subSessionId, "sub-1");
        assert.equal(next["/ws"]?.sessionStatesById["sub-1"]?.messages?.length, 1);
        assert.equal(next["/ws"]?.sessionStatesById["sub-1"]?.historyLoaded, true);
    });
});

describe("workspacesReducer — askUser pending lifecycle", () => {
    // askUser tool: waiting=true → askUserPending[toolCallId]=true;
    // waiting=false (user has answered) → askUserPending deletes that key;
    // Under no circumstances may the reducer mutate the action.ev input (the previous
    // `action.ev.result.details = ...` was a bug).
    function askUserEvent(toolCallId: string, waiting: boolean, questions?: unknown) {
        return {
            type: "APPLY_EVENT" as const,
            cwd: "/ws",
            sid: "s1",
            suppressedThinking: false,
            now: 1,
            ev: {
                type: "tool_end",
                toolName: "askUser",
                toolCallId: asToolCallId(toolCallId),
                isError: false,
                result: { details: { waiting, questions } },
            } satisfies SessionEventLike,
        };
    }

    it("waiting=true writes askUserPending[toolCallId] = true", () => {
        const state = { "/ws": baseWs({ activeSession: "s1" }) };
        const next = workspacesReducer(state, askUserEvent("tc-1", true));
        assert.equal(
            next["/ws"]?.sessionStatesById[next["/ws"]?.activeSession ?? ""]?.askUserPending[
                "tc-1"
            ],
            true,
        );
    });

    it("waiting=false on a tracked toolCallId removes the pending entry", () => {
        const state = {
            "/ws": baseWs({ activeSession: "s1" }, { askUserPending: { "tc-1": true } }),
        };
        const next = workspacesReducer(state, askUserEvent("tc-1", false));
        assert.deepEqual(
            next["/ws"]?.sessionStatesById[next["/ws"]?.activeSession ?? ""]?.askUserPending,
            {},
        );
    });

    it("does not mutate the action.ev object across APPLY_EVENT", () => {
        // Key invariant: previously the reducer assigned `action.ev.result.details = {...}`
        // directly in the waiting !== true branch, contaminating the input —
        // StrictMode's double-call / time-travel debugging would break.
        const ev = {
            type: "tool_end",
            toolName: "askUser",
            toolCallId: asToolCallId("tc-1"),
            isError: false,
            result: { details: { waiting: true, questions: [{ question: "q" }] } },
        } satisfies SessionEventLike;
        const action = {
            type: "APPLY_EVENT" as const,
            cwd: "/ws",
            sid: "s1",
            suppressedThinking: false,
            now: 1,
            ev,
        };
        const state = { "/ws": baseWs({ activeSession: "s1" }) };
        workspacesReducer(state, action);
        // Input ev.result.details must not be rewritten (SessionEventLike makes result
        // optional + details: unknown; here it is narrowed and asserted)
        const details = ev.result?.details as {
            waiting?: boolean;
            questions?: { question: string }[];
        };
        assert.equal(details.waiting, true);
        assert.deepEqual(details.questions, [{ question: "q" }]);
    });

    it("ASKUSER_ANSWERED with cwd removes pending for that toolCallId", () => {
        const state = {
            "/ws": baseWs({ activeSession: "s1" }, { askUserPending: { "tc-1": true } }),
        };
        const next = workspacesReducer(state, {
            type: "ASKUSER_ANSWERED",
            cwd: "/ws",
            toolCallId: "tc-1",
            answers: { q1: "opt-a" },
        });
        assert.deepEqual(
            next["/ws"]?.sessionStatesById[next["/ws"]?.activeSession ?? ""]?.askUserPending,
            {},
        );
    });

    it("ASKUSER_ANSWERED only clears pending in the addressed workspace", () => {
        const state = {
            "/a": baseWs({ cwd: "/a", activeSession: "s1" }, { askUserPending: { "tc-1": true } }),
            "/b": baseWs({ cwd: "/b", activeSession: "s2" }, { askUserPending: { "tc-1": true } }),
        };
        const next = workspacesReducer(state, {
            type: "ASKUSER_ANSWERED",
            cwd: "/a",
            toolCallId: "tc-1",
            answers: { q1: "opt-a" },
        });
        assert.deepEqual(
            next["/a"]?.sessionStatesById[next["/a"]?.activeSession ?? ""]?.askUserPending,
            {},
        );
        // A same-id pending elsewhere must survive: the reducer no longer scans,
        // so it can never clear the wrong workspace's card.
        assert.deepEqual(
            next["/b"]?.sessionStatesById[next["/b"]?.activeSession ?? ""]?.askUserPending,
            { "tc-1": true },
        );
    });

    it("ASKUSER_ANSWERED on unknown toolCallId leaves state unchanged", () => {
        const state = {
            "/ws": baseWs({ activeSession: "s1" }, { askUserPending: { "tc-1": true } }),
        };
        const next = workspacesReducer(state, {
            type: "ASKUSER_ANSWERED",
            cwd: "/ws",
            toolCallId: "tc-doesnt-exist",
            answers: {},
        });
        assert.deepEqual(
            next["/ws"]?.sessionStatesById[next["/ws"]?.activeSession ?? ""]?.askUserPending,
            { "tc-1": true },
        );
    });
});

describe("workspacesReducer — command permission pending lifecycle", () => {
    function permissionRequest(
        overrides: Partial<CommandPermissionRequest> = {},
    ): CommandPermissionRequest {
        return {
            requestId: "req-1",
            sessionId: asSessionId("s1"),
            toolCallId: asToolCallId("tc-root"),
            command: "rm -rf build",
            kind: "command",
            evaluation: { behavior: "ask", risk: "destructive", reason: "deletes a directory" },
            ...overrides,
        };
    }

    // A settled `agent` card is the background-spawn shape: it reports `ok`
    // from the moment it launches, so the approval has to surface without
    // relying on the card still being `running`.
    function assistantWithAgentCard(toolCallId: string): UiMessage[] {
        return [
            {
                id: "assistant-1",
                kind: "assistant",
                text: "",
                ts: 1,
                thinking: [],
                tools: [{ id: toolCallId, name: "agent", args: { prompt: "go" }, status: "ok" }],
            },
        ];
    }

    function toolById(messages: UiMessage[] | undefined, id: string) {
        const first = messages?.[0];
        if (first?.kind !== "assistant") throw new Error("expected an assistant message");
        const tool = first.tools.find((t) => t.id === id);
        if (!tool) throw new Error(`missing tool ${id}`);
        return tool;
    }

    it("records the request when the requesting session is not the active one", () => {
        const state = {
            "/ws": baseWs(
                { activeSession: "s-other" },
                { messages: assistantWithAgentCard("tc-root") },
            ),
        };
        const next = workspacesReducer(state, {
            type: "COMMAND_PERMISSION_REQUESTED",
            cwd: "/ws",
            sid: "s1",
            request: permissionRequest({ displayToolCallId: asToolCallId("tc-root") }),
        });
        assert.equal(next["/ws"]?.pendingCommandPermissions["req-1"]?.command, "rm -rf build");
        // That session's card isn't on screen, so there is nothing to patch.
        assert.equal(
            toolById(
                next["/ws"]?.sessionStatesById[next["/ws"]?.activeSession ?? ""]?.messages,
                "tc-root",
            ).details,
            undefined,
        );
    });

    it("also patches the card when the requesting session is on screen", () => {
        const state = {
            "/ws": baseWs({ activeSession: "s1" }, { messages: assistantWithAgentCard("tc-root") }),
        };
        const next = workspacesReducer(state, {
            type: "COMMAND_PERMISSION_REQUESTED",
            cwd: "/ws",
            sid: "s1",
            request: permissionRequest({ displayToolCallId: asToolCallId("tc-root") }),
        });
        assert.ok(next["/ws"]?.pendingCommandPermissions["req-1"]);
        const details = toolById(
            next["/ws"]?.sessionStatesById[next["/ws"]?.activeSession ?? ""]?.messages,
            "tc-root",
        ).details as { commandPermission?: CommandPermissionRequest } | undefined;
        assert.equal(details?.commandPermission?.requestId, "req-1");
    });

    it("keeps pending approvals across a session switch", () => {
        // ATTACH replaces `messages` wholesale; the table must not be rebuilt
        // along with them or a background subagent's approval is stranded.
        const state = {
            "/ws": baseWs({
                activeSession: "s1",
                pendingCommandPermissions: { "req-1": permissionRequest() },
            }),
        };
        const next = workspacesReducer(state, {
            type: "ATTACH",
            cwd: "/ws",
            sid: "s2",
            messages: [],
            makeActive: true,
        });
        assert.deepEqual(Object.keys(next["/ws"]?.pendingCommandPermissions ?? {}), ["req-1"]);
    });

    it("COMMAND_PERMISSION_RESOLVED drops the entry", () => {
        const state = {
            "/ws": baseWs({
                activeSession: "s1",
                pendingCommandPermissions: {
                    "req-1": permissionRequest(),
                    "req-2": permissionRequest({ requestId: "req-2" }),
                },
            }),
        };
        const next = workspacesReducer(state, {
            type: "COMMAND_PERMISSION_RESOLVED",
            cwd: "/ws",
            requestId: "req-1",
        });
        assert.deepEqual(Object.keys(next["/ws"]?.pendingCommandPermissions ?? {}), ["req-2"]);
    });

    it("SIDECAR_RESTARTED clears the table — the old daemon's broker is gone", () => {
        const state = {
            "/ws": baseWs({ pendingCommandPermissions: { "req-1": permissionRequest() } }),
        };
        const next = workspacesReducer(state, { type: "SIDECAR_RESTARTED", cwd: "/ws" });
        assert.deepEqual(next["/ws"]?.pendingCommandPermissions, {});
    });

    it("REMOVE_SESSION drops requests owned by or displayed in that session", () => {
        const state = {
            "/ws": baseWs({
                sessions: [
                    { id: "s1", createdAt: "2026-01-01T00:00:00Z" },
                    { id: "s2", createdAt: "2026-01-01T00:00:00Z" },
                ],
                pendingCommandPermissions: {
                    own: permissionRequest({ requestId: "own" }),
                    child: permissionRequest({
                        requestId: "child",
                        sessionId: asSessionId("sub-1"),
                        displaySessionId: asSessionId("s1"),
                    }),
                    other: permissionRequest({ requestId: "other", sessionId: asSessionId("s2") }),
                },
            }),
        };
        const next = workspacesReducer(state, { type: "REMOVE_SESSION", cwd: "/ws", sid: "s1" });
        assert.deepEqual(Object.keys(next["/ws"]?.pendingCommandPermissions ?? {}), ["other"]);
    });
});

describe("workspacesReducer — per-session task snapshots", () => {
    it("TASKS_UPDATED writes into the session's own slot, isolated per sid", () => {
        const state = { "/ws": baseWs({ activeSession: "s1" }) };
        const active = {
            id: "l1",
            name: "A",
            tasks: [{ id: "t1", content: "x", status: "pending" as const, activeForm: "x" }],
        };
        const next = workspacesReducer(state, {
            type: "TASKS_UPDATED",
            cwd: "/ws",
            sid: "s1",
            active,
            history: [],
        });
        assert.equal(next["/ws"]?.sessionStatesById.s1?.taskSnapshot?.active?.id, "l1");
        // other session untouched
        assert.equal(next["/ws"]?.sessionStatesById.s2, undefined);
    });

    it("two sessions keep independent snapshots", () => {
        let state: Record<string, WorkspaceState> = {
            "/ws": baseWs({
                activeSession: "s1",
                sessions: [
                    { id: "s1", createdAt: "2026-01-01" },
                    { id: "s2", createdAt: "2026-01-02" },
                ],
            }),
        };
        state = workspacesReducer(state, {
            type: "TASKS_UPDATED",
            cwd: "/ws",
            sid: "s1",
            active: { id: "l1", name: "A", tasks: [] },
            history: [],
        });
        state = workspacesReducer(state, {
            type: "TASKS_UPDATED",
            cwd: "/ws",
            sid: "s2",
            active: { id: "l2", name: "B", tasks: [] },
            history: [],
        });
        assert.equal(state["/ws"]?.sessionStatesById.s1?.taskSnapshot?.active?.id, "l1");
        assert.equal(state["/ws"]?.sessionStatesById.s2?.taskSnapshot?.active?.id, "l2");
    });

    it("ignores TASKS_UPDATED and PLAN_STATE_UPDATED for unknown session IDs", () => {
        let state: Record<string, WorkspaceState> = { "/ws": baseWs({ activeSession: "s1" }) };
        state = workspacesReducer(state, {
            type: "TASKS_UPDATED",
            cwd: "/ws",
            sid: "unknown-subagent-sid",
            active: { id: "l1", name: "Sub", tasks: [] },
            history: [],
        });
        state = workspacesReducer(state, {
            type: "PLAN_STATE_UPDATED",
            cwd: "/ws",
            sid: "unknown-evicted-sid",
            active: true,
            currentSlug: "slug-x",
        });
        assert.equal(state["/ws"]?.sessionStatesById["unknown-subagent-sid"], undefined);
        assert.equal(state["/ws"]?.sessionStatesById["unknown-evicted-sid"], undefined);
    });
});

describe("workspacesReducer — plan state", () => {
    it("PLAN_STATE_UPDATED writes per-session plan state", () => {
        const state = { "/ws": baseWs({ activeSession: "s1" }) };
        const next = workspacesReducer(state, {
            type: "PLAN_STATE_UPDATED",
            cwd: "/ws",
            sid: "s1",
            active: true,
            currentSlug: "slug-1",
        });
        assert.equal(next["/ws"]?.sessionStatesById.s1?.planState?.active, true);
        assert.equal(next["/ws"]?.sessionStatesById.s1?.planState?.currentSlug, "slug-1");
    });
});

describe("workspacesReducer — history detail (lazy-loaded on expand)", () => {
    it("HISTORY_DETAIL_LOADED writes per-session AND per-listId slot", () => {
        const state: Record<string, WorkspaceState> = { "/ws": baseWs({ activeSession: "s1" }) };
        const tasks = [
            { id: "t1", content: "x", status: "completed" as const, activeForm: "x" },
            { id: "t2", content: "y", status: "failed" as const, activeForm: "y" },
        ];
        const next = workspacesReducer(state, {
            type: "HISTORY_DETAIL_LOADED",
            cwd: "/ws",
            sid: "s1",
            listId: "L-1",
            tasks,
        });
        const slot = next["/ws"]?.sessionStatesById.s1?.historyDetails["L-1"];
        assert.equal(slot?.tasks.length, 2);
        assert.equal(slot?.tasks[0]?.status, "completed");
        assert.equal(slot?.tasks[1]?.status, "failed");
        // Other listId / other sessions are untouched
        assert.equal(next["/ws"]?.sessionStatesById.s1?.historyDetails["L-2"], undefined);
        assert.equal(next["/ws"]?.sessionStatesById.s2, undefined);
    });

    it("多个 listId 在同一 session 下并存,互不覆盖", () => {
        const state: Record<string, WorkspaceState> = { "/ws": baseWs({ activeSession: "s1" }) };
        const a = [{ id: "ta", content: "A", status: "completed" as const, activeForm: "A" }];
        const b = [{ id: "tb", content: "B", status: "failed" as const, activeForm: "B" }];
        let next = workspacesReducer(state, {
            type: "HISTORY_DETAIL_LOADED",
            cwd: "/ws",
            sid: "s1",
            listId: "L-a",
            tasks: a,
        });
        next = workspacesReducer(next, {
            type: "HISTORY_DETAIL_LOADED",
            cwd: "/ws",
            sid: "s1",
            listId: "L-b",
            tasks: b,
        });
        assert.equal(next["/ws"]?.sessionStatesById.s1?.historyDetails["L-a"]?.tasks[0]?.id, "ta");
        assert.equal(next["/ws"]?.sessionStatesById.s1?.historyDetails["L-b"]?.tasks[0]?.id, "tb");
    });

    it("unknown cwd 时 action 是 no-op,不抛错", () => {
        const next = workspacesReducer(
            {},
            { type: "HISTORY_DETAIL_LOADED", cwd: "/other", sid: "s1", listId: "L", tasks: [] },
        );
        assert.deepEqual(next, {});
    });
});

describe("workspacesReducer — per-session pending", () => {
    it("SET_PENDING writes into the session's own slot", () => {
        const state = { "/ws": baseWs({ activeSession: "s1" }) };
        const next = workspacesReducer(state, {
            type: "SET_PENDING",
            cwd: "/ws",
            sid: "s1",
            pending: true,
        });
        assert.equal(getSessionState(next["/ws"], "s1")?.pending, true);
        assert.equal(getSessionState(next["/ws"], "s2"), undefined);
    });

    it("two sessions keep independent pending state", () => {
        let state: Record<string, WorkspaceState> = { "/ws": baseWs({ activeSession: "s1" }) };
        state = workspacesReducer(state, {
            type: "SET_PENDING",
            cwd: "/ws",
            sid: "s1",
            pending: true,
        });
        state = workspacesReducer(state, {
            type: "SET_PENDING",
            cwd: "/ws",
            sid: "s2",
            pending: false,
        });
        assert.equal(getSessionState(state["/ws"], "s1")?.pending, true);
        assert.equal(getSessionState(state["/ws"], "s2")?.pending, false);
    });

    it("ATTACH to another session preserves the running session's state", () => {
        const state = {
            "/ws": baseWs({ activeSession: "s1", loadingSessionId: "s2" }, { pending: true }),
        };
        const next = workspacesReducer(state, {
            type: "ATTACH",
            cwd: "/ws",
            sid: "s2",
            messages: [],
            makeActive: true,
        });
        assert.equal(next["/ws"]?.activeSession, "s2");
        // Switching to an idle session: s2 has no running state → button shows "Send"
        assert.equal(getSessionState(next["/ws"], "s2")?.pending, false);
        // Switching back can still restore "Stop"
        assert.equal(getSessionState(next["/ws"], "s1")?.pending, true);
    });

    it("APPEND_SYSTEM does not infer execution completion from a diagnostic message", () => {
        const state = {
            "/ws": baseWs({ activeSession: "s1" }, { pending: true }),
        };
        state["/ws"].sessionStatesById.s2 = { ...createSessionState(), pending: true };
        const next = workspacesReducer(state, {
            type: "APPEND_SYSTEM",
            cwd: "/ws",
            sid: "s1",
            msg: { id: "sys", kind: "system", text: "x", ts: 1 } as UiMessage,
        });
        assert.equal(getSessionState(next["/ws"], "s1")?.pending, true);
        assert.equal(getSessionState(next["/ws"], "s2")?.pending, true);
        assert.equal(getSessionState(next["/ws"], "s1")?.execution, "unknown");
    });

    it("SET_PENDING clears pending for background session by its own sid, without affecting active session", () => {
        // Both completion paths settle the captured session independently of navigation.
        const state = {
            "/ws": baseWs({ activeSession: "s2" }, { pending: false }),
        };
        state["/ws"].sessionStatesById.s1 = { ...createSessionState(), pending: true };
        // The final response settles s1 while s2 remains selected.
        const afterAppend = workspacesReducer(state, {
            type: "APPEND_ASSISTANT_FINAL",
            cwd: "/ws",
            sid: "s1",
            reply: {
                id: "r1",
                role: "assistant",
                content: [{ kind: "text", text: "done" }],
                stopReason: "end_turn",
                timestamp: 0,
            } as never,
        });
        assert.equal(getSessionState(afterAppend["/ws"], "s1")?.pending, false);
        // active session untouched
        assert.equal(getSessionState(afterAppend["/ws"], "s2")?.pending, false);

        // Step 2: SET_PENDING with captured promptSid clears background session's slot
        // (this is what useWorkspaces must dispatch in the non-empty reply branch)
        const afterClear = workspacesReducer(afterAppend, {
            type: "SET_PENDING",
            cwd: "/ws",
            sid: "s1",
            pending: false,
        });
        assert.equal(getSessionState(afterClear["/ws"], "s1")?.pending, false);
        // active session s2 still unaffected
        assert.equal(getSessionState(afterClear["/ws"], "s2")?.pending, false);
    });
});

describe("workspacesReducer — run events drive pending", () => {
    it("run_start sets the session's pending state", () => {
        const state = { "/ws": baseWs({ activeSession: "s1" }) };
        const next = workspacesReducer(state, {
            type: "APPLY_EVENT",
            cwd: "/ws",
            sid: "s1",
            suppressedThinking: false,
            now: 1,
            ev: { type: "run_start" } as SessionEventLike,
        });
        assert.equal(getSessionState(next["/ws"], "s1")?.pending, true);
    });

    it("run_end clears pending; mid-run turn_end does not", () => {
        let state: Record<string, WorkspaceState> = {
            "/ws": baseWs({ activeSession: "s1" }, { pending: true, execution: "running" }),
        };
        state = workspacesReducer(state, {
            type: "APPLY_EVENT",
            cwd: "/ws",
            sid: "s1",
            suppressedThinking: false,
            now: 1,
            ev: { type: "turn_end" } as SessionEventLike,
        });
        assert.equal(getSessionState(state["/ws"], "s1")?.pending, true, "turn_end must not clear");
        state = workspacesReducer(state, {
            type: "APPLY_EVENT",
            cwd: "/ws",
            sid: "s1",
            suppressedThinking: false,
            now: 1,
            ev: { type: "run_end", status: "completed" } as SessionEventLike,
        });
        assert.equal(getSessionState(state["/ws"], "s1")?.pending, false);
    });

    it("background-session run events still drive that session's pending state", () => {
        // The sidebar status dot reads session state's pending flag for every
        // session, so run events must apply even when the sid is not activeSession
        // (e.g. an IM-channel turn running while the user views another chat).
        let state: Record<string, WorkspaceState> = {
            "/ws": baseWs(
                { activeSession: "active" },
                { messages: [{ id: "m1", kind: "user", text: "keep", ts: 1 } as UiMessage] },
            ),
        };
        state = workspacesReducer(state, {
            type: "APPLY_EVENT",
            cwd: "/ws",
            sid: "bg",
            suppressedThinking: false,
            now: 1,
            ev: { type: "run_start" } as SessionEventLike,
        });
        assert.equal(getSessionState(state["/ws"], "bg")?.pending, true);
        assert.equal(
            state["/ws"]?.sessionStatesById[state["/ws"]?.activeSession ?? ""]?.messages.length,
            1,
            "messages untouched for background sid",
        );
        state = workspacesReducer(state, {
            type: "APPLY_EVENT",
            cwd: "/ws",
            sid: "bg",
            suppressedThinking: false,
            now: 2,
            ev: { type: "run_end", status: "completed" } as SessionEventLike,
        });
        assert.equal(getSessionState(state["/ws"], "bg")?.pending, false);
    });
});

describe("workspacesReducer — steering queue", () => {
    const steerEvent = (texts: Array<{ entryId: string; text: string }>) =>
        ({
            type: "queue_update",
            queues: texts.map((t) => ({
                entryId: t.entryId,
                kind: "steer",
                type: "message",
                message: { role: "user", content: t.text },
            })),
        }) as unknown as SessionEventLike;

    it("queue_update replaces the authoritative list", () => {
        const state = { "/ws": baseWs({ activeSession: "s1" }) };
        const next = workspacesReducer(state, {
            type: "APPLY_EVENT",
            cwd: "/ws",
            sid: "s1",
            suppressedThinking: false,
            now: 1,
            ev: steerEvent([
                { entryId: "e1", text: "wait, also do X" },
                { entryId: "e2", text: "and Y" },
            ]),
        });
        const queue = getSessionState(next["/ws"], "s1")?.queued ?? [];
        assert.equal(queue.length, 2);
        assert.equal(queue[0]?.id, "e1");
        assert.equal(queue[0]?.kind, "steer");
        assert.equal(queue[1]?.text, "and Y");
    });

    it("queue_update keeps ALL optimistic rows; only REMOVE_QUEUED retires them", () => {
        // pi emits queue_update from inside the lane command, before the enqueue
        // RPC response arrives, so the server row lands while the matching
        // optimistic row is still pending. The reducer must not try to match
        // them (two identical steers would conflate); the enqueue caller retires
        // its own optimistic row via REMOVE_QUEUED once the RPC settles.
        const state = {
            "/ws": baseWs(
                { activeSession: "s1" },
                {
                    queued: [
                        {
                            id: "optimistic-queued-1",
                            kind: "steer" as const,
                            text: "echo me",
                            optimistic: true,
                        },
                        {
                            id: "optimistic-queued-2",
                            kind: "steer" as const,
                            text: "still local",
                            optimistic: true,
                        },
                    ],
                },
            ),
        };
        const next = workspacesReducer(state, {
            type: "APPLY_EVENT",
            cwd: "/ws",
            sid: "s1",
            suppressedThinking: false,
            now: 1,
            ev: steerEvent([{ entryId: "e1", text: "echo me" }]),
        });
        const queue = getSessionState(next["/ws"], "s1")?.queued ?? [];
        // Optimistic rows keep their slots ahead of the server list, even the
        // one the server just echoed.
        assert.deepEqual(
            queue.map((q) => [q.id, q.text]),
            [
                ["optimistic-queued-1", "echo me"],
                ["optimistic-queued-2", "still local"],
                ["e1", "echo me"],
            ],
        );
    });

    it("queue_update replaces only the server rows, wholesale", () => {
        const state = {
            "/ws": baseWs(
                { activeSession: "s1" },
                {
                    queued: [
                        { id: "e-old", kind: "steer" as const, text: "stale server row" },
                        {
                            id: "optimistic-queued-1",
                            kind: "followUp" as const,
                            text: "local",
                            optimistic: true,
                        },
                    ],
                },
            ),
        };
        const next = workspacesReducer(state, {
            type: "APPLY_EVENT",
            cwd: "/ws",
            sid: "s1",
            suppressedThinking: false,
            now: 1,
            ev: steerEvent([{ entryId: "e-new", text: "fresh server row" }]),
        });
        const queue = getSessionState(next["/ws"], "s1")?.queued ?? [];
        assert.deepEqual(
            queue.map((q) => q.id),
            ["optimistic-queued-1", "e-new"],
        );
    });

    it("operation_abort drains the queue for that session", () => {
        const state = {
            "/ws": baseWs(
                { activeSession: "s1" },
                { queued: [{ id: "e1", kind: "steer" as const, text: "x" }] },
            ),
        };
        state["/ws"].sessionStatesById.s2 = {
            ...createSessionState(),
            queued: [{ id: "e2", kind: "steer" as const, text: "y" }],
        };
        const next = workspacesReducer(state, {
            type: "APPLY_EVENT",
            cwd: "/ws",
            sid: "s1",
            suppressedThinking: false,
            now: 1,
            ev: { type: "operation_abort", operationId: "op-1", steer: [], followUp: [] },
        });
        assert.deepEqual(getSessionState(next["/ws"], "s1")?.queued, []);
        assert.equal(
            getSessionState(next["/ws"], "s2")?.queued.length,
            1,
            "other session untouched",
        );
    });

    it("keeps queued messages during a batch interrupt until queue_update arrives", () => {
        const items = [
            { id: "now", kind: "steer" as const, text: "x" },
            { id: "later", kind: "followUp" as const, text: "y" },
        ];
        const state = {
            "/ws": baseWs({ activeSession: "s1" }, { queued: items }),
        };
        const action = {
            type: "APPLY_EVENT" as const,
            cwd: "/ws",
            sid: "s1",
            suppressedThinking: false,
            now: 1,
        };
        const interrupted = workspacesReducer(state, {
            ...action,
            ev: {
                type: "operation_abort",
                operationId: "op-1",
                steer: [],
                followUp: [],
                queuePreserved: true,
            },
        });
        assert.deepEqual(getSessionState(interrupted["/ws"], "s1")?.queued, items);
        const admitted = workspacesReducer(interrupted, {
            ...action,
            ev: {
                type: "queue_update",
                queues: [
                    {
                        entryId: "later",
                        kind: "followUp",
                        message: { role: "user", content: "y", timestamp: 1 },
                    },
                ],
            },
        });
        assert.deepEqual(getSessionState(admitted["/ws"], "s1")?.queued, [items[1]]);
    });

    it("APPEND_QUEUED / REMOVE_QUEUED manage optimistic rows", () => {
        let state: Record<string, WorkspaceState> = { "/ws": baseWs({ activeSession: "s1" }) };
        state = workspacesReducer(state, {
            type: "APPEND_QUEUED",
            cwd: "/ws",
            sid: "s1",
            item: {
                id: "optimistic-queued-9",
                kind: "steer",
                text: "pending words",
                optimistic: true,
            },
        });
        assert.equal(getSessionState(state["/ws"], "s1")?.queued.length, 1);
        const removed = workspacesReducer(state, {
            type: "REMOVE_QUEUED",
            cwd: "/ws",
            sid: "s1",
            id: "optimistic-queued-9",
        });
        assert.deepEqual(getSessionState(removed["/ws"], "s1")?.queued, []);
        // Removing an unknown id is a no-op (identity preserved).
        const noop = workspacesReducer(state, {
            type: "REMOVE_QUEUED",
            cwd: "/ws",
            sid: "s1",
            id: "nope",
        });
        assert.equal(noop, state);
    });

    it("REMOVE_SESSION drops the removed sid's queue slot", () => {
        const state = {
            "/ws": baseWs({
                activeSession: "s2",
                sessions: [
                    { id: "s1", createdAt: "2024-01-01" },
                    { id: "s2", createdAt: "2024-01-02" },
                ],
                sessionStatesById: {
                    s1: {
                        ...createSessionState(),
                        queued: [{ id: "e1", kind: "steer" as const, text: "x" }],
                    },
                    s2: {
                        ...createSessionState(),
                        queued: [{ id: "e2", kind: "steer" as const, text: "y" }],
                    },
                },
            }),
        };
        const next = workspacesReducer(state, {
            type: "REMOVE_SESSION",
            cwd: "/ws",
            sid: "s1",
        });
        assert.equal(next["/ws"]?.sessionStatesById.s1, undefined);
        assert.equal(next["/ws"]?.sessionStatesById.s2?.queued.length, 1);
    });

    it("background-session queue_update tracks that session without touching messages", () => {
        // Otherwise queued rows accumulate while a session runs in the
        // background and are stale when the user switches back.
        const state = {
            "/ws": baseWs(
                { activeSession: "active" },
                { messages: [{ id: "m1", kind: "user", text: "keep", ts: 1 } as UiMessage] },
            ),
        };
        const next = workspacesReducer(state, {
            type: "APPLY_EVENT",
            cwd: "/ws",
            sid: "bg",
            suppressedThinking: false,
            now: 1,
            ev: steerEvent([{ entryId: "e1", text: "bg steer" }]),
        });
        assert.equal(getSessionState(next["/ws"], "bg")?.queued.length, 1);
        assert.equal(getSessionState(next["/ws"], "bg")?.queued[0]?.id, "e1");
        assert.equal(
            next["/ws"]?.sessionStatesById[next["/ws"]?.activeSession ?? ""]?.messages.length,
            1,
            "messages untouched for background sid",
        );
    });
});

describe("patchSession message metadata preservation", () => {
    it("SUBAGENT_STARTED keeps updated revision, messageVersions, cacheBytes, and subagentInputVersion", () => {
        const assistantMsg: UiMessage = {
            id: "a1",
            kind: "assistant",
            text: "",
            ts: 10,
            thinking: [],
            tools: [
                {
                    id: "tc-chat-1",
                    name: "chatToAgent",
                    args: {},
                    status: "ok",
                    details: {
                        subSessionId: "sub-1",
                        messageId: "msg-1",
                        runId: "run-1",
                        status: "queued",
                        effectiveDelivery: "queued",
                    },
                },
            ],
        };
        const initialSession = updateSessionMessages(createSessionState(), [assistantMsg]);
        const msgKey = messageIdentityKey(assistantMsg);
        const state = {
            "/ws": baseWs({ activeSession: "s1", sessionStatesById: { s1: initialSession } }),
        };

        const next = workspacesReducer(state, {
            type: "SUBAGENT_STARTED",
            cwd: "/ws",
            parentSessionId: "s1",
            parentToolCallId: "tc-parent",
            subSessionId: "sub-1",
            agentType: "explorer",
            runId: "run-1",
            messageId: "msg-1",
            startedAt: 1000,
        });

        const updated = getSessionState(next["/ws"], "s1");
        assert.ok(updated);
        assert.equal(updated.revision, initialSession.revision + 1);
        assert.equal(updated.messageVersions[msgKey], updated.revision);
        assert.equal(updated.cacheBytes, transcriptBytes(updated.messages));
        assert.ok(updated.subagentInputVersion > initialSession.subagentInputVersion);
    });

    it("ATTACH with activeSubagentChatRuns keeps updated message metadata from applyStartedRun", () => {
        const assistantMsg: UiMessage = {
            id: "a1",
            kind: "assistant",
            text: "",
            ts: 20,
            thinking: [],
            tools: [
                {
                    id: "tc-chat-2",
                    name: "chatToAgent",
                    args: {},
                    status: "ok",
                    details: {
                        subSessionId: "sub-2",
                        messageId: "msg-2",
                        runId: "run-2",
                        status: "queued",
                        effectiveDelivery: "queued",
                    },
                },
            ],
        };
        const initialSession = updateSessionMessages(createSessionState(), [assistantMsg]);
        const msgKey = messageIdentityKey(assistantMsg);
        const state = {
            "/ws": baseWs({ activeSession: "s1", sessionStatesById: { s1: initialSession } }),
        };

        const next = workspacesReducer(state, {
            type: "ATTACH",
            cwd: "/ws",
            sid: "s1",
            messages: [assistantMsg],
            makeActive: true,
            activeSubagentChatRuns: [
                {
                    parentSessionId: asSessionId("s1"),
                    parentToolCallId: asToolCallId("tc-parent-2"),
                    subSessionId: asSessionId("sub-2"),
                    agentType: "explorer",
                    runId: "run-2",
                    messageId: "msg-2",
                    startedAt: 2000,
                },
            ],
        });

        const updated = getSessionState(next["/ws"], "s1");
        assert.ok(updated);
        assert.ok(updated.revision > initialSession.revision);
        assert.equal(updated.messageVersions[msgKey], updated.revision);
        assert.equal(updated.cacheBytes, transcriptBytes(updated.messages));
        assert.ok(updated.subagentInputVersion > initialSession.subagentInputVersion);
    });
});

describe("workspacesReducer — live askUser answer sync", () => {
    it("closes the original card on an accepted free-text answer without a second tool call", () => {
        const messages: UiMessage[] = [
            {
                id: "m1",
                kind: "assistant",
                text: "",
                ts: 1,
                thinking: [],
                tools: [
                    {
                        id: "tc-1",
                        name: "askUser",
                        args: { questions: [{ question: "q1" }] },
                        status: "ok",
                        details: { waiting: true, questions: [{ question: "q1" }] },
                    },
                ],
            },
        ];
        const state = {
            "/ws": baseWs({ activeSession: "s1" }, { messages, askUserPending: { "tc-1": true } }),
        };
        const next = workspacesReducer(state, {
            type: "APPLY_EVENT",
            cwd: "/ws",
            sid: "s1",
            suppressedThinking: false,
            now: 2,
            ev: {
                type: "ask_user_answer",
                toolCallId: asToolCallId("tc-1"),
                answers: { q1: "custom words" },
            },
        });
        const session = getSessionState(next["/ws"], "s1");
        assert.ok(session);
        assert.equal(session.messages.length, 1);
        const first = session.messages[0];
        assert.ok(first?.kind === "assistant");
        assert.deepEqual(first.tools[0]?.details, {
            waiting: true,
            questions: [{ question: "q1" }],
            answers: { q1: "custom words" },
        });
        assert.deepEqual(session.askUserPending, {});
    });
});
