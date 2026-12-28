import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { asSessionId, asWorkspaceId, makeBotCwd } from "@taco-ai/protocol";
import { botGroupWorkspaceSubdir } from "../../src/bots/botGroupPaths.ts";
import { BotGroupStore } from "../../src/bots/botGroupStore.ts";
import { BotStore } from "../../src/bots/botStore.ts";
import { withBotTurnGovernance } from "../../src/bots/botTurnContext.ts";
import { ImWorkspacePolicyStore } from "../../src/channels/imWorkspacePolicyStore.ts";
import { ExtensionRegistry } from "../../src/extensions/registry.ts";
import { McpScope } from "../../src/mcp/mcpScope.ts";
import { ProviderKeyStore } from "../../src/runtime/models/providerKeyStore.ts";
import { WorkspaceFactory } from "../../src/server/workspaceFactory.ts";
import { withBotGroupTurnContext } from "../../src/tags/botGroupContext.ts";
import { useTempTacoHome } from "../_helpers/tempTacoHome.ts";

const tempHome = useTempTacoHome("workspace-factory");

test("a failed workspace wiring releases its MCP lease and extensions before retry", async (t) => {
    const cwd = asWorkspaceId(await mkdtemp(join(tmpdir(), "taco-workspace-factory-")));
    t.after(() => rm(cwd, { recursive: true, force: true }));
    const mcpScope = new McpScope();
    const acquire = mcpScope.acquire.bind(mcpScope);
    let releases = 0;
    t.mock.method(mcpScope, "acquire", (...args: Parameters<typeof acquire>) => {
        const lease = acquire(...args);
        return {
            provider: lease.provider,
            release: async () => {
                releases++;
                await lease.release();
            },
        };
    });
    const extensionRegistry = new ExtensionRegistry();
    let disposals = 0;
    extensionRegistry.addWorkspaceActivator("builtin", "test", () => ({
        disposers: [
            () => {
                disposals++;
            },
        ],
    }));
    let fail = true;
    const factory = new WorkspaceFactory({
        getDefaults: () => ({ memoryEnabled: false, mcpServers: [] }),
        providerKeyStore: new ProviderKeyStore({}),
        imPolicyStore: new ImWorkspacePolicyStore(),
        extensionRegistry,
        mcpScope,
        wirePush: () => {
            if (fail) throw new Error("wiring failed");
        },
    });
    await assert.rejects(factory.build(cwd), /wiring failed/);
    assert.deepEqual([releases, disposals], [1, 1]);
    fail = false;
    const runtime = await factory.build(cwd);
    try {
        assert.equal(runtime.scope.key, cwd);
    } finally {
        await runtime.dispose();
    }
    assert.deepEqual([releases, disposals], [2, 2]);
});

test("an MCP lease acquisition failure still disposes already-activated extensions", async (t) => {
    const cwd = asWorkspaceId(await mkdtemp(join(tmpdir(), "taco-workspace-factory-mcp-")));
    t.after(() => rm(cwd, { recursive: true, force: true }));
    const extensionRegistry = new ExtensionRegistry();
    let disposals = 0;
    extensionRegistry.addWorkspaceActivator("builtin", "test", () => ({
        disposers: [
            () => {
                disposals++;
            },
        ],
    }));
    const factory = new WorkspaceFactory({
        getDefaults: () => ({ memoryEnabled: false, mcpServers: [] }),
        providerKeyStore: new ProviderKeyStore({}),
        imPolicyStore: new ImWorkspacePolicyStore(),
        extensionRegistry,
        mcpScope: {
            acquire: () => {
                throw new Error("mcp lease failed");
            },
        },
        wirePush: () => {},
    });
    await assert.rejects(factory.build(cwd), /mcp lease failed/);
    assert.equal(disposals, 1);
});

test("bot associated roots include group shared workspaces scoped by turn, with live membership", async () => {
    const botStore = new BotStore();
    const bot = (
        await botStore.create({
            name: "A",
            handle: "a",
            toolsPolicy: {
                fsTools: "allow",
                shell: "allow",
                subagents: "allow",
                unattendedPolicy: "allow-scoped",
            },
        })
    ).bot;
    const groupStore = new BotGroupStore();
    const g1 = await groupStore.create({ name: "G1", memberBotIds: [bot.id] });
    const g2 = await groupStore.create({ name: "G2", memberBotIds: [bot.id] });
    const factory = new WorkspaceFactory({
        getDefaults: () => ({ memoryEnabled: false, mcpServers: [] }),
        providerKeyStore: new ProviderKeyStore({}),
        imPolicyStore: new ImWorkspacePolicyStore(),
        mcpScope: new McpScope(),
        wirePush: () => {},
        botSubsystems: {
            getProfileSync: (id) => (id === bot.id ? bot : undefined),
            createToolBridge: () => undefined as never,
            resolveMasterWorkspaceRoots: () => [],
            resolveBotGroupWorkspaceRoots: (botId) => groupStore.sharedWorkspaceRootsForBot(botId),
        },
    });
    const runtime = await factory.build(asWorkspaceId(makeBotCwd(bot.id)));
    const rootOf = (groupId: string) => resolve(botGroupWorkspaceSubdir(groupId, tempHome));
    try {
        // Desktop owner (no turn context) sees every group the bot belongs to.
        assert.deepEqual(
            [...runtime.associatedRoots()].sort(),
            [rootOf(g1.id), rootOf(g2.id)].sort(),
        );

        await withBotTurnGovernance(
            { origin: "bot-group", botId: bot.id, workTracked: false },
            () =>
                withBotGroupTurnContext(
                    {
                        groupId: g1.id,
                        groupName: "G1",
                        botId: bot.id,
                        attention: "mentioned",
                        relayDepth: 0,
                        relayLimit: 6,
                        members: [],
                    },
                    async () => {
                        assert.deepEqual(runtime.associatedRoots(), [rootOf(g1.id)]);
                    },
                ),
        );

        await withBotTurnGovernance(
            { origin: "im-bridge", botId: bot.id, workTracked: false },
            async () => {
                assert.deepEqual(runtime.associatedRoots(), []);
            },
        );

        // Membership changes apply on the next resolution without rebuilding.
        await groupStore.update({ groupId: g1.id, memberBotIds: ["bot-other"] });
        assert.deepEqual(runtime.associatedRoots(), [rootOf(g2.id)]);
        await groupStore.delete(g2.id);
        assert.deepEqual(runtime.associatedRoots(), []);
    } finally {
        await runtime.dispose();
    }
});

test("workspaceFactory wires beforeSessionEvent hydration ahead of attach, rename, and delete pushes", async (t) => {
    const cwd = asWorkspaceId(await mkdtemp(join(tmpdir(), "taco-workspace-factory-hydrate-")));
    const sessionsRoot = join(cwd, ".sessions");
    t.after(() => rm(cwd, { recursive: true, force: true }));
    const trace: string[] = [];
    const factory = new WorkspaceFactory({
        getDefaults: () => ({ memoryEnabled: false, mcpServers: [], sessionsRoot }),
        providerKeyStore: new ProviderKeyStore({}),
        imPolicyStore: new ImWorkspacePolicyStore(),
        mcpScope: new McpScope(),
        hydrateSessionEvents: async (workspace, sessionId) => {
            trace.push(`hydrate:${workspace}:${sessionId}`);
        },
        wirePush: (ws) => {
            ws.on("session.attached", (e: { sessionId: string }) =>
                trace.push(`attached:${e.sessionId}`),
            );
            ws.on("session.renamed", (e: { sessionId: string }) =>
                trace.push(`renamed:${e.sessionId}`),
            );
            ws.on("session.deleted", (e: { sessionId: string }) =>
                trace.push(`deleted:${e.sessionId}`),
            );
        },
    });
    const runtime = await factory.build(cwd);
    try {
        const sid = asSessionId("hydrate-root-test");
        await runtime.createSession(sid);
        await runtime.attach(sid);
        await runtime.renameSession(sid, "Renamed");
        await runtime.deleteSession(sid);
        assert.deepEqual(trace, [
            `hydrate:${cwd}:${sid}`,
            `attached:${sid}`,
            `hydrate:${cwd}:${sid}`,
            `renamed:${sid}`,
            `hydrate:${cwd}:${sid}`,
            `deleted:${sid}`,
        ]);
    } finally {
        await runtime.dispose();
    }
});
