import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { ErrorCodes, type SessionTarget } from "@taco-ai/protocol";
import type { WorkspaceRuntime } from "../../src/runtime/workspace.ts";
import { ImAskUserBridge, type ImAskUserBridgeDeps } from "../../src/server/imAskUserBridge.ts";
import { RpcHandlerError } from "../../src/server/methodRegistry.ts";
import type { QueueInboundWork } from "../../src/work/workService.ts";

const QUESTIONS = [
    {
        question: "Pick one",
        header: "choice",
        multiSelect: false,
        options: [
            { label: "A", description: "first" },
            { label: "B", description: "second" },
        ],
    },
];

function branchEntries(text: string, toolCallId = "tc-1") {
    return [
        {
            type: "message",
            message: {
                role: "toolResult",
                toolName: "askUser",
                toolCallId,
                content: [],
                timestamp: 1,
                details: { waiting: true, questions: QUESTIONS },
            },
        },
        ...(text
            ? [
                  {
                      type: "message",
                      message: {
                          role: "user",
                          content: [{ type: "text", text }],
                          timestamp: 2,
                      },
                  },
              ]
            : []),
    ];
}

function rig(entries: unknown[]) {
    const fakeSession = {
        branch: async () => ({ findEntries: async () => entries }),
    };
    const attached = { session: fakeSession };
    const runtime = {
        getAttached: () => attached,
        assertExecutionAvailable: async () => undefined,
    } as unknown as WorkspaceRuntime;

    const enqueued: QueueInboundWork[] = [];
    const submissions: Array<{
        toolCallId: string;
        answers: Record<string, string | string[]>;
        freeText?: boolean;
    }> = [];
    const invalidated = new Set<string>();
    let submitImpl: (input: Parameters<ImAskUserBridgeDeps["submitAnswers"]>[0]) => Promise<void> =
        async (input) => {
            input.onAccepted?.();
        };

    const deps: ImAskUserBridgeDeps = {
        ensureWorkspace: async () => runtime,
        enqueueInbound: async (req) => {
            enqueued.push(req);
            return { queueId: `q-${enqueued.length}` };
        },
        isInteractionInvalidated: async (_target: SessionTarget, toolCallId: string) =>
            invalidated.has(toolCallId),
        submitAnswers: (input) => {
            submissions.push({
                toolCallId: input.toolCallId,
                answers: input.answers,
                ...(input.freeText !== undefined ? { freeText: input.freeText } : {}),
            });
            return submitImpl(input);
        },
    };
    const bridge = new ImAskUserBridge(deps);

    const req = (overrides: Partial<QueueInboundWork> = {}): QueueInboundWork => ({
        batchId: `batch-${Math.random().toString(36).slice(2)}`,
        memberReceiptIds: ["r1"],
        title: "inbound",
        workspace: "im://wechat/u1/u1",
        sessionId: "s1",
        text: "2",
        deliveryTarget: {
            channelId: "wechat",
            peerId: "u1",
            chatId: "u1",
            bindingId: "bind-1",
        },
        ...overrides,
    });

    return {
        bridge,
        enqueued,
        submissions,
        invalidated,
        req,
        setSubmitImpl: (fn: typeof submitImpl) => {
            submitImpl = fn;
        },
    };
}

describe("ImAskUserBridge", () => {
    it("resumes a pending askUser and acks after acceptance without waiting for the model", async () => {
        const r = rig(branchEntries(""));
        let accept!: () => void;
        const accepted = new Promise<void>((resolve) => {
            accept = resolve;
        });
        let finishTurn!: () => void;
        const turnDone = new Promise<void>((resolve) => {
            finishTurn = resolve;
        });
        r.setSubmitImpl(async (input) => {
            await accepted;
            input.onAccepted?.();
            await turnDone;
        });

        let settled = false;
        const pendingResult = r.bridge.enqueueInbound(r.req({ text: "2" })).then((result) => {
            settled = true;
            return result;
        });
        await new Promise((resolve) => setTimeout(resolve, 0));
        assert.equal(settled, false, "inbox must not be acknowledged before operation acceptance");
        accept();
        const result = await pendingResult;
        assert.equal(result.sessionId, "s1");
        assert.equal(r.enqueued.length, 0, "must not enqueue a superseding fresh prompt");
        assert.equal(r.submissions.length, 1);
        assert.deepEqual(r.submissions[0], {
            toolCallId: "tc-1",
            answers: { "Pick one": "B" },
            freeText: false,
        });
        finishTurn();
        await turnDone;
    });

    it("prefers unwrapped rawText over wrapped bot prompt text", async () => {
        const r = rig(branchEntries(""));
        await r.bridge.enqueueInbound(
            r.req({ text: "<im_bridge_inbound>wrapped</im_bridge_inbound>", rawText: "B" }),
        );
        assert.deepEqual(r.submissions[0]?.answers, { "Pick one": "B" });
        assert.equal(r.submissions[0]?.freeText, false);
    });

    it("falls back to normal enqueue when no question is pending, invalidated, or has media", async () => {
        const laterUser = branchEntries("newer user message");
        const r1 = rig(laterUser);
        await r1.bridge.enqueueInbound(r1.req());
        assert.equal(r1.enqueued.length, 1);
        assert.equal(r1.submissions.length, 0);

        const r2 = rig(branchEntries(""));
        r2.invalidated.add("tc-1");
        await r2.bridge.enqueueInbound(r2.req());
        assert.equal(r2.enqueued.length, 1);
        assert.equal(r2.submissions.length, 0);

        const r3 = rig(branchEntries(""));
        await r3.bridge.enqueueInbound(
            r3.req({
                media: [{ id: "m1" } as never],
            }),
        );
        assert.equal(r3.enqueued.length, 1);
    });

    it("falls back to normal enqueue on any pre-accept conflict instead of dropping text", async () => {
        const r = rig(branchEntries(""));
        r.setSubmitImpl(async () => {
            throw new RpcHandlerError(ErrorCodes.InvalidState, "no waiting askUser");
        });
        const input = r.req({ text: "keep me" });
        await r.bridge.enqueueInbound(input);
        assert.equal(r.enqueued.length, 1);
        assert.equal(r.enqueued[0]?.text, "keep me");
    });

    it("re-enqueues as a fresh inbound turn when admission hits lane busy", async () => {
        const r = rig(branchEntries(""));
        r.setSubmitImpl(async () => {
            throw new RpcHandlerError(
                ErrorCodes.SessionBusy,
                "a turn is already active for this session",
            );
        });
        await r.bridge.enqueueInbound(r.req({ text: "my answer" }));
        assert.equal(r.enqueued.length, 1);
        assert.equal(r.enqueued[0]?.text, "my answer");
    });

    it("queues a different batch with identical text instead of coalescing a new user message", async () => {
        const r = rig(branchEntries(""));
        let finishTurn!: () => void;
        const turnDone = new Promise<void>((resolve) => {
            finishTurn = resolve;
        });
        r.setSubmitImpl(async (input) => {
            input.onAccepted?.();
            await turnDone;
        });
        await r.bridge.enqueueInbound(r.req({ batchId: "batch-first", text: "2" }));
        await r.bridge.enqueueInbound(r.req({ batchId: "batch-second", text: "2" }));

        assert.equal(r.submissions.length, 1);
        assert.deepEqual(
            r.enqueued.map((entry) => entry.batchId),
            ["batch-second"],
        );
        finishTurn();
        await turnDone;
    });

    it("acknowledges a same-batch retry without executing or enqueueing it again", async () => {
        const r = rig(branchEntries(""));
        let finishTurn!: () => void;
        const turnDone = new Promise<void>((resolve) => {
            finishTurn = resolve;
        });
        r.setSubmitImpl(async (input) => {
            input.onAccepted?.();
            await turnDone;
        });
        await r.bridge.enqueueInbound(r.req({ batchId: "batch-retry", text: "2" }));
        const retry = await r.bridge.enqueueInbound(r.req({ batchId: "batch-retry", text: "2" }));

        assert.equal(retry.queueId, "im-answer:batch-retry");
        assert.equal(r.submissions.length, 1);
        assert.equal(r.enqueued.length, 0);
        finishTurn();
        await turnDone;
    });
});
