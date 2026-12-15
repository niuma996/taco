/**
 * The effective view of the agent and skill catalogs.
 *
 * Every layer's definition stays visible; the ones a higher-priority layer
 * overrides are marked `shadowed` and name the definition that wins. The
 * runtime catalog keeps one definition per name — the shadow metadata is
 * reporting, not a second source of truth.
 */
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { before, it } from "node:test";
import type { AgentsListResult, SkillsListResult } from "@taco-ai/protocol";
import { asWorkspaceId } from "@taco-ai/protocol";
import { ProviderKeyStore } from "../../../src/runtime/models/providerKeyStore.ts";
import { registerBuiltinMethods } from "../../../src/server/methods.ts";
import { SidecarServer } from "../../../src/server/server.ts";
import { callMethod } from "../../_helpers/handlerCall.ts";
import { useTempTacoHome } from "../../_helpers/tempTacoHome.ts";

const home = useTempTacoHome("effective-view");
before(registerBuiltinMethods);

function writeAgent(dir: string, name: string, description: string): string {
    mkdirSync(dir, { recursive: true });
    const file = join(dir, `${name}.md`);
    writeFileSync(file, `---\nname: ${name}\ndescription: ${description}\n---\nprompt\n`);
    return file;
}

function writeSkill(root: string, name: string, description: string): string {
    const dir = join(root, name);
    mkdirSync(dir, { recursive: true });
    const file = join(dir, "SKILL.md");
    writeFileSync(file, `---\nname: ${name}\ndescription: ${description}\n---\nbody\n`);
    return file;
}

it("keeps the agent definitions a higher-priority layer overrides in the effective view", async () => {
    const project = mkdtempSync(join(tmpdir(), "taco-effective-agents-"));
    const associated = mkdtempSync(join(tmpdir(), "taco-effective-agents-assoc-"));
    const server = new SidecarServer({ providerKeyStore: new ProviderKeyStore({}) });
    const workspaceId = asWorkspaceId(project);
    try {
        await server.associations.set(
            { scope: "workspace", id: project },
            { entries: [{ path: associated, grants: { agents: true, skills: true } }] },
        );
        const workspace = await server.ensureWorkspace(workspaceId);
        const builtin = workspace.agents.find((agent) => agent.source === "builtin");
        assert.ok(builtin, "the sidecar ships builtin agents");

        writeAgent(join(home, "agents"), "layer-example", "global body");
        writeAgent(join(associated, ".taco", "agents"), "layer-example", "associated body");
        const workspaceFile = writeAgent(
            join(project, ".taco", "agents"),
            "layer-example",
            "workspace body",
        );
        const builtinFile = writeAgent(
            join(project, ".taco", "agents"),
            builtin.agentType,
            "workspace builtin override",
        );
        await server.reloadAgents();

        const listed = await callMethod<AgentsListResult>("agents.list", {
            server,
            workspace,
            params: { workspace: workspaceId },
        });

        const example = listed.agents.filter((agent) => agent.agentType === "layer-example");
        assert.equal(example.length, 3, "every layer's definition stays visible");
        const winner = example.find((agent) => agent.description === "workspace body");
        assert.ok(winner, "the workspace definition wins");
        assert.equal(winner.shadowed, undefined, "the winner is not marked as shadowed");
        assert.deepEqual(winner.layer, { layer: "workspace" });

        for (const [description, layer] of [
            ["global body", "global"],
            ["associated body", "associated"],
        ] as const) {
            const loser = example.find((agent) => agent.description === description);
            assert.ok(loser, `${description} stays visible`);
            assert.equal(loser.shadowed, true);
            assert.deepEqual(loser.shadowedBy, { layer: "workspace", filePath: workspaceFile });
            assert.equal(loser.layer?.layer, layer);
        }
        assert.deepEqual(
            example.find((agent) => agent.description === "associated body")?.layer,
            { layer: "associated", associatedDir: associated },
            "the shadowed associated definition keeps its directory identity",
        );

        const builtinEntries = listed.agents.filter(
            (agent) => agent.agentType === builtin.agentType,
        );
        assert.equal(builtinEntries.length, 2);
        const builtinLoser = builtinEntries.find((agent) => agent.layer?.layer === "builtin");
        assert.ok(builtinLoser, "the overridden builtin stays visible");
        assert.equal(builtinLoser.shadowed, true);
        assert.deepEqual(builtinLoser.shadowedBy, { layer: "workspace", filePath: builtinFile });

        // The runtime catalog keeps one definition per name.
        assert.equal(workspace.agents.filter((a) => a.agentType === "layer-example").length, 1);
        assert.equal(
            workspace.agents.find((a) => a.agentType === "layer-example")?.description,
            "workspace body",
        );

        // An explicit layer read still returns that layer's own definition.
        const globalView = await callMethod<AgentsListResult>("agents.list", {
            server,
            workspace,
            params: { workspace: workspaceId, layer: { layer: "global" } },
        });
        assert.equal(
            globalView.agents.find((agent) => agent.agentType === "layer-example")?.description,
            "global body",
        );
        // The scoped view names the same source as the effective one: the
        // layer alone does not identify the file that won.
        const globalLoser = globalView.agents.find((agent) => agent.description === "global body");
        assert.equal(globalLoser?.shadowed, true);
        assert.deepEqual(globalLoser?.shadowedBy, { layer: "workspace", filePath: workspaceFile });
        const associatedView = await callMethod<AgentsListResult>("agents.list", {
            server,
            workspace,
            params: { workspace: workspaceId, layer: { layer: "associated" } },
        });
        assert.equal(
            associatedView.agents.find((agent) => agent.agentType === "layer-example")?.description,
            "associated body",
        );
        const associatedLoser = associatedView.agents.find(
            (agent) => agent.description === "associated body",
        );
        assert.equal(associatedLoser?.shadowed, true);
        assert.deepEqual(associatedLoser?.shadowedBy, {
            layer: "workspace",
            filePath: workspaceFile,
        });
    } finally {
        await server.stop();
        rmSync(project, { recursive: true, force: true });
        rmSync(associated, { recursive: true, force: true });
    }
});

it("keeps the skill definitions a higher-priority layer overrides in the effective view", async () => {
    const project = mkdtempSync(join(tmpdir(), "taco-effective-skills-"));
    const associated = mkdtempSync(join(tmpdir(), "taco-effective-skills-assoc-"));
    const server = new SidecarServer({ providerKeyStore: new ProviderKeyStore({}) });
    const workspaceId = asWorkspaceId(project);
    try {
        await server.associations.set(
            { scope: "workspace", id: project },
            { entries: [{ path: associated, grants: { agents: true, skills: true } }] },
        );
        const workspace = await server.ensureWorkspace(workspaceId);
        const builtin = workspace.resources.skills?.find((skill) => skill.source === "builtin");
        assert.ok(builtin, "the sidecar ships builtin skills");

        writeSkill(join(home, "skills"), "layer-example", "global body");
        writeSkill(join(associated, ".taco", "skills"), "layer-example", "associated body");
        const workspaceFile = writeSkill(
            join(project, ".taco", "skills"),
            "layer-example",
            "workspace body",
        );
        const builtinFile = writeSkill(
            join(project, ".taco", "skills"),
            builtin.name,
            "workspace builtin override",
        );
        await workspace.reloadSkillsNow();

        const listed = await callMethod<SkillsListResult>("skills.list", {
            server,
            workspace,
            params: { workspace: workspaceId },
        });

        const example = listed.skills.filter((skill) => skill.name === "layer-example");
        assert.equal(example.length, 3, "every layer's definition stays visible");
        const winner = example.find((skill) => skill.description === "workspace body");
        assert.ok(winner, "the workspace definition wins");
        assert.equal(winner.shadowed, undefined, "the winner is not marked as shadowed");
        assert.deepEqual(winner.layer, { layer: "workspace" });

        for (const [description, layer] of [
            ["global body", "global"],
            ["associated body", "associated"],
        ] as const) {
            const loser = example.find((skill) => skill.description === description);
            assert.ok(loser, `${description} stays visible`);
            assert.equal(loser.shadowed, true);
            assert.deepEqual(loser.shadowedBy, { layer: "workspace", filePath: workspaceFile });
            assert.equal(loser.layer?.layer, layer);
        }
        assert.deepEqual(
            example.find((skill) => skill.description === "associated body")?.layer,
            { layer: "associated", associatedDir: associated },
            "the shadowed associated definition keeps its directory identity",
        );

        const builtinEntries = listed.skills.filter((skill) => skill.name === builtin.name);
        assert.equal(builtinEntries.length, 2);
        const builtinLoser = builtinEntries.find((skill) => skill.layer?.layer === "builtin");
        assert.ok(builtinLoser, "the overridden builtin stays visible");
        assert.equal(builtinLoser.shadowed, true);
        assert.deepEqual(builtinLoser.shadowedBy, { layer: "workspace", filePath: builtinFile });

        // The runtime catalog keeps one definition per name.
        assert.equal(
            workspace.resources.skills?.filter((s) => s.name === "layer-example").length,
            1,
        );
        assert.equal(
            workspace.resources.skills?.find((s) => s.name === "layer-example")?.description,
            "workspace body",
        );

        // An explicit layer read still returns that layer's own definition.
        const globalView = await callMethod<SkillsListResult>("skills.list", {
            server,
            workspace,
            params: { workspace: workspaceId, layer: { layer: "global" } },
        });
        assert.equal(
            globalView.skills.find((skill) => skill.name === "layer-example")?.description,
            "global body",
        );
        const globalLoser = globalView.skills.find((skill) => skill.description === "global body");
        assert.equal(globalLoser?.shadowed, true);
        assert.deepEqual(globalLoser?.shadowedBy, { layer: "workspace", filePath: workspaceFile });
        const associatedView = await callMethod<SkillsListResult>("skills.list", {
            server,
            workspace,
            params: { workspace: workspaceId, layer: { layer: "associated" } },
        });
        assert.equal(
            associatedView.skills.find((skill) => skill.name === "layer-example")?.description,
            "associated body",
        );
        const associatedLoser = associatedView.skills.find(
            (skill) => skill.description === "associated body",
        );
        assert.equal(associatedLoser?.shadowed, true);
        assert.deepEqual(associatedLoser?.shadowedBy, {
            layer: "workspace",
            filePath: workspaceFile,
        });
    } finally {
        await server.stop();
        rmSync(project, { recursive: true, force: true });
        rmSync(associated, { recursive: true, force: true });
    }
});
