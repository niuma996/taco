import assert from "node:assert/strict";
import { test } from "node:test";
import { asSessionId, asWorkspaceId, type SessionHistory, type SessionId } from "@taco-ai/protocol";
import { harnessContext } from "../../src/lib/harnessContext.ts";
import { SubagentRunTimeStore } from "../../src/runtime/subagent/subagentRunTimes.ts";
import { registerBuiltinMethods } from "../../src/server/methods.ts";
import { callMethod } from "../_helpers/handlerCall.ts";
import { createTestWorkspace } from "../_helpers/testWorkspace.ts";

registerBuiltinMethods();

test("run time store persists start and settle per parent tool call", async (t) => {
    const { ws, cwd, cleanup } = createTestWorkspace();
    t.after(cleanup);
    const parent = asSessionId("parent");
    const session = await ws.repo.create({ id: parent, cwd }, harnessContext);
    await session.close(harnessContext);
    const store = new SubagentRunTimeStore(ws.sessionRegistry);
    await store.record(parent, "call-1", { startedAt: 1_000 });
    assert.deepEqual(await store.read(parent), {
        "call-1": { startedAt: 1_000 },
    });
    await store.record(parent, "call-1", { startedAt: 1_000, settledAt: 5_000 });
    assert.deepEqual(await store.read(parent), {
        "call-1": { startedAt: 1_000, settledAt: 5_000 },
    });
});

test("session.history projects durable timing into agent tool results", async () => {
    const parentId = asSessionId("parent");
    const workspace = {
        getHistory: async () => ({
            leafEntryId: "e2",
            entries: [
                {
                    id: "e1",
                    parentId: null,
                    type: "message",
                    timestamp: 1_000,
                    message: {
                        role: "assistant",
                        timestamp: 1_000,
                        content: [
                            {
                                type: "toolCall",
                                id: "call-1",
                                name: "agent",
                                arguments: {},
                            },
                        ],
                    },
                },
                {
                    id: "e2",
                    parentId: "e1",
                    type: "message",
                    timestamp: 5_000,
                    message: {
                        role: "toolResult",
                        timestamp: 5_000,
                        toolCallId: "call-1",
                        toolName: "agent",
                        content: [],
                        isError: false,
                        details: {
                            status: "launched",
                            subSessionId: "child",
                            agentType: "explorer",
                            startedAt: 1_000,
                        },
                    },
                },
            ],
        }),
        readSubagentRunTimes: async (_sid: SessionId) => ({
            "call-1": { startedAt: 1_000, settledAt: 5_000 },
        }),
    };
    const history = await callMethod<SessionHistory>("session.history", {
        params: { workspace: asWorkspaceId("/w"), sessionId: parentId },
        workspace,
    });
    const result = history.entries[1]?.payload as {
        details?: Record<string, unknown>;
    };
    assert.deepEqual(result.details, {
        status: "launched",
        subSessionId: "child",
        agentType: "explorer",
        startedAt: 1_000,
        settledAt: 5_000,
    });
});
