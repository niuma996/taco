/**
 * session.fork end-to-end tests: branch cut rules (assistant toolResult +
 * compaction tail, user before, first-message empty fork, aborted/pending
 * rejection), open-session snapshot safety, SessionFacts/memory cursor/title
 * provenance, subagent isolation on delete/displayContext/list, aux-dir
 * retention & orphan GC, thinkingLevel restore, attachment.stage name
 * preservation, agentChat receipt inheritance, and sessionSearch dedupe.
 */

import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, before, beforeEach, describe, it } from "node:test";
import { createModels } from "@earendil-works/pi-ai/compat";
import {
    fauxAssistantMessage,
    fauxProvider,
    fauxText,
    fauxToolCall,
} from "@earendil-works/pi-ai/providers/faux";
import { asSessionId, asWorkspaceId, ErrorCodes, type SessionHistory } from "@taco-ai/protocol";
import { sessionAttachmentsDir } from "../../src/attachments/attachmentStore.ts";
import { harnessContext } from "../../src/lib/harnessContext.ts";
import { NodeExecutionEnv } from "../../src/runtime/pi/node.ts";
import { JsonlSessionRepo, uuidv7 } from "../../src/runtime/pi/values.ts";
import {
    buildMemoryExtractionMessagesFromEntries,
    findBranchEntries,
    findBranchTipId,
} from "../../src/runtime/session/sessionBranch.ts";
import {
    MEMORY_EXTRACTION_CURSOR,
    readSessionFacts,
    writeSessionFacts,
} from "../../src/runtime/session/sessionFacts.ts";
import { UserQuestionCache } from "../../src/runtime/session/sessionQuestions.ts";
import { SessionRegistry } from "../../src/runtime/session/sessionRegistry.ts";
import { settledSubagentResultIds } from "../../src/runtime/subagent/subagentResultsDir.ts";
import { rehydrateAgentChatReceipts } from "../../src/server/agentChatHistory.ts";
import { registerBuiltinMethods } from "../../src/server/methods.ts";
import { createSessionSearchTool } from "../../src/tools/sessionSearch.ts";
import { callMethod } from "../_helpers/handlerCall.ts";
import { invokeTool } from "../_helpers/invokeTool.ts";

let root: string;
let cwd: string;
let sessionsRoot: string;
let repo: JsonlSessionRepo;
let env: NodeExecutionEnv;
let models: ReturnType<typeof createModels>;
let registry: SessionRegistry;

async function exists(path: string): Promise<boolean> {
    try {
        await stat(path);
        return true;
    } catch {
        return false;
    }
}

before(() => {
    registerBuiltinMethods();
});

beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "taco-session-fork-"));
    cwd = join(root, "workspace");
    sessionsRoot = join(root, "sessions");
    await mkdir(cwd, { recursive: true });
    await mkdir(sessionsRoot, { recursive: true });
    env = new NodeExecutionEnv({ cwd });
    repo = new JsonlSessionRepo({ fileSystem: env, sessionsRoot });
    models = createModels();
    const faux = fauxProvider({ provider: "faux", models: [{ id: "faux-1" }] });
    faux.setResponses([
        fauxAssistantMessage([fauxText("first reply")]),
        fauxAssistantMessage([fauxText("second reply")]),
    ] as never);
    models.setProvider(faux.provider);
    registry = new SessionRegistry({
        cwd: asWorkspaceId(cwd),
        repo,
        sessionsRoot,
        env,
        models,
        defaultModel: faux.getModel(),
        getSystemPrompt: () => "test prompt",
        tools: [
            {
                name: "echo",
                label: "echo",
                description: "echoes text",
                parameters: { type: "object", properties: { text: { type: "string" } } },
                async execute(_id: string, input: { text?: string }) {
                    return { content: [{ type: "text", text: input.text ?? "" }], details: {} };
                },
            } as never,
        ],
        resources: {},
        streamOptions: {},
        spawnSubagent: async () => ({
            subSessionId: asSessionId("stub-sub"),
            resultText: "",
            isError: true,
        }),
        spawnSkillSubagent: async () => ({
            subSessionId: "stub-sub",
            resultText: "",
            isError: true,
        }),
        availableAgentTypes: [],
        skills: [],
        getToolContext: () => ({ env, workspace: asWorkspaceId(cwd) }),
    });
});

afterEach(async () => {
    await registry.dispose();
    await rm(root, { recursive: true, force: true });
});

async function seedTwoTurnSession(): Promise<{
    sessionId: ReturnType<typeof asSessionId>;
    user1Id: string;
    asst1Id: string;
    user2Id: string;
    asst2Id: string;
}> {
    const sessionId = asSessionId(uuidv7());
    await registry.createSession(sessionId, undefined);
    const attached = await registry.attach(sessionId, { thinkingLevel: "high" });
    await attached.prompt("first question");
    await attached.prompt("second question");
    const entries = await findBranchEntries(attached.session);
    const users = entries.filter((e) => e.type === "message" && e.message.role === "user");
    const assts = entries.filter((e) => e.type === "message" && e.message.role === "assistant");
    await registry.renameSession(sessionId, "Origin Chat");
    return {
        sessionId,
        user1Id: users[0].id,
        asst1Id: assts[0].id,
        user2Id: users[1].id,
        asst2Id: assts[1].id,
    };
}

describe("sessionFork", () => {
    it("forks an attached open session at an assistant turn and writes facts, titleSource, and memory cursor", async () => {
        const { sessionId, asst1Id } = await seedTwoTurnSession();

        const outcome = await registry.forkSession(sessionId, {
            entryId: asst1Id,
            position: "at",
            uiLocale: "en",
        });
        const forkedId = asSessionId(outcome.metadata.id);
        assert.equal(outcome.name, "Origin Chat (Fork)");
        assert.equal(outcome.forkedFromSessionId, sessionId);
        assert.equal(outcome.forkedFromEntryId, asst1Id);

        const facts = await registry.getSessionFacts(forkedId);
        assert.equal(facts.kind, "main");
        assert.equal(facts.forkedFromSessionId, sessionId);
        assert.equal(facts.forkedFromEntryId, asst1Id);
        assert.equal(typeof facts.forkedAt, "number");

        // Handle returned by repo.fork must be closed so withSession succeeds immediately.
        const { entries, tipId, cursor } = await registry.withSession(forkedId, async (s) => ({
            entries: await findBranchEntries(s),
            tipId: await findBranchTipId(s),
            cursor: (await s.getValue(MEMORY_EXTRACTION_CURSOR, harnessContext))?.value,
        }));
        assert.equal(entries.length, 2);
        assert.equal(tipId, asst1Id);
        assert.equal(cursor, tipId);

        // placeholder titleSource allows LLM summary title to overwrite later.
        assert.equal(await registry.getTitleSource(forkedId), "placeholder");
        assert.equal(await registry.setSummaryTitle(forkedId, "Refined Fork Title"), true);
        assert.equal(await registry.getSessionName(forkedId), "Refined Fork Title");

        // Forked main session must resolve display context to itself, not source.
        const display = await registry.resolveDisplayContext(forkedId);
        assert.equal(display.displaySessionId, forkedId);
        assert.equal(display.displayToolCallId, undefined);

        // AttachedSession restores persisted lane thinkingLevel ("high") instead of "off".
        const attachedFork = await registry.attach(forkedId);
        assert.equal(attachedFork.getThinkingLevel(), "high");
    });

    it("forks before the first user message into an empty branch without setting memory cursor", async () => {
        const { sessionId, user1Id } = await seedTwoTurnSession();
        const outcome = await registry.forkSession(sessionId, {
            entryId: user1Id,
            position: "before",
            uiLocale: "zh",
        });
        const forkedId = asSessionId(outcome.metadata.id);
        assert.equal(outcome.name, "Origin Chat (分支)");
        assert.equal(outcome.messageCount, 0);

        const { entries, tipId, cursor } = await registry.withSession(forkedId, async (s) => ({
            entries: await findBranchEntries(s),
            tipId: await findBranchTipId(s),
            cursor: (await s.getValue(MEMORY_EXTRACTION_CURSOR, harnessContext))?.value,
        }));
        assert.equal(entries.length, 0);
        assert.equal(tipId, null);
        assert.equal(cursor, undefined);
    });

    it("advances assistant fork past contiguous toolResult and adjacent compaction entries", async () => {
        const faux = fauxProvider({ provider: "faux-tools", models: [{ id: "faux-t" }] });
        faux.setResponses([
            fauxAssistantMessage([fauxToolCall("echo", { text: "ping" }, { id: "tc-1" })]),
            fauxAssistantMessage([fauxText("after tool")]),
        ] as never);
        models.setProvider(faux.provider);
        const toolRegistry = new SessionRegistry({
            cwd: asWorkspaceId(cwd),
            repo,
            sessionsRoot,
            env,
            models,
            defaultModel: faux.getModel(),
            getSystemPrompt: () => "test",
            tools: [
                {
                    name: "echo",
                    label: "echo",
                    description: "echoes",
                    parameters: { type: "object", properties: { text: { type: "string" } } },
                    async execute(_id: string, input: { text?: string }) {
                        return { content: [{ type: "text", text: input.text ?? "" }], details: {} };
                    },
                } as never,
            ],
            resources: {},
            streamOptions: {},
            spawnSubagent: async () => ({
                subSessionId: asSessionId("stub"),
                resultText: "",
                isError: true,
            }),
            spawnSkillSubagent: async () => ({
                subSessionId: "stub",
                resultText: "",
                isError: true,
            }),
            availableAgentTypes: [],
            skills: [],
            getToolContext: () => ({ env, workspace: asWorkspaceId(cwd) }),
        });

        try {
            const sessionId = asSessionId(uuidv7());
            await toolRegistry.createSession(sessionId, undefined);
            const attached = await toolRegistry.attach(sessionId);
            await attached.prompt("run echo");

            // Append a compaction entry right after the final assistant message.
            const entries = await findBranchEntries(attached.session);
            const firstAsst = entries.find(
                (e) => e.type === "message" && e.message.role === "assistant",
            );
            const lastAsst = [...entries]
                .reverse()
                .find((e) => e.type === "message" && e.message.role === "assistant");
            assert.ok(firstAsst && lastAsst);

            // Forking at the first assistant message with a toolCall must advance past toolResult,
            // while MEMORY_EXTRACTION_CURSOR must point at the last extractable dialogue message
            // (not the toolResult or compaction entry, nor a text-empty pure-toolCall assistant).
            const toolFork = await toolRegistry.forkSession(sessionId, {
                entryId: firstAsst.id,
                position: "at",
            });
            const { toolForkEntries, toolCursor } = await toolRegistry.withSession(
                asSessionId(toolFork.metadata.id),
                async (s) => ({
                    toolForkEntries: await findBranchEntries(s),
                    toolCursor: (await s.getValue(MEMORY_EXTRACTION_CURSOR, harnessContext))?.value,
                }),
            );
            assert.equal(toolForkEntries.at(-1)?.type, "message");
            if (toolForkEntries.at(-1)?.type === "message") {
                assert.equal(
                    (toolForkEntries.at(-1) as { message: { role: string } }).message.role,
                    "toolResult",
                );
            }
            const toolMemMsgs = buildMemoryExtractionMessagesFromEntries(toolForkEntries);
            const expectedToolCursor = (toolMemMsgs.at(-1) as { memoryEntryId?: string })
                ?.memoryEntryId;
            assert.equal(toolCursor, expectedToolCursor);
            assert.notEqual(toolCursor, toolForkEntries.at(-1)?.id);
            assert.ok(
                toolMemMsgs.findIndex(
                    (m) => (m as { memoryEntryId?: string }).memoryEntryId === toolCursor,
                ) >= 0,
            );

            // Simulate a compaction committed right after lastAsst on the main branch.
            const compactionId = uuidv7();
            await attached.session.mutate(async (mutator) => {
                await mutator.commit(
                    [
                        {
                            kind: "entry",
                            entry: {
                                id: compactionId,
                                parentId: lastAsst.id,
                                type: "compaction",
                                summary: "compact summary",
                                retainedTail: [],
                                tokensBefore: 1000,
                                fromHook: false,
                            },
                        } as never,
                        {
                            kind: "value",
                            op: "set",
                            namespace: "pi.branch.tip",
                            key: "main",
                            value: compactionId,
                        },
                    ],
                    harnessContext,
                );
            }, harnessContext);

            const compactFork = await toolRegistry.forkSession(sessionId, {
                entryId: lastAsst.id,
                position: "at",
            });
            const { compactForkTip, compactCursor } = await toolRegistry.withSession(
                asSessionId(compactFork.metadata.id),
                async (s) => ({
                    compactForkTip: await findBranchTipId(s),
                    compactCursor: (await s.getValue(MEMORY_EXTRACTION_CURSOR, harnessContext))
                        ?.value,
                }),
            );
            assert.equal(compactForkTip, compactionId);
            assert.equal(compactCursor, lastAsst.id);
            assert.notEqual(compactCursor, compactionId);
        } finally {
            await toolRegistry.dispose();
        }
    });

    it("rejects forking at aborted assistant messages and pending tool calls", async () => {
        const sessionId = asSessionId(uuidv7());
        await registry.createSession(sessionId, undefined);
        const attached = await registry.attach(sessionId);
        await attached.prompt("hello");
        const baseEntries = await findBranchEntries(attached.session);
        const tipId = baseEntries.at(-1)?.id ?? null;

        const abortedId = uuidv7();
        await attached.session.mutate(async (mutator) => {
            await mutator.commit(
                [
                    {
                        kind: "entry",
                        entry: {
                            id: abortedId,
                            parentId: tipId,
                            type: "message",
                            message: {
                                role: "assistant",
                                content: [{ type: "text", text: "halfway" }],
                                stopReason: "aborted",
                                timestamp: Date.now(),
                            },
                        },
                    } as never,
                    {
                        kind: "value",
                        op: "set",
                        namespace: "pi.branch.tip",
                        key: "main",
                        value: abortedId,
                    },
                ],
                harnessContext,
            );
        }, harnessContext);

        await assert.rejects(
            () => registry.forkSession(sessionId, { entryId: abortedId, position: "at" }),
            (err: { rpcCode?: string }) => err.rpcCode === ErrorCodes.InvalidState,
        );

        const waitingUserId = uuidv7();
        const waitingAsstId = uuidv7();
        const waitingResultId = uuidv7();
        await attached.session.mutate(async (mutator) => {
            await mutator.commit(
                [
                    {
                        kind: "entry",
                        entry: {
                            id: waitingUserId,
                            parentId: abortedId,
                            type: "message",
                            message: { role: "user", content: "ask", timestamp: Date.now() },
                        },
                    } as never,
                    {
                        kind: "entry",
                        entry: {
                            id: waitingAsstId,
                            parentId: waitingUserId,
                            type: "message",
                            message: {
                                role: "assistant",
                                content: [
                                    { type: "toolCall", id: "q1", name: "askUser", args: {} },
                                ],
                                stopReason: "toolUse",
                                timestamp: Date.now(),
                            },
                        },
                    } as never,
                    {
                        kind: "entry",
                        entry: {
                            id: waitingResultId,
                            parentId: waitingAsstId,
                            type: "message",
                            message: {
                                role: "toolResult",
                                toolCallId: "q1",
                                toolName: "askUser",
                                content: [{ type: "text", text: "waiting" }],
                                details: { waiting: true },
                                isError: false,
                                timestamp: Date.now(),
                            },
                        },
                    } as never,
                    {
                        kind: "value",
                        op: "set",
                        namespace: "pi.branch.tip",
                        key: "main",
                        value: waitingResultId,
                    },
                ],
                harnessContext,
            );
        }, harnessContext);

        await assert.rejects(
            () => registry.forkSession(sessionId, { entryId: waitingAsstId, position: "at" }),
            (err: { rpcCode?: string }) => err.rpcCode === ErrorCodes.InvalidState,
        );

        // Once an <ask_user_context> answer is recorded, forking at the askUser
        // assistant message succeeds and includes the hidden answer entry.
        const answerId = uuidv7();
        await attached.session.mutate(async (mutator) => {
            await mutator.commit(
                [
                    {
                        kind: "entry",
                        entry: {
                            id: answerId,
                            parentId: waitingResultId,
                            type: "message",
                            message: {
                                role: "user",
                                content:
                                    '<ask_user_context>\nquestions (JSON): [{"id":"q","question":"Proceed?"}]\nanswers (JSON): {"q":"Yes"}\n</ask_user_context>',
                                timestamp: Date.now(),
                            },
                        },
                    } as never,
                    {
                        kind: "value",
                        op: "set",
                        namespace: "pi.branch.tip",
                        key: "main",
                        value: answerId,
                    },
                ],
                harnessContext,
            );
        }, harnessContext);

        const answeredFork = await registry.forkSession(sessionId, {
            entryId: waitingAsstId,
            position: "at",
        });
        const answeredTip = await registry.withSession(asSessionId(answeredFork.metadata.id), (s) =>
            findBranchTipId(s),
        );
        assert.equal(answeredTip, answerId);
    });

    it("marks explicit fork titles as user-owned and maps session.fork RPC results", async () => {
        const { sessionId, asst1Id } = await seedTwoTurnSession();
        const wsStub = {
            scope: { kind: "local" as const },
            forkSession: (
                id: ReturnType<typeof asSessionId>,
                opts: Parameters<SessionRegistry["forkSession"]>[1],
            ) => registry.forkSession(id, opts),
        };
        const res = (await callMethod("session.fork", {
            params: {
                workspace: asWorkspaceId(cwd),
                sessionId,
                entryId: asst1Id,
                position: "at",
                title: "Pinned Branch Name",
            },
            workspace: wsStub,
            cwd: asWorkspaceId(cwd),
        })) as {
            sessionId: string;
            filePath: string;
            name?: string;
            createdAt: string;
            updatedAt: string;
            forkedFromSessionId: string;
            forkedFromEntryId: string;
            messageCount?: number;
        };
        assert.equal(res.name, "Pinned Branch Name");
        assert.equal(res.forkedFromSessionId, sessionId);
        assert.equal(res.forkedFromEntryId, asst1Id);
        assert.equal(res.messageCount, 2);
        assert.ok(res.filePath.endsWith(".jsonl"));
        assert.ok(!Number.isNaN(Date.parse(res.createdAt)));
        assert.ok(!Number.isNaN(Date.parse(res.updatedAt)));

        const forkedId = asSessionId(res.sessionId);
        assert.equal(await registry.getTitleSource(forkedId), "user");
        assert.equal(await registry.setSummaryTitle(forkedId, "Overwrite Attempt"), false);
        assert.equal(await registry.getSessionName(forkedId), "Pinned Branch Name");
        // Even with no pre-existing aux dir on source, inheritedSessionIds records sourceSessionId.
        const facts = await registry.getSessionFacts(forkedId);
        assert.deepEqual(facts.inheritedSessionIds, [sessionId]);
    });

    it("preserves attachments/subagent-results across multi-hop deletes and GCs orphans when last fork is deleted", async () => {
        const { sessionId: sidA, asst1Id: aAsst1 } = await seedTwoTurnSession();
        // Create aux files on A: attachments/, subagent-results/, tasks/.
        const aAttachDir = sessionAttachmentsDir(sessionsRoot, sidA);
        const aSubDir = join(sessionsRoot, sidA, "subagent-results");
        const aTasksDir = join(sessionsRoot, sidA, "tasks");
        await mkdir(aAttachDir, { recursive: true });
        await mkdir(aSubDir, { recursive: true });
        await mkdir(aTasksDir, { recursive: true });
        await writeFile(join(aAttachDir, "file.txt"), "hello");
        await writeFile(join(aSubDir, "child-1.md"), "done");
        await writeFile(join(aTasksDir, "task.json"), "{}");

        // Multi-hop fork: A -> B -> C
        const forkB = await registry.forkSession(sidA, { entryId: aAsst1, position: "at" });
        const sidB = asSessionId(forkB.metadata.id);
        const forkC = await registry.forkSession(sidB, { entryId: aAsst1, position: "at" });
        const sidC = asSessionId(forkC.metadata.id);

        const factsC = await registry.getSessionFacts(sidC);
        assert.ok(factsC.inheritedSessionIds?.includes(sidA));

        const settledC = await Promise.all(
            [sidC, ...(factsC.inheritedSessionIds ?? []).map(asSessionId)].map((id) =>
                settledSubagentResultIds(id, sessionsRoot),
            ),
        );
        assert.ok(settledC.flat().includes("child-1"));

        const wsStub = {
            scope: { kind: "local" as const },
            workspaceKey: asWorkspaceId(cwd),
            sessionsRoot,
            listSessions: () => registry.listSessions(),
            getSessionFacts: (id: ReturnType<typeof asSessionId>) => registry.getSessionFacts(id),
            getSessionActivityAt: (id: ReturnType<typeof asSessionId>) =>
                registry.getSessionActivityAt(id),
            getSessionMessageCount: (id: ReturnType<typeof asSessionId>) =>
                registry.getSessionMessageCount(id),
            getSessionName: (id: ReturnType<typeof asSessionId>) => registry.getSessionName(id),
            deleteSession: (id: ReturnType<typeof asSessionId>) => registry.deleteSession(id),
            agentSpawner: { stopChildrenOf: async () => [] },
            forkSession: (
                id: ReturnType<typeof asSessionId>,
                opts: Parameters<SessionRegistry["forkSession"]>[1],
            ) => registry.forkSession(id, opts),
        };

        // session.list hides parentSessionId on forked main sessions and sorts by forkedAt.
        const listed = (await callMethod("session.list", {
            params: { workspace: asWorkspaceId(cwd), full: true },
            workspace: wsStub,
            cwd: asWorkspaceId(cwd),
        })) as {
            sessions: Array<{
                id: string;
                parentSessionId?: string;
                forkedFromSessionId?: string;
            }>;
        };
        const entryB = listed.sessions.find((s) => s.id === sidB);
        assert.ok(entryB);
        assert.equal(entryB.parentSessionId, undefined);
        assert.equal(entryB.forkedFromSessionId, sidA);

        // Delete A: B and C MUST survive; A's tasks/ is gone; attachments/ & subagent-results/ stay.
        await callMethod("session.delete", {
            params: { workspace: asWorkspaceId(cwd), sessionId: sidA },
            workspace: wsStub,
            cwd: asWorkspaceId(cwd),
        });
        assert.equal(await exists(join(sessionsRoot, sidA, "tasks")), false);
        assert.equal(await exists(join(aAttachDir, "file.txt")), true);
        assert.equal(await exists(join(aSubDir, "child-1.md")), true);

        const afterDeleteA = await registry.listSessions();
        assert.ok(afterDeleteA.some((m) => m.id === sidB));
        assert.ok(afterDeleteA.some((m) => m.id === sidC));

        // Delete B: C still references A, so A's shared dirs still stay.
        await callMethod("session.delete", {
            params: { workspace: asWorkspaceId(cwd), sessionId: sidB },
            workspace: wsStub,
            cwd: asWorkspaceId(cwd),
        });
        assert.equal(await exists(join(aAttachDir, "file.txt")), true);

        // Delete C: no surviving fork references A, so A's aux dir is GC'd.
        await callMethod("session.delete", {
            params: { workspace: asWorkspaceId(cwd), sessionId: sidC },
            workspace: wsStub,
            cwd: asWorkspaceId(cwd),
        });
        assert.equal(await exists(join(sessionsRoot, sidA)), false);
    });

    it("rejects session.fork on non-local workspaces", async () => {
        const wsStub = { scope: { kind: "im" as const } };
        await assert.rejects(
            () =>
                callMethod("session.fork", {
                    params: {
                        workspace: asWorkspaceId("im://test"),
                        sessionId: asSessionId("s1"),
                        entryId: "e1",
                    },
                    workspace: wsStub,
                    cwd: asWorkspaceId("im://test"),
                }),
            (err: { code?: string }) => err.code === ErrorCodes.InvalidParams,
        );
    });

    it("preserves original filename in attachment.stage when name is supplied", async () => {
        const sourceFile = join(root, "uuid-prefix-report.txt");
        await writeFile(sourceFile, "payload");
        const serverStub = { ensureWorkspace: async () => ({}) };
        const staged = (await callMethod("attachment.stage", {
            params: { workspace: asWorkspaceId(cwd), path: sourceFile, name: "report.txt" },
            cwd: asWorkspaceId(cwd),
            server: serverStub,
        })) as { name: string };
        assert.equal(staged.name, "report.txt");
        assert.equal(await readFile(sourceFile, "utf8"), "payload");
    });

    it("rehydrateAgentChatReceipts accepts inherited ancestor senderSessionIds", async () => {
        const history: SessionHistory = {
            sessionId: asSessionId("fork-id"),
            leafEntryId: "e1",
            entries: [
                {
                    id: "e1",
                    parentId: null,
                    type: "message",
                    timestamp: new Date().toISOString(),
                    payload: {
                        role: "toolResult",
                        toolName: "chatToAgent",
                        toolCallId: "tc-1",
                        isError: false,
                        details: { subSessionId: "child-1", messageId: "m-1", status: "queued" },
                    },
                },
            ],
        };
        const updated = await rehydrateAgentChatReceipts(
            history,
            async () => [
                {
                    messageId: "m-1",
                    senderSessionId: "origin-id",
                    invocationId: JSON.stringify(["origin-id", "tc-1"]),
                    receipt: { status: "completed", resultText: "ok", isError: false },
                } as never,
            ],
            new Set(["fork-id", "origin-id"]),
        );
        const details = (updated.entries[0]?.payload as { details?: { status?: string } }).details;
        assert.equal(details?.status, "completed");
    });

    it("sessionSearch deduplicates pre-fork user questions across original and forked sessions", async () => {
        const { sessionId, asst1Id } = await seedTwoTurnSession();
        const forked = await registry.forkSession(sessionId, { entryId: asst1Id, position: "at" });
        const list = await registry.listSessions();
        const tool = createSessionSearchTool(new UserQuestionCache());
        const res = await invokeTool(
            tool,
            { keywords: ["first question"] },
            {
                env,
                workspace: asWorkspaceId(cwd),
                sessionId: asSessionId("other-current"),
                sessionKind: "main",
                isIm: false,
                call: async () => ({
                    workspace: asWorkspaceId(cwd),
                    sessions: list.map((m) => ({
                        id: asSessionId(m.id),
                        cwd: asWorkspaceId(m.cwd),
                        filePath: m.path,
                        createdAt: new Date(m.createdAt).toISOString(),
                        updatedAt: new Date(m.createdAt).toISOString(),
                        kind: "main",
                        name: m.id === forked.metadata.id ? forked.name : "Origin Chat",
                    })),
                }),
            },
            { toolCallId: "tc-search" },
        );
        const details = res.details as { hitCount: number; perKeyword: Record<string, number> };
        assert.equal(details.hitCount, 1);
        assert.equal(details.perKeyword["first question"], 1);
    });

    it("does not overwrite facts.kind === 'main' in writeSessionFactsIfAbsent on reopen", async () => {
        const { sessionId, asst1Id } = await seedTwoTurnSession();
        const forked = await registry.forkSession(sessionId, { entryId: asst1Id, position: "at" });
        const forkedId = asSessionId(forked.metadata.id);
        await registry.withSession(forkedId, async (s) => {
            const facts = await readSessionFacts(s);
            assert.equal(facts.kind, "main");
            await writeSessionFacts(s, facts);
        });
        const reopened = await registry.getSessionFacts(forkedId);
        assert.equal(reopened.kind, "main");
    });
});
