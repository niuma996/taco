import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { botDir } from "../../src/bots/botPaths.ts";
import { BotStore } from "../../src/bots/botStore.ts";
import { BotTemplateStore, BotTemplateValidationError } from "../../src/bots/botTemplateStore.ts";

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
            list.some((t) => t.id === "researcher" && t.defaultToolsPolicy.fsTools === "read-only"),
        );
        await assert.rejects(
            () => templateStore.delete("engineer"),
            (err: unknown) => err instanceof BotTemplateValidationError,
        );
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
