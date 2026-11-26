/**
 * PDF editing is an official plugin, not a core deferred tool.
 *
 * Reading stays in the built-in `read` tool. Disabling the plugin must remove
 * merge/split/fill/fields without removing PDF reading, and listing the tools
 * must not evaluate the editing engine.
 */

import { strict as assert } from "node:assert";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { activateExtensions } from "../../src/extensions/activation.ts";
import { BUILTIN_EXTENSIONS } from "../../src/extensions/builtin/manifest.ts";
import { ExtensionRegistry, registerBuiltinExtensions } from "../../src/extensions/registry.ts";
import { parseYamlFrontmatter } from "../../src/skills/skillFrontmatter.ts";
import { builtinToolCandidates } from "../../src/tools/builtinCandidates.ts";
import { fileAccessOf } from "../../src/tools/fileAccess.ts";

const PDF_TOOL_NAMES = ["pdfMerge", "pdfSplit", "pdfFill", "pdfFields"] as const;
const SKILL_PATH = join(
    dirname(fileURLToPath(import.meta.url)),
    "..",
    "..",
    "src",
    "extensions",
    "builtin",
    "pdfEdit",
    "skills",
    "pdf-edit",
    "SKILL.md",
);

const PDF_EDIT_PLUGIN = "@taco/builtin-pdf-edit";

async function loadBuiltins(disabled: string[] = []) {
    const registry = new ExtensionRegistry();
    await registerBuiltinExtensions(registry, new Set(disabled), BUILTIN_EXTENSIONS);
    return registry;
}

describe("PDF editing plugin", () => {
    it("is enabled by default and absent from the core candidate list", async () => {
        const registry = await loadBuiltins();
        const set = await activateExtensions(registry, { cwd: "/tmp/pdf-edit" });
        assert.deepEqual(
            set
                .toolCandidates()
                .filter((entry) => entry.name === PDF_EDIT_PLUGIN)
                .map((entry) => entry.candidate.name)
                .sort(),
            [...PDF_TOOL_NAMES].sort(),
        );
        const core = new Set(builtinToolCandidates("local").map((candidate) => candidate.name));
        for (const name of PDF_TOOL_NAMES) {
            assert.equal(core.has(name), false, `${name} must not be a core candidate`);
            assert.ok(fileAccessOf(name), `${name} must keep its reserved file-access declaration`);
        }
    });

    it("contributes nothing when disabled", async () => {
        const registry = await loadBuiltins([PDF_EDIT_PLUGIN]);
        const set = await activateExtensions(registry, { cwd: "/tmp/pdf-edit" });
        assert.ok(set.toolCandidates().every((entry) => entry.name !== PDF_EDIT_PLUGIN));
        assert.equal(
            registry.extensionSkillDirs().some((dir) => dir.includes("pdfEdit")),
            false,
        );
    });

    it("ships the editing skill only with the plugin", () => {
        const skill = readFileSync(SKILL_PATH, "utf8");
        assert.equal(parseYamlFrontmatter(skill).name, "pdf-edit");
        for (const name of PDF_TOOL_NAMES) assert.match(skill, new RegExp(name));
    });
});
