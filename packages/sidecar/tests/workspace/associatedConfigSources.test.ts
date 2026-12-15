import { strict as assert } from "node:assert";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, before, beforeEach, describe, it } from "node:test";
import {
    type AgentsContentResult,
    type AgentsListResult,
    asWorkspaceId,
    type SkillContentResult,
    type SkillsListResult,
} from "@taco-ai/protocol";
import { loadAgents } from "../../src/agents/loadAgents.ts";
import {
    resolveAgentDirs,
    resolveSkillDirs,
    resolveWorkspaceConfigSources,
} from "../../src/config/workspaceConfigSources.ts";
import {
    readAssociatedAgents,
    readWorkspaceAgents,
    writeUserAgent,
} from "../../src/server/handlers/agentsWrite.ts";
import { registerBuiltinMethods } from "../../src/server/methods.ts";
import { loadSkillCatalog, skillScopeOf } from "../../src/skills/skillCatalog.ts";
import { resolveAssociatedConfigDirs } from "../../src/workspace/associatedConfigSources.ts";
import { findContainingWorkspaceRoot } from "../../src/workspace/pathIdentity.ts";
import { callMethod } from "../_helpers/handlerCall.ts";

before(registerBuiltinMethods);

describe("associated configuration layers", () => {
    let root: string;
    let cwd: string;
    let associated: string;
    let other: string;

    beforeEach(() => {
        root = mkdtempSync(join(tmpdir(), "taco-assoc-config-"));
        cwd = join(root, "project");
        associated = join(root, "shared");
        other = join(root, "other-shared");
        for (const dir of [cwd, associated, other]) mkdirSync(dir, { recursive: true });
    });

    afterEach(() => {
        rmSync(root, { recursive: true, force: true });
    });

    it("contributes nothing when no directory carries a grant", () => {
        const dirs = resolveAssociatedConfigDirs([{ path: associated }]);
        assert.deepEqual(dirs.skillDirs, []);
        assert.deepEqual(dirs.agentDirs, []);
    });

    it("contributes only the granted layer of each directory", () => {
        const dirs = resolveAssociatedConfigDirs([
            { path: associated, grants: { skills: true } },
            { path: other, grants: { agents: true } },
        ]);
        assert.deepEqual(dirs.skillDirs, [
            {
                path: resolve(associated, ".taco", "skills"),
                source: "user",
                scope: "associated",
            },
        ]);
        assert.deepEqual(dirs.agentDirs, [resolve(other, ".taco", "agents")]);
    });

    it("resolves provenance from either native or forward-slash paths", () => {
        const filePath = join(associated, ".taco", "skills", "shared", "SKILL.md");
        assert.equal(findContainingWorkspaceRoot(filePath, [other, associated]), associated);
        assert.equal(
            findContainingWorkspaceRoot(filePath.replaceAll("\\", "/"), [other, associated]),
            associated,
        );
    });

    it("places the associated skill layer between the workspace and the global one", () => {
        const sources = resolveWorkspaceConfigSources(cwd, cwd, () =>
            resolveAssociatedConfigDirs([{ path: associated, grants: { skills: true } }]),
        );
        const dirs = resolveSkillDirs(sources);
        const index = dirs.findIndex((d) => d.scope === "associated");
        assert.ok(index > 0);
        // The workspace's own layer keeps the lead.
        assert.equal(dirs[index - 1].scope, "workspace");
        // The global default follows it.
        assert.equal(dirs[index + 1].scope, "global");
    });

    it("places the associated agent layer between the global and the workspace one", () => {
        const sources = resolveWorkspaceConfigSources(cwd, cwd, () =>
            resolveAssociatedConfigDirs([{ path: associated, grants: { agents: true } }]),
        );
        const dirs = resolveAgentDirs(sources);
        const index = dirs.indexOf(resolve(associated, ".taco", "agents"));
        assert.ok(index > 0);
        // The global default keeps the lead; the workspace's own layer follows.
        assert.ok(
            dirs.slice(index + 1).every((dir) => sources.workspaceAgentDirs.includes(dir)),
            "only the workspace's own agent dirs may follow the associated layer",
        );
    });

    it("lets the first-listed associated directory win in both catalogs", () => {
        const sources = resolveWorkspaceConfigSources(cwd, cwd, () =>
            resolveAssociatedConfigDirs([
                { path: associated, grants: { skills: true, agents: true } },
                { path: other, grants: { skills: true, agents: true } },
            ]),
        );
        // Skills merge first-wins: the first listed comes first.
        const skillDirs = resolveSkillDirs(sources).filter((d) => d.scope === "associated");
        assert.deepEqual(
            skillDirs.map((d) => d.path),
            [resolve(associated, ".taco", "skills"), resolve(other, ".taco", "skills")],
        );
        // Agents merge last-wins: the first listed must come last.
        const agentDirs = resolveAgentDirs(sources).filter(
            (dir) =>
                dir === resolve(associated, ".taco", "agents") ||
                dir === resolve(other, ".taco", "agents"),
        );
        assert.deepEqual(agentDirs, [
            resolve(other, ".taco", "agents"),
            resolve(associated, ".taco", "agents"),
        ]);
    });

    it("changes the layers when the grant is revoked", () => {
        let grants: { skills?: boolean } = { skills: true };
        const sources = resolveWorkspaceConfigSources(cwd, cwd, () =>
            resolveAssociatedConfigDirs([{ path: associated, grants }]),
        );
        assert.equal(resolveSkillDirs(sources).filter((d) => d.scope === "associated").length, 1);
        grants = {};
        assert.equal(resolveSkillDirs(sources).filter((d) => d.scope === "associated").length, 0);
    });

    it("loads a granted directory's skills into the catalog", async () => {
        const skillsDir = join(associated, ".taco", "skills", "shared");
        mkdirSync(skillsDir, { recursive: true });
        writeFileSync(
            join(skillsDir, "SKILL.md"),
            "---\nname: shared\ndescription: From the associated directory\n---\nBody",
        );
        const sources = resolveWorkspaceConfigSources(cwd, cwd, () =>
            resolveAssociatedConfigDirs([{ path: associated, grants: { skills: true } }]),
        );

        const scan = await loadSkillCatalog(cwd, [], undefined, sources);
        const skill = scan.skills.find((s) => s.name === "shared");
        assert.ok(skill, "the granted skill must be in the catalog");
        assert.equal(skill.description, "From the associated directory");
        assert.equal(
            skillScopeOf(skill, cwd, sources),
            "associated",
            "a granted skill belongs to the associated layer",
        );

        // The associated scope selects exactly these skills.
        const scoped = await loadSkillCatalog(cwd, [], "associated", sources);
        assert.deepEqual(
            scoped.skills.map((s) => s.name),
            ["shared"],
        );
    });

    it("keeps the workspace's own skill ahead of a granted directory's", async () => {
        for (const [dir, description] of [
            [join(cwd, ".taco", "skills"), "Project definition"],
            [join(associated, ".taco", "skills"), "Associated definition"],
        ] as const) {
            const skillDir = join(dir, "shared");
            mkdirSync(skillDir, { recursive: true });
            writeFileSync(
                join(skillDir, "SKILL.md"),
                `---\nname: shared\ndescription: ${description}\n---\nBody`,
            );
        }
        const sources = resolveWorkspaceConfigSources(cwd, cwd, () =>
            resolveAssociatedConfigDirs([{ path: associated, grants: { skills: true } }]),
        );

        const scan = await loadSkillCatalog(cwd, [], undefined, sources);
        assert.equal(
            scan.skills.find((s) => s.name === "shared")?.description,
            "Project definition",
        );
    });

    it("loads a granted directory's agents into the catalog", async () => {
        const agentsDir = join(associated, ".taco", "agents");
        mkdirSync(agentsDir, { recursive: true });
        writeFileSync(
            join(agentsDir, "shared.md"),
            "---\nname: shared\ndescription: From the associated directory\n---\nBody",
        );
        const sources = resolveWorkspaceConfigSources(cwd, cwd, () =>
            resolveAssociatedConfigDirs([{ path: associated, grants: { agents: true } }]),
        );

        const agents = await loadAgents({
            builtinDir: join(root, "builtin-agents"),
            userDirs: resolveAgentDirs(sources),
        });
        const agent = agents.find((a) => a.agentType === "shared");
        assert.ok(agent, "the granted agent must be in the catalog");
        assert.equal(agent.description, "From the associated directory");
    });

    it("keeps the workspace's own agent ahead of a granted directory's in the editor", async () => {
        for (const [dir, description] of [
            [join(cwd, ".taco", "agents"), "Project definition"],
            [join(associated, ".taco", "agents"), "Associated definition"],
        ] as const) {
            mkdirSync(dir, { recursive: true });
            writeFileSync(
                join(dir, "shared.md"),
                `---\nname: shared\ndescription: ${description}\n---\nBody`,
            );
        }
        const ctx = {
            workspaceDir: cwd,
            workspaceAgentDirs: [join(cwd, ".taco", "agents")],
            associatedAgentDirs: [{ root: associated, dir: join(associated, ".taco", "agents") }],
        };
        const agents = await readWorkspaceAgents(ctx);
        assert.equal(
            agents.find((a) => a.agentType === "shared")?.description,
            "Project definition",
            "the editor must show the definition the model actually runs",
        );
    });

    it("lets the first-listed associated directory win in the editor", async () => {
        for (const [dir, description] of [
            [associated, "First associated"],
            [other, "Second associated"],
        ] as const) {
            mkdirSync(join(dir, ".taco", "agents"), { recursive: true });
            writeFileSync(
                join(dir, ".taco", "agents", "shared.md"),
                `---\nname: shared\ndescription: ${description}\n---\nBody`,
            );
        }
        const agents = await readAssociatedAgents({
            associatedAgentDirs: [
                { root: associated, dir: join(associated, ".taco", "agents") },
                { root: other, dir: join(other, ".taco", "agents") },
            ],
        });
        assert.equal(agents.find((a) => a.agentType === "shared")?.description, "First associated");
    });

    it("moves an agent from its original associated layer without treating the move as an in-place edit", async () => {
        const sourceDir = join(associated, ".taco", "agents");
        const source = join(sourceDir, "hand-written.md");
        const targetDir = join(other, ".taco", "agents");
        mkdirSync(sourceDir, { recursive: true });
        writeFileSync(source, "---\nname: shared\ndescription: Shared\n---\nOriginal\n");
        const ctx = {
            associatedAgentDirs: [
                { root: associated, dir: sourceDir },
                { root: other, dir: targetDir },
            ],
        };
        await writeUserAgent(
            {
                workspace: asWorkspaceId(cwd),
                agentType: "shared",
                description: "Moved",
                maxTurns: 10,
                systemPrompt: "Updated",
                layer: { layer: "associated", associatedDir: other },
                previousAgentType: "shared",
                previousLayer: { layer: "associated", associatedDir: associated },
            },
            await readAssociatedAgents(ctx),
            ctx,
        );
        assert.equal(existsSync(source), false);
        assert.match(readFileSync(join(targetDir, "shared.md"), "utf-8"), /Updated/);
    });

    it("lets a requested directory expose its shadowed skill and agent definitions", async () => {
        for (const [dir, suffix] of [
            [associated, "first"],
            [other, "second"],
        ] as const) {
            const skillDir = join(dir, ".taco", "skills", "shared");
            mkdirSync(skillDir, { recursive: true });
            writeFileSync(
                join(skillDir, "SKILL.md"),
                `---\nname: shared\ndescription: ${suffix} skill\ncustom: !example value\n---\n${suffix} body\n`,
            );
            const agentDir = join(dir, ".taco", "agents");
            mkdirSync(agentDir, { recursive: true });
            writeFileSync(
                join(agentDir, "shared.md"),
                `---\nname: shared\ndescription: ${suffix} agent\n---\n${suffix} prompt\n`,
            );
        }
        const sources = resolveWorkspaceConfigSources(cwd, cwd, () =>
            resolveAssociatedConfigDirs([
                { path: associated, grants: { skills: true, agents: true } },
                { path: other, grants: { skills: true, agents: true } },
            ]),
        );
        const workspace = {
            executionCwd: cwd,
            resources: { skills: [] },
            skillDiagnostics: [],
            configSources: sources,
            associatedEntries: () => [
                { path: associated, grants: { skills: true, agents: true } },
                { path: other, grants: { skills: true, agents: true } },
            ],
            associatedRoots: () => [associated, other],
            agents: [],
            imRouting: undefined,
        };
        const workspaceId = asWorkspaceId(cwd);

        for (const [dir, suffix] of [
            [associated, "first"],
            [other, "second"],
        ] as const) {
            const skills = await callMethod<SkillsListResult>("skills.list", {
                workspace,
                params: {
                    workspace: workspaceId,
                    layer: { layer: "associated", associatedDir: dir },
                },
            });
            assert.equal(skills.skills.length, 1);
            assert.equal(skills.skills[0]?.description, `${suffix} skill`);
            assert.deepEqual(skills.skills[0]?.layer, { layer: "associated", associatedDir: dir });
            const skillContent = await callMethod<SkillContentResult>("skills.content", {
                workspace,
                params: {
                    workspace: workspaceId,
                    layer: skills.skills[0]?.layer,
                    filePath: skills.skills[0]?.filePath,
                },
            });
            assert.equal(skillContent.body, `${suffix} body\n`);
            assert.deepEqual(skillContent.layer, { layer: "associated", associatedDir: dir });
            assert.equal(skillContent.editable, skills.skills[0]?.editable);

            const agents = await callMethod<AgentsListResult>("agents.list", {
                workspace,
                params: {
                    workspace: workspaceId,
                    layer: { layer: "associated", associatedDir: dir },
                },
            });
            assert.equal(agents.agents.length, 1);
            assert.equal(agents.agents[0]?.description, `${suffix} agent`);
            assert.deepEqual(agents.agents[0]?.layer, { layer: "associated", associatedDir: dir });
            const agentContent = await callMethod<AgentsContentResult>("agents.content", {
                workspace,
                params: {
                    workspace: workspaceId,
                    layer: agents.agents[0]?.layer,
                    agentType: "shared",
                },
            });
            assert.equal(agentContent.description, `${suffix} agent`);
            assert.deepEqual(agentContent.layer, { layer: "associated", associatedDir: dir });
            assert.equal(agentContent.editable, agents.agents[0]?.editable);
        }
        const layer = { layer: "associated", associatedDir: cwd };
        for (const [method, params] of [
            ["skills.content", { filePath: join(cwd, "SKILL.md") }],
            ["agents.content", { agentType: "shared" }],
        ] as const) {
            await assert.rejects(
                callMethod(method, {
                    workspace,
                    params: { ...params, workspace: workspaceId, layer },
                }),
                /not an associated directory/,
            );
            await assert.rejects(
                callMethod(method, {
                    workspace,
                    params: { ...params, workspace: workspaceId, layer: { layer: "associated" } },
                }),
                /parameter validation failed/,
            );
        }
    });

    it("does not load a directory that carries no grant", async () => {
        const skillsDir = join(associated, ".taco", "skills", "hidden");
        mkdirSync(skillsDir, { recursive: true });
        writeFileSync(
            join(skillsDir, "SKILL.md"),
            "---\nname: hidden\ndescription: Must not load\n---\nBody",
        );
        const sources = resolveWorkspaceConfigSources(cwd, cwd, () =>
            resolveAssociatedConfigDirs([{ path: associated }]),
        );

        const scan = await loadSkillCatalog(cwd, [], undefined, sources);
        assert.equal(
            scan.skills.find((s) => s.name === "hidden"),
            undefined,
            "an associated directory without the skills grant contributes nothing",
        );
    });
});
