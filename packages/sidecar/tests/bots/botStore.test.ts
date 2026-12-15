import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { makeBotCwd } from "@taco-ai/protocol";
import {
    botAgentsMdPath,
    botConfigPath,
    botDir,
    botSessionsRoot,
} from "../../src/bots/botPaths.ts";
import {
    BotConflictError,
    BotNotFoundError,
    BotStore,
    BotValidationError,
} from "../../src/bots/botStore.ts";
import { memoryProjectDir } from "../../src/workspace/storagePaths.ts";

describe("BotStore", () => {
    let home: string;
    let store: BotStore;

    beforeEach(() => {
        home = mkdtempSync(join(tmpdir(), "taco-botstore-"));
        store = new BotStore({ home });
    });

    afterEach(() => {
        rmSync(home, { recursive: true, force: true });
    });

    it("creates a bot with default AGENTS.md, workspace subdir, and isolated defaults", async () => {
        const created = await store.create({
            name: "Research Analyst",
            description: "Investigates technical questions.",
        });

        assert.equal(created.bot.id, "research-analyst");
        assert.equal(created.bot.handle, "research-analyst");
        assert.equal(created.bot.inheritGlobalInstructions, false);
        assert.equal(created.bot.inheritGlobalMemory, false);
        assert.deepEqual(created.bot.toolsPolicy, {
            fsTools: "allow",
            shell: "allow",
            subagents: "allow",
            unattendedPolicy: "read-only",
        });
        assert.match(created.agentsMd, /# Research Analyst/);
        assert.match(created.agentsMd, /Investigates technical questions\./);
        assert.equal(existsSync(botAgentsMdPath(created.bot.id, home)), true);
        assert.equal(existsSync(join(botDir(created.bot.id, home), "workspace")), true);
    });

    it("enforces case-insensitive handle uniqueness among active bots", async () => {
        await store.create({ name: "Reviewer", handle: "reviewer" });
        await assert.rejects(
            () => store.create({ name: "Other", handle: "REVIEWER" }),
            (err: unknown) => err instanceof BotConflictError,
        );
    });

    it("derives unique fallback ids/handles for non-ASCII or duplicate names", async () => {
        const first = await store.create({ name: "代码审查员" });
        const second = await store.create({ name: "代码审查员" });
        assert.notEqual(first.bot.id, second.bot.id);
        assert.notEqual(first.bot.handle, second.bot.handle);
        assert.equal(store.list().length, 2);
    });

    it("updates profile fields, clears nullable overrides, and updates AGENTS.md", async () => {
        const { bot } = await store.create({
            name: "Writer",
            avatar: "morph:orb:ink",
            model: { provider: "openai", modelId: "gpt-5" },
            thinkingLevel: "medium",
        });

        const updated = await store.update({
            botId: bot.id,
            name: "Senior Writer",
            avatar: null,
            model: null,
            thinkingLevel: null,
            toolsPolicy: { fsTools: "read-only" },
            agentsMd: "# Senior Writer\n\nWrite crisply.",
        });

        assert.equal(updated.bot.name, "Senior Writer");
        assert.equal(updated.bot.avatar, undefined);
        assert.equal(updated.bot.model, undefined);
        assert.equal(updated.bot.thinkingLevel, undefined);
        assert.deepEqual(updated.bot.toolsPolicy, {
            fsTools: "read-only",
            shell: "allow",
            subagents: "allow",
            unattendedPolicy: "read-only",
        });
        assert.equal(updated.agentsMd, "# Senior Writer\n\nWrite crisply.");
    });

    it("archives by default and purges managed, session, and memory dirs when purge=true", async () => {
        const { bot } = await store.create({ name: "Ops Bot", handle: "ops" });
        const sessionsDir = botSessionsRoot(bot.id, home);
        const memDir = memoryProjectDir(makeBotCwd(bot.id), home);
        mkdirSync(sessionsDir, { recursive: true });
        mkdirSync(memDir, { recursive: true });
        writeFileSync(join(memDir, "MEMORY.md"), "# Memory\n");

        const archived = await store.delete({ botId: bot.id });
        assert.deepEqual(archived, { botId: bot.id, deleted: true, purged: false });
        assert.equal(store.list().length, 0);
        assert.equal(store.list({ includeArchived: true }).length, 1);
        assert.equal(existsSync(botDir(bot.id, home)), true);

        // Archived handle may be reused by a new active bot.
        const replacement = await store.create({ name: "Ops Bot 2", handle: "ops" });
        assert.equal(replacement.bot.handle, "ops");

        const purged = await store.delete({ botId: bot.id, purge: true });
        assert.deepEqual(purged, { botId: bot.id, deleted: true, purged: true });
        assert.equal(existsSync(botDir(bot.id, home)), false);
        assert.equal(existsSync(sessionsDir), false);
        assert.equal(existsSync(memDir), false);
        assert.throws(() => store.get(bot.id), BotNotFoundError);
    });

    it("rejects empty names and malformed bot ids safely", async () => {
        await assert.rejects(
            () => store.create({ name: "   " }),
            (err: unknown) => err instanceof BotValidationError,
        );
        assert.equal(store.getProfileSync("../escape"), undefined);
    });

    it("ensures a unique global Master Bot pinned first and blocks archive/delete", async () => {
        await store.create({ name: "Worker", handle: "worker" });
        const master = store.ensureMasterSync();
        assert.equal(master.id, "master");
        assert.equal(master.isMaster, true);
        assert.equal(store.ensureMasterSync().id, "master");

        const listed = store.list();
        assert.equal(listed[0]?.id, "master");
        assert.equal(listed[0]?.isMaster, true);

        await assert.rejects(
            () => store.delete({ botId: "master", purge: true }),
            (err: unknown) => err instanceof BotValidationError,
        );
        await assert.rejects(
            () => store.update({ botId: "master", archived: true }),
            (err: unknown) => err instanceof BotValidationError,
        );
    });

    it("validates avatar values on create/update and upgrades legacy master crown smoothly", async () => {
        const created = await store.create({ name: "Morph Bot", avatar: "morph:orb:ink" });
        assert.equal(created.bot.avatar, "morph:orb:ink");

        // A short string is no longer a valid avatar — writing one is refused.
        await assert.rejects(
            () => store.update({ botId: created.bot.id, avatar: "crown" }),
            (err: unknown) => err instanceof BotValidationError,
        );

        const raster = await store.update({
            botId: created.bot.id,
            avatar: "data:image/png;base64,iVBORw0KGgo=",
        });
        assert.equal(raster.bot.avatar, "data:image/png;base64,iVBORw0KGgo=");

        await assert.rejects(
            () =>
                store.update({
                    botId: created.bot.id,
                    avatar: "data:image/svg+xml;base64,PHN2Zz4=",
                }),
            (err: unknown) => err instanceof BotValidationError,
        );
        await assert.rejects(
            () => store.create({ name: "Bad Avatar", avatar: "morph:bogus" }),
            (err: unknown) => err instanceof BotValidationError,
        );

        // An existing profile with a retired "crown" avatar still loads, and
        // the master upgrade replaces it.
        const master = store.ensureMasterSync();
        assert.equal(master.avatar, "morph:hexagon:amber");
        const masterPath = botConfigPath("master", home);
        const onDisk = JSON.parse(readFileSync(masterPath, "utf8"));
        writeFileSync(masterPath, JSON.stringify({ ...onDisk, avatar: "crown" }));
        const upgraded = store.ensureMasterSync();
        assert.equal(upgraded.avatar, "morph:hexagon:amber");

        await store.update({ botId: "master", avatar: "morph:orb:frost" });
        assert.equal(store.ensureMasterSync().avatar, "morph:orb:frost");
    });
});
