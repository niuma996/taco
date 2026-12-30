import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { describe, it } from "node:test";
import { asSessionId, asWorkspaceId } from "@taco-ai/protocol";
import { createRuntimeBotTurnExecutor } from "../../src/bots/botTurnExecutor.ts";
import type { AwaitCompactionSettledOptions } from "../../src/runtime/compaction/compactionController.ts";
import type { WorkspaceRuntime } from "../../src/runtime/workspace.ts";

function makeStubWorkspace(opts: {
    awaitCompactionSettled: (o?: AwaitCompactionSettledOptions) => Promise<boolean>;
    promptImpl?: () => Promise<void>;
}) {
    const events = new EventEmitter();
    const calls: string[] = [];
    let abortCalls = 0;
    let lastAwaitOpts: AwaitCompactionSettledOptions | undefined;

    const attached = Object.assign(events, {
        async awaitCompactionSettled(o?: AwaitCompactionSettledOptions) {
            calls.push("awaitCompactionSettled");
            lastAwaitOpts = o;
            return await opts.awaitCompactionSettled(o);
        },
        async prompt() {
            calls.push("prompt");
            if (opts.promptImpl) {
                await opts.promptImpl();
            } else {
                events.emit("event", {
                    type: "message_end",
                    message: {
                        role: "assistant",
                        content: [{ type: "text", text: "ok reply" }],
                    },
                });
            }
        },
        async abort() {
            abortCalls += 1;
            return { clearedSteer: [], clearedFollowUp: [] };
        },
    });

    const ws = {
        workspaceKey: asWorkspaceId("bot://alpha"),
        async openSession() {},
        async createSession() {},
        async attach() {
            return attached;
        },
    } as unknown as WorkspaceRuntime;

    return {
        ws,
        calls,
        getAbortCalls: () => abortCalls,
        getLastAwaitOpts: () => lastAwaitOpts,
    };
}

const GROUP_CONTEXT = {
    groupId: "g-1",
    groupName: "Team",
    botId: "alpha",
    attention: "mentioned" as const,
    relayDepth: 0,
    relayLimit: 6,
    crossGroupHops: 0,
    triggeredBy: { kind: "user" as const, name: "Owner" },
    waveChain: ["User"],
    memberTurnCount: 1,
    maxMemberTurnsPerWave: 2,
    finalRelayTurn: false,
    evaluateHandoff: () => ({ accepted: false, handoffs: [], rejected: [] }),
    sharedWorkspace: { path: "groups/g-1", canWrite: true },
    members: [{ id: "alpha", name: "Alpha", handle: "alpha" }],
};

const DM_PARAMS = {
    toBotId: "alpha",
    sessionId: asSessionId("dm-1"),
    promptText: "ping",
    senderLabel: "Owner",
    sentAt: 1,
    relayDepth: 0,
};

describe("createRuntimeBotTurnExecutor compaction settling", () => {
    it("waits for compaction settlement before prompting in runGroupTurn", async () => {
        const stub = makeStubWorkspace({
            awaitCompactionSettled: async () => true,
        });
        const executor = createRuntimeBotTurnExecutor(async () => stub.ws, {
            compactionWaitMs: 1234,
        });
        const ac = new AbortController();
        const result = await executor.runGroupTurn({
            botId: "alpha",
            sessionId: asSessionId("bg-g-1"),
            promptText: "hi",
            senderLabel: "Owner",
            sentAt: Date.now(),
            groupContext: GROUP_CONTEXT,
            signal: ac.signal,
        });

        assert.deepEqual(stub.calls, ["awaitCompactionSettled", "prompt"]);
        assert.equal(stub.getLastAwaitOpts()?.timeoutMs, 1234);
        assert.equal(stub.getLastAwaitOpts()?.cancelPendingAuto, true);
        assert.equal(stub.getLastAwaitOpts()?.signal, ac.signal);
        assert.deepEqual(result, { text: "ok reply", noReply: false });
    });

    it("returns silent noReply without prompting or aborting compaction when aborted during wait in runGroupTurn", async () => {
        const ac = new AbortController();
        const stub = makeStubWorkspace({
            awaitCompactionSettled: async () => {
                ac.abort();
                return false;
            },
        });
        const executor = createRuntimeBotTurnExecutor(async () => stub.ws);
        const result = await executor.runGroupTurn({
            botId: "alpha",
            sessionId: asSessionId("bg-g-1"),
            promptText: "hi",
            senderLabel: "Owner",
            sentAt: Date.now(),
            groupContext: GROUP_CONTEXT,
            signal: ac.signal,
        });

        assert.deepEqual(result, { text: "", noReply: true });
        assert.deepEqual(stub.calls, ["awaitCompactionSettled"]);
        assert.equal(stub.getAbortCalls(), 0);
    });

    it("throws a clear error without prompting when compaction wait times out in runGroupTurn", async () => {
        const stub = makeStubWorkspace({
            awaitCompactionSettled: async () => false,
        });
        const executor = createRuntimeBotTurnExecutor(async () => stub.ws);
        await assert.rejects(
            () =>
                executor.runGroupTurn({
                    botId: "alpha",
                    sessionId: asSessionId("bg-g-1"),
                    promptText: "hi",
                    senderLabel: "Owner",
                    sentAt: Date.now(),
                    groupContext: GROUP_CONTEXT,
                    signal: new AbortController().signal,
                }),
            /session compaction is still in progress; retry shortly/,
        );
        assert.deepEqual(stub.calls, ["awaitCompactionSettled"]);
    });

    it("waits for compaction settlement using the controller default timeout when omitted in runDirectMessageTurn", async () => {
        const stub = makeStubWorkspace({ awaitCompactionSettled: async () => true });
        const executor = createRuntimeBotTurnExecutor(async () => stub.ws);
        const result = await executor.runDirectMessageTurn({
            ...DM_PARAMS,
            signal: new AbortController().signal,
        });

        assert.deepEqual(stub.calls, ["awaitCompactionSettled", "prompt"]);
        assert.equal(stub.getLastAwaitOpts()?.timeoutMs, undefined);
        assert.equal(stub.getLastAwaitOpts()?.cancelPendingAuto, true);
        assert.deepEqual(result, { text: "ok reply" });
    });

    it("returns empty text without prompting or aborting compaction when aborted during wait in runDirectMessageTurn", async () => {
        const ac = new AbortController();
        const stub = makeStubWorkspace({
            awaitCompactionSettled: async () => {
                ac.abort();
                return false;
            },
        });
        const executor = createRuntimeBotTurnExecutor(async () => stub.ws);
        const result = await executor.runDirectMessageTurn({
            ...DM_PARAMS,
            signal: ac.signal,
        });

        assert.deepEqual(result, { text: "" });
        assert.deepEqual(stub.calls, ["awaitCompactionSettled"]);
        assert.equal(stub.getAbortCalls(), 0);
    });

    it("throws a clear error without prompting when compaction wait times out in runDirectMessageTurn", async () => {
        const stub = makeStubWorkspace({ awaitCompactionSettled: async () => false });
        const executor = createRuntimeBotTurnExecutor(async () => stub.ws);
        await assert.rejects(
            () =>
                executor.runDirectMessageTurn({
                    ...DM_PARAMS,
                    signal: new AbortController().signal,
                }),
            /session compaction is still in progress; retry shortly/,
        );
        assert.deepEqual(stub.calls, ["awaitCompactionSettled"]);
    });
});
