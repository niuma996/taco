import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { before, it } from "node:test";
import type {
    AgentsContentResult,
    AgentsListResult,
    SkillContentResult,
    SkillsListResult,
} from "@taco-ai/protocol";
import { asWorkspaceId } from "@taco-ai/protocol";
import { ProviderKeyStore } from "../../../src/runtime/models/providerKeyStore.ts";
import { registerBuiltinMethods } from "../../../src/server/methods.ts";
import { SidecarServer } from "../../../src/server/server.ts";
import { readSkillFrontmatter } from "../../../src/skills/skillFrontmatter.ts";
import { callMethod } from "../../_helpers/handlerCall.ts";
import { useTempTacoHome } from "../../_helpers/tempTacoHome.ts";

const home = useTempTacoHome("config-layers");
before(registerBuiltinMethods);

it("preserves explicit skill layer identities when global and workspace roots overlap", async () => {
    const project = mkdtempSync(join(tmpdir(), "taco-layer-overlap-"));
    const previousHome = process.env.TACO_HOME;
    const server = new SidecarServer({ providerKeyStore: new ProviderKeyStore({}) });
    const workspaceId = asWorkspaceId(project);
    try {
        process.env.TACO_HOME = join(project, ".taco");
        const dir = join(project, ".taco", "skills", "overlap-example");
        mkdirSync(dir, { recursive: true });
        const filePath = join(dir, "SKILL.md");
        writeFileSync(
            filePath,
            "---\nname: overlap-example\ndescription: shared roots\n---\nshared body\n",
        );
        const workspace = await server.ensureWorkspace(workspaceId);
        for (const scope of ["global", "workspace"] as const) {
            const listed = await callMethod<SkillsListResult>("skills.list", {
                server,
                workspace,
                params: { workspace: workspaceId, layer: { layer: scope } },
            });
            const skill = listed.skills.find((entry) => entry.name === "overlap-example");
            assert.ok(skill);
            assert.deepEqual(skill.layer, { layer: scope });
            const content = await callMethod<SkillContentResult>("skills.content", {
                server,
                workspace,
                params: { workspace: workspaceId, layer: skill.layer, filePath: skill.filePath },
            });
            assert.match(content.content, /shared body/);
            assert.equal(content.frontmatter.name, "overlap-example");
            assert.equal(content.body, "shared body\n");
            assert.deepEqual(content.layer, skill.layer);
        }
        const effective = await callMethod<SkillsListResult>("skills.list", {
            server,
            workspace,
            params: { workspace: workspaceId },
        });
        assert.equal(
            effective.skills.find((entry) => entry.name === "overlap-example")?.layer?.layer,
            "workspace",
        );
    } finally {
        await server.stop();
        if (previousHome === undefined) Reflect.deleteProperty(process.env, "TACO_HOME");
        else process.env.TACO_HOME = previousHome;
        rmSync(project, { recursive: true, force: true });
    }
});

it("reads shadowed skill definitions from their source layer while retaining content path validation", async () => {
    const project = mkdtempSync(join(tmpdir(), "taco-layer-project-"));
    const server = new SidecarServer({ providerKeyStore: new ProviderKeyStore({}) });
    const workspaceId = asWorkspaceId(project);
    const writeSkill = (root: string, body: string) => {
        const dir = join(root, "skills", "layer-example");
        mkdirSync(dir, { recursive: true });
        const file = join(dir, "SKILL.md");
        writeFileSync(file, `---\nname: layer-example\ndescription: ${body}\n---\n${body}\n`);
        return file;
    };
    try {
        const globalFile = writeSkill(home, "global body");
        writeSkill(join(project, ".taco"), "local body");
        const workspace = await server.ensureWorkspace(workspaceId);
        const list = (layer?: "global" | "workspace") =>
            callMethod<SkillsListResult>("skills.list", {
                server,
                workspace,
                params: { workspace: workspaceId, ...(layer ? { layer: { layer } } : {}) },
            });
        assert.equal(
            (await list()).skills.find((skill) => skill.name === "layer-example")?.description,
            "local body",
        );
        const runtimeFile = join(project, ".taco", "skills", "layer-example", "SKILL.md");
        assert.equal(readSkillFrontmatter(runtimeFile).runAs, undefined);
        writeFileSync(
            runtimeFile,
            "---\nname: layer-example\ndescription: local body\nrunAs: subagent\n---\nlocal body\n",
        );
        const global = await list("global");
        const globalShadowed = global.skills.find((skill) => skill.name === "layer-example");
        assert.equal(globalShadowed?.description, "global body");
        assert.equal(globalShadowed?.shadowed, true);
        assert.deepEqual(globalShadowed?.shadowedBy, {
            layer: "workspace",
            filePath: runtimeFile,
        });
        assert.ok(global.skills.every((skill) => skill.layer?.layer === "global"));
        const local = await list("workspace");
        assert.equal(
            readSkillFrontmatter(runtimeFile).runAs,
            undefined,
            "browsing source layers must not update runtime frontmatter",
        );
        assert.ok(local.skills.every((skill) => skill.layer?.layer === "workspace"));
        const localWinner = local.skills.find((skill) => skill.name === "layer-example");
        assert.equal(localWinner?.description, "local body");
        assert.equal(localWinner?.shadowed, undefined);
        const content = await callMethod<SkillContentResult>("skills.content", {
            server,
            workspace,
            params: { workspace: workspaceId, layer: { layer: "global" }, filePath: globalFile },
        });
        assert.match(content.content, /global body/);
        await assert.rejects(
            callMethod("skills.content", {
                server,
                workspace,
                params: {
                    workspace: workspaceId,
                    layer: { layer: "global" },
                    filePath: join(project, "private.txt"),
                },
            }),
            /not available/,
        );
    } finally {
        await server.stop();
        rmSync(project, { recursive: true, force: true });
    }
});

it("lists and reads original builtin agents even when an on-disk user definition shadows one", async () => {
    const project = mkdtempSync(join(tmpdir(), "taco-layer-agents-"));
    const server = new SidecarServer({ providerKeyStore: new ProviderKeyStore({}) });
    const workspaceId = asWorkspaceId(project);
    try {
        const workspace = await server.ensureWorkspace(workspaceId);
        const builtin = workspace.agents.find((agent) => agent.source === "builtin");
        assert.ok(builtin);
        const dir = join(project, ".taco", "agents");
        mkdirSync(dir, { recursive: true });
        const workspaceAgentFile = join(dir, `${builtin.agentType}.md`);
        writeFileSync(
            workspaceAgentFile,
            `---\nname: ${builtin.agentType}\ndescription: local override\n---\nlocal prompt\n`,
        );
        await server.reloadAgents();
        const args = {
            server,
            workspace,
            params: { workspace: workspaceId, layer: { layer: "builtin" } },
        };
        const listed = await callMethod<AgentsListResult>("agents.list", args);
        assert.ok(
            listed.agents.every((agent) => agent.layer?.layer === "builtin" && !agent.editable),
        );
        const shadowedBuiltin = listed.agents.find(
            (agent) => agent.agentType === builtin.agentType,
        );
        assert.equal(shadowedBuiltin?.description, builtin.description);
        assert.equal(shadowedBuiltin?.shadowed, true);
        assert.deepEqual(shadowedBuiltin?.shadowedBy, {
            layer: "workspace",
            filePath: workspaceAgentFile,
        });
        const content = await callMethod<AgentsContentResult>("agents.content", {
            ...args,
            params: { ...args.params, agentType: builtin.agentType },
        });
        assert.equal(content.systemPrompt, builtin.systemPrompt);
        assert.equal(content.editable, false);
        assert.deepEqual(content.layer, { layer: "builtin" });
    } finally {
        await server.stop();
        rmSync(project, { recursive: true, force: true });
    }
});

it("reads a shadowed bundled skill's original content and keeps builtin sources read-only", async () => {
    const project = mkdtempSync(join(tmpdir(), "taco-layer-builtin-"));
    const server = new SidecarServer({ providerKeyStore: new ProviderKeyStore({}) });
    const workspaceId = asWorkspaceId(project);
    try {
        const workspace = await server.ensureWorkspace(workspaceId);
        const builtin = workspace.resources.skills?.find((skill) => skill.source === "builtin");
        assert.ok(builtin);
        const dir = join(project, ".taco", "skills", builtin.name);
        mkdirSync(dir, { recursive: true });
        writeFileSync(
            join(dir, "SKILL.md"),
            `---\nname: ${builtin.name}\ndescription: local skill override\n---\nlocal body\n`,
        );
        await workspace.reloadSkillsNow();
        const base = { server, workspace };
        const effective = await callMethod<SkillsListResult>("skills.list", {
            ...base,
            params: { workspace: workspaceId },
        });
        assert.equal(
            effective.skills.find((skill) => skill.name === builtin.name)?.description,
            "local skill override",
        );
        const listed = await callMethod<SkillsListResult>("skills.list", {
            ...base,
            params: { workspace: workspaceId, layer: { layer: "builtin" } },
        });
        assert.ok(listed.skills.every((skill) => skill.layer?.layer === "builtin"));
        const original = listed.skills.find((skill) => skill.name === builtin.name);
        assert.equal(original?.filePath, builtin.filePath);
        const content = await callMethod<SkillContentResult>("skills.content", {
            ...base,
            params: {
                workspace: workspaceId,
                layer: { layer: "builtin" },
                filePath: builtin.filePath,
            },
        });
        assert.ok(content.content.length > 0);
        assert.doesNotMatch(content.content, /local body/);
        assert.deepEqual(content.layer, { layer: "builtin" });
        assert.equal(content.editable, false);
        await assert.rejects(
            callMethod("agents.delete", {
                ...base,
                params: {
                    workspace: workspaceId,
                    agentType: "explorer",
                    layer: { layer: "builtin" },
                },
            }),
            /parameter validation failed/,
        );
    } finally {
        await server.stop();
        rmSync(project, { recursive: true, force: true });
    }
});

it("scoped skill RPCs read injected configuration roots instead of execution roots", async () => {
    const { resolveWorkspaceConfigSources } = await import(
        "../../../src/config/workspaceConfigSources.ts"
    );
    const { WorkspaceRuntime } = await import("../../../src/runtime/workspace.ts");
    const { loadSkillCatalog } = await import("../../../src/skills/skillCatalog.ts");
    const root = mkdtempSync(join(tmpdir(), "taco-injected-skill-layers-"));
    const execution = join(root, "execution");
    const config = join(root, "config");
    mkdirSync(execution);
    const server = new SidecarServer({ providerKeyStore: new ProviderKeyStore({}) });
    const workspaceId = asWorkspaceId(execution);
    const sources = resolveWorkspaceConfigSources(config);
    const folder = join(config, ".taco", "skills", "injected-example");
    mkdirSync(folder, { recursive: true });
    const filePath = join(folder, "SKILL.md").replaceAll("\\", "/");
    writeFileSync(
        filePath,
        "---\nname: injected-example\ndescription: injected\n---\ninjected body\n",
    );
    const globalRoot = join(root, "injected-global");
    const globalFolder = join(globalRoot, "global-example");
    mkdirSync(globalFolder, { recursive: true });
    const globalPath = join(globalFolder, "SKILL.md").replaceAll("\\", "/");
    writeFileSync(
        globalPath,
        "---\nname: global-example\ndescription: injected global\n---\nglobal body\n",
    );
    sources.skillDirs = sources.skillDirs.map((dir) =>
        dir.scope === "global" ? { ...dir, path: globalRoot } : dir,
    );
    const scan = await loadSkillCatalog(execution, [], undefined, sources);
    const workspace = new WorkspaceRuntime({
        cwd: workspaceId,
        providerKeyStore: new ProviderKeyStore({}),
        configSources: sources,
        resources: { skills: scan.skills },
    });
    try {
        for (const scope of [undefined, "workspace"] as const) {
            const result = await callMethod<SkillsListResult>("skills.list", {
                server,
                workspace,
                params: {
                    workspace: workspaceId,
                    ...(scope ? { layer: { layer: scope } } : {}),
                },
            });
            const skill = result.skills.find((entry) => entry.name === "injected-example");
            assert.ok(skill, `injected skill visible for ${scope ?? "effective"} catalog`);
            assert.deepEqual(skill.layer, { layer: "workspace" });
            assert.equal(skill.editable, false);
            const content = await callMethod<SkillContentResult>("skills.content", {
                server,
                workspace,
                params: {
                    workspace: workspaceId,
                    filePath,
                    ...(scope ? { layer: { layer: scope } } : {}),
                },
            });
            assert.match(content.content, /injected body/);
            assert.deepEqual(content.layer, skill.layer);
            assert.equal(content.editable, false);
        }
        const global = await callMethod<SkillsListResult>("skills.list", {
            server,
            workspace,
            params: { workspace: workspaceId, layer: { layer: "global" } },
        });
        assert.ok(global.skills.some((entry) => entry.name === "global-example"));
        const globalContent = await callMethod<SkillContentResult>("skills.content", {
            server,
            workspace,
            params: { workspace: workspaceId, filePath: globalPath, layer: { layer: "global" } },
        });
        assert.match(globalContent.content, /global body/);
        assert.deepEqual(globalContent.layer, { layer: "global" });
        assert.equal(globalContent.editable, false);
        await assert.rejects(
            callMethod("skills.content", {
                server,
                workspace,
                params: { workspace: workspaceId, filePath, layer: { layer: "global" } },
            }),
            /not available/,
        );
    } finally {
        await workspace.dispose();
        await server.stop();
        rmSync(root, { recursive: true, force: true });
    }
});
