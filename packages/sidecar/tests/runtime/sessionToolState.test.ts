/**
 * SessionToolState: the shared queue every runtime tool-state change goes
 * through (dynamic loading, per-turn refresh, attach realignment), committing
 * tools, activeNames, and systemPrompt atomically in a single generation.
 */

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { DefaultDeferredToolRegistry } from "../../src/runtime/harness/deferredToolRegistry.ts";
import { DefaultSessionToolController } from "../../src/runtime/harness/sessionToolController.ts";
import {
    SessionToolState,
    type ToolStateChange,
} from "../../src/runtime/harness/sessionToolState.ts";
import {
    alignActiveTools,
    createToolsetRefresher,
} from "../../src/runtime/harness/toolsetRefresh.ts";
import type { TacoTool } from "../../src/tools/index.ts";
import { FakeToolCollection } from "../_helpers/fakeToolCollection.ts";

const fakeTool = (name: string): TacoTool =>
    ({
        name,
        label: name,
        description: name,
        parameters: {},
        async execute() {
            return { content: [], details: {} };
        },
    }) as unknown as TacoTool;

/** Records every atomic commit, and lets a test hold the queue at one commit. */
class RecordingCollection extends FakeToolCollection {
    commits: ToolStateChange[] = [];
    /** Every active name must have a definition at each commit — what pi checks per generation. */
    violations: string[][] = [];
    gate?: Promise<void>;

    override async commitConfiguration(change: ToolStateChange): Promise<void> {
        await this.gate;
        this.commits.push(change);
        await super.commitConfiguration(change);
        const missing = [...this.active].filter((n) => !this.tools.has(n));
        if (missing.length > 0) this.violations.push(missing);
    }
}

function registryOf(names: string[]) {
    return new DefaultDeferredToolRegistry({
        candidates: names.map((name) => ({
            name,
            summary: name,
            loading: "deferred" as const,
            source: "builtin" as const,
            load: async () => fakeTool(name),
        })),
    });
}

describe("SessionToolState", () => {
    it("a refresh queued behind addTools keeps the tool addTools installed", async () => {
        const target = new RecordingCollection([fakeTool("read")]);
        const state = new SessionToolState(target);
        const controller = new DefaultSessionToolController(registryOf(["pg"]));
        controller.bindHarness(state);

        let release!: () => void;
        target.gate = new Promise((r) => {
            release = r;
        });
        let workspace = [fakeTool("read")];
        const refresh = createToolsetRefresher({
            toolState: state,
            installed: { tools: workspace, systemPrompt: "p" },
            refresh: () => ({ tools: workspace, systemPrompt: "p" }),
        });
        workspace = [fakeTool("read"), fakeTool("shell")];

        const adding = controller.addTools(["pg"]);
        const refreshing = refresh();
        release();
        await Promise.all([adding, refreshing]);

        assert.deepEqual([...target.tools.keys()].sort(), ["pg", "read", "shell"]);
        assert.deepEqual([...target.active].sort(), ["pg", "read", "shell"]);
        assert.deepEqual(target.violations, []);
    });

    it("commits retirement of definition and allowlist in a single atomic call", async () => {
        const target = new RecordingCollection([fakeTool("read"), fakeTool("shell")]);
        const state = new SessionToolState(target);
        let workspace = [fakeTool("read"), fakeTool("shell")];
        const refresh = createToolsetRefresher({
            toolState: state,
            installed: { tools: workspace, systemPrompt: "p" },
            refresh: () => ({ tools: workspace, systemPrompt: "p" }),
        });
        workspace = [workspace[0]];
        await refresh();

        assert.equal(target.commits.length, 1);
        assert.deepEqual(
            target.commits[0]?.tools?.map((t) => t.name),
            ["read"],
        );
        assert.deepEqual(target.commits[0]?.activeNames, ["read"]);
        assert.deepEqual(target.violations, []);
    });

    it("writes nothing in the steady state", async () => {
        const target = new RecordingCollection([fakeTool("read")]);
        const state = new SessionToolState(target);
        const controller = new DefaultSessionToolController(registryOf(["pg"]));
        controller.bindHarness(state);
        const workspace = [fakeTool("read")];
        const refresh = createToolsetRefresher({
            toolState: state,
            installed: { tools: workspace, systemPrompt: "p" },
            refresh: () => ({ tools: workspace, systemPrompt: "p" }),
        });

        await controller.addTools(["pg"]);
        target.commits = [];
        await controller.addTools(["pg"]);
        await refresh();
        assert.equal(await alignActiveTools(state, ["read"]), false);

        assert.deepEqual(target.commits, []);
    });

    it("does not drop an unrelated stale name as a side effect of addTools", async () => {
        const target = new RecordingCollection([fakeTool("read")]);
        target.active.add("mcp-down");
        const state = new SessionToolState(target);
        const controller = new DefaultSessionToolController(registryOf(["pg"]));
        controller.bindHarness(state);

        await controller.addTools(["pg"]);
        assert.ok(
            target.active.has("mcp-down"),
            "attach/per-turn reconciliation owns pruning; an unrelated add must not rewrite it",
        );
    });

    it("a failed commit neither blocks the queue nor advances the refresh baseline", async () => {
        const target = new RecordingCollection([fakeTool("read")]);
        target.systemPrompt = "old";
        const state = new SessionToolState(target);
        let workspace = [fakeTool("read")];
        const refresh = createToolsetRefresher({
            toolState: state,
            installed: { tools: workspace, systemPrompt: "old" },
            refresh: () => ({ tools: workspace, systemPrompt: "new" }),
        });
        workspace = [fakeTool("read"), fakeTool("shell")];

        target.gate = Promise.reject(new Error("write failed"));
        target.gate.catch(() => {});
        await assert.rejects(refresh(), /write failed/);
        assert.equal(target.systemPrompt, "old", "the prompt must not move ahead of the tools");

        target.gate = undefined;
        await refresh();
        assert.ok(target.active.has("shell"), "the next turn retries and converges");
        assert.equal(target.systemPrompt, "new");
    });
});

describe("toolset refresher baseline", () => {
    const refresherOver = (
        state: SessionToolState,
        installed: TacoTool[],
        workspace: { tools: TacoTool[]; prompt: string },
        initialPrompt: string,
    ) =>
        createToolsetRefresher({
            toolState: state,
            installed: { tools: installed, systemPrompt: initialPrompt },
            refresh: () => ({ tools: workspace.tools, systemPrompt: workspace.prompt }),
        });

    it("a change between assembly and the first turn is applied atomically with the prompt", async () => {
        const installed = [fakeTool("read"), fakeTool("shell")];
        const target = new RecordingCollection(installed);
        target.systemPrompt = "with shell";
        const state = new SessionToolState(target);
        const workspace = { tools: [fakeTool("read")], prompt: "without shell" };
        const refresh = refresherOver(state, installed, workspace, "with shell");

        await refresh();
        assert.equal(target.commits.length, 1);
        assert.deepEqual([...target.active], ["read"]);
        assert.deepEqual([...target.tools.keys()], ["read"]);
        assert.equal(target.systemPrompt, "without shell");
    });

    it("a prompt rebuilt with the same tool names commits only systemPrompt", async () => {
        const installed = [fakeTool("read")];
        const target = new RecordingCollection(installed);
        target.systemPrompt = "stale";
        const state = new SessionToolState(target);
        const workspace = { tools: installed, prompt: "rebuilt" };
        await refresherOver(state, installed, workspace, "stale")();
        assert.equal(target.systemPrompt, "rebuilt");
        assert.equal(target.commits.length, 1);
        assert.equal(target.commits[0]?.tools, undefined);
        assert.equal(target.commits[0]?.activeNames, undefined);
    });

    it("overlapping refreshes retire against the state the previous one committed", async () => {
        const installed = [fakeTool("read")];
        const target = new RecordingCollection(installed);
        const state = new SessionToolState(target);
        const workspace = { tools: installed, prompt: "p" };
        const refresh = refresherOver(state, installed, workspace, "p");

        let release!: () => void;
        target.gate = new Promise((r) => {
            release = r;
        });
        workspace.tools = [fakeTool("read"), fakeTool("shell")];
        const first = refresh();
        await new Promise((r) => setImmediate(r));
        workspace.tools = [fakeTool("read"), fakeTool("write")];
        const second = refresh();
        release();
        await Promise.all([first, second]);

        assert.deepEqual([...target.tools.keys()].sort(), ["read", "write"]);
        assert.deepEqual([...target.active].sort(), ["read", "write"]);
    });
});
