import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { BotGroupNotFoundError, BotGroupStore } from "../../src/bots/botGroupStore.ts";
import { botDir } from "../../src/bots/botPaths.ts";
import { BotStore } from "../../src/bots/botStore.ts";
import { BotTemplateStore, BotTemplateValidationError } from "../../src/bots/botTemplateStore.ts";

describe("botGroupStore", () => {
    describe("BotGroupStore", () => {
        let home: string;
        let store: BotGroupStore;

        beforeEach(() => {
            home = mkdtempSync(join(tmpdir(), "taco-groupstore-"));
            store = new BotGroupStore({ home });
        });

        afterEach(() => {
            rmSync(home, { recursive: true, force: true });
        });

        it("creates, updates, lists, and deletes groups with deduped members and default relayLimit", async () => {
            const group = await store.create({
                name: "Core Squad",
                memberBotIds: ["eng", "rev", "eng"],
            });
            assert.deepEqual(group.memberBotIds, ["eng", "rev"]);
            assert.equal(group.relayLimit, 4);
            assert.equal(store.listForBot("eng").length, 1);

            const updated = await store.update({ groupId: group.id, relayLimit: 6 });
            assert.equal(updated.relayLimit, 6);

            await store.delete(group.id);
            assert.throws(() => store.get(group.id), BotGroupNotFoundError);
        });

        it("appends JSONL messages, paginates history, and tracks per-member session & cursor", async () => {
            const group = await store.create({ name: "War Room", memberBotIds: ["eng", "rev"] });
            const m1 = await store.appendMessage({
                groupId: group.id,
                sender: { kind: "user", id: "user", name: "User" },
                content: "first",
                mentions: { all: false, botIds: [] },
                relayDepth: 0,
            });
            const m2 = await store.appendMessage({
                groupId: group.id,
                sender: { kind: "bot", id: "eng", name: "Eng", handle: "eng" },
                content: "second",
                mentions: { all: false, botIds: ["rev"] },
                relayDepth: 1,
            });
            const m3 = await store.appendMessage({
                groupId: group.id,
                sender: { kind: "bot", id: "rev", name: "Rev", handle: "rev" },
                content: "third",
                mentions: { all: false, botIds: [] },
                relayDepth: 2,
            });

            const page1 = store.readHistory(group.id, { limit: 2 });
            assert.deepEqual(
                page1.messages.map((m) => m.msgId),
                [m2.msgId, m3.msgId],
            );
            assert.equal(page1.hasMore, true);

            const page2 = store.readHistory(group.id, { beforeMsgId: m2.msgId, limit: 2 });
            assert.deepEqual(
                page2.messages.map((m) => m.msgId),
                [m1.msgId],
            );
            assert.equal(page2.hasMore, false);

            const state = await store.ensureMemberState(group.id, "eng");
            assert.ok(state.sessionId);
            assert.equal(store.sliceMessagesAfter(group.id, state.lastDeliveredMsgId).length, 3);
            await store.advanceMemberCursor(group.id, "eng", m2.msgId);
            const after = store.sliceMessagesAfter(group.id, m2.msgId);
            assert.deepEqual(
                after.map((m) => m.msgId),
                [m3.msgId],
            );
        });
    });
});

describe("botTemplateStore", () => {
    describe("BotTemplateStore", () => {
        let home: string;
        let botStore: BotStore;
        let templateStore: BotTemplateStore;

        beforeEach(() => {
            home = mkdtempSync(join(tmpdir(), "taco-bottpl-"));
            botStore = new BotStore({ home });
            templateStore = new BotTemplateStore({ home });
        });

        afterEach(() => {
            rmSync(home, { recursive: true, force: true });
        });

        it("lists built-in starter templates and refuses deleting built-ins", async () => {
            const list = templateStore.list();
            assert.ok(list.some((t) => t.id === "engineer" && t.source === "builtin"));
            assert.ok(
                list.some(
                    (t) => t.id === "researcher" && t.defaultToolsPolicy.fsTools === "read-only",
                ),
            );
            await assert.rejects(
                () => templateStore.delete("engineer"),
                (err: unknown) => err instanceof BotTemplateValidationError,
            );
        });

        it("aligns built-in template policies and keeps role boundaries in AGENTS.md", () => {
            const byId = new Map(templateStore.list().map((t) => [t.id, t]));
            assert.equal(byId.has("editor"), false);
            for (const id of ["general-assistant", "engineer"]) {
                assert.equal(byId.get(id)?.defaultToolsPolicy.unattendedPolicy, "allow-scoped");
            }
            assert.equal(byId.get("researcher")?.defaultToolsPolicy.unattendedPolicy, "read-only");
            assert.deepEqual(byId.get("copy-editor")?.defaultToolsPolicy, {
                fsTools: "read-only",
                shell: "deny",
                subagents: "deny",
                unattendedPolicy: "read-only",
            });
            for (const t of templateStore.list()) {
                if (t.source !== "builtin") continue;
                const { agentsMd } = templateStore.resolve(t.id);
                assert.equal(agentsMd.includes("groupNoReply"), false);
                assert.equal(agentsMd.includes("@all"), false);
            }
        });

        it("migrates a user template whose id collides with a built-in id", async () => {
            const colliding = join(home, "bot-templates", "copy-editor");
            mkdirSync(colliding, { recursive: true });
            writeFileSync(
                join(colliding, "template.json"),
                JSON.stringify({
                    id: "copy-editor",
                    name: "My Copy Editor",
                    description: "custom",
                }),
            );
            writeFileSync(join(colliding, "AGENTS.md"), "# My Copy Editor\n");

            const list = templateStore.list();
            const builtin = list.filter((t) => t.id === "copy-editor");
            assert.equal(builtin.length, 1);
            assert.equal(builtin[0]?.source, "builtin");
            const migrated = list.find((t) => t.source === "user" && t.name === "My Copy Editor");
            assert.ok(migrated, "user template remains visible after migration");
            assert.notEqual(migrated.id, "copy-editor");
            assert.ok(migrated.id.startsWith("copy-editor-user"));
            assert.equal(templateStore.resolve(migrated.id).agentsMd, "# My Copy Editor\n");
            const del = await templateStore.delete(migrated.id);
            assert.equal(del.deleted, true);
        });

        it("saves a bot with skills as a reusable template and imports a directory bundle", async () => {
            const { bot } = await botStore.create({
                name: "Security Reviewer",
                description: "Finds vulnerabilities.",
                toolsPolicy: { fsTools: "read-only", shell: "deny" },
                agentsMd: "# Security Reviewer\n\nAudit carefully.",
            });
            const skillDir = join(botDir(bot.id, home), ".taco", "skills", "sec-check");
            mkdirSync(skillDir, { recursive: true });
            writeFileSync(join(skillDir, "SKILL.md"), "---\nname: sec-check\n---\nCheck OWASP.\n");

            const saved = await templateStore.saveFromBot(botStore, { botId: bot.id });
            assert.equal(saved.source, "user");
            assert.equal(saved.hasSkills, true);
            assert.equal(saved.defaultToolsPolicy.fsTools, "read-only");

            const targetDir = mkdtempSync(join(tmpdir(), "taco-bot-target-"));
            try {
                const resolved = templateStore.resolve(saved.id);
                templateStore.applyAssetsToBotDir(resolved, targetDir);
                assert.equal(
                    existsSync(join(targetDir, ".taco", "skills", "sec-check", "SKILL.md")),
                    true,
                );
            } finally {
                rmSync(targetDir, { recursive: true, force: true });
            }

            // Import from an external folder
            const extDir = mkdtempSync(join(tmpdir(), "taco-ext-tpl-"));
            try {
                writeFileSync(join(extDir, "AGENTS.md"), "# Imported Persona\n");
                const imported = await templateStore.importDir({
                    dirPath: extDir,
                    name: "Imported Persona",
                });
                assert.equal(imported.name, "Imported Persona");
                assert.equal(templateStore.resolve(imported.id).agentsMd, "# Imported Persona\n");

                const deleted = await templateStore.delete(imported.id);
                assert.equal(deleted.deleted, true);

                // Single standalone .md file import
                const singleMd = join(extDir, "qa-specialist.md");
                writeFileSync(singleMd, "# QA Specialist\n\nVerify edge cases.\n");
                const importedFile = await templateStore.importDir({ dirPath: singleMd });
                assert.equal(importedFile.name, "qa-specialist");
                assert.equal(
                    templateStore.resolve(importedFile.id).agentsMd,
                    "# QA Specialist\n\nVerify edge cases.\n",
                );

                // Reject symlinks in imported templates
                const symlinkPath = join(extDir, "link.md");
                symlinkSync(singleMd, symlinkPath);
                await assert.rejects(
                    () => templateStore.importDir({ dirPath: symlinkPath }),
                    (err: unknown) => err instanceof BotTemplateValidationError,
                );
            } finally {
                rmSync(extDir, { recursive: true, force: true });
            }
        });
    });
});
