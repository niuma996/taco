import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it } from "node:test";
import { createModels } from "@earendil-works/pi-ai/compat";
import { fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai/providers/faux";
import { asWorkspaceId } from "@taco-ai/protocol";
import { harnessContext } from "../../src/lib/harnessContext.ts";
import { AttachedSession } from "../../src/runtime/harness/attachedSession.ts";
import { NodeExecutionEnv } from "../../src/runtime/pi/node.ts";
import { JsonlSessionRepo } from "../../src/runtime/pi/values.ts";
import { findBranchEntries } from "../../src/runtime/session/sessionBranch.ts";
import { resolveWaitingInteraction } from "../../src/runtime/session/waitingInteraction.ts";
import { submitSessionAnswers } from "../../src/server/handlers/sessionTurn.ts";
import { ImAskUserBridge } from "../../src/server/imAskUserBridge.ts";
import { rehydrateAskUserDetails } from "../../src/tags/askUserRehydrate.ts";
import { createAskUserTool } from "../../src/tools/askUser.ts";
import { workRuntimeAdapter } from "../../src/work/workRuntimeAdapter.ts";
import { WorkService } from "../../src/work/workService.ts";

async function waitFor(check: () => Promise<boolean>): Promise<void> {
    for (let i = 0; i < 200; i++) {
        if (await check()) return;
        await new Promise((resolve) => setTimeout(resolve, 15));
    }
    throw new Error("timed out waiting for condition");
}

it("IM askUser round-trip: parks Work, delivers question text, resumes on IM reply, delivers result and rehydrates card", async () => {
    const root = await mkdtemp(join(tmpdir(), "taco-im-askuser-e2e-"));
    const env = new NodeExecutionEnv({ cwd: root });
    const repo = new JsonlSessionRepo({
        fileSystem: env,
        sessionsRoot: join(root, "sessions"),
    });
    const provider = fauxProvider({ provider: "im-askuser", tokensPerSecond: 0 });
    const options = [
        { label: "A", description: "First" },
        { label: "B", description: "Second" },
    ];
    provider.setResponses([
        fauxAssistantMessage([
            { type: "text", text: "Here is context before the question." },
            {
                type: "toolCall",
                id: "question-1",
                name: "askUser",
                arguments: {
                    questions: [
                        {
                            question: "Choose?",
                            header: "Choice",
                            multiSelect: false,
                            options,
                        },
                    ],
                },
            },
        ]),
        fauxAssistantMessage("Continued with the answer"),
    ]);
    const models = createModels();
    models.setProvider(provider.provider);

    const session = await repo.create({ cwd: root }, harnessContext);
    const sessionId = session.metadata.id;
    const attached = await AttachedSession.create({
        session,
        sessionKind: "main",
        models,
        model: provider.getModel(),
        env,
        systemPrompt: "test",
        tools: [createAskUserTool()],
        resources: {},
        streamOptions: {},
        taskStore: {
            lists: new Map(),
            getTaskState: () => ({ planMode: false }),
            setTaskState: () => {},
        } as never,
        planState: { active: false, currentSlug: null },
        tasksDir: root,
        attachmentsDir: root,
        sessionCwd: asWorkspaceId(root),
        getToolContext: () => ({ env, workspace: asWorkspaceId(root) }) as never,
        compaction: { enabled: false } as never,
    });

    const sent: string[] = [];
    const workService = new WorkService({
        root: join(root, "work"),
        instanceId: "test-instance",
        operations: workRuntimeAdapter(
            async () =>
                ({
                    repo,
                    sessionRegistry: { openSession: async () => session.metadata },
                    getAttached: () => attached,
                }) as never,
        ),
        channels: {
            sendText: async (_channel, _route, text) => {
                sent.push(text);
                return { kind: "confirmed" as const };
            },
            maxMessageLength: () => 4000,
        },
        resolveRoute: () => undefined,
    });

    try {
        const first = await attached.prompt("Ask me something");
        const waiting = resolveWaitingInteraction(first, sessionId);
        assert.ok(waiting, "first turn must terminate with a waiting askUser result");

        const deliveryTarget = {
            channelId: "wechat",
            peerId: "peer-1",
            chatId: "peer-1",
            bindingId: "bind-1",
        };
        const work = await workService.controller.startInbound({
            sourceEventId: "inbound:first",
            title: "IM inbound",
            workspace: "im://wechat/peer-1/peer-1",
            sessionId,
            sourceMemberIds: ["receipt-1"],
            deliverTo: deliveryTarget,
            maxMessageLength: 4000,
            queueId: "q-im-1",
            operation: {
                workspace: "im://wechat/peer-1/peer-1",
                sessionId,
                lane: "main",
                operationId: "op-im-1",
            },
        });
        await workService.controller.waitForInput(work.workId, waiting);
        await waitFor(
            async () =>
                (await workService.store.get(work.workId))?.delivery?.status === "confirmed",
        );
        assert.match(sent.join("\n"), /Here is context before the question\./);
        assert.match(sent.join("\n"), /\[Choice\] Choose\?/);
        assert.match(sent.join("\n"), /B: Second/);

        const emitted: unknown[] = [];
        const fakeWorkspace = {
            workspaceKey: "im://wechat/peer-1/peer-1",
            getAttached: () => attached,
            assertExecutionAvailable: async () => undefined,
            invalidateListCache: () => undefined,
            emit: (_event: string, payload: unknown) => {
                emitted.push(payload);
                return true;
            },
        };
        const fakeServer = {
            awaitCompactionEnd: async () => true,
            work: workService,
        };
        const fallbacks: string[] = [];
        const bridge = new ImAskUserBridge({
            ensureWorkspace: async () => fakeWorkspace as never,
            enqueueInbound: async (req) => {
                fallbacks.push(req.batchId);
                return { queueId: "fallback" };
            },
            isInteractionInvalidated: (target, toolCallId) =>
                workService.store.isInteractionInvalidated(target, toolCallId),
            submitAnswers: (input) =>
                submitSessionAnswers({ server: fakeServer as never, ...input }),
        });

        await bridge.enqueueInbound({
            batchId: "im-answer-batch-1",
            memberReceiptIds: ["receipt-2"],
            title: "IM answer",
            workspace: "im://wechat/peer-1/peer-1",
            sessionId,
            text: "2",
            deliveryTarget,
        });

        await waitFor(async () => {
            const w = await workService.store.get(work.workId);
            return w?.status === "completed" && w.delivery?.status === "confirmed";
        });
        assert.deepEqual(
            fallbacks,
            [],
            "answer must resume the waiting Work, not enqueue fallback",
        );
        assert.match(sent[sent.length - 1] ?? "", /Continued with the answer/);
        assert.equal(sent.length, 2, "one question message plus one final answer message");
        assert.deepEqual(
            emitted.filter(
                (entry) =>
                    (entry as { event?: { type?: string } }).event?.type === "ask_user_answer",
            ),
            [
                {
                    sessionId,
                    event: {
                        type: "ask_user_answer",
                        toolCallId: "question-1",
                        answers: { "Choose?": "B" },
                    },
                },
            ],
        );

        const entries = await findBranchEntries(session);
        const rehydrated = rehydrateAskUserDetails(entries.map((e) => ({ ...e })));
        const toolEntry = rehydrated.find(
            (e) => e.type === "message" && e.message?.role === "toolResult",
        ) as { message?: { details?: { answers?: unknown; waiting?: boolean } } } | undefined;
        assert.deepEqual(toolEntry?.message?.details?.answers, { "Choose?": "B" });
        assert.equal(toolEntry?.message?.details?.waiting, false);
    } finally {
        workService.stop();
        await attached.dispose();
        await session.close(harnessContext);
        await rm(root, { recursive: true, force: true });
    }
});
