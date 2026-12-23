import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestContext } from "node:test";
import { describe, it, test } from "node:test";
import type { SessionHistory, SessionId } from "@taco-ai/protocol";
import { agentsWriteSchema, asSessionId, asWorkspaceId } from "@taco-ai/protocol";
import { Value } from "typebox/value";
import { MAX_AGENT_TIMEOUT_MINUTES, MAX_AGENT_TURNS } from "../../src/agents/loadAgents.ts";
import { harnessContext } from "../../src/lib/harnessContext.ts";
import { backgroundTimeoutMs } from "../../src/runtime/subagent/agentSpawner.ts";
import { SubagentPendingStore } from "../../src/runtime/subagent/subagentPending.ts";
import {
    isSubagentTimeoutReason,
    SUBAGENT_STOPPED_TEXT,
    subagentTimeoutText,
} from "../../src/runtime/subagent/subagentProgress.ts";
import {
    settledSubagentResultIds,
    subagentResultsDir,
} from "../../src/runtime/subagent/subagentResultsDir.ts";
import { SubagentRunTimeStore } from "../../src/runtime/subagent/subagentRunTimes.ts";
import { registerBuiltinMethods } from "../../src/server/methods.ts";
import { callMethod } from "../_helpers/handlerCall.ts";
import { createTestWorkspace } from "../_helpers/testWorkspace.ts";

describe("subagentResultsDir", () => {
    it("discovers both legacy and run-scoped background results", async () => {
        const root = await mkdtemp(join(tmpdir(), "subagent-results-"));
        const parent = asSessionId("parent-results");
        try {
            const dir = subagentResultsDir(parent, root);
            await mkdir(join(dir, "child-run-scoped"), { recursive: true });
            await writeFile(join(dir, "child-legacy.md"), "legacy");
            await writeFile(join(dir, "child-run-scoped", "run-1.md"), "run scoped");
            await mkdir(join(dir, "child-unsettled"), { recursive: true });
            assert.deepEqual((await settledSubagentResultIds(parent, root)).sort(), [
                "child-legacy",
                "child-run-scoped",
            ]);
        } finally {
            await rm(root, { recursive: true, force: true });
        }
    });
});

describe("subagentPendingStore", () => {
    async function fixture(t: TestContext) {
        const { ws, cwd, cleanup } = createTestWorkspace();
        t.after(cleanup);
        const parent = asSessionId("pending-parent");
        const session = await ws.repo.create({ id: parent, cwd }, harnessContext);
        await session.close(harnessContext);
        const store = new SubagentPendingStore(ws.sessionRegistry);
        const entry = {
            parentToolCallId: "call",
            subSessionId: asSessionId("child"),
            runId: "run-1",
            agentType: "explorer",
            outcome: "completed" as const,
            settledAt: 1,
        };
        return { store, parent, entry };
    }

    test("a stale delivery cannot delete a replacement run's pending result", async (t) => {
        const { store, parent, entry } = await fixture(t);
        await store.record(parent, entry);
        const replacement = { ...entry, runId: "run-2", settledAt: 2 };
        await store.record(parent, replacement);
        await store.remove(parent, entry);
        assert.deepEqual(await store.read(parent), [replacement]);
        await store.remove(parent, replacement);
        assert.deepEqual(await store.read(parent), []);
    });

    test("concurrent records retain both results and fallback cannot replace the real result", async (t) => {
        const { store, parent, entry } = await fixture(t);
        const second = { ...entry, parentToolCallId: "second" };
        await Promise.all([store.record(parent, entry), store.record(parent, second)]);
        await store.record(parent, { ...entry, outcome: "error" }, true);
        assert.deepEqual(await store.read(parent), [entry, second]);
    });
});

describe("subagentLimits", () => {
    describe("backgroundTimeoutMs", () => {
        it("gives a 100-turn profile a budget it can actually reach", () => {
            // 10 minutes cut a real review off at turn 29 of 100.
            const ms = backgroundTimeoutMs(100);
            assert.ok(ms >= 40 * 60_000, `expected at least 40 minutes, got ${ms}`);
        });

        it("scales with the turn budget", () => {
            assert.ok(backgroundTimeoutMs(200) > backgroundTimeoutMs(60));
            assert.ok(backgroundTimeoutMs(60) > backgroundTimeoutMs(30));
        });

        it("never drops below the floor, whatever the turn budget", () => {
            assert.equal(backgroundTimeoutMs(1), 10 * 60_000);
            assert.equal(backgroundTimeoutMs(5), 10 * 60_000);
        });

        it("reaches the largest turn budget the protocol allows", () => {
            // A profile may declare MAX_AGENT_TURNS turns; the wall clock derived
            // from it must not cut the run short before the turn cap does.
            const ms = backgroundTimeoutMs(MAX_AGENT_TURNS);
            assert.equal(ms, MAX_AGENT_TURNS * 30_000);
            assert.ok(
                ms <= MAX_AGENT_TIMEOUT_MINUTES * 60_000,
                "an explicit budget may still exceed it",
            );
        });

        it("assumes a turn budget for a profile that sets none", () => {
            assert.equal(backgroundTimeoutMs(undefined), backgroundTimeoutMs(100));
            assert.equal(backgroundTimeoutMs(0), backgroundTimeoutMs(100));
        });
    });

    describe("limit ceilings", () => {
        it("the protocol schema caps the turn budget at the shared ceiling", () => {
            const base = {
                workspace: "/w",
                agentType: "reviewer",
                description: "Review code",
                systemPrompt: "Be precise",
            };
            assert.deepEqual(
                Value.Errors(agentsWriteSchema, { ...base, maxTurns: MAX_AGENT_TURNS }),
                [],
                "the shared ceiling must be writable",
            );
            assert.ok(
                Value.Errors(agentsWriteSchema, { ...base, maxTurns: MAX_AGENT_TURNS + 1 }).length >
                    0,
                "and one more must not be",
            );
        });

        it("the protocol schema caps the timeout at the shared ceiling", () => {
            const base = {
                workspace: "/w",
                agentType: "reviewer",
                description: "Review code",
                maxTurns: 10,
                systemPrompt: "Be precise",
            };
            assert.deepEqual(
                Value.Errors(agentsWriteSchema, {
                    ...base,
                    timeoutMinutes: MAX_AGENT_TIMEOUT_MINUTES,
                }),
                [],
            );
            assert.ok(
                Value.Errors(agentsWriteSchema, {
                    ...base,
                    timeoutMinutes: MAX_AGENT_TIMEOUT_MINUTES + 1,
                }).length > 0,
            );
        });
    });

    describe("subagent stop wording", () => {
        it("a user stop says the user stopped it", () => {
            assert.match(SUBAGENT_STOPPED_TEXT, /user aborted the parent session/);
            assert.equal(
                SUBAGENT_STOPPED_TEXT.includes("timeout"),
                false,
                "a timeout has its own wording; blending them reads as a user action",
            );
        });

        it("a timeout says how long it had and how far it got", () => {
            const text = subagentTimeoutText({ timeoutMinutes: 50, turnsUsed: 29 });
            assert.match(text, /50-minute/);
            assert.match(text, /29 turn/);
            assert.match(text, /time limit, not a failure/);
            assert.match(text, /chatToAgent|continuing that session/);
        });

        it("recognizes its own abort reason and nothing else", () => {
            assert.equal(
                isSubagentTimeoutReason({ kind: "subagent-timeout", timeoutMinutes: 10 }),
                true,
            );
            assert.equal(isSubagentTimeoutReason({ kind: "something-else" }), false);
            assert.equal(isSubagentTimeoutReason(undefined), false);
            assert.equal(isSubagentTimeoutReason("subagent-timeout"), false);
        });
    });
});

describe("subagentRunTimes", () => {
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
});
