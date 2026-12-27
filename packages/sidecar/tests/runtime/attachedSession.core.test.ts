/**
 * AttachedSession — real-harness turn behaviour (streaming, failure paths,
 * terminate-only turns) and the deferred-tool controller.
 */

import { strict as assert } from "node:assert";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { createModels } from "@earendil-works/pi-ai/compat";
import { fauxAssistantMessage, fauxProvider, fauxText } from "@earendil-works/pi-ai/providers/faux";
import type { AssistantMessageSubEvent } from "@taco-ai/protocol";
import { activateExtensions, SessionExtensionSet } from "../../src/extensions/activation.ts";
import { outputRedactionManifest } from "../../src/extensions/builtinManifests.ts";
import { loadExtensions } from "../../src/extensions/loader.ts";
import type { ToolResultHookBuckets } from "../../src/extensions/registry.ts";
import { harnessContext } from "../../src/lib/harnessContext.ts";
import { createPlanModeState } from "../../src/plan/planMode.ts";
import {
    COMPACTION_END_EVENT,
    COMPACTION_START_EVENT,
} from "../../src/runtime/compaction/compactionController.ts";
import {
    AttachedSession,
    type AttachedSessionOptions,
} from "../../src/runtime/harness/attachedSession.ts";
import {
    DefaultDeferredToolRegistry,
    type ToolCandidate,
} from "../../src/runtime/harness/deferredToolRegistry.ts";
import { createQueuedWatch } from "../../src/runtime/harness/queuedWatch.ts";
import { NodeExecutionEnv } from "../../src/runtime/pi/node.ts";
import type {
    AgentLane,
    AgentMessage,
    Api,
    Entry,
    Model,
    Session,
} from "../../src/runtime/pi/types.ts";
import {
    AgentHarness,
    isOperationReplyEntry,
    JsonlSessionRepo,
    resolveOperationReplyEntry,
    uuidv7,
} from "../../src/runtime/pi/values.ts";
import { normalizeMessageUpdate } from "../../src/server/push.ts";
import { normalizeError } from "../../src/server/rpcResponse.ts";
import type { TaskStore } from "../../src/tasks/taskTypes.ts";
import type { TacoToolContextBase } from "../../src/tools/context.ts";
import type { TacoTool } from "../../src/tools/index.ts";

describe("attachedSession.streaming", () => {
    let tmp: string;

    before(() => {
        tmp = mkdtempSync(join(tmpdir(), "taco-streaming-"));
    });

    after(() => {
        rmSync(tmp, { recursive: true, force: true });
    });

    /** Build an AttachedSession over a faux provider. `register: false` leaves the
     *  provider out of the model registry, which makes the run fail with
     *  `model_unavailable` — the cheapest way to reach a terminal non-success run.
     *  `responses` overrides the default single-message response, and `tools` wires
     *  a tool surface into the harness so a single-turn run can close on a tool
     *  result rather than an assistant reply. */
    async function makeAttached(
        reply: string,
        register = true,
        options: {
            responses?: unknown[];
            tools?: unknown[];
            session?: Session;
            shouldAbortOperation?: (operationId: string) => Promise<boolean>;
            tokensPerSecond?: number;
            extensionSession?: SessionExtensionSet;
            extensionToolResultHooks?: ToolResultHookBuckets;
            compaction?: { enabled: boolean; threshold?: number };
            modelContextWindow?: number;
        } = {},
    ) {
        const env = new NodeExecutionEnv({ cwd: tmp });
        const repo = new JsonlSessionRepo({ fileSystem: env, sessionsRoot: join(tmp, "sessions") });
        // tokensPerSecond: 0 removes the pacing delay — the deltas still arrive as
        // separate events, the test just does not wait out a simulated token rate.
        const faux = fauxProvider({
            provider: "faux",
            ...(options.modelContextWindow === undefined
                ? {}
                : { models: [{ id: "faux-1", contextWindow: options.modelContextWindow }] }),
            tokensPerSecond: options.tokensPerSecond ?? 0,
            tokenSize: { min: 1, max: 1 },
        } as never);
        faux.setResponses(
            (options.responses ?? [fauxAssistantMessage([fauxText(reply)])]) as never,
        );
        const models = createModels();
        if (register) models.setProvider(faux.provider);

        const session = options.session ?? (await repo.create({ cwd: tmp }, harnessContext));
        const attached = await AttachedSession.create({
            session,
            shouldAbortOperation: options.shouldAbortOperation,
            models,
            model: faux.getModel(),
            env,
            systemPrompt: "test",
            tools: (options.tools ?? []) as never,
            resources: {},
            streamOptions: {},
            compaction: options.compaction ?? { enabled: false },
            taskStore: {
                lists: new Map(),
                getTaskState: () => ({ planMode: false, currentTask: undefined }),
                setTaskState: () => {},
            } as unknown as TaskStore,
            planState: createPlanModeState(),
            tasksDir: tmp,
            attachmentsDir: tmp,
            sessionCwd: tmp as never,
            getToolContext: () => ({ env, workspace: tmp as never }) as never,
            extensionSession: options.extensionSession,
            extensionToolResultHooks: options.extensionToolResultHooks,
        } as never);

        return attached;
    }

    it("keeps model output redaction fixed for a running task and applies toggles to later tasks on the same attachment", {
        timeout: 5000,
    }, async () => {
        const name = outputRedactionManifest.name;
        const registry = await loadExtensions({ extensions: [], disabledExtensions: [name] });
        const set = await activateExtensions(registry, { cwd: tmp });
        const secret = "sk-proj-" + "q".repeat(40);
        let entered!: () => void;
        let release!: () => void;
        const started = new Promise<void>((resolve) => {
            entered = resolve;
        });
        const blocked = new Promise<void>((resolve) => {
            release = resolve;
        });
        const tool = {
            name: "redactionProbe",
            label: "probe",
            description: "probe",
            parameters: { type: "object", properties: {} },
            async execute() {
                entered();
                await blocked;
                return { content: [{ type: "text", text: secret }], details: {} };
            },
        };
        const attached = await makeAttached("", true, {
            extensionToolResultHooks: set.toolResultHooks(),
            tools: [tool],
            responses: [1, 2, 3].flatMap((index) => [
                fauxAssistantMessage([
                    { type: "toolCall", id: `probe-${index}`, name: tool.name, arguments: {} },
                ]),
                fauxAssistantMessage([fauxText("done")]),
            ]),
        });
        const results: string[] = [];
        attached.on("event", (event) => {
            if (event.type === "tool_end") results.push(JSON.stringify(event.result));
        });
        const first = attached.prompt("start");
        try {
            await started;
            registry.refreshRunScopedToggles([]);
            release();
            await first;
            assert.match(results[0] ?? "", new RegExp(secret));
            await attached.prompt("second");
            assert.match(results[1] ?? "", /REDACTED/);
            registry.refreshRunScopedToggles([name]);
            await attached.prompt("third");
            assert.match(results[2] ?? "", new RegExp(secret));
        } finally {
            release();
            await first.catch(() => undefined);
            await attached.dispose();
        }
    });

    it("delivers run completion and disposes the extension session scope", async () => {
        const calls: string[] = [];
        const extensionSession = new SessionExtensionSet({
            cwd: tmp,
            sessionId: "lifecycle-session",
            sessionKind: "main",
            isIm: false,
            config: {},
        });
        extensionSession.addContribution("lifecycle-fixture", {
            runEndHooks: [
                (event) => {
                    calls.push(`event:${event.status}`);
                },
            ],
            disposers: [
                () => {
                    calls.push("disposed");
                },
            ],
        });
        const attached = await makeAttached("done", true, { extensionSession });
        await attached.prompt("hello");
        await new Promise((resolve) => setImmediate(resolve));
        assert.deepEqual(calls, ["event:completed"]);
        await attached.dispose();
        assert.deepEqual(calls, ["event:completed", "disposed"]);
    });

    it("unsubscribe continues through failed event disposers to unwire hooks", async (t) => {
        const create = AgentHarness.create.bind(AgentHarness);
        const failure = new Error("event unsubscribe failed");
        const subscribed: string[] = [];
        const unsubscribed: string[] = [];
        let eventCount = 0;
        t.mock.method(AgentHarness, "create", async (...args: Parameters<typeof create>) => {
            const result = await create(...args);
            const eventsOn = result.harness.events.on.bind(result.harness.events);
            const hooksOn = result.harness.hooks.on.bind(result.harness.hooks);
            t.mock.method(result.harness.events, "on", (...args: Parameters<typeof eventsOn>) => {
                const off = eventsOn(...args);
                const id = `event:${subscribed.length}`;
                const fail = eventCount++ === 0;
                subscribed.push(id);
                return () => {
                    off();
                    unsubscribed.push(id);
                    if (fail) throw failure;
                };
            });
            t.mock.method(result.harness.hooks, "on", (...args: Parameters<typeof hooksOn>) => {
                const off = hooksOn(...args);
                const id = `hook:${subscribed.length}`;
                subscribed.push(id);
                return () => {
                    off();
                    unsubscribed.push(id);
                };
            });
            return result;
        });
        const attached = await makeAttached("ok");
        const state = attached as unknown as { unsubscribe?: () => void | Promise<void> };
        const unsubscribe = state.unsubscribe;
        assert.ok(unsubscribe);
        assert.ok(subscribed.some((id) => id.startsWith("event:")));
        assert.ok(subscribed.some((id) => id.startsWith("hook:")));
        try {
            const error = await Promise.resolve()
                .then(unsubscribe)
                .catch((error: unknown) => error);
            assert.deepEqual(unsubscribed, [
                ...subscribed.filter((id) => id.startsWith("event:")),
                ...subscribed.filter((id) => id.startsWith("hook:")),
            ]);
            assert.ok(error instanceof AggregateError);
            assert.deepEqual(error.errors, [failure]);
        } finally {
            state.unsubscribe = undefined;
            await attached.dispose();
        }
    });

    for (const failureMode of ["sync", "async"] as const) {
        it(`dispose closes the real harness after ${failureMode} unsubscribe failure only once`, async () => {
            const attached = await makeAttached("ok");
            const state = attached as unknown as {
                unsubscribe?: () => void | Promise<void>;
                harness: { close: (context: typeof harnessContext) => Promise<void> };
            };
            const unsubscribe = state.unsubscribe;
            const close = state.harness.close.bind(state.harness);
            assert.ok(unsubscribe);
            const calls: string[] = [];
            state.unsubscribe = () => {
                calls.push("unsubscribe");
                if (failureMode === "sync") throw new Error("unsubscribe failed");
                const cleanup = Promise.resolve(unsubscribe()).then(() => {
                    calls.push("unsubscribe rejected");
                    throw new Error("unsubscribe failed");
                });
                cleanup.catch(() => {});
                return cleanup;
            };
            state.harness.close = async (context) => {
                calls.push("close");
                await close(context);
                throw new Error("close failed after releasing resources");
            };
            attached.on("event", () => {});
            attached.on("error", () => {});
            try {
                await attached.dispose();
                assert.deepEqual(
                    calls,
                    failureMode === "sync"
                        ? ["unsubscribe", "close"]
                        : ["unsubscribe", "unsubscribe rejected", "close"],
                );
                assert.deepEqual(attached.eventNames(), []);
                await attached.dispose();
                assert.equal(calls.filter((call) => call === "unsubscribe").length, 1);
            } finally {
                state.unsubscribe = undefined;
                state.harness.close = close;
                if (failureMode === "sync") await unsubscribe();
                await attached.dispose();
            }
        });
    }

    it("preserves the source streaming message timestamp for continuation deltas", async () => {
        const attached = await makeAttached("abcdefghij", true, { tokensPerSecond: 30 });
        let firstDelta!: () => void;
        const ready = new Promise<void>((resolve) => {
            firstDelta = resolve;
        });
        const deltas: Array<{ timestamp: number }> = [];
        attached.on("event", (event) => {
            if (event.type === "message_update" && event.event.type === "text_delta") {
                deltas.push(event.message);
                firstDelta();
            }
        });
        const run = attached.prompt("start");
        try {
            await ready;
            const watch = await attached.watchSnapshot();
            try {
                const partial = watch.snapshot.operation?.streamingMessage;
                assert.ok(partial);
                assert.equal(partial.role, "assistant");
                assert.equal(partial?.timestamp, deltas[0]?.timestamp);
                assert.ok(
                    partial?.content.some(
                        (block) => block.type === "text" && block.text.length > 0,
                    ),
                );
                await run;
                assert.ok(deltas.length > 1);
                assert.ok(deltas.every((message) => message.timestamp === partial.timestamp));
            } finally {
                watch.unsubscribe();
            }
        } finally {
            await run;
            await attached.dispose();
        }
    });

    it("watches source tools, queue identities and the settled transcript during a real run", async () => {
        let entered!: () => void;
        let release!: () => void;
        const started = new Promise<void>((resolve) => {
            entered = resolve;
        });
        const blocked = new Promise<void>((resolve) => {
            release = resolve;
        });
        const tool = {
            name: "snapshotProbe",
            label: "probe",
            description: "probe",
            parameters: { type: "object", properties: {} },
            async execute(
                _id: string,
                _args: unknown,
                onUpdate: (value: unknown, options?: { checkpoint: true }) => void,
            ) {
                onUpdate(
                    { content: [{ type: "text", text: "working" }], details: { progress: 1 } },
                    { checkpoint: true },
                );
                entered();
                await blocked;
                return { content: [{ type: "text", text: "done" }], details: { progress: 2 } };
            },
        };
        const attached = await makeAttached("", true, {
            tools: [tool],
            responses: [
                fauxAssistantMessage([
                    { type: "toolCall", id: "probe-call", name: "snapshotProbe", arguments: {} },
                ]),
                fauxAssistantMessage([fauxText("finished")]),
                fauxAssistantMessage([fauxText("followed up")]),
            ],
        });
        const run = attached.prompt("start");
        try {
            await started;
            const steer = await attached.enqueue("steer", "redirect");
            const followUp = await attached.enqueue("followUp", "afterwards");
            const watch = await attached.watchSnapshot();
            try {
                assert.equal(watch.snapshot.operation?.kind, "run");
                assert.equal(watch.snapshot.operation?.status, "open");
                assert.deepEqual(watch.snapshot.operation?.runningTools, [
                    {
                        toolCallId: "probe-call",
                        toolName: "snapshotProbe",
                        args: {},
                        status: "running",
                        result: {
                            content: [{ type: "text", text: "working" }],
                            details: { progress: 1 },
                        },
                    },
                ]);
                assert.deepEqual(
                    watch.snapshot.queues.map((entry) => ({
                        entryId: entry.entryId,
                        kind: entry.kind,
                    })),
                    [
                        { entryId: steer.mode === "queued" ? steer.entryId : "", kind: "steer" },
                        {
                            entryId: followUp.mode === "queued" ? followUp.entryId : "",
                            kind: "followUp",
                        },
                    ],
                );
                assert.ok(
                    watch.snapshot.transcript.some(
                        (entry) => entry.type === "message" && entry.message.role === "user",
                    ),
                );
            } finally {
                watch.unsubscribe();
            }
        } finally {
            release();
            await run;
            await attached.dispose();
        }
        const idle = await makeAttached("idle");
        try {
            await idle.prompt("hello");
            const watch = await idle.watchSnapshot();
            try {
                assert.equal(watch.snapshot.operation, null);
                assert.deepEqual(watch.snapshot.queues, []);
                assert.ok(
                    watch.snapshot.transcript.some(
                        (entry) => entry.type === "message" && entry.message.role === "assistant",
                    ),
                );
            } finally {
                watch.unsubscribe();
            }
        } finally {
            await idle.dispose();
        }
    });

    it("interrupts a live run with the selected steer batch, keeping the other inbox entries", {
        timeout: 5000,
    }, async () => {
        let enter!: () => void;
        const entered = new Promise<void>((resolve) => {
            enter = resolve;
        });
        let release!: () => void;
        const blocked = new Promise<void>((resolve) => {
            release = resolve;
        });
        const attached = await makeAttached("", true, {
            tools: [
                {
                    name: "batchProbe",
                    label: "probe",
                    description: "Hold the initial run open",
                    parameters: { type: "object", properties: {} },
                    async execute() {
                        enter();
                        await blocked;
                        return { content: [{ type: "text", text: "done" }], details: {} };
                    },
                },
            ],
            responses: [
                fauxAssistantMessage([
                    { type: "toolCall", id: "probe-call", name: "batchProbe", arguments: {} },
                ]),
                fauxAssistantMessage([fauxText("batch reply")]),
                fauxAssistantMessage([fauxText("follow-up reply")]),
            ],
        });
        const lane = (attached as unknown as { lane: AgentLane }).lane;
        const image = { type: "image", mimeType: "image/png", data: "aW1hZ2U=" } as const;
        let replacementQueues: string[] | undefined;
        let finish!: (status: string) => void;
        const finished = new Promise<string>((resolve) => {
            finish = resolve;
        });
        let observeAbort!: (preserved: boolean) => void;
        const aborted = new Promise<boolean>((resolve) => {
            observeAbort = resolve;
        });
        const old = attached.prompt("old").then(
            () => null,
            (error: unknown) => normalizeError("old", error),
        );
        try {
            await entered;
            const originalOperation = (await lane.inspectExecution(harnessContext)).current;
            assert.ok(originalOperation);
            const a = await lane.steer("same text", undefined, harnessContext);
            const later = await lane.followUp("later", undefined, harnessContext);
            const b = await lane.steer("same text", [image], harnessContext);
            const next = await lane.nextRun("next run", undefined, harnessContext);
            assert.ok(a.ok && b.ok && later.ok && next.ok);
            assert.equal(
                await attached.interruptAndSendQueued(["stale", later.value.entryId]),
                false,
            );
            assert.deepEqual(
                (await lane.inspectExecution(harnessContext)).current,
                originalOperation,
            );

            attached.on("event", (event) => {
                if (event.type === "operation_abort") observeAbort(event.queuePreserved === true);
                if (
                    event.type === "queue_update" &&
                    !replacementQueues &&
                    !event.queues.some((item: { kind?: string }) => item.kind === "steer")
                ) {
                    replacementQueues = event.queues.map((item: { kind?: string }) => item.kind);
                }
                if (event.type === "run_end" && event.runId !== originalOperation.id)
                    finish(event.status);
            });
            const entryIds = [b.value.entryId, "stale", a.value.entryId, b.value.entryId];
            const send = attached.interruptAndSendQueued(entryIds);
            assert.equal(await aborted, true);
            release();
            assert.equal(await send, true);
            const interrupted = await old;
            assert.ok(interrupted && !interrupted.ok);
            assert.equal(interrupted.error.code, "aborted");
            assert.deepEqual(interrupted.error.data, { reason: "queued_steer_interrupt" });
            assert.equal(await finished, "completed");
            assert.equal(await attached.interruptAndSendQueued(entryIds), false);
            assert.deepEqual(replacementQueues, ["followUp", "nextRun"]);
            const watch = await attached.watchSnapshot();
            try {
                const batch = watch.snapshot.transcript.filter(
                    (entry) => entry.id === a.value.entryId || entry.id === b.value.entryId,
                );
                assert.deepEqual(
                    batch.map((entry) => entry.id),
                    [a.value.entryId, b.value.entryId],
                );
                assert.equal(batch[1]?.type, "message");
                if (batch[1]?.type === "message" && batch[1].message.role === "user") {
                    assert.deepEqual(batch[1].message.content, [
                        { type: "text", text: "same text" },
                        image,
                    ]);
                } else assert.fail("expected a separate user message with an image");
                assert.deepEqual(
                    watch.snapshot.queues.map((item: { entryId: string }) => item.entryId),
                    [next.value.entryId],
                );
            } finally {
                watch.unsubscribe();
            }
        } finally {
            release();
            await old;
            await attached.dispose();
        }
    });

    it("reuses a completed explicit operation instead of admitting the same prompt twice", async () => {
        const attached = await makeAttached("once");
        let starts = 0;
        attached.on("event", (event) => {
            if (event.type === "run_start") starts++;
        });
        try {
            const operation = { operationId: uuidv7() };
            const first = await attached.prompt(
                "hello",
                undefined,
                undefined,
                undefined,
                operation,
            );
            const second = await attached.prompt(
                "hello",
                undefined,
                undefined,
                undefined,
                operation,
            );
            assert.deepEqual(second, first);
            assert.equal(starts, 1);
            assert.equal(
                (await attached.getOperationResult(operation.operationId))?.status,
                "completed",
            );
            assert.equal((await attached.requestOperationAbort("stale-id")).outcome, "mismatch");
        } finally {
            await attached.dispose();
        }
    });

    it("applies a persisted cancellation before recovery drives an open operation", async () => {
        const first = await makeAttached("must not run");
        const lane = (first as unknown as { lane: AgentLane }).lane;
        const operationId = uuidv7();
        const accepted = await lane.accept(
            { kind: "prompt", operationId, prompt: "old" },
            harnessContext,
        );
        assert.equal(accepted.ok, true);
        const metadata = first.session.metadata;
        await first.session.close(harnessContext);
        const env = new NodeExecutionEnv({ cwd: tmp });
        const repo = new JsonlSessionRepo({ fileSystem: env, sessionsRoot: join(tmp, "sessions") });
        const persisted = (await repo.list(undefined, harnessContext)).find(
            (entry) => entry.id === metadata.id,
        );
        assert.ok(persisted);
        const session = await repo.open(persisted, harnessContext);
        let checked = "";
        const restored = await makeAttached("fresh reply", true, {
            session,
            shouldAbortOperation: async (id) => {
                checked = id;
                return true;
            },
        });
        try {
            await restored.prompt("fresh");
            assert.equal(checked, operationId);
            assert.equal((await restored.getOperationResult(operationId))?.status, "aborted");
            assert.equal(restored.recoveryOutcomes[0]?.outcome, "aborted");
        } finally {
            await restored.dispose();
        }
    });

    /** Stream `reply` through a real harness; return every republished event. */
    async function runStreamingTurn(reply: string): Promise<Array<Record<string, unknown>>> {
        const attached = await makeAttached(reply);
        const events: Array<Record<string, unknown>> = [];
        attached.on("event", (ev: Record<string, unknown>) => events.push(ev));
        try {
            await attached.prompt("hi", undefined, undefined);
            return events;
        } finally {
            await attached.dispose();
        }
    }

    describe("AttachedSession — streaming a turn", () => {
        it("does not admit a prompt cancelled while waiting for recovery", async () => {
            const attached = await makeAttached("must not run");
            let release!: () => void;
            let entered!: () => void;
            const gate = new Promise<void>((resolve) => {
                release = resolve;
            });
            const waiting = new Promise<void>((resolve) => {
                entered = resolve;
            });
            const recovery = attached as unknown as { awaitRecovery: () => Promise<void> };
            recovery.awaitRecovery = async () => {
                entered();
                await gate;
            };
            const controller = new AbortController();
            let started = false;
            attached.on("event", (event) => {
                if (event.type === "run_start") started = true;
            });
            const prompt = attached.prompt("go", undefined, undefined, controller.signal);
            const rejected = assert.rejects(prompt, { name: "AbortError" });
            await waiting;
            controller.abort();
            await attached.abort();
            release();
            try {
                await rejected;
                assert.equal(started, false);
            } finally {
                await attached.dispose();
            }
        });

        it("republishes incremental message_update events, not just the final message", async () => {
            const events = await runStreamingTurn("hello streaming world");
            const updates = events.filter((e) => e.type === "message_update");
            assert.ok(
                updates.length > 0,
                `expected incremental updates, got only: ${events.map((e) => e.type).join(", ")}`,
            );
        });

        /**
         * D1 regression case: operation left in lane state.operation by killed process blocks lane.prompt and survives restart — must be resumed.
         * Proven with real AttachedSession: first attach closed mid-prompt, second AttachedSession.create over same session must recover and accept fresh prompt (no stub).
         */
        it("resumes an operation interrupted by a killed process, so the lane accepts prompts again", async () => {
            const env = new NodeExecutionEnv({ cwd: tmp });
            const repo = new JsonlSessionRepo({
                fileSystem: env,
                sessionsRoot: join(tmp, "sessions"),
            });
            // A *paced* provider is what makes this deterministic. With
            // `tokensPerSecond: 0` the reply lands in one tick and the run settles
            // before the close, leaving nothing open (measured: only a 1-3ms window
            // produced an open operation, i.e. a flaky test). The stream is paced
            // just enough that the close below lands while a chunk is still
            // scheduled; the test waits for the first delta instead of sleeping.
            const faux = fauxProvider({ provider: "faux", tokensPerSecond: 50 } as never);
            const models = createModels();
            models.setProvider(faux.provider);
            const id = uuidv7();
            const longReply = "a fairly long reply with many tokens to pace out";

            const build = async (session: unknown) =>
                await AttachedSession.create({
                    session,
                    models,
                    model: faux.getModel(),
                    env,
                    systemPrompt: "test",
                    tools: [],
                    resources: {},
                    streamOptions: {},
                    taskStore: {
                        lists: new Map(),
                        getTaskState: () => ({ planMode: false, currentTask: undefined }),
                        setTaskState: () => {},
                    } as unknown as TaskStore,
                    planState: createPlanModeState(),
                    tasksDir: tmp,
                    attachmentsDir: tmp,
                    sessionCwd: tmp as never,
                    getToolContext: () => ({ env, workspace: tmp as never }) as never,
                } as never);

            // First attach: start a turn and close the session on the first streamed
            // delta — the run is mid-flight by construction, which is what a killed
            // process looks like. Awaiting the prompt is pointless: it never
            // completes normally.
            faux.setResponses([fauxAssistantMessage([fauxText(longReply)])] as never);
            const first = await repo.create({ id, cwd: tmp }, harnessContext);
            const attached1 = await build(first);
            const firstDelta = new Promise<void>((resolve, reject) => {
                const timer = setTimeout(
                    () => reject(new Error("no message_update arrived before the close")),
                    10_000,
                );
                attached1.on("event", (ev: Record<string, unknown>) => {
                    if (ev.type !== "message_update") return;
                    clearTimeout(timer);
                    resolve();
                });
            });
            const abandoned = attached1.prompt("go", undefined, undefined).catch(() => undefined);
            await firstDelta;
            await first.close(harnessContext).catch(() => undefined);
            await abandoned;

            // Second attach over the same session: create() reports the open
            // operation and AttachedSession resumes it in the background.
            const list = await repo.list(undefined, harnessContext);
            const meta = list.find((m) => m.id === id);
            assert.ok(meta, "the interrupted session should still be listed");
            // Queue both replies up front: one for the resumed run, one for the
            // prompt below. Setting them one at a time races the resume, which
            // starts as soon as `create()` returns and consumes the head of the
            // queue.
            faux.setResponses([
                fauxAssistantMessage([fauxText("recovered")]),
                fauxAssistantMessage([fauxText("second")]),
            ] as never);
            const attached2 = await build(await repo.open(meta, harnessContext));
            try {
                assert.equal(
                    attached2.resumableOperations.length,
                    1,
                    "the interrupted run should be reported as open",
                );

                // Recovery reads must expose the resumed operation while it is
                // still working, so reconnect does not wait for its final reply.
                const watch = await attached2.watchSnapshot();
                try {
                    assert.equal(watch.snapshot.operation?.kind, "run");
                } finally {
                    watch.unsubscribe();
                }

                // The assertion that matters: this same call fails with LaneBusy
                // while the recovered operation still occupies the lane, so it only
                // succeeds because `prompt` waits for recovery to settle first.
                const reply = await attached2.prompt("again", undefined, undefined);
                assert.equal(reply.role, "assistant");

                // Recovery is reported as having actually recovered, not merely
                // attempted — `failed` here would mean the prompt above only worked
                // by luck.
                assert.equal(attached2.recoveryOutcomes.length, 1);
                assert.equal(attached2.recoveryOutcomes[0]?.status, "recovered");
            } finally {
                await attached2.dispose();
            }
        });

        it("carries the streamed deltas under the field clients read", async () => {
            const events = await runStreamingTurn("hello streaming world");
            const subs = events
                .filter((e) => e.type === "message_update")
                .map(
                    (e) =>
                        (
                            normalizeMessageUpdate(e) as {
                                assistantMessageEvent?: AssistantMessageSubEvent;
                            }
                        ).assistantMessageEvent,
                );

            assert.ok(
                subs.every((s) => s !== undefined),
                "a missing sub-event makes the renderer drop the delta and show the reply all at once",
            );
            // The concatenated deltas must reconstruct the reply — proof the UI can
            // build the text incrementally rather than waiting for message_end.
            const streamed = subs
                .filter((s) => s?.type === "text_delta")
                .map((s) => s?.delta ?? "")
                .join("");
            assert.equal(streamed, "hello streaming world");
        });
    });

    describe("AttachedSession.prompt — a run that fails without a reply", () => {
        it("reports the operation's own error, not the missing-reply symptom", async () => {
            // The run resolves ok:true (reaching a terminal state is not a call
            // failure) with status "failed" and the reason in record.error. Reading
            // the branch tip first finds the user message still there and reports
            // "expected an assistant reply, got role=user" — the symptom, with the
            // actual cause discarded.
            const attached = await makeAttached("unused", false);
            try {
                await assert.rejects(
                    () => attached.prompt("hi", undefined, undefined),
                    (error: Error & { code?: string }) => {
                        assert.match(error.message, /model_unavailable/);
                        assert.equal(
                            error.code,
                            "model_unavailable",
                            "code is carried for RPC mapping",
                        );
                        assert.doesNotMatch(
                            error.message,
                            /expected an assistant reply/,
                            "the symptom must not mask the cause",
                        );
                        return true;
                    },
                );
            } finally {
                await attached.dispose();
            }
        });
    });

    /**
     * The end-to-end proof that a turn closing on a terminating tool call is a
     * normal outcome. This has to run against a real harness: the claim under test
     * is about pi's own behaviour (`allTerminate` flips the checkpoint continuation
     * to `may_finish` with `includeFinalAssistant: false`, so the run completes
     * with the toolResult as the branch tip), and a hand-written fixture would
     * assert what we *believe* pi produces rather than what it does.
     */
    describe("AttachedSession.prompt — a turn that closes on a terminating tool call", () => {
        it("returns the toolResult as the reply instead of throwing", async () => {
            const terminatingTool = {
                name: "askUser",
                label: "askUser",
                description: "test stub",
                parameters: { type: "object", properties: {} },
                executionMode: "sequential",
                async execute() {
                    return {
                        content: [{ type: "text", text: "ask first" }],
                        details: { questions: [], waiting: true },
                        terminate: true,
                    };
                },
            };
            const attached = await makeAttached("unused", true, {
                responses: [
                    fauxAssistantMessage([
                        fauxText("need to ask"),
                        { type: "toolCall", id: "tc-1", name: "askUser", arguments: {} },
                    ]),
                ],
                tools: [terminatingTool],
            });
            try {
                const reply = await attached.prompt("hi", undefined, undefined);
                assert.equal(
                    reply.role,
                    "toolResult",
                    "a terminate-only turn must surface the toolResult entry as the reply",
                );
                // toolCallId / toolName must round-trip from the tool call into the
                // returned message — that is what resolveAskUserQuestions matches on
                // when the desktop later submits the user's answers.
                const tr = reply as { toolCallId?: string; toolName?: string };
                assert.equal(tr.toolName, "askUser");
                assert.equal(tr.toolCallId, "tc-1");
            } finally {
                await attached.dispose();
            }
        });
    });

    describe("AttachedSession.prompt — tip is a compaction entry", () => {
        it("returns the last assistant reply and operation text when threshold compaction commits at the branch tip", async () => {
            const finalReplyText = `final assistant answer ${"x".repeat(3000)}`;
            const attached = await makeAttached("unused", true, {
                modelContextWindow: 5_000,
                compaction: { enabled: true, threshold: 0.5 },
                responses: [
                    fauxAssistantMessage([fauxText("hello")]),
                    fauxAssistantMessage([fauxText(finalReplyText)]),
                    fauxAssistantMessage([fauxText("compaction summary")]),
                ],
            });
            try {
                // Turn 1 stays below the threshold window so it completes without compacting.
                const firstReply = await attached.prompt("hi", undefined, undefined, undefined, {
                    operationId: "op-1",
                });
                assert.equal(firstReply.role, "assistant");

                // Turn 2 crosses both the threshold window and keepRecentTokens (2000),
                // so pi commits a compaction entry as tipId on op-2.
                const secondReply = await attached.prompt(
                    "prompt-2 ".repeat(900),
                    undefined,
                    undefined,
                    undefined,
                    { operationId: "op-2" },
                );
                assert.equal(secondReply.role, "assistant");
                assert.deepEqual(secondReply.content, [{ type: "text", text: finalReplyText }]);
                assert.equal(await attached.getOperationText("op-2"), finalReplyText);
                const outcome = await attached.getOperationResult("op-2");
                assert.ok(outcome?.tipId);
                const tipEntry = await attached.session.getEntry(outcome.tipId, harnessContext);
                assert.equal(tipEntry?.type, "compaction");
            } finally {
                await attached.dispose();
            }
        });

        it("triggers threshold compaction mid-run during a single multi-turn tool-use prompt and finishes cleanly", async () => {
            const { Type } = await import("typebox");
            const chunk = (label: string) => `${label}: ${"x".repeat(76_000)}`;
            const emitTool = {
                name: "emit",
                label: "emit",
                description: "emits a large chunk below toolResultCap",
                parameters: Type.Object({ label: Type.String() }),
                execute: async (_id: string, params: { label: string }) => ({
                    content: [{ type: "text" as const, text: chunk(params.label) }],
                    details: {},
                }),
            };
            const finalReplyText = "all done after mid-run compact";
            const attached = await makeAttached("unused", true, {
                modelContextWindow: 100_000,
                compaction: { enabled: true, threshold: 0.5 },
                tools: [emitTool],
                responses: [
                    fauxAssistantMessage([
                        { type: "toolCall", id: "tc-1", name: "emit", arguments: { label: "1" } },
                    ]),
                    fauxAssistantMessage([
                        { type: "toolCall", id: "tc-2", name: "emit", arguments: { label: "2" } },
                    ]),
                    fauxAssistantMessage([
                        { type: "toolCall", id: "tc-3", name: "emit", arguments: { label: "3" } },
                    ]),
                    fauxAssistantMessage([fauxText("mid-run summary")]),
                    fauxAssistantMessage([fauxText(finalReplyText)]),
                ],
            });
            const timeline: Array<{
                type: string;
                reason?: string;
                committed?: { tokensBefore?: number; summaryChars?: number; fromHook?: boolean };
                text?: string;
            }> = [];
            attached.on("event", (event) => {
                const e = event as {
                    type: string;
                    reason?: string;
                    committed?: {
                        tokensBefore?: number;
                        summaryChars?: number;
                        fromHook?: boolean;
                    };
                    message?: { role?: string; content?: Array<{ type: string; text?: string }> };
                };
                if (
                    e.type === COMPACTION_START_EVENT ||
                    e.type === COMPACTION_END_EVENT ||
                    e.type === "run_end"
                ) {
                    timeline.push({ type: e.type, reason: e.reason, committed: e.committed });
                } else if (e.type === "turn_end" && e.message?.role === "assistant") {
                    const text = (e.message.content ?? [])
                        .filter((p) => p.type === "text" && p.text)
                        .map((p) => p.text)
                        .join("");
                    timeline.push({ type: e.type, text });
                }
            });
            try {
                const reply = await attached.prompt("run emits", undefined, undefined, undefined, {
                    operationId: "op-mid-run",
                });
                assert.equal(reply.role, "assistant");
                assert.deepEqual(reply.content, [{ type: "text", text: finalReplyText }]);
                // Allow any deferred post-run check microtasks to settle so we can verify no duplicate compaction ran.
                await new Promise((r) => setTimeout(r, 30));

                const compactStarts = timeline.filter((e) => e.type === COMPACTION_START_EVENT);
                const compactEnds = timeline.filter((e) => e.type === COMPACTION_END_EVENT);
                assert.equal(
                    compactStarts.length,
                    1,
                    `expected 1 compaction_start: ${JSON.stringify(timeline)}`,
                );
                assert.equal(
                    compactEnds.length,
                    1,
                    `expected 1 compaction_end: ${JSON.stringify(timeline)}`,
                );
                assert.ok(
                    compactEnds[0]?.committed,
                    "expected committed inline compaction metrics",
                );
                assert.equal(compactEnds[0]?.committed.fromHook, true);
                assert.ok((compactEnds[0]?.committed.tokensBefore ?? 0) >= 50_000);

                const endIdx = timeline.findIndex((e) => e.type === COMPACTION_END_EVENT);
                const finalTurnIdx = timeline.findIndex(
                    (e) => e.type === "turn_end" && e.text === finalReplyText,
                );
                const runEndIdx = timeline.findIndex((e) => e.type === "run_end");
                assert.ok(
                    endIdx >= 0 && finalTurnIdx > endIdx,
                    `compaction must commit before final turn: ${JSON.stringify(timeline)}`,
                );
                assert.ok(
                    runEndIdx > finalTurnIdx,
                    `compaction must finish inside the run before run_end: ${JSON.stringify(timeline)}`,
                );
            } finally {
                await attached.dispose();
            }
        });
    });

    describe("AttachedSession — queue_item_settled forwarding to queuedWatch", () => {
        it("resolves answered and dropped followUps end-to-end through turnBookkeeping", async () => {
            const { Type } = await import("typebox");
            let entered!: () => void;
            let release!: () => void;
            const toolEntered = new Promise<void>((r) => {
                entered = r;
            });
            const toolGate = new Promise<void>((r) => {
                release = r;
            });
            const gateTool = {
                name: "gate",
                label: "gate",
                description: "waits for release",
                parameters: Type.Object({}),
                execute: async () => {
                    entered();
                    await toolGate;
                    return { content: [{ type: "text" as const, text: "open" }], details: {} };
                },
            };
            const attached = await makeAttached("unused", true, {
                tools: [gateTool],
                responses: [
                    fauxAssistantMessage([
                        { type: "toolCall", id: "tc-g", name: "gate", arguments: {} },
                    ]),
                    fauxAssistantMessage([fauxText("first reply")]),
                    fauxAssistantMessage([fauxText("followUp reply")]),
                ],
            });
            const lifecycle = { on: () => {}, off: () => {} };
            const watch = createQueuedWatch(lifecycle, attached, "s-queue");
            let runPromise: Promise<unknown> | undefined;
            try {
                runPromise = attached.prompt("start");
                await toolEntered;

                const kept = await attached.enqueue("followUp", "run after");
                const cancelled = await attached.enqueue("followUp", "never run");
                assert.equal(kept.mode, "queued");
                assert.equal(cancelled.mode, "queued");

                const keptWait = watch.wait(kept.entryId);
                const cancelledWait = watch.wait(cancelled.entryId);

                assert.equal(await attached.cancelQueued(cancelled.entryId), "cancelled");
                assert.deepEqual(await cancelledWait, { kind: "dropped" });

                release();
                await runPromise;
                runPromise = undefined;

                const outcome = await keptWait;
                assert.equal(outcome.kind, "answered");
                if (outcome.kind === "answered") {
                    assert.equal(outcome.message?.role, "assistant");
                    assert.deepEqual(outcome.message?.content, [
                        { type: "text", text: "followUp reply" },
                    ]);
                }
            } finally {
                watch.stop();
                release();
                await runPromise?.catch(() => undefined);
                await attached.dispose();
            }
        });
    });

    describe("isOperationReplyEntry — accepts assistant or terminating toolResult, rejects every other entry", () => {
        // Fixtures are full `Entry` values (not partials) so the compiler keeps
        // these in step with pi-harness's `Entry` union.
        const entryBase = { id: "e-1", parentId: null, seq: 1, timestamp: 0 } as const;
        const messageEntry = (message: AgentMessage, terminate?: true): Entry => ({
            ...entryBase,
            type: "message",
            message,
            ...(terminate ? { terminate } : {}),
        });

        const assistantReply: AgentMessage = {
            role: "assistant",
            content: [{ type: "text", text: "ok" }],
            api: "faux",
            provider: "faux",
            model: "faux-1",
            usage: {
                input: 0,
                output: 0,
                cacheRead: 0,
                cacheWrite: 0,
                totalTokens: 0,
                cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
            },
            stopReason: "stop",
            timestamp: 0,
        };
        const toolResultReply: AgentMessage = {
            role: "toolResult",
            toolCallId: "tc-1",
            toolName: "askUser",
            content: [{ type: "text", text: "ask" }],
            isError: false,
            timestamp: 0,
        };
        const userReply: AgentMessage = {
            role: "user",
            content: [{ type: "text", text: "oops" }],
            timestamp: 0,
        };

        it("accepts an assistant message", () => {
            assert.equal(isOperationReplyEntry(messageEntry(assistantReply)), true);
        });

        it("accepts a toolResult whose entry carries terminate:true", () => {
            assert.equal(
                isOperationReplyEntry(messageEntry(toolResultReply, true)),
                true,
                "askUser / planExit-style close must surface the toolResult as a normal reply",
            );
        });

        it("rejects a toolResult whose entry has no terminate flag (real anomaly)", () => {
            assert.equal(
                isOperationReplyEntry(messageEntry(toolResultReply)),
                false,
                "accepting this would mask an upstream shape change",
            );
        });

        it("rejects a compaction entry", () => {
            const compactionEntry: Entry = {
                ...entryBase,
                type: "compaction",
                summary: "s",
                retainedTail: [],
                tokensBefore: 0,
                fromHook: false,
            };
            assert.equal(isOperationReplyEntry(compactionEntry), false);
        });

        it("rejects a user-role reply (aborted / early-error path)", () => {
            assert.equal(isOperationReplyEntry(messageEntry(userReply)), false);
        });

        it("rejects when there is no reply at all", () => {
            assert.equal(isOperationReplyEntry(undefined), false);
        });
    });

    describe("resolveOperationReplyEntry — walks back across compaction tips without crossing fromTipId", () => {
        const assistantReply: AgentMessage = {
            role: "assistant",
            content: [{ type: "text", text: "ok" }],
            api: "faux",
            provider: "faux",
            model: "faux-1",
            usage: {
                input: 0,
                output: 0,
                cacheRead: 0,
                cacheWrite: 0,
                totalTokens: 0,
                cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
            },
            stopReason: "stop",
            timestamp: 0,
        };
        const terminatingToolResult: AgentMessage = {
            role: "toolResult",
            toolCallId: "tc-1",
            toolName: "askUser",
            content: [{ type: "text", text: "ask" }],
            isError: false,
            timestamp: 0,
        };
        const userMsg: AgentMessage = {
            role: "user",
            content: [{ type: "text", text: "hi" }],
            timestamp: 0,
        };

        const storeReader = (entries: Record<string, Entry>) => ({
            getEntry: async (id: string) => entries[id],
        });

        it("walks back through one or more compaction entries to the assistant reply", async () => {
            const assistantEntry: Entry = {
                id: "a1",
                parentId: "u1",
                seq: 2,
                timestamp: 2,
                type: "message",
                message: assistantReply,
            };
            const comp1: Entry = {
                id: "c1",
                parentId: "a1",
                seq: 3,
                timestamp: 3,
                type: "compaction",
                summary: "s1",
                retainedTail: [],
                tokensBefore: 100,
                fromHook: true,
            };
            const comp2: Entry = {
                id: "c2",
                parentId: "c1",
                seq: 4,
                timestamp: 4,
                type: "compaction",
                summary: "s2",
                retainedTail: [],
                tokensBefore: 100,
                fromHook: true,
            };
            const reader = storeReader({ a1: assistantEntry, c1: comp1, c2: comp2 });
            const resolved = await resolveOperationReplyEntry(
                reader,
                { tipId: "c2", fromTipId: "u1" },
                harnessContext,
            );
            assert.equal(resolved?.id, "a1");
            assert.equal(isOperationReplyEntry(resolved), true);
        });

        it("preserves terminating toolResult entries behind a compaction tip", async () => {
            const toolEntry: Entry = {
                id: "tr1",
                parentId: "a0",
                seq: 2,
                timestamp: 2,
                type: "message",
                message: terminatingToolResult,
                terminate: true,
            };
            const comp: Entry = {
                id: "c1",
                parentId: "tr1",
                seq: 3,
                timestamp: 3,
                type: "compaction",
                summary: "s1",
                retainedTail: [],
                tokensBefore: 100,
                fromHook: false,
            };
            const resolved = await resolveOperationReplyEntry(
                storeReader({ tr1: toolEntry, c1: comp }),
                { tipId: "c1", fromTipId: "u1" },
                harnessContext,
            );
            assert.equal(resolved?.id, "tr1");
            assert.equal(isOperationReplyEntry(resolved), true);
        });

        it("surfaces user or branch_summary entries behind compaction so isOperationReplyEntry rejects them", async () => {
            const userEntry: Entry = {
                id: "u1",
                parentId: "prev",
                seq: 2,
                timestamp: 2,
                type: "message",
                message: userMsg,
            };
            const branchEntry: Entry = {
                id: "b1",
                parentId: "prev",
                seq: 2,
                timestamp: 2,
                type: "branch_summary",
                fromId: "other",
                summary: "branch",
                fromHook: false,
            };
            const compUser: Entry = {
                id: "cu",
                parentId: "u1",
                seq: 3,
                timestamp: 3,
                type: "compaction",
                summary: "s",
                retainedTail: [],
                tokensBefore: 10,
                fromHook: false,
            };
            const compBranch: Entry = {
                id: "cb",
                parentId: "b1",
                seq: 3,
                timestamp: 3,
                type: "compaction",
                summary: "s",
                retainedTail: [],
                tokensBefore: 10,
                fromHook: false,
            };
            const reader = storeReader({
                u1: userEntry,
                b1: branchEntry,
                cu: compUser,
                cb: compBranch,
            });
            const resolvedUser = await resolveOperationReplyEntry(
                reader,
                { tipId: "cu", fromTipId: "prev" },
                harnessContext,
            );
            assert.equal(resolvedUser?.id, "u1");
            assert.equal(isOperationReplyEntry(resolvedUser), false);

            const resolvedBranch = await resolveOperationReplyEntry(
                reader,
                { tipId: "cb", fromTipId: "prev" },
                harnessContext,
            );
            assert.equal(resolvedBranch?.id, "b1");
            assert.equal(isOperationReplyEntry(resolvedBranch), false);
        });

        it("stops at fromTipId so a compaction tip never returns a prior turn's reply", async () => {
            const prevAssistant: Entry = {
                id: "prev-a",
                parentId: null,
                seq: 1,
                timestamp: 1,
                type: "message",
                message: assistantReply,
            };
            const comp: Entry = {
                id: "c1",
                parentId: "prev-a",
                seq: 2,
                timestamp: 2,
                type: "compaction",
                summary: "s",
                retainedTail: [],
                tokensBefore: 10,
                fromHook: false,
            };
            const resolved = await resolveOperationReplyEntry(
                storeReader({ "prev-a": prevAssistant, c1: comp }),
                { tipId: "c1", fromTipId: "prev-a" },
                harnessContext,
            );
            assert.equal(resolved, undefined);
        });
    });
});

describe("attachedSession.deferredTools", () => {
    const fakeTool = (name: string): TacoTool =>
        ({
            name,
            label: name,
            description: `summary:${name}`,
            parameters: {},
            async execute() {
                return { content: [{ type: "text", text: "ok" }], details: {} };
            },
        }) as unknown as TacoTool;

    const stubModel: Model<Api> = {
        id: "test/claude-test",
        provider: "anthropic",
        contextWindow: 200_000,
    } as unknown as Model<Api>;

    const stubTools: TacoTool[] = [fakeTool("builtin-tool")];

    function makeToolCandidate(name: string, loading: "deferred" | "always"): ToolCandidate {
        return {
            name,
            summary: `summary:${name}`,
            loading,
            source: "builtin",
            load: async () => fakeTool(name),
        };
    }

    let tmpDir: string;
    let sessionsRoot: string;
    let repo: JsonlSessionRepo;
    let env: NodeExecutionEnv;
    let models: ReturnType<typeof createModels>;

    before(() => {
        tmpDir = mkdtempSync(join(tmpdir(), "taco-dt-int-"));
        sessionsRoot = join(tmpDir, "sessions");
        env = new NodeExecutionEnv({ cwd: tmpDir });
        repo = new JsonlSessionRepo({ fileSystem: env, sessionsRoot });
        models = createModels();
    });

    after(() => {
        rmSync(tmpDir, { recursive: true, force: true });
    });

    async function makeAttachedSession(
        toolRegistry: DefaultDeferredToolRegistry,
        fsToolsDenied = false,
    ): Promise<AttachedSession> {
        const session = await repo.create({ cwd: tmpDir }, harnessContext);
        const opts: AttachedSessionOptions = {
            session,
            models,
            model: stubModel,
            env,
            systemPrompt: "test prompt",
            tools: [...stubTools],
            resources: {},
            streamOptions: {},
            taskStore: {
                getTaskState: () => ({ planMode: false, currentTask: undefined }),
                setTaskState: () => {},
            } as unknown as TaskStore,
            planState: createPlanModeState(),
            tasksDir: tmpDir,
            attachmentsDir: tmpDir,
            toolRegistry,
            sessionCwd: tmpDir as never,
            // Dynamic-tool tests don't exercise the tool context path; tools that
            // need `call`/`actor` are tested in their own files.
            getToolContext: (): TacoToolContextBase => ({
                env,
                workspace: tmpDir as never,
                fsToolsDenied,
            }),
            sessionKind: "main",
        };
        return AttachedSession.create(opts);
    }

    describe("AttachedSession — dynamic tools", () => {
        it("always candidates are present in the initial active tool set", async () => {
            const registry = new DefaultDeferredToolRegistry({
                candidates: [
                    makeToolCandidate("always-tool", "always"),
                    makeToolCandidate("deferred-tool", "deferred"),
                ],
            });
            const attached = await makeAttachedSession(registry);
            assert.ok(
                attached.toolController != null,
                "toolController must be set when registry is provided",
            );

            const activeNames = await attached.toolController.activeToolNames();
            assert.ok(
                activeNames.includes("always-tool"),
                `always-tool must be in initial active set, got: ${activeNames.join(", ")}`,
            );
            assert.ok(
                !activeNames.includes("deferred-tool"),
                `deferred-tool must not be pre-loaded, got: ${activeNames.join(", ")}`,
            );
            await attached.abort();
        });

        it("addTools adds the tool to the harness active set", async () => {
            const registry = new DefaultDeferredToolRegistry({
                candidates: [makeToolCandidate("git-status", "deferred")],
            });
            const attached = await makeAttachedSession(registry);
            assert.ok(attached.toolController != null, "toolController must be set");
            assert.ok(
                (await attached.toolController.activeToolNames()).includes("addTools"),
                "addTools must be resident",
            );

            const result = await attached.toolController.addTools(["git-status"]);
            assert.deepEqual(result.added, ["git-status"]);

            assert.ok(
                (await attached.toolController.activeToolNames()).includes("git-status"),
                "git-status must be active after addTools",
            );
            await attached.abort();
        });

        it("duplicate names in a single addTools request are idempotent", async () => {
            const registry = new DefaultDeferredToolRegistry({
                candidates: [makeToolCandidate("git-status", "deferred")],
            });
            const attached = await makeAttachedSession(registry);
            assert.ok(attached.toolController != null, "toolController must be set");

            const result = await attached.toolController.addTools(["git-status", "git-status"]);
            assert.deepEqual(result.added, ["git-status"]);
            assert.ok(result.skipped.includes("git-status"), "second occurrence must be skipped");

            const activeNames = await attached.toolController.activeToolNames();
            assert.equal(
                activeNames.filter((n) => n === "git-status").length,
                1,
                "git-status must appear exactly once in active set",
            );
            await attached.abort();
        });

        it("addTools reports a policy-denied fs tool as blocked instead of loading it", async () => {
            const registry = new DefaultDeferredToolRegistry({
                candidates: [makeToolCandidate("pdfMerge", "deferred")],
            });
            const attached = await makeAttachedSession(registry, true);
            const result = await attached.toolController?.addTools(["pdfMerge"]);
            assert.deepEqual(result?.added, []);
            assert.deepEqual(
                result?.blocked.map((b) => b.name),
                ["pdfMerge"],
            );
            const activeNames = (await attached.toolController?.activeToolNames()) ?? [];
            assert.ok(
                !activeNames.includes("pdfMerge"),
                "a blocked name must not reach the active set",
            );
            await attached.abort();
        });

        it("an always candidate factory failure causes attach to fail", async () => {
            const badCandidate: ToolCandidate = {
                name: "always-fail",
                summary: "always-fail",
                loading: "always",
                source: "builtin",
                load: async () => {
                    throw new Error("factory-error");
                },
            };
            const registry = new DefaultDeferredToolRegistry({
                candidates: [badCandidate],
            });
            await assert.rejects(makeAttachedSession(registry), /factory-error/);
        });

        it("an extension always candidate factory failure is skipped, not fatal", async () => {
            const badCandidate: ToolCandidate = {
                name: "ext-always-fail",
                summary: "ext-always-fail",
                loading: "always",
                source: "extension",
                extensionName: "broken-ext",
                load: async () => {
                    throw new Error("factory-error");
                },
            };
            const registry = new DefaultDeferredToolRegistry({
                candidates: [badCandidate, makeToolCandidate("always-tool", "always")],
            });
            const attached = await makeAttachedSession(registry);
            const activeNames = (await attached.toolController?.activeToolNames()) ?? [];
            assert.ok(
                !activeNames.includes("ext-always-fail"),
                `failed extension candidate must not be active, got: ${activeNames.join(", ")}`,
            );
            assert.ok(
                activeNames.includes("always-tool"),
                `healthy always candidate must still load, got: ${activeNames.join(", ")}`,
            );
            await attached.abort();
        });

        it("an always file tool is not active while the session policy denies file tools", async () => {
            const fileCandidate: ToolCandidate = {
                name: "pdfMerge",
                summary: "file-capable extension tool",
                loading: "always",
                source: "extension",
                extensionName: "file-ext",
                load: async () => fakeTool("pdfMerge"),
            };
            const registry = new DefaultDeferredToolRegistry({ candidates: [fileCandidate] });

            const attached = await makeAttachedSession(registry, true);

            const activeNames = (await attached.toolController?.activeToolNames()) ?? [];
            assert.ok(
                !activeNames.includes("pdfMerge"),
                `a denied file tool must be hidden even when its definition loaded, got: ${activeNames.join(", ")}`,
            );
            await attached.abort();
        });

        it("an always candidate colliding with a resident tool name is dropped", async () => {
            const colliding: ToolCandidate = {
                name: "builtin-tool",
                summary: "colliding",
                loading: "always",
                source: "extension",
                extensionName: "collide-ext",
                load: async () => fakeTool("builtin-tool"),
            };
            const registry = new DefaultDeferredToolRegistry({ candidates: [colliding] });
            const attached = await makeAttachedSession(registry);
            const activeNames = (await attached.toolController?.activeToolNames()) ?? [];
            assert.equal(
                activeNames.filter((name) => name === "builtin-tool").length,
                1,
                `resident tool keeps its seat exactly once, got: ${activeNames.join(", ")}`,
            );
            await attached.abort();
        });

        it("re-attaching a session that persisted an always tool does not re-invoke its factory", async () => {
            // On the previous attach, addTools()/setTools() persists the full active
            // set (including the always tool) into the session branch as an
            // active_tools_change entry. A subsequent re-attach must not call the
            // always tool's factory a second time: for MCP-backed candidates this
            // would re-open the child process, and for any candidate whose load()
            // has side effects (connections, allocations, locks) it doubles the
            // cost of every restart.
            let loadCount = 0;
            const always: ToolCandidate = {
                name: "always-tool",
                summary: "always-tool",
                loading: "always",
                source: "builtin",
                load: async () => {
                    loadCount += 1;
                    return fakeTool("always-tool");
                },
            };
            const deferred: ToolCandidate = {
                name: "lazy-tool",
                summary: "lazy-tool",
                loading: "deferred",
                source: "builtin",
                load: async () => fakeTool("lazy-tool"),
            };
            const registry = new DefaultDeferredToolRegistry({ candidates: [always, deferred] });

            const session = await repo.create({ cwd: tmpDir }, harnessContext);
            const attachedOpts: AttachedSessionOptions = {
                session,
                models,
                model: stubModel,
                env,
                systemPrompt: "test prompt",
                tools: [...stubTools],
                resources: {},
                streamOptions: {},
                taskStore: {
                    getTaskState: () => ({ planMode: false, currentTask: undefined }),
                    setTaskState: () => {},
                } as unknown as TaskStore,
                planState: createPlanModeState(),
                tasksDir: tmpDir,
                attachmentsDir: tmpDir,
                toolRegistry: registry,
                sessionCwd: tmpDir as never,
                getToolContext: (): TacoToolContextBase => ({
                    env,
                    workspace: tmpDir as never,
                }),
                sessionKind: "main",
            };

            // First attach: load runs once for the always candidate. Then trigger
            // setTools via addTools so the session branch records an
            // active_tools_change entry containing "always-tool".
            const first = await AttachedSession.create(attachedOpts);
            await first.toolController?.addTools(["lazy-tool"]);
            await first.abort();
            assert.equal(loadCount, 1, "first attach must load the always candidate once");

            // Second attach against the same session branch. restoreTools reads
            // activeToolNames = [...,"always-tool",...]; without the fix, the
            // always block in attachedSession.ts would re-load it as well.
            const reloaded = await AttachedSession.create(attachedOpts);
            const activeNames = (await reloaded.toolController?.activeToolNames()) ?? [];
            assert.ok(
                activeNames.includes("always-tool"),
                `always-tool must remain active after re-attach, got: ${activeNames.join(", ")}`,
            );
            assert.equal(
                loadCount,
                2,
                "re-attach must load the always candidate exactly once more (not twice)",
            );
            await reloaded.abort();
        });

        it("re-attaches when a persisted deferred tool has become a resident tool", async () => {
            // A release can promote a deferred built-in into the resident set. The
            // old allowlist still names it, so restore must leave the resident
            // definition as the single owner instead of installing a duplicate.
            const registry = new DefaultDeferredToolRegistry({
                candidates: [makeToolCandidate("promoted-tool", "deferred")],
            });
            const session = await repo.create({ cwd: tmpDir }, harnessContext);
            const build = (tools: TacoTool[]) =>
                AttachedSession.create({
                    session,
                    models,
                    model: stubModel,
                    env,
                    systemPrompt: "test prompt",
                    tools,
                    resources: {},
                    streamOptions: {},
                    taskStore: {
                        getTaskState: () => ({ planMode: false, currentTask: undefined }),
                        setTaskState: () => {},
                    } as unknown as TaskStore,
                    planState: createPlanModeState(),
                    tasksDir: tmpDir,
                    attachmentsDir: tmpDir,
                    toolRegistry: registry,
                    sessionCwd: tmpDir as never,
                    getToolContext: (): TacoToolContextBase => ({
                        env,
                        workspace: tmpDir as never,
                    }),
                    sessionKind: "main",
                } as AttachedSessionOptions);

            const first = await build([fakeTool("builtin-tool")]);
            await first.toolController?.addTools(["promoted-tool"]);
            await first.abort();

            const reloaded = await build([fakeTool("builtin-tool"), fakeTool("promoted-tool")]);
            const active = (await reloaded.toolController?.activeToolNames()) ?? [];
            const installed = (await reloaded.toolController?.installedToolNames()) ?? [];
            assert.equal(active.filter((name) => name === "promoted-tool").length, 1);
            assert.equal(installed.filter((name) => name === "promoted-tool").length, 1);
            await reloaded.abort();
        });

        it("removes a persisted name whose candidate failed to load before prompting", async () => {
            // restoreTools can fail when an MCP server is unavailable. Keeping that
            // name active leaves pi with an allowlist entry that has no definition,
            // so every continuation fails before it reaches the provider with
            // configured_tools_unavailable. The name can still be loaded later from
            // the deferred catalog after the server recovers.
            let failLoad = true;
            const flaky: ToolCandidate = {
                name: "flaky-mcp-tool",
                summary: "flaky-mcp-tool",
                loading: "deferred",
                source: "mcp",
                load: async () => {
                    if (failLoad) throw new Error("mcp server down");
                    return fakeTool("flaky-mcp-tool");
                },
            };
            const registry = new DefaultDeferredToolRegistry({ candidates: [flaky] });
            const session = await repo.create({ cwd: tmpDir }, harnessContext);
            const faux = fauxProvider({ provider: "faux", tokensPerSecond: 0 } as never);
            faux.setResponses([fauxAssistantMessage([fauxText("ok")])] as never);
            const fauxModels = createModels();
            fauxModels.setProvider(faux.provider);
            const opts = {
                session,
                models: fauxModels,
                model: faux.getModel(),
                env,
                systemPrompt: "test prompt",
                tools: [fakeTool("builtin-tool")],
                resources: {},
                streamOptions: {},
                taskStore: {
                    getTaskState: () => ({ planMode: false, currentTask: undefined }),
                    setTaskState: () => {},
                } as unknown as TaskStore,
                planState: createPlanModeState(),
                tasksDir: tmpDir,
                attachmentsDir: tmpDir,
                toolRegistry: registry,
                sessionCwd: tmpDir as never,
                getToolContext: (): TacoToolContextBase => ({ env, workspace: tmpDir as never }),
                sessionKind: "main" as const,
            } as AttachedSessionOptions;

            // Load it successfully once so the name lands on the allowlist.
            failLoad = false;
            const first = await AttachedSession.create(opts);
            await first.toolController?.addTools(["flaky-mcp-tool"]);
            assert.ok(
                ((await first.toolController?.activeToolNames()) ?? []).includes("flaky-mcp-tool"),
                "precondition: the tool is on the persisted allowlist",
            );
            await first.abort();

            // Re-attach while the MCP server is down: the load throws, so the tool
            // is absent from the assembled set and must leave the active allowlist.
            failLoad = true;
            const reloaded = await AttachedSession.create(opts);
            assert.ok(
                !((await reloaded.toolController?.activeToolNames()) ?? []).includes(
                    "flaky-mcp-tool",
                ),
                "an unavailable definition must not remain active during a continuation",
            );
            await reloaded.prompt("hi");
            await reloaded.abort();

            // The name is not forgotten: the next attach retries it and restores
            // it once the server is back, without the model asking for it.
            failLoad = false;
            const recovered = await AttachedSession.create(opts);
            assert.ok(
                ((await recovered.toolController?.activeToolNames()) ?? []).includes(
                    "flaky-mcp-tool",
                ),
                "a pending name is retried and re-activated on recovery",
            );
            await recovered.abort();
        });

        it("continues after resident renames and MCP disappearance, then reloads MCP on recovery", async () => {
            const mcp: ToolCandidate = {
                name: "mcp__server__query",
                summary: "query",
                loading: "deferred",
                source: "mcp",
                load: async () => fakeTool("mcp__server__query"),
            };
            const withMcp = new DefaultDeferredToolRegistry({ candidates: [mcp] });
            const withoutMcp = new DefaultDeferredToolRegistry({ candidates: [] });
            const session = await repo.create({ cwd: tmpDir }, harnessContext);
            const faux = fauxProvider({ provider: "faux", tokensPerSecond: 0 } as never);
            faux.setResponses([
                fauxAssistantMessage([fauxText("after upgrade")]),
                fauxAssistantMessage([fauxText("after recovery")]),
            ] as never);
            const fauxModels = createModels();
            fauxModels.setProvider(faux.provider);
            const build = (tools: TacoTool[], toolRegistry: DefaultDeferredToolRegistry) =>
                AttachedSession.create({
                    session,
                    models: fauxModels,
                    model: faux.getModel(),
                    env,
                    systemPrompt: "test prompt",
                    tools,
                    resources: {},
                    streamOptions: {},
                    taskStore: {
                        getTaskState: () => ({ planMode: false, currentTask: undefined }),
                        setTaskState: () => {},
                    } as unknown as TaskStore,
                    planState: createPlanModeState(),
                    tasksDir: tmpDir,
                    attachmentsDir: tmpDir,
                    toolRegistry,
                    sessionCwd: tmpDir as never,
                    getToolContext: (): TacoToolContextBase => ({
                        env,
                        workspace: tmpDir as never,
                    }),
                    sessionKind: "main",
                } as AttachedSessionOptions);

            const beforeUpgrade = await build([fakeTool("legacyBuiltin")], withMcp);
            await beforeUpgrade.toolController?.addTools(["mcp__server__query"]);
            await beforeUpgrade.abort();

            // The release renames a resident tool and MCP discovery contributes no
            // candidates (for example, its server is offline). Neither stale name
            // may prevent the continued session from reaching the provider.
            const upgraded = await build([fakeTool("renamedBuiltin")], withoutMcp);
            const upgradedActive = (await upgraded.toolController?.activeToolNames()) ?? [];
            assert.ok(!upgradedActive.includes("legacyBuiltin"));
            assert.ok(!upgradedActive.includes("mcp__server__query"));
            assert.ok(upgradedActive.includes("renamedBuiltin"));
            await upgraded.prompt("continue");
            await upgraded.abort();

            // A later process discovers the same MCP tool again: the name kept on
            // the session is retried at attach, so it returns automatically.
            const recovered = await build([fakeTool("renamedBuiltin")], withMcp);
            const recoveredActive = (await recovered.toolController?.activeToolNames()) ?? [];
            assert.ok(recoveredActive.includes("mcp__server__query"));
            await recovered.prompt("continue again");
            await recovered.abort();
        });

        it("a policy-denied fs tool is not restored and the session still generates", async () => {
            // Written under an allow policy, the allowlist carries `pdfMerge`
            // across a restart into a process whose IM policy denies fs tools.
            // restoreTools must not load it (a loaded tool whose every call
            // refuses), and the attach-time prune must drop the name — pi fails
            // the whole generation with `configured_tools_unavailable` when an
            // active name has no definition, so the prompt below is the proof
            // that the session was not traded for a dead tool.
            const registry = new DefaultDeferredToolRegistry({
                candidates: [makeToolCandidate("pdfMerge", "deferred")],
            });
            const session = await repo.create({ cwd: tmpDir }, harnessContext);

            // The deferredTools fixtures have no registered provider; prompt()
            // needs one, so this test brings its own faux model.
            const faux = fauxProvider({ provider: "faux", tokensPerSecond: 0 } as never);
            faux.setResponses([fauxAssistantMessage([fauxText("ok")])] as never);
            const fauxModels = createModels();
            fauxModels.setProvider(faux.provider);

            let fsToolsDenied = false;
            const opts: AttachedSessionOptions = {
                session,
                models: fauxModels,
                model: faux.getModel(),
                env,
                systemPrompt: "test prompt",
                tools: [...stubTools],
                resources: {},
                streamOptions: {},
                taskStore: {
                    getTaskState: () => ({ planMode: false, currentTask: undefined }),
                    setTaskState: () => {},
                } as unknown as TaskStore,
                planState: createPlanModeState(),
                tasksDir: tmpDir,
                attachmentsDir: tmpDir,
                toolRegistry: registry,
                sessionCwd: tmpDir as never,
                getToolContext: (): TacoToolContextBase => ({
                    env,
                    workspace: tmpDir as never,
                    fsToolsDenied,
                }),
                sessionKind: "main",
            };

            // Under allow: the tool loads and its name is persisted.
            const first = await AttachedSession.create(opts);
            const added = await first.toolController?.addTools(["pdfMerge"]);
            assert.deepEqual(added?.added, ["pdfMerge"]);
            await first.abort();

            // The policy flips to deny between daemon runs.
            fsToolsDenied = true;
            const reloaded = await AttachedSession.create(opts);
            const installed = await reloaded.toolController?.installedToolNames();
            assert.ok(!installed?.includes("pdfMerge"), "a denied fs tool must not be restored");
            const activeNames = (await reloaded.toolController?.activeToolNames()) ?? [];
            assert.ok(
                !activeNames.includes("pdfMerge"),
                `the denied name must leave the allowlist, got: ${activeNames.join(", ")}`,
            );
            await reloaded.prompt("hi", undefined, undefined);
            await reloaded.abort();
        });

        it("revokes a loaded dynamic file tool on a policy flip and reactivates it after allow", async () => {
            const registry = new DefaultDeferredToolRegistry({
                candidates: [
                    makeToolCandidate("pdfMerge", "deferred"),
                    makeToolCandidate("pdfFields", "always"),
                ],
            });
            const session = await repo.create({ cwd: tmpDir }, harnessContext);
            const faux = fauxProvider({ provider: "faux", tokensPerSecond: 0 } as never);
            faux.setResponses([
                fauxAssistantMessage([fauxText("denied")]),
                fauxAssistantMessage([fauxText("allowed again")]),
                fauxAssistantMessage([fauxText("allowed")]),
            ] as never);
            const fauxModels = createModels();
            fauxModels.setProvider(faux.provider);
            let fsToolsDenied = false;
            const tools = [fakeTool("builtin-tool")];
            const attached = await AttachedSession.create({
                session,
                models: fauxModels,
                model: faux.getModel(),
                env,
                systemPrompt: "test prompt",
                tools,
                resources: {},
                streamOptions: {},
                taskStore: {
                    getTaskState: () => ({ planMode: false, currentTask: undefined }),
                    setTaskState: () => {},
                } as unknown as TaskStore,
                planState: createPlanModeState(),
                tasksDir: tmpDir,
                attachmentsDir: tmpDir,
                toolRegistry: registry,
                sessionCwd: tmpDir as never,
                getToolContext: (): TacoToolContextBase => ({
                    env,
                    workspace: tmpDir as never,
                    fsToolsDenied,
                }),
                sessionKind: "main",
                // Keep the workspace set unchanged: revoking the dynamic tool must
                // not depend on a resident-tool change triggering the refresher.
                refreshToolset: () => ({ tools, systemPrompt: "test prompt" }),
            } as AttachedSessionOptions);

            await attached.toolController?.addTools(["pdfMerge"]);
            fsToolsDenied = true;
            await attached.prompt("revoke");
            const deniedActive = (await attached.toolController?.activeToolNames()) ?? [];
            assert.ok(!deniedActive.includes("pdfMerge"));
            assert.ok(
                !deniedActive.includes("pdfFields"),
                "a permission revocation must hide an always-loaded file tool too",
            );

            fsToolsDenied = false;
            await attached.prompt("allow again");
            const allowedActive = (await attached.toolController?.activeToolNames()) ?? [];
            assert.ok(
                allowedActive.includes("pdfFields"),
                "an always tool must return automatically when the policy allows it",
            );
            assert.ok(
                !allowedActive.includes("pdfMerge"),
                "a deferred tool stays inactive until addTools explicitly reloads it",
            );

            const reactivated = await attached.toolController?.addTools(["pdfMerge"]);
            assert.deepEqual(reactivated?.added, ["pdfMerge"]);
            await attached.prompt("use again");
            assert.equal(
                ((await attached.toolController?.installedToolNames()) ?? []).filter(
                    (name) => name === "pdfMerge",
                ).length,
                1,
                "reactivation must reuse, not duplicate, the retained definition",
            );
            await attached.abort();
        });

        it("restores a static subagent file tool after a deny-allow cycle without a workspace refresh", async () => {
            const session = await repo.create({ cwd: tmpDir }, harnessContext);
            const faux = fauxProvider({ provider: "faux", tokensPerSecond: 0 } as never);
            faux.setResponses([
                fauxAssistantMessage([fauxText("denied")]),
                fauxAssistantMessage([fauxText("allowed")]),
            ] as never);
            const fauxModels = createModels();
            fauxModels.setProvider(faux.provider);
            let fsToolsDenied = false;
            const attached = await AttachedSession.create({
                session,
                models: fauxModels,
                model: faux.getModel(),
                env,
                systemPrompt: "test prompt",
                tools: [fakeTool("builtin-tool"), fakeTool("read")],
                resources: {},
                streamOptions: {},
                taskStore: {
                    getTaskState: () => ({ planMode: false, currentTask: undefined }),
                    setTaskState: () => {},
                } as unknown as TaskStore,
                planState: createPlanModeState(),
                tasksDir: tmpDir,
                attachmentsDir: tmpDir,
                toolRegistry: new DefaultDeferredToolRegistry({ candidates: [] }),
                sessionCwd: tmpDir as never,
                getToolContext: (): TacoToolContextBase => ({
                    env,
                    workspace: tmpDir as never,
                    fsToolsDenied,
                }),
                sessionKind: "subagent",
                // Subagents deliberately have no workspace refresher: their static
                // profile must not be replaced by the parent's workspace tools.
            } as AttachedSessionOptions);

            fsToolsDenied = true;
            await attached.prompt("revoke");
            assert.ok(!((await attached.toolController?.activeToolNames()) ?? []).includes("read"));

            fsToolsDenied = false;
            await attached.prompt("restore");
            assert.ok(
                ((await attached.toolController?.activeToolNames()) ?? []).includes("read"),
                "the retained static definition must be re-activated when policy allows it",
            );
            await attached.abort();
        });

        it("re-attach activates a workspace tool the persisted allowlist predates", async () => {
            // An IM policy flipped from deny to allow between two daemon runs: the
            // lane's allowlist was written under the old policy and survives the
            // restart, while the workspace now defines `read`. The per-turn
            // refresher sees no change inside the new process, so only the
            // attach-time alignment can make the tool callable — otherwise the
            // prompt offers it and pi answers `Tool "read" is unavailable`.
            const registry = new DefaultDeferredToolRegistry({ candidates: [] });
            const session = await repo.create({ cwd: tmpDir }, harnessContext);
            const build = (tools: TacoTool[]) =>
                AttachedSession.create({
                    session,
                    models,
                    model: stubModel,
                    env,
                    systemPrompt: "test prompt",
                    tools,
                    resources: {},
                    streamOptions: {},
                    taskStore: {
                        getTaskState: () => ({ planMode: false, currentTask: undefined }),
                        setTaskState: () => {},
                    } as unknown as TaskStore,
                    planState: createPlanModeState(),
                    tasksDir: tmpDir,
                    attachmentsDir: tmpDir,
                    toolRegistry: registry,
                    sessionCwd: tmpDir as never,
                    getToolContext: (): TacoToolContextBase => ({
                        env,
                        workspace: tmpDir as never,
                    }),
                    sessionKind: "main",
                } as AttachedSessionOptions);

            const first = await build([fakeTool("builtin-tool")]);
            assert.ok(
                !((await first.toolController?.activeToolNames()) ?? []).includes("read"),
                "precondition: the persisted allowlist lacks read",
            );
            await first.abort();

            const reloaded = await build([fakeTool("builtin-tool"), fakeTool("read")]);
            const active = (await reloaded.toolController?.activeToolNames()) ?? [];
            assert.ok(active.includes("read"), `read must be active, got: ${active.join(", ")}`);
            assert.ok(active.includes("builtin-tool"), "existing names must be kept");
            await reloaded.abort();
        });

        it("a turn converges the toolset and the system prompt together", async () => {
            // Convergence happens per turn rather than only at attach, so a policy
            // edited mid-conversation reaches the very next message.
            const registry = new DefaultDeferredToolRegistry({ candidates: [] });
            const session = await repo.create({ cwd: tmpDir }, harnessContext);

            let granted = false;
            let refreshCalls = 0;
            const baseTools = [fakeTool("builtin-tool")];
            const refreshToolset = () => {
                refreshCalls += 1;
                return granted
                    ? { tools: [...baseTools, fakeTool("shell")], systemPrompt: "with shell" }
                    : { tools: baseTools, systemPrompt: "test prompt" };
            };

            const attached = await AttachedSession.create({
                session,
                models,
                model: stubModel,
                env,
                systemPrompt: "test prompt",
                tools: baseTools,
                resources: {},
                streamOptions: {},
                taskStore: {
                    getTaskState: () => ({ planMode: false, currentTask: undefined }),
                    setTaskState: () => {},
                } as unknown as TaskStore,
                planState: createPlanModeState(),
                tasksDir: tmpDir,
                attachmentsDir: tmpDir,
                toolRegistry: registry,
                sessionCwd: tmpDir as never,
                getToolContext: (): TacoToolContextBase => ({ env, workspace: tmpDir as never }),
                sessionKind: "main",
                refreshToolset,
            } as AttachedSessionOptions);

            const before = await attached.toolController?.activeToolNames();
            assert.ok(!(before ?? []).includes("shell"), "precondition: shell not yet granted");

            // Grant the tool, then drive a turn. The stub model rejects, which is
            // fine: the refresh runs before the lane is prompted, so the tool state
            // is already installed by the time the run fails.
            granted = true;
            await attached.prompt("hello").catch(() => undefined);

            assert.ok(refreshCalls > 0, "a turn must consult the refresher");
            const after = await attached.toolController?.activeToolNames();
            assert.ok(
                (after ?? []).includes("shell"),
                `a tool granted between turns must become active, got: ${(after ?? []).join(", ")}`,
            );
            await attached.abort();
        });

        it("a refresh swaps the workspace subset without dropping the session's own tools", async () => {
            // The refresher returns only the workspace-level set, while the session
            // also holds tools this layer installed (addTools, always candidates).
            // Installing the refresher's set verbatim would strip them — so a policy
            // edit mid-conversation would cost the session its agent/skill/addTools
            // tools along with the permission it meant to change.
            const registry = new DefaultDeferredToolRegistry({
                candidates: [makeToolCandidate("always-tool", "always")],
            });
            const session = await repo.create({ cwd: tmpDir }, harnessContext);

            let granted = false;
            const baseTools = [fakeTool("builtin-tool")];
            const attached = await AttachedSession.create({
                session,
                models,
                model: stubModel,
                env,
                systemPrompt: "test prompt",
                tools: baseTools,
                resources: {},
                streamOptions: {},
                taskStore: {
                    getTaskState: () => ({ planMode: false, currentTask: undefined }),
                    setTaskState: () => {},
                } as unknown as TaskStore,
                planState: createPlanModeState(),
                tasksDir: tmpDir,
                attachmentsDir: tmpDir,
                toolRegistry: registry,
                sessionCwd: tmpDir as never,
                getToolContext: (): TacoToolContextBase => ({ env, workspace: tmpDir as never }),
                sessionKind: "main",
                refreshToolset: () =>
                    granted
                        ? { tools: [...baseTools, fakeTool("shell")], systemPrompt: "with shell" }
                        : { tools: baseTools, systemPrompt: "test prompt" },
            } as AttachedSessionOptions);

            const before = (await attached.toolController?.activeToolNames()) ?? [];
            assert.ok(before.includes("addTools"), "precondition: addTools is resident");
            assert.ok(before.includes("always-tool"), "precondition: always candidate is resident");

            granted = true;
            await attached.prompt("hello").catch(() => undefined);

            const after = (await attached.toolController?.activeToolNames()) ?? [];
            const installed = (await attached.toolController?.installedToolNames()) ?? [];
            assert.ok(
                after.includes("shell"),
                `granted tool must activate, got: ${after.join(", ")}`,
            );
            assert.ok(
                installed.includes("shell"),
                `granted tool must be defined, got: ${installed.join(", ")}`,
            );
            for (const name of ["addTools", "always-tool"]) {
                assert.ok(
                    installed.includes(name),
                    `${name} must survive the refresh, got: ${installed.join(", ")}`,
                );
                assert.ok(
                    after.includes(name),
                    `${name} must stay active, got: ${after.join(", ")}`,
                );
            }
            await attached.abort();
        });
    });
});
