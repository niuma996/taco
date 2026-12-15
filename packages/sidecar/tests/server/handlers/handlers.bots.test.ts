import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { ErrorCodes, makeBotCwd, PushMethods } from "@taco-ai/protocol";
import { ProviderKeyStore } from "../../../src/runtime/models/providerKeyStore.ts";
import { SidecarServer } from "../../../src/server/server.ts";
import { InMemoryTransport } from "../../_helpers/inMemoryTransport.ts";

describe("bots.* RPC handlers", () => {
    it("supports full CRUD, session creation on bot://, push notifications, and error mapping", async () => {
        const tmp = mkdtempSync(join(tmpdir(), "taco-bots-rpc-"));
        const prevHome = process.env.TACO_HOME;
        const fakeHome = join(tmp, "taco-home");
        mkdirSync(fakeHome, { recursive: true });
        process.env.TACO_HOME = fakeHome;

        const transport = new InMemoryTransport();
        const server = new SidecarServer({ providerKeyStore: new ProviderKeyStore({}) });
        await server.start(transport, []);
        try {
            const created = await server.dispatchRpc({
                id: "1",
                method: "bots.create",
                params: { name: "Release Pilot", handle: "pilot", description: "Tracks releases" },
            });
            assert.equal(created.ok, true, JSON.stringify(created));
            const botId = (created.result as { bot: { id: string } }).bot.id;
            const botWorkspace = makeBotCwd(botId);

            const dup = await server.dispatchRpc({
                id: "2",
                method: "bots.create",
                params: { name: "Dup", handle: "pilot" },
            });
            assert.equal(dup.ok, false);
            assert.equal(dup.error.code, ErrorCodes.IdConflict);

            const listed = await server.dispatchRpc({
                id: "3",
                method: "bots.list",
                params: {},
            });
            assert.equal(listed.ok, true);
            const listedBots = (
                listed.result as { bots: Array<{ id: string; isMaster?: boolean }> }
            ).bots;
            assert.equal(listedBots.length, 2);
            assert.equal(listedBots[0]?.id, "master");
            assert.equal(listedBots[0]?.isMaster, true);

            const deleteMaster = await server.dispatchRpc({
                id: "3b",
                method: "bots.delete",
                params: { botId: "master", purge: true },
            });
            assert.equal(deleteMaster.ok, false);
            assert.equal(deleteMaster.error.code, ErrorCodes.InvalidParams);

            const fetched = await server.dispatchRpc({
                id: "4",
                method: "bots.get",
                params: { botId },
            });
            assert.equal(fetched.ok, true);
            assert.equal((fetched.result as { bot: { handle: string } }).bot.handle, "pilot");

            const session = await server.dispatchRpc({
                id: "5",
                method: "session.create",
                params: { workspace: botWorkspace },
            });
            assert.equal(session.ok, true, JSON.stringify(session));

            const badCleanup = await server.dispatchRpc({
                id: "6",
                method: "workspace.cleanup",
                params: { cwd: botWorkspace },
            });
            assert.equal(badCleanup.ok, false);
            assert.equal(badCleanup.error.code, ErrorCodes.InvalidParams);

            const updated = await server.dispatchRpc({
                id: "7",
                method: "bots.update",
                params: { botId, name: "Release Captain" },
            });
            assert.equal(updated.ok, true);
            assert.equal((updated.result as { bot: { name: string } }).bot.name, "Release Captain");

            const purged = await server.dispatchRpc({
                id: "8",
                method: "bots.delete",
                params: { botId, purge: true },
            });
            assert.equal(purged.ok, true);
            assert.deepEqual(purged.result, { botId, deleted: true, purged: true });

            const missing = await server.dispatchRpc({
                id: "9",
                method: "bots.get",
                params: { botId },
            });
            assert.equal(missing.ok, false);
            assert.equal(missing.error.code, ErrorCodes.NotFound);

            const botPushes = transport.sent.filter(
                (frame) => "method" in frame && frame.method === PushMethods.BotsUpdated,
            );
            assert.equal(botPushes.length, 3);
        } finally {
            await server.stop();
            if (prevHome === undefined) delete process.env.TACO_HOME;
            else process.env.TACO_HOME = prevHome;
            rmSync(tmp, { recursive: true, force: true });
        }
    });

    it("supports botTemplates.* instantiation and botGroups.* lifecycle over RPC", async () => {
        const tmp = mkdtempSync(join(tmpdir(), "taco-botgroups-rpc-"));
        const prevHome = process.env.TACO_HOME;
        const fakeHome = join(tmp, "taco-home");
        mkdirSync(fakeHome, { recursive: true });
        process.env.TACO_HOME = fakeHome;

        const transport = new InMemoryTransport();
        const server = new SidecarServer({ providerKeyStore: new ProviderKeyStore({}) });
        await server.start(transport, []);
        try {
            const tplList = await server.dispatchRpc({
                id: "t1",
                method: "botTemplates.list",
                params: undefined,
            });
            assert.equal(tplList.ok, true);
            assert.ok(
                (tplList.result as { templates: Array<{ id: string }> }).templates.some(
                    (t) => t.id === "researcher",
                ),
            );

            const fromTpl = await server.dispatchRpc({
                id: "t2",
                method: "bots.create",
                params: { name: "Fact Checker", templateId: "researcher", handle: "checker" },
            });
            assert.equal(fromTpl.ok, true, JSON.stringify(fromTpl));
            const bot = (
                fromTpl.result as { bot: { id: string; toolsPolicy: { fsTools: string } } }
            ).bot;
            assert.equal(bot.toolsPolicy.fsTools, "read-only");

            const savedTpl = await server.dispatchRpc({
                id: "t3",
                method: "botTemplates.saveFromBot",
                params: { botId: bot.id, name: "Custom Checker" },
            });
            assert.equal(savedTpl.ok, true);
            const savedId = (savedTpl.result as { template: { id: string } }).template.id;

            const groupCreated = await server.dispatchRpc({
                id: "g1",
                method: "botGroups.create",
                params: { name: "Research Squad", memberBotIds: [bot.id], relayLimit: 3 },
            });
            assert.equal(groupCreated.ok, true);
            const groupId = (groupCreated.result as { group: { id: string } }).group.id;

            const listedGroups = await server.dispatchRpc({
                id: "g2",
                method: "botGroups.list",
                params: undefined,
            });
            assert.equal(listedGroups.ok, true);
            assert.equal((listedGroups.result as { groups: unknown[] }).groups.length, 1);

            const history = await server.dispatchRpc({
                id: "g3",
                method: "botGroups.history",
                params: { groupId },
            });
            assert.equal(history.ok, true);
            assert.deepEqual((history.result as { messages: unknown[] }).messages, []);

            const aborted = await server.dispatchRpc({
                id: "g4",
                method: "botGroups.abort",
                params: { groupId },
            });
            assert.equal(aborted.ok, true);

            const deletedGroup = await server.dispatchRpc({
                id: "g5",
                method: "botGroups.delete",
                params: { groupId },
            });
            assert.equal(deletedGroup.ok, true);

            const deletedTpl = await server.dispatchRpc({
                id: "t4",
                method: "botTemplates.delete",
                params: { templateId: savedId },
            });
            assert.equal(deletedTpl.ok, true);

            const groupPushes = transport.sent.filter(
                (frame) => "method" in frame && frame.method === PushMethods.BotGroupUpdated,
            );
            assert.equal(groupPushes.length, 2);
        } finally {
            await server.stop();
            if (prevHome === undefined) delete process.env.TACO_HOME;
            else process.env.TACO_HOME = prevHome;
            rmSync(tmp, { recursive: true, force: true });
        }
    });
});
