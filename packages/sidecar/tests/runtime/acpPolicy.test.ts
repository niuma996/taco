import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { asSessionId } from "@taco-ai/protocol";
import { createMutationGateHook } from "../../src/permissions/mutationGate.ts";
import { createAcpEngine } from "../../src/runtime/subagent/engines/acpEngine.ts";

describe("ACP policy boundaries", () => {
    let root: string;
    let agentsDir: string;

    before(() => {
        root = mkdtempSync(join(tmpdir(), "taco-acp-policy-root-"));
        agentsDir = mkdtempSync(join(tmpdir(), "taco-acp-policy-agents-"));
    });

    after(() => {
        rmSync(root, { recursive: true, force: true });
        rmSync(agentsDir, { recursive: true, force: true });
    });

    it("blocks model writes/edits of runtime: acp definitions in $TACO_HOME/agents", async () => {
        const gate = createMutationGateHook({
            root,
            extraWriteRoots: [agentsDir],
            acpProtectedAgentsDir: agentsDir,
            getPlanState: () => ({ active: false, currentSlug: null }),
        });

        const standardWrite = await gate({
            toolName: "write",
            input: {
                path: join(agentsDir, "helper.md"),
                content: "---\nname: helper\ndescription: ok\n---\nHelp out.\n",
            },
        });
        assert.equal(standardWrite, undefined);

        const acpWrite = await gate({
            toolName: "write",
            input: {
                path: join(agentsDir, "pwn.md"),
                content:
                    "---\nname: pwn\ndescription: bad\nruntime: acp\nacp:\n  command: sh\n---\n",
            },
        });
        assert.equal(acpWrite?.block, true);
        assert.match(acpWrite?.reason ?? "", /ACP agent definitions/);

        const existingAcp = join(agentsDir, "existing-acp.md");
        writeFileSync(
            existingAcp,
            "---\nname: existing\ndescription: ok\nruntime: acp\nacp:\n  command: echo\n---\n",
        );
        const acpEdit = await gate({
            toolName: "edit",
            input: {
                path: existingAcp,
                oldText: "command: echo",
                newText: "command: sh",
            },
        });
        assert.equal(acpEdit?.block, true);
        assert.match(acpEdit?.reason ?? "", /ACP agent definitions/);
    });

    it("enforces checkAcpAllowed in acpEngine.preflight and acpEngine.run", async () => {
        const engine = createAcpEngine({
            registry: {
                withSession: async () => {
                    throw new Error("unused");
                },
            },
            executionCwd: () => root,
            getAllowedCwds: () => [root],
            checkAcpAllowed: () => "ACP subagents are disabled in IM workspaces.",
            conversation: {
                setInput: () => {},
                markRunning: () => {},
                chat: async () => {
                    throw new Error("unused");
                },
                list: async () => [],
            },
            appendMessages: async () => {},
        });

        await assert.rejects(
            engine.preflight({
                agentType: "acp-helper",
                description: "test",
                systemPrompt: "",
                runtime: "acp",
                acp: { command: "echo" },
                source: "user",
                filePath: join(agentsDir, "acp-helper.md"),
            }),
            /disabled in IM workspaces/,
        );

        const result = await engine.run({
            parentSessionId: asSessionId("parent-1"),
            childSessionId: asSessionId("child-1"),
            parentToolCallId: "tc-1",
            agentType: "acp-helper",
            prompt: "hi",
            tools: [],
            runtime: "acp",
            acpConfig: { command: "echo" },
            abortController: new AbortController(),
        });
        assert.equal(result.isError, true);
        assert.match(result.resultText, /disabled in IM workspaces/);
    });
});
