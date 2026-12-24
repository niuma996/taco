import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { asSessionId, makeBotCwd } from "@taco-ai/protocol";
import { makeBotGroupSessionId } from "../../src/bots/botGroupPaths.ts";
import { botDir, botWorkspaceSubdir } from "../../src/bots/botPaths.ts";
import { resolveInstructions } from "../../src/config/instructions.ts";
import { resolveWorkspaceConfigSources } from "../../src/config/workspaceConfigSources.ts";
import { ProviderKeyStore } from "../../src/runtime/models/providerKeyStore.ts";
import { filterToolsForPolicy } from "../../src/runtime/toolAssembly.ts";
import { NullTransport } from "../../src/server/nullTransport.ts";
import { SidecarServer } from "../../src/server/server.ts";
import type { TacoTool } from "../../src/tools/index.ts";

function fakeTool(name: string): TacoTool {
    return {
        name,
        label: name,
        description: name,
        parameters: {} as TacoTool["parameters"],
        execute: async () => ({ content: [], details: undefined }),
    } as unknown as TacoTool;
}

describe("bot runtime assembly", () => {
    it("enforces 3-state fsTools, shell, and subagents in filterToolsForPolicy", () => {
        const tools = [
            "read",
            "grep",
            "glob",
            "write",
            "edit",
            "publishArtifact",
            "shell",
            "agent",
            "chatToAgent",
            "listAgentSessions",
            "memory",
        ].map(fakeTool);

        const readOnly = filterToolsForPolicy(tools, {
            fsTools: "read-only",
            shell: "deny",
            subagents: "deny",
        }).map((t) => t.name);

        assert.deepEqual(readOnly, ["read", "grep", "glob", "memory"]);

        const deniedAll = filterToolsForPolicy(tools, {
            fsTools: "deny",
            shell: "deny",
            subagents: "allow",
        }).map((t) => t.name);

        assert.deepEqual(deniedAll, ["agent", "chatToAgent", "listAgentSessions", "memory"]);
    });

    it("isolates bot AGENTS.md from global instructions when includeGlobalInstructions is false", () => {
        const tmp = mkdtempSync(join(tmpdir(), "taco-bot-instr-"));
        const prevHome = process.env.TACO_HOME;
        try {
            const fakeHome = join(tmp, "home");
            const botDir = join(fakeHome, "bots", "alpha");
            mkdirSync(botDir, { recursive: true });
            writeFileSync(join(fakeHome, "AGENTS.md"), "GLOBAL CODING INSTRUCTIONS");
            process.env.TACO_HOME = fakeHome;

            const isolated = resolveInstructions({
                cwd: botDir,
                sources: resolveWorkspaceConfigSources(botDir, botDir, undefined, {
                    includeGlobalInstructions: false,
                }),
            });
            assert.equal(isolated.blocks.length, 0);

            writeFileSync(join(botDir, "AGENTS.md"), "BOT ALPHA PERSONA");
            const withOwn = resolveInstructions({
                cwd: botDir,
                sources: resolveWorkspaceConfigSources(botDir, botDir, undefined, {
                    includeGlobalInstructions: false,
                }),
            });
            assert.equal(withOwn.blocks.length, 1);
            assert.match(withOwn.blocks[0]?.content ?? "", /BOT ALPHA PERSONA/);
        } finally {
            if (prevHome === undefined) delete process.env.TACO_HOME;
            else process.env.TACO_HOME = prevHome;
            rmSync(tmp, { recursive: true, force: true });
        }
    });

    it("builds a bot:// WorkspaceRuntime with own identity, live policy refresh, associated skills, and isolated memory", async () => {
        const tmp = mkdtempSync(join(tmpdir(), "taco-bot-rt-"));
        const prevHome = process.env.TACO_HOME;
        const fakeHome = join(tmp, "taco-home");
        const projectDir = join(tmp, "my-project");
        mkdirSync(join(projectDir, ".taco", "skills", "project-lint"), { recursive: true });
        writeFileSync(
            join(projectDir, ".taco", "skills", "project-lint", "SKILL.md"),
            "---\nname: project-lint\ndescription: Run project lint\n---\nRun lint.\n",
        );
        mkdirSync(fakeHome, { recursive: true });
        writeFileSync(join(fakeHome, "taco.json"), JSON.stringify({ productName: "GlobalTaco" }));
        writeFileSync(join(fakeHome, "AGENTS.md"), "GLOBAL DO NOT INHERIT");
        process.env.TACO_HOME = fakeHome;

        const server = new SidecarServer({
            providerKeyStore: new ProviderKeyStore({}),
        });
        await server.start(new NullTransport(), []);
        try {
            const createdA = await server.bots.create({
                name: "Spec Auditor",
                handle: "auditor",
                description: "Audits specs without editing files.",
                agentsMd: "# Spec Auditor\n\nAudit carefully.",
            });
            const createdB = await server.bots.create({
                name: "Builder Bot",
                handle: "builder",
            });

            const keyA = makeBotCwd(createdA.bot.id);
            const keyB = makeBotCwd(createdB.bot.id);

            await server.associations.set(
                { scope: "workspace", id: keyA },
                { entries: [{ path: projectDir, grants: { skills: true } }] },
            );

            const wsA = await server.ensureWorkspace(keyA);
            const wsB = await server.ensureWorkspace(keyB);

            assert.equal(wsA.scope.kind, "bot");
            assert.equal(wsA.workspaceKey, keyA);
            // Bot execution runs inside isolated `workspace/` subdir, protecting `bot.json` in `botDir`.
            assert.equal(wsA.executionCwd, botWorkspaceSubdir(createdA.bot.id, fakeHome));
            assert.equal(wsA.scope.projectRoot, botDir(createdA.bot.id, fakeHome));
            const initialTools = new Set(wsA.tools.map((t) => t.name));
            for (const name of [
                "botListPeers",
                "botSendMessage",
                "botUpdateSelf",
                // Spec Auditor has an associated project dir, so delegation is mounted.
                "botDelegateToWorkspace",
            ]) {
                assert.equal(initialTools.has(name), true, `expected tool ${name} on bot runtime`);
            }
            // Surface trimming: a bot with no group memberships never sees the
            // group-only tools.
            for (const name of ["groupNoReply", "botSendToGroup", "groupReadHistory"]) {
                assert.equal(initialTools.has(name), false, `unexpected tool ${name}`);
            }
            // groupNoReply must NOT appear on non-group (DM) toolsets.
            assert.equal(initialTools.has("groupNoReply"), false);

            // Group sessions (`bg-...`) get `groupNoReply` and strip interactive `askUser`.
            const dummyTaskState = {
                taskStore: { currentListId: null, lists: new Map() },
                planState: { active: false, currentSlug: null },
                tasksDir: "",
            };
            const buildToolsFor = (
                wsA as unknown as {
                    toolsBuilder: (
                        sid: ReturnType<typeof asSessionId>,
                        state: typeof dummyTaskState,
                    ) => { tools: TacoTool[] };
                }
            ).toolsBuilder;
            const groupTools = new Set(
                buildToolsFor(makeBotGroupSessionId(), dummyTaskState).tools.map((t) => t.name),
            );
            assert.equal(groupTools.has("groupNoReply"), true);
            assert.equal(groupTools.has("askUser"), false);

            const dmTools = new Set(
                buildToolsFor(asSessionId("dm-session-1"), dummyTaskState).tools.map((t) => t.name),
            );
            assert.equal(dmTools.has("groupNoReply"), false);
            assert.equal(dmTools.has("askUser"), true);

            assert.match(wsA.systemPrompt, /Spec Auditor/);
            assert.match(wsA.systemPrompt, /<bot_identity>/);
            assert.match(wsA.systemPrompt, /handle: @auditor/);
            assert.match(wsA.systemPrompt, /unattended_policy: /);
            assert.match(wsA.systemPrompt, /<group_conduct>/);
            assert.match(wsA.systemPrompt, /visible to all members/);
            assert.ok(!wsA.systemPrompt.includes("GlobalTaco"));
            assert.ok(wsA.parentInstructionsBlock.includes("Audit carefully."));
            assert.ok(!wsA.parentInstructionsBlock.includes("GLOBAL DO NOT INHERIT"));
            assert.ok(wsA.resources.skills?.some((s) => s.name === "project-lint"));
            assert.notEqual(wsA.resourceOwners.memory, wsB.resourceOwners.memory);

            // Toggling inheritGlobalInstructions hot-updates instructionDirs without recreating the runtime.
            assert.equal(
                wsA.configSources.instructionDirs.some((d) => d.label === "user-taco"),
                false,
            );
            await server.bots.update({
                botId: createdA.bot.id,
                inheritGlobalInstructions: true,
            });
            assert.equal(
                wsA.configSources.instructionDirs.some((d) => d.label === "user-taco"),
                true,
            );

            await server.bots.update({
                botId: createdA.bot.id,
                toolsPolicy: { fsTools: "read-only", subagents: "deny" },
            });
            const toolNames = new Set(wsA.tools.map((t) => t.name));
            assert.equal(toolNames.has("read"), true);
            assert.equal(toolNames.has("write"), false);
            assert.equal(toolNames.has("edit"), false);
            assert.equal(toolNames.has("publishArtifact"), false);
            assert.equal(toolNames.has("agent"), false);
            assert.equal(toolNames.has("chatToAgent"), false);

            // Global Master Bot auto-creates on first access and spans safe local workspaces,
            // while excluding sensitive TACO_HOME state directories.
            await server.ensureWorkspace(projectDir as never);
            const masterWs = await server.ensureWorkspace(makeBotCwd("master"));
            assert.equal(masterWs.scope.kind, "bot");
            assert.match(masterWs.systemPrompt, /role: master/);
            const masterRoots = masterWs.associatedRoots();
            assert.ok(masterRoots.includes(projectDir));
            assert.equal(masterRoots.includes(join(fakeHome, "bots")), false);
            assert.equal(masterRoots.includes(join(fakeHome, "bot-groups")), false);
            assert.equal(masterRoots.includes(join(fakeHome, "sessions", "im")), false);
        } finally {
            await server.stop();
            if (prevHome === undefined) delete process.env.TACO_HOME;
            else process.env.TACO_HOME = prevHome;
            rmSync(tmp, { recursive: true, force: true });
        }
    });
});
