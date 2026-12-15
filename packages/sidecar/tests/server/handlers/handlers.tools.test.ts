import { strict as assert } from "node:assert";
import { before, describe, it } from "node:test";
import type { ToolsListResult } from "@taco-ai/protocol";
import type { ImWorkspacePolicy } from "../../../src/channels/imWorkspacePolicy.ts";
import { DefaultDeferredToolRegistry } from "../../../src/runtime/harness/deferredToolRegistry.ts";
import { registerToolsHandlers } from "../../../src/server/handlers/tools.ts";
import type { TacoTool } from "../../../src/tools/index.ts";
import { callMethod } from "../../_helpers/handlerCall.ts";
import { createTestWorkspace } from "../../_helpers/testWorkspace.ts";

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

describe("tools.list", () => {
    before(() => registerToolsHandlers());

    it("skips a broken candidate without failing the whole listing", async () => {
        const toolRegistry = new DefaultDeferredToolRegistry({
            candidates: [
                {
                    name: "brokenExtensionTool",
                    summary: "broken",
                    loading: "deferred",
                    source: "extension",
                    extensionName: "broken-ext",
                    load: async () => {
                        throw new Error("broken candidate");
                    },
                },
                {
                    name: "workingExtensionTool",
                    summary: "working",
                    loading: "deferred",
                    source: "extension",
                    extensionName: "working-ext",
                    load: async () => fakeTool("workingExtensionTool"),
                },
            ],
        });
        const workspace = {
            tools: [],
            extensions: undefined,
            agents: [],
            sessionRegistry: { getListingTools: () => [] },
            toolRegistry,
        };

        const result = await callMethod<ToolsListResult>("tools.list", {
            server: {},
            params: { workspace: "/workspace" },
            workspace,
        });
        assert.ok(result.tools.some((tool) => tool.name === "workingExtensionTool"));
        assert.ok(!result.tools.some((tool) => tool.name === "brokenExtensionTool"));
    });

    it("annotates blocked tools and dimension notes per active tool policy", async () => {
        const workspace = {
            tools: [
                fakeTool("read"),
                fakeTool("write"),
                fakeTool("shell"),
                fakeTool("worktreeStart"),
            ],
            extensions: undefined,
            agents: [],
            scope: { kind: "im" },
            getToolPolicy: () => ({
                fsTools: "read-only" as const,
                shell: "deny" as const,
                subagents: "deny" as const,
            }),
            sessionRegistry: { getListingTools: () => [fakeTool("agent")] },
            toolRegistry: undefined,
        };

        const result = await callMethod<ToolsListResult>("tools.list", {
            server: {},
            params: { workspace: "im://slack/U1/C1" },
            workspace,
        });

        const byName = new Map(result.tools.map((tool) => [tool.name, tool]));
        assert.equal(byName.get("read")?.blocked, undefined);
        assert.equal(byName.get("write")?.blocked, true);
        assert.equal(byName.get("write")?.blockedReason, "policy:fs-read-only");
        assert.equal(byName.get("shell")?.blocked, true);
        assert.equal(byName.get("shell")?.blockedReason, "policy:shell-denied");
        assert.equal(byName.get("agent")?.blocked, true);
        assert.equal(byName.get("agent")?.blockedReason, "policy:subagents-denied");
        assert.equal(byName.get("agent")?.dimensionNote, "im-unregistered");
        assert.equal(byName.get("worktreeStart")?.dimensionNote, "workspace-only");
    });

    it("lists policy-denied built-in tools as blocked through the real assembly path", async () => {
        // The workspace is assembled for real, so the tool set the model
        // receives is the policy-filtered one — a denied built-in must still
        // be listed, marked blocked, or a restricted workspace looks like it
        // never had those tools.
        const { ws, cleanup } = createTestWorkspace({
            prefix: "tools-list-policy",
            resolveImPolicy: (): ImWorkspacePolicy => ({
                tools: { fsTools: "deny", shell: "deny" },
                commands: { mode: "ask" },
                executionDir: { mode: "shared" },
                memory: { inheritManagedGlobal: false },
            }),
        });
        try {
            const result = await callMethod<ToolsListResult>("tools.list", {
                server: {},
                params: { workspace: "/workspace" },
                workspace: ws,
            });

            const byName = new Map(result.tools.map((tool) => [tool.name, tool]));
            assert.equal(byName.get("write")?.blocked, true);
            assert.equal(byName.get("write")?.blockedReason, "policy:fs-denied");
            assert.equal(byName.get("read")?.blocked, true);
            assert.equal(byName.get("read")?.blockedReason, "policy:fs-denied");
            assert.equal(byName.get("shell")?.blocked, true);
            assert.equal(byName.get("shell")?.blockedReason, "policy:shell-denied");

            // The model still does not receive them.
            const installed = new Set(ws.tools.map((tool) => tool.name));
            assert.equal(installed.has("write"), false);
            assert.equal(installed.has("read"), false);
            assert.equal(installed.has("shell"), false);
            assert.equal(installed.has("askUser"), true);
        } finally {
            await cleanup();
        }
    });
});
