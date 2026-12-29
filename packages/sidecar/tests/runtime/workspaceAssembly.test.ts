import { strict as assert } from "node:assert";
import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { asWorkspaceId } from "@taco-ai/protocol";
import type { AgentDefinition } from "../../src/agents/types.ts";
import type { ImWorkspacePolicy } from "../../src/channels/imWorkspacePolicy.ts";
import { saveGlobalConfig } from "../../src/config/config.ts";
import type { WorkspaceExtensionSet } from "../../src/extensions/index.ts";
import type { MemoryStore } from "../../src/memory/types.ts";
import { DefaultDeferredToolRegistry } from "../../src/runtime/harness/deferredToolRegistry.ts";
import type { NodeExecutionEnv } from "../../src/runtime/pi/node.ts";
import type { Api, Model } from "../../src/runtime/pi/types.ts";
import {
    createWorkspaceCommandPermissionResolver,
    createWorkspaceMemoryContext,
    createWorkspacePermissionBroker,
    createWorkspacePromptAssembly,
    createWorkspaceToolContext,
    probeGitEnvironmentAsync,
    registerExtensionTooling,
} from "../../src/runtime/workspaceAssembly.ts";
import type { TacoSkill } from "../../src/skills/tacoSkill.ts";
import { fileAccessOf, WorkspaceFileAccess } from "../../src/tools/fileAccess.ts";
import type { TacoTool } from "../../src/tools/index.ts";
import { useTempTacoHome } from "../_helpers/tempTacoHome.ts";

useTempTacoHome("workspace-assembly");

const tool = (name: string): TacoTool =>
    ({
        name,
        label: name,
        description: `${name} description`,
        parameters: {},
        async execute() {
            return { content: [{ type: "text", text: "" }], details: {} };
        },
    }) as unknown as TacoTool;

const policy = (fsTools: "allow" | "deny"): ImWorkspacePolicy =>
    ({
        tools: { fsTools, shell: "allow" },
        commands: { mode: "ask" },
    }) as ImWorkspacePolicy;

describe("workspaceAssembly", () => {
    let cwd: string;
    before(async () => {
        cwd = await mkdtemp(join(tmpdir(), "taco-workspace-assembly-"));
    });
    after(async () => {
        await rm(cwd, { recursive: true, force: true });
    });

    it("freezes startup inputs and renders only the supplied live catalog", () => {
        writeFileSync(join(cwd, ".gitignore"), "secret.txt\n");
        let tools = [tool("read")];
        let worktreeAvailable = false;
        let agents: AgentDefinition[] = [];
        let deferred = [{ name: "read", summary: "read files" }];
        const assembly = createWorkspacePromptAssembly({
            executionCwd: cwd,
            projectRoot: cwd,
            isIm: false,
            defaultModel: { provider: "faux", id: "initial" } as Model<Api>,
            systemPrompt: "<custom>base</custom>",
            extensions: {
                systemPromptContributors: () => [{ append: "<extension>base</extension>" }],
            } as unknown as WorkspaceExtensionSet,
            productName: "Taco",
            hideWorkspacePath: false,
            getTools: () => tools,
            getWorktreeAvailable: () => worktreeAvailable,
            getAgentCatalog: () => agents,
            getDeferredToolCatalog: () => deferred,
        });
        const skill = {
            name: "demo",
            description: "demo skill",
            filePath: join(cwd, "SKILL.md"),
            source: "user",
        } as TacoSkill;
        const initial = assembly.render([skill]);
        assert.match(initial, /<model_identity>faux\/initial<\/model_identity>/);
        assert.match(initial, /<custom>base<\/custom>/);
        assert.match(initial, /<extension>base<\/extension>/);
        assert.match(initial, /secret\.txt/);
        assert.match(initial, /<available_skills>/);
        assert.match(initial, /<summary>read files<\/summary>/);
        assert.doesNotMatch(initial, /<worktree_isolation>/);

        tools = [tool("read"), tool("shell")];
        worktreeAvailable = true;
        agents = [
            {
                agentType: "reader",
                description: "Read only",
                systemPrompt: "read",
                tools: ["read"],
                source: "user",
                filePath: join(cwd, "reader.md"),
            },
        ];
        deferred = [];
        const live = assembly.render([skill]);
        assert.match(live, /<worktree_isolation>/);
        assert.match(live, /<available_agents>/);
        assert.doesNotMatch(live, /<summary>read files<\/summary>/);
        assert.equal(assembly.modelIdentity, "faux/initial");
    });

    it("constructs a permission broker with the same composed live rules", async () => {
        saveGlobalConfig({
            commandPermissions: { mode: "ask", allow: ["echo user-rule"] },
        });
        const broker = createWorkspacePermissionBroker({
            getExtensions: () =>
                ({
                    commandPermissionRules: () => ["echo extension-rule"],
                }) as unknown as WorkspaceExtensionSet,
            resolveDisplayContext: async () => ({
                displaySessionId: "session",
                displayToolCallId: undefined,
            }),
            resolveImPolicy: () => undefined,
            executionCwd: cwd,
            resolveAssociatedRoots: () => [],
            hasApprover: () => false,
            refuseApprovals: false,
        });
        const approved = await broker.evaluateAndRequest({
            sessionId: "session",
            toolCallId: "call",
            command: "echo extension-rule",
        });
        assert.equal(approved.approved, true);
        broker.cleanupAll();
    });

    it("builds self-RPC and IM tool context from live policy", async () => {
        let currentPolicy = policy("allow");
        const requests: unknown[] = [];
        const context = createWorkspaceToolContext({
            env: { cwd } as NodeExecutionEnv,
            workspaceKey: cwd,
            imRouting: { channelId: "wechat", peerId: "u1", chatId: "c1" },
            dispatchRpc: async (request) => {
                requests.push(request);
                return { id: request.id, ok: true, result: {} };
            },
            resolveImPolicy: () => currentPolicy,
            worktreeStart: async () => ({}) as never,
        });
        const first = context();
        assert.equal(first.workspace, asWorkspaceId(cwd));
        assert.deepEqual(first.actor, {
            kind: "im",
            channelId: "wechat",
            peerId: "u1",
            chatId: "c1",
        });
        assert.equal(first.fsToolsDenied, undefined);
        await first.call?.("memory.upsert", asWorkspaceId("ignored"), {} as never);
        assert.equal(requests.length, 1);
        assert.equal((requests[0] as { method: string }).method, "memory.upsert");
        assert.match((requests[0] as { id: string }).id, /^self-/);
        currentPolicy = policy("deny");
        assert.equal(context().fsToolsDenied, true);
    });

    it("builds IDE actor from workspaceKey for bot:// virtual workspaces", () => {
        const context = createWorkspaceToolContext({
            env: { cwd: join(cwd, "bots", "bot-a", "workspace") } as NodeExecutionEnv,
            workspaceKey: "bot://bot-a",
            dispatchRpc: async (request) => ({ id: request.id, ok: true, result: {} }),
            resolveImPolicy: () => undefined,
        });
        const resolved = context();
        assert.equal(resolved.workspace, asWorkspaceId("bot://bot-a"));
        assert.deepEqual(resolved.actor, { kind: "ide", workspace: "bot://bot-a" });
    });

    it("composes extension candidates and their workspace-scoped file access declarations", () => {
        const fileAccess = new WorkspaceFileAccess();
        const registry = registerExtensionTooling({
            base: new DefaultDeferredToolRegistry({ candidates: [] }),
            fileAccess,
            extensions: {
                toolsWithSource: () => [
                    { name: "resident", tool: tool("resident"), fileAccess: { write: "out" } },
                ],
                toolCandidates: () => [
                    {
                        name: "lazy",
                        candidate: {
                            name: "lazy",
                            summary: "lazy summary",
                            loading: "deferred",
                            source: "builtin",
                            fileAccess: { write: "out" },
                            load: async () => tool("lazy"),
                        },
                    },
                ],
            } as unknown as WorkspaceExtensionSet,
        });
        assert.deepEqual(
            registry.listDeferred().map(({ name, extensionName, source }) => ({
                name,
                extensionName,
                source,
            })),
            [{ name: "lazy", extensionName: "lazy", source: "extension" }],
        );
        assert.deepEqual(fileAccessOf("lazy", fileAccess.resolver), { write: "out" });
    });

    it("re-reads global and extension command rules on every evaluation", () => {
        saveGlobalConfig({ commandPermissions: { mode: "ask", allow: ["user-rule"] } });
        const extensionRules = ["extension-rule"];
        const resolve = createWorkspaceCommandPermissionResolver(
            () =>
                ({
                    commandPermissionRules: () => extensionRules,
                }) as unknown as WorkspaceExtensionSet,
        );
        assert.deepEqual(resolve().allow, ["user-rule", "extension-rule"]);
        extensionRules.push("second-extension-rule");
        assert.deepEqual(resolve().allow, ["user-rule", "extension-rule", "second-extension-rule"]);
        saveGlobalConfig({ commandPermissions: { mode: "ask", allow: ["updated-user-rule"] } });
        assert.deepEqual(resolve().allow, [
            "updated-user-rule",
            "extension-rule",
            "second-extension-rule",
        ]);
    });

    it("uses live memory inputs for IM and passes local stores through", async () => {
        let memoryText = "first";
        let roots: string[] = [];
        let inherit = false;
        const store = {
            enabled: true,
            readMemory: () => memoryText,
            listTopics: () => [],
        } as unknown as MemoryStore;
        const layered = createWorkspaceMemoryContext({
            store,
            isIm: true,
            resolveAssociatedRoots: () => roots,
            inheritManagedGlobal: () => inherit,
            resolveManagedGlobalMemoryRoots: () => [],
        });
        assert.equal(await layered.buildMemoryBlock(), "first");
        memoryText = "second";
        roots = [cwd];
        inherit = true;
        assert.equal(await layered.buildMemoryBlock(), "second");
        assert.equal(
            createWorkspaceMemoryContext({
                store,
                isIm: false,
                resolveAssociatedRoots: () => [],
                inheritManagedGlobal: () => false,
                resolveManagedGlobalMemoryRoots: () => [],
            }),
            store,
        );
    });

    it("probes Git asynchronously and honors pre-probed gitEnvironment snapshots", async () => {
        const plain = await mkdtemp(join(tmpdir(), "taco-no-git-"));
        const repo = await mkdtemp(join(tmpdir(), "taco-with-git-"));
        try {
            const plainInfo = await probeGitEnvironmentAsync(plain);
            assert.equal(plainInfo.isGitRepository, false);

            execFileSync("git", ["-C", repo, "init", "--initial-branch=main"], { stdio: "pipe" });
            execFileSync(
                "git",
                [
                    "-C",
                    repo,
                    "-c",
                    "user.name=Test",
                    "-c",
                    "user.email=test@local",
                    "commit",
                    "--allow-empty",
                    "-m",
                    "init",
                ],
                { stdio: "pipe" },
            );
            const repoInfo = await probeGitEnvironmentAsync(repo);
            assert.equal(repoInfo.isGitRepository, true);
            assert.equal(repoInfo.currentBranch, "main");

            const assembly = createWorkspacePromptAssembly({
                executionCwd: plain,
                projectRoot: plain,
                isIm: false,
                productName: "Taco",
                hideWorkspacePath: false,
                gitEnvironment: {
                    isGitRepository: true,
                    currentBranch: "feat/async",
                    defaultBranch: "main",
                },
                getTools: () => [],
                getWorktreeAvailable: () => false,
                getAgentCatalog: () => [],
                getDeferredToolCatalog: () => [],
            });
            assert.equal(assembly.environmentContext.isGitRepository, true);
            assert.equal(assembly.environmentContext.currentBranch, "feat/async");
            assert.equal(assembly.environmentContext.defaultBranch, "main");
        } finally {
            await rm(plain, { recursive: true, force: true });
            await rm(repo, { recursive: true, force: true });
        }
    });
});
