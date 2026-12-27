/**
 * Small runtime helpers: the deferred-tool registry, IM tool filtering, and the
 * lane message queue.
 */

import { strict as assert } from "node:assert";
import { access, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { createModels } from "@earendil-works/pi-ai/compat";
import { fauxAssistantMessage, fauxProvider, fauxText } from "@earendil-works/pi-ai/providers/faux";
import type { AgentTool } from "@taco-ai/pi-harness";
import { asSessionId, type SessionId } from "@taco-ai/protocol";
import { Type } from "typebox";
import type { ImWorkspacePolicy } from "../../src/channels/imWorkspacePolicy.ts";
import type { WorkspaceExtensionSet } from "../../src/extensions/index.ts";
import { harnessContext } from "../../src/lib/harnessContext.ts";
import { PermissionBroker } from "../../src/permissions/permissionBroker.ts";
import { createPlanModeState, NoopPlanPushAdapter } from "../../src/plan/planMode.ts";
import {
    CompositeDeferredToolRegistry,
    DefaultDeferredToolRegistry,
    type DeferredToolRegistryOptions,
    type ToolCandidate,
} from "../../src/runtime/harness/deferredToolRegistry.ts";
import { cancelLaneQueued, enqueueLaneMessage } from "../../src/runtime/harness/laneQueue.ts";
import { NodeExecutionEnv } from "../../src/runtime/pi/node.ts";
import type { AgentLane } from "../../src/runtime/pi/types.ts";
import { AgentHarness, MemorySessionRepo } from "../../src/runtime/pi/values.ts";
import { MAIN_BRANCH } from "../../src/runtime/session/sessionBranch.ts";
import type { SessionTaskState } from "../../src/runtime/session/sessionTaskState.ts";
import {
    createWorkspaceToolBuilder,
    filterToolsForImPolicy,
    listVisibleDeferredTools,
} from "../../src/runtime/toolAssembly.ts";
import { addTask, createTaskList } from "../../src/tasks/taskMutations.ts";
import { NoopTaskPushAdapter } from "../../src/tasks/taskPushAdapter.ts";
import type { TaskStore } from "../../src/tasks/taskTypes.ts";
import { createTaskStore } from "../../src/tasks/taskTypes.ts";
import { WorkspaceFileAccess } from "../../src/tools/fileAccess.ts";
import type { TacoTool } from "../../src/tools/index.ts";
import { invokeTool } from "../_helpers/invokeTool.ts";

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

describe("deferredToolRegistry", () => {
    function candidate(
        name: string,
        opts: Partial<Omit<ToolCandidate, "name" | "load">> = {},
    ): ToolCandidate {
        return {
            name,
            summary: `summary:${name}`,
            loading: "deferred",
            source: "builtin",
            load: async () => fakeTool(name),
            ...opts,
        };
    }

    function makeRegistry(candidates: ToolCandidate[]): DefaultDeferredToolRegistry {
        return new DefaultDeferredToolRegistry({
            candidates,
        } satisfies DeferredToolRegistryOptions);
    }

    describe("DeferredToolRegistry", () => {
        it("listDeferred / listAlways filter by loading mode", () => {
            const registry = makeRegistry([
                candidate("git-status", { loading: "deferred" }),
                candidate("pg-query", { loading: "always" }),
            ]);
            assert.deepEqual(
                registry.listDeferred().map((c) => c.name),
                ["git-status"],
            );
            assert.deepEqual(
                registry.listAlways().map((c) => c.name),
                ["pg-query"],
            );
            assert.deepEqual(
                registry.listCandidates().map((c) => c.name),
                ["git-status", "pg-query"],
            );
        });

        it("listCandidates preserves registration order", () => {
            const registry = makeRegistry([candidate("b"), candidate("a"), candidate("c")]);
            assert.deepEqual(
                registry.listCandidates().map((c) => c.name),
                ["b", "a", "c"],
            );
        });

        it("load returns the tool for a known name", async () => {
            const registry = makeRegistry([candidate("git-status")]);
            const tool = await registry.load("git-status");
            assert.equal(tool?.name, "git-status");
        });

        it("load returns undefined for an unknown name", async () => {
            const registry = makeRegistry([candidate("git-status")]);
            assert.equal(await registry.load("nope"), undefined);
        });

        it("constructing with duplicate names throws", () => {
            assert.throws(
                () => makeRegistry([candidate("dup"), candidate("dup")]),
                /duplicate dynamic tool candidate name: dup/,
            );
        });

        it("load propagates factory errors", async () => {
            const registry = makeRegistry([
                {
                    name: "boom",
                    summary: "explodes",
                    loading: "deferred",
                    source: "builtin",
                    load: async () => {
                        throw new Error("load failed");
                    },
                },
            ]);
            await assert.rejects(() => registry.load("boom"), /load failed/);
        });
    });
});

describe("imToolFilter", () => {
    const DEFAULT_POLICY: ImWorkspacePolicy = {
        tools: { fsTools: "deny", shell: "deny" },
        commands: { mode: "ask" },
        executionDir: { mode: "shared" },
    };

    /** Fake tools covering both the fs/process group and unrelated tools. */
    function makeTools(withShellExtension: boolean): TacoTool[] {
        const names = [
            "read",
            "write",
            "edit",
            "grep",
            "glob",
            "shell",
            "agent",
            "skill",
            "todo_write",
            "memory",
            "ask_user",
        ];
        const tools = names.map(
            (name): TacoTool =>
                ({ name, execute: async () => ({ text: "" }) }) as unknown as TacoTool,
        );
        if (withShellExtension) {
            // An extension re-registering a same-named shell tool.
            tools.push({
                name: "shell",
                execute: async () => ({ text: "ext" }),
            } as unknown as TacoTool);
        }
        return tools;
    }

    function names(tools: TacoTool[]): string[] {
        return tools.map((t) => t.name);
    }

    describe("filterToolsForImPolicy", () => {
        it("default policy removes the six fs/process tools including an extension-supplied shell", () => {
            const out = filterToolsForImPolicy(makeTools(true), DEFAULT_POLICY);
            const n = names(out);
            for (const tool of ["read", "write", "edit", "grep", "glob", "shell"]) {
                assert.ok(!n.includes(tool), `expected ${tool} removed`);
            }
            for (const tool of ["agent", "skill", "todo_write", "memory", "ask_user"]) {
                assert.ok(n.includes(tool), `expected ${tool} kept`);
            }
        });

        it("shell allow keeps shell but still removes the five fs tools", () => {
            const policy: ImWorkspacePolicy = {
                tools: { fsTools: "deny", shell: "allow" },
                commands: { mode: "ask" },
                executionDir: { mode: "shared" },
            };
            const out = filterToolsForImPolicy(makeTools(true), policy);
            const n = names(out);
            assert.ok(n.includes("shell"));
            for (const tool of ["read", "write", "edit", "grep", "glob"]) {
                assert.ok(!n.includes(tool), `expected ${tool} removed`);
            }
        });

        it("fsTools read-only keeps read/grep/glob but removes write, edit, publishArtifact, and shell", () => {
            const policy: ImWorkspacePolicy = {
                tools: { fsTools: "read-only", shell: "deny" },
                commands: { mode: "ask" },
                executionDir: { mode: "shared" },
            };
            const tools = [...makeTools(false), { name: "publishArtifact" } as unknown as TacoTool];
            const out = filterToolsForImPolicy(tools, policy);
            const n = names(out);
            for (const tool of ["read", "grep", "glob"]) {
                assert.ok(n.includes(tool), `expected ${tool} kept`);
            }
            for (const tool of ["write", "edit", "publishArtifact", "shell"]) {
                assert.ok(!n.includes(tool), `expected ${tool} removed`);
            }
        });

        it("fsTools allow keeps the five fs tools but still removes shell", () => {
            const policy: ImWorkspacePolicy = {
                tools: { fsTools: "allow", shell: "deny" },
                commands: { mode: "ask" },
                executionDir: { mode: "shared" },
            };
            const out = filterToolsForImPolicy(makeTools(false), policy);
            const n = names(out);
            for (const tool of ["read", "write", "edit", "grep", "glob"]) {
                assert.ok(n.includes(tool), `expected ${tool} kept`);
            }
            assert.ok(!n.includes("shell"), "expected shell removed");
        });

        it("both allow keeps everything", () => {
            const policy: ImWorkspacePolicy = {
                tools: { fsTools: "allow", shell: "allow" },
                commands: { mode: "ask" },
                executionDir: { mode: "shared" },
            };
            const out = filterToolsForImPolicy(makeTools(false), policy);
            assert.equal(out.length, makeTools(false).length);
        });
    });

    // Kept import as a type-only reference so the AgentTool type is exercised
    // without pulling an unused import into the assertion helpers above.
    type _Unused = AgentTool;
});

describe("laneQueue", () => {
    type OperationKind = "run" | "compaction" | "navigation";

    interface RecordedEnqueue {
        method: "steer" | "followUp";
        text: string;
    }

    function makeLane(
        currentKind: OperationKind | null,
        opts: { entryId?: string; failWith?: unknown } = {},
    ): { lane: AgentLane; calls: RecordedEnqueue[] } {
        const calls: RecordedEnqueue[] = [];
        const write = async (method: "steer" | "followUp", text: string) => {
            if (currentKind !== "run")
                return { ok: true as const, value: { queued: false as const } };
            calls.push({ method, text });
            if (opts.failWith !== undefined) return { ok: false as const, error: opts.failWith };
            return {
                ok: true as const,
                value: { queued: true as const, entryId: opts.entryId ?? "entry-1" },
            };
        };
        const lane = {
            steerIfRunning: (text: string) => write("steer", text),
            followUpIfRunning: (text: string) => write("followUp", text),
        } as unknown as AgentLane;
        return { lane, calls };
    }

    describe("enqueueLaneMessage — only an active run consumes the queues", () => {
        it("run in flight → queued on the requested queue, echoing pi's entryId", async () => {
            for (const kind of ["steer", "followUp"] as const) {
                const { lane, calls } = makeLane("run", { entryId: "entry-42" });
                const result = await enqueueLaneMessage(lane, kind, "hello");
                assert.deepEqual(result, { mode: "queued", entryId: "entry-42" });
                assert.deepEqual(calls, [{ method: kind, text: "hello" }]);
            }
        });

        it("compaction in flight → idle, and nothing is written to the inbox", async () => {
            const { lane, calls } = makeLane("compaction");
            const result = await enqueueLaneMessage(lane, "steer", "hello");
            assert.deepEqual(result, { mode: "idle" });
            // The whole point: a compaction does not drain the steer queue, so
            // writing here would strand the message until the next prompt.
            assert.deepEqual(calls, []);
        });

        it("navigation in flight → idle (also does not drain the queues)", async () => {
            const { lane, calls } = makeLane("navigation");
            assert.deepEqual(await enqueueLaneMessage(lane, "steer", "hi"), { mode: "idle" });
            assert.deepEqual(calls, []);
        });

        it("lane idle → idle, so the caller can fall back to prompt", async () => {
            const { lane, calls } = makeLane(null);
            assert.deepEqual(await enqueueLaneMessage(lane, "followUp", "hi"), { mode: "idle" });
            assert.deepEqual(calls, []);
        });

        it("a rejected write surfaces as a throw, not a silent idle", async () => {
            const { lane } = makeLane("run", { failWith: new Error("lane closed") });
            await assert.rejects(() => enqueueLaneMessage(lane, "steer", "hello"));
        });
    });

    describe("cancelLaneQueued", () => {
        for (const kind of ["cancelled", "already_consumed", "not_found"] as const) {
            it(`passes through "${kind}" as a normal outcome`, async () => {
                const lane = {
                    cancelQueued: async () => ({ ok: true as const, value: { kind } }),
                } as unknown as AgentLane;
                assert.equal(await cancelLaneQueued(lane, "entry-1"), kind);
            });
        }

        it("a rejected cancel surfaces as a throw", async () => {
            const lane = {
                cancelQueued: async () => ({ ok: false as const, error: new Error("closed") }),
            } as unknown as AgentLane;
            await assert.rejects(() => cancelLaneQueued(lane, "entry-1"));
        });
    });

    describe("enqueueLaneMessage — real AgentLane concurrency", () => {
        it("returns idle when idle, queues steer during active tool run, and returns idle during compaction", async () => {
            let releaseTool!: () => void;
            let enteredTool!: () => void;
            const toolEntered = new Promise<void>((r) => {
                enteredTool = r;
            });
            const toolGate = new Promise<void>((r) => {
                releaseTool = r;
            });
            let releaseCompact!: () => void;
            let enteredCompact!: () => void;
            const compactEntered = new Promise<void>((r) => {
                enteredCompact = r;
            });
            const compactGate = new Promise<void>((r) => {
                releaseCompact = r;
            });

            const pauseTool = {
                name: "pause",
                label: "pause",
                description: "blocks until released",
                parameters: Type.Object({}),
                execute: async () => {
                    enteredTool();
                    await toolGate;
                    return { content: [{ type: "text" as const, text: "ok" }], details: {} };
                },
            };
            const faux = fauxProvider({ provider: "faux", tokensPerSecond: 0 } as never);
            faux.setResponses([
                fauxAssistantMessage([
                    { type: "toolCall", id: "tc-p", name: "pause", arguments: {} },
                ]),
                fauxAssistantMessage([fauxText("after steer")]),
            ] as never);
            const models = createModels();
            models.setProvider(faux.provider);

            const repo = new MemorySessionRepo();
            const session = await repo.create({}, harnessContext);
            const { harness } = await AgentHarness.create(
                {
                    session,
                    models,
                    model: faux.getModel(),
                    thinkingLevel: "off",
                    systemPrompt: "test",
                    tools: [pauseTool] as never,
                    resources: {},
                },
                harnessContext,
            );
            harness.hooks.on("before_compaction", async () => {
                enteredCompact();
                await compactGate;
                return { decline: true as const };
            });

            let runPromise: Promise<unknown> | undefined;
            let compactPromise: Promise<unknown> | undefined;
            try {
                const lane = await harness.lane(MAIN_BRANCH, { createAt: null }, harnessContext);

                // 1) Idle lane -> idle
                assert.deepEqual(await enqueueLaneMessage(lane, "steer", "early"), {
                    mode: "idle",
                });

                // 2) Active run blocked in tool -> queued
                runPromise = lane.prompt("go", undefined, harnessContext);
                await toolEntered;
                const queued = await enqueueLaneMessage(lane, "steer", "redirect");
                assert.equal(queued.mode, "queued");
                releaseTool();
                await runPromise;
                runPromise = undefined;

                // 3) Compaction occupying lane -> idle and leaves queue empty
                compactPromise = lane.compact(undefined, harnessContext);
                await compactEntered;
                assert.deepEqual(await enqueueLaneMessage(lane, "steer", "during-compact"), {
                    mode: "idle",
                });
                const watch = await lane.watch(harnessContext);
                try {
                    assert.equal(watch.snapshot.queues.length, 0);
                } finally {
                    watch.unsubscribe();
                }
                releaseCompact();
                await compactPromise;
                compactPromise = undefined;
            } finally {
                releaseTool();
                releaseCompact();
                await runPromise?.catch(() => undefined);
                await compactPromise?.catch(() => undefined);
                await harness.close(harnessContext);
                await session.close(harnessContext);
            }
        });
    });
});

describe("DefaultDeferredToolRegistry.prepare", () => {
    const dynamic = (name: string) => ({
        name,
        summary: name,
        loading: "deferred" as const,
        source: "mcp" as const,
        load: async () => fakeTool(name),
    });

    it("installs nothing and stays retryable when a dynamic candidate collides", async () => {
        let attempt = 0;
        const registry = new DefaultDeferredToolRegistry({
            candidates: [dynamic("taken")],
            prepare: async () =>
                attempt++ === 0 ? [dynamic("fresh"), dynamic("taken")] : [dynamic("fresh")],
        });

        await assert.rejects(registry.prepare(), /duplicate dynamic tool candidate name: taken/);
        assert.deepEqual(
            registry.listDeferred().map((c) => c.name),
            ["taken"],
        );

        await registry.prepare();
        assert.deepEqual(
            registry.listDeferred().map((c) => c.name),
            ["taken", "fresh"],
        );
    });
});

describe("CompositeDeferredToolRegistry", () => {
    it("keeps builtin and first extension candidates when constructor names collide", () => {
        const candidate = (
            name: string,
            source: "builtin" | "extension",
            extensionName?: string,
        ) => ({
            name,
            summary: name,
            loading: "deferred" as const,
            source,
            extensionName,
            load: async () => fakeTool(name),
        });
        const base = new DefaultDeferredToolRegistry({
            candidates: [candidate("shared", "builtin")],
        });
        const registry = new CompositeDeferredToolRegistry(base, [
            candidate("shared", "extension", "shadow-builtin"),
            candidate("unique", "extension", "first-owner"),
            candidate("unique", "extension", "second-owner"),
        ]);
        assert.deepEqual(
            registry
                .listCandidates()
                .map((entry) => [entry.name, entry.source, entry.extensionName]),
            [
                ["shared", "builtin", undefined],
                ["unique", "extension", "first-owner"],
            ],
        );
    });

    it("keeps the dynamic base candidate and skips an extension collision", async () => {
        const dynamic = {
            name: "shared",
            summary: "shared",
            loading: "deferred" as const,
            source: "mcp" as const,
            load: async () => fakeTool("shared"),
        };
        const base = new DefaultDeferredToolRegistry({
            candidates: [],
            prepare: async () => [dynamic],
        });
        const registry = new CompositeDeferredToolRegistry(base, [
            { ...dynamic, source: "extension", extensionName: "collision-fixture" },
        ]);
        await registry.prepare();
        assert.deepEqual(
            registry.listCandidates().map((candidate) => candidate.source),
            ["mcp"],
        );
    });
});

describe("workspace tool assembly", () => {
    const toolNames = (tools: TacoTool[]) => tools.map((tool) => tool.name);
    const sessionId = asSessionId("session");
    const taskState: SessionTaskState = {
        taskStore: createTaskStore(sessionId),
        planState: createPlanModeState(),
        tasksDir: "/workspace/.tasks",
    };
    const options = {
        executionCwd: "/workspace",
        taskAdapter: new NoopTaskPushAdapter(),
        planAdapter: new NoopPlanPushAdapter(),
        permissionBroker: new PermissionBroker(() => ({ mode: "ask" })),
        resolveImPolicy: () => undefined,
        isWorktreeAvailable: () => false,
    };

    it("binds default task tools to the supplied store, directory and session", async () => {
        const root = await mkdtemp(join(tmpdir(), "taco-default-tool-assembly-"));
        try {
            const store = createTaskStore(sessionId);
            createTaskList(store, "seed-list", "Seeded");
            addTask(store, "seed-list", {
                content: "Read the bound store",
                status: "pending",
                activeForm: "Reading the bound store",
            });
            store.currentListId = "seed-list";
            const tasksDir = join(root, "session-tasks");
            const published: { sessionId: SessionId; store: TaskStore }[] = [];
            const build = createWorkspaceToolBuilder({
                ...options,
                executionCwd: root,
                taskAdapter: {
                    publishTasksUpdated(_cwd, publishedSession, publishedStore) {
                        published.push({ sessionId: publishedSession, store: publishedStore });
                    },
                },
            });
            const state: SessionTaskState = {
                taskStore: store,
                planState: createPlanModeState(),
                tasksDir,
            };
            const { tools } = build(sessionId, state);
            assert.deepEqual(
                toolNames(tools),
                [
                    "askUser",
                    "edit",
                    "glob",
                    "grep",
                    "jobsCreate",
                    "jobsDelete",
                    "jobsGet",
                    "jobsList",
                    "jobsRunNow",
                    "jobsUpdate",
                    "memory",
                    "planEnter",
                    "planExit",
                    "read",
                    "shell",
                    "taskCreate",
                    "taskList",
                    "taskUpdate",
                    "todoWrite",
                    "write",
                ].sort((a, b) => a.localeCompare(b)),
            );
            const taskList = tools.find((tool) => tool.name === "taskList");
            assert.ok(taskList);
            const listed = await invokeTool(
                taskList,
                {},
                {
                    env: new NodeExecutionEnv({ cwd: root }),
                },
            );
            const listingText = listed.content
                .flatMap((block) => (block.type === "text" ? [block.text] : []))
                .join("\n");
            assert.match(listingText, /Active list "Seeded"/);
            assert.match(listingText, /Read the bound store/);

            const todoWrite = tools.find((tool) => tool.name === "todoWrite");
            assert.ok(todoWrite);
            await invokeTool(
                todoWrite,
                {
                    todos: [
                        {
                            content: "Bound task",
                            status: "pending",
                            activeForm: "Binding task",
                        },
                    ],
                },
                { env: new NodeExecutionEnv({ cwd: root }) },
            );
            assert.equal(published.length, 1);
            assert.equal(published[0]?.sessionId, sessionId);
            assert.equal(published[0]?.store, store);
            await access(join(tasksDir, "seed-list.json"));
        } finally {
            await rm(root, { recursive: true, force: true });
        }
    });

    it("builds each session with current policy and worktree state", () => {
        let currentPolicy: ImWorkspacePolicy | undefined;
        let worktreeAvailable = false;
        const build = createWorkspaceToolBuilder({
            ...options,
            tools: [fakeTool("read")],
            extensions: {
                toolsWithSource: () => [{ name: "fixture", tool: fakeTool("extension_tool") }],
            } as unknown as WorkspaceExtensionSet,
            resolveImPolicy: () => currentPolicy,
            isWorktreeAvailable: () => worktreeAvailable,
        });
        assert.deepEqual(toolNames(build(sessionId, taskState).tools), ["extension_tool", "read"]);
        worktreeAvailable = true;
        assert.ok(toolNames(build(sessionId, taskState).tools).includes("worktreeStart"));
        currentPolicy = {
            tools: { fsTools: "deny", shell: "deny" },
            commands: { mode: "ask" },
        } as ImWorkspacePolicy;
        assert.ok(!toolNames(build(sessionId, taskState).tools).includes("read"));
    });

    it("records worktreeStart as a resident tool so deferred candidates cannot shadow its metadata", () => {
        const fileAccess = new WorkspaceFileAccess();
        fileAccess.setCandidateAccess("worktreeStart", { write: "path" });
        const build = createWorkspaceToolBuilder({
            ...options,
            tools: [fakeTool("read")],
            fileAccess,
            resolveImPolicy: () => undefined,
            isWorktreeAvailable: () => true,
        });
        assert.ok(toolNames(build(sessionId, taskState).tools).includes("worktreeStart"));
        assert.equal(fileAccess.resolve("worktreeStart"), undefined);
    });

    it("shares live deferred filtering between main and subagent prompt callers", () => {
        let currentPolicy: ImWorkspacePolicy | undefined;
        const registry = new DefaultDeferredToolRegistry({
            candidates: [
                {
                    name: "read",
                    summary: "read files",
                    loading: "deferred",
                    source: "mcp",
                    load: async () => fakeTool("read"),
                },
                {
                    name: "other",
                    summary: "other",
                    loading: "deferred",
                    source: "mcp",
                    load: async () => fakeTool("other"),
                },
            ],
        });
        const readCatalog = () => listVisibleDeferredTools(registry, () => currentPolicy);
        assert.deepEqual(readCatalog(), [
            { name: "read", summary: "read files" },
            { name: "other", summary: "other" },
        ]);
        currentPolicy = {
            tools: { fsTools: "deny", shell: "allow" },
            commands: { mode: "ask" },
        } as ImWorkspacePolicy;
        assert.deepEqual(readCatalog(), [{ name: "other", summary: "other" }]);
    });
});
