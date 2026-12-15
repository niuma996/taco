/**
 * skills.write / skills.delete — the write path for SKILL.md files.
 *
 * The rules that matter: the target directory is derived, never taken from
 * the client; the written file must satisfy the loader's own constraints
 * (the name equals its directory, a description is present); and only the
 * layers the editor owns are writable.
 */

import { strict as assert } from "node:assert";
import {
    existsSync,
    mkdirSync,
    mkdtempSync,
    readFileSync,
    rmSync,
    symlinkSync,
    writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { asWorkspaceId, type SkillsWriteParams } from "@taco-ai/protocol";
import {
    deleteSkill,
    isEditableSkillPath,
    SkillWriteError,
    writeSkill,
} from "../../src/server/handlers/skillsWrite.ts";
import {
    parseSkillDocument,
    parseYamlFrontmatter,
    stringifySkillDocument,
} from "../../src/skills/skillFrontmatter.ts";
import { useTempTacoHome } from "../_helpers/tempTacoHome.ts";

describe("skills write", () => {
    // The global layer lives under $TACO_HOME — point it at a temp dir so
    // the test never writes into the developer's own skill library.
    useTempTacoHome("skills-write");
    let root: string;
    let workspace: string;
    let associated: string;

    beforeEach(() => {
        root = mkdtempSync(join(tmpdir(), "taco-skills-write-"));
        workspace = join(root, "workspace");
        associated = join(root, "associated");
        for (const dir of [workspace, associated]) mkdirSync(dir, { recursive: true });
    });

    afterEach(() => {
        rmSync(root, { recursive: true, force: true });
    });

    function params(overrides: Partial<SkillsWriteParams> = {}): SkillsWriteParams {
        return {
            workspace: asWorkspaceId("/w"),
            name: "review",
            description: "Review changes carefully",
            body: "Do the review.",
            ...overrides,
        } as SkillsWriteParams;
    }

    it("preserves leading indentation through an editor round trip", () => {
        const original = stringifySkillDocument(
            { name: "review", description: "Review changes carefully" },
            "    if (ready) {\n        run();\n    }",
        );
        const parsed = parseSkillDocument(original);
        assert.equal(parsed.body, "    if (ready) {\n        run();\n    }\n");
        assert.equal(
            parseSkillDocument(stringifySkillDocument(parsed.frontmatter, parsed.body)).body,
            parsed.body,
        );
    });

    it("writes a skill the loader accepts", async () => {
        const written = await writeSkill(params(), { workspaceDir: workspace });
        assert.equal(written.filePath, "review/SKILL.md");
        const content = readFileSync(written.absolutePath, "utf8");
        const frontmatter = parseYamlFrontmatter(content);
        assert.equal(frontmatter.name, "review");
        assert.equal(frontmatter.description, "Review changes carefully");
        assert.match(content, /Do the review\./);
    });

    it("derives the directory from the name so the loader accepts it", async () => {
        // pi rejects a frontmatter `name` that differs from its parent
        // directory, so the two must never drift apart.
        const written = await writeSkill(params({ name: "deep-review" }), {
            workspaceDir: workspace,
        });
        assert.equal(
            written.absolutePath,
            join(workspace, ".taco", "skills", "deep-review", "SKILL.md"),
        );
    });

    it("writes the runtime-only frontmatter keys", async () => {
        const written = await writeSkill(
            params({
                runAs: "subagent",
                inlineOnly: false,
                allowedTools: ["Read", "Grep"],
                model: "sonnet",
                whenToUse: "Use when reviewing a diff",
            }),
            { workspaceDir: workspace },
        );
        const frontmatter = parseYamlFrontmatter(readFileSync(written.absolutePath, "utf8"));
        assert.equal(frontmatter.runAs, "subagent");
        assert.deepEqual(frontmatter.allowedTools, ["Read", "Grep"]);
        assert.equal(frontmatter.model, "sonnet");
        assert.equal(frontmatter.whenToUse, "Use when reviewing a diff");
    });

    it("refuses a name the loader would reject", async () => {
        for (const name of ["Review", "review--x", "-review", "review-", "a".repeat(65)]) {
            await assert.rejects(
                () => writeSkill(params({ name }), { workspaceDir: workspace }),
                SkillWriteError,
                name,
            );
        }
    });

    it("refuses an inlineOnly skill that runs as a subagent", async () => {
        await assert.rejects(
            () =>
                writeSkill(params({ runAs: "subagent", inlineOnly: true }), {
                    workspaceDir: workspace,
                }),
            /inlineOnly/,
        );
    });

    it("refuses an empty allowedTools list", async () => {
        await assert.rejects(
            () => writeSkill(params({ allowedTools: [] }), { workspaceDir: workspace }),
            /allowedTools/,
        );
    });

    it("overwrites malformed existing frontmatter instead of failing to edit", async () => {
        const first = await writeSkill(params(), { workspaceDir: workspace });
        writeFileSync(
            first.absolutePath,
            "---\nname: review\nname: duplicated\ndescription: old\n---\nold body\n",
        );

        await writeSkill(params({ description: "Repaired description" }), {
            workspaceDir: workspace,
        });

        const frontmatter = parseYamlFrontmatter(readFileSync(first.absolutePath, "utf8"));
        assert.equal(frontmatter.name, "review");
        assert.equal(frontmatter.description, "Repaired description");
    });

    it("reads a block-sequence allowedTools and rewrites it", async () => {
        const written = await writeSkill(params(), { workspaceDir: workspace });
        const blockList = readFileSync(written.absolutePath, "utf8").replace(
            "---\n",
            "---\nallowedTools:\n  - Read\n  - Grep\n",
        );
        writeFileSync(written.absolutePath, blockList);

        await writeSkill(params({ allowedTools: ["Read"] }), { workspaceDir: workspace });

        const frontmatter = parseYamlFrontmatter(readFileSync(written.absolutePath, "utf8"));
        assert.deepEqual(frontmatter.allowedTools, ["Read"]);
    });

    it("refuses a write into a directory the user never granted", async () => {
        await assert.rejects(
            () =>
                writeSkill(params({ layer: { layer: "associated", associatedDir: associated } }), {
                    workspaceDir: workspace,
                    associatedSkillDirs: [],
                }),
            /skills grant/,
        );
    });

    it("refuses a skill directory symlinked outside its writable layer", async () => {
        if (process.platform === "win32") return;
        const skillsDir = join(workspace, ".taco", "skills");
        const outside = join(root, "outside");
        mkdirSync(skillsDir, { recursive: true });
        mkdirSync(outside, { recursive: true });
        symlinkSync(outside, join(skillsDir, "review"), "dir");

        await assert.rejects(
            () => writeSkill(params(), { workspaceDir: workspace }),
            /resolves outside/,
        );
        await assert.rejects(
            () =>
                deleteSkill(
                    { workspace: asWorkspaceId("/w"), name: "review" },
                    { workspaceDir: workspace },
                ),
            /resolves outside/,
        );
        assert.equal(existsSync(join(outside, "SKILL.md")), false);
    });

    it("writes into a granted associated directory", async () => {
        const written = await writeSkill(
            params({ layer: { layer: "associated", associatedDir: associated } }),
            {
                workspaceDir: workspace,
                associatedSkillDirs: [associated],
            },
        );
        assert.equal(
            written.absolutePath,
            join(associated, ".taco", "skills", "review", "SKILL.md"),
        );
    });

    it("refuses an associated write without a directory", async () => {
        await assert.rejects(
            // The wire schema requires associatedDir; call the writer directly
            // to cover the guard beneath it.
            () =>
                writeSkill(
                    params({ layer: { layer: "associated" } as SkillsWriteParams["layer"] }),
                    {
                        workspaceDir: workspace,
                    },
                ),
            /associated directory/,
        );
    });

    it("marks only the writable layers editable", () => {
        const ctx = {
            workspaceDir: workspace,
            associatedSkillDirs: [associated],
        };
        assert.equal(
            isEditableSkillPath(join(workspace, ".taco", "skills", "a", "SKILL.md"), ctx),
            true,
        );
        assert.equal(
            isEditableSkillPath(join(associated, ".taco", "skills", "a", "SKILL.md"), ctx),
            true,
        );
        assert.equal(isEditableSkillPath("/home/me/.claude/skills/a/SKILL.md", ctx), false);
        assert.equal(isEditableSkillPath("/builtin/skills/a/SKILL.md", ctx), false);
    });

    it("deletes a skill directory", async () => {
        const written = await writeSkill(params(), { workspaceDir: workspace });
        const removed = await deleteSkill(
            { workspace: asWorkspaceId("/w"), name: "review" },
            { workspaceDir: workspace },
        );
        assert.equal(removed.absolutePath, join(workspace, ".taco", "skills", "review"));
        assert.throws(() => readFileSync(written.absolutePath, "utf8"));
    });

    it("refuses to delete outside the writable layers", async () => {
        await assert.rejects(
            () =>
                deleteSkill(
                    {
                        workspace: asWorkspaceId("/w"),
                        name: "review",
                        layer: { layer: "associated", associatedDir: associated },
                    },
                    { workspaceDir: workspace, associatedSkillDirs: [] },
                ),
            /skills grant/,
        );
    });

    it("uses the global layer for the global scope", async () => {
        const written = await writeSkill(params({ layer: { layer: "global" } }), {
            workspaceDir: workspace,
        });
        assert.equal(written.absolutePath, resolve(written.absolutePath));
        assert.match(written.absolutePath, /skills[\\/]review[\\/]SKILL\.md$/);
    });
});
